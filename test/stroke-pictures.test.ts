import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkStroke, crossingOf, END_STROKES, endStrokeOf, drawingStrokePlan, fitCrop, fitStroke, markAnchor, MIN_CROP, PICTURES, pictureRoom, picturesAtCap, strokeCrop, strokeSvg, STROKE_MAX } from '../src/shared/stroke.ts'
import { addPicture, addPictureBytes, checkRecord, MAX_PICTURES, packetPictures, readingOrder } from '../src/server/jam/capture.ts'
import { buildPacket, goalText } from '../src/server/jam/packet.ts'
import { sessionBrief } from '../src/server/jam/session-brief.ts'
import { apiMiddleware } from '../src/server/api.ts'
import { ROUTE } from '../src/cli/name.ts'
import type { Brief, CaptureRecord, PacketMember, PacketPicture } from '../src/server/jam/types.ts'

/**
 * Stroke pictures (spec 40 5b, 10.14, 10.18), the parts that need no browser: the numeric overlay contract of
 * `jam/picture`'s `stroke` (checked, then fitted to the page the render laid out), the SVG the server injects, the crop a
 * stroke asks for, the picture budget (12 ordinary with 3 kept for the end, 6 stroke pictures, 18 in a record), how a
 * drawing sizes its own export, and the order the agent is told to open them in.
 */

describe('the overlay contract: checkStroke', () => {
  it('takes runs of [x, y] or [x, y, t] points, numbered marks on boxes and a crop - and drops the time and anything else', () => {
    const s = checkStroke({ runs: [[[10, 20, 0], [30, 40, 16]], [[50, 60]]], marks: [{ n: 1, rect: { x: 5, y: 6, w: 70, h: 30 }, extra: 1 }], crop: { x: 0, y: 0, w: 100, h: 80 }, other: true })
    expect(s).toEqual({ runs: [[[10, 20], [30, 40]], [[50, 60]]], marks: [{ n: 1, rect: { x: 5, y: 6, w: 70, h: 30 } }], crop: { x: 0, y: 0, w: 100, h: 80 } })
    // no crop: the whole frame (an end picture); no marks: none
    expect(checkStroke({ runs: [[[1, 2], [3, 4]]] })).toEqual({ runs: [[[1, 2], [3, 4]]], marks: [] })
  })

  it('refuses what is not finite, not numbered 1-999, a crop with no size, an empty stroke - each with why', () => {
    for (const bad of [
      null, [], 'x', { runs: 'no' }, { runs: [[[1, Number.NaN]]] }, { runs: [[[1, Infinity]]] }, { runs: [[['1', 2]]] }, { runs: [[[1, 2, 3, 4]]] }, { runs: [[[1e9, 2]]] },
      { runs: [[[1, 2]]], marks: [{ n: 0, rect: { x: 0, y: 0, w: 1, h: 1 } }] }, { runs: [[[1, 2]]], marks: [{ n: 1000, rect: { x: 0, y: 0, w: 1, h: 1 } }] },
      { runs: [[[1, 2]]], marks: [{ n: 1.5, rect: { x: 0, y: 0, w: 1, h: 1 } }] }, { runs: [[[1, 2]]], marks: [{ n: 1, rect: { x: 0, y: 0, w: -1, h: 1 } }] }, { runs: [[[1, 2]]], marks: [{ n: 1 }] },
      { runs: [[[1, 2]]], crop: { x: 0, y: 0, w: 0, h: 10 } }, { runs: [[[1, 2]]], crop: { x: 0, y: 0, w: 'a', h: 10 } },
      { runs: [] }, { runs: [[]] }, { runs: Array.from({ length: STROKE_MAX.runs + 1 }, () => [[1, 2]]) },
    ]) expect(typeof checkStroke(bad), JSON.stringify(bad)?.slice(0, 80)).toBe('string')
  })

  it('starts: the runs that begin each stroke (as the page numbered them, empty runs dropped); out of range refused', () => {
    expect(checkStroke({ runs: [[[1, 2]], [], [[3, 4]], [[5, 6]]], starts: [0, 2, 3] })).toMatchObject({ runs: [[[1, 2]], [[3, 4]], [[5, 6]]], starts: [0, 1, 2] })
    expect(typeof checkStroke({ runs: [[[1, 2]]], starts: [1] })).toBe('string')
    expect(typeof checkStroke({ runs: [[[1, 2]]], starts: ['0'] })).toBe('string')
  })

  it('a long run is thinned to 64 points, its first and last kept; a huge overlay to its total', () => {
    const long = Array.from({ length: 500 }, (_, i) => [i, i * 2])
    const s = checkStroke({ runs: [long] }) as any
    expect(s.runs[0]).toHaveLength(STROKE_MAX.points)
    expect(s.runs[0][0]).toEqual([0, 0]); expect(s.runs[0][63]).toEqual([499, 998])
    const many = checkStroke({ runs: Array.from({ length: 256 }, () => Array.from({ length: 64 }, (_, i) => [i, i])) }) as any
    expect(many.runs.reduce((n: number, r: unknown[]) => n + r.length, 0)).toBeLessThanOrEqual(STROKE_MAX.total)
  })
})

describe('fitted to the page: the crop at least 480 px, inside the page, the whole frame where it is smaller', () => {
  it('a small stroke box grows to 480 x 480 around its centre', () => {
    expect(fitCrop({ x: 300, y: 300, w: 100, h: 50 }, { w: 1280, h: 2000 })).toEqual({ x: 110, y: 85, w: MIN_CROP, h: MIN_CROP })
  })
  it('near an edge it is moved inside the page, never cut', () => {
    expect(fitCrop({ x: -40, y: 1900, w: 100, h: 200 }, { w: 1280, h: 2000 })).toEqual({ x: 0, y: 1520, w: 480, h: 480 })
    expect(fitCrop({ x: 1200, y: 10, w: 300, h: 100 }, { w: 1280, h: 900 })).toEqual({ x: 800, y: 0, w: 480, h: 480 })
  })
  it('a big box keeps its size (to the page); a page side under 480 is taken whole', () => {
    expect(fitCrop({ x: 100, y: 100, w: 900, h: 600 }, { w: 1280, h: 2000 })).toEqual({ x: 100, y: 100, w: 900, h: 600 })
    expect(fitCrop({ x: 0, y: 0, w: 3000, h: 100 }, { w: 1280, h: 2000 })).toMatchObject({ x: 0, w: 1280 })
    expect(fitCrop({ x: 50, y: 50, w: 20, h: 20 }, { w: 390, h: 300 })).toEqual({ x: 0, y: 0, w: 390, h: 300 })
    expect(fitCrop(undefined, { w: 390, h: 300 })).toBeNull()
  })
  it('points and marks are clamped to the page', () => {
    const f = fitStroke({ runs: [[[-10, 5], [2000, 3000]]], marks: [{ n: 1, rect: { x: 1200, y: -5, w: 400, h: 50 } }] }, { w: 1280, h: 900 })
    expect(f.runs).toEqual([[[0, 5], [1280, 900]]])
    expect(f.marks[0].rect).toEqual({ x: 1200, y: 0, w: 80, h: 50 })
  })
})

describe('the SVG the server injects', () => {
  const svg = strokeSvg({ runs: [[[10, 10], [100, 10], [100, 100]]], marks: [{ n: 1, rect: { x: 40, y: 40, w: 50, h: 30 } }, { n: 2, rect: { x: 300, y: 300, w: 0, h: 0 } }] }, { w: 400, h: 400 })
  it('the red run 4 px wide, a start dot, an arrowhead, each mark boxed and numbered', () => {
    expect(svg).toMatch(/^<svg [^>]*data-mv-stroke/)
    expect(svg).toContain('<polyline points="10,10 100,10 100,100" fill="none" stroke="red" stroke-width="4"')
    expect(svg).toContain('<circle cx="10" cy="10" r="6" fill="red"')
    // the arrowhead points down, the way the run last went: its tip past (100, 100)
    expect(svg).toMatch(/<path d="M100 103L/)
    expect(svg).toContain('<rect x="40" y="40" width="50" height="30" fill="none" stroke="red"')
    expect(svg).toMatch(/<text x="40" y="40"[^>]*>1<\/text>/)
    // a point mark (no box): its label just above and left of it, no box drawn
    expect(svg).toMatch(/<text x="287" y="287"[^>]*>2<\/text>/)
    expect(svg.match(/<rect /g)).toHaveLength(1)
    expect(svg).toContain('pointer-events:none')
  })
  it('several strokes (an end picture): each its own start dot and arrowhead', () => {
    const two = strokeSvg({ runs: [[[0, 0], [50, 0]], [[60, 0], [100, 0]], [[0, 200], [100, 200]]], marks: [], starts: [0, 2] }, { w: 400, h: 400 })
    expect(two.match(/r="6"/g)).toHaveLength(2)
    expect(two.match(/<path /g)).toHaveLength(2)
    expect(two).toContain('<circle cx="0" cy="0" r="6"'); expect(two).toContain('<circle cx="0" cy="200" r="6"')
    expect(two).toMatch(/<path d="M103 0L/); expect(two).toMatch(/<path d="M103 200L/)
    // one stroke of two runs (it left the frame and came back): one dot, one arrowhead at the second run's end
    const one = strokeSvg({ runs: [[[0, 0], [50, 0]], [[60, 0], [100, 0]]], marks: [] }, { w: 400, h: 400 })
    expect(one.match(/r="6"/g)).toHaveLength(1); expect(one.match(/<path /g)).toHaveLength(1)
  })
})

describe('a crossed element\'s number where the stroke crosses it (the 0.40 real-agent trial)', () => {
  // a stroke down x 200 from y 0 to 300; an arrow it crossed (a flat box along y 150, x 50..350), a box it enclosed
  const runs: [number, number][][] = [[[200, 0], [200, 300]]]
  const arrow = { x: 50, y: 150, w: 300, h: 0 }, box = { x: 150, y: 100, w: 100, h: 100 }
  it('where the stroke meets the box - the first point inside it, else the nearest; none without points', () => {
    expect(crossingOf(runs, arrow)).toEqual([200, 148])
    expect(crossingOf(runs, box)).toEqual([200, 100])
    // never inside: the point of the stroke nearest the box
    expect(crossingOf([[[0, 0], [0, 40]]], { x: 100, y: 20, w: 10, h: 10 })).toEqual([0, 20])
    expect(crossingOf([], box)).toBeNull()
  })
  it('the number just above and left of the crossing; an enclosed one on its corner, a point mark beside its point', () => {
    expect(markAnchor({ n: 2, rect: arrow, crossed: true }, runs)).toEqual({ x: 187, y: 135 })
    expect(markAnchor({ n: 1, rect: box }, runs)).toEqual({ x: 150, y: 100 })
    expect(markAnchor({ n: 3, rect: { x: 300, y: 300, w: 0, h: 0 } }, runs)).toEqual({ x: 287, y: 287 })
    // a drawing's export, at 2 output px a unit: the same place, the offsets in output px
    expect(markAnchor({ n: 2, rect: arrow, crossed: true }, runs, 2)).toEqual({ x: 193.5, y: 143.5 })
  })
  it('the server\'s overlay draws it there, and the contract keeps `crossed` (true only)', () => {
    const svg = strokeSvg({ runs, marks: [{ n: 1, rect: box }, { n: 2, rect: arrow, crossed: true }] }, { w: 400, h: 400 })
    expect(svg).toMatch(/<text x="150" y="100"[^>]*>1<\/text>/)
    expect(svg).toMatch(/<text x="187" y="135"[^>]*>2<\/text>/)
    const ok = checkStroke({ runs, marks: [{ n: 1, rect: box, crossed: 'yes' }, { n: 2, rect: arrow, crossed: true }] }) as { marks: unknown[] }
    expect(ok.marks).toEqual([{ n: 1, rect: box }, { n: 2, rect: arrow, crossed: true }])
    expect(fitStroke(ok as never, { w: 400, h: 400 }).marks[1]).toEqual({ n: 2, rect: arrow, crossed: true })
  })
})

describe('a crossed element\'s number where its path probe found the stroke met it (Codex r6: diagonal arrows)', () => {
  // an arrow (100, 100) -> (400, 400): its box is mostly paper; a stroke down x 300 meets it at (300, 300)
  const down: [number, number][][] = [[[300, 0], [300, 500]]]
  const arrow = { x: 100, y: 100, w: 300, h: 300 }
  it('a diagonal arrow: at the point it was met, never where the stroke entered the box (that read as a neighbour marked)', () => {
    // without the point: the stroke's entry into the box - (300, 100), up by the arrow's top edge, 200 px from it
    expect(markAnchor({ n: 1, rect: arrow, crossed: true }, down)).toEqual({ x: 287, y: 87 })
    expect(markAnchor({ n: 1, rect: arrow, crossed: true, pos: { x: 300, y: 300 } }, down)).toEqual({ x: 287, y: 287 })
    // at 2 output px a unit: the offsets in output px
    expect(markAnchor({ n: 1, rect: arrow, crossed: true, pos: { x: 300, y: 300 } }, down, 2)).toEqual({ x: 293.5, y: 293.5 })
    // only a crossed one: an enclosed one stays on its corner
    expect(markAnchor({ n: 1, rect: arrow, pos: { x: 300, y: 300 } }, down)).toEqual({ x: 100, y: 100 })
  })
  it('a rotated bar: its unrotated box never meets the stroke - at the point it was met, not the nearest end of the box', () => {
    // 300 x 20 centred on (250, 300), turned 45 degrees: a stroke along y 400 meets it at (350, 400)
    const bar = { x: 100, y: 290, w: 300, h: 20 }
    const across: [number, number][][] = [[[0, 400], [500, 400]]]
    expect(markAnchor({ n: 2, rect: bar, crossed: true }, across)).toEqual({ x: 87, y: 387 })
    expect(markAnchor({ n: 2, rect: bar, crossed: true, pos: { x: 350, y: 400 } }, across)).toEqual({ x: 337, y: 387 })
  })
  it('the contract keeps a crossed mark\'s finite pos (else drops it), clamps it to the page, and the server draws the number there', () => {
    const ok = checkStroke({ runs: down, marks: [{ n: 1, rect: arrow, crossed: true, pos: { x: 300, y: 300 } }, { n: 2, rect: arrow, crossed: true, pos: { x: 'a', y: 1 } }, { n: 3, rect: arrow, pos: { x: 1, y: 1 } }] }) as { marks: unknown[] }
    expect(ok.marks).toEqual([{ n: 1, rect: arrow, crossed: true, pos: { x: 300, y: 300 } }, { n: 2, rect: arrow, crossed: true }, { n: 3, rect: arrow }])
    expect(fitStroke({ runs: down, marks: [{ n: 1, rect: arrow, crossed: true, pos: { x: 900, y: -5 } }] }, { w: 400, h: 400 }).marks[0].pos).toEqual({ x: 400, y: 0 })
    const svg = strokeSvg({ runs: down, marks: [{ n: 1, rect: arrow, crossed: true, pos: { x: 300, y: 300 } }] }, { w: 500, h: 500 })
    expect(svg).toMatch(/<text x="287" y="287"[^>]*>1<\/text>/)
  })
})

describe('an end picture\'s strokes fit one overlay (code review r2 #7)', () => {
  // 200 strokes on one frame (the most a capture keeps), 4 runs each: 800 runs and 200 numbers - past the contract
  const noted = Array.from({ length: 200 }, (_, i) => ({ frame: 'app/pay', n: i + 1, runs: Array.from({ length: 4 }, (_, k) => [[i, k * 10], [i + 5, k * 10 + 5]] as [number, number][]) }))
  it('the 64 newest strokes, each with its 4 runs, numbered by their own n (past 99) - and how many older ones it leaves off', () => {
    const e = endStrokeOf([...noted, { frame: 'app/cart', n: 201, runs: [[[0, 0], [1, 1]]] }], 'app/pay')!
    expect(e.left).toBe(136)
    expect(e.runs).toHaveLength(END_STROKES.strokes * END_STROKES.runs)
    expect(e.starts).toHaveLength(64)
    expect(e.marks.map((m) => m.n)).toEqual(Array.from({ length: 64 }, (_, i) => 137 + i))
    const ok = checkStroke(e)
    expect(typeof ok, String(ok)).toBe('object')
    expect((ok as { marks: unknown[] }).marks).toHaveLength(64)
    // every stroke as it was noted is more than one overlay holds: the contract refuses it
    expect(typeof checkStroke({ runs: noted.flatMap((x) => x.runs), marks: noted.map((x) => ({ n: x.n, rect: { x: 0, y: 0, w: 0, h: 0 } })) })).toBe('string')
    // a stroke with more runs than a step keeps: its first 4
    expect(endStrokeOf([{ frame: 'f', n: 1, runs: Array.from({ length: 9 }, () => [[0, 0], [1, 1]] as [number, number][]) }], 'f')!.runs).toHaveLength(4)
    expect(endStrokeOf(noted, 'other')).toBeUndefined()
  })
  it('a number past 99 is a pill as wide as its three digits', () => {
    const svg = strokeSvg({ runs: [[[100, 100], [200, 100]]], marks: [{ n: 200, rect: { x: 100, y: 100, w: 0, h: 0 } }, { n: 7, rect: { x: 300, y: 300, w: 0, h: 0 } }] }, { w: 400, h: 400 })
    expect(svg).toMatch(/<rect x="[\d.]+" y="[\d.]+" width="30.2" height="20" rx="10"/)
    expect(svg).toContain('>200</text>')
    expect(svg).toContain('r="10"')
  })
})

describe('the crop a stroke asks for, and a drawing\'s own export', () => {
  it('the stroke\'s box (and its marks\') plus 25 %', () => {
    expect(strokeCrop([[[100, 100], [300, 200]]])).toEqual({ x: 75, y: 87.5, w: 250, h: 125 })
    expect(strokeCrop([[[100, 100], [300, 200]]], [{ rect: { x: 0, y: 100, w: 20, h: 20 } }])).toEqual({ x: -37.5, y: 87.5, w: 375, h: 125 })
    expect(strokeCrop([])).toBeNull()
    // a flat stroke (an underline) still has a box: a pixel high, the crop's minimum does the rest
    expect(strokeCrop([[[100, 300], [500, 300]]])).toEqual({ x: 50, y: 299.5, w: 500, h: 1 })
  })
  it('a drawing exports at the zoom it was seen at (0.5-2), its crop 480 output px or more, within 2048 px', () => {
    expect(drawingStrokePlan({ x: 0, y: 0, w: 100, h: 100 }, 1, null)).toEqual({ crop: { x: -190, y: -190, w: 480, h: 480 }, scale: 1 })
    // zoomed in 2x: the same 480 px is 240 units
    expect(drawingStrokePlan({ x: 0, y: 0, w: 100, h: 100 }, 2, null)).toEqual({ crop: { x: -70, y: -70, w: 240, h: 240 }, scale: 2 })
    expect(drawingStrokePlan({ x: 0, y: 0, w: 100, h: 100 }, 9, null).scale).toBe(2)
    expect(drawingStrokePlan({ x: 0, y: 0, w: 4000, h: 100 }, 1, null).scale).toBeCloseTo(2048 / 4000)
    // no crop: the whole drawing, within the bound
    expect(drawingStrokePlan(undefined, 1, { x: 0, y: 0, w: 3000, h: 1000 }).scale).toBeCloseTo(2048 / 3048)
    expect(drawingStrokePlan(undefined, 1, { x: 0, y: 0, w: 600, h: 400 })).toEqual({ scale: 1 })
  })
})

describe('the picture budget (10.14, 10.18)', () => {
  it('picks and I stop once 9 ordinary pictures are used - the last 3 are the end\'s', () => {
    expect(pictureRoom('key', { ordinary: 8, stroke: 0 })).toBe(true)
    expect(pictureRoom('key', { ordinary: 9, stroke: 0 })).toBe(false)
    expect(pictureRoom('pick', { ordinary: 9, stroke: 0 })).toBe(false)
    expect(pictureRoom('end', { ordinary: 9, stroke: 0 })).toBe(true)
    expect(pictureRoom('end', { ordinary: 11, stroke: 6 })).toBe(true)
    expect(pictureRoom('end', { ordinary: 12, stroke: 0 })).toBe(false)
  })
  it('strokes have 6 of their own, whatever the ordinary ones used: 18 in all', () => {
    expect(pictureRoom('stroke', { ordinary: 12, stroke: 5 })).toBe(true)
    expect(pictureRoom('stroke', { ordinary: 0, stroke: 6 })).toBe(false)
    expect(PICTURES.ordinary + PICTURES.stroke).toBe(PICTURES.total)
    expect(MAX_PICTURES).toBe(18)
  })
  it('the tile says max from 9 (then 12 with the end pictures)', () => {
    expect(picturesAtCap(8)).toBe(false); expect(picturesAtCap(9)).toBe(true); expect(picturesAtCap(12)).toBe(true)
  })
  it('a sealed record keeps 18 pictures (not 12), and its picture steps say what they are', () => {
    const pics = Array.from({ length: 20 }, (_, i) => `p-${i.toString(16).padStart(16, '0')}`)
    const r = checkRecord({ format: 'marver.jam.capture', v: 1, id: 'cap-1730000000000-abcdef', context: { canvas: 'x', board: 'main' }, view: {}, pictures: pics,
      timeline: [
        { at: 1, frame: 'a/b', event: 'picture', id: pics[0], why: 'stroke', n: 3, source: 'drawing-export' },
        { at: 2, frame: 'a/b', event: 'picture', id: pics[1], why: 'end', strokes: true },
        { at: 3, frame: 'a/b', event: 'picture', id: pics[2], why: 'stroke', n: 'x', source: 'elsewhere' },
      ] }) as CaptureRecord
    expect(typeof r).toBe('object')
    expect(r.pictures).toHaveLength(18)
    expect(r.timeline[0]).toEqual({ at: 1, frame: 'a/b', event: 'picture', id: pics[0], why: 'stroke', n: 3, source: 'drawing-export' })
    expect(r.timeline[1]).toEqual({ at: 2, frame: 'a/b', event: 'picture', id: pics[1], why: 'end', strokes: true })
    expect(r.timeline[2]).toEqual({ at: 3, frame: 'a/b', event: 'picture', id: pics[2], why: 'stroke' })
  })
})

describe('the order the agent opens them in (10.14): stroke pictures newest first, then end pictures, 8 at most', () => {
  const id = (n: number) => `p-${n.toString(16).padStart(16, '0')}`
  const rec = (steps: { id: string; at: number; why: string; n?: number }[]): CaptureRecord => ({ format: 'marver.jam.capture', v: 1, id: 'cap-1730000000000-abcdef', context: { canvas: 'x', board: 'main' }, view: {},
    pictures: steps.map((s) => s.id), timeline: steps.map((s) => ({ at: s.at, frame: 'a/b', event: 'picture', id: s.id, why: s.why as any, ...(s.n ? { n: s.n } : {}) })) })
  const pic = (n: number, kind?: 'stroke' | 'end', stroke?: number): PacketPicture => ({ id: id(n), frame: 'a/b', file: `f${n}`, ...(kind ? { kind } : {}), ...(stroke ? { stroke } : {}) })

  it('chosen and put first, marked; the rest keep their order', () => {
    const steps = [{ id: id(1), at: 10, why: 'key' }, { id: id(2), at: 20, why: 'stroke', n: 1 }, { id: id(3), at: 30, why: 'stroke', n: 2 }, { id: id(4), at: 40, why: 'end' }, { id: id(5), at: 41, why: 'end' }]
    const out = readingOrder([pic(1), pic(2, 'stroke', 1), pic(3, 'stroke', 2), pic(4, 'end'), pic(5, 'end')], rec(steps))
    expect(out.map((p) => [p.id, !!p.first])).toEqual([[id(3), true], [id(2), true], [id(4), true], [id(5), true], [id(1), false]])
  })
  it('six strokes and three end pictures: the 8 are every stroke and the first two ends', () => {
    const steps: { id: string; at: number; why: string; n?: number }[] = [...Array.from({ length: 6 }, (_, i) => ({ id: id(i + 1), at: 10 + i, why: 'stroke', n: i + 1 })), ...[7, 8, 9].map((n) => ({ id: id(n), at: 100 + n, why: 'end' }))]
    const pics = steps.map((s, i) => pic(i + 1, s.why === 'stroke' ? 'stroke' : 'end', s.n))
    const out = readingOrder(pics, rec(steps))
    expect(out.filter((p) => p.first).map((p) => p.id)).toEqual([id(6), id(5), id(4), id(3), id(2), id(1), id(7), id(8)])
    expect(out[8]).toMatchObject({ id: id(9) }); expect(out[8].first).toBeUndefined()
  })

  it('packetPictures says what each one is - a stroke\'s with its number, a drawing\'s export - and the prompt names the first ones by file', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-stroke-pics-'))
    try {
      mkdirSync(join(root, 'design', '.local', 'shots'), { recursive: true })
      writeFileSync(join(root, 'design', '.local', 'shots', 'x.png'), 'png')
      const cap = 'cap-1730000000000-abcdef'
      const plain = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', capture: cap })
      const stroke1 = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', capture: cap, kind: 'stroke' })
      const stroke2 = addPictureBytes(root, Buffer.from('png'), { frame: 'sk/d', capture: cap, source: 'drawing-export', kind: 'stroke' })
      const end = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', capture: cap })
      const record: CaptureRecord = { format: 'marver.jam.capture', v: 1, id: cap, context: { canvas: 'x', board: 'main' }, view: {}, pictures: [plain, stroke1, stroke2, end],
        timeline: [{ at: 1, frame: 'a/b', event: 'picture', id: plain, why: 'key' }, { at: 2, frame: 'a/b', event: 'picture', id: stroke1, why: 'stroke', n: 1 },
          { at: 3, frame: 'sk/d', event: 'picture', id: stroke2, why: 'stroke', n: 2, source: 'drawing-export' }, { at: 9, frame: 'a/b', event: 'picture', id: end, why: 'end', strokes: true }] }
      const brief = { asks: [], history: [], capture: { record, recordHash: 'h' } } as unknown as Brief
      const pictures = packetPictures(root, brief)
      expect(pictures).toEqual([
        { id: stroke2, frame: 'sk/d', file: `design/.local/jam/pictures/${stroke2}.png`, drawing: true, kind: 'stroke', stroke: 2, first: true },
        { id: stroke1, frame: 'a/b', file: `design/.local/jam/pictures/${stroke1}.png`, kind: 'stroke', stroke: 1, first: true },
        { id: end, frame: 'a/b', file: `design/.local/jam/pictures/${end}.png`, kind: 'end', first: true },
        { id: plain, frame: 'a/b', file: `design/.local/jam/pictures/${plain}.png` },
      ])
      const member = { id: 'm1', card: cap, kind: 'capture', board: 'main', frames: ['a/b'], brief, pictures } as unknown as PacketMember
      const packet = buildPacket('b-1', [member], ['a/b'])
      const g = goalText(packet)
      expect(g).toContain(`Open these pictures first, in this order: design/.local/jam/pictures/${stroke2}.png (stroke 2, sk/d); design/.local/jam/pictures/${stroke1}.png (stroke 1, a/b); design/.local/jam/pictures/${end}.png (end, a/b).`)
      expect(g).toMatch(/A `stroke` picture \(kind\) is one laser stroke/)
      expect(sessionBrief(packet, 'r-12345678.1')).toContain('Open these pictures first')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('spec 41: the reviewed run\'s pictures in a feedback capture\'s packet', () => {
  it('listed after the capture\'s own, kind before/after and reviewed, never first; one already listed or gone is left out; the prompt and the session brief name them by file', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-reviewed-pics-'))
    try {
      mkdirSync(join(root, 'design', '.local', 'shots'), { recursive: true })
      writeFileSync(join(root, 'design', '.local', 'shots', 'x.png'), 'png')
      const cap = 'cap-1730000000000-abcdef'
      const stroke = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', capture: cap, kind: 'stroke' })
      const before = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', batch: 'b-old' })
      const after = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/b', batch: 'b-old' })
      const made = addPicture(root, 'design/.local/shots/x.png', { frame: 'a/new', batch: 'b-old' })
      const record: CaptureRecord = { format: 'marver.jam.capture', v: 1, id: cap, context: { canvas: 'x', board: 'main' }, view: {}, pictures: [stroke],
        timeline: [{ at: 2, frame: 'a/b', event: 'picture', id: stroke, why: 'stroke', n: 1 }] }
      const shots = [{ frame: 'a/b', before, after, batch: 'b-old' }, { frame: 'a/new', after: made, new: true, batch: 'b-old' }, { frame: 'a/c', before: 'p-00000000000000ee', after: stroke, batch: 'b-old' }]
      const brief = { asks: [], history: [], capture: { record, recordHash: 'h', reviewed: { asks: [], result: 'Done: taller header', board: 'main', shots } } } as unknown as Brief
      const pictures = packetPictures(root, brief)
      expect(pictures).toEqual([
        { id: stroke, frame: 'a/b', file: `design/.local/jam/pictures/${stroke}.png`, kind: 'stroke', stroke: 1, first: true },
        { id: before, frame: 'a/b', file: `design/.local/jam/pictures/${before}.png`, kind: 'before', reviewed: true },
        { id: after, frame: 'a/b', file: `design/.local/jam/pictures/${after}.png`, kind: 'after', reviewed: true },
        { id: made, frame: 'a/new', file: `design/.local/jam/pictures/${made}.png`, kind: 'after', reviewed: true },
      ])
      const member = { id: 'm1', card: cap, kind: 'capture', board: 'main', frames: ['a/b'], brief, pictures } as unknown as PacketMember
      const packet = buildPacket('b-2', [member], ['a/b'])
      const line = `The run they were reviewing, before and after it: design/.local/jam/pictures/${before}.png (before, a/b); design/.local/jam/pictures/${after}.png (after, a/b); design/.local/jam/pictures/${made}.png (after, a/new).`
      const g = goalText(packet)
      expect(g).toContain(line)
      expect(g).toContain(`Open these pictures first, in this order: design/.local/jam/pictures/${stroke}.png (stroke 1, a/b).`)
      expect(g).toContain('`reviewed: true`, `kind` before or after')
      expect(sessionBrief(packet, 'r-12345678.1')).toContain(line)
      // none reviewed: no line
      expect(goalText(buildPacket('b-3', [{ ...member, pictures: pictures.slice(0, 1) } as PacketMember], ['a/b']))).not.toContain('The run they were reviewing')
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

describe('POST jam/picture refuses a stroke it cannot draw (400), before any render', () => {
  const post = (body: unknown) => new Promise<{ status: number; json: any }>((resolve) => {
    const root = mkdtempSync(join(tmpdir(), 'mv-stroke-api-'))
    const mw = apiMiddleware(root, { manifest: () => ({ frames: [{ id: 'spec/alpha', file: 'design/scenes/spec/alpha.tsx', kind: 'tsx', scene: 'spec' }], scenes: [] }) as any })
    const text = JSON.stringify(body)
    const cbs: Record<string, ((a?: unknown) => void)[]> = {}
    const req: any = { method: 'POST', url: `${ROUTE}/api/jam/picture`, headers: { host: 'localhost:5200', 'content-type': 'application/json', cookie: 'mv_c=tok', 'x-mv-c': 'tok', origin: 'http://localhost:5200' },
      on(ev: string, cb: (a?: unknown) => void) { (cbs[ev] ??= []).push(cb); return this } }
    const res: any = { statusCode: 0, setHeader() {}, writeHead(c: number) { this.statusCode = c }, end(s?: string) { rmSync(root, { recursive: true, force: true }); resolve({ status: this.statusCode, json: (() => { try { return JSON.parse(s ?? '') } catch { return null } })() }) } }
    void mw(req, res, () => resolve({ status: 404, json: null }))
    setImmediate(() => { for (const f of cbs.data ?? []) f(Buffer.from(text)); for (const f of cbs.end ?? []) f() })
  })
  it('a stroke with a point that is not a number, or a crop with no size', async () => {
    const base = { capture: 'cap-1730000000000-abcdef', frame: 'spec/alpha' }
    const a = await post({ ...base, stroke: { runs: [[[1, 'x']]] } })
    expect(a.status).toBe(400); expect(a.json.error).toMatch(/point/)
    const b = await post({ ...base, stroke: { runs: [[[1, 2]]], crop: { x: 0, y: 0, w: 0, h: 0 } } })
    expect(b.status).toBe(400); expect(b.json.error).toMatch(/crop/)
  })
})
