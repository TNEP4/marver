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
import { LASER_STYLE, type Bundle, type DrawRef, type LaserDwell, type LaserFrame, type LaserOver, type LaserStyle, type Step } from '../../server/jam/types.ts'
import type { LaserStroke } from './laser-strokes.ts'

/** What a frame's path probe answered (trail.js `sh:probe-path-reply`), as admitted. */
export interface ProbeReply {
  hits: { rel: LaserOver['rel']; cover: number; ms: number; bundle?: unknown; draw?: unknown }[]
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
  /** the points its probe asks about (the runs, flat) and each run's length */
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
    const raw = f.runs.filter((r) => r.length).slice(0, MAX_RUNS)
    const per = Math.max(2, Math.min(32, Math.floor(PROBE_POINTS / Math.max(1, raw.length))))
    const vruns = raw.map((r) => simplifyRun(r, per))
    return { key: f.key, frame: f.frame, vruns, points: vruns.flat(), lens: vruns.map((r) => r.length), done: false }
  })
  return { stroke, frames }
}

/** A frame's runs as stored: a drawing's scene runs (its probe sent a scene point for each point asked about), else the
 *  viewport runs moved down by the frame's scroll - document px (10.5: `dy = vy + scrollY`). */
function runsOf(f: WorkFrame, thin?: number): { runs?: LaserPoint[][]; scene?: LaserPoint[][] } {
  const cut = (rs: LaserPoint[][]) => (thin ? rs.map((r) => simplifyRun(r, thin)) : rs)
  const scene = f.reply?.scene
  if (scene && scene.length === f.points.length && scene.length) {
    const out: LaserPoint[][] = []
    let i = 0
    for (const n of f.lens) { out.push(scene.slice(i, i + n).map(([x, y, t]) => [r1(x), r1(y), t] as LaserPoint)); i += n }
    return { scene: cut(out) }
  }
  const dy = f.reply?.scrollY ?? 0
  return { runs: cut(f.vruns.map((r) => r.map(([x, y, t]) => [r1(x), r1(y + dy), t] as LaserPoint))) }
}

/** A drawing element as the record keeps it. */
export function drawRefOf(v: unknown): DrawRef | undefined {
  const d = (v && typeof v === 'object' ? v : null) as Record<string, unknown> | null
  if (!d || typeof d.type !== 'string') return undefined
  const num = (x: unknown) => (typeof x === 'number' && Number.isFinite(x) ? x : undefined)
  const x = num(d.x), y = num(d.y), rev = num(d.rev)
  return { ...(typeof d.id === 'string' && d.id ? { id: d.id } : {}), type: d.type, ...(typeof d.label === 'string' && d.label ? { label: d.label } : {}),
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
        if (bundle.rect) bundle.rect = { ...bundle.rect, y: r1(bundle.rect.y + rep.scrollY), x: r1(bundle.rect.x), w: r1(bundle.rect.w), h: r1(bundle.rect.h) }
      }
      all.push({ frame: f.frame, rel: h.rel, cover: h.cover, ms: h.ms, ...(draw ? { draw } : bundle ? { bundle } : {}), ...(i === 0 && rep.style ? { style: rep.style } : {}) })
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
 *  element id on a drawing (the drawing boxes it by its own geometry). */
export function strokeAskOf(f: WorkFrame, step: { over: LaserOver[] }, drawing: boolean): { runs: LaserPoint[][]; marks: { n: number; rect?: { x: number; y: number; w: number; h: number }; id?: string }[] } | null {
  const r = runsOf(f)
  const runs = drawing ? r.scene : r.runs
  if (!runs?.length || !runs.some((x) => x.length)) return null
  type Mark = { n: number; rect?: { x: number; y: number; w: number; h: number }; id?: string }
  const marks = step.over.filter((o) => o.frame === f.frame).flatMap((o): Mark[] => (drawing
    ? (o.draw?.id ? [{ n: o.mark, id: o.draw.id }] : [])
    : (o.bundle?.rect && [o.bundle.rect.x, o.bundle.rect.y, o.bundle.rect.w, o.bundle.rect.h].every(Number.isFinite) ? [{ n: o.mark, rect: { x: o.bundle.rect.x, y: o.bundle.rect.y, w: o.bundle.rect.w, h: o.bundle.rect.h } }] : [])))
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
      const p = sf?.runs.flat().find((q) => within(q[2]))
      if (!p) continue
      const scene = f.reply?.scene
      if (scene && scene.length === f.points.length && scene.length) {
        // the scene point asked about nearest in time
        let best = 0
        for (let i = 1; i < f.points.length; i++) if (Math.abs(f.points[i][2] - p[2]) < Math.abs(f.points[best][2] - p[2])) best = i
        out.push({ x: r1(scene[best][0]), y: r1(scene[best][1]), ms: d.ms, frame: f.frame })
      } else out.push({ x: r1(p[0]), y: r1(p[1] + (f.reply?.scrollY ?? 0)), ms: d.ms, frame: f.frame })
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
    ? [{ rel: h.rel, cover: Math.max(0, Math.min(1, Number(h.cover) || 0)), ms: Math.max(0, Math.round(Number(h.ms) || 0)), ...(h.bundle ? { bundle: h.bundle } : {}), ...(h.draw ? { draw: h.draw } : {}) }] : []))
  const scrollY = Number.isFinite(Number(d.scrollY)) ? Number(d.scrollY) : 0
  const scene = Array.isArray(d.scene) ? (d.scene as unknown[]).flatMap((p) => (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [[Number(p[0]), Number(p[1]), Number(p[2]) || 0] as LaserPoint] : [])) : undefined
  return { hits, scrollY, ...(d.style && typeof d.style === 'object' ? { style: d.style as Record<string, unknown> } : {}), ...(scene?.length ? { scene } : {}) }
}
