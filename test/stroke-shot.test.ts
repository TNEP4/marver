import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AREA, SURFACE, boundCrop, capture, findChrome, shotSeams } from '../src/server/shot.ts'
import { checkStroke, strokeCrop, type StrokeOverlay } from '../src/shared/stroke.ts'

/**
 * A laser stroke on a real render (spec 40 10.14): the server's own capture path with the overlay injected before the
 * shot and the clip at its crop - in the system's Chrome, against a page of known pixels. Red where the run went (and
 * nowhere it did not), the crop's size at 1x, the whole frame with no crop, a page side under 480 px taken whole, and a
 * full-height document whose stroke lies below its first screen. Skips without Chrome.
 */
const hasChrome = !!findChrome()

/** Every pixel of a non-interlaced 8-bit RGB/RGBA PNG (what Chrome writes). */
function decode(path: string): { w: number; h: number; at(x: number, y: number): [number, number, number] } {
  const b = readFileSync(path)
  const w = b.readUInt32BE(16), h = b.readUInt32BE(20), bpp = b[25] === 6 ? 4 : 3
  let pos = 8; const idat: Buffer[] = []
  while (pos < b.length) { const len = b.readUInt32BE(pos), type = b.toString('ascii', pos + 4, pos + 8); if (type === 'IDAT') idat.push(b.subarray(pos + 8, pos + 8 + len)); pos += 12 + len }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp
  const px = Buffer.alloc(h * stride)
  let prev = Buffer.alloc(stride)
  for (let row = 0; row < h; row++) {
    const f = raw[row * (stride + 1)]
    const line = Buffer.from(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)))
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      if (f === 1) line[i] = (line[i] + a) & 255
      else if (f === 2) line[i] = (line[i] + up) & 255
      else if (f === 3) line[i] = (line[i] + ((a + up) >> 1)) & 255
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); line[i] = (line[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c)) & 255 }
    }
    line.copy(px, row * stride)
    prev = line
  }
  return { w, h, at: (x, y) => { const o = y * stride + x * bpp; return [px[o], px[o + 1], px[o + 2]] } }
}
const red = ([r, g, b]: [number, number, number]) => r > 200 && g < 60 && b < 60

describe.skipIf(!hasChrome)('a stroke drawn on a real render (spec 40 10.14)', () => {
  let server: Server, base = '', dir = ''
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'mv-stroke-shot-'))
    server = createServer((req, res) => {
      const u = new URL(req.url ?? '/', 'http://localhost')
      res.setHeader('content-type', 'text/html')
      // a white page with a blue button at a known place; `tall`: a full-height document 2400 px long
      if (u.pathname === '/narrow') { res.end(`<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style></head><body><div id="root"><p>narrow</p></div></body></html>`); return }
      // `huge`: a fixed frame whose document scrolls 30,000 px both ways
      if (u.pathname === '/huge') { res.end(`<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style></head><body><div id="root"><div style="width:30000px;height:30000px"></div></div></body></html>`); return }
      if (u.pathname === '/tall') { res.end(`<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style></head><body><div id="root"><div class="mv-doc" style="height:2400px"><button style="position:absolute;left:100px;top:1600px;width:200px;height:60px;background:#1971c2;border:0">Pay</button></div></div></body></html>`); return }
      res.end(`<!doctype html><html><head><style>html,body{margin:0;background:#fff}</style></head><body><div id="root"><button style="position:absolute;left:300px;top:300px;width:200px;height:60px;background:#1971c2;border:0">Pay</button></div></body></html>`)
    })
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()))
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`
  }, 30_000)
  afterAll(() => { server?.close(); if (dir && !process.env.MV_KEEP_SHOTS) rmSync(dir, { recursive: true, force: true }); else if (dir) console.log('shots kept in', dir) })

  const shoot = (name: string, stroke: StrokeOverlay, o: { w?: number; h?: number; path?: string; full?: boolean; scale?: number } = {}) =>
    capture({ url: `${base}${o.path ?? '/'}`, width: o.w ?? 1280, height: o.h ?? 900, out: join(dir, `${name}.png`), fullHeight: !!o.full, scale: o.scale ?? 1, stroke }, 'picture')

  // a circle around the button (300..500 x 300..360), drawn as a closed loop
  const loop: [number, number][] = Array.from({ length: 33 }, (_, i) => { const a = (i / 32) * Math.PI * 2; return [400 + Math.cos(a) * 130, 330 + Math.sin(a) * 60] })

  it('a stroke\'s own picture: cropped to its box + 25 %, at least 480 px, red along the run, the button inside, a numbered mark', async () => {
    const crop = strokeCrop([loop])!
    const stroke = checkStroke({ runs: [loop], marks: [{ n: 1, rect: { x: 300, y: 300, w: 200, h: 60 } }], crop }) as StrokeOverlay
    const r = await shoot('crop', stroke)
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (!r.ok) return
    // the box is 260 x 120, + 25 % = 325 x 150: grown to 480 x 480 around its centre (400, 330)
    expect([r.width, r.height]).toEqual([480, 480])
    const img = decode(join(dir, 'crop.png'))
    expect([img.w, img.h]).toEqual([480, 480])
    const x0 = 400 - 240, y0 = 330 - 240
    // along the run: the loop's top (400, 270), its left (270, 330) and its bottom (400, 390) are red
    expect(red(img.at(400 - x0, 270 - y0))).toBe(true)
    expect(red(img.at(270 - x0, 330 - y0))).toBe(true)
    expect(red(img.at(400 - x0, 390 - y0))).toBe(true)
    // inside the loop, the button's blue; outside it, the page's white
    const [rb, gb, bb] = img.at(450 - x0, 345 - y0)
    expect(bb).toBeGreaterThan(150); expect(rb).toBeLessThan(80); expect(gb).toBeLessThan(160)
    expect(img.at(20, 20)).toEqual([255, 255, 255])
    // the mark's round label on the button's top-left corner (300, 300): red around a white number
    expect(red(img.at(300 - x0 - 7, 300 - y0))).toBe(true)
    expect(img.at(300 - x0, 300 - y0).every((c) => c > 200)).toBe(true)
  }, 60_000)

  it('an arrow from left to right: the start dot, the run, and the arrowhead at its end', async () => {
    const run: [number, number][] = [[200, 600], [400, 600], [600, 600]]
    const r = await shoot('arrow', checkStroke({ runs: [run], marks: [], crop: strokeCrop([run])! }) as StrokeOverlay)
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const img = decode(join(dir, 'arrow.png'))
    // 400 + 25 % = 500 wide, 480 tall around (400, 600)
    expect([img.w, img.h]).toEqual([500, 480])
    // the start dot (200, 600) is wider than the 4 px run: red 3 px off the line there, not further along
    expect(red(img.at(50, 243))).toBe(true)
    expect(red(img.at(250, 243))).toBe(false)
    const X = (x: number) => x - 150, Y = (y: number) => y - 360
    expect(red(img.at(X(400), Y(600)))).toBe(true)
    // the arrowhead is 14 px across at its base: red 3 px above the line, 12 px before the end
    expect(red(img.at(X(588), Y(597)))).toBe(true)
    // not red away from the line
    expect(red(img.at(X(400), Y(640)))).toBe(false)
  }, 60_000)

  it('no crop: the whole frame (an end picture), every stroke on it, each numbered at its start', async () => {
    const a: [number, number][] = [[100, 100], [300, 100]], b: [number, number][] = [[100, 800], [300, 800]]
    const r = await shoot('whole', checkStroke({ runs: [a, b], starts: [0, 1], marks: [{ n: 1, rect: { x: 100, y: 100, w: 0, h: 0 } }, { n: 2, rect: { x: 100, y: 800, w: 0, h: 0 } }] }) as StrokeOverlay, { scale: 2 })
    expect(r.ok).toBe(true)
    if (!r.ok) return
    const img = decode(join(dir, 'whole.png'))
    expect([img.w, img.h]).toEqual([2560, 1800])
    expect(red(img.at(400, 200))).toBe(true)
    expect(red(img.at(400, 1600))).toBe(true)
    // each stroke its own start dot (wider than the run: red 3 px off its line) - and its number up and left of it
    expect(red(img.at(200, 206))).toBe(true)
    expect(red(img.at(200, 1606))).toBe(true)
    expect(red(img.at(87 * 2 - 14, 87 * 2))).toBe(true)
    expect(red(img.at(87 * 2 - 14, 787 * 2))).toBe(true)
  }, 60_000)

  it('a frame narrower than 480 px is taken whole across; one stroke below a full-height document\'s first screen is found', async () => {
    const run: [number, number][] = [[50, 100], [250, 120]]
    const r = await shoot('narrow', checkStroke({ runs: [run], marks: [], crop: strokeCrop([run])! }) as StrokeOverlay, { w: 320, h: 900, path: '/narrow' })
    expect(r.ok).toBe(true)
    if (r.ok) expect([r.width, r.height]).toEqual([320, 480])
    const low: [number, number][] = Array.from({ length: 17 }, (_, i) => { const t = (i / 16) * Math.PI * 2; return [200 + Math.cos(t) * 130, 1630 + Math.sin(t) * 60] })
    const t = await shoot('tall', checkStroke({ runs: [low], marks: [{ n: 1, rect: { x: 100, y: 1600, w: 200, h: 60 } }], crop: strokeCrop([low])! }) as StrokeOverlay, { path: '/tall', full: true, w: 1280, h: 960 })
    expect(t.ok, JSON.stringify(t)).toBe(true)
    if (!t.ok) return
    expect([t.width, t.height]).toEqual([480, 480])
    const img = decode(join(dir, 'tall.png'))
    // crop x: 200 - 240 = -40, moved inside: 0; y: 1630 - 240 = 1390
    expect(red(img.at(70, 1630 - 1390))).toBe(true)
    const [, , bb] = img.at(250, 1640 - 1390)
    expect(bb).toBeGreaterThan(150)
  }, 60_000)

  it('a crop as large as a huge scrolling page is held to the capture budget - side and area - before the window is sized and the shot taken (code review r2 #3)', async () => {
    const clips: { w: number; h: number; scale: number }[] = [], sized: { w: number; h: number }[] = []
    shotSeams.onClip = (c) => { clips.push(c); throw new Error('stopped before the capture') }
    shotSeams.onResize = (_w, css) => sized.push(css)
    try {
      const run: [number, number][] = [[10, 10], [29_990, 29_990]]
      const r = await shoot('huge', checkStroke({ runs: [run], marks: [], crop: { x: 0, y: 0, w: 30_000, h: 30_000 } }) as StrokeOverlay, { path: '/huge', scale: 2 })
      expect(r.ok).toBe(false)
    } finally { shotSeams.onClip = undefined; shotSeams.onResize = undefined }
    expect(clips).toHaveLength(1)
    const c = clips[0]
    expect(c.w * c.scale).toBeLessThanOrEqual(SURFACE)
    expect(c.h * c.scale).toBeLessThanOrEqual(SURFACE)
    expect(c.w * c.h * c.scale * c.scale).toBeLessThanOrEqual(AREA)
    for (const z of sized) { expect(z.w * c.scale).toBeLessThanOrEqual(SURFACE); expect(z.w * z.h * c.scale * c.scale).toBeLessThanOrEqual(AREA) }
  }, 60_000)
})

describe('boundCrop (code review r2 #3)', () => {
  it('keeps a crop inside the budget, centred where it was; a crop within it is returned as it is', () => {
    const small = { x: 10, y: 20, w: 480, h: 480 }
    expect(boundCrop(small, 2)).toBe(small)
    const tall = boundCrop({ x: 0, y: 0, w: 480, h: 100_000 }, 1)
    expect(tall.h).toBe(SURFACE)
    expect(tall.y).toBe(Math.round((100_000 - SURFACE) / 2))
    for (const dsf of [1, 2, 4]) {
      const b = boundCrop({ x: 0, y: 0, w: 100_000, h: 100_000 }, dsf)
      expect(b.w * dsf).toBeLessThanOrEqual(SURFACE); expect(b.h * dsf).toBeLessThanOrEqual(SURFACE)
      expect(b.w * b.h * dsf * dsf).toBeLessThanOrEqual(AREA)
      expect(b.w).toBeGreaterThan(1000)
    }
  })
})
