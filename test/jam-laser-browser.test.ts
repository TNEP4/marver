/**
 * Spec 40 sections 5, 5b and 7, 10.2, 10.7, 10.10, 10.13, 10.18 - the laser in Live Jam, end to end: a real `marver dev`
 * with Jam on (a fake `claude` on PATH), a real Chrome, real pointer and key input (CDP), the sealed record read from
 * disk. A laser circle over a code frame's button is a `laser` step whose over[0] is that button with its source line
 * (and its style, its runs in the frame's document px, its world path); a Target pick keeps its point and the element's
 * box; a Target click on the empty canvas is a `place`; a comment written meanwhile is a `comment` step; a stroke across
 * two frames has both; E during a stroke ends it with the capture; a circle over a drawing's element names it (its id,
 * scene runs); a capture in a drawing opened in play records its elements as play; and E from inside a drawing being
 * edited sends the capture (its letter is the capture's while it records).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/** A fake `claude -p <goal>`: answers every member of the packet it is given. */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs')
const goal = process.argv[process.argv.indexOf('-p') + 1] || ''
const file = (/design\\/\\.local\\/jam\\/packets\\/[\\w-]+\\.json/.exec(goal) || [])[0]
if (!file) process.exit(1)
const p = JSON.parse(fs.readFileSync(file, 'utf8'))
const F = '\`\`\`'
process.stdout.write(JSON.stringify({ type: 'result', result: p.members.map((m) => F + 'marver-reply ' + m.id + '\\nDone\\n' + F).join('\\n') }) + '\\n')
`
const el = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id, type: 'rectangle', x, y, width: 180, height: 90, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra,
})
const DRAWING = {
  type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, epoch: 'e1', title: 'Flow', size: { w: 960, h: 640 }, view: { x: 0, y: 0, zoom: 1 } },
  elements: [el('cart', 80, 200, { index: 'a0' }), el('pay', 520, 200, { index: 'a1', seed: 2, versionNonce: 2, boundElements: [{ id: 'label-pay', type: 'text' }] }),
    // 'pay' says its words through its bound text element
    el('label-pay', 580, 232, { index: 'a2', type: 'text', width: 60, height: 25, seed: 3, versionNonce: 3, text: 'Pay', originalText: 'Pay', fontSize: 20,
      fontFamily: 5, textAlign: 'center', verticalAlign: 'middle', containerId: 'pay', lineHeight: 1.25, autoResize: true, roundness: null }),
    // a diagonal arrow (560, 330) -> (760, 630): its box is mostly paper (Codex r6)
    el('diag', 560, 330, { index: 'a3', type: 'arrow', width: 200, height: 300, seed: 4, versionNonce: 4, points: [[0, 0], [200, 300]], lastCommittedPoint: null,
      startBinding: null, endBinding: null, startArrowhead: null, endArrowhead: 'arrow', elbowed: false, roundness: null })],
  appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
const PAY = `export const meta = { title: 'Pay', viewport: 'laptop' }
export default () => <main style={{ padding: 120, minHeight: '100vh', boxSizing: 'border-box' }}>
  <h1 style={{ margin: '0 0 40px' }}>Checkout</h1>
  <button id="pay" style={{ fontSize: 22, padding: '18px 40px', width: 360, height: 90 }}><span>Pay $153.60</span></button>
</main>
`
const CART = `export const meta = { title: 'Cart', viewport: 'laptop' }
export default () => <main style={{ padding: 120, minHeight: '100vh', boxSizing: 'border-box' }}><p id="total" style={{ fontSize: 30 }}>Total $153.60</p></main>
`
const LONG = `export const meta = { title: 'Long', viewport: 'laptop' }
export default () => <main style={{ padding: 120, height: 3000, boxSizing: 'border-box' }}><p id="top" style={{ fontSize: 30 }}>A long page</p>
  <div style={{ width: 3000, height: 120 }}><button id="far" style={{ marginLeft: 1100, width: 200, height: 80 }}>Far</button></div>
</main>
`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the laser in Live Jam (spec 40), in a real browser', () => {
  let root = '', bin = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  beforeAll(async () => {
    root = fixtureRoot('mv-jam-laser-', {
      'design/config.ts': "export default { jam: { agent: 'claude', concurrency: 1 } }\n",
      'design/scenes/app/pay.tsx': PAY,
      'design/scenes/app/cart.tsx': CART,
      'design/scenes/app/long.tsx': LONG,
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
        { key: 'n_pay', frame: 'app/pay', x: 0, y: 0, w: 1280, h: 800 },
        { key: 'n_cart', frame: 'app/cart', x: 1320, y: 0, w: 1280, h: 800 },
        { key: 'n_flow', frame: 'sketches/flow', x: 0, y: 1000, w: 960, h: 640 },
        { key: 'n_long', frame: 'app/long', x: 2640, y: 1000, w: 1280, h: 800 },
      ] }),
    })
    bin = mkdtempSync(join(tmpdir(), 'mv-jam-laser-bin-'))
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
    chmodSync(join(bin, 'claude'), 0o755)
    dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
  }, 120_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    await dev?.stop()
    b?.close()
    for (const d of [root, bin]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(100) } throw new Error(`timed out: ${x}`) }
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
    b!.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !extra.buttons ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }, s)
  const click = async (x: number, y: number, count = 1) => { await mouse('mouseMoved', x, y, { buttons: 0, button: 'none' }); await sleep(40); await mouse('mousePressed', x, y, { clickCount: count }); await mouse('mouseReleased', x, y, { clickCount: count }) }
  /** a hand-drawn loop around a centre: pressed, `steps` moves, released (a small gap left between its ends) */
  const loop = async (cx: number, cy: number, rx: number, ry: number, steps = 28) => {
    const at = (i: number) => { const a = (i / steps) * Math.PI * 2 * 0.95; return [cx + rx * Math.cos(a), cy + ry * Math.sin(a)] }
    const [x0, y0] = at(0)
    await mouse('mouseMoved', x0, y0, { buttons: 0, button: 'none' })
    await mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) { const [x, y] = at(i); await mouse('mouseMoved', x, y, { buttons: 1, button: 'left' }); await sleep(14) }
    const [x1, y1] = at(steps)
    await mouse('mouseReleased', x1, y1)
  }
  const line = async (x0: number, y0: number, x1: number, y1: number, steps = 24) => {
    await mouse('mouseMoved', x0, y0, { buttons: 0, button: 'none' })
    await mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) { await mouse('mouseMoved', x0 + ((x1 - x0) * i) / steps, y0 + ((y1 - y0) * i) / steps, { buttons: 1, button: 'left' }); await sleep(14) }
    await mouse('mouseReleased', x1, y1)
  }
  const key = async (k: string, o: { shift?: boolean } = {}) => {
    const code = k === 'Escape' ? 'Escape' : `Key${k.toUpperCase()}`
    const base = { key: o.shift ? k.toUpperCase() : k, code, windowsVirtualKeyCode: k === 'Escape' ? 27 : k.toUpperCase().charCodeAt(0), modifiers: o.shift ? 8 : 0 }
    await b!.send('Input.dispatchKeyEvent', { type: k === 'Escape' ? 'rawKeyDown' : 'keyDown', ...base, ...(k === 'Escape' ? {} : { text: base.key }) }, s)
    await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s)
  }
  /** an element in a canvas node's frame, on the page: its centre and half-size */
  const inFrame = (node: string, sel: string) => ev(`(() => {
    const f = document.querySelector('.sh-node[data-node="${node}"] iframe.sh-live'); const r = f.getBoundingClientRect(); const k = r.width / f.offsetWidth
    const e = f.contentDocument.querySelector(${JSON.stringify(sel)}).getBoundingClientRect()
    return { x: r.x + (e.x + e.width / 2) * k, y: r.y + (e.y + e.height / 2) * k, rx: (e.width / 2) * k, ry: (e.height / 2) * k }
  })()`)
  /** a drawing point on the page (the iframe's rect, then the drawing's own camera) */
  const inDrawing = (frameSel: string, x: number, y: number) => ev(`(() => { const f = document.querySelector(${JSON.stringify(frameSel)}); const r = f.getBoundingClientRect(); const p = f.contentWindow.__mvDraw.engine.toView(${x}, ${y}); const k = r.width / f.offsetWidth; return { x: r.x + p.x * k, y: r.y + p.y * k, k: k * f.contentWindow.__mvDraw.engine.camera().zoom } })()`)
  const laserOn = async (on: boolean) => { await ev(`(() => { const L = window.__mvLaser.store; if (L.getState().on !== ${on}) L.setState({ on: ${on} }); return 1 })()`); await until(`document.body.classList.contains('sh-laser-pen') === ${on}`) }
  const startCapture = async () => { await ev(`window.__mvJamCapture.getState().start(), 1`); await until(`!!window.__mvJamCapture.getState().current`) }
  /** E's capture, sealed and stored: its record from disk */
  const sealedRecord = async (id: string): Promise<any> => {
    await until(`window.__mvJamCapture.getState().sealed.some((x) => x.id === ${JSON.stringify(id)})`, 20_000)
    const file = join(root, 'design', '.local', 'jam', 'captures', `${id}.json`)
    const t = Date.now()
    while (!existsSync(file) && Date.now() - t < 15_000) await sleep(100)
    return JSON.parse(readFileSync(file, 'utf8'))
  }
  const strokes = (r: any) => r.timeline.filter((x: any) => x.event === 'laser')
  const focusShell = () => ev(`(document.activeElement?.blur?.(), document.querySelector('.sh-app')?.focus?.(), 1)`)
  /** a stored picture: its file on disk, and (read in the page) its size and how many of its pixels are the laser's red */
  const look = async (pid: string): Promise<{ file: boolean; w?: number; h?: number; red?: number; status?: number }> => ({
    file: existsSync(join(root, 'design', '.local', 'jam', 'pictures', `${pid}.png`)),
    ...(await ev(`(async () => {
      const r = await fetch('/__mv/api/jam/picture?id=${pid}'); if (!r.ok) return { status: r.status }
      const bmp = await createImageBitmap(await r.blob()); const c = new OffscreenCanvas(bmp.width, bmp.height); const g = c.getContext('2d'); g.drawImage(bmp, 0, 0)
      const d = g.getImageData(0, 0, bmp.width, bmp.height).data; let red = 0
      for (let i = 0; i < d.length; i += 4) if (d[i] > 200 && d[i + 1] < 60 && d[i + 2] < 60) red++
      return { w: bmp.width, h: bmp.height, red }
    })()`)),
  })
  const pictureSteps = (r: any) => r.timeline.filter((x: any) => x.event === 'picture')

  it('a circle over a code frame\'s button: a laser step whose over[0] is the button and its source line; a pick keeps its point and box; an empty-canvas Target click is a place; a comment written meanwhile is a step', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(s, `${dev!.origin}/#/b/main`)
    await until(`window.__mvStore?.getState().nodes.length === 4 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvLaser && !!window.__mvJamCapture && !!window.__mvComments`, 60_000)
    await until(`!!window.__mvJamCanvas && !window.__mvJamCanvas.cameraBusy()`, 8_000)
    await ev(`window.__mvJamCanvas.fitNodes(['n_pay', 'n_cart']), 1`)
    await sleep(200)
    await until(`!window.__mvJamCanvas.cameraBusy()`, 8_000)
    await sleep(300)
    await focusShell()
    await key('s')
    await until(`!!window.__mvJamCapture.getState().current`, 5000)
    const id = await ev(`window.__mvJamCapture.getState().current`)
    // the laser (a tap of L), a circle around the button
    await key('l')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    const btn = await inFrame('n_pay', '#pay')
    await loop(btn.x, btn.y, btn.rx * 1.5, btn.ry * 2.2)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.over.length)`, 5000)
    // the tile counts it
    expect(await ev(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.filter((x) => x.event === 'laser').length`)).toBe(1)
    await laserOn(false)
    // a Target pick on the button: its point and the element's box are kept
    await key('t')
    await until(`window.__mvStore.getState().laser === true`, 3000)
    await sleep(300)
    await click(btn.x + 10, btn.y + 4)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'pick')`, 5000)
    // a Target click on the empty canvas: a place
    const empty = await ev(`(() => {
      const c = document.querySelector('.sh-canvas').getBoundingClientRect()
      for (let y = c.bottom - 40; y > c.top + 80; y -= 30) for (let x = c.right - 60; x > c.left + 200; x -= 30) {
        const hit = document.elementsFromPoint(x, y).find((e) => !e.closest('.sh-laser-layer') && !e.closest('#sh-target-card'))
        if (hit && hit.closest('.sh-canvas') && !hit.closest('.sh-node, .sh-gcaption, .sh-ctx, .sh-zoom')) return { x, y }
      }
      return null
    })()`)
    expect(empty).toBeTruthy()
    await mouse('mouseMoved', empty.x, empty.y, { buttons: 0, button: 'none' })
    await sleep(60)
    await click(empty.x, empty.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'place')`, 5000)
    await key('t')
    await until(`window.__mvStore.getState().laser === false`, 3000)
    // a comment written meanwhile (as the composer sends one), once stored
    await ev(`(async () => { const id = crypto.randomUUID(); await window.__mvComments.getState().send([{ id, ts: Date.now(), type: 'create', commentId: id, frame: 'app/pay', nodeKey: 'n_pay', anchor: { el: { semantics: { tag: 'button', quote: 'Pay $153.60' }, cssPath: 'main > button' } }, body: 'the button feels small' }], 'main'); return 1 })()`)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'comment')`, 5000)
    await focusShell()
    await key('e')
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    expect(st).toMatchObject({ event: 'laser', n: 1, frame: 'app/pay', shape: { kind: 'circle' } })
    expect(st.over[0]).toMatchObject({ mark: 1, frame: 'app/pay', rel: 'enclosed', bundle: { tag: 'button' } })
    expect(st.over[0].bundle.source).toMatch(/design\/scenes\/app\/pay\.tsx:\d+/)
    expect(st.over[0].bundle.rect.w).toBeGreaterThan(300)
    expect(st.over[0].cover).toBeGreaterThanOrEqual(0.6)
    expect(st.style).toMatchObject({ fontSize: '22px', width: '360px', height: '90px' })
    expect(Object.keys(st.style).sort()).toEqual(['background', 'color', 'fontSize', 'height', 'padding', 'width'])
    expect(st.frames).toHaveLength(1)
    expect(st.frames[0].frame).toBe('app/pay')
    expect(st.frames[0].runs[0].length).toBeLessThanOrEqual(32)
    expect(st.frames[0].runs[0].length).toBeGreaterThan(6)
    // the runs are the frame's own px around the button (its document px: the frame is not scrolled)
    const bx = st.over[0].bundle.rect
    for (const [x, y, t] of st.frames[0].runs[0]) { expect(x).toBeGreaterThan(bx.x - bx.w); expect(x).toBeLessThan(bx.x + 2 * bx.w); expect(y).toBeGreaterThan(bx.y - 2 * bx.h); expect(y).toBeLessThan(bx.y + 3 * bx.h); expect(t).toBeLessThanOrEqual(st.dur) }
    expect(st.world.length).toBeGreaterThan(6)
    expect(st.box.w).toBeGreaterThan(0)
    expect(st.dur).toBeGreaterThan(100)
    const pick = r.timeline.find((x: any) => x.event === 'pick')
    expect(pick).toMatchObject({ point: 1, frame: 'app/pay', bundle: { tag: expect.stringMatching(/button|span/) } })
    expect(pick.pos.x).toBeGreaterThan(0)
    expect(pick.bundle.rect.w).toBeGreaterThan(0)
    expect(typeof pick.at).toBe('number')
    const place = r.timeline.find((x: any) => x.event === 'place')
    expect(Number.isFinite(place.where.world.x) && Number.isFinite(place.where.world.y)).toBe(true)
    expect(typeof place.near).toBe('string')
    expect(r.timeline.find((x: any) => x.event === 'comment')).toMatchObject({ frame: 'app/pay', excerpt: 'the button feels small', anchor: { tag: 'button', quote: 'Pay $153.60' } })
    expect(r.timeline.find((x: any) => x.event === 'comment').queued).toBeUndefined()
    // no hover or click came from under the laser
    expect(r.timeline.filter((x: any) => x.event === 'hover' || x.event === 'click')).toEqual([])
    // its picture (10.14): the server's render of the frame with the stroke drawn on it, cropped, named by the step
    expect(st.picture).toMatch(/^p-[0-9a-f]{16}$/)
    expect(r.pictures).toContain(st.picture)
    expect(pictureSteps(r).find((x: any) => x.id === st.picture)).toMatchObject({ frame: 'app/pay', why: 'stroke', n: 1 })
    expect(pictureSteps(r).find((x: any) => x.id === st.picture).source).toBeUndefined()
    const p = await look(st.picture)
    expect(p.file).toBe(true)
    expect(p.red).toBeGreaterThan(300)
    // a crop around the stroke, not the whole frame (1280 x 800 at laptop)
    expect(p.w).toBeLessThan(1280); expect(p.h).toBe(480)
    // the frame's end picture carries the stroke too - even though the pick pictured the frame before
    const end = pictureSteps(r).find((x: any) => x.why === 'end' && x.frame === 'app/pay')
    expect(end).toMatchObject({ strokes: true })
    expect((await look(end.id)).red).toBeGreaterThan(300)
  }, 120_000)

  it('a stroke across two frames keeps both; E during a stroke ends it with the capture', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await laserOn(true)
    await sleep(1200)   // (words a second before the stroke are inside the capture)
    const a = await inFrame('n_pay', '#pay'), c = await inFrame('n_cart', '#total')
    await line(a.x, a.y, c.x, c.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.frames.length === 2)`, 5000)
    // words heard around it (as the microphone's phrase lands): joined into the stroke at the seal, those inside its
    // window only - from 1 s before it to 1.5 s after it (10.12)
    await ev(`(() => { const S = window.__mvJamCapture; const c = S.getState().caps[${JSON.stringify(id)}]; const l = c.steps.find((x) => x.event === 'laser')
      const w = [{ w: 'long', at: l.at - 3000 }, { w: 'before', at: l.at - 2000 }, { w: 'make', at: l.at - 500 }, { w: 'these', at: l.at + 100 }, { w: 'match', at: l.at + l.dur + 1000 }, { w: 'later', at: l.at + l.dur + 4000 }]
      c.steps.push({ at: w[0].at, event: 'words', text: w.map((x) => x.w).join(' '), words: w }); S.setState({ tick: S.getState().tick + 1 }); return 1 })()`)
    // pressed, moving - and E: the stroke is the capture's, ended now
    await mouse('mouseMoved', a.x, a.y - 30, { buttons: 0, button: 'none' })
    await mouse('mousePressed', a.x, a.y - 30)
    for (let i = 1; i <= 8; i++) { await mouse('mouseMoved', a.x + i * 12, a.y - 30, { buttons: 1, button: 'left' }); await sleep(16) }
    await ev(`(() => { window.__mvJamCapture.getState().end(); return 1 })()`)
    await mouse('mouseReleased', a.x + 96, a.y - 30)
    const r = await sealedRecord(id)
    const st = strokes(r)
    expect(st.map((x: any) => x.n)).toEqual([1, 2])
    expect(st[0].frames.map((f: any) => f.frame)).toEqual(['app/pay', 'app/cart'])
    expect(st[0].said).toBe('make these match')
    expect(new Set(st[0].over.map((o: any) => o.frame))).toEqual(new Set(['app/pay', 'app/cart']))
    expect(st[1].dur).toBeGreaterThan(50)
    expect(st[1].frames[0].frame).toBe('app/pay')
    // a picture of stroke 1 on each frame it crossed; the step names its own frame's
    const pics1 = pictureSteps(r).filter((x: any) => x.why === 'stroke' && x.n === 1)
    expect(pics1.map((x: any) => x.frame).sort()).toEqual(['app/cart', 'app/pay'])
    expect(st[0].picture).toBe(pics1.find((x: any) => x.frame === st[0].frame).id)
    // the stroke E ended is pictured as well
    expect(pictureSteps(r).some((x: any) => x.why === 'stroke' && x.n === 2)).toBe(true)
    // both frames touched (10.9)
    expect(Object.keys(r.sizes ?? {})).toEqual(expect.arrayContaining(['app/pay', 'app/cart']))
    await laserOn(false)
  }, 90_000)

  it('past 6 strokes: 6 stroke pictures, and the strokes after them still reach the frame\'s end picture (10.14)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await laserOn(true)
    const c = await inFrame('n_cart', '#total')
    for (let i = 0; i < 7; i++) {
      await line(c.x - c.rx, c.y + c.ry + 6 + i * 4, c.x + c.rx, c.y + c.ry + 6 + i * 4, 10)
      await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.filter((x) => x.event === 'laser').length === ${i + 1}`, 5000)
    }
    // every stroke is noted on its frame for the end picture, the 7th too
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].strokes.filter((x) => x.frame === 'app/cart').length === 7`, 8000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const st = strokes(r)
    expect(st.map((x: any) => x.n)).toEqual([1, 2, 3, 4, 5, 6, 7])
    const pics = pictureSteps(r).filter((x: any) => x.why === 'stroke')
    expect(pics.map((x: any) => x.n).sort()).toEqual([1, 2, 3, 4, 5, 6])
    expect(st.slice(0, 6).every((x: any) => /^p-[0-9a-f]{16}$/.test(x.picture))).toBe(true)
    expect(st[6].picture).toBeUndefined()
    const end = pictureSteps(r).find((x: any) => x.why === 'end' && x.frame === 'app/cart')
    expect(end).toMatchObject({ strokes: true })
    expect((await look(end.id)).red).toBeGreaterThan(300)
  }, 90_000)

  it('in play: a stroke on the stage is pictured, and the stage\'s end picture waits for it and carries it', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(() => { window.__mvStore.getState().select('n_pay'); return 1 })()`)
    await focusShell()
    await key('p')
    await until(`window.__mvStore.getState().play?.at === 'app/pay' && window.__mvStore.getState().stageShown?.at === 'app/pay' && !!document.querySelector('.sh-play-stage iframe')?.contentDocument?.querySelector('#pay')`, 30_000)
    await sleep(400)
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('stage')?.captureDoc`, 5000)
    await laserOn(true)
    const btn = await ev(`(() => {
      const f = document.querySelector('.sh-play-stage iframe'); const r = f.getBoundingClientRect(); const k = r.width / f.offsetWidth
      const e = f.contentDocument.querySelector('#pay').getBoundingClientRect()
      return { x: r.x + (e.x + e.width / 2) * k, y: r.y + (e.y + e.height / 2) * k, rx: (e.width / 2) * k, ry: (e.height / 2) * k }
    })()`)
    await loop(btn.x, btn.y, btn.rx * 1.5, btn.ry * 2.2)
    await laserOn(false)
    // E at once: the stroke's frame answers after it, and the end picture waits for that
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    // (out of play first, whatever is found below)
    await key('Escape')
    await until(`!window.__mvStore.getState().play`, 8000).catch(async () => { await focusShell(); await key('Escape'); await until(`!window.__mvStore.getState().play`, 5000) })
    const [st] = strokes(r)
    expect(st.frame).toBe('app/pay')
    expect(st.over[0].bundle.tag).toBe('button')
    expect(pictureSteps(r).find((x: any) => x.id === st.picture)).toMatchObject({ frame: 'app/pay', why: 'stroke', n: 1 })
    expect((await look(st.picture)).red).toBeGreaterThan(300)
    const end = pictureSteps(r).filter((x: any) => x.why === 'end')
    expect(end).toHaveLength(1)
    expect(end[0]).toMatchObject({ frame: 'app/pay', strokes: true })
    expect(end[0].source).toBeUndefined()
    expect((await look(end[0].id)).red).toBeGreaterThan(300)
  }, 90_000)

  it('a circle over a drawing\'s element names it - its id, the drawing\'s scene runs', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvJamCanvas.fitNode('n_flow'), 1`)
    await sleep(200)
    await until(`!window.__mvJamCanvas.cameraBusy()`, 8_000)
    await ev(`(() => { window.__mvStore.getState().select('n_flow'); return 1 })()`)
    await until(`(() => { try { return !!document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvDraw?.ready && document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvAnchorProvider?.ready() } catch { return false } })()`, 30_000)
    await sleep(400)
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await laserOn(true)
    const sel = '.sh-node[data-node="n_flow"] iframe'
    const c = await inDrawing(sel, 80 + 90, 200 + 45)
    await loop(c.x, c.y, 90 * c.k * 1.4, 45 * c.k * 1.8)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.over.length)`, 5000)
    await laserOn(false)
    await focusShell()
    await key('e')
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    expect(st.frame).toBe('sketches/flow')
    expect(st.over[0]).toMatchObject({ mark: 1, frame: 'sketches/flow', rel: 'enclosed', draw: { id: 'cart', type: 'rectangle', rev: 0 } })
    expect(st.over[0].bundle).toBeUndefined()
    // a shape with no words has no label to name
    expect(st.over[0].draw.labelId).toBeUndefined()
    expect(st.frames[0].scene[0].length).toBeGreaterThan(6)
    expect(st.frames[0].runs).toBeUndefined()
    // scene px around the element
    for (const [x, y] of st.frames[0].scene[0]) { expect(x).toBeGreaterThan(-100); expect(x).toBeLessThan(400); expect(y).toBeGreaterThan(80); expect(y).toBeLessThan(420) }
    expect(st.frames[0].box.x).toBeLessThan(90)
    // its picture is the drawing's own export with the stroke on it (10.14), stored with its provenance
    expect(st.picture).toMatch(/^p-[0-9a-f]{16}$/)
    expect(pictureSteps(r).find((x: any) => x.id === st.picture)).toMatchObject({ frame: 'sketches/flow', why: 'stroke', n: 1, source: 'drawing-export' })
    const p = await look(st.picture)
    expect(p.file).toBe(true)
    expect(p.red).toBeGreaterThan(200)
    // the stroke never joined the drawing
    expect(JSON.parse(readFileSync(join(root, 'design/scenes/sketches/flow.excalidraw'), 'utf8')).elements.map((e: any) => e.id)).toEqual(['cart', 'pay', 'label-pay', 'diag'])
  }, 90_000)

  it('a capture in a drawing opened in play: its Target pick and its strokes name the drawing\'s elements, the view is play', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(() => { window.__mvStore.getState().select('n_flow'); return 1 })()`)
    await focusShell()
    await key('p')
    await until(`(() => { try { return !!document.querySelector('.dk-playhost iframe').contentWindow.__mvDraw?.ready && document.querySelector('.dk-playhost iframe').contentWindow.__mvAnchorProvider?.ready() } catch { return false } })()`, 30_000)
    await sleep(500)
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    // its handshake went through drawing play (10.7): the instance is bound
    await until(`!!window.__mvJamInstances.get('draw-play')?.captureDoc`, 5000)
    const sel = '.dk-playhost iframe'
    // the Target: a pick on 'pay'
    await ev(`window.__mvStore.getState().setLaser(true), 1`)
    await sleep(300)
    const p = await inDrawing(sel, 520 + 90, 200 + 45)
    await click(p.x, p.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'pick')`, 5000)
    await ev(`window.__mvStore.getState().setLaser(false), 1`)
    // a stroke around 'cart'
    await laserOn(true)
    const c = await inDrawing(sel, 80 + 90, 200 + 45)
    await loop(c.x, c.y, 90 * c.k * 1.4, 45 * c.k * 1.8)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.over.length)`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    expect(r.timeline.find((x: any) => x.event === 'view').view).toMatchObject({ frames: ['sketches/flow'], mode: 'play' })
    // a shape's words are its bound text element: the pick names it with the shape (spec 40, the real-agent trial)
    expect(r.timeline.find((x: any) => x.event === 'pick')).toMatchObject({ frame: 'sketches/flow', bundle: { draw: { id: 'pay', type: 'rectangle', label: 'Pay', labelId: 'label-pay' } } })
    expect(strokes(r)[0].over[0]).toMatchObject({ frame: 'sketches/flow', draw: { id: 'cart' } })
    // its picture is the drawing's own export, from the drawing in play
    expect(pictureSteps(r).find((x: any) => x.id === strokes(r)[0].picture)).toMatchObject({ frame: 'sketches/flow', why: 'stroke', source: 'drawing-export' })
    expect(r.sizes?.['sketches/flow']?.play).toBe(true)
    await ev(`document.querySelector('.dk-playhost iframe').contentWindow.focus()`)
    await key('Escape')
    await until(`!document.querySelector('.dk-playhost')`, 8000).catch(async () => { await key('Escape'); await until(`!document.querySelector('.dk-playhost')`, 5000) })
  }, 90_000)

  it('E from inside a drawing being edited sends the capture - its letters are the capture\'s while it records (10.2)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const r0 = await ev(`(() => { const r = document.querySelector('.sh-node[data-node="n_flow"]').getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
    const at = { x: r0.x + r0.w * 0.85, y: r0.y + r0.h * 0.8 }
    await click(at.x, at.y)
    await mouse('mousePressed', at.x, at.y, { clickCount: 1 }); await mouse('mouseReleased', at.x, at.y, { clickCount: 1 })
    await mouse('mousePressed', at.x, at.y, { clickCount: 2 }); await mouse('mouseReleased', at.x, at.y, { clickCount: 2 })
    await until(`document.querySelector('.sh-app').classList.contains('drawing')`, 10_000)
    await until(`document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvDraw.engine.appState().viewModeEnabled === false`, 10_000)
    await sleep(200)
    expect(await ev(`document.activeElement?.tagName`)).toBe('IFRAME')
    // not recording: E is Excalidraw's (the eraser)
    await key('e')
    await until(`document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvDraw.engine.appState().activeTool.type === 'eraser'`, 3000)
    await key('v')
    await until(`document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvDraw.engine.appState().activeTool.type === 'selection'`, 3000)
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await ev(`document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.focus()`)
    await sleep(150)
    // recording: E sends it, from inside the drawing - and Excalidraw's tool stays as it was
    await key('e')
    const r = await sealedRecord(id)
    expect(r.id).toBe(id)
    expect(await ev(`window.__mvJamCapture.getState().current`)).toBe(null)
    expect(await ev(`document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvDraw.engine.appState().activeTool.type`)).toBe('selection')
  }, 90_000)

  // (last: a second visit to play leaves the canvas camera where the drawing tests above cannot find their drawing)
  it('in play: a path probe\'s reply handled after the stage moved on is not taken - the stroke says what it went over is not known (code review r2 #9)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(() => { window.__mvStore.getState().select('n_pay'); return 1 })()`)
    await focusShell()
    await key('p')
    await until(`window.__mvStore.getState().play?.at === 'app/pay' && window.__mvStore.getState().stageShown?.at === 'app/pay' && !!document.querySelector('.sh-play-stage iframe')?.contentDocument?.querySelector('#pay')`, 30_000)
    await sleep(400)
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('stage')?.captureDoc`, 5000)
    // the stage's showing moves on as its reply reaches the shell - a navigation between the stage posting it and the
    // shell handling it (the reply itself still echoes the showing it was asked about)
    // (the stage posts through the shell's postMessage: a wrapper made in the stage's own realm keeps the message's source
    // the stage, and moves its showing on right after the reply is posted - before the shell handles it)
    await ev(`(() => {
      const w = document.querySelector('.sh-play-stage iframe').contentWindow; const orig = window.postMessage
      window.__r2moved = 0
      window.postMessage = new w.Function('orig', 'shell', 'stage', 'return function (m, o) { const r = orig.call(shell, m, o); if (m && m.type === "sh:probe-path-reply" && !shell.__r2moved) { shell.__r2moved = 1; stage.__mvStage.seq += 1; shell.postMessage = orig } return r }')(orig, window, w)
      return 1
    })()`)
    await laserOn(true)
    const btn = await ev(`(() => {
      const f = document.querySelector('.sh-play-stage iframe'); const r = f.getBoundingClientRect(); const k = r.width / f.offsetWidth
      const e = f.contentDocument.querySelector('#pay').getBoundingClientRect()
      return { x: r.x + (e.x + e.width / 2) * k, y: r.y + (e.y + e.height / 2) * k, rx: (e.width / 2) * k, ry: (e.height / 2) * k }
    })()`)
    await loop(btn.x, btn.y, btn.rx * 1.5, btn.ry * 2.2)
    await laserOn(false)
    await until(`window.__r2moved === 1`, 5000)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    await key('Escape')
    await until(`!window.__mvStore.getState().play`, 8000).catch(async () => { await focusShell(); await key('Escape'); await until(`!window.__mvStore.getState().play`, 5000) })
    const [st] = strokes(r)
    expect(st.over).toEqual([])
    expect(r.timeline.some((x: any) => x.event === 'missing' && /stroke 1 on app\/pay: the screen changed/.test(x.what))).toBe(true)
  }, 90_000)

  /** a node fitted to the screen and on it - fitted again while a camera move left over from leaving play overrides it */
  const showNode = async (key: string) => {
    const t = Date.now()
    while (Date.now() - t < 15_000) {
      await ev(`window.__mvJamCanvas.fitNode(${JSON.stringify(key)}), 1`)
      await sleep(300)
      await until(`!window.__mvJamCanvas.cameraBusy()`, 8_000)
      const on = await ev(`(() => { const r = document.querySelector('.sh-node[data-node="${key}"] iframe')?.getBoundingClientRect(); return !!r && r.x >= 0 && r.y >= 0 && r.right <= innerWidth && r.bottom <= innerHeight })()`)
      if (on) return
    }
    throw new Error(`${key} never came on screen`)
  }
  /** a path probe asked of a frame straight (as the shell asks it), its reply heard in the shell */
  const askPath = (sel: string, msg: Record<string, unknown>) => ev(`new Promise((res) => {
    const f = document.querySelector(${JSON.stringify(sel)}); const rid = 'pp-test-' + Math.random().toString(36).slice(2)
    const on = (e) => { if (e.data?.type === 'sh:probe-path-reply' && e.data.requestId === rid) { removeEventListener('message', on); res(e.data) } }
    addEventListener('message', on)
    f.contentWindow.postMessage({ type: 'sh:probe-path', id: 'cap-test', requestId: rid, key: 'k', doc: 'd', seq: 1, ...${JSON.stringify(msg)} }, location.origin)
    setTimeout(() => res(null), 3000)
  })`)

  it('a path probe reads each run on its own - nothing is crossed in the time a stroke spent outside the frame - on a code frame and on a drawing (code review r2 #4)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // two visits either side of the Pay button, level with it: joined, the gap between them runs over it
    const box = await ev(`(() => { const e = document.querySelector('.sh-node[data-node="n_pay"] iframe.sh-live').contentDocument.querySelector('#pay').getBoundingClientRect(); return { x: e.x, y: e.y, w: e.width, h: e.height } })()`)
    const y = box.y + box.h / 2
    const pts = [[box.x - 100, y, 0], [box.x - 40, y, 100], [box.x + box.w + 40, y, 900], [box.x + box.w + 100, y, 1000]]
    const tagsOf = (r: any) => (r?.hits ?? []).map((h: any) => h.bundle?.el?.semantics?.tag)
    const joined = await askPath('.sh-node[data-node="n_pay"] iframe.sh-live', { points: pts })
    expect(tagsOf(joined)).toContain('button')
    const apart = await askPath('.sh-node[data-node="n_pay"] iframe.sh-live', { points: pts, lens: [2, 2] })
    expect(apart).not.toBeNull()
    expect(tagsOf(apart)).not.toContain('button')
    // a drawing, in its scene units (as the shell keeps them): either side of `pay` (520..700 x 200..290)
    await until(`(() => { try { return document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvAnchorProvider?.ready() } catch { return false } })()`, 30_000)
    const scene = [[440, 245, 0], [480, 245, 100], [740, 245, 900], [780, 245, 1000]]
    const dj = await askPath('.sh-node[data-node="n_flow"] iframe', { points: scene, space: 'scene' })
    expect((dj?.hits ?? []).map((h: any) => h.draw?.id)).toContain('pay')
    // a shape's words are its bound text element: its id goes with the shape's
    expect((dj?.hits ?? []).find((h: any) => h.draw?.id === 'pay')?.draw.labelId).toBe('label-pay')
    const da = await askPath('.sh-node[data-node="n_flow"] iframe', { points: scene, space: 'scene', lens: [2, 2] })
    expect(da).not.toBeNull()
    expect((da.hits ?? []).map((h: any) => h.draw?.id)).not.toContain('pay')
    expect(da.scene.map((p: number[]) => p.slice(0, 2))).toEqual(scene.map((p) => p.slice(0, 2)))
  }, 60_000)

  it('a crossed element keeps where the stroke met it: a code frame\'s probe says it, and a real stroke across a drawing\'s diagonal arrow records it on the arrow, not on its box (Codex r6)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // the DOM probe: along a line level with Pay, from 100 px left of it to 100 px right - it met the button at its left edge
    const box = await ev(`(() => { const e = document.querySelector('.sh-node[data-node="n_pay"] iframe.sh-live').contentDocument.querySelector('#pay').getBoundingClientRect(); return { x: e.x, y: e.y, w: e.width, h: e.height } })()`)
    const y = box.y + box.h / 2, len = box.w + 200
    const dom = await askPath('.sh-node[data-node="n_pay"] iframe.sh-live', { points: [[box.x - 100, y, 0], [box.x + box.w + 100, y, 1000]] })
    const btn = (dom?.hits ?? []).find((h: any) => h.bundle?.el?.semantics?.tag === 'button')
    expect(btn?.rel, JSON.stringify(dom)).toBe('crossed')
    expect(Math.abs(box.x - 100 + btn.along * len - box.x)).toBeLessThanOrEqual(15)
    // a real stroke on the drawing, right to left along y 555 (it points at nothing): it meets the arrow at (710, 555)
    await ev(`window.__mvJamCanvas.fitNode('n_flow'), 1`)
    await sleep(200)
    await until(`!window.__mvJamCanvas.cameraBusy()`, 8_000)
    await ev(`(() => { window.__mvStore.getState().select('n_flow'); return 1 })()`)
    await until(`(() => { try { return document.querySelector('.sh-node[data-node="n_flow"] iframe').contentWindow.__mvAnchorProvider?.ready() } catch { return false } })()`, 30_000)
    await sleep(300)
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await laserOn(true)
    const sel = '.sh-node[data-node="n_flow"] iframe'
    const a = await inDrawing(sel, 800, 555), z = await inDrawing(sel, 450, 555)
    await line(a.x, a.y, z.x, z.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.over.some((o) => o.draw?.id === 'diag'))`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const o = strokes(r)[0].over.find((x: any) => x.draw?.id === 'diag')
    expect(o, JSON.stringify(strokes(r)[0].over)).toMatchObject({ rel: 'crossed', frame: 'sketches/flow' })
    // on the arrow, in the drawing's scene units (its box it entered at x 760)
    expect(Math.abs(o.pos.x - 710)).toBeLessThan(16); expect(Math.abs(o.pos.y - 555)).toBeLessThan(6)
    // and its picture was taken with it
    expect(pictureSteps(r).find((x: any) => x.id === strokes(r)[0].picture)).toMatchObject({ frame: 'sketches/flow', why: 'stroke', source: 'drawing-export' })
  }, 90_000)

  it('a stroke keeps where it was at each pointer event: the frame scrolled halfway through moves none of its points (code review r2 #5)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await showNode('n_long')
    await ev(`(() => { window.__mvStore.getState().select('n_long'); return 1 })()`)
    await until(`!!document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live')?.contentDocument?.querySelector('#top')`, 30_000)
    await sleep(300)
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('n_long')?.captureDoc`, 5000)
    await laserOn(true)
    const fr = await ev(`(() => { const f = document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live'); const r = f.getBoundingClientRect(); return { x: r.x, y: r.y, k: r.width / f.offsetWidth } })()`)
    const at = (vx: number, vy: number) => [fr.x + vx * fr.k, fr.y + vy * fr.k] as const
    // down the frame at x 300 from y 200 to 400 (frame px), then the frame scrolls 500, then on to x 600
    const [x0, y0] = at(300, 200)
    await mouse('mouseMoved', x0, y0, { buttons: 0, button: 'none' })
    await mouse('mousePressed', x0, y0)
    for (let i = 1; i <= 10; i++) { const [x, yy] = at(300, 200 + i * 20); await mouse('mouseMoved', x, yy, { buttons: 1, button: 'left' }); await sleep(14) }
    await ev(`document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live').contentWindow.scrollTo(0, 500), 1`)
    await sleep(60)
    for (let i = 1; i <= 10; i++) { const [x, yy] = at(300 + i * 30, 400); await mouse('mouseMoved', x, yy, { buttons: 1, button: 'left' }); await sleep(14) }
    const [x1, y1] = at(600, 400)
    await mouse('mouseReleased', x1, y1)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser')`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    const run = st.frames.find((f: any) => f.frame === 'app/long').runs.flat()
    // its first point where it was drawn (scroll 0), its last 500 px further down the document (scrolled by then)
    expect(Math.abs(run[0][0] - 300)).toBeLessThan(3)
    expect(Math.abs(run[0][1] - 200)).toBeLessThan(3)
    expect(Math.abs(run.at(-1)[0] - 600)).toBeLessThan(3)
    expect(Math.abs(run.at(-1)[1] - 900)).toBeLessThan(3)
    await ev(`document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live').contentWindow.scrollTo(0, 0), 1`)
  }, 60_000)

  it('a frame scrolled sideways: a stroke on it is kept in its document px both ways - its runs, its probe and its mark\'s box (Codex r5)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await showNode('n_long')
    await ev(`(() => { window.__mvStore.getState().select('n_long'); return 1 })()`)
    await until(`!!document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live')?.contentDocument?.querySelector('#far')`, 30_000)
    const win = `document.querySelector('.sh-node[data-node="n_long"] iframe.sh-live').contentWindow`
    await ev(`${win}.scrollTo(800, 0), 1`)
    await until(`${win}.scrollX === 800`, 3000)
    await sleep(200)
    // the button's box in the frame's document px (its viewport box + the scroll)
    const doc = await ev(`(() => { const w = ${win}; const e = w.document.querySelector('#far').getBoundingClientRect(); return { x: e.x + w.scrollX, y: e.y + w.scrollY, w: e.width, h: e.height } })()`)
    expect(doc.x).toBeGreaterThan(1000)
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('n_long')?.captureDoc`, 5000)
    await laserOn(true)
    const far = await inFrame('n_long', '#far')
    await loop(far.x, far.y, far.rx * 1.6, far.ry * 2.2)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser' && x.over.length)`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    // what it went over: the button the probe found at the document points moved back by both scrolls
    expect(st.over[0]).toMatchObject({ rel: 'enclosed', frame: 'app/long' })
    expect(st.over[0].bundle.tag).toBe('button')
    // its box in document px: x 1220, never the viewport's 420
    expect(Math.abs(st.over[0].bundle.rect.x - doc.x)).toBeLessThan(2)
    expect(Math.abs(st.over[0].bundle.rect.y - doc.y)).toBeLessThan(2)
    // its runs around the button, in the same space
    const run = st.frames.find((f: any) => f.frame === 'app/long').runs.flat()
    const xs = run.map((p: number[]) => p[0])
    expect(Math.min(...xs)).toBeLessThan(doc.x)
    expect(Math.max(...xs)).toBeGreaterThan(doc.x + doc.w)
    expect(Math.min(...xs)).toBeGreaterThan(doc.x - doc.w)
    await ev(`${win}.scrollTo(0, 0), 1`)
  }, 60_000)

  it('a resumed capture sealed as the page goes, past the 60 kB a going page can send: its inherited strokes go whole, only the new ones lose their paths, and it lands as the continuation (code review r2 #1)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await showNode('n_pay')
    await ev(`(() => { window.__mvStore.getState().select('n_pay'); return 1 })()`)
    await focusShell()
    await startCapture()
    const a = await ev(`window.__mvJamCapture.getState().current`)
    await laserOn(true)
    const btn = await inFrame('n_pay', '#pay')
    await loop(btn.x, btn.y, btn.rx * 1.5, btn.ry * 2.2)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(a)}].steps.some((x) => x.event === 'laser' && x.over.length)`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(true), 1`)
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(a)} && c.state === 'draft')`, 30_000)
    await ev(`(window.__mvJamUi.getState().close(), 1)`)
    // Resume, one stroke more - then strokes with long paths (8 frames of 4 runs each), to pass the 60 kB
    await ev(`(window.__mvJamCapture.getState().resume(${JSON.stringify(a)}), 1)`)
    await until(`!!window.__mvJamCapture.getState().current && window.__mvJamCapture.getState().current !== ${JSON.stringify(a)}`, 10_000)
    const bId = await ev(`window.__mvJamCapture.getState().current`)
    await showNode('n_pay')
    const btn2 = await inFrame('n_pay', '#pay')
    await laserOn(true)
    await loop(btn2.x, btn2.y, btn2.rx * 1.5, btn2.ry * 2.2)
    await until(`(() => { const c = window.__mvJamCapture.getState().caps[${JSON.stringify(bId)}]; return c.steps.some((x) => x.event === 'laser' && x.at > c.resumes.at) && c.probes === 0 })()`, 5000)
    await laserOn(false)
    const sizes = await ev(`(() => {
      const c = window.__mvJamCapture.getState().caps[${JSON.stringify(bId)}]
      const st = c.steps.find((x) => x.event === 'laser' && x.at > c.resumes.at)
      const run = Array.from({ length: 32 }, (_, i) => [100 + i * 7.3, 200 + i * 3.1, i * 20])
      for (let i = 0; i < 5; i++) c.steps.push({ ...st, n: 50 + i, at: st.at + 1 + i, over: [], frames: Array.from({ length: 8 }, () => ({ frame: 'app/pay', runs: [run, run, run, run] })) })
      return { inherited: JSON.stringify(c.steps.filter((x) => x.at < c.resumes.at)).length, all: JSON.stringify(c.steps).length }
    })()`)
    expect(sizes.all).toBeGreaterThan(70_000)
    expect(sizes.inherited).toBeLessThan(40_000)
    // the page goes (the back-forward cache: it stays to hear the answer)
    await ev(`window.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: true })), 1`)
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(bId)} && c.state === 'draft')`, 30_000)
    const r = await sealedRecord(bId)
    expect(r.context.resumes.id).toBe(a)
    const old = strokes(r).filter((x: any) => x.at < r.context.resumes.at)
    const added = strokes(r).filter((x: any) => x.at > r.context.resumes.at)
    expect(old).toHaveLength(1)
    expect(old[0].frames[0].runs.length).toBeGreaterThan(0)
    expect(old[0].world.length).toBeGreaterThan(0)
    expect(added.length).toBe(6)
    for (const x of added) { expect(x.frames.every((f: any) => !f.runs)).toBe(true); expect(x.world).toBeUndefined() }
    // the draft it resumed made way for it; nothing is left to send
    await until(`!(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(a)} && c.state === 'draft') && !window.__mvJamCapture.getState().unsent.length`, 15_000)
    await ev(`window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })), 1`)
    await ev(`(() => { const q = window.__mvJamQueue.getState(); const c = (q.cards ?? []).find((x) => x.id === ${JSON.stringify(bId)}); return c ? q.act(c, 'drop') : 1 })()`)
  }, 90_000)

  /** the capture's card dropped, its panel closed */
  const dropCard = async (id: string) => {
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)})`, 30_000)
    await ev(`(async () => { const q = window.__mvJamQueue.getState(); const c = (q.cards ?? []).find((x) => x.id === ${JSON.stringify(id)}); if (c) await q.act(c, 'drop'); window.__mvJamUi.getState().close(); return 1 })()`)
  }

  it('a press held still lasts as long as it is held: its duration, its dwell, run to the release (code review r3 #3)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await showNode('n_pay')
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('n_pay')?.captureDoc`, 5000)
    await laserOn(true)
    const btn = await inFrame('n_pay', '#pay')
    // pressed on the button, held 1.5 s without a move, released where it was
    await mouse('mouseMoved', btn.x, btn.y, { buttons: 0, button: 'none' })
    await mouse('mousePressed', btn.x, btn.y)
    await sleep(1500)
    await mouse('mouseReleased', btn.x, btn.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser')`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    expect(st.dur).toBeGreaterThan(1300)
    expect(st.dwell?.length).toBe(1)
    expect(st.dwell[0].ms).toBeGreaterThan(1000)
    expect(st.dwell[0].frame).toBe('app/pay')
    // pointed at the button's label, for as long as it was held
    expect(st.over[0]).toMatchObject({ frame: 'app/pay', rel: 'pointed-at', bundle: { quote: 'Pay $153.60' } })
    expect(st.over[0].ms).toBeGreaterThan(1000)
    await dropCard(id)
  }, 60_000)

  it('a stroke whose frame reloads under it is never probed against the new document: what it went over is not known (code review r3 #4)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await showNode('n_pay')
    await focusShell()
    await startCapture()
    const id = await ev(`window.__mvJamCapture.getState().current`)
    await until(`!!window.__mvJamInstances.get('n_pay')?.captureDoc`, 5000)
    const before = await ev(`window.__mvJamInstances.get('n_pay').captureDoc`)
    await laserOn(true)
    const btn = await inFrame('n_pay', '#pay')
    // into the frame left of the button, then the frame reloads and handshakes again, then on across the button
    const y = btn.y
    await mouse('mouseMoved', btn.x - btn.rx - 80, y, { buttons: 0, button: 'none' })
    await mouse('mousePressed', btn.x - btn.rx - 80, y)
    for (let i = 1; i <= 4; i++) { await mouse('mouseMoved', btn.x - btn.rx - 80 + i * 10, y, { buttons: 1, button: 'left' }); await sleep(14) }
    await ev(`(document.querySelector('.sh-node[data-node="n_pay"] iframe.sh-live').contentWindow.location.reload(), 1)`)
    await until(`(() => { const c = window.__mvJamInstances.get('n_pay')?.captureDoc; return !!c && c !== ${JSON.stringify(before)} && !!document.querySelector('.sh-node[data-node="n_pay"] iframe.sh-live')?.contentDocument?.querySelector('#pay') })()`, 15_000)
    const btn2 = await inFrame('n_pay', '#pay')
    for (let i = 1; i <= 16; i++) { await mouse('mouseMoved', btn2.x - btn2.rx - 40 + ((btn2.rx * 2 + 80) * i) / 16, btn2.y, { buttons: 1, button: 'left' }); await sleep(14) }
    await mouse('mouseReleased', btn2.x + btn2.rx + 40, btn2.y)
    await until(`window.__mvJamCapture.getState().caps[${JSON.stringify(id)}].steps.some((x) => x.event === 'laser')`, 5000)
    await laserOn(false)
    await ev(`window.__mvJamCapture.getState().end(), 1`)
    const r = await sealedRecord(id)
    const [st] = strokes(r)
    expect(st.frames.map((f: any) => f.frame)).toContain('app/pay')
    expect(st.over.filter((o: any) => o.frame === 'app/pay')).toEqual([])
    expect(r.timeline.some((x: any) => x.event === 'missing' && /stroke 1 on app\/pay: the frame reloaded under it/.test(x.what))).toBe(true)
    await dropCard(id)
  }, 60_000)
})
