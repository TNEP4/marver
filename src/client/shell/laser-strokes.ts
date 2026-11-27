/**
 * The laser's strokes, for whoever records them (spec 40 sections 5b and 10.5): the layer (`laser-layer.ts`) samples the
 * pointer itself - frames never see it while the laser is on - and hands each stroke out here, finished, with what a
 * capture needs to place it: world coordinates on the canvas, the screen points, and per frame instance under it the
 * points already in that frame's own viewport px (taken at each event, so a pan or zoom mid-stroke stays exact) plus
 * the client -> frame mapping at the moment the stroke entered it. Nothing here records: outside a capture a stroke is
 * a pointer for the people watching (section 6), and this module only says it happened.
 *
 *   onStrokeStart(fn)  a stroke began (`{ id, startedAt, surface }`)
 *   onStrokeEnter(fn)  a stroke came over a frame instance, the first time (`{ id, key }`)
 *   onStroke(fn)       a stroke ended, whole (`LaserStroke`)
 *   finishStroke()     end the stroke in progress now (E, ⇧E and page leave end a capture with it - 10.10)
 */

/** Where the layer is: the canvas (world coordinates), play's stage, or a drawing opened in play. */
export type LaserSurface = 'canvas' | 'play' | 'draw-play'

/** `[x, y, t]`: `t` ms from the stroke's `startedAt`. */
export type StrokePoint = [number, number, number]

/** One frame instance a stroke went over. */
export interface StrokeFrame {
  /** the capture's instance key: a canvas node's key, 'stage' (play) or 'draw-play' */
  key: string
  /** the frame id it showed then */
  frame: string
  /** the iframe's client rect when the stroke first entered it */
  rect: { x: number; y: number; w: number; h: number }
  /** client px per frame CSS px then (the canvas zoom, or the stage's scale) */
  scale: number
  /** the points over it, in the frame's own viewport CSS px (before its scroll), one run per entry */
  runs: StrokePoint[][]
  /** the same points as the record keeps them, taken at each event (code review r2 #5: a scroll or a drawing's pan
   *  mid-stroke, or before its probe answers, changes nothing): `doc` - document px (`x + scrollX`, `y + scrollY` then), or `scene` - a
   *  drawing's scene units through its camera then. Absent when the frame could not say at the stroke's first point
   *  there (its probe's answer places it then, as before). Parallel to `runs`, point for point. */
  space?: 'doc' | 'scene'
  stored?: StrokePoint[][]
}

export interface LaserStroke {
  id: string
  /** when it began, on the capture clock (`performance.timeOrigin + performance.now()`, as trail.js) */
  startedAt: number
  /** ms from the first point to the last */
  dur: number
  surface: LaserSurface
  /** world coordinates - the canvas only (null in play) */
  world: StrokePoint[] | null
  /** client (viewport) px */
  screen: StrokePoint[]
  /** the frame instances it crossed, in the order it met them */
  frames: StrokeFrame[]
}

export interface StrokeStart { id: string; startedAt: number; surface: LaserSurface }
/** A stroke came over a frame instance for the first time (`key`: its instance key) - at that very event. */
export interface StrokeEnter { id: string; key: string }

type Fn<T> = (v: T) => void
const starts = new Set<Fn<StrokeStart>>()
const ends = new Set<Fn<LaserStroke>>()
const enters = new Set<Fn<StrokeEnter>>()
let finisher: (() => void) | null = null

/** Subscribe to strokes beginning; returns the unsubscribe. */
export function onStrokeStart(fn: Fn<StrokeStart>): () => void { starts.add(fn); return () => { starts.delete(fn) } }
/** Subscribe to a stroke entering each frame instance it crosses (once per instance); returns the unsubscribe. */
export function onStrokeEnter(fn: Fn<StrokeEnter>): () => void { enters.add(fn); return () => { enters.delete(fn) } }
/** Subscribe to finished strokes; returns the unsubscribe. */
export function onStroke(fn: Fn<LaserStroke>): () => void { ends.add(fn); return () => { ends.delete(fn) } }
/** End the stroke being drawn now, if any (its `onStroke` fires first). */
export function finishStroke(): void { finisher?.() }

/** The capture clock (trail.js `now`). */
export const captureNow = () => performance.timeOrigin + performance.now()

// ---- the layer's side ------------------------------------------------------------------------------------------

/** laser-layer.ts: the stroke in progress can be ended from outside (or null when none is). */
export function setFinisher(fn: (() => void) | null): void { finisher = fn }
export function emitStart(s: StrokeStart): void { for (const f of [...starts]) { try { f(s) } catch (err) { console.error(err) } } }
export function emitEnter(s: StrokeEnter): void { for (const f of [...enters]) { try { f(s) } catch (err) { console.error(err) } } }
export function emitStroke(s: LaserStroke): void { for (const f of [...ends]) { try { f(s) } catch (err) { console.error(err) } } }
