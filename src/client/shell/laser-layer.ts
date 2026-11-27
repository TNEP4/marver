/**
 * The laser's layer (spec 40 10.3): one screen-space SVG layer per surface, which takes the pointer only while the
 * laser is on (`body.sh-laser-pen`), so frames never see it then - a stroke never clicks a button, selects or deselects
 * a frame, or advances a slide.
 *
 *   - **Canvas:** the last child of `.sh-canvas`, under every chrome surface (z 1 - the sidebar, toolbar, lane, menus
 *     and toasts sit at 9 and up). A wheel over it reaches the canvas's own wheel handler (it is inside `.sh-canvas`),
 *     so pan and zoom keep working; holding Space pans (`body.sh-space`: the layer stops taking the pointer, as nodes
 *     do). The trail is kept in world coordinates.
 *   - **Play:** a child of `.sh-play-stage`, under play's comments, so a live picture of the stage stays eligible
 *     (live-picture.ts admits what is inside the stage). A wheel scrolls the frame on stage.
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
import { captureNow, emitStart, emitStroke, setFinisher, type LaserStroke, type LaserSurface, type StrokeFrame, type StrokePoint } from './laser-strokes.ts'
import { laserCancelHold, laserOn, laserStroked } from './laser.ts'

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
}

const SVG_NS = 'http://www.w3.org/2000/svg'
let seq = 0
const rid = () => `ls-${Date.now().toString(36)}-${(++seq).toString(36)}`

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
      if (!f) { f = { key: inst.key, frame: inst.frame, rect: { x: r.left, y: r.top, w: r.width, h: r.height }, scale, runs: [] }; s.frames.set(inst.key, f) }
      if (s.last !== inst.key || !f.runs.length) f.runs.push([])
      f.runs[f.runs.length - 1].push([(cx - r.left) / scale, (cy - r.top) / scale, t])
    }
    s.last = inst?.key ?? null
    return [wx, wy] as const
  }

  /** `byRelease`: the stroke's own pointerup ended it. Ended from outside (L released mid-stroke, a capture's end), the
   *  button is still down: its release and click are still the stroke's, consumed when they come. */
  const finish = (byRelease = false) => {
    const s = live
    if (!s) return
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

  const down = (e: PointerEvent) => {
    if (!laserOn()) return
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
    finish(true)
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
