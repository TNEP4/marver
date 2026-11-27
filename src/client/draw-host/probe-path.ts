/**
 * What a pointer path went over on a drawing (spec 40 sections 5b and 10.6) - the drawing's half of `sh:probe-path`, exact
 * from the element boxes, never from pixels. Pure: it asks an engine (the draw host's, or a test's) and returns ranked hits.
 *
 *   rel 'enclosed'    a closed loop holds 60 % or more of the element's box (`cover`: the share held)
 *   rel 'under'       an open, flat stroke runs just below the element, along half its width or more and about as wide
 *                     as it (an underline)
 *   rel 'pointed-at'  a tap on it, or an open, straight stroke that ends at it (an arrow)
 *   rel 'crossed'     the stroke ran over it (`cover`: the share of the stroke's samples on it)
 *   ms                the time the pointer spent on it (samples every 14 px, each weighted by its time)
 *
 * At most 4 hits, ranked enclosed (the smallest first), under, pointed-at, then crossed (the longest first). A shape's
 * label counts as its shape (bound text is never a hit of its own, as `hit` reports it).
 */

export interface ProbeEngine {
  /** the element under a client point (a shape's label reads as its shape), null for the paper */
  hit(clientX: number, clientY: number): { id: string; type: string; label: string } | null
  /** an element's unrotated box in drawing units, and its angle */
  geo(id: string): { type: string; x: number; y: number; w: number; h: number; angle: number; label: string } | null
  toScene(clientX: number, clientY: number): { x: number; y: number }
  elements(): readonly unknown[]
}
export type PathPoint = [number, number, number] | { x: number; y: number; t?: number }
export type ProbeRel = 'enclosed' | 'under' | 'pointed-at' | 'crossed'
export interface ProbeHit { draw: { id: string; type: string; label?: string }; rel: ProbeRel; cover: number; ms: number }
export interface ProbeResult {
  hits: ProbeHit[]
  /** the stroke read as a closed loop */
  closed: boolean
  /** the stroke's whole time, ms */
  ms: number
  /** the path in the drawing's scene coordinates, `[x, y, t]` (10.18: a drawing's runs are kept in scene units) */
  scene: [number, number, number][]
}

const STEP = 14          // client px between samples (12-16 in the spec)
const MAX_POINTS = 512
const ENCLOSE = 0.6
const GRID = 5           // 5 x 5 points of a box tested against a loop

const round1 = (v: number) => Math.round(v * 10) / 10
const round3 = (v: number) => Math.round(v * 1000) / 1000

/** Points as given ([x, y, t] or {x, y, t}), finite ones only, at most 512; `t` ms, made non-decreasing. */
export function normPoints(points: readonly PathPoint[]): { x: number; y: number; t: number }[] {
  const out: { x: number; y: number; t: number }[] = []
  for (const p of Array.isArray(points) ? points : []) {
    const x = Array.isArray(p) ? p[0] : (p as { x: number })?.x
    const y = Array.isArray(p) ? p[1] : (p as { y: number })?.y
    const t0 = Array.isArray(p) ? p[2] : (p as { t?: number })?.t
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue
    const prev = out[out.length - 1]
    const t = Number.isFinite(t0) ? Math.max(prev?.t ?? 0, Number(t0)) : (prev?.t ?? 0)
    out.push({ x: Number(x), y: Number(y), t })
    if (out.length >= MAX_POINTS) break
  }
  return out
}

/** Is the point inside the polygon (even-odd)? */
export function inPolygon(x: number, y: number, poly: readonly { x: number; y: number }[]): boolean {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j]
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

/** The share of an element's box (a 5 x 5 grid over it, rotated with it) inside the loop. */
export function enclosedShare(g: { x: number; y: number; w: number; h: number; angle: number }, poly: readonly { x: number; y: number }[]): number {
  const cx = g.x + g.w / 2, cy = g.y + g.h / 2, c = Math.cos(g.angle || 0), s = Math.sin(g.angle || 0)
  let n = 0, inside = 0
  for (let i = 0; i < GRID; i++) {
    for (let j = 0; j < GRID; j++) {
      const px = g.x + (g.w * (i + 0.5)) / GRID, py = g.y + (g.h * (j + 0.5)) / GRID
      const dx = px - cx, dy = py - cy
      n++
      if (inPolygon(cx + dx * c - dy * s, cy + dx * s + dy * c, poly)) inside++
    }
  }
  return n ? inside / n : 0
}

/** Samples along the path every STEP px (each vertex kept), each with its time and how long until the next one. */
function sample(pts: { x: number; y: number; t: number }[]): { x: number; y: number; t: number; dt: number }[] {
  const out: { x: number; y: number; t: number; dt: number }[] = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    out.push({ ...a, dt: 0 })
    const b = pts[i + 1]
    if (!b) break
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    for (let k = 1; k * STEP < d; k++) {
      const f = (k * STEP) / d
      out.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, t: a.t + (b.t - a.t) * f, dt: 0 })
    }
  }
  for (let i = 0; i < out.length - 1; i++) out[i].dt = out[i + 1].t - out[i].t
  return out
}

/** What the path went over (client px of the drawing's frame), ranked - see the header. */
export function probePath(eng: ProbeEngine, points: readonly PathPoint[]): ProbeResult {
  const pts = normPoints(points)
  const t0 = pts[0]?.t ?? 0
  const scene = pts.map((p) => { const s = eng.toScene(p.x, p.y); return [round1(s.x), round1(s.y), Math.round(p.t - t0)] as [number, number, number] })
  if (!pts.length) return { hits: [], closed: false, ms: 0, scene }
  const ms = Math.round(pts[pts.length - 1].t - t0)

  let len = 0
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  const first = pts[0], last = pts[pts.length - 1]
  const gap = Math.hypot(last.x - first.x, last.y - first.y)
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y)
  const bw = Math.max(...xs) - Math.min(...xs), bh = Math.max(...ys) - Math.min(...ys)
  const closed = len >= 60 && gap <= Math.max(24, 0.25 * len) && Math.min(bw, bh) >= 16
  const straight = len > 0 ? gap / len : 1

  // a client px in drawing units (the drawing's zoom), for the tolerances
  const o = eng.toScene(0, 0), u = eng.toScene(1, 0)
  const unit = Math.abs(u.x - o.x) || 1

  type Acc = { id: string; type: string; label: string; ms: number; n: number }
  const crossed = new Map<string, Acc>()
  const samples = sample(pts)
  for (const sp of samples) {
    const h = eng.hit(sp.x, sp.y)
    if (!h) continue
    const a = crossed.get(h.id) ?? { id: h.id, type: h.type, label: h.label, ms: 0, n: 0 }
    a.ms += sp.dt; a.n++
    crossed.set(h.id, a)
  }

  const hits: ProbeHit[] = []
  const taken = new Set<string>()
  const draw = (id: string, type: string, label: string) => ({ id, type, ...(label ? { label } : {}) })
  const ids = (eng.elements() as { id?: unknown; isDeleted?: unknown; containerId?: unknown; type?: unknown }[])
    .filter((e) => e && typeof e.id === 'string' && !e.isDeleted && !(e.type === 'text' && e.containerId))
    .map((e) => e.id as string)

  // a tap: what is under it
  if (len < 12) {
    const h = eng.hit(last.x, last.y)
    if (h) hits.push({ draw: draw(h.id, h.type, h.label), rel: 'pointed-at', cover: 1, ms })
    return { hits, closed: false, ms, scene }
  }

  if (closed) {
    const poly = pts.map((p) => eng.toScene(p.x, p.y))
    const enclosed: (ProbeHit & { area: number })[] = []
    for (const id of ids) {
      const g = eng.geo(id)
      if (!g || g.w <= 0 && g.h <= 0) continue
      // a line's or an arrow's box can be flat: give it a hair of height so its grid has points
      const box = { ...g, w: Math.max(g.w, unit), h: Math.max(g.h, unit) }
      const cover = enclosedShare(box, poly)
      if (cover >= ENCLOSE) enclosed.push({ draw: draw(id, g.type, g.label), rel: 'enclosed', cover: round3(cover), ms: Math.round(crossed.get(id)?.ms ?? 0), area: box.w * box.h })
    }
    enclosed.sort((a, b) => a.area - b.area || b.cover - a.cover)
    for (const e of enclosed) { const { area, ...h } = e; void area; hits.push(h); taken.add(h.draw.id) }
  } else {
    const sc = pts.map((p) => eng.toScene(p.x, p.y))
    const sx = sc.map((p) => p.x), sy = sc.map((p) => p.y)
    const minX = Math.min(...sx), maxX = Math.max(...sx), meanY = sy.reduce((a, b) => a + b, 0) / sy.length
    const flat = bh <= 0.35 * Math.max(bw, 1)
    const tol = 40 * unit
    // an underline: flat, just below the element, along half its width or more
    if (flat) {
      const under: (ProbeHit & { d: number })[] = []
      for (const id of ids) {
        const g = eng.geo(id)
        if (!g || g.w <= 0) continue
        // a stroke running through it is no underline of it (one grazing its bottom edge still is)
        const on = crossed.get(id)
        if (on && on.n > 0.3 * samples.length) continue
        const bottom = g.y + g.h
        const overlap = Math.max(0, Math.min(maxX, g.x + g.w) - Math.max(minX, g.x))
        if (meanY >= bottom - 6 * unit && meanY <= bottom + tol && overlap >= 0.5 * g.w && overlap >= 0.4 * (maxX - minX))
          under.push({ draw: draw(id, g.type, g.label), rel: 'under', cover: round3(Math.min(1, overlap / g.w)), ms: Math.round(crossed.get(id)?.ms ?? 0), d: meanY - bottom })
      }
      under.sort((a, b) => a.d - b.d)
      for (const e of under.slice(0, 2)) { const { d, ...h } = e; void d; if (!taken.has(h.draw.id)) { hits.push(h); taken.add(h.draw.id) } }
    }
    // an arrow: a straight stroke ending on (or right at) an element
    if (straight >= 0.8) {
      const endHit = eng.hit(last.x, last.y)
      let best: { id: string; g: NonNullable<ReturnType<ProbeEngine['geo']>>; d: number } | null = null
      if (endHit) { const g = eng.geo(endHit.id); if (g) best = { id: endHit.id, g, d: 0 } }
      else {
        const e = sc[sc.length - 1]
        for (const id of ids) {
          const g = eng.geo(id)
          if (!g) continue
          const d = Math.hypot(Math.max(g.x - e.x, 0, e.x - (g.x + g.w)), Math.max(g.y - e.y, 0, e.y - (g.y + g.h)))
          if (d <= 24 * unit && (!best || d < best.d)) best = { id, g, d }
        }
      }
      if (best && !taken.has(best.id)) { hits.push({ draw: draw(best.id, best.g.type, best.g.label), rel: 'pointed-at', cover: 1, ms: Math.round(crossed.get(best.id)?.ms ?? 0) }); taken.add(best.id) }
    }
  }

  // what it ran over, the longest first
  const total = samples.length || 1
  for (const a of [...crossed.values()].sort((p, q) => q.ms - p.ms || q.n - p.n)) {
    if (taken.has(a.id)) continue
    hits.push({ draw: draw(a.id, a.type, a.label), rel: 'crossed', cover: round3(a.n / total), ms: Math.round(a.ms) })
    taken.add(a.id)
  }
  return { hits: hits.slice(0, 4), closed, ms, scene }
}
