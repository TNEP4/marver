/**
 * Spec 40 5b - a laser stroke's pure half (shared/laser-path.ts): the path simplified to 32 points or fewer with its
 * times, the dwells ("this spot"), the shape it reads as from cheap features (circle, arrow, underline, cross, line,
 * scribble - and scribble below 0.5), and the words said around it.
 */
import { describe, expect, it } from 'vitest'
import { boxOf, dwellsOf, featuresOf, rdp, resample, saidBetween, shapeOf, simplifyRun, type LaserPoint } from '../src/shared/laser-path.ts'

/** a hand-drawn loop: `n` points over `ms`, a small gap between its ends, a little wobble */
const loop = (cx: number, cy: number, rx: number, ry: number, o: { n?: number; ms?: number; gap?: number; laps?: number } = {}): LaserPoint[] => {
  const n = o.n ?? 60, ms = o.ms ?? 900, gap = o.gap ?? 0.06, laps = o.laps ?? 1
  return Array.from({ length: n }, (_, i) => {
    const a = (i / (n - 1)) * Math.PI * 2 * laps * (1 - gap)
    const wob = 1 + 0.04 * Math.sin(i * 1.7)
    return [cx + rx * wob * Math.cos(a), cy + ry * wob * Math.sin(a), (i / (n - 1)) * ms] as LaserPoint
  })
}
/** a polyline through corners, `per` points per segment, `ms` overall */
const poly = (corners: [number, number][], per = 12, ms = 600): LaserPoint[] => {
  const out: LaserPoint[] = []
  const total = (corners.length - 1) * per
  for (let s = 0; s < corners.length - 1; s++) for (let i = 0; i < per; i++) {
    const f = i / per, [ax, ay] = corners[s], [bx, by] = corners[s + 1]
    out.push([ax + (bx - ax) * f, ay + (by - ay) * f, ((s * per + i) / total) * ms])
  }
  const [lx, ly] = corners[corners.length - 1]
  out.push([lx, ly, ms])
  return out
}

describe('the path (spec 40 5b)', () => {
  it('RDP keeps the corners and drops what lies on a straight run', () => {
    const p = poly([[0, 0], [100, 0], [100, 100]], 20)
    const s = rdp(p, 1.5)
    expect(s.map(([x, y]) => [Math.round(x), Math.round(y)])).toEqual([[0, 0], [100, 0], [100, 100]])
  })
  it('a long run comes out at 32 points or fewer, first and last kept, times kept and rising', () => {
    const p = loop(200, 200, 120, 80, { n: 400, ms: 1500 })
    const s = simplifyRun(p, 32)
    expect(s.length).toBeLessThanOrEqual(32)
    expect(s.length).toBeGreaterThan(8)
    expect(s[0][2]).toBe(0)
    expect(s.at(-1)![2]).toBe(1500)
    for (let i = 1; i < s.length; i++) expect(s[i][2]).toBeGreaterThanOrEqual(s[i - 1][2])
    // a tenth of a pixel, whole ms
    for (const [x, y, t] of s) { expect(x * 10).toBe(Math.round(x * 10)); expect(y * 10).toBe(Math.round(y * 10)); expect(Number.isInteger(t)).toBe(true) }
  })
  it('resampling spreads points by length and interpolates their times', () => {
    const p: LaserPoint[] = [[0, 0, 0], [10, 0, 100], [20, 0, 200], [30, 0, 300], [40, 0, 400]]
    expect(resample(p, 3)).toEqual([[0, 0, 0], [20, 0, 200], [40, 0, 400]])
  })
  it('the box of the points', () => {
    expect(boxOf([[10, 20, 0], [40, 5, 1], [25, 60, 2]])).toEqual({ x: 10, y: 5, w: 30, h: 55 })
    expect(boxOf([])).toBeNull()
  })
})

describe('dwell (spec 40 5b)', () => {
  it('250 ms or more within 6 px is a dwell, with its centre and length', () => {
    const p: LaserPoint[] = [[0, 0, 0], [20, 0, 40], [40, 0, 80], [41, 1, 120], [42, 0, 300], [41, 2, 400], [80, 0, 440], [120, 0, 480]]
    const d = dwellsOf(p)
    expect(d).toHaveLength(1)
    expect(d[0].ms).toBe(360)       // from 80 until it left at 440
    expect(d[0].x).toBeCloseTo(41, 0)
    expect(d[0].t).toBe(80)
  })
  it('a steady stroke has none; a short pause is not one', () => {
    expect(dwellsOf(poly([[0, 0], [300, 0]], 30, 600))).toEqual([])
    expect(dwellsOf([[0, 0, 0], [1, 0, 100], [30, 0, 200]])).toEqual([])
  })
  it('8 at most, the longest kept, in time order', () => {
    const p: LaserPoint[] = []
    let t = 0
    for (let k = 0; k < 12; k++) { p.push([k * 50, 0, t]); t += 260 + k * 10; p.push([k * 50 + 1, 0, t]); t += 20 }
    const d = dwellsOf(p)
    expect(d).toHaveLength(8)
    expect(d.map((x) => x.t)).toEqual([...d.map((x) => x.t)].sort((a, b) => a - b))
    expect(Math.min(...d.map((x) => x.ms))).toBeGreaterThanOrEqual(300)   // the four shortest went
  })
})

describe('the shape (spec 40 5b)', () => {
  it('a loop is a circle - a wobbly ellipse, a second lap, either direction', () => {
    expect(shapeOf(loop(200, 200, 90, 40))).toMatchObject({ kind: 'circle' })
    expect(shapeOf(loop(200, 200, 90, 40)).conf).toBeGreaterThan(0.7)
    expect(shapeOf(loop(200, 200, 60, 60, { laps: 1.8, n: 120 })).kind).toBe('circle')
    expect(shapeOf(loop(200, 200, 60, 60).reverse().map(([x, y], i, a) => [x, y, (i / (a.length - 1)) * 900] as LaserPoint)).kind).toBe('circle')
  })
  it('a straight stroke is a line; ending on an element, an arrow; just under one, an underline', () => {
    const l = poly([[100, 200], [400, 210]], 30)
    expect(shapeOf(l)).toMatchObject({ kind: 'line' })
    expect(shapeOf(l, 'pointed-at').kind).toBe('arrow')
    expect(shapeOf(l, 'under')).toMatchObject({ kind: 'underline' })
    expect(shapeOf(l, 'under').conf).toBeGreaterThan(0.85)
  })
  it('a straight body with a hook at its end is an arrow', () => {
    const a = poly([[100, 300], [400, 300], [370, 280]], 20)
    expect(featuresOf(a).hook).toBe(true)
    expect(shapeOf(a).kind).toBe('arrow')
    // a two-wing head: tip, back up-left, again to the tip, down-left
    const b = poly([[100, 300], [400, 300], [375, 282], [400, 300], [375, 318]], 20)
    expect(shapeOf(b).kind).toBe('arrow')
  })
  it('an X drawn in one go is a cross', () => {
    const x = poly([[100, 100], [200, 200], [200, 100], [100, 200]], 20)
    expect(featuresOf(x).cross).toBe(true)
    expect(shapeOf(x).kind).toBe('cross')
  })
  it('a zigzag over something is a scribble; a tap has no shape', () => {
    const z = poly([[100, 100], [140, 140], [180, 100], [220, 140], [260, 100], [300, 140], [340, 100], [380, 140], [420, 100], [460, 140]], 6)
    expect(shapeOf(z).kind).toBe('scribble')
    expect(shapeOf([[10, 10, 0], [12, 11, 40]])).toEqual({ kind: 'scribble', conf: 0 })
  })
  it('a confidence is between 0 and 1, to two places', () => {
    for (const p of [loop(0, 0, 50, 50), poly([[0, 0], [100, 0]]), poly([[0, 0], [50, 50], [50, 0], [0, 50]])]) {
      const s = shapeOf(p)
      expect(s.conf).toBeGreaterThanOrEqual(0)
      expect(s.conf).toBeLessThanOrEqual(1)
      expect(s.conf * 100).toBe(Math.round(s.conf * 100))
    }
  })
})

describe('what was said (spec 40 10.12)', () => {
  it('the words in the window, in time order, joined; capped', () => {
    const w = [{ w: 'bigger', at: 1500 }, { w: 'make', at: 1000 }, { w: 'this', at: 1200 }, { w: 'later', at: 9000 }, { w: 'before', at: 100 }]
    expect(saidBetween(w, 900, 2000)).toBe('make this bigger')
    expect(saidBetween(w, 0, 0)).toBe('')
    expect(saidBetween([{ w: 'a'.repeat(3000), at: 1 }], 0, 2).length).toBe(2000)
  })
})
