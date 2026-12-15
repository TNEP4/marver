/**
 * The stage's one owner (spec 47, "One moment makes a slide the slide"). A stage is a document in an iframe; the person
 * sees the `live` one. Anything that needs another document - entering play, another board, slides <-> prototype, an
 * Update, a frame made after the stage was served - loads it as a candidate behind the view, hidden and at its final
 * size, and nothing on screen changes until its first frame has committed. Then one store commit moves everything: the
 * frame shown, the board, the pill, the address, what a capture and the recorder read. What the candidate said meanwhile
 * is kept and heard then (`takeSaid`, Play.tsx); a stage let go of is no longer listened to.
 *
 * Within one document the stage swaps frames itself: `showInStage` asks it to, and can call the ask off until it commits.
 *
 * Every ask carries a `Ctx` (drive/contract.ts): read right before each visible effect, so an ask that ended - a newer
 * one, a newer navigation, a command's deadline - changes nothing after.
 */
import { flushSync } from 'react-dom'
import type { StageRecord } from '../stage/main.tsx'
import type { Ctx, Done, Fail, Surface } from './drive/contract.ts'
import { stranded } from './api.ts'
import { bootCancelled, bootLanded, canvasCtl } from './canvas/ctl.ts'
import { perfSeams } from './recorder-seams.ts'
import { recorder } from './recorder.ts'
import { playHooks, sameStage, switchCount, useStore, type PlayBoard, type PlayStage, type Stage, type StoreState } from './store.ts'
import { shownPage } from './page-shown.ts'

type Msg = Record<string, unknown>

/** Past this a stage still loading is said to be, with a way to try again; it is shown all the same if it comes. */
export const SLOW_MS = 12_000
/** A stage warmed ahead is kept this long for the ask it was warmed for. */
export const PARK_MS = 120_000
/** On-screen images get this long to decode before a frame counts as shown: best effort. */
const IMAGES_MS = 300

export const fail = (code: Fail['code'], message: string): Fail => ({ ok: false, code, message })
const OVER = fail('superseded', 'something newer took the stage')
/** The ask has ended - called off, or past its deadline by the clock, whatever timer has not fired yet. */
export const ended = (ctx: Ctx): boolean => ctx.signal.aborted || (ctx.by !== undefined && Date.now() >= ctx.by) || !ctx.alive()

// ---- the documents ---------------------------------------------------------------------------------------------------

const iframes = new Map<number, HTMLIFrameElement>()
export function holdIframe(id: number, el: HTMLIFrameElement | null): void { if (el) iframes.set(id, el); else iframes.delete(id) }

export const liveStage = (): Stage | null => useStore.getState().playStage.live
export const liveIframe = (): HTMLIFrameElement | null => iframes.get(liveStage()?.id ?? -1) ?? null
/** A stage document's own record (null while it loads, or when it is no page of ours). */
export function recordOf(f: HTMLIFrameElement | null | undefined): StageRecord | null {
  try { return (f?.contentWindow as { __mvStage?: StageRecord } | null | undefined)?.__mvStage ?? null } catch { return null }
}
const surfaceIn = (f: HTMLIFrameElement | null | undefined, at?: string | null): Surface | null => {
  const r = recordOf(f), on = at ?? r?.at
  return f && r && on && f.contentWindow && f.contentDocument ? { iframe: f, win: f.contentWindow, doc: f.contentDocument, at: on, boot: r.boot, seq: r.seq } : null
}
/** What the person sees now: while a swap loads, still the frame it will leave. */
export const surfaceNow = (): Surface | null => {
  const s = useStore.getState()
  return s.play ? surfaceIn(liveIframe(), recordOf(liveIframe())?.at ?? s.stageShown?.at) : null
}
/** The stage is same-origin (/__mv/stage/); a fixed target origin keeps anchor bundles from leaking if a link ever
 *  navigates the iframe cross-origin. */
export const postStage = (msg: Msg): void => { liveIframe()?.contentWindow?.postMessage(msg, location.origin) }

// ---- a new document --------------------------------------------------------------------------------------------------

/** The candidate loading now - one at a time - and whose it is: an ask for the same thing takes it over. */
let candidate: { stage: Stage; owner: object; said: Msg[]; up: Promise<Done>; end: (r: Done) => void } | null = null
/** What a candidate said before it was the stage, for the player to hear once it is. */
let toHear: { id: number; said: Msg[] } | null = null
export function takeSaid(id: number): Msg[] {
  const said = toHear?.id === id ? toHear.said : []
  toHear = null
  return said
}

if (typeof window !== 'undefined') {
  window.addEventListener('message', (e: MessageEvent) => {
    const c = candidate, d = e.data as Msg | null
    if (!c || typeof d?.type !== 'string' || e.source !== iframes.get(c.stage.id)?.contentWindow || (e.origin && e.origin !== location.origin)) return
    // what it became, and nothing else: a key, a click or a link of a frame nobody sees is not the person's, then or later
    if (d.type === 'sh:stage-shown' ? d.at !== c.stage.play.at : d.type !== 'sh:stage-ready' && d.type !== 'sh:stage-error') return
    c.said.push(d)
    if (d.type === 'sh:stage-shown') c.end({ ok: true })
    else if (d.type === 'sh:stage-error' && d.fatal) c.end(fail('failed', String(d.message ?? 'the frame failed')))
  })
  // let go of without its ask: play left, or another stage asked for
  useStore.subscribe((s, p) => {
    const id = candidate?.stage.id
    if (id === undefined || s.playStage === p.playStage || s.playStage.next?.id === id || s.playStage.live?.id === id) return
    candidate!.end(OVER)
    candidate = null
  })
}
/** A stage iframe's `load`: a document with no stage in it (nothing answered, another project's page) never shows a frame. */
export function iframeLoaded(stage: Stage, f: HTMLIFrameElement): void {
  if (recordOf(f)) return
  const why = fail('failed', stranded(f) ? 'another canvas answers at this address' : 'the stage did not load')
  if (candidate?.stage.id === stage.id) candidate.end(why)
  else if (liveStage()?.id === stage.id && !stage.up && !stranded(f)) sayFailed(why.message)
}

/** What could not be opened, over what is still on screen. `retry`: by default, a fresh stage at the same place. */
export function sayFailed(message: string, retry: () => void = () => playHooks.update()): void {
  useStore.setState((s) => ({ playStage: { ...s.playStage, failed: { message, retry } } }))
}
export function dismissFailed(): void {
  useStore.setState((s) => ({ playStage: { ...s.playStage, failed: null } }))
  dropNext()
}
/** The candidate goes, unseen. */
function drop(id: number): void {
  if (candidate?.stage.id === id) candidate = null
  useStore.setState((s) => (s.playStage.next?.id !== id ? {} : { playStage: { ...s.playStage, next: null } }))
}

/** Whatever is loading behind the view is not wanted any more. */
export function dropNext(): void {
  const { next } = useStore.getState().playStage
  if (next) { candidate?.end(OVER); drop(next.id) }
}

/** Loads `stage` behind the view, for `owner`, until its first frame is there to see, whole. */
/** The candidate already loading serves this stage: the same board, mode, frame and theme, no edit since it was served. */
const serves = (c: { stage: Stage; said: Msg[] }, stage: Stage): boolean => sameStage(c.stage, stage.board, stage.play) && c.stage.play.at === stage.play.at
  && c.stage.play.theme === stage.play.theme && !stage.src.includes('&r=') && current(c.said)

async function load(stage: Stage, owner: object, ctx: Ctx): Promise<Done> {
  const c = candidate
  if (c && serves(c, stage)) {
    // pressed twice, or warmed ahead: the same document, for this ask
    c.stage = { ...stage, id: c.stage.id, src: c.stage.src }
    c.owner = owner
  } else {
    let end!: (r: Done) => void
    const up = new Promise<Done>((r) => { end = r })
    c?.end(OVER)
    candidate = { stage, owner, said: [], up, end }
  }
  const mine = candidate!
  useStore.setState((s) => ({ playStage: { ...s.playStage, next: mine.stage, failed: null } }))
  // called off: gone at once, whatever its document is still doing
  const off = () => { if (mine.owner === owner && ended(ctx)) { mine.end(OVER); drop(mine.stage.id) } }
  ctx.signal.addEventListener('abort', off, { once: true })
  const poll = setInterval(off, 200)   // a newer navigation sends no signal
  const r = await mine.up
  if (r.ok) {
    // a frame that moves on by itself as it opens is shown where it got to
    const moving = () => { const r = recordOf(iframes.get(mine.stage.id)), w = r?.went; return !!w && w.state !== 'over' && w.error === undefined && (w.state === 'going' || r!.at !== w.at) }
    while (moving() && candidate === mine && !ended(ctx)) await new Promise((r) => setTimeout(r, 16))
    await imagesIn(iframes.get(mine.stage.id))
  }
  clearInterval(poll)
  ctx.signal.removeEventListener('abort', off)
  off()
  return candidate === mine && mine.owner === owner ? r : OVER
}
/** No edit has reached the frame since this document was served. */
function current(said: Msg[]): boolean {
  const shown = said.find((d) => d.type === 'sh:stage-shown'), m = useStore.getState().marks
  return !shown || !m || (shown.epoch === m.epoch && Number(shown.doc) >= (m.doc[String(shown.at)] ?? 0))
}

let landed = false
void bootLanded.then(() => { landed = true })
/** The canvas is on screen, at its own camera: a view to keep. Not while the page opens, nor on a locked bundle, which
 *  has none - there play's dark ground is the view, and the stage's box is drawn once it has something to show. */
export const canvasUp = (): boolean => (landed || bootCancelled()) && canvasCtl.view() !== null

/** What is on its way with the address still to be written for it: the URL stays as it is - the link followed, the entry
 *  gone back to - until the view it ends on is there (App.tsx's projection). */
let unsettled = 0
export const addressWaits = (): boolean => unsettled > 0
/** Holds it until the returned function is called; `again` draws the shell once more, for a move that changed nothing. */
export function holdAddress(): (again?: boolean) => void {
  let held = true
  unsettled++
  return (again) => {
    if (!held) return
    held = false
    unsettled--
    if (again) useStore.setState((s) => (s.play ? { play: { ...s.play } } : { selection: [...s.selection] }))
  }
}

/**
 * A new document for the person to see. `open` reads the board - the one given, read fresh and committed with the stage -
 * and says what to open on it. Resolves once the frame is on screen, or with why the old view stayed.
 */
/** An entry from the canvas is on its way (its board being read, its stage loading): Esc takes it back from the start. */
/** entries asked so far: only the latest says when the question ends */
let asks = 0
export function asking(on: boolean): void { useStore.setState((s) => ({ playStage: { ...s.playStage, asking: on } })) }

export async function bring(o: {
  board?: string
  open: (b: PlayBoard) => Done<{ stage: Stage }>
  ctx: Ctx
  beforeReveal?: (s: Surface) => void
  retry: () => void
  /** the same play in a fresh document: the device and the theme are whatever the person has by then */
  keep?: boolean
}): Promise<Done<{ surface: Surface }>> {
  const { ctx } = o
  const first = useStore.getState()
  const taken = first.playUpdateRevision
  const over = !first.play                                                   // the canvas is what stays behind it
  const board = o.board !== first.board ? o.board : undefined                // another board: committed with the stage
  const me = {}
  const settle = holdAddress()
  const asked = over ? ++asks : 0
  if (over) asking(true)
  /** The candidate, while it is this ask's. */
  const mine = () => (candidate?.owner === me ? candidate : null)
  let why: Fail | null = null
  let shown: Stage | null = null
  const slow = setTimeout(() => {
    const c = mine()
    if (c) sayFailed('This is taking a while to load', () => { c.end(OVER); drop(c.stage.id); o.retry() })
  }, SLOW_MS)

  /** What the one commit sets, for play. */
  const shows = (st: Stage, failed: PlayStage['failed'] = null): Partial<StoreState> => {
    const s = useStore.getState(), at = surfaceIn(iframes.get(st.id))?.at ?? st.play.at
    shown = { ...st, play: playHooks.place({ ...(o.keep && s.play ? s.play : st.play), at }, s.play, st.deck) }
    return {
      play: shown.play, stageShown: null,
      playStage: { live: { ...st, up: true, cut: !over || ctx.still }, next: null, failed },
      // an edit that landed while it loaded is still to take
      playUpdateRevision: s.playUpdateRevision === taken ? null : s.playUpdateRevision,
    }
  }
  const ready = async (b: PlayBoard): Promise<Partial<StoreState> | null> => {
    if (ended(ctx)) { why = OVER; return null }
    const t = o.open(b)
    const r = t.ok ? await load(t.stage, me, ctx) : t
    if (!r.ok) { why = r; return null }
    return shows(mine()!.stage)
  }
  /** Read last, in the commit's own turn. */
  const mayCommit = (): boolean => {
    const c = mine(), f = iframes.get(c?.stage.id ?? -1), s = surfaceIn(f)
    if (!c || !s || ended(ctx)) return false
    toHear = { id: c.stage.id, said: c.said }
    settle()
    o.beforeReveal?.(s)
    recordOf(f)?.live({ still: ctx.still })
    return true
  }

  try {
    let asked = false, overtaken = false
    if (board !== undefined) {
      const switching = first.switchBoard(board, mayCommit, (b) => { asked = true; return ready(b) })
      const turn = switchCount()
      await switching
      overtaken = switchCount() !== turn
    } else {
      asked = true
      const patch = await ready(first)
      if (patch && mayCommit()) useStore.setState(patch)
    }
    const st = shown as Stage | null
    if (st && liveStage()?.id === st.id) {
      if (mine()) candidate = null
      flushSync(() => {})   // drawn now: what it said is heard before anyone is told it landed
      return landing(st.play.at, ctx)
    }
    const c = mine(), said = why as Fail | null
    if (ended(ctx) || overtaken || said?.code === 'superseded' || (asked && !c && !said)) { if (c) drop(c.stage.id); return OVER }
    // with no word from here: the frame went as it was about to show, or the board's own switch refused (the open one
    // could not be saved, this one could not be read) - which has said so
    const r = said ?? fail('failed', board === undefined ? 'the frame crashed' : useStore.getState().dirty ? 'the open board could not be saved' : `could not open "${board}"`)
    if (c && r.code === 'failed' && (said || board === undefined)) {
      if (over && board === undefined && recordOf(iframes.get(c.stage.id))) {
        // a first entry: its own error card is shown, and the rest of the deck can be walked from there
        toHear = { id: c.stage.id, said: c.said }
        candidate = null
        settle()
        useStore.setState(shows(c.stage, { message: r.message, retry: () => playHooks.update() }))   // its own document keeps the module that failed: a fresh one
        return r
      }
      // the view stays, the error said: to the recorder too (the command behind it ends failed)
      for (const d of c.said) if (d.type === 'sh:stage-error') { perfSeams.stageMessage.emit(d); recorder.error({ source: 'stage', message: d.message }) }
      sayFailed(r.message, o.retry)
    }
    if (c) drop(c.stage.id)
    return r
  } finally { clearTimeout(slow); settle(true); if (over && asked === asks) asking(false) }   // a newer entry's question is its own
}

/** Loads a stage nobody asked to see yet, for the ask that comes; let go of after `PARK_MS`. True once it is loaded. One
 *  loading already is never put aside: warm if it is this one, parked before. */
export async function park(stage: Stage): Promise<boolean> {
  const c = candidate
  if (c) return !!c.stage.parked && serves(c, stage) && (await c.up).ok && candidate === c && serves(c, stage)
  const idle = () => { const c = candidate; if (c?.stage.parked && c.stage.id === stage.id) { c.end(OVER); drop(stage.id) } }
  setTimeout(idle, PARK_MS)   // from now: one that never loads goes as well
  const r = await load({ ...stage, parked: true }, {}, { alive: () => true, still: true, signal: new AbortController().signal })
  if (!r.ok) idle()
  // loaded, and still what it shows: an edit that came while it loaded makes it stale
  const c2 = candidate
  return r.ok && !!c2?.stage.parked && c2.stage.id === stage.id && current(c2.said)
}

// ---- the open document -----------------------------------------------------------------------------------------------

let setSeq = 0
/** The swap the open stage was last asked for by someone who waits for it. */
let posted: { set: number; at: string; end: (r: Done) => void } | null = null
const letGo = (r: Done = OVER) => { const p = posted; posted = null; p?.end(r) }

/** The person's own walk: the shell follows at once, the stage as soon as it can. */
export function postWalk(at: string): void {
  letGo()
  postStage({ type: 'sh:stage-set', at, set: ++setSeq })
}
/** Asks the open stage for `at` and waits for it to be on screen; the shell moves with it, not before. A frame that
 *  cannot load leaves the one on screen. */
export async function showInStage(at: string, ctx: Ctx): Promise<Done<{ surface: Surface }>> {
  if (ended(ctx)) return OVER
  if (recordOf(liveIframe())?.at === at) { letGo(); moveTo(at); return landing(at, ctx) }
  letGo()
  const set = ++setSeq
  const done = new Promise<Done>((end) => { posted = { set, at, end } })
  const off = () => { if (posted?.set === set) { postStage({ type: 'sh:stage-drop', set }); letGo() } }
  ctx.signal.addEventListener('abort', off, { once: true })
  postStage({ type: 'sh:stage-set', at, set, still: ctx.still, keep: true, by: ctx.by })
  const r = await done
  ctx.signal.removeEventListener('abort', off)
  return r.ok ? landing(at, ctx) : r
}
/** The navigation a click inside the stage makes, waited for (drive/contract.ts `mark`, `followed`): the stage's own record
 *  of the last one (`went`) as it was before the click, and only a newer one counts - a person's under way is never taken
 *  for it, nor called off. */
/** One dispatch of an agent's press: the stage's record before and after it, around nothing else - and the deadline lent
 *  to what that dispatch starts, for its length alone. */
export function pressStage(ctx: Ctx, dispatch: () => void): { readonly went: unknown } | null {
  const f = liveIframe(), r = recordOf(f)
  if (!r) { dispatch(); return null }
  const before = r.went
  r.by = ctx.by
  try { dispatch() } finally { r.by = undefined }
  return r.went && r.went !== before ? { f, went: r.went } as { readonly went: unknown } : null
}
export async function followStage(mine: { readonly went: unknown }, ctx: Ctx): Promise<Done<{ surface: Surface }>> {
  const { f, went } = mine as { f: HTMLIFrameElement | null; went: NonNullable<StageRecord['went']> }
  const now = (): string => went.state   // the stage moves it on
  const off = () => recordOf(f)?.stay(went)
  ctx.signal.addEventListener('abort', off, { once: true })
  try {
    for (;;) {
      if (ended(ctx)) { off(); return OVER }
      if (went.error !== undefined) return fail('failed', went.error)
      if (now() === 'over' || liveIframe() !== f) return OVER
      // on screen, and the shell has heard so
      if (now() === 'shown' && recordOf(f)?.at === went.at && useStore.getState().play?.at === went.at) return await landing(went.at, ctx)
      await new Promise((r) => setTimeout(r, 10))
    }
  } finally { ctx.signal.removeEventListener('abort', off) }
}

/** The stage on screen has something to show: an entry of the page's own may still be loading it. False: the ask ended. */
export function stageUp(ctx: Ctx): Promise<boolean> {
  const up = () => { const l = liveStage(); return !l || l.up }
  return new Promise((done) => {
    if (ended(ctx) || up()) return done(!ended(ctx))
    const end = () => { off(); ctx.signal.removeEventListener('abort', end); done(!ended(ctx)) }
    const off = useStore.subscribe(() => { if (up()) end() })
    ctx.signal.addEventListener('abort', end, { once: true })
  })
}
const moveTo = (at: string) => { const s = useStore.getState(); if (s.play && s.play.at !== at) s.setPlay({ ...s.play, at }) }

/** The open stage said something (Play.tsx hears it first): the swap waited for has committed, or failed. A `set` is
 *  echoed, so the shell follows the newest one wherever it got to, and an older one's word moves nothing. */
export function stageSaid(d: Msg): void {
  const live = liveStage()
  // one the page opened straight into: its box is drawn from the first thing it has to show, its error card included
  if (live && !live.up && (d.type === 'sh:stage-shown' || (d.type === 'sh:stage-error' && d.fatal))) {
    useStore.setState((s) => ({ playStage: { ...s.playStage, live: { ...live, up: true }, failed: null } }))
    if (d.type === 'sh:stage-error') sayFailed(String(d.message ?? 'the frame failed'))
  }
  if (d.type === 'sh:stage-at') { letGo(); return }   // the person walked on from inside the frame
  if (d.type === 'sh:stage-late') { if (posted?.set === d.set) letGo(fail('timeout', 'the slide was not there in time')); return }
  if (d.type !== 'sh:stage-shown' && !(d.type === 'sh:stage-error' && d.fatal)) return
  if (d.set !== setSeq || typeof d.at !== 'string') return
  if (!d.kept) moveTo(d.at)
  if (posted?.set === d.set) letGo(d.type === 'sh:stage-shown' ? { ok: true } : fail('failed', String(d.message ?? 'the frame failed')))
}
useStore.subscribe((s, p) => { if (s.playStage.live?.id !== p.playStage.live?.id) letGo() })

// ---- landed ----------------------------------------------------------------------------------------------------------

/** The images a frame shows now, decoded, in `IMAGES_MS` at most - once per showing: a candidate's are, before it is
 *  shown, and its landing then has nothing to wait for. */
let decoding: { showing: string; done: Promise<void> } | null = null
async function imagesIn(f: HTMLIFrameElement | null | undefined): Promise<void> {
  const win = f?.contentWindow, doc = f?.contentDocument, r = recordOf(f)
  if (!win || !doc || shownPage.visibilityState === 'hidden') return
  const showing = r ? `${r.boot}:${r.seq}` : ''
  // a second landing of the same showing waits for the same decode, never answers before it
  if (showing && decoding?.showing === showing) return decoding.done
  const shown = [...doc.images].filter((i) => {
    const r = i.getBoundingClientRect()
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.right > 0 && r.top < win.innerHeight && r.left < win.innerWidth
  })
  const done = shown.length ? Promise.race([Promise.allSettled(shown.map((i) => i.decode())), new Promise((r) => setTimeout(r, IMAGES_MS))]).then(() => {}) : Promise.resolve()
  if (showing) decoding = { showing, done }
  return done
}
/** Two animation frames of the shell's, or at once where none are drawn. */
const painted = (): Promise<void> => new Promise((done) => {
  if (shownPage.visibilityState === 'hidden') return done()
  const end = () => { shownPage.removeEventListener('visibilitychange', end); done() }
  shownPage.addEventListener('visibilitychange', end)   // hidden meanwhile: no frame comes
  requestAnimationFrame(() => requestAnimationFrame(end))
})
/** The frame the person has: the stage's own record names it, its images are in, two frames are drawn - and it is still
 *  the same showing after all that. */
async function landing(at: string, ctx: Ctx): Promise<Done<{ surface: Surface }>> {
  const was = surfaceIn(liveIframe())
  if (!was || was.at !== at) return OVER
  await imagesIn(was.iframe)
  await painted()
  const now = surfaceIn(liveIframe())
  return now && !ended(ctx) && now.at === at && now.boot === was.boot && now.seq === was.seq ? { ok: true, surface: now } : OVER
}
