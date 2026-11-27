import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/**
 * Stroke pictures in a real capture (spec 40 5b, 10.14, 10.18): a real `marver dev` with Jam on, a real Chrome. The laser
 * step's code calls `requestStrokePicture` (here straight from the page, with a fake stroke - the laser step is built
 * apart): on a code frame the server renders the frame with the stroke drawn and cropped; on a drawing the drawing
 * exports itself with the stroke as a temporary element, and the drawing and its file are left as they were. Then the
 * budget: 6 stroke pictures, picks and I stop at 9, and E's end pictures - the frames with strokes first, pictured again
 * with every stroke on them even when pictured before - bring the record to 17 of its 18. Skips without Chrome.
 */

const el = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id, type: 'rectangle', x, y, width: 180, height: 90, angle: 0, strokeColor: '#1971c2', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 0, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra,
})
const DRAWING = {
  type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, epoch: 'e1', title: 'Flow', size: { w: 960, h: 640 }, view: { x: 0, y: 0, zoom: 1 } },
  elements: [el('cart', 80, 200, { index: 'a0' }), el('pay', 420, 200, { index: 'a1', seed: 2, versionNonce: 2 }),
    // a diagonal arrow (640, 60) -> (920, 340) and a filled 280 x 20 bar centred on (780, 500), turned 45 degrees (Codex r6)
    el('diag', 640, 60, { index: 'a2', seed: 3, versionNonce: 3, type: 'arrow', width: 280, height: 280, points: [[0, 0], [280, 280]], lastCommittedPoint: null,
      startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: 'arrow', elbowed: false, roundness: null }),
    el('bar', 640, 490, { index: 'a3', seed: 4, versionNonce: 4, width: 280, height: 20, angle: Math.PI / 4, backgroundColor: '#ffc9c9' })],
  appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('stroke pictures in a capture (spec 40 10.14), in a real browser', () => {
  let root = '', bin = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  const drawingFile = () => join(root, 'design/scenes/sketches/flow.excalidraw')
  beforeAll(async () => {
    root = fixtureRoot('mv-stroke-pics-', {
      'design/config.ts': "export default { jam: { agent: 'claude', concurrency: 1 } }\n",
      'design/scenes/spec/alpha.tsx': 'export default () => <main style={{ padding: 40, background: "#fff" }}><button style={{ width: 200, height: 60, background: "#1971c2", color: "#fff", border: 0 }}>Pay</button></main>\n',
      'design/scenes/spec/bravo.tsx': 'export default () => <main><h1>bravo</h1></main>\n',
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', auto: false, nodes: [{ frame: 'spec/alpha' }, { frame: 'spec/bravo' }, { key: 'n_flow', frame: 'sketches/flow', x: 0, y: 1000, w: 960, h: 640 }] }),
    })
    // Jam's agent is never run here (the capture stays a draft): a stand-in on PATH that would fail
    bin = mkdtempSync(join(tmpdir(), 'mv-stroke-pics-bin-'))
    writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 1\n'); chmodSync(join(bin, 'claude'), 0o755)
    dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
    await b.go(s, `${dev.origin}/#/b/main`)
    await until(`window.__mvStore?.getState().nodes.length === 3 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvJamCapture && !!window.__mvStrokePicture`, 60_000)
    await until(`(() => { try { return !!document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw?.ready } catch { return false } })()`, 60_000)
  }, 150_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    b?.close()
    await dev?.stop()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    if (bin) rmSync(bin, { recursive: true, force: true })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  async function until(x: string, ms = 20_000) { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(150) } throw new Error(`timed out: ${x}`) }
  const keyOf = (frame: string) => ev(`window.__mvStore.getState().nodes.find((n) => n.frame === ${JSON.stringify(frame)}).key`)
  const cap = (id: string) => `window.__mvJamCapture.getState().caps[${JSON.stringify(id)}]`
  /** a picture by its id, read in the page: its size and how many of its pixels are the laser's red */
  const look = (pid: string) => (keep(pid), ev(`(async () => {
    const r = await fetch('/__mv/api/jam/picture?id=${pid}'); if (!r.ok) return { status: r.status }
    const bmp = await createImageBitmap(await r.blob()); const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0)
    const d = g.getImageData(0, 0, bmp.width, bmp.height).data; let red = 0
    for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) red++
    return { w: bmp.width, h: bmp.height, red }
  })()`))
  /** with MARVER_SHOT_DIR set, each picture looked at is kept there to see */
  const keep = (pid: string) => { const out = process.env.MARVER_SHOT_DIR; if (out) try { copyFileSync(join(root, 'design/.local/jam/pictures', `${pid}.png`), join(out, `stroke-${pid}.png`)) } catch { /* not there */ } }
  const record = (id: string) => ev(`fetch('/__mv/api/jam/capture?id=${id}', { headers: { 'x-mv-c': (/(?:^|;\\s*)mv_c=([\\w-]+)/.exec(document.cookie) || [])[1] || '' } }).then((r) => r.json())`)
  // a loop around alpha's button (40..240 x 40..100 in the frame's document px)
  const LOOP = JSON.stringify([Array.from({ length: 25 }, (_, i) => { const a = (i / 24) * Math.PI * 2; return [140 + Math.cos(a) * 130, 70 + Math.sin(a) * 50, i * 20] })])
  let id = ''

  it('a stroke on a code frame: the frame rendered with the stroke drawn and cropped; its picture step and its laser step name it', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvJamCapture.getState().start(), 1`)
    await until(`!!window.__mvJamCapture.getState().current`)
    id = await ev(`window.__mvJamCapture.getState().current`)
    const ka = await keyOf('spec/alpha')
    // the laser step of stroke 1 (C1 builds it; here a stand-in of its shape) - its picture is filled in when it lands
    await ev(`${cap(id)}.steps.push({ at: Date.now(), event: 'laser', n: 1, frame: 'spec/alpha' }), 1`)
    const pid = await ev(`window.__mvStrokePicture({ captureId: ${JSON.stringify(id)}, frameKey: ${JSON.stringify(ka)}, n: 1, runs: ${LOOP}, marks: [{ n: 1, rect: { x: 40, y: 40, w: 200, h: 60 } }] })`)
    expect(pid).toMatch(/^p-[0-9a-f]{16}$/)
    const p = await look(pid)
    // alpha is a phone frame (390 wide): the crop is its whole width and 480 tall, at 1x - the stroke's red in it
    expect(p.w).toBe(390); expect(p.h).toBe(480)
    expect(p.red).toBeGreaterThan(500)
    const steps = await ev(`${cap(id)}.steps`)
    expect(steps.find((x: any) => x.event === 'picture' && x.id === pid)).toMatchObject({ frame: 'spec/alpha', why: 'stroke', n: 1 })
    expect(steps.find((x: any) => x.event === 'laser').picture).toBe(pid)
    // a stroke's picture is not a picture of the frame: a pick or the end still pictures it
    expect(await ev(`${cap(id)}.shotFrames`)).not.toContain('spec/alpha')
  }, 60_000)

  it('a stroke on a drawing: the drawing\'s own export with the stroke as a temporary element - the drawing and its file unchanged', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const before = readFileSync(drawingFile(), 'utf8')
    const count = await ev(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.elements().length`)
    // a loop around the 'cart' rectangle (80..260 x 200..290), in drawing units; its mark names the element
    const runs = JSON.stringify([Array.from({ length: 25 }, (_, i) => { const a = (i / 24) * Math.PI * 2; return [170 + Math.cos(a) * 120, 245 + Math.sin(a) * 70] })])
    const pid = await ev(`window.__mvStrokePicture({ captureId: ${JSON.stringify(id)}, frameKey: 'n_flow', n: 2, runs: ${runs}, marks: [{ n: 1, id: 'cart' }] })`)
    expect(pid).toMatch(/^p-[0-9a-f]{16}$/)
    const p = await look(pid)
    // box 240 x 140 + 25 % = 300 x 175, grown to 480 x 480 at the drawing's zoom (1)
    expect(p.w).toBe(480); expect(p.h).toBe(480)
    expect(p.red).toBeGreaterThan(500)
    const steps = await ev(`${cap(id)}.steps`)
    expect(steps.find((x: any) => x.event === 'picture' && x.id === pid)).toMatchObject({ frame: 'sketches/flow', why: 'stroke', n: 2, source: 'drawing-export' })
    // nothing of the stroke joined the drawing: no element, nothing waiting to save, the file as it was
    const els = await ev(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.elements().map((e) => e.id)`)
    expect(els).toHaveLength(count)
    expect(els.some((x: string) => x.startsWith('mv-stroke'))).toBe(false)
    expect(await ev(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.sync.pending`)).toBeFalsy()
    await sleep(1500)
    expect(readFileSync(drawingFile(), 'utf8')).toBe(before)
  }, 60_000)

  it('the budget: 6 stroke pictures; picks and I stop at 9 ("9 · max"); E\'s end pictures - frames with strokes, again, with their strokes - 17 in the record', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const ka = await keyOf('spec/alpha')
    // four more strokes on alpha make six; the seventh is noted (for the end picture) but not pictured
    for (let n = 3; n <= 7; n++) {
      const pid = await ev(`window.__mvStrokePicture({ captureId: ${JSON.stringify(id)}, frameKey: ${JSON.stringify(ka)}, n: ${n}, runs: [[[${20 + n * 10}, 150], [${200 + n * 10}, 150]]] })`)
      if (n <= 6) expect(pid, `stroke ${n}`).toMatch(/^p-[0-9a-f]{16}$/)
      else expect(pid).toBeNull()
    }
    expect(await ev(`${cap(id)}.strokes.length`)).toBe(7)
    // I on alpha (so its end picture has to bypass once per frame), then on bravo until I takes no more
    await ev(`window.__mvJamCapture.getState().picture('spec/alpha'), 1`)
    await until(`${cap(id)}.shots === 0`, 30_000)
    for (let i = 0; i < 12; i++) {
      await ev(`window.__mvJamCapture.getState().picture('spec/bravo'), 1`)
      await until(`${cap(id)}.shots === 0`, 30_000)
    }
    const ordinary = await ev(`${cap(id)}.steps.filter((x) => x.event === 'picture' && x.why === 'key').length`)
    expect(ordinary).toBe(9)
    expect(await ev(`${cap(id)}.pictures.length`)).toBe(15)
    await until(`document.querySelector('.jm-chip.rec [data-count="pictures"] .is')?.textContent === '9 · max'`, 5000)
    await ev(`window.__mvJamCapture.getState().end(true), 1`)
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)})`, 60_000)
    const rec = (await record(id)).record
    expect(rec.pictures).toHaveLength(17)
    const pics = rec.timeline.filter((x: any) => x.event === 'picture')
    expect(pics.filter((x: any) => x.why === 'stroke')).toHaveLength(6)
    const ends = pics.filter((x: any) => x.why === 'end')
    // the two frames with strokes, each with its strokes on it; bravo (pictured by I, no stroke) gets none
    expect(ends.map((x: any) => x.frame).sort()).toEqual(['sketches/flow', 'spec/alpha'])
    expect(ends.every((x: any) => x.strokes === true)).toBe(true)
    expect(ends.find((x: any) => x.frame === 'sketches/flow').source).toBe('drawing-export')
    // alpha's end picture: the whole frame (not a crop), its seven strokes in red
    const end = await look(ends.find((x: any) => x.frame === 'spec/alpha').id)
    expect(end.w).toBeGreaterThan(390); expect(end.red).toBeGreaterThan(1000)
    await ev(`(() => { const q = window.__mvJamQueue.getState(); const c = (q.cards ?? []).find((x) => x.id === ${JSON.stringify(id)}); return c ? q.act(c, 'drop') : 1 })()`)
  }, 240_000)

  it('a crossed element\'s number is drawn where the stroke crosses it, an enclosed one\'s on its corner (the 0.40 real-agent trial: an arrow crossed near Cart read as Cart marked)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // the drawing's export with a stroke straight down x 170 through 'cart' (80..260 x 200..290), cropped at 1 px a unit:
    // where the number's red disc lands is the densest red the mark adds (the same stroke exported with no mark is taken
    // away)
    const disc = (crossed: boolean) => ev(`(async () => {
      const eng = document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine
      const runs = [[[170, 120], [170, 380]]], crop = { x: 0, y: 100, w: 480, h: 480 }
      const read = async (marks) => { const { blob } = await eng.exportStroke(false, { runs, marks, crop, scale: 1 }); const bmp = await createImageBitmap(blob); const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0); return { w: bmp.width, d: g.getImageData(0, 0, bmp.width, bmp.height).data } }
      const bare = await read([]), marked = await read([{ n: 1, rect: { x: 80, y: 200, w: 180, h: 90 }, ...(${crossed} ? { crossed: true } : {}) }])
      const red = (d, i) => d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60
      // the added red, binned in 8 px cells: the disc is the densest (the dashed box around the element is a thin line)
      const pts = []
      for (let i = 0; i < marked.d.length; i += 4) if (red(marked.d, i) && !red(bare.d, i)) { const p = i / 4; pts.push([p % marked.w, Math.floor(p / marked.w)]) }
      const cells = new Map()
      for (const [x, y] of pts) { const k = Math.floor(x / 8) + ',' + Math.floor(y / 8); cells.set(k, (cells.get(k) ?? 0) + 1) }
      const top = [...cells.entries()].sort((a, b) => b[1] - a[1])[0]
      if (!top) return null
      const [cx, cy] = top[0].split(',').map((v) => Number(v) * 8 + 4)
      const near = pts.filter(([x, y]) => Math.hypot(x - cx, y - cy) <= 14)
      return { x: near.reduce((a, p) => a + p[0], 0) / near.length, y: near.reduce((a, p) => a + p[1], 0) / near.length, n: near.length }
    })()`)
    const crossed = await disc(true), enclosed = await disc(false)
    expect(crossed?.n).toBeGreaterThan(50); expect(enclosed?.n).toBeGreaterThan(50)
    // crossed: just above and left of (170, 198) - the stroke entering the box - in the crop's px (y - 100)
    expect(Math.abs(crossed.x - 157)).toBeLessThan(8); expect(Math.abs(crossed.y - 85)).toBeLessThan(8)
    // enclosed: on the box's top-left corner (80, 200)
    expect(Math.abs(enclosed.x - 80)).toBeLessThan(8); expect(Math.abs(enclosed.y - 100)).toBeLessThan(8)
  }, 60_000)

  it('a diagonal arrow and a rotated bar crossed: the number where the stroke met each, as the drawing\'s own path probe found it - never on their unrotated boxes (Codex r6)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // the drawing's provider answers what the stroke went over (scene units, as the shell asks); the shell's pos is the
    // point `along` names; the stroke-picture command (as the shell sends it) draws the number there
    const placed = (id: string, pts: number[][]) => ev(`(async () => {
      const w = document.querySelector('iframe[data-kind="draw"]').contentWindow
      const pts = ${JSON.stringify(pts)}
      const r = w.__mvAnchorProvider.probePath(pts.map((p, i) => [p[0], p[1], i * 300]), { scene: true })
      const h = r.hits.find((x) => x.draw.id === ${JSON.stringify(id)})
      if (!h || h.rel !== 'crossed' || !Number.isFinite(h.along)) return { hit: h ?? null }
      const i = Math.min(pts.length - 1, Math.floor(h.along)), k = h.along - i, a = pts[i], b = pts[i + 1] ?? a
      const pos = { x: a[0] + (b[0] - a[0]) * k, y: a[1] + (b[1] - a[1]) * k }
      const runs = [pts], crop = { x: 520, y: pts[0][1] < 300 ? 0 : 160, w: 480, h: 480 }
      const shot = (marks) => new Promise((done) => {
        const rid = 'r6-' + Math.random().toString(36).slice(2)
        const on = (e) => { if (e.data?.type !== 'sh:draw-stroke-picture' || e.data.rid !== rid) return; removeEventListener('message', on); done(e.data) }
        addEventListener('message', on)
        w.postMessage({ type: 'sh:draw-cmd', op: 'stroke-picture', rid, runs, marks, crop, dark: false }, location.origin)
      })
      const read = async (marks) => { const d = await shot(marks); const bmp = await createImageBitmap(d.blob); const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0); return { w: bmp.width, scale: d.scale, d: g.getImageData(0, 0, bmp.width, bmp.height).data } }
      const bare = await read([]), marked = await read([{ n: 1, id: ${JSON.stringify(id)}, crossed: true, pos }])
      const red = (d, i) => d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60
      const dots = []
      for (let i = 0; i < marked.d.length; i += 4) if (red(marked.d, i) && !red(bare.d, i)) { const p = i / 4; dots.push([p % marked.w, Math.floor(p / marked.w)]) }
      const cells = new Map()
      for (const [x, y] of dots) { const k = Math.floor(x / 8) + ',' + Math.floor(y / 8); cells.set(k, (cells.get(k) ?? 0) + 1) }
      const top = [...cells.entries()].sort((a, b) => b[1] - a[1])[0]
      if (!top) return { pos, n: 0 }
      const [cx, cy] = top[0].split(',').map((v) => Number(v) * 8 + 4)
      const near = dots.filter(([x, y]) => Math.hypot(x - cx, y - cy) <= 14 * marked.scale)
      // back in drawing units: the picture's crop is the asked one grown to 480 output px either way, centred
      const side = Math.max(480 / marked.scale, 480), x0 = crop.x + 240 - side / 2, y0 = crop.y + 240 - side / 2
      return { pos, n: near.length, x: x0 + near.reduce((a, p) => a + p[0], 0) / near.length / marked.scale, y: y0 + near.reduce((a, p) => a + p[1], 0) / near.length / marked.scale }
    })()`)
    // down x 850: it meets the arrow at (850, 270) - its box it enters at (850, 60)
    const arrow = await placed('diag', [[850, 0], [850, 420]])
    expect(arrow.n, JSON.stringify(arrow)).toBeGreaterThan(50)
    expect(Math.abs(arrow.pos.x - 850)).toBeLessThan(1); expect(Math.abs(arrow.pos.y - 270)).toBeLessThan(16)
    expect(Math.abs(arrow.x - (arrow.pos.x - 13))).toBeLessThan(8); expect(Math.abs(arrow.y - (arrow.pos.y - 13))).toBeLessThan(8)
    // right to left along y 560 (it points at nothing): it meets the bar near (840, 560) - its box (y 490..510) never
    const bar = await placed('bar', [[950, 560], [500, 560]])
    expect(bar.n, JSON.stringify(bar)).toBeGreaterThan(50)
    expect(Math.abs(bar.pos.x - 840)).toBeLessThan(20); expect(Math.abs(bar.pos.y - 560)).toBeLessThan(1)
    expect(Math.abs(bar.x - (bar.pos.x - 13))).toBeLessThan(8); expect(Math.abs(bar.y - (bar.pos.y - 13))).toBeLessThan(8)
  }, 60_000)
})
