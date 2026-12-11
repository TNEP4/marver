/**
 * The shell as agent drive needs it (spec 47): what is on screen, the moves on the canvas, and every way out a stuck
 * person may need. Each calls what the buttons call; the executor (run.ts) knows nothing else of the shell, so its tests
 * give it another one. Dependencies point from drive into the shell, never back.
 */
import type { DriveState, NodeRef, Step } from '../../../shared/drive.ts'
import type { ShowTarget } from '../../../shared/deep-link.ts'
import { canvasStopped, STOPPED_WAY } from '../api.ts'
import { appState } from '../app-bridge.ts'
import { cancelBoot, canvasCtl } from '../canvas/ctl.ts'
import { iframeOf } from '../canvas/frame-registry.ts'
import { useComments } from '../comments-store.ts'
import { useDrawPlay } from '../draw/play-state.ts'
import { isLatest, navigated, navNow } from '../goto.ts'
import { UNPLACED } from '../hash.ts'
import { letGoOfTile, useJamUi } from '../jam-state.ts'
import { laserOff } from '../laser.ts'
import { PAGE_ID } from '../recorder.ts'
import { toggleSearch, useSearch } from '../search/Search.tsx'
import { booted, cameraLanded, heldBy, moveTo } from '../show.ts'
import { boardLabel, fetchBoardNames, fetchMembership, frameById, useStore, type Node } from '../store.ts'
import { isHideUI, toggleHideUI } from '../Toolbar.tsx'
import type { Ctx, Done, Fail } from './contract.ts'

/** A frame's document on the canvas. */
export interface Live { iframe: HTMLIFrameElement; doc: Document }
/** Where the person is: asked at every change of the store, so it costs nothing. `drawing`: the one open for drawing, in
 *  play or on the canvas. */
export type Where = Pick<DriveState, 'board' | 'mode'> & { drawing: string | null }
/** What else is on screen, without what play, the UI and the spotlight say for themselves. */
export type View = Pick<DriveState, 'page' | 'selected' | 'visible' | 'zoom' | 'over' | 'held'>

export interface Shell {
  where(): Where
  view(): View
  titleOf(frame: string): string | null
  /** told when `where` may say something else */
  onChange(fn: () => void): () => void
  /** the canvas is what the person sees: nothing plays over it */
  canvas(): boolean
  visible(): boolean
  held(): DriveState['held']
  /** why nothing may move here any more, or null */
  shut(): Fail | null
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
  /** a copy's document, when it is up */
  live(node: string): Live | null
  /** the same, the camera sent to it first when it is not up yet */
  wake(node: string, ctx: Ctx): Promise<Done<Live>>
  /** the camera on one element of a frame */
  fitTo(live: Live, el: Element, ctx: Ctx): Promise<Done>
  /** the element is on the person's screen, not only in its frame's */
  inSight(live: Live, el: Element): boolean

  /** a played drawing closed its own way, its last stroke saved; a drawing or a prototype the person is inside of on the
   *  canvas let go of */
  leaveFrame(ctx: Ctx): Promise<void>
  /** search, reviews, sheets and every mode, each through its own exit; the chrome and the sidebar shown */
  clear(): void
}

/** The camera on a rect of the world: package 3's (canvas/ctl.ts). TODO(drive47): `canvasCtl.fitRect` once it is there. */
const fitRect = (x: number, y: number, w: number, h: number) => (canvasCtl as typeof canvasCtl & { fitRect(x: number, y: number, w: number, h: number): void }).fitRect(x, y, w, h)

const fail = (code: Fail['code'], message: string, options?: Fail['options']): Fail => ({ ok: false, code, message, ...(options?.length ? { options } : {}) })
const OK = { ok: true } as const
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

/** What covers the view, if anything does. */
function over(): string | null {
  if (useSearch.getState().open) return 'search'
  if (document.querySelector('[data-lightbox]')) return 'lightbox'
  const jam = useJamUi.getState()
  return jam.focus ? 'review' : jam.sheet ? 'session' : null
}

/** The camera at rest where this command sent it. */
const camera = (ctx: Ctx) => cameraLanded(ctx.alive)
const landed = async (ctx: Ctx): Promise<Done> => ((await camera(ctx)) ? OK : fail('timeout', 'the camera did not come to rest'))

/** Frames whose id holds a word of the one asked for: what to say when it is not there. */
const like = (word: string) => {
  const w = word.split('/').pop()!.toLowerCase()
  return (store().manifest?.frames ?? []).filter((f) => f.id.toLowerCase().includes(w)).slice(0, 10).map((f) => ({ name: f.id, ...(f.title ? { text: f.title } : {}) }))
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
  if (o.node) return { ok: true, to: { board: o.board ?? s.board, n: [o.node] } }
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
      page: PAGE_ID,
      selected: s.nodes.filter((n) => s.selection.includes(n.key)).map(ref),
      visible: playing() ? [] : onScreen().map(ref),
      zoom: Math.round((canvasCtl.transform()?.s ?? s.scale) * 1000) / 1000,
      over: over(), held: heldBy(),
    }
  },
  titleOf: (frame) => { const m = store().manifest; return (m && frameById(m.frames, frame)?.title) ?? null },
  onChange(fn) { const a = useStore.subscribe(fn), b = useDrawPlay.subscribe(fn); return () => { a(); b() } },
  canvas: () => !playing(),
  // an app tab out of sight keeps running, and says so over the bridge; a frame of no size shows nothing (an embedder hid it)
  visible: () => document.visibilityState === 'visible' && innerWidth > 0 && innerHeight > 0 && appState() !== 'hidden',
  held: heldBy,
  shut: () => (appState() === 'untrusted' ? fail('not-here', 'the Marver app no longer trusts this tab - open the canvas again') : null),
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
    await holds(() => node()?.status !== 'loading', ctx, Infinity)
    const n = node()
    return n?.status === 'error' ? fail('failed', `${n.frame} has an error: ${n.error ?? 'it did not render'}`) : OK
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
  live(node) {
    const iframe = iframeOf(node), n = store().nodes.find((x) => x.key === node)
    try { return n?.status === 'ready' && iframe?.contentDocument ? { iframe, doc: iframe.contentDocument } : null } catch { return null }
  },
  async wake(node, ctx) {
    if (!shell.live(node)) {
      canvasCtl.fitNodes([node])
      await holds(() => store().nodes.find((n) => n.key === node)?.status !== 'loading', ctx, Infinity)
    }
    const live = shell.live(node)
    return live ? { ok: true, ...live } : fail('failed', `${store().nodes.find((n) => n.key === node)?.frame ?? node} has nothing to show`)
  },
  async fitTo(live, el, ctx) {
    const r = onGlass(live, el), t = canvasCtl.transform(), c = document.querySelector('.sh-canvas')?.getBoundingClientRect()
    if (!t || !c) return fail('not-here', 'there is no canvas here')
    fitRect((r.x - c.x - t.x) / t.s, (r.y - c.y - t.y) / t.s, r.width / t.s, r.height / t.s)
    return landed(ctx)
  },
  inSight(live, el) {
    const r = onGlass(live, el), c = document.querySelector('.sh-canvas')?.getBoundingClientRect()
    return !!c && r.width > 0 && r.height > 0 && r.left >= c.left && r.top >= c.top && r.right <= c.right && r.bottom <= c.bottom
  },

  async leaveFrame(ctx) {
    const play = useDrawPlay.getState()
    if (play.at) { play.leave?.(); await holds(() => !useDrawPlay.getState().at, ctx, 3500) }   // its own wait for the last save
    if (store().interact) store().setInteract(null)
  },
  clear() {
    const s = store(), c = useComments.getState(), jam = useJamUi.getState()
    toggleSearch(false)
    // the lightbox keeps its state to itself: its own button is its only way out
    document.querySelector<HTMLElement>('[data-lightbox-close]')?.click()
    jam.setFocus(false); jam.setSheet(null); letGoOfTile(); useJamUi.getState().close()
    c.setMode(false); c.setActive(null); c.setDraft(null)
    s.setLaser(false); laserOff()
    if (isHideUI()) toggleHideUI()
    if (!store().panelOpen) s.togglePanel()
  },
}

/** An element's part that shows in its frame, where it is on the person's screen: the frame's scale, then the camera's. */
function onGlass({ iframe, doc }: Live, el: Element): DOMRect {
  const f = iframe.getBoundingClientRect(), r = el.getBoundingClientRect(), w = iframe.clientWidth || 1, h = iframe.clientHeight || 1
  const view = doc.documentElement
  const l = Math.max(0, r.left), t = Math.max(0, r.top), right = Math.min(view.clientWidth || w, r.right), bottom = Math.min(view.clientHeight || h, r.bottom)
  const kx = f.width / w, ky = f.height / h
  return new DOMRect(f.x + l * kx, f.y + t * ky, Math.max(0, right - l) * kx, Math.max(0, bottom - t) * ky)
}
