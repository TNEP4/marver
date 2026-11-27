/**
 * A laser stroke drawn on a capture's picture (spec 40 5b, 10.14) - the numeric overlay contract of `jam/picture`'s
 * `stroke` field, apart from the selector `clip`:
 *
 *   stroke: { runs: [[x, y, t?], ...][], marks: [{ n, rect: { x, y, w, h }, crossed?, pos?: { x, y } }], crop?: { x, y, w, h } }
 *
 * every number in document px of the frame at its render size. `checkStroke` takes what a page posted (finite numbers,
 * bounded counts, nothing else); `fitStroke` settles it against the page the render laid out (points and marks clamped
 * to it; the crop at least 480 px - or the whole frame where it is smaller - and inside it); `strokeSvg` is what the
 * server injects into the page before the shot: the red runs as the laser draws them (4 px, red, round), a dot where
 * the stroke started, an arrowhead where it ended (a still picture keeps its direction), and each mark's number in a
 * small round label on its rect - a crossed element's where the stroke crosses it (Set-of-Mark: the numbers match the
 * laser step's `over[].mark`). No crop: the whole
 * frame - an end picture with every stroke on it, each numbered at its start.
 */

export interface StrokeBox { x: number; y: number; w: number; h: number }
/** `crossed`: the stroke only crossed it (`over[].rel`) - its number goes where the stroke crosses it, not on its
 *  corner (an arrow crossed near a box read as that box marked: the 0.40 real-agent trial); `pos`: where the stroke met
 *  it, as its path probe found it (`over[].pos`) - a diagonal arrow's box is mostly paper (code review r6). */
export interface StrokeMark { n: number; rect: StrokeBox; crossed?: true; pos?: { x: number; y: number } }
/** `starts`: the runs that begin a stroke (an end picture carries several strokes - each gets its own start dot and
 *  arrowhead); absent, the runs are one stroke. */
export interface StrokeOverlay { runs: [number, number][][]; marks: StrokeMark[]; crop?: StrokeBox; starts?: number[] }

/** What one overlay may hold: 256 runs, 64 marks, numbers 1-999 (a stroke's own picture numbers what it went over 1-4;
 *  an end picture numbers each stroke by its `n` - a capture keeps 200, and a resumed one goes on counting) - and the
 *  points are thinned to fit, never refused for their number. */
export const STROKE_MAX = { runs: 256, points: 64, total: 8192, marks: 64, label: 999, coord: 100_000 } as const
/** An end picture's strokes (code review r2 #7): a capture keeps up to 200 strokes, more than one overlay holds, so the
 *  rule is said once here - an end picture draws the 64 NEWEST strokes on its frame, each with its first 4 runs (a
 *  stroke's step keeps 4 runs a frame at most: jam-laser.ts), numbered by their own `n`; the older ones are left off,
 *  and the capture says so in a missing step. 64 x 4 = STROKE_MAX.runs, 64 = STROKE_MAX.marks. */
export const END_STROKES = { strokes: 64, runs: 4 } as const
/** The smallest crop, either way (or the whole frame when it is smaller). */
export const MIN_CROP = 480
/** The laser's look (laser-trail.ts: Excalidraw's red, 4 px wide). */
export const STROKE_RED = 'red'
export const STROKE_WIDTH = 4

/** An end picture's stroke (END_STROKES): of the strokes noted on `frame` (in the order they were drawn), the 64 newest,
 *  each with its first 4 runs, each its own stroke (`starts`: a start dot and an arrowhead) and numbered at its start by
 *  its `n` (a point mark); `left`: how many older strokes on the frame it leaves off. */
export function endStrokeOf(noted: readonly { frame: string; n?: number; runs: [number, number][][] }[], frame: string): { runs: [number, number][][]; starts: number[]; marks: StrokeMark[]; left: number } | undefined {
  const all = noted.filter((x) => x.frame === frame && x.runs.length && x.runs[0].length)
  if (!all.length) return undefined
  const ss = all.slice(-END_STROKES.strokes).map((x) => ({ ...x, runs: x.runs.slice(0, END_STROKES.runs) }))
  const starts: number[] = []
  let i = 0
  for (const x of ss) { starts.push(i); i += x.runs.length }
  return { runs: ss.flatMap((x) => x.runs), starts, left: all.length - ss.length,
    marks: ss.flatMap((x) => (x.n !== undefined && Number.isInteger(x.n) && x.n >= 1 && x.n <= STROKE_MAX.label ? [{ n: x.n, rect: { x: x.runs[0][0][0], y: x.runs[0][0][1], w: 0, h: 0 } }] : [])) }
}

const finite = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= STROKE_MAX.coord
const boxOf = (v: unknown): StrokeBox | null => {
  const o = v && typeof v === 'object' ? v as Record<string, unknown> : null
  if (!o || !finite(o.x) || !finite(o.y) || !finite(o.w) || !finite(o.h) || o.w < 0 || o.h < 0) return null
  return { x: o.x, y: o.y, w: o.w, h: o.h }
}
/** every `k`-th point of a long run, its last one kept */
const thin = (pts: [number, number][], max: number): [number, number][] => {
  if (pts.length <= max) return pts
  const step = (pts.length - 1) / (max - 1)
  return Array.from({ length: max }, (_, i) => pts[Math.round(i * step)])
}

/** The overlay a page asked for, checked: runs of points (`[x, y]` or `[x, y, t]`, finite), marks numbered 1-999 on a
 *  box, a crop with a size - or why not. Unknown fields are dropped; the time of a point is not drawn. */
export function checkStroke(raw: unknown): StrokeOverlay | string {
  const o = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
  if (!o) return 'stroke must be { runs, marks, crop? }'
  if (!Array.isArray(o.runs) || o.runs.length > STROKE_MAX.runs) return `stroke.runs must be an array of at most ${STROKE_MAX.runs} runs`
  const runs: [number, number][][] = []
  // each run's index once empty runs are dropped (`starts` names runs as the page sent them)
  const moved: number[] = []
  for (const r of o.runs) {
    moved.push(runs.length)
    if (!Array.isArray(r)) return 'each run is an array of points'
    const pts: [number, number][] = []
    for (const p of r) {
      if (!Array.isArray(p) || p.length < 2 || p.length > 3 || !finite(p[0]) || !finite(p[1]) || (p.length === 3 && !finite(p[2]))) return 'each point is [x, y] or [x, y, t], finite numbers'
      pts.push([p[0], p[1]])
    }
    if (pts.length) runs.push(thin(pts, STROKE_MAX.points))
  }
  // a whole overlay past its total is thinned further, run by run - what it shows stays the stroke
  const total = runs.reduce((n, r) => n + r.length, 0)
  if (total > STROKE_MAX.total) { const per = Math.max(2, Math.floor(STROKE_MAX.total / runs.length)); for (let i = 0; i < runs.length; i++) runs[i] = thin(runs[i], per) }
  const marksRaw = o.marks ?? []
  if (!Array.isArray(marksRaw) || marksRaw.length > STROKE_MAX.marks) return `stroke.marks must be an array of at most ${STROKE_MAX.marks} marks`
  const marks: StrokeMark[] = []
  for (const m of marksRaw) {
    const mo = m && typeof m === 'object' ? m as Record<string, unknown> : null
    const rect = boxOf(mo?.rect)
    if (!mo || !Number.isInteger(mo.n) || (mo.n as number) < 1 || (mo.n as number) > STROKE_MAX.label || !rect) return `each mark is { n (1-${STROKE_MAX.label}), rect: { x, y, w, h }, crossed?, pos? }`
    // where the stroke met a crossed one (finite, else left off - the crossing is then found along the runs)
    const po = mo.crossed === true && mo.pos && typeof mo.pos === 'object' ? mo.pos as Record<string, unknown> : null
    const pos = po && finite(po.x) && finite(po.y) ? { x: po.x, y: po.y } : null
    marks.push({ n: mo.n as number, rect, ...(mo.crossed === true ? { crossed: true as const, ...(pos ? { pos } : {}) } : {}) })
  }
  if (!runs.length && !marks.length) return 'a stroke has a run or a mark'
  let crop: StrokeBox | undefined
  if (o.crop !== undefined && o.crop !== null) {
    const c = boxOf(o.crop)
    if (!c || c.w <= 0 || c.h <= 0) return 'stroke.crop must be { x, y, w, h } with a size'
    crop = c
  }
  let starts: number[] | undefined
  if (o.starts !== undefined && o.starts !== null) {
    if (!Array.isArray(o.starts) || o.starts.length > STROKE_MAX.runs || !o.starts.every((i) => Number.isInteger(i) && (i as number) >= 0 && (i as number) < moved.length)) return 'stroke.starts must list run indexes'
    starts = [...new Set((o.starts as number[]).map((i) => moved[i]).filter((i) => i < runs.length))].sort((a, b) => a - b)
  }
  return { runs, marks, ...(crop ? { crop } : {}), ...(starts?.length ? { starts } : {}) }
}

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))
/** One side of the crop: at least MIN_CROP (the whole side where the page is smaller), centred where it was asked, and
 *  inside the page - whole pixels. */
function side(start: number, len: number, page: number): [number, number] {
  const P = Math.max(1, Math.floor(page))
  if (P <= MIN_CROP) return [0, P]
  const L = Math.min(P, Math.max(MIN_CROP, Math.ceil(len)))
  const s = clamp(Math.round(start + len / 2 - L / 2), 0, P - L)
  return [s, L]
}

/** The crop as it will be taken from a page of this size (null: the whole page). */
export function fitCrop(crop: StrokeBox | undefined, page: { w: number; h: number }): StrokeBox | null {
  if (!crop) return null
  const [x, w] = side(crop.x, crop.w, page.w), [y, h] = side(crop.y, crop.h, page.h)
  return { x, y, w, h }
}

/** The overlay against the page the render laid out: every point and mark clamped to it, the crop fitted. */
export function fitStroke(s: StrokeOverlay, page: { w: number; h: number }): { runs: [number, number][][]; marks: StrokeMark[]; crop: StrokeBox | null; starts?: number[] } {
  const W = Math.max(1, page.w), H = Math.max(1, page.h)
  const runs = s.runs.map((r) => r.map(([x, y]) => [clamp(x, 0, W), clamp(y, 0, H)] as [number, number]))
  const marks = s.marks.map((m) => {
    const x = clamp(m.rect.x, 0, W), y = clamp(m.rect.y, 0, H)
    return { n: m.n, rect: { x, y, w: clamp(m.rect.w, 0, W - x), h: clamp(m.rect.h, 0, H - y) }, ...(m.crossed ? { crossed: true as const, ...(m.pos ? { pos: { x: clamp(m.pos.x, 0, W), y: clamp(m.pos.y, 0, H) } } : {}) } : {}) }
  })
  return { runs, marks, crop: fitCrop(s.crop, { w: W, h: H }), ...(s.starts ? { starts: s.starts } : {}) }
}

const r1 = (n: number) => Math.round(n * 10) / 10

/** Where a stroke crosses a box: along its runs (sampled every `step` units), the first point inside the box grown by
 *  `pad` - else the point nearest the box (a thin box, an arrow's, the stroke passing just by). Null without points. */
export function crossingOf(runs: readonly (readonly (readonly number[])[])[], r: StrokeBox, step = 4, pad = 2): [number, number] | null {
  let best: [number, number] | null = null, bestD = Infinity
  const x1 = r.x - pad, y1 = r.y - pad, x2 = r.x + r.w + pad, y2 = r.y + r.h + pad
  const visit = (x: number, y: number): boolean => {
    if (x >= x1 && x <= x2 && y >= y1 && y <= y2) { best = [x, y]; return true }
    const dx = Math.max(x1 - x, 0, x - x2), dy = Math.max(y1 - y, 0, y - y2), d = dx * dx + dy * dy
    if (d < bestD) { bestD = d; best = [x, y] }
    return false
  }
  for (const run of runs) {
    for (let i = 0; i < run.length; i++) {
      const [ax, ay] = run[i]
      if (!Number.isFinite(ax) || !Number.isFinite(ay)) continue
      if (visit(ax, ay)) return best
      const b = run[i + 1]
      if (!b || !Number.isFinite(b[0]) || !Number.isFinite(b[1])) continue
      const d = Math.hypot(b[0] - ax, b[1] - ay), k = Math.min(2000, Math.floor(d / step))
      for (let j = 1; j <= k; j++) if (visit(ax + ((b[0] - ax) * j * step) / d, ay + ((b[1] - ay) * j * step) / d)) return best
    }
  }
  return best
}

/** Where a mark's number goes: a crossed element's where the stroke met it (just above and left of that point, so the
 *  crossing stays in sight) - the point its path probe found (`pos`: on the element itself, a diagonal arrow's too),
 *  else the stroke's first point inside its box - a point mark's just above and left of it, any other's on its box's
 *  top-left corner. */
export function markAnchor(m: StrokeMark, runs: readonly (readonly (readonly number[])[])[], unit = 1): { x: number; y: number } {
  const point = m.rect.w * unit < 2 || m.rect.h * unit < 2
  const at = !m.crossed ? null : m.pos && Number.isFinite(m.pos.x) && Number.isFinite(m.pos.y) ? [m.pos.x, m.pos.y] : crossingOf(runs, m.rect, 4 / unit, 2 / unit)
  if (at) return { x: at[0] - 13 / unit, y: at[1] - 13 / unit }
  return { x: m.rect.x - (point ? 13 / unit : 0), y: m.rect.y - (point ? 13 / unit : 0) }
}

/** The arrowhead at the end of a run: its tip on the last point, pointing the way the pointer last went (measured over
 *  the last 8 px or more, so a jitter at the end does not turn it). */
function arrowhead(run: [number, number][]): string | null {
  if (run.length < 2) return null
  const [tx, ty] = run[run.length - 1]
  let i = run.length - 2
  while (i > 0 && Math.hypot(tx - run[i][0], ty - run[i][1]) < 8) i--
  const dx = tx - run[i][0], dy = ty - run[i][1], d = Math.hypot(dx, dy)
  if (d < 0.5) return null
  const ux = dx / d, uy = dy / d, len = 16, half = 7
  const bx = tx - ux * len, by = ty - uy * len
  return `M${r1(tx + ux * 3)} ${r1(ty + uy * 3)}L${r1(bx - uy * half)} ${r1(by + ux * half)}L${r1(bx + uy * half)} ${r1(by - ux * half)}Z`
}

/** The runs grouped by stroke (`starts`: the runs that begin one; none - one stroke). */
export function strokesOf<T>(runs: T[], starts?: number[]): T[][] {
  const at = starts?.length ? [...new Set([0, ...starts])].sort((a, b) => a - b) : [0]
  return at.map((i, k) => runs.slice(i, at[k + 1] ?? runs.length)).filter((g) => g.length)
}

/** The overlay as one SVG laid over the page at document (0, 0) - pointer-events none, above everything. */
export function strokeSvg(s: { runs: [number, number][][]; marks: StrokeMark[]; starts?: number[] }, page: { w: number; h: number }): string {
  const W = Math.max(1, Math.ceil(page.w)), H = Math.max(1, Math.ceil(page.h))
  const out: string[] = []
  // the marks' boxes first (under the stroke), thin and dashed: what each number is on
  for (const m of s.marks) if (m.rect.w >= 2 && m.rect.h >= 2) out.push(`<rect x="${r1(m.rect.x)}" y="${r1(m.rect.y)}" width="${r1(m.rect.w)}" height="${r1(m.rect.h)}" fill="none" stroke="${STROKE_RED}" stroke-width="1.5" stroke-dasharray="5 3" opacity="0.85"/>`)
  for (const run of s.runs) {
    if (run.length === 1) { out.push(`<circle cx="${r1(run[0][0])}" cy="${r1(run[0][1])}" r="${STROKE_WIDTH / 2}" fill="${STROKE_RED}"/>`); continue }
    out.push(`<polyline points="${run.map(([x, y]) => `${r1(x)},${r1(y)}`).join(' ')}" fill="none" stroke="${STROKE_RED}" stroke-width="${STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round"/>`)
  }
  // each stroke's start dot and arrowhead (its first run's first point, its last run's end)
  for (const runs of strokesOf(s.runs, s.starts)) {
    const first = runs.find((r) => r.length)?.[0]
    if (first) out.push(`<circle cx="${r1(first[0])}" cy="${r1(first[1])}" r="6" fill="${STROKE_RED}" stroke="#fff" stroke-width="1.5"/>`)
    const last = [...runs].reverse().find((r) => r.length >= 2)
    const head = last ? arrowhead(last) : null
    if (head) out.push(`<path d="${head}" fill="${STROKE_RED}" stroke="#fff" stroke-width="1" stroke-linejoin="round"/>`)
  }
  // the numbers: a round label on each mark's top-left corner (a point mark: just above and left of it; a crossed
  // element's where the stroke crosses it), kept on the page
  for (const m of s.marks) {
    const a = markAnchor(m, s.runs)
    const cx = clamp(a.x, 11, W - 11), cy = clamp(a.y, 11, H - 11)
    // a round label for one or two digits, a pill as wide as three (an end picture numbers strokes past 99)
    const text = String(m.n), half = text.length > 2 ? (text.length * 7.4 + 8) / 2 : 10
    out.push(`${half > 10 ? `<rect x="${r1(cx - half)}" y="${r1(cy - 10)}" width="${r1(half * 2)}" height="20" rx="10" fill="${STROKE_RED}" stroke="#fff" stroke-width="1.5"/>` : `<circle cx="${r1(cx)}" cy="${r1(cy)}" r="10" fill="${STROKE_RED}" stroke="#fff" stroke-width="1.5"/>`}<text x="${r1(cx)}" y="${r1(cy)}" fill="#fff" font-family="-apple-system, system-ui, Helvetica, Arial, sans-serif" font-size="12" font-weight="700" text-anchor="middle" dominant-baseline="central">${m.n}</text>`)
  }
  return `<svg xmlns="http://www.w3.org/2000/svg" data-mv-stroke="" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="position:absolute;left:0;top:0;width:${W}px;height:${H}px;margin:0;padding:0;border:0;pointer-events:none;z-index:2147483647;overflow:visible;display:block">${out.join('')}</svg>`
}

/** The box of a stroke's points (and its marks), grown by 25 % - the crop a stroke picture asks for (spec 40 5b). */
export function strokeCrop(runs: readonly (readonly (readonly number[])[])[], marks: readonly { rect?: StrokeBox | null }[] = []): StrokeBox | null {
  let x1 = Infinity, y1 = Infinity, x2 = -Infinity, y2 = -Infinity
  const add = (x: number, y: number) => { if (!Number.isFinite(x) || !Number.isFinite(y)) return; x1 = Math.min(x1, x); y1 = Math.min(y1, y); x2 = Math.max(x2, x); y2 = Math.max(y2, y) }
  for (const r of runs) for (const p of r) add(p[0], p[1])
  if (!Number.isFinite(x1)) return null
  for (const m of marks) if (m.rect) { add(m.rect.x, m.rect.y); add(m.rect.x + m.rect.w, m.rect.y + m.rect.h) }
  // a flat stroke (an underline) still has a box: a pixel of height at least - the crop's own minimum does the rest
  const w = Math.max(1, (x2 - x1) * 1.25), h = Math.max(1, (y2 - y1) * 1.25)
  return { x: (x1 + x2) / 2 - w / 2, y: (y1 + y2) / 2 - h / 2, w, h }
}

/**
 * A capture's picture budget (spec 40 10.14, 10.18): 12 ordinary pictures - picks, I and the end pictures - of which 3
 * are kept for the end (once 9 are used, a pick or I takes none), and 6 stroke pictures of their own: 18 in a record.
 * Counts include the pictures still being taken.
 */
export const PICTURES = { ordinary: 12, endReserved: 3, stroke: 6, total: 18, endFrames: 3, openFirst: 8 } as const
export type PictureWhy = 'key' | 'pick' | 'end' | 'stroke'
export function pictureRoom(why: PictureWhy, used: { ordinary: number; stroke: number }): boolean {
  if (why === 'stroke') return used.stroke < PICTURES.stroke
  if (why === 'end') return used.ordinary < PICTURES.ordinary
  return used.ordinary < PICTURES.ordinary - PICTURES.endReserved
}
/** The tile's cap: picks and I have none left (9 while recording; 12 once the end pictures came) */
export const picturesAtCap = (ordinary: number): boolean => ordinary >= PICTURES.ordinary - PICTURES.endReserved

/** The longest side of a stroke picture a drawing exports, in px. */
export const DRAWING_PICTURE_MAX = 2048
/**
 * How a drawing exports a stroke's picture (spec 40 10.14), in drawing units: at the drawing's own zoom as it was seen
 * (0.5-2 output px a unit), the crop at least 480 output px either way, centred where it was asked, and the whole
 * picture within DRAWING_PICTURE_MAX; no crop - an end picture - the whole drawing (`content`, the stroke within it)
 * at the same scale, within the same bound.
 */
export function drawingStrokePlan(crop: StrokeBox | undefined, zoom: number, content: StrokeBox | null): { crop?: StrokeBox; scale: number } {
  let scale = Math.min(2, Math.max(0.5, Number.isFinite(zoom) && zoom > 0 ? zoom : 1))
  if (crop) {
    const min = MIN_CROP / scale
    const w = Math.max(min, crop.w), h = Math.max(min, crop.h)
    const out = { x: crop.x + crop.w / 2 - w / 2, y: crop.y + crop.h / 2 - h / 2, w, h }
    scale = Math.min(scale, DRAWING_PICTURE_MAX / Math.max(w, h))
    return { crop: out, scale }
  }
  if (content) scale = Math.min(scale, DRAWING_PICTURE_MAX / (Math.max(content.w, content.h) + 48))
  return { scale }
}
