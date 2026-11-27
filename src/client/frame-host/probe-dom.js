// What a laser stroke went over in a frame (spec 40 sections 5b and 10.10, the frame's half of `sh:probe-path`) - one
// batched lookup per frame, never one probe per point:
//
//   - along the path every 14 px (12-16 in the spec), each sample weighted by its time: the smallest element with a
//     source line (`data-mv-loc`) under it - never the text under the pen (`crossed`, `cover` the share of samples);
//   - a closed loop: the elements with a source line it encloses (60 % or more of their box) - the outermost first: the
//     smallest element with a source that holds what the loop holds (a button circled is the button, not its label);
//   - an open, flat stroke just below an element, along half its width or more: `under` (an underline);
//   - a tap, or a straight stroke ending on (or right at) an element: `pointed-at`.
//
// At most 4, ranked enclosed, under, pointed-at, then crossed (the longest first). Each goes out through safeBundle, so
// what it masks stays masked; the top one also says its style (six whitelisted computed properties); a crossed one says
// where the stroke first met it (`along`: a fractional index into the points asked - 3.5 is halfway from the 4th to the
// 5th - so the shell places it in the space it keeps the runs in: its number goes there on the picture, never on a
// corner of a box a diagonal arrow only spans). Points are the frame's own viewport CSS px, `[x, y, t]`. On a drawing the draw host answers instead (its provider's probePath, exact
// from the element boxes): trail.js asks it first.
import { safeBundle } from './inspect.js'

const STEP = 14
const MAX_POINTS = 64
const ENCLOSE = 0.6
const GRID = 5
const MAX_CANDIDATES = 3000
const SOURCE = '[data-mv-loc]'
const r3 = (v) => Math.round(v * 1000) / 1000

/** Points as given, finite ones only, at most 64; `t` made non-decreasing. */
export function normPoints(points) {
  const out = []
  for (const p of Array.isArray(points) ? points : []) {
    if (!Array.isArray(p) || !Number.isFinite(p[0]) || !Number.isFinite(p[1])) continue
    const prev = out[out.length - 1]
    const t = Number.isFinite(p[2]) ? Math.max(prev?.t ?? 0, p[2]) : (prev?.t ?? 0)
    out.push({ x: p[0], y: p[1], t })
    if (out.length >= MAX_POINTS) break
  }
  return out
}

/** Even-odd: is the point inside the polygon? */
export function inPolygon(x, y, poly) {
  let inside = false
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const a = poly[i], b = poly[j]
    if ((a.y > y) !== (b.y > y) && x < ((b.x - a.x) * (y - a.y)) / (b.y - a.y) + a.x) inside = !inside
  }
  return inside
}

/** The share of a box (a 5 x 5 grid over it) inside the loop. */
export function enclosedShare(r, poly) {
  let inside = 0
  for (let i = 0; i < GRID; i++) for (let j = 0; j < GRID; j++) if (inPolygon(r.x + (r.w * (i + 0.5)) / GRID, r.y + (r.h * (j + 0.5)) / GRID, poly)) inside++
  return inside / (GRID * GRID)
}

/** The path's shape facts: length, whether it closes, how straight and flat it is. */
export function pathFacts(pts) {
  let len = 0
  for (let i = 1; i < pts.length; i++) len += Math.hypot(pts[i].x - pts[i - 1].x, pts[i].y - pts[i - 1].y)
  const first = pts[0], last = pts[pts.length - 1]
  const gap = first ? Math.hypot(last.x - first.x, last.y - first.y) : 0
  const xs = pts.map((p) => p.x), ys = pts.map((p) => p.y)
  const bw = pts.length ? Math.max(...xs) - Math.min(...xs) : 0, bh = pts.length ? Math.max(...ys) - Math.min(...ys) : 0
  return { len, closed: len >= 60 && gap <= Math.max(24, 0.25 * len) && Math.min(bw, bh) >= 16, straight: len > 0 ? gap / len : 1, flat: bh <= 0.35 * Math.max(bw, 1),
    box: { x: pts.length ? Math.min(...xs) : 0, y: pts.length ? Math.min(...ys) : 0, w: bw, h: bh } }
}

/** Samples along the path every STEP px (each vertex kept), each with its time, how long until the next, and where it
 *  is along the points (`i`: a fractional index). */
export function samplePath(pts) {
  const out = []
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i]
    out.push({ ...a, dt: 0, i })
    const b = pts[i + 1]
    if (!b) break
    const d = Math.hypot(b.x - a.x, b.y - a.y)
    for (let k = 1; k * STEP < d; k++) { const f = (k * STEP) / d; out.push({ x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, t: a.t + (b.t - a.t) * f, dt: 0, i: i + f }) }
  }
  for (let i = 0; i < out.length - 1; i++) out[i].dt = out[i + 1].t - out[i].t
  return out
}

const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height } }
/** The smallest element with a source line holding this element (itself included), else the element. */
const sourced = (el, doc) => {
  if (!el || el === doc.documentElement || el === doc.body) return null
  return el.closest(SOURCE) ?? el
}

const STYLE = { fontSize: 'fontSize', padding: 'padding', width: 'width', height: 'height', color: 'color', background: 'backgroundColor' }
/** The six whitelisted computed properties of an element (spec 40 5b: "bigger" or "more air" starts from numbers). */
export function styleOf(el, win = window) {
  try {
    const cs = win.getComputedStyle(el)
    const out = {}
    for (const [k, prop] of Object.entries(STYLE)) { const v = cs[prop]; if (typeof v === 'string' && v) out[k] = v.slice(0, 100) }
    return out
  } catch { return undefined }
}

/** A path's runs (`lens`: each run's length, in order - they must add up to the path's), else the path as one run. */
export function splitRuns(pts, lens) {
  const ok = Array.isArray(lens) && lens.length > 0 && lens.every((n) => Number.isInteger(n) && n > 0) && lens.reduce((a, b) => a + b, 0) === pts.length
  if (!ok) return pts.length ? [pts.slice()] : []
  const out = []
  let i = 0
  for (const n of lens) { out.push(pts.slice(i, i + n)); i += n }
  return out
}

/** One run read on its own: what its shape names (enclosed, under, pointed-at), what each of its samples is over, for
 *  how long and where the run first met it (`along`, from `base`: the run's first point's index in the path), whether
 *  it closes. */
function readRun(pts, at, doc, base = 0) {
  const f = pathFacts(pts)
  const last = pts[pts.length - 1]
  const ms = Math.round(last.t - pts[0].t)
  const hits = []
  const taken = new Set()
  const push = (el, rel, cover, t) => { if (!el || taken.has(el)) return; taken.add(el); hits.push({ el, rel, cover: r3(cover), ms: Math.round(t) }) }

  // along the path: what each sample is over, weighted by its time
  const samples = samplePath(pts)
  const crossed = new Map()
  for (const s of samples) {
    const el = at(s.x, s.y)
    if (!el) continue
    const a = crossed.get(el) ?? { ms: 0, n: 0, along: r3(base + s.i) }
    a.ms += s.dt; a.n++
    crossed.set(el, a)
  }

  if (f.len < 12) {
    push(at(last.x, last.y), 'pointed-at', 1, ms)
  } else if (f.closed) {
    // the elements with a source line the loop holds 60 % of, the outermost first (what the loop holds, whole)
    const poly = pts
    const found = []
    const all = doc.querySelectorAll(SOURCE)
    for (let i = 0; i < all.length && i < MAX_CANDIDATES; i++) {
      const el = all[i]
      const r = rectOf(el)
      if (r.w <= 0 || r.h <= 0) continue
      if (r.x > f.box.x + f.box.w || r.x + r.w < f.box.x || r.y > f.box.y + f.box.h || r.y + r.h < f.box.y) continue
      const cover = enclosedShare(r, poly)
      if (cover >= ENCLOSE) found.push({ el, cover, area: r.w * r.h })
    }
    found.sort((a, b) => b.area - a.area || b.cover - a.cover)
    for (const e of found) push(e.el, 'enclosed', e.cover, crossed.get(e.el)?.ms ?? 0)
  } else {
    const meanY = pts.reduce((s, p) => s + p.y, 0) / pts.length
    // an underline: flat, just below an element, along half its width or more (looked for just above the stroke)
    if (f.flat) {
      const under = []
      const seen = new Set()
      for (const s of samples) for (const k of [6, 14, 24, 36]) {
        const el = at(s.x, meanY - k)
        if (!el || seen.has(el)) continue
        seen.add(el)
        const on = crossed.get(el)
        if (on && on.n > 0.3 * samples.length) continue
        const r = rectOf(el)
        const bottom = r.y + r.h
        const overlap = Math.max(0, Math.min(f.box.x + f.box.w, r.x + r.w) - Math.max(f.box.x, r.x))
        if (r.w > 0 && meanY >= bottom - 6 && meanY <= bottom + 40 && overlap >= 0.5 * r.w && overlap >= 0.4 * f.box.w) under.push({ el, d: meanY - bottom, cover: Math.min(1, overlap / r.w) })
      }
      under.sort((a, b) => a.d - b.d)
      for (const u of under.slice(0, 2)) push(u.el, 'under', u.cover, crossed.get(u.el)?.ms ?? 0)
    }
    // an arrow: straight, ending on an element (or right at it, a little beyond its tip)
    if (f.straight >= 0.8) {
      const prev = pts[Math.max(0, pts.length - 4)]
      const d = Math.hypot(last.x - prev.x, last.y - prev.y) || 1
      const ux = (last.x - prev.x) / d, uy = (last.y - prev.y) / d
      let end = null
      for (const k of [0, 8, 16, 24]) { end = at(last.x + ux * k, last.y + uy * k); if (end) break }
      push(end, 'pointed-at', 1, end ? crossed.get(end)?.ms ?? 0 : 0)
    }
  }
  return { hits, crossed, samples: samples.length, closed: f.closed }
}

const RANK = { enclosed: 0, under: 1, 'pointed-at': 2, crossed: 3 }

/** What the path went over in this document - see the header. `{ hits: [{ rel, cover, ms, bundle }], style?, closed }`.
 *  `lens` splits it into its runs (code review r2 #4): each run a visit of its own - read for its shape and sampled apart,
 *  never joined to the next across the time the stroke spent outside the frame. */
export function probeDom(points, doc = document, win = window, lens) {
  const pts = normPoints(points)
  if (!pts.length) return { hits: [], closed: false }
  const at = (x, y) => sourced(doc.elementFromPoint(x, y), doc)
  const runs = splitRuns(pts, Array.isArray(points) && pts.length === points.length ? lens : undefined)
  // a crossed element's `along` indexes the points asked: only when every one was kept (none dropped, none cut)
  const exact = Array.isArray(points) && pts.length === points.length
  const crossed = new Map()
  const shaped = []
  let total = 0, closed = false, base = 0
  for (const run of runs) {
    const r = readRun(run, at, doc, base)
    base += run.length
    for (const [el, a] of r.crossed) { const b = crossed.get(el) ?? { ms: 0, n: 0, along: a.along }; b.ms += a.ms; b.n += a.n; crossed.set(el, b) }
    shaped.push(...r.hits)
    total += r.samples
    closed ||= r.closed
  }
  // ranked across the runs: enclosed, under, pointed-at - each element once, its first reading kept; its time the whole
  // path's on it (a tap's is its own)
  const hits = []
  const taken = new Set()
  for (const h of shaped.map((h, i) => ({ h, i })).sort((a, b) => RANK[a.h.rel] - RANK[b.h.rel] || a.i - b.i).map((x) => x.h)) {
    if (taken.has(h.el)) continue
    taken.add(h.el)
    hits.push(runs.length > 1 && crossed.has(h.el) ? { ...h, ms: Math.round(crossed.get(h.el).ms) } : h)
  }
  // what it ran over, the longest first
  for (const [el, a] of [...crossed.entries()].sort((p, q) => q[1].ms - p[1].ms || q[1].n - p[1].n)) {
    if (taken.has(el)) continue
    taken.add(el)
    hits.push({ el, rel: 'crossed', cover: r3(a.n / (total || 1)), ms: Math.round(a.ms), ...(exact ? { along: a.along } : {}) })
  }

  const top = hits.slice(0, 4)
  return {
    hits: top.map((h) => ({ rel: h.rel, cover: h.cover, ms: h.ms, bundle: safeBundle(h.el), ...(h.along !== undefined ? { along: h.along } : {}) })),
    ...(top[0] ? { style: styleOf(top[0].el, win) } : {}),
    closed,
  }
}
