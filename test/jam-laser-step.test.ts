/**
 * Spec 40 5b, 10.5, 10.8, 10.18 - a stroke as a capture records it (shell/jam-laser.ts), without a page: the runs cut to
 * what one path probe asks about, document px from the scroll a frame reports, a drawing's scene runs, what it went over
 * ranked across frames with marks, the top element's style only, the shape read with the element under it, the dwells
 * placed in their frame, and the overflow rules. And the frame's DOM probe geometry (frame-host/probe-dom.js).
 */
import { describe, expect, it } from 'vitest'
import { admitReply, dropPath, laserStepOf, strokeAskOf, strokeWork, thin } from '../src/client/shell/jam-laser.ts'
import { enclosedShare, normPoints, pathFacts, samplePath } from '../src/client/frame-host/probe-dom.js'
import type { LaserStroke } from '../src/client/shell/laser-strokes.ts'
import type { Bundle } from '../src/server/jam/types.ts'

const clean = (b: unknown): Bundle => { const o = b as { el?: { semantics?: { tag?: string }; source?: string }; rect?: Bundle['rect'] }; return { ...(o.el?.semantics?.tag ? { tag: o.el.semantics.tag } : {}), ...(o.el?.source ? { source: o.el.source } : {}), ...(o.rect ? { rect: o.rect } : {}) } }
const loop = (cx: number, cy: number, r: number, n = 40, ms = 800): [number, number, number][] =>
  Array.from({ length: n }, (_, i) => { const a = (i / (n - 1)) * Math.PI * 2 * 0.95; return [cx + r * Math.cos(a), cy + r * 0.6 * Math.sin(a), Math.round((i / (n - 1)) * ms)] })
const stroke = (o: Partial<LaserStroke> = {}): LaserStroke => {
  const screen = loop(500, 400, 100)
  return { id: 's1', startedAt: 1_000_000, dur: 800, surface: 'canvas', world: screen.map(([x, y, t]) => [x * 2, y * 2, t]), screen,
    frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1000, h: 800 }, scale: 1, runs: [screen] }], ...o }
}

describe('a stroke\'s step (spec 40 5b, 10.18)', () => {
  it('runs cut to 32 points - fewer with several runs, so a frame asks about 64 at most', () => {
    const w = strokeWork(stroke())
    expect(w.frames[0].vruns[0].length).toBeLessThanOrEqual(32)
    expect(w.frames[0].points.length).toBe(w.frames[0].vruns[0].length)
    const many = loop(500, 400, 100, 200)
    const w4 = strokeWork(stroke({ frames: [{ key: 'k', frame: 'a/b', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [many.slice(0, 50), many.slice(50, 100), many.slice(100, 150), many.slice(150), many.slice(0, 10)] }] }))
    expect(w4.frames[0].vruns).toHaveLength(4)
    expect(w4.frames[0].points.length).toBeLessThanOrEqual(64)
    expect(w4.frames[0].lens.reduce((a, b) => a + b, 0)).toBe(w4.frames[0].points.length)
  })

  it('before any answer: its frames in viewport px, no marks, the world path and box, the shape from the stroke alone', () => {
    const st = laserStepOf(strokeWork(stroke()), 3, clean)
    expect(st).toMatchObject({ at: 1_000_000, event: 'laser', n: 3, dur: 800, frame: 'app/pay', over: [], shape: { kind: 'circle' } })
    expect(st.world!.length).toBeLessThanOrEqual(32)
    expect(st.box!.w).toBeGreaterThan(300)
    expect(st.frames[0].runs![0][0]).toEqual([600, 400, 0])
    expect(st.said).toBeUndefined()
  })

  it('answered: document px (+ the frame\'s scroll), its marks ranked across frames, the top element\'s style only', () => {
    const w = strokeWork(stroke({ frames: [
      { key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(500, 400, 100)] },
      { key: 'n_cart', frame: 'app/cart', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(100, 100, 40)] },
    ] }))
    w.frames[1].reply = admitReply({ hits: [{ rel: 'crossed', cover: 0.2, ms: 90, bundle: { el: { semantics: { tag: 'p' } } } }], scrollY: 0, style: { fontSize: '30px' } })
    w.frames[0].reply = admitReply({ scrollY: 250, style: { fontSize: '22px', padding: '18px 40px', outerHTML: '<b>' },
      hits: [{ rel: 'enclosed', cover: 0.9, ms: 600, bundle: { el: { semantics: { tag: 'button' }, source: 'pay.tsx:4:3' }, rect: { x: 400, y: 380, w: 200, h: 40 } } }, { rel: 'crossed', cover: 0.3, ms: 200, bundle: { el: { semantics: { tag: 'main' } } } }, { rel: 'stabbed', cover: 1, ms: 1 }] })
    const st = laserStepOf(w, 1, clean)
    expect(st.over.map((o) => [o.mark, o.frame, o.rel, o.bundle?.tag])).toEqual([[1, 'app/pay', 'enclosed', 'button'], [2, 'app/pay', 'crossed', 'main'], [3, 'app/cart', 'crossed', 'p']])
    expect(st.over[0].bundle!.rect).toEqual({ x: 400, y: 630, w: 200, h: 40 })   // document px, as the runs
    expect(st.frames[0].runs![0][0]).toEqual([600, 650, 0])
    expect(st.frames[0].box!.y).toBeGreaterThan(250)
    expect(st.style).toEqual({ fontSize: '22px', padding: '18px 40px' })
    expect(st.frame).toBe('app/pay')
  })

  it('its picture asks (10.14): whole runs in the space the picture draws in, marks numbered as over[].mark - boxes on a code frame, ids on a drawing; the picture survives a rebuild', () => {
    const w = strokeWork(stroke({ frames: [
      { key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(500, 400, 100)] },
      { key: 'n_flow', frame: 'sketches/flow', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(100, 100, 40, 10)] },
    ] }))
    w.frames[0].reply = admitReply({ scrollY: 100, hits: [{ rel: 'enclosed', cover: 0.9, ms: 600, bundle: { el: { semantics: { tag: 'button' } }, rect: { x: 400, y: 380, w: 200, h: 40 } } }, { rel: 'crossed', cover: 0.3, ms: 200, bundle: { el: { semantics: { tag: 'hr' } }, rect: { x: 0, y: 300, w: 1000, h: 2 } } }] })
    w.frames[1].reply = admitReply({ scrollY: 0, scene: w.frames[1].points.map(([x, y, t]) => [x / 2, y / 2, t]), hits: [{ rel: 'crossed', cover: 0.5, ms: 100, draw: { id: 'cart', type: 'rectangle' } }, { rel: 'under', cover: 1, ms: 50, draw: { type: 'paper' } }] })
    thin(w)
    const st = laserStepOf(w, 2, clean)
    const code = strokeAskOf(w.frames[0], st, false)!
    // never thinned: the picture shows the stroke as drawn; document px
    expect(code.runs[0].length).toBe(w.frames[0].vruns[0].length)
    expect(code.runs[0][0]).toEqual([600, 500, 0])
    // the button's box is a mark; a crossed one says so (its number goes where the stroke crosses it)
    const hr = st.over.find((o) => o.bundle?.tag === 'hr')!.mark
    expect(code.marks).toEqual([{ n: 1, rect: { x: 400, y: 480, w: 200, h: 40 } }, { n: hr, rect: { x: 0, y: 400, w: 1000, h: 2 }, crossed: true }])
    const draw = strokeAskOf(w.frames[1], st, true)!
    expect(draw.runs[0][0][0]).toBeCloseTo(w.frames[1].points[0][0] / 2, 0)
    // the element by its id; the paper has none
    expect(draw.marks).toEqual([{ n: st.over.find((o) => o.draw?.id === 'cart')!.mark, id: 'cart', crossed: true }])
    // a drawing whose probe never sent its scene points: no picture (viewport px would be drawn in the wrong place)
    const w2 = strokeWork(stroke({ frames: [{ key: 'n_flow', frame: 'sketches/flow', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(100, 100, 40, 10)] }] }))
    expect(strokeAskOf(w2.frames[0], laserStepOf(w2, 1, clean), true)).toBeNull()
    // its picture: its own frame's, else the first that landed - and a rebuild keeps it
    w.pictures = { 'sketches/flow': 'p-bbbbbbbbbbbbbbbb' }
    expect(laserStepOf(w, 2, clean).picture).toBe('p-bbbbbbbbbbbbbbbb')
    w.pictures['app/pay'] = 'p-aaaaaaaaaaaaaaaa'
    expect(laserStepOf(w, 2, clean).picture).toBe('p-aaaaaaaaaaaaaaaa')
  })

  it('a drawing: its scene runs, split back into runs, and its elements as marks', () => {
    const w = strokeWork(stroke({ world: null, surface: 'draw-play', frames: [{ key: 'draw-play', frame: 'sk/flow', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [loop(500, 400, 100, 20), loop(300, 300, 20, 10)] }] }))
    const f = w.frames[0]
    f.reply = admitReply({ scrollY: 0, scene: f.points.map(([x, y, t]) => [x / 2, y / 2, t]), hits: [{ rel: 'enclosed', cover: 1, ms: 400, draw: { id: 'cart', type: 'rectangle', label: 'Cart', labelId: 'label-cart', rev: 2 } }] })
    const st = laserStepOf(w, 1, clean)
    expect(st.world).toBeUndefined()
    expect(st.frames[0].runs).toBeUndefined()
    expect(st.frames[0].scene).toHaveLength(2)
    expect(st.frames[0].scene![1].length).toBe(f.lens[1])
    expect(st.frames[0].scene![0][0]).toEqual([f.points[0][0] / 2, f.points[0][1] / 2, 0])
    expect(st.over).toEqual([{ mark: 1, frame: 'sk/flow', rel: 'enclosed', cover: 1, ms: 400, draw: { id: 'cart', type: 'rectangle', label: 'Cart', labelId: 'label-cart', rev: 2 } }])
  })

  it('the shape is read with the element under it: a straight stroke just under one is an underline', () => {
    const flat: [number, number, number][] = Array.from({ length: 20 }, (_, i) => [100 + i * 15, 500, i * 20])
    const w = strokeWork(stroke({ screen: flat, world: flat, frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [flat] }] }))
    expect(laserStepOf(w, 1, clean).shape.kind).toBe('line')
    w.frames[0].reply = admitReply({ scrollY: 0, hits: [{ rel: 'under', cover: 0.9, ms: 0, bundle: { el: { semantics: { tag: 'h1' } } } }] })
    expect(laserStepOf(w, 1, clean).shape.kind).toBe('underline')
  })

  it('kept at each pointer event (code review r2 #5): a scroll mid-stroke, or before its probe answers, moves nothing - document px as taken; the probe asks about them, run by run', () => {
    // a line drawn down the frame at x 200, the frame scrolled by 400 halfway through: viewport y 100..300 then 100..300
    const down: [number, number, number][] = Array.from({ length: 11 }, (_, i) => [200, 100 + i * 20, i * 50])
    const again: [number, number, number][] = down.map(([x, y, t]) => [x + 300, y, t + 600])
    const stored = [down.map(([x, y, t]) => [x, y, t] as [number, number, number]), again.map(([x, y, t]) => [x, y + 400, t] as [number, number, number])]
    const w = strokeWork(stroke({ frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [down, again], space: 'doc', stored }] }))
    expect(w.frames[0].space).toBe('doc')
    expect(w.frames[0].lens).toEqual([w.frames[0].sruns![0].length, w.frames[0].sruns![1].length])
    expect(w.frames[0].points[0]).toEqual([200, 100, 0])
    // the probe answers with the scroll as it is then (900): the runs stay as they were taken
    w.frames[0].reply = admitReply({ scrollY: 900, hits: [] })
    const st = laserStepOf(w, 1, clean)
    expect(st.frames[0].runs![0][0]).toEqual([200, 100, 0])
    expect(st.frames[0].runs![0].at(-1)).toEqual([200, 300, 500])
    expect(st.frames[0].runs![1][0]).toEqual([500, 500, 600])
    expect(st.frames[0].box).toMatchObject({ y: 100, h: 600 })
    // a drawing's scene points as its camera placed them then - whatever its probe sends back
    const d = strokeWork(stroke({ frames: [{ key: 'n_flow', frame: 'sketches/flow', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [down], space: 'scene', stored: [down.map(([x, y, t]) => [x / 2 - 40, y / 2, t] as [number, number, number])] }] }))
    d.frames[0].reply = admitReply({ scrollY: 0, hits: [], scene: d.frames[0].points.map(([x, y, t]) => [x + 999, y, t]) })
    const sd = laserStepOf(d, 1, clean)
    expect(sd.frames[0].runs).toBeUndefined()
    expect(sd.frames[0].scene![0][0]).toEqual([60, 50, 0])
    expect(strokeAskOf(d.frames[0], sd, true)!.runs[0][0]).toEqual([60, 50, 0])
    // a frame that kept no stored points (it could not say at its first point): placed by its probe's answer, as before
    const old = strokeWork(stroke({ frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [down] }] }))
    old.frames[0].reply = admitReply({ scrollY: 900, hits: [] })
    expect(laserStepOf(old, 1, clean).frames[0].runs![0][0]).toEqual([200, 1000, 0])
  })

  it('a frame scrolled sideways (Codex r5): its runs, its marks\' boxes and its dwells move across by its scrollX as well as down by its scrollY', () => {
    const still: [number, number, number][] = [[100, 100, 0], [140, 100, 30], [141, 101, 80], [141, 100, 500], [200, 100, 540], [260, 100, 580]]
    const w = strokeWork(stroke({ screen: still, frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [still] }] }))
    w.frames[0].reply = admitReply({ scrollX: 800, scrollY: 50, hits: [{ rel: 'crossed', cover: 1, ms: 500, bundle: { el: { semantics: { tag: 'button' } }, rect: { x: 100, y: 80, w: 200, h: 40 } } }] })
    expect(w.frames[0].reply.scrollX).toBe(800)
    const st = laserStepOf(w, 1, clean)
    expect(st.frames[0].runs![0][0]).toEqual([900, 150, 0])
    expect(st.over[0].bundle!.rect).toEqual({ x: 900, y: 130, w: 200, h: 40 })
    expect(st.dwell).toEqual([{ x: 940, y: 150, ms: 510, frame: 'app/pay' }])
    expect(strokeAskOf(w.frames[0], st, false)!.marks[0].rect).toEqual({ x: 900, y: 130, w: 200, h: 40 })
    // a reply without scrollX (an older frame) moves nothing across
    expect(admitReply({ scrollY: 0, hits: [] }).scrollX).toBe(0)
  })

  it('a crossed element keeps where the stroke met it (`pos`, from its probe\'s `along`) in the runs\' space, and its picture ask carries it (Codex r6)', () => {
    // two runs on a code frame scrolled (800, 50): straight segments, so the points stay as given
    const r1: [number, number, number][] = [[0, 0, 0], [100, 0, 100]], r2: [number, number, number][] = [[300, 0, 200], [300, 500, 700]]
    const w = strokeWork(stroke({ screen: [...r1, ...r2], frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [r1, r2] }] }))
    expect(w.frames[0].points).toHaveLength(4)
    // met 0.6 of the way down the second run (index 2 + 0.6); an enclosed one's along is not taken; one past the points is refused
    w.frames[0].reply = admitReply({ scrollX: 800, scrollY: 50, hits: [{ rel: 'crossed', cover: 0.1, ms: 50, along: 2.6, bundle: { el: { semantics: { tag: 'svg' } }, rect: { x: 100, y: 100, w: 300, h: 300 } } },
      { rel: 'enclosed', cover: 1, ms: 9, along: 1, bundle: { el: { semantics: { tag: 'p' } } } }, { rel: 'crossed', cover: 0.1, ms: 1, along: 999, bundle: { el: { semantics: { tag: 'i' } } } }] })
    const st = laserStepOf(w, 1, clean)
    const svg = st.over.find((o) => o.bundle?.tag === 'svg')!
    expect(svg.pos).toEqual({ x: 1100, y: 350 })
    expect(st.over.find((o) => o.bundle?.tag === 'p')!.pos).toBeUndefined()
    expect(st.over.find((o) => o.bundle?.tag === 'i')!.pos).toBeUndefined()
    expect(strokeAskOf(w.frames[0], st, false)!.marks.find((m) => m.n === svg.mark)).toEqual({ n: svg.mark, rect: { x: 900, y: 150, w: 300, h: 300 }, crossed: true, pos: { x: 1100, y: 350 } })
    // the path dropped (the overflow rule): the point stays
    dropPath(w)
    expect(laserStepOf(w, 1, clean).over.find((o) => o.bundle?.tag === 'svg')!.pos).toEqual({ x: 1100, y: 350 })
    // a drawing: in its scene units (its probe's scene points, here half the viewport's)
    const d = strokeWork(stroke({ frames: [{ key: 'n_flow', frame: 'sketches/flow', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [r2] }] }))
    d.frames[0].reply = admitReply({ scrollY: 0, scene: d.frames[0].points.map(([x, y, t]) => [x / 2, y / 2, t]), hits: [{ rel: 'crossed', cover: 0.1, ms: 50, along: 0.6, draw: { id: 'arrow-1', type: 'arrow' } }] })
    const sd = laserStepOf(d, 1, clean)
    expect(sd.over[0].pos).toEqual({ x: 150, y: 150 })
    expect(strokeAskOf(d.frames[0], sd, true)!.marks).toEqual([{ n: 1, id: 'arrow-1', crossed: true, pos: { x: 150, y: 150 } }])
    // no along (a probe that dropped a point): no pos - the picture finds the crossing along the runs
    d.frames[0].reply = admitReply({ scrollY: 0, scene: d.frames[0].points, hits: [{ rel: 'crossed', cover: 0.1, ms: 50, draw: { id: 'arrow-1', type: 'arrow' } }] })
    expect(laserStepOf(d, 1, clean).over[0].pos).toBeUndefined()
  })

  it('a dwell is placed in the frame it was over (document px), else on the canvas', () => {
    const still: [number, number, number][] = [[100, 100, 0], [140, 100, 30], [141, 101, 80], [141, 100, 500], [200, 100, 540], [260, 100, 580]]
    const w = strokeWork(stroke({ screen: still, world: still.map(([x, y, t]) => [x + 1000, y, t]), frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [still.map(([x, y, t]) => [x - 50, y - 50, t])] }] }))
    w.frames[0].reply = admitReply({ scrollY: 100, hits: [] })
    expect(laserStepOf(w, 1, clean).dwell).toEqual([{ x: 90, y: 150, ms: 510, frame: 'app/pay' }])
    // kept at the event: where it was then, not where the probe's scroll puts it
    const kept = strokeWork(stroke({ screen: still, world: still.map(([x, y, t]) => [x + 1000, y, t]), frames: [{ key: 'n_pay', frame: 'app/pay', rect: { x: 0, y: 0, w: 1, h: 1 }, scale: 1, runs: [still.map(([x, y, t]) => [x - 50, y - 50, t])], space: 'doc', stored: [still.map(([x, y, t]) => [x - 50, y + 150, t])] }] }))
    kept.frames[0].reply = admitReply({ scrollY: 900, hits: [] })
    expect(laserStepOf(kept, 1, clean).dwell).toEqual([{ x: 90, y: 250, ms: 510, frame: 'app/pay' }])
    const off = strokeWork(stroke({ screen: still, world: still.map(([x, y, t]) => [x + 1000, y, t]), frames: [] }))
    expect(laserStepOf(off, 1, clean).dwell).toEqual([{ x: 1140, y: 100, ms: 510 }])
  })

  it('the overflow rules: runs thinned to 8 points, then the path dropped - marks, box and words stay', () => {
    const w = strokeWork(stroke())
    w.frames[0].reply = admitReply({ scrollY: 0, hits: [{ rel: 'enclosed', cover: 1, ms: 1, bundle: { el: { semantics: { tag: 'button' } } } }] })
    w.said = 'bigger'
    thin(w)
    const t = laserStepOf(w, 1, clean)
    expect(t.frames[0].runs![0].length).toBeLessThanOrEqual(8)
    expect(t.world!.length).toBeLessThanOrEqual(8)
    dropPath(w)
    const d = laserStepOf(w, 1, clean)
    expect(d.frames[0].runs).toBeUndefined()
    expect(d.world).toBeUndefined()
    expect(d.frames[0].box).toEqual(t.frames[0].box)
    expect(d.over).toHaveLength(1)
    expect(d.said).toBe('bigger')
  })
})

describe('the frame\'s DOM probe geometry (spec 40 5b)', () => {
  it('a loop closes, a line does not; samples every 14 px with their time weights; a box\'s share inside a loop', () => {
    const pts = normPoints(loop(200, 200, 100))
    expect(pathFacts(pts).closed).toBe(true)
    expect(pathFacts(normPoints([[0, 0, 0], [300, 0, 300]])).closed).toBe(false)
    const s = samplePath(normPoints([[0, 0, 0], [70, 0, 100]]))
    expect(s.length).toBe(6)
    expect(s.reduce((a, x) => a + x.dt, 0)).toBeCloseTo(100)
    expect(enclosedShare({ x: 160, y: 180, w: 80, h: 40 }, pts)).toBe(1)
    expect(enclosedShare({ x: 280, y: 180, w: 80, h: 40 }, pts)).toBeLessThan(0.6)
    expect(normPoints(Array.from({ length: 100 }, (_, i) => [i, i, i])).length).toBe(64)
  })
})
