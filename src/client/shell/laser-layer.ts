/**
 * The laser's layer (spec 40 10.3): one screen-space SVG layer per surface, which takes the pointer only while the
 * laser is on (`body.sh-laser-pen`), so frames never see it then - a stroke never clicks a button, selects or deselects
 * a frame, or advances a slide.
 *
 *   - **Canvas:** the last child of `.sh-canvas`, under every chrome surface (z 1 - the sidebar, toolbar, lane, menus
 *     and toasts sit at 9 and up). A wheel over it reaches the canvas's own wheel handler (it is inside `.sh-canvas`),
 *     so pan and zoom keep working; holding Space pans (`body.sh-space`: the layer stops taking the pointer, as nodes
 *     do - a frame with the keyboard forwards Space while the laser is on, jam-keys.ts). The trail is kept in world
 *     coordinates. The canvas's comment controls (pins, the stack, an open card, a draft's composer) live in the
 *     transformed world, under the layer: the layer lets the pointer go while it is over one (`host.through`).
 *   - **Play:** a child of `.sh-play-stage`, under play's comments, so a live picture of the stage stays eligible
 *     (live-picture.ts admits what is inside the stage). A wheel scrolls what is under the pointer on stage (a panel,
 *     then its ancestors, then the page).
 *   - **A drawing opened in play:** over its iframe, under its bars and comments.
 *
 * While the laser is on, a pointerdown on the layer starts a stroke (`preventDefault`, no propagation); the stroke's
 * pointerup and the click that follows are consumed (a capture-phase click listener, once). Only the primary button
 * draws. The selection, interactive mode and the camera are untouched. It draws only while pressed - no hover trail.
 *
 * It also follows the pointer (pressed or not) to say which frame instance is under it (10.4): `I` in a capture then
 * pictures the frame you are over, though the frame itself never saw the pointer. And it hands every stroke out,
 * whole, through laser-strokes.ts.
 */
import { Trails, type TrailView } from './laser-trail.ts'
import { captureNow, emitEnter, emitStart, emitStroke, setFinisher, type LaserStroke, type LaserSurface, type StrokeFrame, type StrokePoint } from './laser-strokes.ts'
import { laserCancelHold, laserOn, laserStroked, useLaser } from './laser.ts'

/** A frame instance under a point: the capture's instance key, the frame it shows, its iframe. */
export interface LaserInstance { key: string; frame: string; iframe: HTMLIFrameElement }

export interface LayerHost {
  surface: LaserSurface
  /** client px -> the trail's coordinates (world on the canvas; the layer's own px elsewhere) */
  toWorld(cx: number, cy: number, layer: DOMRect): [number, number]
  /** the trail's coordinates -> the layer's own px */
  toScreen(x: number, y: number): [number, number]
  /** screen px per trail unit (the canvas zoom; 1 elsewhere) */
  zoom(): number
  /** the frame instance under a client point, if any */
  instanceAt(cx: number, cy: number): LaserInstance | null
  /** the pointer moved over an instance (or off every one) - pressed or not */
  over?(key: string | null): void
  /** a wheel over the layer (play: the frame on stage scrolls); the canvas's own handler needs none */
  wheel?(e: WheelEvent): void
  /** controls under the layer that keep the pointer while the laser is on (a selector): the canvas's comment pins,
   *  cards and composers live in the transformed world (`.sh-content`'s stacking context), which the layer sits above */
  through?: string
}

const SVG_NS = 'http://www.w3.org/2000/svg'
let seq = 0
const rid = () => `ls-${Date.now().toString(36)}-${(++seq).toString(36)}`

/** Where a frame point is as the record keeps it, now (code review r2 #5): a drawing's scene point through its camera
 *  (its provider's `toScene`), else the frame's document px (`x + scrollX`, `y + scrollY` - a frame scrolled sideways
 *  moves its points across, code review r5) - read straight from the same-origin frame. Null when the frame cannot say
 *  (gone, not ready). */
export function storedAt(iframe: HTMLIFrameElement, vx: number, vy: number): { space: 'doc' | 'scene'; x: number; y: number } | null {
  try {
    const w = iframe.contentWindow as (Window & { __mvAnchorProvider?: { ready?: () => boolean; toScene?: (x: number, y: number) => { x: number; y: number } | null } }) | null
    if (!w) return null
    const P = w.__mvAnchorProvider
    if (P && typeof P.toScene === 'function') {
      const sc = typeof P.ready !== 'function' || P.ready() ? P.toScene(vx, vy) : null
      return sc && Number.isFinite(sc.x) && Number.isFinite(sc.y) ? { space: 'scene', x: sc.x, y: sc.y } : null
    }
    const sx = w.scrollX, sy = w.scrollY
    return Number.isFinite(sx) && Number.isFinite(sy) ? { space: 'doc', x: vx + sx, y: vy + sy } : null
  } catch { return null }
}
/** A point's stored twin (StrokeFrame `stored`), kept point for point with `runs`. The space is the frame's first point's;
 *  a point that cannot be read (or reads in another space) takes the last one's offset - and a frame whose first point
 *  could not be read keeps none (its probe's answer places it, as before). */
function storePoint(f: StrokeFrame, iframe: HTMLIFrameElement, vx: number, vy: number, t: number, run: boolean) {
  if (f.runs.length === 1 && f.runs[0].length === 1) {
    const at = storedAt(iframe, vx, vy)
    if (!at) return
    f.space = at.space
    f.stored = [[[at.x, at.y, t]]]
    return
  }
  if (!f.stored || !f.space) return
  if (run) f.stored.push([])
  const at = storedAt(iframe, vx, vy)
  if (at && at.space === f.space) { f.stored[f.stored.length - 1].push([at.x, at.y, t]); return }
  // the last point read, and where it was on the frame
  const ri = f.runs.length - 1, pi = f.runs[ri].length - 1
  const lastV = pi > 0 ? f.runs[ri][pi - 1] : f.runs[ri - 1]?.[f.runs[ri - 1].length - 1]
  const lastS = pi > 0 ? f.stored[ri][pi - 1] : f.stored[ri - 1]?.[f.stored[ri - 1].length - 1]
  f.stored[f.stored.length - 1].push(lastV && lastS ? [lastS[0] + (vx - lastV[0]), lastS[1] + (vy - lastV[1]), t] : [vx, vy, t])
}

/** Mount the layer as the last child of `parent`; returns the unmount. */
export function mountLaserLayer(parent: HTMLElement, host: LayerHost): () => void {
  const layer = document.createElement('div')
  layer.className = `sh-laser-layer sh-no-pan ${host.surface}`
  layer.setAttribute('data-laser-layer', host.surface)
  layer.setAttribute('aria-hidden', 'true')
  const svg = document.createElementNS(SVG_NS, 'svg')
  layer.appendChild(svg)
  parent.appendChild(layer)
  let rect = layer.getBoundingClientRect()
  const view: TrailView = { toScreen: (x, y) => host.toScreen(x, y), zoom: () => host.zoom() }
  const trails = new Trails(svg, view)
  ;(layer as unknown as { __trails: Trails }).__trails = trails   // tests read the frames drawn

  interface Live { id: string; pointer: number; t0: number; startedAt: number; world: StrokePoint[]; screen: StrokePoint[]; frames: Map<string, StrokeFrame>; last: string | null }
  let live: Live | null = null

  /** One sample: the trail, the world and screen points, and the frame instance under it in its own px. */
  const sample = (s: Live, cx: number, cy: number) => {
    const t = Math.round(performance.now() - s.t0)
    const [wx, wy] = host.toWorld(cx, cy, rect)
    s.screen.push([cx, cy, t])
    if (host.surface === 'canvas') s.world.push([wx, wy, t])
    const inst = host.instanceAt(cx, cy)
    if (inst) {
      const r = inst.iframe.getBoundingClientRect()
      const w = inst.iframe.offsetWidth
      const scale = w > 0 ? r.width / w : 1
      let f = s.frames.get(inst.key)
      if (!f) { f = { key: inst.key, frame: inst.frame, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, scale, runs: [] }; s.frames.set(inst.key, f); emitEnter({ id: s.id, key: inst.key }) }
      const vx = (cx - r.left) / scale, vy = (cy - r.top) / scale
      const run = s.last !== inst.key || !f.runs.length
      if (run) f.runs.push([])
      f.runs[f.runs.length - 1].push([vx, vy, t])
      storePoint(f, inst.iframe, vx, vy, t, run)
    }
    s.last = inst?.key ?? null
    return [wx, wy] as const
  }

  /** `byRelease`: the stroke's own pointerup ended it. Ended from outside (L released mid-stroke, a capture's end), the
   *  button is still down: its release and click are still the stroke's, consumed when they come. */
  const finish = (byRelease = false, at?: { x: number; y: number }) => {
    const s = live
    if (!s) return
    // its last instant is a sample of its own (code review r3 #3): a press held still for 3 s moved last at its start,
    // and its duration, its dwell and the words said while it lasted all end where the stroke does - where it was
    // released, or (ended from outside) where it last was, now
    const end = at ?? (s.screen.length ? { x: s.screen[s.screen.length - 1][0], y: s.screen[s.screen.length - 1][1] } : null)
    const lastT = s.screen.length ? s.screen[s.screen.length - 1][2] : -1
    if (end && Math.round(performance.now() - s.t0) > lastT) {
      try { const [x, y] = sample(s, end.x, end.y); if (at) trails.add(x, y) } catch { /* the layer is going */ }
    }
    live = null
    setFinisher(null)
    if (!byRelease) addEventListener('pointerup', (e) => { if (e.pointerId === s.pointer) { e.stopPropagation(); eatClick() } }, { capture: true, once: true })
    trails.end()
    try { if (layer.hasPointerCapture(s.pointer)) layer.releasePointerCapture(s.pointer) } catch { /* gone */ }
    const last = s.screen[s.screen.length - 1]
    const stroke: LaserStroke = { id: s.id, startedAt: s.startedAt, dur: last ? last[2] : 0, surface: host.surface,
      world: host.surface === 'canvas' ? s.world : null, screen: s.screen, frames: [...s.frames.values()] }
    emitStroke(stroke)
  }

  // the click a stroke's release makes lands nowhere: consumed once, in the capture phase, and only right after it
  const eatClick = () => {
    const kill = (e: Event) => { e.preventDefault(); e.stopImmediatePropagation() }
    addEventListener('click', kill, { capture: true, once: true })
    setTimeout(() => removeEventListener('click', kill, { capture: true }), 0)
  }

  let lastOver = 0, overKey: string | null | undefined
  const follow = (cx: number, cy: number) => {
    if (!host.over) return
    const now = performance.now()
    if (now - lastOver < 60) return
    lastOver = now
    const k = host.instanceAt(cx, cy)?.key ?? null
    if (k !== overKey || k) { overKey = k; host.over(k) }
  }

  // the controls that keep the pointer (host.through): while the pointer is over one the layer lets it go
  // (`.through`: pointer-events none) and takes it back once the pointer leaves it - a hit test from the shell's
  // document at each move and over (an iframe takes the pointer from the shell: entering it is an over on its element)
  let thru: Element | null = null
  const controlAt = (cx: number, cy: number): Element | null => {
    if (!host.through) return null
    for (const el of document.elementsFromPoint(cx, cy)) {
      if (el === layer || layer.contains(el)) continue
      return el.closest(host.through)
    }
    return null
  }
  const setThrough = (c: Element | null) => {
    if (c === thru) return
    thru = c
    layer.classList.toggle('through', !!c)
  }
  const recheck = (e: PointerEvent) => {
    if (!host.through) return
    if (!laserOn() || live) { setThrough(null); return }
    setThrough(controlAt(e.clientX, e.clientY))
  }
  // the pointer leaving the control for no element of the shell's (a frame's iframe takes it, or it left the window):
  // the layer takes it back - no move in the shell's document would say so
  const left = (e: PointerEvent) => {
    if (!thru || !(e.target instanceof Node) || !thru.contains(e.target)) return
    const to = e.relatedTarget
    if (!(to instanceof Node) || !thru.contains(to)) setThrough(null)
  }
  // turned on or off, the layer takes the pointer again: the next move says if it is over a control
  const unsub = host.through ? useLaser.subscribe(() => setThrough(null)) : () => {}
  if (host.through) {
    addEventListener('pointermove', recheck, true)
    addEventListener('pointerover', recheck, true)
    addEventListener('pointerout', left, true)
  }

  const down = (e: PointerEvent) => {
    if (!laserOn()) return
    // a press over a control (a touch, with no move first): the layer lets go - the control has the next press, and
    // this one draws nothing
    const c = live ? null : controlAt(e.clientX, e.clientY)
    if (c) { setThrough(c); e.preventDefault(); e.stopPropagation(); eatClick(); return }
    e.preventDefault()
    e.stopPropagation()
    if (e.button !== 0 || live) return
    rect = layer.getBoundingClientRect()
    try { layer.setPointerCapture(e.pointerId) } catch { /* a synthetic pointer */ }
    const s: Live = { id: rid(), pointer: e.pointerId, t0: performance.now(), startedAt: captureNow(), world: [], screen: [], frames: new Map(), last: null }
    live = s
    setFinisher(finish)
    laserStroked()
    emitStart({ id: s.id, startedAt: s.startedAt, surface: host.surface })
    const [x, y] = sample(s, e.clientX, e.clientY)
    trails.start(x, y)
  }
  const move = (e: PointerEvent) => {
    if (!laserOn()) return
    follow(e.clientX, e.clientY)
    const s = live
    if (!s || e.pointerId !== s.pointer) return
    const [x, y] = sample(s, e.clientX, e.clientY)
    trails.add(x, y)
  }
  const up = (e: PointerEvent) => {
    if (!live || e.pointerId !== live.pointer) return
    e.preventDefault()
    e.stopPropagation()
    finish(true, { x: e.clientX, y: e.clientY })
    eatClick()
  }
  const cancel = (e: PointerEvent) => {
    if (live && e.pointerId === live.pointer) finish(true)
    laserCancelHold()
  }
  const lost = (e: PointerEvent) => { if (live && e.pointerId === live.pointer) finish(true) }
  const stop = (e: Event) => { if (laserOn()) { e.preventDefault(); e.stopPropagation() } }
  const wheel = (e: WheelEvent) => { if (laserOn()) host.wheel?.(e) }

  layer.addEventListener('pointerdown', down)
  layer.addEventListener('pointermove', move)
  layer.addEventListener('pointerup', up)
  layer.addEventListener('pointercancel', cancel)
  layer.addEventListener('lostpointercapture', lost)
  layer.addEventListener('click', stop)
  layer.addEventListener('dblclick', stop)
  layer.addEventListener('wheel', wheel, { passive: false })
  return () => {
    finish(true)
    trails.clear()
    unsub()
    if (host.through) { removeEventListener('pointermove', recheck, true); removeEventListener('pointerover', recheck, true); removeEventListener('pointerout', left, true) }
    layer.remove()
  }
}

/** Excalidraw's laser cursor (`chunk-4FTI6OG3.js`, `laserPointerCursor*`), light and dark, as CSS `cursor` values. */
const CURSOR_TAG = '<svg viewBox="0 0 24 24" stroke-width="1" width="28" height="28" xmlns="http://www.w3.org/2000/svg">'
const CURSOR_BG = '<path d="M6.164 11.755a5.314 5.314 0 0 1-4.932-5.298 5.314 5.314 0 0 1 5.311-5.311 5.314 5.314 0 0 1 5.307 5.113l8.773 8.773a3.322 3.322 0 0 1 0 4.696l-.895.895a3.322 3.322 0 0 1-4.696 0l-8.868-8.868Z" style="fill:#fff"/>'
const CURSOR_ICON = '<path stroke="#1b1b1f" fill="#fff" d="m7.868 11.113 7.773 7.774a2.359 2.359 0 0 0 1.667.691 2.368 2.368 0 0 0 2.357-2.358c0-.625-.248-1.225-.69-1.667L11.201 7.78 9.558 9.469l-1.69 1.643v.001Zm10.273 3.606-3.333 3.333m-3.25-6.583 2 2m-7-7 3 3M3.664 3.625l1 1M2.529 6.922l1.407-.144m5.735-2.932-1.118.866M4.285 9.823l.758-1.194m1.863-6.207-.13 1.408"/>'
export const LASER_CURSOR_LIGHT = `url("data:image/svg+xml,${encodeURIComponent(`${CURSOR_TAG}${CURSOR_ICON}</svg>`)}"), auto`
export const LASER_CURSOR_DARK = `url("data:image/svg+xml,${encodeURIComponent(`${CURSOR_TAG}${CURSOR_BG}${CURSOR_ICON}</svg>`)}"), auto`
if (typeof document !== 'undefined') {
  document.documentElement.style.setProperty('--sh-laser-cursor', LASER_CURSOR_LIGHT)
  document.documentElement.style.setProperty('--sh-laser-cursor-dark', LASER_CURSOR_DARK)
}
