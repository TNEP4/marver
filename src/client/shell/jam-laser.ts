/**
 * A laser stroke as a capture records it (spec 40 sections 5b and 10.5-10.12, 10.18) - from the stroke the layer hands
 * out whole (laser-strokes.ts) to the `laser` step the server keeps. Pure: no DOM, no store; jam-capture.ts posts the
 * path probes, applies their replies here, and rebuilds the step from its work each time something lands.
 *
 *   strokeWork(stroke)        what the step is made from: per frame instance its runs simplified (32 points a run, 64
 *                             a frame at most - the points its path probe asks about)
 *   laserStepOf(work, n)      the step as it stands: runs in document px (+ the scroll the frame reported) or a
 *                             drawing's scene runs, the world path, the boxes, what it went over (4 marks, ranked
 *                             across frames), the top element's style, the shape read with the element under it, the
 *                             dwells, and `said` once joined at the seal
 *   thin(work) / dropPath(work)  the overflow rules (10.8, 10.18): runs thinned to 8 points; then the path dropped
 *                             (what it went over, the words and the picture stay)
 */
import { boxOf, dwellsOf, shapeOf, simplifyRun, type LaserPoint } from '../../shared/laser-path.ts'
import type { Bundle, DrawRef, LaserDwell, LaserFrame, LaserOver, LaserStyle, Step } from '../../server/jam/types.ts'
import { LASER_STYLE } from '../../shared/laser-path.ts'
import type { LaserStroke } from './laser-strokes.ts'

/** What a frame's path probe answered (trail.js `sh:probe-path-reply`), as admitted. */
export interface ProbeReply {
  /** `along`: where the stroke first met a crossed element - a fractional index into the points asked */
  hits: { rel: LaserOver['rel']; cover: number; ms: number; bundle?: unknown; draw?: unknown; along?: number }[]
  /** the frame's scroll when it answered, both ways (a frame scrolled sideways moves its points across, code review r5) */
  scrollX: number
  scrollY: number
  style?: Record<string, unknown>
  /** a drawing's scene point for each point asked about, in order */
  scene?: LaserPoint[]
}

export interface WorkFrame {
  key: string
  frame: string
  /** its runs simplified, the frame's viewport px */
  vruns: LaserPoint[][]
  /** its runs as the record keeps them, taken at each pointer event (code review r2 #5) and simplified with `vruns`
   *  point for point: document px (`doc`) or a drawing's scene units (`scene`); absent, its probe's answer places them */
  sruns?: LaserPoint[][]
  space?: 'doc' | 'scene'
  /** the points its probe asks about (the runs, flat - stored ones when it has them, in `space`) and each run's length:
   *  the probe reads each run on its own (code review r2 #4) */
  points: LaserPoint[]
  lens: number[]
  reply?: ProbeReply
  /** its probe is settled (answered, timed out, or never sent) */
  done: boolean
}

export interface LaserWork {
  stroke: LaserStroke
  frames: WorkFrame[]
  /** the overflow rules applied to it (10.8): runs thinned to this many points; the path dropped */
  thin?: number
  noPath?: boolean
  /** joined at the seal, after the words drained (10.12) */
  said?: string
  /** its stroke pictures as they land (10.14), by frame: the step names its own frame's, else the first that landed */
  pictures?: Record<string, string>
  /** its stroke pictures were asked for (once every frame it crossed had answered) */
  pictured?: true
}

const MAX_FRAMES = 8
const MAX_RUNS = 4
const PROBE_POINTS = 64
const REL_ORDER: Record<string, number> = { enclosed: 0, under: 1, 'pointed-at': 2, crossed: 3 }
const r1 = (v: number) => Math.round(v * 10) / 10

/** The work a stroke starts as: per frame instance (8 at most) its runs (4 at most), each simplified to 32 points or
 *  fewer - and fewer still with several runs, so a frame's probe asks about 64 points at most (10.10). */
export function strokeWork(stroke: LaserStroke): LaserWork {
  const frames = stroke.frames.slice(0, MAX_FRAMES).map((f): WorkFrame => {
    // each run with its stored twin (when the frame kept one, point for point)
    const stored = f.space && Array.isArray(f.stored) && f.stored.length === f.runs.length && f.stored.every((r, i) => r.length === f.runs[i].length) ? f.stored : undefined
    const pairs = f.runs.map((r, i) => ({ v: r, s: stored?.[i] })).filter((x) => x.v.length).slice(0, MAX_RUNS)
    const per = Math.max(2, Math.min(32, Math.floor(PROBE_POINTS / Math.max(1, pairs.length))))
    // simplified in the space it is kept in (a scroll mid-stroke moves the viewport points, never the stored ones); the
    // viewport run keeps the same points, so the two stay point for point
    const runs = pairs.map(({ v, s: sr }) => {
      if (!sr) return { v: simplifyRun(v, per) }
      const kept = simplifyRun(sr.map((p, i) => [p[0], p[1], i] as LaserPoint), per, 1.5)
      // (`t` carried the index through the simplification - each kept point is an original one, or a resampled one)
      return { v: kept.map(([, , i]) => v[Math.min(v.length - 1, Math.round(i))]).map(([x, y, t]) => [r1(x), r1(y), Math.round(t)] as LaserPoint),
        s: kept.map(([x, y, i]) => [r1(x), r1(y), Math.round(sr[Math.min(sr.length - 1, Math.round(i))][2])] as LaserPoint) }
    })
    const vruns = runs.map((r) => r.v)
    const sruns = stored ? runs.map((r) => r.s!) : undefined
    return { key: f.key, frame: f.frame, vruns, ...(sruns ? { sruns, space: f.space } : {}), points: (sruns ?? vruns).flat(), lens: vruns.map((r) => r.length), done: false }
  })
  return { stroke, frames }
}

/** A frame's runs as stored: a drawing's scene runs (its probe sent a scene point for each point asked about), else the
 *  viewport runs moved by the frame's scroll - document px (10.5: `dx = vx + scrollX`, `dy = vy + scrollY`). */
function runsOf(f: WorkFrame, thin?: number): { runs?: LaserPoint[][]; scene?: LaserPoint[][] } {
  const cut = (rs: LaserPoint[][]) => (thin ? rs.map((r) => simplifyRun(r, thin)) : rs)
  // kept at each pointer event (code review r2 #5): a drawing's scene points through its camera then
  if (f.sruns && f.space === 'scene') return { scene: cut(f.sruns) }
  const scene = f.reply?.scene
  if (scene && scene.length === f.points.length && scene.length) {
    const out: LaserPoint[][] = []
    let i = 0
    for (const n of f.lens) { out.push(scene.slice(i, i + n).map(([x, y, t]) => [r1(x), r1(y), t] as LaserPoint)); i += n }
    return { scene: cut(out) }
  }
  // document px kept at each pointer event (the scroll then); else the viewport runs moved by the scroll its probe saw
  if (f.sruns) return { runs: cut(f.sruns) }
  const dx = f.reply?.scrollX ?? 0, dy = f.reply?.scrollY ?? 0
  return { runs: cut(f.vruns.map((r) => r.map(([x, y, t]) => [r1(x + dx), r1(y + dy), t] as LaserPoint))) }
}

/** Where the stroke first met an element (a probe's `along`: a fractional index into the points it asked about), in the
 *  space of the frame's runs - document px, or a drawing's scene units; undefined when the runs no longer match the
 *  points point for point (they always do; a probe that dropped some sends no `along`). */
function posOf(f: WorkFrame, along: number | undefined): { x: number; y: number } | undefined {
  if (along === undefined || !Number.isFinite(along) || along < 0) return undefined
  const r = runsOf(f)
  const flat = (r.scene ?? r.runs ?? []).flat()
  if (!flat.length || flat.length !== f.points.length) return undefined
  const i = Math.min(flat.length - 1, Math.floor(along)), k = along - i
  const a = flat[i], b = flat[i + 1]
  // (a sample lies between two points of one run: never past a run's end, where `k` is 0)
  const x = b && k > 0 ? a[0] + (b[0] - a[0]) * k : a[0], y = b && k > 0 ? a[1] + (b[1] - a[1]) * k : a[1]
  return { x: r1(x), y: r1(y) }
}

/** A drawing element as the record keeps it. */
export function drawRefOf(v: unknown): DrawRef | undefined {
  const d = (v && typeof v === 'object' ? v : null) as Record<string, unknown> | null
  if (!d || typeof d.type !== 'string') return undefined
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
  const x = num(d.x), y = num(d.y), rev = num(d.rev)
  return { ...(typeof d.id === 'string' && d.id ? { id: d.id } : {}), type: d.type, ...(typeof d.label === 'string' && d.label ? { label: d.label } : {}),
    ...(typeof d.id === 'string' && d.id && typeof d.labelId === 'string' && d.labelId ? { labelId: d.labelId } : {}),
    ...(rev !== undefined && Number.isInteger(rev) ? { rev } : {}), ...(x !== undefined && y !== undefined ? { x: Math.round(x), y: Math.round(y) } : {}) }
}

/** The step as it stands now - rebuilt from its work each time a probe answers (or gives up). */
export function laserStepOf(w: LaserWork, n: number, clean: (b: unknown) => Bundle): Extract<Step, { event: 'laser' }> & { at: number; frame?: string } {
  const s = w.stroke
  const frames: LaserFrame[] = w.frames.map((f) => {
    const r = w.noPath ? {} : runsOf(f, w.thin)
    // the box is the whole path's, in the space of its runs - thinned or dropped, it stays as it was
    const whole = runsOf(f)
    const box = boxOf([...(whole.runs ?? []), ...(whole.scene ?? [])].flat())
    return { frame: f.frame, ...r, ...(box ? { box } : {}) }
  })
  // what it went over, ranked across its frames: enclosed, under, pointed-at, then crossed (the longest first)
  const all: (Omit<LaserOver, 'mark'> & { style?: Record<string, unknown> })[] = []
  for (const f of w.frames) {
    const rep = f.reply
    if (!rep) continue
    rep.hits.forEach((h, i) => {
      if (!(h.rel in REL_ORDER)) return
      const draw = drawRefOf(h.draw)
      let bundle: Bundle | undefined
      if (!draw && h.bundle) {
        bundle = clean(h.bundle)
        // the element's box in the same space as the runs: document px
        if (bundle.rect) bundle.rect = { ...bundle.rect, x: r1(bundle.rect.x + rep.scrollX), y: r1(bundle.rect.y + rep.scrollY), w: r1(bundle.rect.w), h: r1(bundle.rect.h) }
      }
      // a crossed one: where the stroke met it (its number goes there on the picture - code review r6)
      const pos = h.rel === 'crossed' ? posOf(f, h.along) : undefined
      all.push({ frame: f.frame, rel: h.rel, cover: h.cover, ms: h.ms, ...(draw ? { draw } : bundle ? { bundle } : {}), ...(pos ? { pos } : {}), ...(i === 0 && rep.style ? { style: rep.style } : {}) })
    })
  }
  const ranked = all.map((o, i) => ({ o, i })).sort((a, b) => (REL_ORDER[a.o.rel] - REL_ORDER[b.o.rel]) || (a.o.rel === 'crossed' ? b.o.ms - a.o.ms : 0) || a.i - b.i).map((x) => x.o).slice(0, 4)
  const over: LaserOver[] = ranked.map(({ style: _s, ...o }, i) => ({ mark: i + 1, ...o }))
  // the top element's style only (5b), six whitelisted properties
  const top = ranked[0]?.style
  const style: LaserStyle = {}
  if (top) for (const k of LASER_STYLE) if (typeof top[k] === 'string' && top[k]) style[k] = String(top[k]).slice(0, 100)
  const world = !w.noPath && s.world?.length ? simplifyRun(s.world, w.thin ?? 32) : undefined
  const box = s.world?.length ? boxOf(s.world) : null
  return {
    at: s.startedAt, ...(over[0]?.frame ? { frame: over[0].frame } : frames[0] ? { frame: frames[0].frame } : {}),
    event: 'laser', n, dur: Math.round(s.dur),
    ...(world ? { world } : {}), ...(box ? { box } : {}),
    frames,
    shape: shapeOf(s.screen, over[0]?.rel),
    ...(() => { const d = w.noPath ? [] : dwellOf(w); return d.length ? { dwell: d } : {} })(),
    over,
    ...(Object.keys(style).length ? { style } : {}),
    ...(w.said ? { said: w.said } : {}),
    ...(() => { const main = over[0]?.frame ?? frames[0]?.frame; const p = (main ? w.pictures?.[main] : undefined) ?? Object.values(w.pictures ?? {})[0]; return p ? { picture: p } : {} })(),
  }
}

/** A stroke's picture ask on one frame it crossed (spec 40 10.14), from its step as it stands once that frame's probe
 *  settled: the runs whole (never thinned - the picture shows the stroke as drawn), in the space the picture is drawn
 *  in - document px (code frames, slides, docs), or the drawing's scene units (none without the drawing's scene points:
 *  viewport px would be drawn in the wrong place) - and its marks, numbered as `over[].mark`: a box on a code frame, an
 *  element id on a drawing (the drawing boxes it by its own geometry); a crossed one says so, with where the stroke met
 *  it when its probe said (`pos`: its number goes there). */
export function strokeAskOf(f: WorkFrame, step: { over: LaserOver[] }, drawing: boolean): { runs: LaserPoint[][]; marks: { n: number; rect?: { x: number; y: number; w: number; h: number }; id?: string; crossed?: true; pos?: { x: number; y: number } }[] } | null {
  const r = runsOf(f)
  const runs = drawing ? r.scene : r.runs
  if (!runs?.length || !runs.some((x) => x.length)) return null
  type Mark = { n: number; rect?: { x: number; y: number; w: number; h: number }; id?: string; crossed?: true; pos?: { x: number; y: number } }
  // a crossed element's number goes where the stroke met it (the picture places it), an enclosed one's on it
  const marks = step.over.filter((o) => o.frame === f.frame).flatMap((o): Mark[] => { const x = o.rel === 'crossed' ? { crossed: true as const, ...(o.pos ? { pos: { ...o.pos } } : {}) } : {}; return drawing
    ? (o.draw?.id ? [{ n: o.mark, id: o.draw.id, ...x }] : [])
    : (o.bundle?.rect && [o.bundle.rect.x, o.bundle.rect.y, o.bundle.rect.w, o.bundle.rect.h].every(Number.isFinite) ? [{ n: o.mark, rect: { x: o.bundle.rect.x, y: o.bundle.rect.y, w: o.bundle.rect.w, h: o.bundle.rect.h }, ...x }] : []) })
  return { runs, marks }
}

/** Where the pointer held still (250 ms within 6 screen px): in the frame it was over - document px, or a drawing's
 *  scene - else on the canvas (world px). A dwell over nothing on a stage is not kept. */
function dwellOf(w: LaserWork): LaserDwell[] {
  const s = w.stroke
  const out: LaserDwell[] = []
  for (const d of dwellsOf(s.screen)) {
    const within = (t: number) => t >= d.t && t <= d.t + d.ms
    let placed = false
    for (const f of w.frames) {
      const sf = s.frames.find((x) => x.key === f.key)
      const flat = sf?.runs.flat() ?? []
      const at = flat.findIndex((q) => within(q[2]))
      const p = at >= 0 ? flat[at] : undefined
      if (!p) continue
      // where it was kept at that event (code review r2 #5): its stored twin
      const kept = f.sruns && sf?.stored && sf.space === f.space ? sf.stored.flat()[at] : undefined
      const scene = f.reply?.scene
      if (kept) out.push({ x: r1(kept[0]), y: r1(kept[1]), ms: d.ms, frame: f.frame })
      else if (scene && scene.length === f.points.length && scene.length) {
        // the scene point asked about nearest in time
        let best = 0
        for (let i = 1; i < f.points.length; i++) if (Math.abs(f.points[i][2] - p[2]) < Math.abs(f.points[best][2] - p[2])) best = i
        out.push({ x: r1(scene[best][0]), y: r1(scene[best][1]), ms: d.ms, frame: f.frame })
      } else out.push({ x: r1(p[0] + (f.reply?.scrollX ?? 0)), y: r1(p[1] + (f.reply?.scrollY ?? 0)), ms: d.ms, frame: f.frame })
      placed = true
      break
    }
    if (placed || !s.world?.length) continue
    const p = s.world.find((q) => within(q[2]))
    if (p) out.push({ x: r1(p[0]), y: r1(p[1]), ms: d.ms })
  }
  return out
}

/** The first overflow rule: runs (and the world path) thinned to 8 points. */
export const thin = (w: LaserWork): void => { w.thin = 8 }
/** The second: the path dropped - what it went over, its words and its picture stay. */
export const dropPath = (w: LaserWork): void => { w.noPath = true }

/** What a probe reply may carry, admitted: hits (4 at most, known rels), a finite scroll, the style, a drawing's scene. */
export function admitReply(d: Record<string, unknown>): ProbeReply {
  const hits = (Array.isArray(d.hits) ? d.hits : []).slice(0, 4).flatMap((h: any) => (h && typeof h === 'object' && h.rel in REL_ORDER
    ? [{ rel: h.rel, cover: Math.max(0, Math.min(1, Number(h.cover) || 0)), ms: Math.max(0, Math.round(Number(h.ms) || 0)), ...(h.bundle ? { bundle: h.bundle } : {}), ...(h.draw ? { draw: h.draw } : {}),
      ...(typeof h.along === 'number' && Number.isFinite(h.along) && h.along >= 0 && h.along <= PROBE_POINTS ? { along: h.along } : {}) }] : []))
  const scrollX = Number.isFinite(Number(d.scrollX)) ? Number(d.scrollX) : 0
  const scrollY = Number.isFinite(Number(d.scrollY)) ? Number(d.scrollY) : 0
  const scene = Array.isArray(d.scene) ? (d.scene as unknown[]).flatMap((p) => (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [[Number(p[0]), Number(p[1]), Number(p[2]) || 0] as LaserPoint] : [])) : undefined
  return { hits, scrollX, scrollY, ...(d.style && typeof d.style === 'object' ? { style: d.style as Record<string, unknown> } : {}), ...(scene?.length ? { scene } : {}) }
}
