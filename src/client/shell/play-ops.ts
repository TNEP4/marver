/**
 * Every way to move play (spec 47): what the buttons, the keys, a link and Back call, and the same moves for an agent
 * (`playOps`, drive/contract.ts) - awaited, and called off when their command ends. What to show is worked out here, on
 * the board as it is read; the stage's owner (play-stage.ts) puts it on screen.
 *
 * A person's walk inside the open stage is told to the shell at once, as it always was, and the stage follows; an
 * agent's moves the shell only once the stage shows the frame, so one called off leaves nothing behind.
 */
import { boardOrder, presentDevice } from '../../shared/export-plan.ts'
import type { PlayAs } from '../../shared/drive.ts'
import { canvasCtl } from './canvas/ctl.ts'
import { cmd, endAfterFrames, endOnStage, type CmdHandle, type CmdOpts } from './commands.ts'
import type { Ctx, Done, Fail, PlayOps } from './drive/contract.ts'
import { isLatest, navigated, navNow, revealFrame } from './goto.ts'
import type { HashState } from './hash.ts'
import { deckOrder } from './play-order.ts'
import { addressWaits, asking, bring, canvasUp, dropNext, ended, fail, followStage, pressStage, holdAddress, liveIframe, liveStage, park, postWalk, postStage, recordOf, showInStage, stageUp, surfaceNow } from './play-stage.ts'
import { perfSeams } from './recorder-seams.ts'
import { boardLabel, boardLocked, bumpManifestRev, CONFIG, fetchBoardNames, frameById, landingMode, modeAllowed, NO_STAGE, playHooks, playsAsSlides, PUBLISHED, sameStage, stageFor, useStore, type Play, type PlayBoard } from './store.ts'
import { isHideUI, toggleHideUI } from './Toolbar.tsx'
import { shownPage } from './page-shown.ts'

const get = useStore.getState

/** A person's move: it stands until a newer navigation. */
const NEVER = new AbortController().signal
const hand = (nav = navNow()): Ctx => ({ alive: () => isLatest(nav), still: false, signal: NEVER })

// ---- what to show ----------------------------------------------------------------------------------------------------

/** `from`: off the deck, the slide it was left from (an address's) */
export interface Over { at?: string; from?: string; device?: string; theme?: string }

const frameIn = (b: PlayBoard, id: string) => (b.manifest ? frameById(b.manifest.frames, id) : undefined)
/** Worked out once for a board as it is: the pill, the arrows and the neighbours each ask, on every render. */
function once<T>(of: (b: PlayBoard) => T): (b: PlayBoard) => T {
  let last: { nodes: PlayBoard['nodes']; frames: unknown; v: T } | null = null
  return (b) => (last && last.nodes === b.nodes && last.frames === b.manifest?.frames ? last.v : (last = { nodes: b.nodes, frames: b.manifest?.frames, v: of(b) }).v)
}
/** Board-order frame ids playable on the stage (tsx only - html frames are their own documents and cannot mount into
 *  the persistent chain), deduped: the export plan's board order (spec 31 #2), as the PDF prints them. */
const playable = once((b: PlayBoard): string[] => boardOrder(b.nodes, (n) => frameIn(b, n.frame), { html: false }).map((n) => n.frame))
/** The BOARD's reading order - (y, then x) - over its slide frames. */
const deckIn = once((b: PlayBoard) => deckOrder(b.nodes, new Map((b.manifest?.frames ?? []).map((f) => [f.id, f]))))
const themed = (over: Over | undefined, ...else_: (string | undefined)[]): string =>
  [over?.theme && CONFIG.themes.includes(over.theme) ? over.theme : undefined, ...else_].find((t) => t !== undefined)!
const sized = (over: Over | undefined) => (over?.device && (CONFIG.viewports[over.device] || over.device === 'fill') ? over.device : undefined)

/** Two frames of one variant group: alternatives for one place. */
const twins = (b: PlayBoard, a: string, c: string): boolean => { const g = frameIn(b, a)?.variantGroup; return !!g && g === frameIn(b, c)?.variantGroup }
function slidesPlay(b: PlayBoard, deck: string[], over?: Over): Play {
  // a frame off the deck - one a slide links to, a variant - opens where it has a place: the slide it was left from, its twin
  const from = over?.from && deck.includes(over.from) ? over.from : undefined
  const off = !!over?.at && !deck.includes(over.at) && frameIn(b, over.at)?.kind === 'tsx' && (!!from || deck.some((id) => twins(b, id, over.at!)))
  const at = over?.at && (deck.includes(over.at) || off) ? over.at : deck[0]
  // a slide is a fixed stage: the deck shows it fit to the window ('slide') or edge to edge
  // ('fill'); a viewport a restored link carries is not a slide view, so it lands on the stage
  return { at, device: over?.device === 'fill' ? 'fill' : 'slide', theme: themed(over, frameIn(b, at)?.theme, b.viewTheme), slides: true, ...(off && from ? { from } : {}) }
}
/** The prototype: the frame asked for - any playable one, on the board or not: the stage itself follows a data-goto off
 *  the board, so a link captured mid-flow restores to the same screen - else the first selected, else the first. */
function presentPlay(b: PlayBoard, over?: Over): Play | null {
  const list = playable(b)
  if (!list.length) return null
  const overAt = over?.at && frameIn(b, over.at)?.kind === 'tsx' ? over.at : undefined
  const selected = b.selection.map((k) => b.nodes.find((n) => n.key === k)).find((n) => !!n && list.includes(n.frame))
  // node is undefined only for an off-board overAt - frame meta then carries the defaults
  const node = overAt ? b.nodes.find((n) => n.frame === overAt) : selected ?? b.nodes.find((n) => list.includes(n.frame))
  const at = overAt ?? node!.frame
  const frame = frameIn(b, at)
  // device: the link's; else the export plan's rule (spec 31 #2) - the node's width names it, else the frame's
  // declared viewport, else the first
  return { at, device: sized(over) ?? presentDevice(node, frame, CONFIG.viewports)!, theme: themed(over, node?.theme, frame?.theme, b.viewTheme) }
}
function focusPlay(b: PlayBoard, at?: string, over?: Over & { deep?: boolean }): Play | null {
  const target = at && frameIn(b, at)?.kind === 'tsx' ? at : playable(b)[0]
  if (!target) return null
  const frame = frameIn(b, target), node = b.nodes.find((n) => n.frame === target && !n.missing)
  return { at: target, device: sized(over) ?? presentDevice(node, frame, CONFIG.viewports)!, theme: themed(over, node?.theme, frame?.theme, b.viewTheme), focus: true, ...(over?.deep ? { deep: true } : {}) }
}

// ---- entering, as a person does --------------------------------------------------------------------------------------

/** Shows `play` on the open board: in the stage already up when it can, at once where there is no view to keep (a page
 *  still opening), else in a stage loaded behind the view. */
function go(play: Play, deck: string[] | null = null): void {
  const s = get(), live = s.playStage.live
  if (s.play && live && sameStage(live, s.board, play) && knows(play.at)) {
    if (play.theme !== s.play.theme) postTheme(play.theme)
    if (play.at !== s.play.at) postWalk(play.at)
    s.setPlay(play)
    return
  }
  if (!s.play && !canvasUp()) { useStore.setState({ play, playStage: { ...NO_STAGE, live: stageFor(s.board, play, { deck }) } }); return }
  void bring({ ctx: hand(), retry: () => go(play, deck), open: (b) => ({ ok: true, stage: stageFor(b.board, play, { deck }) }) })
}
/** Something is on its way onto the stage, or off it: the address waits for the view it ends on. */
export const playEntering = addressWaits

const sayDeck = ({ deck, excluded }: ReturnType<typeof deckIn>) => {
  if (!deck.length) get().toast('no slide: true frames on this board - playing it as a prototype')
  else if (excluded.length) get().toast(`${excluded.length} non-slide frame${excluded.length === 1 ? '' : 's'} on this board won't play in slides mode`)
}

export function enterSlides(over?: Over) {
  const s = get()
  if (!modeAllowed(s.board, 'slides')) return
  const { deck, excluded } = deckIn(s)
  sayDeck({ deck, excluded })
  // 0.13.0 let a slides board play its ordinary frames as a prototype - keep
  // that as the fallback so an upgraded (or locked) board never dead-ends
  if (!deck.length) { enterPlay(over, { legacyDeck: true }); return }   // enterPlay never calls back into enterSlides: no recursion
  go(slidesPlay(s, deck, over), deck)
}

/** Enter play on the current board: first selected node starts, else the first node.
 *  `over` (deep links) can pin the start frame, device, and theme. */
export function enterPlay(over?: Over, opts?: { legacyDeck?: boolean }) {
  const s = get()
  // the lock freezes what open pinned: a board locked to another mode never
  // plays - except the legacy-deck fallback, where the lock pinned `slides`
  // and the prototype IS what 0.13.0 showed for that board
  if (!opts?.legacyDeck && !modeAllowed(s.board, 'present')) return
  const play = presentPlay(s, over)
  if (play) go(play); else s.toast('nothing to play on this board')
}

/**
 * Enter Focus - the fourth view mode (01-sharing §6.1): one frame, full screen.
 * Landing on a doc board opens its first frame at the doc preset; a frame deep
 * link (`deep`) may target any playable manifest frame and carries the
 * single-frame chrome - no board name, no canvas door. Presentation, not
 * access: every published board stays reachable by URL (04-solution §2.35).
 */
export function enterFocus(at?: string, over?: { device?: string; theme?: string; deep?: boolean }) {
  const s = get()
  // a frame deep link may focus anywhere EXCEPT a board locked away from focus
  // is still allowed - the lock caps THIS board's disclosure, and a deep link
  // into a locked board stays in focus on that frame (01-sharing §6.1 rule 4);
  // a non-deep focus entry respects the lock like any other mode change
  if (!over?.deep && !modeAllowed(s.board, 'focus')) return
  const play = focusPlay(s, at, over)
  if (play) go(play); else s.toast('nothing to focus here')
}

/** A view of play as a link names it, or the pill picks it. */
export interface PlayLink extends Over { as: PlayAs }
/** What a link shows in play on the board it names - or null: its canvas. Published, a locked board has its one mode,
 *  whatever the link asks: the canvas under it is not for this visitor, by any address. (In dev the visitor is the owner.) */
export function playLink(h: Pick<HashState, 'play' | 'f' | 'focus'>, board: string): PlayLink | null {
  const asked: PlayLink | null = h.focus ? null : h.play ? { as: h.play.slides ? 'slides' : 'prototype', at: h.play.at, from: h.play.from, device: h.play.device, theme: h.play.theme } : null
  if (h.focus || !PUBLISHED || !boardLocked(board)) return asked
  const mode = landingMode(board)
  if (mode === 'canvas' || mode === 'board') return null
  const as: PlayAs = mode === 'present' ? 'prototype' : mode
  return asked?.as === as ? asked : { as, at: asked?.at ?? h.f?.[0] }
}
/** Enters as a link says, on the open board; the stage already showing it that way steps to its frame. */
export function enterLink(to: PlayLink): void {
  const p = get().play
  if (p && !!p.slides === (to.as === 'slides') && !!p.focus === (to.as === 'focus')) {
    // the place a deck gives the address, as an entry does: an old design-frame address with no slide it came from
    // one made since the deck froze is no old address: on the board's deck now, it is the slide asked for
    const made = !!to.at && p.slides && !currentDeck().includes(to.at) && deckIn(get()).deck.includes(to.at)
    // ...and the deck it is in is the board's now: promoted with it, so its number and `go` know it. The walk is a
    // link's like any other - the same document when it has the frame (its edits kept), the address's theme and device
    if (made) { const live = liveStage(); if (live) live.deck = deckIn(get()).deck }
    const at = p.slides && !made ? slidesPlay(get(), currentDeck(), to) : null
    playCtl.sync(at ? { ...to, at: at.at, from: at.from } : to)
    useStore.setState((s) => ({ play: s.play && { ...s.play } }))   // its address, even when nothing moved
  }
  else if (to.as === 'slides') enterSlides(to)
  else if (to.as === 'focus') enterFocus(to.at, to)
  else enterPlay(to)
}
/** From play on one board to play on another - the pill, a link, Back: the deck on screen stays until the other's first
 *  frame is there, and the board changes with it. As a link is: a frame it cannot show gives way to the first. */
export async function playAcross(name: string, to: PlayLink, nav: number): Promise<Done> {
  const r = await bring({
    board: name, ctx: hand(nav), retry: () => void playAcross(name, to, navigated()),
    open: (b) => {
      const { deck } = deckIn(b)
      const slides = to.as === 'slides' && deck.length > 0
      // a deck with no slides plays as a prototype whatever its lock says (0.13.0)
      if (!modeAllowed(b.board, to.as === 'prototype' ? 'present' : to.as)) return fail('locked', `"${boardLabel(b.board)}" is locked to another view`)
      const play = slides ? slidesPlay(b, deck, to) : to.as === 'focus' ? focusPlay(b, to.at, to) : presentPlay(b, to)
      return play ? opened(b, { ok: true, play, deck: slides ? deck : null }) : fail('missing', 'nothing to play on this board')
    },
  })
  if (r.ok && to.as === 'slides') sayDeck(deckIn(get()))
  return r
}
/** The pill's: the device is the viewer's choice - it survives the switch. */
export async function switchPlayBoard(name: string, h?: CmdHandle): Promise<void> {
  const s = get()
  if (name === s.board) { h?.cancel('same-board'); return }
  // a navigation like any other: a link still reading its board gives way to it, and it to a newer one
  const r = await playAcross(name, { as: playsAsSlides(name) ? 'slides' : 'prototype', device: s.play?.device }, navigated())
  if (r.ok) return
  if (r.code === 'superseded') { h?.cancel('superseded'); return }
  h?.fail('stage-error')
  if (r.code !== 'failed') get().toast(r.message)
}

// ---- the open stage --------------------------------------------------------------------------------------------------

/** Can the open document show it? One made after it was served is not in it. (One still loading is asked when it is up.) */
const knows = (at: string): boolean => recordOf(liveIframe())?.has(at) ?? true

/** The deck, frozen when it was entered: what you saw arranged is what plays, and a mid-show board edit never yanks
 *  the presenter. */
function currentDeck(): string[] {
  const live = liveStage()
  return live ? (live.deck ??= deckIn(get()).deck) : deckIn(get()).deck
}
/** The frames the arrows walk: the frozen deck, the prototype's board as it is, focus's one. */
export function playFrames(): string[] {
  const { play } = get()
  return !play ? [] : play.focus ? [play.at] : play.slides ? currentDeck() : playable(get())
}
/**
 * Where `at` is in what plays, from 0 - the one rule, for the arrows, the pill, an agent's `list()` and `state.slide`. Off
 * the deck - a design frame a slide links to, a variant - it is the slide it was left from (`from`), else its variant
 * group's slide, else none (-1).
 */
export function playPlace(at: string, from = at === get().play?.at ? get().play?.from : undefined): number {
  const s = get(), list = playFrames(), i = list.indexOf(at)
  if (i !== -1 || !s.play?.slides) return i
  const left = from ? list.indexOf(from) : -1
  return left !== -1 ? left : list.findIndex((id) => twins(s, id, at))
}
/** The one rule's other half: play, moving to `next.at`, keeps the slide it left when it goes off the deck - an address's
 *  own `from` (Back, a refresh) first, else the one it had, else the slide it is on now. On the deck there is none. */
function placed(next: Play, prev: Play | null, deck = next.slides ? currentDeck() : null): Play {
  const { from, ...rest } = next
  if (!deck || deck.includes(next.at)) return rest
  const left = from && deck.includes(from) ? from : prev?.slides && deck.includes(prev.at) ? prev.at : undefined
  return left ? { ...rest, from: left } : rest
}
playHooks.place = placed
/** Where an arrow leads from here; null: nowhere. */
function stepTo(dir: 1 | -1): string | null {
  const p = get().play
  if (!p || p.focus) return null                 // focus is one frame - no walking
  const list = playFrames()
  if (!list.length) return null
  const i = playPlace(p.at)
  let to: string
  if (p.slides) {
    // a deck never wraps: past the last slide is the end, before the first is the start. Off the deck, ← from a design
    // frame is the slide it left, and from a variant the slide before its place; → is the slide after
    const j = i + dir
    if (i === -1) to = list[0]
    else if (dir === -1 && list[i] !== p.at && !twins(get(), p.at, list[i])) to = list[i]
    else if (j < 0 || j >= list.length) return null
    else to = list[j]
  }
  // an off-board frame has no position: → restarts, ← goes to the last board frame
  else to = i === -1 ? (dir === 1 ? list[0] : list[list.length - 1]) : list[(i + dir + list.length) % list.length]
  return to === p.at ? null : to                 // a board of one frame
}
/** The frames a step away, next first: the stage imports them ahead. */
export const playNeighbours = (): string[] => [...new Set([stepTo(1), stepTo(-1)].filter((f): f is string => f !== null))]

/** Walk to a frame: the stage swaps silently; state + URL follow via the projection. */
function walk(at: string, from?: string): void {
  const s = get(), p = s.play
  if (!p) return
  // the same frame, reached from another slide (Back over a frame visited twice): its place is the address's
  if (p.at === at) { if (from && from !== p.from) s.setPlay({ ...p, from }); return }
  if (!knows(at) && frameIn(s, at)?.kind === 'tsx') { renew(at); return }
  if (s.playStage.failed) useStore.setState({ playStage: { ...s.playStage, failed: null } })
  postWalk(at)
  s.setPlay({ ...p, at, ...(from ? { from } : {}) })
}
/** On a design frame a click and Space are the visitor's (the stage's own rule, stage/main.tsx): only a slide advances. */
export const onSlide = (at: string): boolean => !!frameIn(get(), at)?.slide
export function stepPlay(dir: 1 | -1, how: CmdOpts): void {
  const h = cmd(dir === 1 ? 'play-next' : 'play-prev', how)
  const to = stepTo(dir)
  if (to === null) { h.noop('end'); return }
  endOnStage(h, to)
  walk(to)
}
export function restartPlay(how: CmdOpts): void {
  const h = cmd('play-restart', how)
  const p = get().play
  const list = playFrames()
  if (!p || p.focus || !list.length) { h.noop('no-frames'); return }
  // already on the first: nothing to swap, nothing for the stage to say
  if (list[0] === p.at) endAfterFrames(h); else endOnStage(h, list[0])
  walk(list[0])
}
/** Variant siblings of the CURRENT frame present on this board: the
 *  review question is "which direction is better on THIS screen" - switch in place,
 *  device and theme preserved, each variant's own data-goto links drive after. */
export function playVariants() {
  const s = get()
  const cur = s.play ? frameIn(s, s.play.at) : undefined
  if (!cur?.variantGroup) return []
  const onBoard = new Set(s.nodes.filter((n) => !n.missing).map((n) => n.frame))
  if (!onBoard.has(cur.id)) return []              // off-board frame: no coherent control
  return (s.manifest?.frames ?? [])
    .filter((f) => f.variantGroup === cur.variantGroup && f.kind === 'tsx' && onBoard.has(f.id))
    .sort((a, b) => (a.variant ?? '').localeCompare(b.variant ?? ''))
}
export function switchPlayVariant(dir: 1 | -1, how: CmdOpts): void {
  const h = cmd('play-variant', how)
  const at = get().play?.at, vs = playVariants()
  if (vs.length < 2) { h.noop('no-variants'); return }
  const to = vs[(vs.findIndex((f) => f.id === at) + dir + vs.length) % vs.length].id
  endOnStage(h, to)
  walk(to)
}
export function pickPlayVariant(id: string, how: CmdOpts): void {
  const h = cmd('play-variant', how)
  if (id === get().play?.at) { h.noop('no-variants'); return }
  endOnStage(h, id)
  walk(id)
}

/** Told when the person picks a device themselves - the device menu, a digit key - and it changes (agent drive's `ui`). */
const picked = new Set<() => void>()
export const onDevicePicked = (fn: () => void): (() => void) => { picked.add(fn); return () => { picked.delete(fn) } }
/** The person's own pick of a device. */
export function pickPlayDevice(name: string): void {
  const was = get().play?.device
  setPlayDevice(name)
  if (get().play && get().play!.device !== was) for (const fn of [...picked]) fn()
}
export function setPlayDevice(name: string): void {
  const s = get(), p = s.play
  if (!p) return
  // slides: the stage fit to the window or edge to edge - a viewport preset has no meaning
  // for a fixed stage, so it lands on the slide view
  if (p.slides) { s.setPlay({ ...p, device: name === 'fill' ? 'fill' : 'slide' }); return }
  if (CONFIG.viewports[name] || name === 'fill') s.setPlay({ ...p, device: name })
}
const postTheme = (t: string) => postStage({ type: 'sh:set-theme', theme: t, t: perfSeams.transition('theme') })
export function setPlayTheme(t: string, how?: CmdOpts): void {
  const s = get(), p = s.play
  if (!p) return
  if (how) cmd('theme', how)
  s.setPlay({ ...p, theme: t })
  postTheme(t)
}

/** A fresh document of the same play, at `at`: an Update, or a frame the open one does not have. Walking on in the old
 *  one meanwhile takes the fresh one along. */
let renewing = 0
function renew(at = get().play?.at): void {
  const live = liveStage()
  if (!live || at === undefined) return
  const mine = ++renewing
  bumpManifestRev()
  void bring({
    ctx: hand(), retry: () => renew(at), keep: true,
    open: () => ({ ok: true, stage: stageFor(live.board, { ...get().play!, at }, { deck: live.deck, fresh: true }) }),
  }).then(() => { if (mine === renewing) renewing = 0 })
}
playHooks.update = () => renew()
useStore.subscribe((s, p) => {
  if (renewing && s.playStage.next && s.playStage.live?.id === p.playStage.live?.id && s.play && p.play && s.play.at !== p.play.at) queueMicrotask(() => renew())
})

// ---- leaving ---------------------------------------------------------------------------------------------------------

/** No way out of play here: a locked board (the lock caps disclosure), and a frame deep link on a PUBLISHED canvas,
 *  whose surface carries no door (01-sharing §3.5). In dev the visitor is the owner, who followed an agent's link: the
 *  way back to the canvas stays. */
export const noWayOut = (back = false): boolean => { const s = get(); return !!s.play && (boardLocked(s.playStage.live?.board ?? s.board) || (!back && !!s.play.deep && PUBLISHED)) }

/** A board picked in play and still being read goes no further: it would open in play again over where the person went. */
const stopSwitch = () => { if (get().board) void get().switchBoard(get().board) }
/** Play torn down, nothing more: false where there is no way out */
function leave(back = false): boolean {
  if (!get().play || noWayOut(back)) return false
  stopSwitch()
  if (isHideUI()) toggleHideUI()             // never strand the canvas with its chrome hidden
  get().setPlay(null)
  return true
}
/** The canvas behind the stage, made ready to be seen: the camera on `keys` - on the board, with none - and the frame it
 *  lands on up. One with nothing to show yet (its board only just came) keeps the stage in front of it, this long at
 *  most; one that is there is no wait at all. */
const BEHIND_MS = 600
let uncovering = false
async function behind(keys: string[], key: string | undefined, ctx: Ctx): Promise<void> {
  const n = get().nodes.find((x) => x.key === key)
  // asked again meanwhile - Esc twice: now
  if (!n || n.missing || n.status !== 'loading' || uncovering || !get().play || shownPage.visibilityState === 'hidden') return
  uncovering = true
  const settle = holdAddress()
  if (keys.length) canvasCtl.fitNodes(keys); else canvasCtl.fitAll()
  const late = new AbortController(), stop = () => late.abort()
  const timer = setTimeout(stop, BEHIND_MS)
  ctx.signal.addEventListener('abort', stop, { once: true })
  const off = useStore.subscribe((s) => { if (!s.play) stop() })
  try { await canvasCtl.frameReady(n.key, { signal: late.signal }) } finally {
    off(); clearTimeout(timer); ctx.signal.removeEventListener('abort', stop)
    uncovering = false
    // the address is written once the stage has gone, right after this - or for the stage, when the move ended here
    setTimeout(() => settle(true), 0)
  }
}
/** Out, and back on the canvas at the frame you ended on - unless something newer has the camera by then. */
async function exit(ctx: Ctx): Promise<boolean> {
  const at = get().play?.at
  if (!at || noWayOut()) return false
  const n = get().nodes.find((x) => x.frame === at && !x.missing)
  if (n) { await behind([n.key], n.key, ctx); if (ended(ctx)) return false }
  if (!leave()) return false
  if (n) {
    get().select(n.key)
    await new Promise((r) => setTimeout(r, 30))
    if (!ended(ctx)) canvasCtl.fitNode(n.key)
  }
  else if (at) await revealFrame(at, navNow(), () => !ended(ctx))          // a deep link's frame need not be on the board that booted
  return true
}
/** Open in canvas, or an Esc with nothing live (spec 30 `play-exit`): a board with no way out stays. */
export function exitPlay(how: CmdOpts): void {
  const h = cmd('play-exit', how)
  if (noWayOut()) h.noop('no-door')
  void exit(hand())
}
/** Esc while the stage still loads behind the canvas: it was not wanted after all. */
export function cancelPlayEntry(how: CmdOpts): void { cmd('play-exit', how); stopSwitch(); dropNext(); asking(false) }

/** Control channel for history restores and the canvas: each does nothing while play is closed. */
export const playCtl = {
  /** the stage on screen steps to a frame */
  setAt: walk,
  /** Apply a parsed play hash to the OPEN session - at, device, and theme alike. */
  sync(p: Over): void {
    const cur = get().play
    if (!cur) return
    if (p.device && p.device !== cur.device) setPlayDevice(p.device)
    if (p.theme && p.theme !== cur.theme) setPlayTheme(p.theme)
    if (p.at && (p.at !== cur.at || (p.from && p.from !== cur.from))) walk(p.at, p.from)
  },
  /** Leave play as its own Esc does: then back on the canvas at the frame you ended on */
  exit: (): void => { void exit(hand()) },
  /** A link to this board's canvas, Back to it: false once it is ready behind the stage and something newer came. */
  async behind(keys: string[], nav: number): Promise<boolean> {
    const at = get().play?.at
    await behind(keys, keys[0] ?? get().nodes.find((n) => n.frame === at && !n.missing)?.key, hand(nav))
    return isLatest(nav)
  },
  /** Leave play and nothing more - no way back to its frame (no fit, no board switch): a notice's click opening something
   *  on the canvas owns what moves next (spec 28 A4.6 r4 #1; code review r2 P1). False on a board with no way out. */
  /** `back`: the person's Back - a deep focus link has no door, but the board's canvas they came from is theirs */
  leave: (back = false) => leave(back),
}

// ---- the same moves, for an agent ------------------------------------------------------------------------------------

type Ask = { frame?: string; as?: PlayAs; device?: string; theme?: string }
/** A device and theme that are there - one check, for an entry and for a slide of the deck already running. */
function badLook(o: Ask): Fail | null {
  if (o.device !== undefined && o.device !== 'fill' && o.device !== 'slide' && !CONFIG.viewports[o.device]) return fail('bad', `no device "${o.device}" - there is ${Object.keys(CONFIG.viewports).join(', ')}, fill`)
  if (o.theme !== undefined && !CONFIG.themes.includes(o.theme)) return fail('bad', `no theme "${o.theme}" - there is ${CONFIG.themes.join(', ')}`)
  return null
}
/** What an ask opens on a board, or why nothing: a frame named is never swapped for another. */
function resolve(b: PlayBoard, o: Ask): Done<{ play: Play; deck: string[] | null }> {
  const { deck } = deckIn(b)
  const as = o.as ?? (playsAsSlides(b.board) && deck.length ? 'slides' : 'prototype')
  if (!modeAllowed(b.board, as === 'prototype' ? 'present' : as)) return fail('locked', `"${boardLabel(b.board)}" is locked to another view`)
  const no = badLook(o)
  if (no) return no
  const list = as === 'slides' ? deck : playable(b)
  const missing = (message: string): Fail => ({ ...fail('missing', message), options: list.map((name) => ({ name })) })
  if (o.frame !== undefined && !list.includes(o.frame)) {
    const f = frameIn(b, o.frame)
    return missing(!f ? `no frame "${o.frame}" on this canvas` : !b.nodes.some((n) => n.frame === o.frame) ? `"${o.frame}" is not on "${boardLabel(b.board)}"`
      : as === 'slides' && f.kind === 'tsx' ? `"${o.frame}" is not a slide` : `"${o.frame}" cannot be played`)
  }
  if (!list.length) return missing('nothing to play on this board')
  const over = { at: o.frame, device: o.device, theme: o.theme }
  return { ok: true, deck: as === 'slides' ? deck : null, play: as === 'slides' ? slidesPlay(b, deck, over) : as === 'focus' ? focusPlay(b, o.frame, over)! : presentPlay(b, over)! }
}
const opened = (b: PlayBoard, t: Done<{ play: Play; deck: string[] | null }>) => (t.ok ? { ok: true as const, stage: stageFor(b.board, t.play, { deck: t.deck, frame: frameIn(b, t.play.at) }) } : t)

/** The open board and the manifest as they are on disk: a frame made a moment ago may not have reached this page. */
async function reread(ctx: Ctx): Promise<void> {
  if (get().dirty) await get().save()
  if (ended(ctx) || get().dirty) return
  const sel = get().selection
  if (await get().boot(() => !ended(ctx), 'disk')) useStore.setState({ selection: sel.filter((k) => get().nodes.some((n) => n.key === k)) })
}

const over_ = fail('superseded', 'something newer took the stage')
export const playOps: PlayOps = {
  surface: surfaceNow,
  list() {
    const p = get().play
    if (!p) return null
    const frames = playFrames()
    // the slide on screen: the one a person's Next has only asked for is not there yet
    return { frames: [...frames], i: playPlace(surfaceNow()?.at ?? p.at) }
  },
  async enter(o, ctx) {
    if (ended(ctx)) return over_
    // play already open: the device in use stays unless one is asked for (the person's Fill Window too); from the canvas,
    // the frame's own
    if (o.device === undefined && get().play) o = { ...o, device: get().play!.device }
    const board = o.board ?? get().board
    const rest = { ctx, beforeReveal: o.beforeReveal, retry: () => void playOps.enter({ ...o, beforeReveal: undefined }, hand()) }
    if (board !== get().board) {
      const names = await fetchBoardNames().catch(() => null)
      if (ended(ctx)) return over_
      if (names && !names.includes(board)) return { ...fail('missing', `no board "${board}"`), options: names.map((name) => ({ name })) }
      return bring({ ...rest, board, open: (b) => opened(b, resolve(b, o)) })
    }
    // the deck on screen first: a slide of the frozen deck plays in place, wherever the board has moved it since - as Next
    // does - and is not looked for again
    const s0 = get(), live0 = s0.playStage.live
    if (o.frame !== undefined && s0.play?.slides && live0?.board === board && (o.as ?? 'slides') === 'slides' && currentDeck().includes(o.frame)
      && knows(o.frame) && !recordOf(liveIframe())?.broken(o.frame)) {
      const no = badLook(o)
      if (no) return no
      if (!(await stageUp(ctx))) return over_
      const r = await showInStage(o.frame, ctx)
      const now = get().play
      // a slide is fit or edge to edge: a viewport asked for is the fit, as for any slide
      const device = o.device === undefined ? undefined : o.device === 'fill' ? 'fill' : 'slide'
      if (r.ok && now && ((o.theme && o.theme !== now.theme) || (device && device !== now.device))) {
        if (o.theme && o.theme !== now.theme) postTheme(o.theme)
        get().setPlay({ ...now, ...(o.theme ? { theme: o.theme } : {}), ...(device ? { device } : {}) })
      }
      return r
    }
    let t = resolve(get(), o)
    // twice: the server may still be writing the frame into its manifest
    for (const wait of [0, 400]) {
      if (t.ok || t.code !== 'missing' || o.frame === undefined || PUBLISHED) break
      if (wait) await new Promise((r) => setTimeout(r, wait))
      await reread(ctx)
      if (ended(ctx)) return over_
      t = resolve(get(), o)
    }
    if (!t.ok) return t
    const s = get(), live = s.playStage.live
    if (!s.play || !live || !sameStage(live, board, t.play)) return bring({ ...rest, open: (b) => opened(b, t) })
    // the stage already plays it that way: what was not asked for stays as the person has it
    const play: Play = { ...t.play, at: o.frame ?? s.play.at, device: o.device !== undefined ? t.play.device : s.play.device, theme: o.theme ?? s.play.theme }
    const frozen = play.slides ? currentDeck() : null
    if (!(await stageUp(ctx))) return over_
    if (knows(play.at) && !recordOf(liveIframe())?.broken(play.at) && (!frozen || frozen.includes(play.at))) {
      const r = await showInStage(play.at, ctx)
      const now = get().play
      if (r.ok && now && (now.device !== play.device || now.theme !== play.theme || !!now.focus !== !!play.focus)) {
        if (now.theme !== play.theme) postTheme(play.theme)
        get().setPlay(play)
      }
      return r
    }
    // made after the stage was served, or failed in it: a fresh one, with the deck as it is now
    bumpManifestRev()
    return bring({ ...rest, open: () => ({ ok: true, stage: stageFor(board, play, { deck: frozen?.includes(play.at) ? frozen : t.deck, fresh: true }) }) })
  },
  async step(dir, ctx) {
    if (!get().play) return fail('not-here', 'nothing is playing')
    if (!(await stageUp(ctx))) return over_
    const to = stepTo(dir)
    if (to !== null && !knows(to)) return playOps.enter({ frame: to, as: get().play!.slides ? 'slides' : 'prototype' }, ctx)
    const r = await showInStage(to ?? get().play!.at, ctx)
    return r.ok && to === null ? { ...r, edge: true } : r
  },
  async leave(o, ctx) {
    if (ended(ctx)) return over_
    dropNext()
    if (!get().play) return { ok: true }
    if (noWayOut()) return fail('locked', `"${boardLabel(get().board)}" is locked to this view`)
    if (o.fit) await exit(ctx); else leave()
    return get().play ? over_ : { ok: true }
  },
  press: pressStage,
  followed: followStage,
  async prepare(frame, as) {
    try {
      if (get().play) return knows(frame) && (await recordOf(liveIframe())?.prepare(frame) ?? false)
      // the stage `enter` would open for it, as it would choose it
      const t = opened(get(), resolve(get(), { frame, as }))
      return t.ok && canvasUp() && await park(t.stage)
    } catch { return false /* warming up is a courtesy */ }
  },
}
