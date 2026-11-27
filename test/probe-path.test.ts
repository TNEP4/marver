/**
 * Spec 40 10.6 - a drawing's path probe (`probePath`): what a laser stroke went over, exact from the element boxes -
 * hits along the path, a closed loop's enclosure of element boxes (60 % or more), cover and time; at most 4, ranked.
 * Driven here against a fake engine (scene = client px at zoom 1, or zoom 2) so the geometry is the test's own.
 */
import { describe, expect, it } from 'vitest'
import { enclosedShare, inPolygon, normPoints, probePath, type ProbeEngine } from '../src/client/draw-host/probe-path.ts'

type El = { id: string; type: string; x: number; y: number; w: number; h: number; label?: string; containerId?: string; isDeleted?: boolean }
const engine = (els: El[], zoom = 1, pan = 0): ProbeEngine => {
  const toScene = (cx: number, cy: number) => ({ x: cx / zoom - pan, y: cy / zoom })
  const live = () => els.filter((e) => !e.isDeleted && !(e.type === 'text' && e.containerId))
  return {
    toScene,
    toView: (x, y) => ({ x: (x + pan) * zoom, y: y * zoom }),
    elements: () => els,
    geo: (id) => { const e = els.find((x) => x.id === id); return e ? { type: e.type, x: e.x, y: e.y, w: e.w, h: e.h, angle: 0, label: e.label ?? '' } : null },
    // the topmost (last) element whose box holds the point; a label is its shape
    hit: (cx, cy) => {
      const p = toScene(cx, cy)
      const top = [...live()].reverse().find((e) => p.x >= e.x && p.x <= e.x + e.w && p.y >= e.y && p.y <= e.y + e.h)
      return top ? { id: top.id, type: top.type, label: top.label ?? '' } : null
    },
  }
}
/** a hand-drawn loop around a centre: `n` points over `ms`, a small gap left between its ends */
const loop = (cx: number, cy: number, rx: number, ry: number, n = 32, ms = 900, gap = 0.08) =>
  Array.from({ length: n }, (_, i) => { const a = (i / (n - 1)) * Math.PI * 2 * (1 - gap); return [cx + rx * Math.cos(a), cy + ry * Math.sin(a), (i / (n - 1)) * ms] as [number, number, number] })

const LOGIN: El = { id: 'rect-login', type: 'rectangle', x: 285, y: 304, w: 180, h: 84, label: 'Login' }
const LABEL: El = { id: 'txt-login', type: 'text', x: 340, y: 330, w: 70, h: 30, label: 'Login', containerId: 'rect-login' }
const CART: El = { id: 'rect-cart', type: 'rectangle', x: 80, y: 110, w: 150, h: 90, label: 'Cart' }
const ARROW: El = { id: 'arrow-1', type: 'arrow', x: 232, y: 150, w: 50, h: 10 }
const PAY: El = { id: 'rect-pay', type: 'rectangle', x: 530, y: 110, w: 150, h: 90, label: 'Pay' }

describe('probePath on a drawing (spec 40 10.6)', () => {
  it('a closed loop around an element encloses it - its label counts as its shape, never a hit of its own', () => {
    const r = probePath(engine([CART, LOGIN, LABEL, PAY]), loop(375, 346, 130, 70))
    expect(r.closed).toBe(true)
    expect(r.ms).toBe(900)
    expect(r.hits[0]).toMatchObject({ rel: 'enclosed', draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } })
    expect(r.hits[0].cover).toBeGreaterThanOrEqual(0.6)
    expect(r.hits.map((h) => h.draw.id)).not.toContain('txt-login')
    expect(r.hits.map((h) => h.draw.id)).not.toContain('rect-cart')
    // the path comes back in scene units with its times from the start
    expect(r.scene[0]).toEqual([505, 346, 0])
    expect(r.scene.length).toBe(32)
  })

  it('a loop holding less than 60 % of a box does not enclose it; it only crossed it', () => {
    // a loop around the left third of Login
    const r = probePath(engine([LOGIN]), loop(300, 346, 60, 60))
    expect(r.closed).toBe(true)
    const h = r.hits.find((x) => x.draw.id === 'rect-login')!
    expect(h.rel).toBe('crossed')
    expect(h.ms).toBeGreaterThan(0)
  })

  it('a loop around several: the smallest first, at most 4', () => {
    const els: El[] = [{ id: 'big', type: 'rectangle', x: 0, y: 0, w: 400, h: 300 },
      ...[0, 1, 2, 3, 4].map((i) => ({ id: `s${i}`, type: 'ellipse', x: 20 + i * 70, y: 100, w: 40 + i * 4, h: 40 }))]
    const r = probePath(engine(els), loop(200, 150, 260, 200, 48))
    expect(r.hits.length).toBe(4)
    expect(r.hits.every((h) => h.rel === 'enclosed')).toBe(true)
    expect(r.hits.map((h) => h.draw.id)).toEqual(['s0', 's1', 's2', 's3'])
  })

  it('an open stroke across elements crosses them, the longest dwell first, with the time spent and the share of samples on each', () => {
    // left to right through Cart, the arrow and on to Pay's left edge - slow over Cart, quick after
    const pts: [number, number, number][] = [[60, 155, 0], [150, 155, 800], [240, 155, 850], [560, 158, 1000]]
    const r = probePath(engine([CART, ARROW, PAY]), pts)
    expect(r.closed).toBe(false)
    expect(r.hits.map((h) => [h.draw.id, h.rel])).toEqual(expect.arrayContaining([['rect-cart', 'crossed'], ['arrow-1', 'crossed']]))
    const cart = r.hits.find((h) => h.draw.id === 'rect-cart')!
    expect(r.hits.filter((h) => h.rel === 'crossed')[0].draw.id).toBe('rect-cart')
    expect(cart.ms).toBeGreaterThan(500)   // about 660 ms over its box, counted per 14 px sample
    expect(cart.cover).toBeGreaterThan(0)
    expect(cart.cover).toBeLessThan(1)
    // its end sits on Pay: an arrow pointing at it
    expect(r.hits.find((h) => h.draw.id === 'rect-pay')?.rel).toBe('pointed-at')
  })

  it('an underline: flat, just below the element, along half its width or more', () => {
    const pts: [number, number, number][] = [[290, 400, 0], [380, 402, 200], [460, 399, 400]]
    const r = probePath(engine([LOGIN, PAY]), pts)
    expect(r.hits[0]).toMatchObject({ rel: 'under', draw: { id: 'rect-login' } })
    expect(r.hits[0].cover).toBeGreaterThan(0.8)
    expect(r.hits.map((h) => h.draw.id)).not.toContain('rect-pay')
  })

  it('a straight stroke that ends next to an element points at it', () => {
    const pts: [number, number, number][] = [[100, 500, 0], [250, 420, 150], [280, 400, 220]]
    const r = probePath(engine([LOGIN]), pts)
    expect(r.hits).toEqual([{ rel: 'pointed-at', cover: 1, ms: 0, draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } }])
  })

  it('a tap points at what is under it; the paper, nothing; no points, nothing', () => {
    expect(probePath(engine([LOGIN]), [[400, 350, 0], [402, 351, 90]]).hits).toEqual([{ rel: 'pointed-at', cover: 1, ms: 90, draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } }])
    expect(probePath(engine([LOGIN]), [[10, 10, 0]]).hits).toEqual([])
    expect(probePath(engine([LOGIN]), [])).toEqual({ hits: [], closed: false, ms: 0, scene: [] })
  })

  it('at zoom 2 the boxes are the drawing\'s own: the same loop on screen encloses the element at half the size', () => {
    const r = probePath(engine([LOGIN], 2), loop(375 * 2, 346 * 2, 130 * 2, 70 * 2))
    expect(r.hits[0]).toMatchObject({ rel: 'enclosed', draw: { id: 'rect-login' } })
    expect(r.scene[0][0]).toBeCloseTo(505, 0)
  })

  it('deleted elements are never hits; points arrive as [x, y, t] or {x, y, t}, only finite ones, times never going back', () => {
    const gone = { ...LOGIN, id: 'gone', isDeleted: true }
    expect(probePath(engine([gone]), loop(375, 346, 130, 70)).hits).toEqual([])
    expect(normPoints([[1, 2, 5], { x: 3, y: 4, t: 2 }, [NaN, 1, 1], { x: 5, y: 6 } as any])).toEqual([{ x: 1, y: 2, t: 5 }, { x: 3, y: 4, t: 5 }, { x: 5, y: 6, t: 5 }])
  })

  it('the geometry underneath: even-odd point in polygon, and a box\'s share inside a loop', () => {
    const sq = [{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 10, y: 10 }, { x: 0, y: 10 }]
    expect(inPolygon(5, 5, sq)).toBe(true)
    expect(inPolygon(15, 5, sq)).toBe(false)
    expect(enclosedShare({ x: 0, y: 0, w: 10, h: 10, angle: 0 }, sq)).toBe(1)
    expect(enclosedShare({ x: 4, y: 0, w: 10, h: 10, angle: 0 }, sq)).toBeCloseTo(0.6, 5)   // 3 of its 5 grid columns
  })
})

describe('a path in runs, and in scene units (code review r2 #4, #5)', () => {
  // two visits to the drawing, either side of Login: the pointer left between them (its time outside is not a path)
  const A: [number, number, number][] = [[200, 346, 0], [260, 346, 80]]
  const B: [number, number, number][] = [[490, 346, 900], [560, 346, 980]]
  it('each run is read on its own: nothing between two visits is crossed; joined, the gap ran over Login', () => {
    const joined = probePath(engine([LOGIN]), [...A, ...B])
    expect(joined.hits.map((h) => h.draw.id)).toContain('rect-login')
    const apart = probePath(engine([LOGIN]), [...A, ...B], { lens: [2, 2] })
    expect(apart.hits).toEqual([])
    expect(apart.scene).toHaveLength(4)
    // lens that do not add up: the path as one run
    expect(probePath(engine([LOGIN]), [...A, ...B], { lens: [3, 3] }).hits.map((h) => h.draw.id)).toContain('rect-login')
  })
  it('a loop in one run and a line in another: the loop still encloses, the line still points - ranked across the runs', () => {
    const r = probePath(engine([CART, LOGIN, PAY]), [...loop(375, 346, 130, 70), [560, 150, 1500], [660, 150, 1600]], { lens: [32, 2] })
    expect(r.closed).toBe(true)
    expect(r.hits[0]).toMatchObject({ rel: 'enclosed', draw: { id: 'rect-login' } })
    expect(r.hits.find((h) => h.draw.id === 'rect-pay')?.rel).toBe('pointed-at')
    expect(r.ms).toBe(900 + 100)
  })
  it('a crossed element says where the stroke first met it (`along`, an index into the points asked) - a diagonal arrow\'s and a rotated bar\'s, never their unrotated box\'s (Codex r6)', () => {
    // an arrow (100, 100) -> (400, 400) hit by its line (5 units either side); a 300 x 20 bar centred on (250, 550)
    // turned 45 degrees, hit by its turned box
    const els: El[] = [{ id: 'arrow-d', type: 'arrow', x: 100, y: 100, w: 300, h: 300 }, { id: 'bar', type: 'rectangle', x: 100, y: 540, w: 300, h: 20 }]
    const onBar = (x: number, y: number) => { const dx = x - 250, dy = y - 550, c = Math.SQRT1_2; const u = dx * c + dy * c, v = -dx * c + dy * c; return Math.abs(u) <= 150 && Math.abs(v) <= 10 }
    const eng: ProbeEngine = { ...engine(els), hit: (x, y) => (x >= 100 && x <= 400 && Math.abs(x - y) / Math.SQRT2 <= 5 ? { id: 'arrow-d', type: 'arrow', label: '' } : onBar(x, y) ? { id: 'bar', type: 'rectangle', label: '' } : null) }
    // down x 300: met at (300, 300) - 0.6 of the way from (300, 0) to (300, 500)
    const down = probePath(eng, [[300, 0, 0], [300, 500, 500]])
    const a = down.hits.find((h) => h.draw.id === 'arrow-d')!
    expect(a.rel).toBe('crossed')
    expect(Math.abs(a.along! * 500 - 300)).toBeLessThan(15)
    // along y 650 (right to left, so it points at nothing): the bar is met near (350, 650), its box (y 540..560) never
    const left = probePath(eng, [[600, 650, 0], [0, 650, 600]])
    const bar = left.hits.find((h) => h.draw.id === 'bar')!
    expect(bar.rel).toBe('crossed')
    expect(Math.abs(600 - bar.along! * 600 - 350)).toBeLessThan(20)
    // in a second run its index counts the first run's points; a probe that dropped a point sends none
    const two = probePath(eng, [[900, 900, 0], [950, 900, 50], [300, 0, 100], [300, 500, 600]], { lens: [2, 2] })
    expect(Math.abs((two.hits.find((h) => h.draw.id === 'arrow-d')!.along! - 2) * 500 - 300)).toBeLessThan(15)
    expect(probePath(eng, [[300, 0, 0], [NaN, 1, 1], [300, 500, 500]]).hits.find((h) => h.draw.id === 'arrow-d')!.along).toBeUndefined()
  })
  it('scene points are placed through the camera as it is now - a pan since the stroke changes nothing', () => {
    const scene = loop(375, 346, 130, 70)
    // the same scene loop, asked of a drawing panned 300 units since: still Login, and the scene kept as it was taken
    const r = probePath(engine([LOGIN], 1, 300), scene, { scene: true })
    expect(r.hits[0]).toMatchObject({ rel: 'enclosed', draw: { id: 'rect-login' } })
    expect(r.scene[0].slice(0, 2)).toEqual([Math.round(scene[0][0] * 10) / 10, Math.round(scene[0][1] * 10) / 10])
    // the same points read as client px of the panned drawing: somewhere else
    expect(probePath(engine([LOGIN], 1, 300), scene).hits).toEqual([])
  })
})
