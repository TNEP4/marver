/**
 * The laser's trail (spec 40 section 4): Excalidraw 0.18.1's laser, exactly - its own package (`@excalidraw/laser-pointer`
 * 1.3.1, MIT, Copyright (c) 2023 Excalidraw) with its own recipe (`LaserTrails.getTrailOptions`, `AnimatedTrail`):
 *
 *   - `simplify 0`, `streamline 0.4`, radius 2 (Excalidraw leaves the package's default `size`): 4 px wide on screen at
 *     any zoom - the outline is asked for at `2 / zoom` in world units;
 *   - each point fades over 1 s (`DECAY_TIME`) and the tail narrows over its newest 50 points (`DECAY_LENGTH`), both
 *     through `easeOut` - so the whole trail is gone about 1 s after the pointer stops;
 *   - solid `red`, no glow; one SVG path per trail, from `getSvgPathFromStroke` (quadratic midpoints, 2 decimals);
 *   - the points are kept in world coordinates (the trail stays on its spot while the canvas pans or zooms mid-stroke)
 *     and turned into screen coordinates on every animation frame;
 *   - the loop runs only while a trail is alive: a finished trail is dropped once its outline is empty, and with none
 *     left the loop stops. Nothing here touches a frame.
 */
import { LaserPointer, type LaserPointerOptions } from '@excalidraw/laser-pointer'

/** Excalidraw's `easeOut` (`chunk-4FTI6OG3.js`). */
export const easeOut = (k: number) => 1 - Math.pow(1 - k, 4)
export const DECAY_TIME = 1000
export const DECAY_LENGTH = 50
/** Excalidraw's `DEFAULT_LASER_COLOR`. */
export const LASER_FILL = 'red'
/** The package's default `size` (a radius), which Excalidraw keeps. */
export const LASER_RADIUS = 2

/** `LaserTrails.getTrailOptions()`: the third value of a point is the time it was added (`performance.now()`). */
export const TRAIL_OPTIONS: Partial<LaserPointerOptions> = {
  simplify: 0,
  streamline: 0.4,
  sizeMapping: (c) => {
    const t = Math.max(0, 1 - (performance.now() - c.pressure) / DECAY_TIME)
    const l = (DECAY_LENGTH - Math.min(DECAY_LENGTH, c.totalLength - c.currentIndex)) / DECAY_LENGTH
    return Math.min(easeOut(l), easeOut(t))
  },
}

const avg = (a: number, b: number) => (a + b) / 2
/** Excalidraw's `getSvgPathFromStroke` (`chunk-4FTI6OG3.js`): '' under 4 points. */
export function svgPathFromStroke(points: readonly (readonly number[])[], closed = true): string {
  const len = points.length
  if (len < 4) return ''
  let a = points[0], b = points[1]
  const c = points[2]
  let result = `M${a[0].toFixed(2)},${a[1].toFixed(2)} Q${b[0].toFixed(2)},${b[1].toFixed(2)} ${avg(b[0], c[0]).toFixed(2)},${avg(b[1], c[1]).toFixed(2)} T`
  for (let i = 2, max = len - 1; i < max; i++) {
    a = points[i]; b = points[i + 1]
    result += `${avg(a[0], b[0]).toFixed(2)},${avg(a[1], b[1]).toFixed(2)} `
  }
  if (closed) result += 'Z'
  return result
}

/** Where the trails are drawn: world -> the layer's own px, and the zoom (screen px per world px), read every frame. */
export interface TrailView {
  toScreen(x: number, y: number): [number, number]
  zoom(): number
}

const SVG_NS = 'http://www.w3.org/2000/svg'

/** The trails of one layer: `start`/`add`/`end` in world coordinates; drawn into `svg`, one path each. */
export class Trails {
  private current: { lp: LaserPointer; el: SVGPathElement } | null = null
  private past: { lp: LaserPointer; el: SVGPathElement }[] = []
  private raf = 0
  /** frames drawn - a test and the recorder read it (the loop stops when nothing is alive) */
  frames = 0
  constructor(private svg: SVGSVGElement, private view: TrailView) {}

  /** Is any trail still on screen (or being drawn)? */
  get alive(): boolean { return !!this.current || this.past.length > 0 }

  start(x: number, y: number): void {
    if (this.current) this.end()
    const el = document.createElementNS(SVG_NS, 'path')
    el.setAttribute('fill', LASER_FILL)
    el.setAttribute('data-laser-trail', '')
    this.svg.appendChild(el)
    this.current = { lp: new LaserPointer(TRAIL_OPTIONS), el }
    this.current.lp.addPoint([x, y, performance.now()])
    this.kick()
  }

  add(x: number, y: number): void {
    if (!this.current) return
    this.current.lp.addPoint([x, y, performance.now()])
    this.kick()
  }

  /** `AnimatedTrail.endPath`: closed, its head no longer kept - it fades out from here. */
  end(): void {
    const t = this.current
    if (!t) return
    t.lp.close()
    t.lp.options.keepHead = false
    this.past.push(t)
    this.current = null
    this.kick()
  }

  /** Everything gone at once (the layer unmounts). */
  clear(): void {
    cancelAnimationFrame(this.raf); this.raf = 0
    for (const t of [...this.past, ...(this.current ? [this.current] : [])]) t.el.remove()
    this.past = []; this.current = null
  }

  private kick(): void { if (!this.raf) this.raf = requestAnimationFrame(this.frame) }

  private frame = (): void => {
    this.raf = 0
    this.frames++
    const z = this.view.zoom() || 1
    const draw = (t: { lp: LaserPointer; el: SVGPathElement }) => {
      const pts = t.lp.getStrokeOutline(LASER_RADIUS / z).map(([x, y]) => this.view.toScreen(x, y))
      t.el.setAttribute('d', svgPathFromStroke(pts, true))
    }
    for (const t of this.past) draw(t)
    if (this.current) draw(this.current)
    // `AnimatedTrail.onFrame`: a finished trail goes once nothing of it is left
    this.past = this.past.filter((t) => {
      if (t.lp.getStrokeOutline().length !== 0) return true
      t.el.remove()
      return false
    })
    if (this.alive) this.raf = requestAnimationFrame(this.frame)
  }
}
