/**
 * Agent drive (spec 47): an element of a live frame, by name - found, listed, scrolled to, clicked, typed into. The
 * document is same-origin and passed in, so everything here works in ITS realm: its window's events and prototypes,
 * never the shell's, and no `instanceof`.
 *
 * Names, the first rule with a match deciding: `data-part`, `data-testid`, its label (aria-label, a field's label, the
 * words of a button, link or heading), then words shown in it - never those for a click or typing.
 *
 * Nothing secret leaves the frame: every name and text said back goes through `nameOf` and `textOf`, on the recorder's
 * own masking (frame-host/inspect.js) - never what a field or an editable holds, nor the words of a secret one.
 */
import { EDITABLE, FIELD, MASK, SKIP, byWords, matching, norm, ofSecret, rendered, safeText, sensitive, shown, tiny } from '../../frame-host/inspect.js'
import { ELEMENTS_MAX, type Align, type Code, type DriveElement, type Option } from '../../../shared/drive.ts'
import type { Ctx, Done, ElementOps, Fail } from './contract.ts'
import { pageShown } from '../page-shown.ts'

type Realm = Window & typeof globalThis
type By = DriveElement['by']
export interface Box { left: number; top: number; right: number; bottom: number }

/** an input whose value is the words on it, not something typed */
const PUSH = 'input:is([type="submit" i], [type="button" i], [type="reset" i])'
const BUTTON = `button, summary, ${PUSH}, :is([role="button"], [role="tab"], [role="switch"], [role="checkbox"], [role="radio"], [role="option"], [role^="menuitem"])`
const LINK = 'a[href], [role="link"], [data-goto]'
const FIELDS = `:is(${FIELD}, ${EDITABLE}):not([type="hidden" i], ${PUSH})`
const HEADING = 'h1, h2, h3, h4, h5, h6, [role="heading"]'
/** spec 48 Part F: a picture of a real size has a name too - its words for it, else `figure <n>` */
const PICTURE = 'img, svg, canvas, video, figure'
const PICTURE_MIN = 48
const CONTROL = `${BUTTON}, ${LINK}, ${FIELDS}`

const OPTIONS_MAX = 20
const TEXT_MAX = 80
/** an animation that ends within this is an entrance; a longer one is the design's own, and nobody waits for it */
const ENTRANCE_MS = 5000
/** ...and an element a script keeps moving is taken as it is after this long in view */
const RESTLESS_MS = 1500
/** a frame is still once nothing finite has run in it for this long: the next of a staggered entrance starts within it */
const QUIET_MS = 100

const realm = (el: Element): Realm => el.ownerDocument.defaultView as Realm
const fail = (code: Code, message: string, options?: Option[]): Fail => ({ ok: false, code, message, ...(options?.length ? { options } : {}) })
/** The command ended: whoever ended it says why (run.ts). */
const ended = () => fail('superseded', 'the command ended')
const OK = { ok: true } as const

/** The next frame drawn - or 100 ms, where none is (a page in the background). */
export const nextFrame = (): Promise<void> => new Promise((done) => {
  const go = () => { clearTimeout(t); cancelAnimationFrame(f); done() }
  const t = setTimeout(go, 100), f = requestAnimationFrame(go)
})

// ---- what an element is called

/** What it holds, the person typed: a field, an editable, or anything inside one. Never a name, whoever points at it
 *  (`aria-labelledby`, a label) - and never said. */
const written = (el: Element): boolean => !!(el as HTMLElement).isContentEditable || !!el.closest(`${FIELD}, ${EDITABLE}`)
/** The words shown in it; fields and editables inside are skipped. */
const wordsOf = (el: Element): string => written(el) ? '' : norm(sensitive(el) ? safeText(el) : (el as HTMLElement).innerText ?? el.textContent)
/** Something the person typed, inside an editable: no name of the design's. */
const typed = (el: Element): boolean => !!(el as HTMLElement).isContentEditable && !el.matches(EDITABLE)

/** The label a person would say for it, '' for none. A field's is never what it holds. */
function labelOf(el: Element): string {
  const doc = el.ownerDocument
  const by = (el.getAttribute('aria-labelledby') ?? '').split(/\s+/).map((id) => (id ? doc.getElementById(id) : null)).filter((x): x is HTMLElement => !!x)
  const aria = norm(by.map(wordsOf).join(' ')) || norm(el.getAttribute('aria-label'))
  if (aria) return aria
  if (el.matches(PUSH)) return norm((el as HTMLInputElement).value) || ((el as HTMLInputElement).type === 'submit' ? 'Submit' : '')
  const title = norm(el.getAttribute('title'))
  if (el.matches(FIELDS)) return norm([...(el as HTMLInputElement).labels ?? []].map(wordsOf).join(' ')) || norm(el.getAttribute('placeholder')) || title
  if (!el.matches(`${BUTTON}, ${LINK}, ${HEADING}`)) return ''
  return wordsOf(el) || norm(el.querySelector('img[alt]')?.getAttribute('alt')) || title
}

/** A checkbox the design hides behind its own label is, for a person, that label. */
function stand(el: Element): Element {
  if (!el.matches(FIELD) || (shown(el) && !tiny(el))) return el
  return [...(el as HTMLInputElement).labels ?? []].find((l) => shown(l) && !tiny(l)) ?? el
}

interface Named { el: Element; name: string }
/** Every name the document has, by rule, read once for a whole answer. */
type Book = Record<'part' | 'testid' | 'label' | 'figure', Named[]> & { doc: Document }
function read(doc: Document): Book {
  const all = (sel: string) => [...doc.querySelectorAll(sel)]
  const attr = (a: string) => all(`[${a}]`).map((el) => ({ el, name: el.getAttribute(a)! }))
  let figure: Named[] | undefined
  const book = {
    doc, part: attr('data-part'), testid: attr('data-testid'),
    label: all(`${CONTROL}, ${HEADING}, [aria-label]`).filter((el) => !typed(el)).map((el) => ({ el: stand(el), name: labelOf(el) })).filter((x) => x.name && !tiny(x.el)),
    // looked for only when asked: a list, or a name no other rule had
    get figure() { return (figure ??= pictures(book)) },
  }
  return book
}

/** The pictures a person would point at (spec 48 Part F): 48 px or more both ways, the outermost of those nested (a
 *  figure, not its image), in document order - each by its alt, aria-label, title or caption, else `figure <n>`. */
function pictures(book: Omit<Book, 'figure'>): Named[] {
  const big = [...book.doc.querySelectorAll(PICTURE)].filter((el) => { const r = el.getBoundingClientRect(); return r.width >= PICTURE_MIN && r.height >= PICTURE_MIN && !typed(el) })
  const all = new Set(big)
  const outer = big.filter((el) => { for (let p = el.parentElement; p; p = p.parentElement) if (all.has(p)) return false; return true })
  // a caption the person can type in is theirs: never a name (nor one with a field or an editable in it)
  const caption = (el: Element) => {
    const c = (el.matches('figure') ? el : el.closest('figure'))?.querySelector('figcaption')
    return c && !written(c) && !c.querySelector(`${FIELD}, ${EDITABLE}`) ? wordsOf(c) : ''
  }
  // ...and nothing inside what the person can type in names it either: an image pasted into an editable caption
  const own = (el: Element | null | undefined): el is Element => !!el && !written(el)
  const attr = (el: Element, a: string) => (own(el) ? norm(el.getAttribute(a)) : '')
  const words = (el: Element) => attr(el, 'alt') || attr([...el.querySelectorAll('img[alt]')].find(own) ?? el, 'alt') || attr(el, 'aria-label') || attr(el, 'title') || caption(el)
  // a name another element already has by an earlier rule (a heading "Venue", a part "figure 1"): the picture goes by a
  // number no one has, so every name listed finds its own
  const claimed = new Map<string, Element>()
  for (const x of [...book.part, ...book.testid, ...book.label]) if (!claimed.has(x.name.toLowerCase())) claimed.set(x.name.toLowerCase(), x.el)
  const free = (name: string, el: Element) => { const by = claimed.get(name.toLowerCase()); return !by || by === el }
  return outer.map((el, i) => {
    let name = words(el)
    if (!name || !free(name, el)) { let n = i + 1; while (!free(`figure ${n}`, el)) n++; name = `figure ${n}` }
    if (!claimed.has(name.toLowerCase())) claimed.set(name.toLowerCase(), el)
    return { el, name }
  })
}

/** A link in a heading, a heading in a button: one thing with one label - the one that acts, else the outer. */
function whole(els: Element[]): Element[] {
  const acts = (el: Element) => el.matches(CONTROL)
  return els.filter((el) => !els.some((o) => o !== el && (acts(o) === acts(el) ? o.contains(el) : acts(o) && (o.contains(el) || el.contains(o)))))
}

/** What a name means here: the first rule with a match, and all its matches in document order. */
function resolve(book: Book, name: string, hands = false): { by: By; els: Element[] } {
  const q = norm(name).toLowerCase()
  if (!q) return { by: 'words', els: [] }
  // shown ones first; one still transparent (an entrance to come, a control that shows on hover) only where none is
  const seenFirst = (els: Element[]) => { const u = [...new Set(els)], on = u.filter(shown); return on.length ? on : u.filter(rendered) }
  for (const by of ['part', 'testid', 'label', 'figure'] as const) {
    const els = seenFirst(book[by].filter((x) => (by === 'label' || by === 'figure' ? x.name.toLowerCase() === q : x.name === name)).map((x) => x.el))
    if (els.length) return { by, els: by === 'label' ? whole(els) : els }
  }
  return { by: 'words', els: hands || !book.doc.body ? [] : matching(() => byWords(name, book.doc.body, `${SKIP}, ${FIELD}, ${EDITABLE}`)) }
}

// ---- what is said back: the one projection

const nameOf = (el: Element, name: string, by: By): string => (by === 'part' ? name : ofSecret(el) ? MASK : name.length > TEXT_MAX ? `${name.slice(0, TEXT_MAX - 1)}…` : name)
const textOf = (el: Element): string => (sensitive(el) ? '' : wordsOf(el).slice(0, TEXT_MAX))
/** What tells one of several from the others: its own words, else the words around it. */
function around(el: Element, name: string): string {
  for (let p: Element | null = el; p && p !== p.ownerDocument.body; p = p.parentElement) {
    const t = textOf(p)
    if (t && t.toLowerCase() !== norm(name).toLowerCase()) return t
  }
  return ''
}
const option = (el: Element, name: string, nth?: number): Option => {
  const text = around(el, name)
  return { name, ...(nth ? { nth } : {}), ...(text ? { text } : {}) }
}
/** For a refusal's own words. */
const said = (el: Element): string => {
  const part = el.getAttribute('data-part'), label = part ?? labelOf(el)
  return label ? `“${nameOf(el, label, part ? 'part' : 'label')}”` : `that ${roleOf(el)}`
}

function roleOf(el: Element): string {
  const role = el.getAttribute('role')
  if (role) return role
  if (el.matches(HEADING)) return 'heading'
  if (el.matches(FIELDS)) return el.matches('select') ? 'list' : el.matches(WRITABLE) ? 'field' : (el as HTMLInputElement).type
  return el.matches(BUTTON) ? 'button' : el.matches(LINK) ? 'link' : el.tagName.toLowerCase()
}

/** Parts first, then headings, buttons, links, fields - each once, by the name that means it. */
function rows(book: Book, only = ''): (Named & { by: By })[] {
  const { doc } = book
  const out = new Map<Element, Named & { by: By }>()
  const add = (el: Element, name: string, by: By) => { if (name && !out.has(el) && rendered(el)) out.set(el, { el, name, by }) }
  for (const x of book.part) add(x.el, x.name, 'part')
  const ids = new Map(book.testid.map((x) => [x.el, x.name])), labels = new Map(book.label.map((x) => [x.el, x.name]))
  for (const kind of [HEADING, BUTTON, LINK, FIELDS]) for (const own of doc.querySelectorAll(kind)) {
    const el = stand(own)
    if (typed(el) || tiny(el)) continue
    const id = ids.get(el)
    if (id) add(el, id, 'testid'); else add(el, labels.get(el) ?? '', 'label')
  }
  for (const x of book.figure) add(x.el, ids.get(x.el) ?? x.name, ids.has(x.el) ? 'testid' : 'figure')
  const q = norm(only).toLowerCase()
  if (!q) return [...out.values()]
  const has = (x: Named & { by: By }) => `${nameOf(x.el, x.name, x.by)} ${textOf(x.el)}`.toLowerCase().includes(q)
  const hits = [...out.values()].filter(has)
  // ...and the plain words that hold it, where no row of their own does
  for (const el of resolve({ doc, part: [], testid: [], label: [], figure: [] }, only).els)
    if (!hits.some((x) => x.el.contains(el) || el.contains(x.el))) hits.push({ el, name: textOf(el), by: 'words' })
  return hits
}

const missing = (book: Book, name: string, hands?: boolean): Fail => {
  const options: Option[] = []
  for (const x of rows(book)) {
    if (options.length >= OPTIONS_MAX) break
    if (ofSecret(x.el) && x.by !== 'part' || (hands && x.by === 'label' && !x.el.matches(`${CONTROL}, label`))) continue
    const { els } = resolve(book, x.name, hands), i = els.indexOf(x.el)
    if (i !== -1) options.push(option(x.el, x.name, els.length > 1 ? i + 1 : undefined))
  }
  return fail('missing', `nothing here is called “${name}”${hands ? ' that can be used' : ''}`, options)
}

// ---- where it is

const opacityOf = (el: Element): number => { let o = 1; for (let p: Element | null = el; p; p = p.parentElement) o *= Number(realm(el).getComputedStyle(p).opacity); return o }

/** The part of it inside the viewport and every box that clips it, in its document's px; null when none is. */
export function visibleBox(el: Element): Box | null {
  return clipped(el, el.getBoundingClientRect())
}
/** A box's part that shows: cut by every box that clips it - their client boxes, inside borders and scrollbars - and the
 *  viewport's. */
function clipped(el: Element, from: Box, any = false): Box | null {
  const win = realm(el), doc = el.ownerDocument
  let { left, top, right, bottom } = from
  const cut = (b: Box, x = true, y = true) => {
    if (x) { left = Math.max(left, b.left); right = Math.min(right, b.right) }
    if (y) { top = Math.max(top, b.top); bottom = Math.min(bottom, b.bottom) }
  }
  let position = win.getComputedStyle(el).position
  // the page's own overflow is the viewport's: cut below
  for (let p = el.parentElement; p && p !== doc.body && p !== doc.documentElement && position !== 'fixed'; p = p.parentElement) {
    const s = win.getComputedStyle(p)
    // a box clips what is placed within it: an absolute element leaves the plain boxes between it and its own
    if (position === 'absolute' && s.position === 'static' && s.transform === 'none') continue
    const x = s.overflowX !== 'visible', y = s.overflowY !== 'visible'
    if ((x || y) && s.display !== 'contents') cut(clientBox(p), x, y)
    position = s.position
  }
  cut(pageBox(doc))
  return any || (right - left > 0 && bottom - top > 0) ? { left, top, right, bottom } : null
}
/** What shows of an element's content: its box inside its borders and scrollbars. */
function clientBox(el: Element): Box {
  const r = el.getBoundingClientRect(), left = r.left + el.clientLeft, top = r.top + el.clientTop
  return { left, top, right: left + el.clientWidth, bottom: top + el.clientHeight }
}
/** The viewport, its scrollbars aside. */
const pageBox = (doc: Document): Box => ({ left: 0, top: 0, right: doc.documentElement.clientWidth, bottom: doc.documentElement.clientHeight })
/** spec 48 Part F: what a scroller shows of what it holds - the page's viewport, or a scroller's client box cut by what
 *  clips it (none: an empty box at its corner). The one view that `view`, each element's `box`, and where `scroll` puts a
 *  part, all read. */
function viewOf(s: Element): Box {
  if (s === pageOf(s.ownerDocument)) return pageBox(s.ownerDocument)
  const c = clientBox(s), v = clipped(s, c, true)!
  // each way on its own: one cut away entirely (the scroller out of view that way) is its whole span - a scroller around
  // it brings it in
  return { ...(v.right - v.left > 0 ? { left: v.left, right: v.right } : { left: c.left, right: c.right }), ...(v.bottom - v.top > 0 ? { top: v.top, bottom: v.bottom } : { top: c.top, bottom: c.bottom }) }
}
/** Half a pixel: what subpixel layout may leave between two edges that meet. */
const EDGE = 0.5

/** Can the person see it now: shown, and half of it (or a half view of it, when it is taller) in view. */
function seen(el: Element): boolean {
  if (!el.isConnected || !shown(el)) return false
  const b = visibleBox(el)
  if (!b) return false
  const r = el.getBoundingClientRect(), win = realm(el)
  return b.right - b.left >= Math.min(r.width, win.innerWidth) / 2 && b.bottom - b.top >= Math.min(r.height, win.innerHeight) / 2
}

/** The finite animations running in a document - its entrances, a view transition; an endless or a longer one is the
 *  design's own. (An animation still in its delay runs: a staggered entrance is waited for whole.) */
const finite = (doc: Document): Animation[] => doc.getAnimations().filter((a) => a.playState === 'running' && Number((a.effect as KeyframeEffect | null)?.getComputedTiming().endTime) <= ENTRANCE_MS)

/** spec 48 Part F: how much of it the person sees - all of it, some, or none (laid out, not transparent, in the view and
 *  every box that clips it) */
function seenHow(el: Element): DriveElement['seen'] {
  const b = el.isConnected && shown(el) && opacityOf(el) > 0.05 ? visibleBox(el) : null
  if (!b) return 'out'
  const r = el.getBoundingClientRect()
  return b.right - b.left >= r.width - EDGE && b.bottom - b.top >= r.height - EDGE ? 'full' : 'part'
}

/** The entrances and transitions still moving it, or a view transition over the whole page. */
function entrances(el: Element): Animation[] {
  return finite(el.ownerDocument).filter((a) => {
    const on = (a.effect as KeyframeEffect | null)?.target
    return !!on && (on.contains(el) || el.contains(on))
  })
}

async function untilStill(doc: Document, ctx: Ctx, o: { by: number; same: () => boolean }): Promise<boolean> {
  const root = doc.documentElement
  let since = 0
  for (let first = true; ctx.alive() && !ctx.signal.aborted && o.same(); first = false) {
    // the first look may answer whatever time is left; a later one (a frame may come late) only before `by`
    if (!first && Date.now() >= o.by) return false
    // a deck's entrances start once its slide has arrived (stage/main.tsx): until then nothing of them runs yet
    const armed = !root.hasAttribute('data-sl-play') || root.hasAttribute('data-sl-entered')
    const moving = finite(doc)
    // finished at once - never past a deadline: on the first look the command's, then `by` (one that cannot be - a
    // playback rate of 0 - is left as it is)
    if (armed && ctx.still) {
      const by = first ? ctx.by ?? Infinity : o.by
      for (const a of moving) {
        if (Date.now() >= by) return false   // each one may take a while: none past the deadline
        try { a.finish() } catch { /* InvalidStateError */ }
      }
      return Date.now() < by
    }
    if (armed && !moving.length) { since ||= performance.now(); if (performance.now() - since >= QUIET_MS) return true } else since = 0
    await nextFrame()
  }
  return false
}

async function untilSeen(el: Element, ctx: Ctx): Promise<boolean> {
  let was = '', since = 0
  while (ctx.alive() && !ctx.signal.aborted && el.isConnected) {
    // nobody looks at a page in the background, and its animations stand still: laid out is all there is to wait for
    if (!pageShown() && rendered(el)) return true
    const moving = entrances(el)
    if (ctx.still) for (const a of moving) a.finish()
    if (seen(el)) {
      since ||= performance.now()
      const r = el.getBoundingClientRect(), now = `${r.left},${r.top},${r.width},${r.height},${opacityOf(el)}`
      // at rest: nothing animates it, and a script (a spring) left it where the frame before had it
      if ((ctx.still || !moving.length) && (now === was || performance.now() - since > RESTLESS_MS)) return true
      was = now
    } else since = 0
    await nextFrame()
  }
  return false
}

// ---- scrolling

const pageOf = (doc: Document): Element => doc.scrollingElement ?? doc.documentElement
const room = (s: Element): number => s.scrollHeight - s.clientHeight
const can = (o: string) => o === 'auto' || o === 'scroll'
/** It moves what it holds: as a person scrolls it (`auto`, `scroll`) - or, `held`, down a box that hides what overflows
 *  it, which a script moves as the browser's own scrollIntoView does. An app whose page stands still (`html, body, #root
 *  { height: 100%; overflow: hidden }`) holds a tall frame there - a Doc, a transcript that grew - and nothing else brings
 *  its foot into view. Never across: a box hidden that way is a line cut short, or a carousel's own. */
function scrolls(el: Element, held = false): boolean {
  const win = realm(el), s = win.getComputedStyle(el), doc = el.ownerDocument
  // the body's own overflow is the viewport's, unless <html> has one of its own
  if (el === doc.body && win.getComputedStyle(doc.documentElement).overflow === 'visible') return false
  return ((can(s.overflowY) || (held && s.overflowY === 'hidden')) && room(el) > EDGE) || (can(s.overflowX) && el.scrollWidth - el.clientWidth > EDGE)
}
/** What scrolls it, from the inside out - a box that only hides what it holds too; the page last. */
function scrollersOf(el: Element): Element[] {
  const win = realm(el), page = pageOf(el.ownerDocument), out: Element[] = []
  for (let p: Element | null = el; p && p !== page && p !== el.ownerDocument.documentElement; p = p.parentElement) {
    if (p !== el && scrolls(p, true)) out.push(p)
    if (win.getComputedStyle(p).position === 'fixed') return out   // the page under it does not move it
  }
  return [...out, page]
}
/** Down, how it moves what it holds, if it holds more than it shows: as a person scrolls it (`auto`, `scroll`), or for a
 *  script alone (`hidden`, `scrolls` held). The page's own overflow is <html>'s, else the body's. */
function down(el: Element): 'person' | 'held' | null {
  if (room(el) <= EDGE) return null
  const win = realm(el), doc = el.ownerDocument, html = win.getComputedStyle(doc.documentElement).overflowY
  if (el === pageOf(doc)) {
    const way = html !== 'visible' || !doc.body ? html : win.getComputedStyle(doc.body).overflowY
    return way === 'hidden' || way === 'clip' ? 'held' : 'person'
  }
  if (el === doc.body && html === 'visible') return null
  const y = win.getComputedStyle(el).overflowY
  return can(y) ? 'person' : y === 'hidden' ? 'held' : null
}
/** The view: the page a person scrolls - else, in an app whose page stands still, what holds its content. Of the boxes in
 *  view that hold more than they show, in page order: a person's scroller holds whatever is inside it; a box that only
 *  hides gives way to one in it that holds more while it has not moved - once it has, it is the view, a list or a cropped
 *  picture coming into view in it or not - or when it hides next to nothing (the page's 8 px of body margin, to the #root
 *  holding the whole Doc) - and only to one showing half as much as it at least. Of those side by side, the largest. */
function mainScroller(doc: Document): Element {
  const page = pageOf(doc), at = down(page)
  if (at === 'person') return page
  type Box = { el: Element; r: number; size: number; person: boolean }
  const v = pageBox(doc), all: Box[] = at ? [{ el: page, r: room(page), size: (v.right - v.left) * (v.bottom - v.top), person: false }] : []
  // one pass, each measured once
  for (const el of doc.querySelectorAll('body, body *')) {
    const how = el === page ? null : down(el)
    // a collapsed box (its border aside), one hidden or transparent: none
    if (!how || !el.clientHeight || !shown(el) || opacityOf(el) <= 0.05) continue
    const b = visibleBox(el), size = b ? (b.right - b.left) * (b.bottom - b.top) : 0
    if (size) all.push({ el, r: room(el), size, person: how === 'person' })   // out of view: none
  }
  const kept: Box[] = []
  for (const c of all) {
    if (all.some((o) => o.person && o !== c && o.el.contains(c.el))) continue
    const i = kept.findIndex((k) => k.el.contains(c.el))
    if (i === -1) kept.push(c)
    // ...and only to one that shows as much as half of it: never a picture cropped in it
    else if (c.r > kept[i]!.r && c.size >= kept[i]!.size / 2 && (kept[i]!.r < kept[i]!.el.clientHeight / 10 || kept[i]!.el.scrollTop <= EDGE)) kept[i] = c
  }
  return kept.reduce<Box | null>((a, c) => (!a || c.size > a.size ? c : a), null)?.el ?? page
}
/** Some of it is in the view and inside every box that clips it - a box with no size, where it sits. */
function inView(el: Element): boolean {
  const r = el.getBoundingClientRect(), b = clipped(el, r, true)!
  return r.width && r.height ? b.right - b.left > 0 && b.bottom - b.top > 0 : b.right >= b.left && b.bottom >= b.top
}

interface Move { of: Element; top: number; left: number }
/** Where each scroller must be for the element to sit in the middle of the view (its top near the top, when it is
 *  taller). Worked out here: scrollIntoView goes on up through the iframe and moves the shell. */
function movesTo(el: Element, align: Align = 'center'): Move[] {
  const page = pageOf(el.ownerDocument)
  let { left, top, width, height } = el.getBoundingClientRect()
  return scrollersOf(el).map((s) => {
    // what the scroller shows of what it holds (spec 48 Part F): one cut by what clips it shows only that part
    const v = viewOf(s), x = v.left, y = v.top, w = v.right - v.left, h = v.bottom - v.top
    // its top just below the view's top: `top`, and any part taller than the view
    const atTop = top - y - Math.min(64, h / 10)
    // nearest: no move when all of it shows (to half a pixel), else the least that shows it whole - both ways
    const least = (at: number, size: number, from: number, room: number) => at < from - EDGE ? at - from : at + size > from + room + EDGE ? at + size - (from + room) : 0
    const dy = height > h || align === 'top' ? atTop : align === 'center' ? top + height / 2 - (y + h / 2) : least(top, height, y, h)
    const dx = width > w ? left - x : align === 'nearest' ? least(left, width, x, w)
      : left >= x && left + width <= x + w ? 0 : left + width / 2 - (x + w / 2)
    // across, in the scroller's own range: right to left runs from minus its travel to 0 - never a box that only hides
    // what it holds (`scrolls`)
    const across = s.scrollWidth - s.clientWidth, rtl = realm(s).getComputedStyle(s).direction === 'rtl'
    const side = s === page || scrolls(s) ? Math.max(rtl ? -across : 0, Math.min(rtl ? 0 : across, s.scrollLeft + dx)) : s.scrollLeft
    const to = { of: s, top: Math.max(0, Math.min(room(s), s.scrollTop + dy)), left: side }
    top -= to.top - s.scrollTop; left -= to.left - s.scrollLeft   // the next one out finds it there
    return to
  })
}

const KEPT = 'the frame keeps it where it was (a snap point, or its own scrolling): scroll by more, or to a part by its name'
/** What an animation moves a box by: where it is, not how it looks. */
const PLACES = /^(transform|translate|scale|rotate|top|left|right|bottom|inset|margin)/i
/** The last move each scroller was sent on. */
const sent = new WeakMap<Element, Move>()
/** Goes there, and is back when everything has come to rest; false when the command ended, stopped where it was. */
async function go(moves: Move[], ctx: Ctx): Promise<boolean> {
  if (!moves.length) return true
  const win = realm(moves[0]!.of)
  const still = ctx.still || !pageShown() || win.matchMedia('(prefers-reduced-motion: reduce)').matches
  for (const m of moves) { sent.set(m.of, m); m.of.scrollTo({ top: m.top, left: m.left, behavior: still ? 'instant' : 'smooth' }) }
  const at = () => moves.map((m) => `${m.of.scrollTop},${m.of.scrollLeft}`).join()
  const there = () => moves.every((m) => Math.abs(m.of.scrollTop - m.top) <= 1 && Math.abs(m.of.scrollLeft - m.left) <= 1)
  // at rest: where it was sent - or, where the page would not go there (a snap point, a page that shrank), not moving
  // for longer than a smooth scroll takes to set off
  for (let was = '', same = 0; same < (there() ? 1 : still ? 2 : 20);) {
    if (!ctx.alive() || ctx.signal.aborted) {
      // stopped where it is - unless a newer command has sent it on since
      for (const m of moves) if (sent.get(m.of) === m) m.of.scrollTo({ top: m.of.scrollTop, left: m.of.scrollLeft, behavior: 'instant' })
      return false
    }
    await nextFrame()
    const now = at()
    same = now === was ? same + 1 : 0
    was = now
  }
  // at rest as the command ended: nothing more of it, a retry included
  return ctx.alive() && !ctx.signal.aborted
}

async function scroll(doc: Document, o: Parameters<ElementOps['scroll']>[1], ctx: Ctx): Promise<Done<{ edge?: true }>> {
  if (!ctx.alive()) return ended()
  if ('by' in o || o.to === 'top' || o.to === 'bottom') {
    const inside = 'by' in o ? o.in : undefined
    // around a part: the nearest a person scrolls (never a picture cropped in it), else the nearest that only hides
    const around = inside ? [inside, ...scrollersOf(inside)].filter((s) => down(s)) : []
    // (a fixed box with nothing to scroll in it: never the page under it)
    const of = inside ? around.find((s) => down(s) === 'person') ?? around[0] : mainScroller(doc)
    // nothing holds more than it shows: a plain ok would say it moved
    if (!of || room(of) <= EDGE) return fail('failed', inside ? `nothing around ${said(inside)} scrolls` : 'nothing in this frame scrolls: all of it is in view')
    // already at the end it heads to: nowhere to go, as the arrows say it
    const way = 'by' in o ? Math.sign(o.by) : o.to === 'top' ? -1 : 1, from = of.scrollTop
    if (way > 0 ? from >= room(of) - EDGE : way < 0 && from <= EDGE) return { ok: true, edge: true }
    // a screen is what shows of it: a scroller half cut away moves by the half that shows
    const v = viewOf(of), screen = v.bottom - v.top > 0 ? v.bottom - v.top : of.clientHeight
    const top = 'by' in o ? Math.max(0, Math.min(room(of), from + o.by * screen)) : o.to === 'top' ? 0 : room(of)
    if (!(await go([{ of, top, left: of.scrollLeft }], ctx))) return ended()
    // the page put it back (a snap point), or its own script took it the other way: it did not move as asked
    return way && (of.scrollTop - from) * way <= EDGE ? fail('failed', KEPT) : OK
  }
  // once more when the page grew on the way (pictures loading as they come into view)
  let asked: { of: Element; top: number; left: number; to: Move }[] | null = null
  for (let i = 0; i < 3; i++) {
    const moves = movesTo(o.to, o.align).filter((m) => Math.abs(m.top - m.of.scrollTop) > EDGE || Math.abs(m.left - m.of.scrollLeft) > EDGE)
    if (!moves.length) break
    asked ??= moves.map((m) => ({ of: m.of, top: m.of.scrollTop, left: m.of.scrollLeft, to: m }))
    if (!(await go(moves, ctx))) return ended()
  }
  const el = o.to
  if (!el.isConnected) return fail('missing', 'that element is gone')
  // sent on, and nothing went the way it was sent: kept where it was (a snap point), or taken back - a sliver of it in
  // view is not what was asked
  const toward = (now: number, from: number, to: number) => (now - from) * Math.sign(to - from) > EDGE
  if (asked?.every((m) => !toward(m.of.scrollTop, m.top, m.to.top) && !toward(m.of.scrollLeft, m.left, m.to.left))) return fail('failed', KEPT)
  // still out of view: nothing that holds it can move it there (it fits, and something else cuts it off) - unless an
  // entrance is still moving it in (its own, or one around it: never a fade)
  const moving = entrances(el).some((a) => (a.effect as KeyframeEffect | null)?.target?.contains(el) && (a.effect as KeyframeEffect).getKeyframes().some((k) => Object.keys(k).some((p) => PLACES.test(p))))
  return inView(el) || moving ? OK : fail('failed', `${said(el)} cannot be scrolled into view`)
}

// ---- hands

/** Why it cannot be used now, or null. */
function refused(el: Element, ctx: Ctx): Fail | null {
  if (!ctx.alive()) return ended()
  if (!el.isConnected) return fail('missing', 'that element is gone')
  if (disabled(el)) return fail('failed', `${said(el)} is disabled`)
  if (!shown(el)) return fail('failed', `${said(el)} is not visible`)
  if (!seen(el)) return fail('failed', `${said(el)} is off screen: scroll to it first`)
  // the inspector takes every click then, and makes a comment or a path of it
  if ((realm(el) as { __mvPick?: boolean }).__mvPick) return fail('failed', 'comment mode or the Target is on: it would take the click')
  return null
}
function disabled(el: Element): boolean {
  const control = (el as HTMLLabelElement).control ?? el.closest(CONTROL) ?? el
  return control.matches(':disabled') || !!control.closest('[aria-disabled="true"], [inert]')
}

/** A point of it that a press would reach, and what is there: its middle, else the middle of one of its lines (a link
 *  wrapped over two). Null: something lies over it. */
export function reach(el: Element): { x: number; y: number; on: Element } | null {
  const own = el.closest(CONTROL) ?? el
  const mine = (h: Element) => own.contains(h) || ((el as HTMLInputElement).labels && [...(el as HTMLInputElement).labels!].some((l) => l.contains(h)))
  for (const b of [visibleBox(el), ...el.getClientRects()]) {
    if (!b) continue
    const x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2
    const on = el.ownerDocument.elementFromPoint(x, y)
    if (on && mine(on)) return { x, y, on }
  }
  return null
}

/** Where a link of the frame's leads: nowhere new (`in`), to another page of this server (`page` - its own handler may
 *  still take it), or out of the canvas altogether. */
function leads(link: Element): 'in' | 'page' | 'out' {
  if (link.closest('[data-goto]')) return 'in'
  const doc = link.ownerDocument, href = link.getAttribute('href') ?? ''
  let to: URL
  try { to = new URL(href, doc.baseURI) } catch { return 'in' }
  if (to.protocol === 'javascript:') return 'in'
  if (to.origin !== doc.location.origin || link.hasAttribute('download') || !['', '_self'].includes(link.getAttribute('target') ?? '')) return 'out'
  return href.includes('#') && to.pathname === doc.location.pathname && to.search === doc.location.search ? 'in' : 'page'
}

/** Runs it with the frame held in place: a link or a form that nothing of the prototype's took would load another page
 *  over it. True when one was stopped. */
function heldBack(win: Realm, act: () => void): boolean {
  let held = false
  const stop = (e: Event) => {
    if (e.defaultPrevented) return
    const t = e.target as Element
    const link = e.type === 'click' ? t.closest?.('a[href]') : null
    if (e.type === 'submit' ? ((e as SubmitEvent).submitter?.getAttribute('formmethod') ?? t.getAttribute('method'))?.toLowerCase() !== 'dialog' : link && leads(link) !== 'in') { e.preventDefault(); held = true }
  }
  win.addEventListener('click', stop)
  win.addEventListener('submit', stop)
  try { act() } finally { win.removeEventListener('click', stop); win.removeEventListener('submit', stop) }
  return held
}
const OUT = 'leads out of the canvas'

/** A press and its release, as the browser sends them for a mouse. */
function press(win: Realm, { x, y, on }: { x: number; y: number; on: Element }): void {
  const doc = on.ownerDocument
  const fire = (t: Element, type: string, more: PointerEventInit = {}) => {
    const init = { bubbles: !/enter$/.test(type), cancelable: !/enter$/.test(type), composed: true, view: win, clientX: x, clientY: y, button: 0, ...more }
    return t.dispatchEvent(type.startsWith('pointer') ? new win.PointerEvent(type, { pointerId: 1, pointerType: 'mouse', isPrimary: true, ...init }) : new win.MouseEvent(type, init))
  }
  for (const type of ['pointerover', 'pointerenter', 'mouseover', 'mouseenter', 'pointermove', 'mousemove']) fire(on, type)
  const mouse = fire(on, 'pointerdown', { buttons: 1 })   // a pointerdown prevented: no mouse events follow, the click does
  if (mouse && fire(on, 'mousedown', { buttons: 1, detail: 1 })) {
    const focus = on.closest<HTMLElement>(`${CONTROL}, [tabindex]`)
    if (focus) focus.focus({ preventScroll: true }); else (doc.activeElement as HTMLElement | null)?.blur?.()
  }
  // the press may have put something else there (a menu): the release lands on it, and the click on what holds both
  const up = doc.elementFromPoint(x, y) ?? on
  fire(up, 'pointerup')
  if (mouse) fire(up, 'mouseup', { detail: 1 })
  let both: Element | null = on
  while (both && !both.contains(up)) both = both.parentElement
  if (both) fire(both, 'click', { detail: 1 })
}

/** The press at a point given: there, if it still lands on the element - else nowhere. */
function pressAt(el: Element, p?: { x: number; y: number }): ReturnType<typeof reach> {
  if (!p) return reach(el)
  const on = el.ownerDocument.elementFromPoint(p.x, p.y), own = el.closest(CONTROL) ?? el
  const mine = !!on && (own.contains(on) || [...((el as HTMLInputElement).labels ?? [])].some((l) => l.contains(on)))
  return mine ? { ...p, on: on! } : null
}
function pointOf(el: Element, act: 'click' | 'type'): { x: number; y: number } | null {
  const at = reach(act === 'type' ? fieldOf(el) ?? el : el)
  return at && { x: at.x, y: at.y }
}

async function click(el: Element, ctx: Ctx, p?: { x: number; y: number }, dispatch: (fn: () => void) => void = (fn) => fn()): Promise<Done> {
  const no = refused(el, ctx)
  if (no) return no
  const at = pressAt(el, p)
  if (!at) return fail('failed', `something covers ${said(el)}`)
  const link = at.on.closest('a[href]')
  if (link && leads(link) === 'out') return fail('failed', `${said(el)} ${OUT}`)
  return heldBack(realm(el), () => dispatch(() => press(realm(el), at))) ? fail('failed', `${said(el)} ${OUT}`) : OK
}

const WRITABLE = `textarea, ${EDITABLE}, input:not(${['hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file', 'range', 'color', 'date', 'time', 'datetime-local', 'month', 'week'].map((t) => `[type="${t}" i]`).join(', ')})`
/** The text field meant: the element, the one its label is for, or the only one inside it (a part around a field). */
export function fieldOf(el: Element): HTMLElement | null {
  const own = [el, (el as HTMLLabelElement).control].find((x) => x?.matches(WRITABLE))
  if (own) return own as HTMLElement
  const inside = el.querySelectorAll<HTMLElement>(WRITABLE)
  return inside.length === 1 ? inside[0]! : null
}

async function type(el: Element, text: string, o: { enter?: boolean; at?: { x: number; y: number }; dispatch?: (fn: () => void) => void }, ctx: Ctx): Promise<Done> {
  const field = fieldOf(el)
  if (!field) return fail('failed', `${said(el)} is not a text field`)
  const no = refused(field, ctx)
  if (no) return no
  if (!pressAt(field, o.at)) return fail('failed', `something covers ${said(field)}`)
  const win = realm(field), input = field as HTMLInputElement | HTMLTextAreaElement
  const plain = field.matches(FIELD)
  if ((plain && input.readOnly) || field.getAttribute('aria-readonly') === 'true') return fail('failed', `${said(field)} is read only`)
  // the edit is a press too: a prototype that acts on input (a link clicked from its handler) acts inside the dispatch
  const dispatch = o.dispatch ?? ((fn: () => void) => fn())
  let took = true
  dispatch(() => {
  field.focus({ preventScroll: true })
  if (plain) {
    // the prototype's own setter: React keeps one on the element, and takes a value set through it as already known
    const proto = field.matches('textarea') ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype
    const value = input.maxLength >= 0 ? text.slice(0, input.maxLength) : text
    Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, value)
    took = !value || !!input.value
    field.dispatchEvent(new win.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertReplacementText', data: value }))
    field.dispatchEvent(new win.Event('change', { bubbles: true }))
  } else {
    // an editor hears the browser's own editing events, over everything it holds
    win.getSelection()?.selectAllChildren(field)
    if (!field.ownerDocument.execCommand(text ? 'insertText' : 'delete', false, text) && text) {
      field.textContent = text
      field.dispatchEvent(new win.InputEvent('input', { bubbles: true, composed: true, inputType: 'insertText', data: text }))
    }
  }
  })
  if (!took) return fail('failed', `${said(field)} does not take that text`)   // words in a number field
  return o.enter ? enter(field, ctx, o.dispatch) : OK
}

/** One Enter; the field's form goes only where nothing took it. */
async function enter(field: HTMLElement, ctx: Ctx, dispatch: (fn: () => void) => void = (fn) => fn()): Promise<Done> {
  const win = realm(field)
  const holds = () => (field.matches(FIELD) ? (field as HTMLInputElement).value : field.textContent)
  await nextFrame()   // a controlled field has rendered what was typed: its handler reads it
  if (!ctx.alive()) return ended()
  const before = holds()
  const send = (type: string) => field.dispatchEvent(new win.KeyboardEvent(type, { key: 'Enter', code: 'Enter', keyCode: 13, charCode: type === 'keypress' ? 13 : 0, bubbles: true, cancelable: true, composed: true }))
  let free = false
  dispatch(() => { free = send('keydown') && send('keypress'); if (field.isConnected) send('keyup') })
  await nextFrame()
  // taken: prevented, or sent by a handler that did not say so - it cleared the field or left the screen
  if (!free || !field.isConnected || holds() !== before) return OK
  if (!ctx.alive()) return ended()
  const form = (field as HTMLInputElement).form ?? field.closest('form')
  if (!form) return OK
  // as the browser does it: a click on the form's own button
  const button = [...form.elements].find((b) => (b as HTMLButtonElement).type === 'submit') as HTMLButtonElement | undefined
  if (button?.disabled) return fail('failed', `${said(button)}, the form's button, is disabled`)
  return heldBack(win, () => dispatch(() => { if (button) button.click(); else form.requestSubmit() })) ? fail('failed', `the form ${OUT}`) : OK
}

export const elements: ElementOps = {
  find(doc, el, { hands = false } = {}) {
    const { name, nth } = typeof el === 'string' ? { name: el, nth: 0 } : el
    const book = read(doc)
    const { by, els } = resolve(book, name, hands)
    if (!els.length) return missing(book, name, hands)
    // a heading may say the same as the one button: hands mean the button. The numbers stay those of every match
    const usable = hands && by === 'label' ? els.filter((x) => x.matches(`${CONTROL}, label`)) : els
    const one = nth ? els[nth - 1] : usable.length === 1 ? usable[0] : undefined
    if (!one) {
      const among = usable.length ? usable : els
      return fail('several', `${els.length} here are called “${name}”${nth ? `: no number ${nth}` : ''}`, among.slice(0, OPTIONS_MAX).map((x) => option(x, name, els.indexOf(x) + 1)))
    }
    if (hands && disabled(one)) return fail('failed', `${said(one)} is disabled`)
    return { ok: true, el: one, name: nameOf(one, by === 'label' ? labelOf(one) || name : norm(name), by) }
  },
  list(doc, find) {
    const book = read(doc), all = new Map<string, Element[]>()
    // one of several is told by its number, the one `{name, nth}` picks: counted over all of them, listed here or not
    const nth = (el: Element, name: string) => {
      if (!all.has(name)) all.set(name, resolve(book, name).els)
      const els = all.get(name)!, i = els.indexOf(el)
      return els.length > 1 && i !== -1 ? { nth: i + 1 } : {}
    }
    // the view, measured once for the answer: each box from its top left
    const view = viewOf(mainScroller(doc))
    return rows(book, find).slice(0, ELEMENTS_MAX).map(({ el, name, by }) => {
      const r = el.getBoundingClientRect(), where = seenHow(el)
      return { name: nameOf(el, name, by), ...nth(el, name), by, role: roleOf(el), text: textOf(el), onScreen: where !== 'out', seen: where,
        box: { x: Math.round(r.left - view.left), y: Math.round(r.top - view.top), w: Math.round(r.width), h: Math.round(r.height) } }
    })
  },
  seen, untilSeen, untilStill, scroll, pointOf, click, type,
  view(doc) {
    const s = mainScroller(doc), v = viewOf(s)
    return { w: Math.round(v.right - v.left), h: Math.round(v.bottom - v.top), top: Math.round(s.scrollTop), height: s.scrollHeight }
  },
}
