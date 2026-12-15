/**
 * The shell as agent drive needs it (spec 47): what is on screen, the moves on the canvas, and every way out a stuck
 * person may need. Each calls what the buttons call; the executor (run.ts) knows nothing else of the shell, so its tests
 * give it another one. Dependencies point from drive into the shell, never back.
 */
import type { DriveState, NodeRef, Step } from '../../../shared/drive.ts'
import type { ShowTarget } from '../../../shared/deep-link.ts'
import { api, canvasStopped, STOPPED_WAY } from '../api.ts'
import { boardNodeKeys } from '../../../shared/board-geometry.ts'
import { appState, onAppSays } from '../app-bridge.ts'
import { admitNow } from '../canvas/admission.ts'
import { cancelBoot, canvasCtl } from '../canvas/ctl.ts'
import { useComments } from '../comments-store.ts'
import { leaveDrawing, useDrawPlay } from '../draw/play-state.ts'
import { useBars } from '../folded.ts'
import { isLatest, navigated, navNow } from '../goto.ts'
import { UNPLACED } from '../hash.ts'
import { letGoOfTile, useJamUi } from '../jam-state.ts'
import { laserOff, laserOn } from '../laser.ts'
import { playEntering } from '../Play.tsx'
import { onDevicePicked } from '../play-ops.ts'
import { toggleSearch, useSearch } from '../search/Search.tsx'
import { booted, heldBy, moveTo } from '../show.ts'
import { agentMove, agentMoving } from '../agent-moves.ts'
import { boardLabel, fetchBoardNames, fetchMembership, frameById, modeAllowed, useStore, type Node } from '../store.ts'
import { setHideUI } from '../Toolbar.tsx'
import type { Ctx, Done, Fail } from './contract.ts'
import { visibleBox } from './elements.ts'
import { toScreen } from './spotlight.ts'
import { pageShown } from '../page-shown.ts'

/** A frame's document on the canvas. */
export interface Live { iframe: HTMLIFrameElement; doc: Document }
/** Where the person is: asked at every change of the store, so it costs nothing. `drawing`: the one open for drawing, in
 *  play or on the canvas. */
export type Where = Pick<DriveState, 'board' | 'mode'> & { drawing: string | null }
/** What else is on screen, without what play, the UI and the spotlight say for themselves. */
export type View = Pick<DriveState, 'selected' | 'visible' | 'zoom' | 'over' | 'held' | 'device'>

export interface Shell {
  where(): Where
  view(): View
  titleOf(frame: string): string | null
  /** is it a slide (`slide: true`)? null: this page does not know the frame yet */
  isSlide(frame: string): boolean | null
  /** may this board play as slides */
  slidesOn(board: string): boolean
  /** told when the person picks a play device themselves (the device menu, a digit key) */
  onDevicePicked(fn: () => void): () => void
  /** told when `where` may say something else */
  onChange(fn: () => void): () => void
  /** an agent's move is under way (`marver show`, a link the app hands over, a drive command): what it brings back of the
   *  UI is nobody's own doing */
  byAgent(): boolean
  /** marks a move as an agent's while `alive` holds, until the returned function is called */
  asAgent(alive: () => boolean): () => void
  /** the canvas is what the person sees: nothing plays over it */
  canvas(): boolean
  /** play is on its way: the canvas, or the old stage, is still the view */
  entering(): boolean
  visible(): boolean
  /** something lies over the canvas and play alike: search, a review, the lightbox, a sheet */
  covered(): boolean
  held(): DriveState['held']
  /** why nothing may move here now, or null: the app's tab is out of sight, or no longer trusted */
  shut(): Fail | null
  /** told when `shut` may say something else */
  onShut(fn: () => void): void
  stopped(): Fail | null
  /** the board, the camera and the mode the boot restores have landed */
  booted: Promise<unknown>
  /** what the boot still has to reveal gives way */
  takeCamera(): void
  navigate(): number
  navNow(): number
  isLatest(nav: number): boolean
  /** two animation frames, or a moment where none come */
  painted(): Promise<void>

  open(step: Extract<Step, { do: 'open' }>, nav: number, leave: () => Promise<boolean>, ctx: Ctx): Promise<Done>
  /** the whole board again, nothing selected */
  refit(nav: number, leave: () => Promise<boolean>, ctx: Ctx): Promise<Done>
  zoom(to: 'all' | 'selection' | number, ctx: Ctx): Promise<Done>
  pan(x: number, y: number, ctx: Ctx): Promise<Done>
  /** the camera comes to rest */
  rest(ctx: Ctx): Promise<Done>
  /** where a frame that is not on this board lives; undefined: here, or on none */
  home(frame: string): Promise<string | undefined>

  /** the copies of a frame on this board, or the node of that key; with neither, the one selected */
  copies(o: { frame?: string; node?: string }): NodeRef[]
  /** a copy's document once it is up, loaded next when it is not; the camera stays. `wake`: out of its sleep, for what will
   *  scroll or light it */
  load(node: string, o: { wake?: boolean; signal: AbortSignal }): Promise<Done<Live>>
  /** the camera on one element of a frame */
  fitTo(live: Live, el: Element, ctx: Ctx): Promise<Done>
  /** the element is on the person's screen, not only in its frame's */
  inSight(live: Live, el: Element): boolean
  /** nothing of the shell's lies over that point of the frame (frame px) */
  reaches(live: Live, at: { x: number; y: number }): boolean

  /** a played drawing closed its own way, its last stroke saved; a drawing or a prototype the person is inside of on the
   *  canvas let go of. A drawing that could not be saved in time is said: it is kept, and still tried */
  leaveFrame(ctx: Ctx): Promise<Done>
  /** search, reviews, sheets and every mode, each through its own exit; the chrome and the sidebar shown */
  clear(): void
}

const fail = (code: Fail['code'], message: string, options?: Fail['options']): Fail => ({ ok: false, code, message, ...(options?.length ? { options } : {}) })
const OK = { ok: true } as const
const ERROR = 'shows an error - its card on the canvas says which'
const store = () => useStore.getState()

/** `cond` true, looked at every 50 ms, while the command lives and for `ms` at most. */
async function holds(cond: () => boolean, ctx: Ctx, ms: number): Promise<boolean> {
  for (const by = performance.now() + ms; ctx.alive() && performance.now() < by;) {
    if (cond()) return true
    await new Promise((r) => setTimeout(r, 50))
  }
  return ctx.alive() && cond()
}

const onScreen = (): Node[] => {
  const v = canvasCtl.view()
  return v ? store().nodes.filter((n) => !n.missing && n.x < v.x + v.w && n.x + n.w > v.x && n.y < v.y + v.h && n.y + n.h > v.y) : []
}
const ref = (n: Node): NodeRef => ({ node: n.key, frame: n.frame })
const playing = () => !!store().play || !!useDrawPlay.getState().at
/** The drawing in drawing mode on the canvas (a node in interact mode whose frame is a drawing). */
const drawingHere = (): string | null => {
  const s = store(), n = s.interact ? s.nodes.find((x) => x.key === s.interact) : undefined
  return n && s.frameFor(n)?.kind === 'draw' ? n.frame : null
}

/** What covers the view. */
function covers(): string | null {
  if (document.querySelector('[data-lightbox]')) return 'lightbox'
  if (useSearch.getState().open) return 'search'
  const jam = useJamUi.getState()
  return jam.focus ? 'review' : jam.sheet ? 'session' : null
}
/** The tool that takes the person's clicks: what they are stuck in when nothing covers the view. */
function tool(): string | null {
  const s = store()
  return useComments.getState().commentMode ? 'comment' : s.laser ? (s.laserInspect ? 'inspect' : 'target') : laserOn() ? 'laser' : null
}

/** The camera at rest where this command sent it. */
const camera = (ctx: Ctx) => canvasCtl.settled({ still: ctx.still, signal: ctx.signal })
const landed = async (ctx: Ctx): Promise<Done> => ((await camera(ctx)) ? OK : fail('timeout', 'the camera did not come to rest'))

/** Frames whose id holds a word of the one asked for: what to say when it is not there. */
const like = (word: string) => {
  const w = word.split('/').pop()!.toLowerCase()
  return (store().manifest?.frames ?? []).filter((f) => f.id.toLowerCase().includes(w)).slice(0, 10).map((f) => ({ name: f.id, ...(f.title ? { text: f.title } : {}) }))
}

/** A board's node keys as the page will show them (`boardNodeKeys`: a keyless node's too; an auto board sheds a deleted
 *  frame's); the Not on a board view's from its frames. Null when it cannot be read. */
async function nodesOf(board: string): Promise<string[] | null> {
  if (board === UNPLACED) { const m = await fetchMembership().catch(() => null); return m && boardNodeKeys(UNPLACED, m.unplaced.map((frame) => ({ frame }))) }
  const r = await api(`boards/${encodeURIComponent(board)}`).catch(() => null)
  const body = r?.ok ? await r.json().catch(() => null) as { board?: { nodes?: unknown; auto?: unknown } } | null : null
  if (!body?.board) return null
  const nodes = (Array.isArray(body.board.nodes) ? body.board.nodes : []).filter((n) => typeof (n as { frame?: unknown } | null)?.frame === 'string') as { frame: string }[]
  const keys = boardNodeKeys(board, nodes), frames = new Set((store().manifest?.frames ?? []).map((f) => f.id))
  return body.board.auto === true ? keys.filter((_, i) => frames.has(nodes[i]!.frame)) : keys
}

/** Where `open` goes, worked out before anything moves: the board named, else this one when it shows it, else the first
 *  that does (archives last) - the order `marver show` and a pasted link follow. */
async function target(o: Extract<Step, { do: 'open' }>): Promise<Done<{ to: ShowTarget }>> {
  const s = store()
  if (o.board && o.board !== s.board && o.board !== UNPLACED) {
    const names = await fetchBoardNames()
    if (!names.includes(o.board)) return fail('missing', `no board "${o.board}" on this canvas`, names.slice(0, 20).map((name) => ({ name, text: boardLabel(name) })))
  }
  if (!o.node && !o.frame && !o.scene) return { ok: true, to: { board: o.board ?? s.board } }
  if (o.node) {
    // checked where it is going, before anything is left: a played drawing is not closed for a node that is not there
    // the board on screen as loaded - unless its load failed: then as it is on disk, which the move loads again
    const on = o.board ?? s.board, keys = on === s.board && s.nodes.length ? s.nodes.map((n) => n.key) : await nodesOf(on)
    // one that cannot be confirmed is not gone to: nothing is left for it
    if (!keys) return fail('missing', `${boardLabel(on)} could not be read for node "${o.node}"`)
    if (!keys.includes(o.node)) return fail('missing', `no node "${o.node}" on ${boardLabel(on)} - "state" lists them`)
    return { ok: true, to: { board: on, n: [o.node] } }
  }
  const shows = (frames: string[]) => frames.some((f) => (o.frame ? f === o.frame : f.startsWith(`${o.scene}/`)))
  const what = o.frame ? { f: [o.frame] } : { s: [o.scene!] }, word = o.frame ?? o.scene!
  if ((o.board ?? s.board) === s.board && shows(s.nodes.filter((n) => !n.missing).map((n) => n.frame))) return { ok: true, to: { board: s.board, ...what } }
  const m = await fetchMembership()
  const home = m.boards.find((b) => (!o.board || b.name === o.board) && shows(b.frames))?.name ?? ((!o.board || o.board === UNPLACED) && shows(m.unplaced) ? UNPLACED : undefined)
  if (home) return { ok: true, to: { board: home, ...what } }
  return fail('missing', o.board ? `"${word}" is not on ${boardLabel(o.board)}` : `no ${o.frame ? 'frame' : 'scene'} "${word}" on this canvas`, like(word))
}

async function move(to: ShowTarget, nav: number, leave: () => Promise<boolean>, ctx: Ctx): Promise<Done> {
  const r = await moveTo(to, { nav, alive: ctx.alive, leave, landed: () => camera(ctx) })
  if (r === 'shown') return OK
  if (r === 'locked') return fail('locked', `${boardLabel(store().board)} is locked to this view: there is no way out of it here`)
  if (r === 'missing') return shell.stopped() ?? fail('missing', to.n ? `no node "${to.n[0]}" on ${boardLabel(to.board)} - "state" lists them` : `${boardLabel(to.board)} did not open`)
  return fail('timeout', 'the camera did not come to rest')
}

export const shell: Shell = {
  where() {
    const { board, play } = store(), drawing = useDrawPlay.getState().at ?? (play ? null : drawingHere())
    return { board, drawing, mode: drawing ? 'drawing' : !play ? 'canvas' : play.slides ? 'slides' : play.focus ? 'focus' : 'prototype' }
  },
  view() {
    const s = store()
    return {
      selected: s.nodes.filter((n) => s.selection.includes(n.key)).map(ref),
      visible: playing() ? [] : onScreen().map(ref),
      zoom: Math.round((canvasCtl.transform()?.s ?? s.scale) * 1000) / 1000,
      over: covers() ?? tool(), held: heldBy(), device: s.play?.device ?? null,
    }
  },
  titleOf: (frame) => { const m = store().manifest; return (m && frameById(m.frames, frame)?.title) ?? null },
  isSlide(frame) { const m = store().manifest, f = m && frameById(m.frames, frame); return f ? f.slide === true : null },
  slidesOn: (board) => modeAllowed(board, 'slides'),
  onDevicePicked,
  onChange(fn) { const a = useStore.subscribe(fn), b = useDrawPlay.subscribe(fn); return () => { a(); b() } },
  canvas: () => !playing(),
  byAgent: agentMoving,
  asAgent: agentMove,
  entering: playEntering,
  // an app tab out of sight keeps running, and says so over the bridge; a frame of no size shows nothing (an embedder hid it)
  visible: () => pageShown() && innerWidth > 0 && innerHeight > 0 && appState() !== 'hidden',
  covered: () => covers() !== null,
  held: heldBy,
  shut: () => (appState() === 'untrusted' ? fail('not-here', 'the Marver app no longer trusts this tab - open the canvas again')
    : appState() === 'hidden' ? fail('not-here', 'the person has another tab of the Marver app in front - ask them to come back to this one') : null),
  onShut: (fn) => { onAppSays(fn) },
  stopped: () => (canvasStopped() ? fail('stopped', `this canvas stopped - ${STOPPED_WAY}`) : null),
  booted,
  takeCamera: cancelBoot,
  navigate: navigated,
  navNow,
  isLatest,
  painted: () => new Promise((r) => { const late = setTimeout(r, 100); requestAnimationFrame(() => requestAnimationFrame(() => { clearTimeout(late); r() })) }),

  async open(step, nav, leave, ctx) {
    const t = await target(step)
    if (!t.ok) return t
    const r = await move(t.to, nav, leave, ctx)
    if (!r.ok || (!step.frame && !step.node)) return r
    // one frame asked for: there once it has something to show
    const node = () => { const s = store(); return s.nodes.find((n) => s.selection.includes(n.key)) }
    // asked for by name: it boots, also where the queue waits (an embedded canvas hidden, a very heavy board) - once it is
    // registered, which may come later than the move
    await holds(() => { const n = node(); if (n?.status === 'loading') admitNow(n.key); return n?.status !== 'loading' }, ctx, Infinity)
    const n = node()
    // the error itself stays on its card: a prototype's own words may hold what the person typed
    return n?.status === 'error' ? { ...fail('failed', `${n.frame} ${ERROR}`), detail: n.error } : OK
  },
  refit: (nav, leave, ctx) => move({ board: store().board }, nav, leave, ctx),
  async zoom(to, ctx) {
    const keys = store().selection
    if (to === 'selection' && !keys.length) return fail('missing', 'nothing is selected')
    if (to === 'all') canvasCtl.fitAll(); else if (to === 'selection') canvasCtl.fitNodes([...keys]); else canvasCtl.zoomTo(to)
    return landed(ctx)
  },
  async pan(x, y, ctx) {
    const v = canvasCtl.view(), s = canvasCtl.transform()?.s
    if (v && s) canvasCtl.panBy(-x * v.w * s, -y * v.h * s)
    return landed(ctx)
  },
  rest: landed,
  async home(frame) {
    const s = store()
    if (s.nodes.some((n) => n.frame === frame && !n.missing)) return undefined
    const m = await fetchMembership().catch(() => null)
    const on = m?.boards.filter((b) => b.frames.includes(frame)).map((b) => b.name) ?? []
    return on.includes(s.board) ? undefined : on[0]
  },

  copies({ frame, node }) {
    const s = store(), here = s.nodes.filter((n) => !n.missing)
    if (node) return here.filter((n) => n.key === node).map(ref)
    if (frame) return here.filter((n) => n.frame === frame).map(ref)
    return here.filter((n) => s.selection.includes(n.key)).map(ref)
  },
  async load(node, o) {
    const iframe = await canvasCtl.frameReady(node, o)
    if (iframe?.contentDocument) return { ok: true, iframe, doc: iframe.contentDocument }
    const n = store().nodes.find((x) => x.key === node), name = n?.frame ?? node
    return n?.status === 'error' ? { ...fail('failed', `${name} ${ERROR}`), detail: n.error } : fail('failed', o.signal.aborted ? `${name} is still loading - try again in a moment` : `${name} has nothing to show`)
  },
  async fitTo({ iframe }, el, ctx) {
    const box = visibleBox(el)
    if (!box) return fail('failed', 'it does not show in its frame')
    return (await canvasCtl.fitRect(toScreen(iframe, box), { of: 'screen', max: 2, pad: 48, still: ctx.still, signal: ctx.signal })) ? OK : fail('timeout', 'the camera did not come to rest')
  },
  inSight({ iframe }, el) {
    const box = visibleBox(el), c = document.querySelector('.sh-canvas')?.getBoundingClientRect()
    if (!box || !c) return false
    const r = toScreen(iframe, box)
    return r.left >= c.left && r.top >= c.top && r.right <= c.right && r.bottom <= c.bottom
  },
  reaches({ iframe }, p) {
    const b = toScreen(iframe, { left: p.x, right: p.x, top: p.y, bottom: p.y })
    return document.elementFromPoint(b.left, b.top) === iframe
  },

  async leaveFrame(ctx) {
    const play = useDrawPlay.getState()
    if (play.at) {
      leaveDrawing()
      const saved = await holds(() => !useDrawPlay.getState().at, ctx, 3500)   // its own wait for the last save
      if (!saved && ctx.alive()) return fail('failed', 'the drawing\'s last stroke is not saved yet - it is kept, try again in a moment')
    }
    if (!ctx.alive()) return fail('superseded', '')
    if (store().interact) store().setInteract(null)
    return OK
  },
  clear() {
    const s = store(), c = useComments.getState(), jam = useJamUi.getState()
    toggleSearch(false)
    // the lightbox keeps its state to itself: its own button is its only way out
    document.querySelector<HTMLElement>('[data-lightbox-close]')?.click()
    jam.setFocus(false); jam.setSheet(null); letGoOfTile(); useJamUi.getState().close()
    c.setMode(false); c.setActive(null); c.setDraft(null)
    s.setLaser(false); laserOff()
    setHideUI(false)
    useStore.setState({ panelOpen: true })
    useBars.setState({ canvas: true, play: true })
  },
}
