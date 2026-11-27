/**
 * A laser stroke as a capture keeps it (spec 40 section 5b, 10.8, 10.12) - the pure half, shared by the shell (which
 * records it) and the tests: the path simplified (Ramer-Douglas-Peucker, about 1.5 px) and resampled to 32 points or
 * fewer, each keeping its time; where the pointer dwelt; the shape it reads as, from cheap features; and the words said
 * around it. No DOM, no store.
 *
 *   simplifyRun(points, max)  RDP at 1.5 px (raised until it fits), then resampled by arc length if still too long
 *   dwellsOf(points)          where the pointer stayed 250 ms or more within 6 px ("this spot"), 8 at most
 *   shapeOf(points, rel)      circle, arrow, underline, cross, line or scribble, with a confidence (below 0.5: scribble)
 *   saidBetween(words, a, b)  the words whose time falls in [a, b], joined
 *
 * Points are `[x, y, t]`, `t` ms from the stroke's start.
 */

export type LaserPoint = [number, number, number]
export type LaserShapeKind = 'circle' | 'arrow' | 'underline' | 'cross' | 'line' | 'scribble'
export const LASER_SHAPES: readonly LaserShapeKind[] = ['circle', 'arrow', 'underline', 'cross', 'line', 'scribble']
export type LaserRel = 'enclosed' | 'crossed' | 'under' | 'pointed-at'
export const LASER_RELS: readonly LaserRel[] = ['enclosed', 'crossed', 'under', 'pointed-at']
export interface Box { x: number; y: number; w: number; h: number }

const r1 = (v: number) => Math.round(v * 10) / 10
const r2 = (v: number) => Math.round(v * 100) / 100
const dist = (a: readonly number[], b: readonly number[]) => Math.hypot(b[0] - a[0], b[1] - a[1])

/** The length of a path. */
export function lengthOf(pts: readonly LaserPoint[]): number {
  let len = 0
  for (let i = 1; i < pts.length; i++) len += dist(pts[i - 1], pts[i])
  return len
}

/** The box around some points (null with none). */
export function boxOf(pts: readonly (readonly number[])[]): Box | null {
  if (!pts.length) return null
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const p of pts) { x0 = Math.min(x0, p[0]); y0 = Math.min(y0, p[1]); x1 = Math.max(x1, p[0]); y1 = Math.max(y1, p[1]) }
  return { x: r1(x0), y: r1(y0), w: r1(x1 - x0), h: r1(y1 - y0) }
}

/** Distance from p to the segment a-b. */
function segDist(p: LaserPoint, a: LaserPoint, b: LaserPoint): number {
  const dx = b[0] - a[0], dy = b[1] - a[1]
  const l2 = dx * dx + dy * dy
  if (!l2) return dist(p, a)
  const f = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / l2))
  return Math.hypot(p[0] - (a[0] + f * dx), p[1] - (a[1] + f * dy))
}

/** Ramer-Douglas-Peucker: the points that keep the path within `eps` px (the first and last always kept). */
export function rdp(pts: readonly LaserPoint[], eps: number): LaserPoint[] {
  if (pts.length <= 2) return pts.map((p) => [...p] as LaserPoint)
  const keep = new Uint8Array(pts.length)
  keep[0] = keep[pts.length - 1] = 1
  const stack: [number, number][] = [[0, pts.length - 1]]
  while (stack.length) {
    const [a, b] = stack.pop()!
    let worst = -1, at = -1
    for (let i = a + 1; i < b; i++) { const d = segDist(pts[i], pts[a], pts[b]); if (d > worst) { worst = d; at = i } }
    if (worst > eps && at > 0) { keep[at] = 1; stack.push([a, at], [at, b]) }
  }
  return pts.filter((_, i) => keep[i]).map((p) => [...p] as LaserPoint)
}

/** `max` points spread evenly by arc length along the path, times interpolated (first and last kept). */
export function resample(pts: readonly LaserPoint[], max: number): LaserPoint[] {
  if (pts.length <= max || max < 2) return pts.slice(0, Math.max(max, 0)).map((p) => [...p] as LaserPoint)
  const len = lengthOf(pts)
  if (!len) return [[...pts[0]] as LaserPoint, [...pts[pts.length - 1]] as LaserPoint]
  const out: LaserPoint[] = [[...pts[0]] as LaserPoint]
  let i = 1, walked = 0
  for (let k = 1; k < max - 1; k++) {
    const want = (len * k) / (max - 1)
    while (i < pts.length - 1 && walked + dist(pts[i - 1], pts[i]) < want) { walked += dist(pts[i - 1], pts[i]); i++ }
    const a = pts[i - 1], b = pts[i], d = dist(a, b) || 1, f = Math.max(0, Math.min(1, (want - walked) / d))
    out.push([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f, a[2] + (b[2] - a[2]) * f])
  }
  out.push([...pts[pts.length - 1]] as LaserPoint)
  return out
}

/** A run as a record keeps it: RDP at 1.5 px - raised until it holds `max` points or fewer - then, if still too long,
 *  resampled; coordinates to a tenth of a pixel, times to the ms. */
export function simplifyRun(pts: readonly LaserPoint[], max = 32, eps = 1.5): LaserPoint[] {
  const fin = pts.filter((p) => p.every(Number.isFinite))
  let out = rdp(fin, eps)
  for (let e = eps * 2, i = 0; out.length > max && i < 8; e *= 2, i++) out = rdp(fin, e)
  if (out.length > max) out = resample(out, max)
  return out.map(([x, y, t]) => [r1(x), r1(y), Math.max(0, Math.round(t))] as LaserPoint)
}

export interface Dwell { x: number; y: number; ms: number; t: number }
/** Where the pointer stayed 250 ms or more within 6 px (screen px - the radius a hand holds still at any zoom): its
 *  centre, how long, and when it began (ms from the stroke's start). 8 at most, the longest kept, in time order. */
export function dwellsOf(pts: readonly LaserPoint[], o: { radius?: number; ms?: number; max?: number } = {}): Dwell[] {
  const radius = o.radius ?? 6, least = o.ms ?? 250, max = o.max ?? 8
  const out: Dwell[] = []
  let i = 0
  while (i < pts.length) {
    let j = i
    while (j + 1 < pts.length && dist(pts[i], pts[j + 1]) <= radius) j++
    // the time it stayed: until it left the spot (the next point's time), else until the last point
    const end = j + 1 < pts.length ? pts[j + 1][2] : pts[j][2]
    const ms = end - pts[i][2]
    if (ms >= least) {
      let sx = 0, sy = 0
      for (let k = i; k <= j; k++) { sx += pts[k][0]; sy += pts[k][1] }
      out.push({ x: r1(sx / (j - i + 1)), y: r1(sy / (j - i + 1)), ms: Math.round(ms), t: Math.round(pts[i][2]) })
      i = j + 1
    } else i++
  }
  return out.sort((a, b) => b.ms - a.ms).slice(0, max).sort((a, b) => a.t - b.t)
}

const angle = (a: readonly number[], b: readonly number[]) => Math.atan2(b[1] - a[1], b[0] - a[0])
const wrap = (d: number) => { while (d > Math.PI) d -= 2 * Math.PI; while (d < -Math.PI) d += 2 * Math.PI; return d }

/** Do segments p1-p2 and p3-p4 cross (not merely touch at a shared end)? */
function crosses(p1: readonly number[], p2: readonly number[], p3: readonly number[], p4: readonly number[]): boolean {
  const d = (a: readonly number[], b: readonly number[], c: readonly number[]) => (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])
  const d1 = d(p3, p4, p1), d2 = d(p3, p4, p2), d3 = d(p1, p2, p3), d4 = d(p1, p2, p4)
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))
}

export interface ShapeFeatures {
  len: number
  /** start-to-end gap over the length (a loop is near 0) */
  closure: number
  /** the signed sum of the turns, radians (a circle is about +-2 pi) */
  turning: number
  /** chord over length (a straight line is near 1) */
  straight: number
  /** the box's short side over its long side */
  aspect: number
  /** the stroke runs mostly sideways */
  flat: boolean
  /** a sharp turn in its last stretch after a straight body (an arrowhead) */
  hook: boolean
  /** two long strokes of it cross (an X) */
  cross: boolean
}

/** The cheap features the shape is read from (spec 40 5b). */
export function featuresOf(raw: readonly LaserPoint[]): ShapeFeatures {
  const pts = raw.filter((p) => p.every(Number.isFinite))
  const len = lengthOf(pts)
  const b = boxOf(pts) ?? { x: 0, y: 0, w: 0, h: 0 }
  const diag = Math.hypot(b.w, b.h)
  const gap = pts.length ? dist(pts[0], pts[pts.length - 1]) : 0
  const s = rdp(pts, Math.max(1.5, 0.015 * diag)).filter((p, i, a) => i === 0 || dist(a[i - 1], p) >= 2)
  let turning = 0
  for (let i = 1; i < s.length - 1; i++) turning += wrap(angle(s[i], s[i + 1]) - angle(s[i - 1], s[i]))
  // a loop's ends nearly meet: the turns across the gap count too (closing it), or a loop simplified to few points
  // falls short of a full turn
  if (len && gap / len <= 0.3 && s.length >= 3 && gap >= 2) {
    const a = s[s.length - 2], z = s[s.length - 1], f = s[0], g = s[1]
    turning += wrap(angle(z, f) - angle(a, z)) + wrap(angle(f, g) - angle(z, f))
  } else if (len && s.length >= 3) {
    // (closed exactly: the last segment meets the first)
    if (gap < 2) turning += wrap(angle(s[0], s[1]) - angle(s[s.length - 2], s[s.length - 1]))
  }
  // a hook: the first sharp corner (over 100 degrees) after which at most 45 % of the length is left, with the body
  // before it straight
  const coarse = rdp(pts, Math.max(3, 0.08 * diag))
  let hook = false
  let walked = 0
  for (let i = 1; i < coarse.length - 1; i++) {
    walked += dist(coarse[i - 1], coarse[i])
    const turn = Math.abs(wrap(angle(coarse[i], coarse[i + 1]) - angle(coarse[i - 1], coarse[i])))
    if (turn < (100 * Math.PI) / 180) continue
    const left = len - walked
    if (left > 0.45 * len || left < 6) continue
    const body = coarse.slice(0, i + 1)
    const bodyLen = lengthOf(body)
    if (bodyLen > 0 && dist(body[0], body[body.length - 1]) / bodyLen >= 0.85 && bodyLen >= 0.55 * len) { hook = true; break }
  }
  // a cross: two long, straight pieces of it cross at 45 degrees or more
  let cross = false
  if (coarse.length >= 3 && coarse.length <= 6) {
    for (let i = 0; i < coarse.length - 1 && !cross; i++) for (let j = i + 2; j < coarse.length - 1; j++) {
      const a = dist(coarse[i], coarse[i + 1]), c = dist(coarse[j], coarse[j + 1])
      if (a < 0.2 * len || c < 0.2 * len) continue
      const between = Math.abs(wrap(angle(coarse[i], coarse[i + 1]) - angle(coarse[j], coarse[j + 1])))
      const acute = Math.min(between, Math.PI - between)
      if (acute >= Math.PI / 4 && crosses(coarse[i], coarse[i + 1], coarse[j], coarse[j + 1])) { cross = true; break }
    }
  }
  const long = Math.max(b.w, b.h)
  return { len, closure: len ? gap / len : 1, turning, straight: len ? gap / len : 1, aspect: long ? Math.min(b.w, b.h) / long : 1,
    flat: b.h <= 0.3 * Math.max(b.w, 1), hook, cross }
}

const clamp01 = (v: number) => Math.max(0, Math.min(1, v))

/** What a stroke reads as (spec 40 5b): circle, arrow, underline, cross, line or scribble, with a confidence - below
 *  0.5, scribble. `rel` is how the stroke stands to the element it went over first (the frame's path probe: a flat line
 *  just under an element is an underline, a straight one ending on it an arrow). A tap is too short to have a shape:
 *  a scribble at 0. */
export function shapeOf(pts: readonly LaserPoint[], rel?: LaserRel): { kind: LaserShapeKind; conf: number } {
  const f = featuresOf(pts)
  if (f.len < 12) return { kind: 'scribble', conf: 0 }
  const turns = Math.abs(f.turning) / (2 * Math.PI)
  const out = (kind: LaserShapeKind, conf: number) => (conf < 0.5 ? { kind: 'scribble' as const, conf: r2(clamp01(1 - conf)) } : { kind, conf: r2(clamp01(conf)) })
  // an X: two long strokes crossing (before the loop: an X drawn in one go also turns a lot)
  if (f.cross && turns < 1.2 && f.closure > 0.1) return out('cross', 0.75)
  // a loop: its ends meet, and it turned about once around (a second lap around the same thing is still a circle)
  if (f.closure <= 0.3 && turns >= 0.75 && turns <= 2.6 && f.aspect >= 0.12) {
    return out('circle', 0.55 + 0.25 * clamp01(1 - f.closure / 0.3) + 0.2 * clamp01(1 - Math.abs(1 - turns)))
  }
  if (f.hook) return out('arrow', rel === 'pointed-at' ? 0.9 : 0.78)
  if (f.straight >= 0.88) {
    if (rel === 'under') return out('underline', 0.6 + 0.35 * f.straight)
    if (rel === 'pointed-at') return out('arrow', 0.55 + 0.1 * f.straight)
    return out('line', 0.5 + 0.45 * clamp01((f.straight - 0.88) / 0.12))
  }
  if (rel === 'under' && f.flat && f.straight >= 0.7) return out('underline', 0.55)
  return { kind: 'scribble', conf: r2(clamp01(0.5 + 0.1 * Math.min(turns, 4))) }
}

/** The words said from `from` to `to` (capture clock), in order, joined (spec 40 10.12). */
export function saidBetween(words: readonly { w: string; at: number }[], from: number, to: number, cap = 2000): string {
  const out = words.filter((w) => w.at >= from && w.at <= to).sort((a, b) => a.at - b.at).map((w) => w.w).join(' ').replace(/\s+/g, ' ').trim()
  return out.length > cap ? out.slice(0, cap - 1) + '…' : out
}

/** The six style properties a laser step keeps of its top element (spec 40 5b) - shared, because the shell sends them
 *  and the server bounds them (the published package ships src/client and src/shared, never src/server). */
export const LASER_STYLE = ['fontSize', 'padding', 'width', 'height', 'color', 'background'] as const
