/**
 * Spec 40 sections 2 and 3 - the Target, end to end: a real `marver dev`, a real Chrome, real files.
 * On the empty canvas: a black crosshair and the black card reading only the world coordinates; a click copies them
 * with the frames around them, and the card says "Coordinates copied" for 2 s; `boards place --at` then puts a frame at
 * that point, and it stays there through a tidy and a reload (10.16). Inside a frame the card and the copy gain the
 * frame-local point. On a drawing the Target names and copies the element under it (describeAt), Inspect outlines every
 * element (outlineAll), and a drawing opened in play works the same (10.7).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'

const rect = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id, type: 'rectangle', x, y, width: 180, height: 84, angle: 0, strokeColor: '#1971c2', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra,
})
const label = (id: string, container: string, text: string, x: number, y: number) => ({
  id, type: 'text', x, y, width: 60, height: 25, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid', strokeWidth: 2,
  strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: null, seed: 9, version: 1, versionNonce: 9, isDeleted: false,
  boundElements: null, updated: 1, link: null, locked: false, text, originalText: text, fontSize: 20, fontFamily: 5, textAlign: 'center',
  verticalAlign: 'middle', containerId: container, autoResize: true, lineHeight: 1.25, index: 'a2',
})
const DRAWING = {
  type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, epoch: 'e1', title: 'Checkout flow', size: { w: 960, h: 640 }, view: { x: 0, y: 0, zoom: 1 } },
  elements: [
    rect('rect-login', 285, 304, { index: 'a0', boundElements: [{ id: 'txt-login', type: 'text' }] }),
    rect('rect-cart', 80, 110, { index: 'a1', seed: 2, versionNonce: 2, width: 150, height: 90 }),
    label('txt-login', 'rect-login', 'Login', 345, 333),
  ],
  appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
const frame = (words: string) => `export default function F() { return <main style={{ padding: 40 }}><h1>${words}</h1><button style={{ fontSize: 28 }}>Pay $153.60</button></main> }\n`
const BOARD = {
  version: 1, name: 'checkout', auto: false,
  nodes: [
    { key: 'n_cart', frame: 'checkout/02-cart', x: 1440, y: 0, w: 1280, h: 800 },
    { key: 'n_pay', frame: 'checkout/03-pay', x: 2880, y: 0, w: 1280, h: 800 },
    { key: 'n_flow', frame: 'sketches/flow', x: 0, y: 1200, w: 960, h: 640 },
  ],
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the Target (spec 40), in a real browser', () => {
  let root = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  beforeAll(async () => {
    root = fixtureRoot('mv-target-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/checkout/02-cart.tsx': frame('Cart'),
      'design/scenes/checkout/03-pay.tsx': frame('Pay'),
      'design/scenes/checkout/04-new.tsx': frame('New'),
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/checkout.json': JSON.stringify(BOARD),
    })
    dev = await startDev(root)
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
  }, 120_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    await dev?.stop()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000): Promise<any> => { const t = Date.now(); let last: unknown; while (Date.now() - t < ms) { last = await ev(x).catch(() => false); if (last) return last; await sleep(150) } throw new Error(`timed out: ${x} (last ${JSON.stringify(last)})`) }
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
    b!.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1, ...extra }, s)
  const hover = async (x: number, y: number) => { await mouse('mouseMoved', x - 3, y - 2); await sleep(60); await mouse('mouseMoved', x, y); await sleep(60) }
  const click = async (x: number, y: number) => { await hover(x, y); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y) }
  /** what the Target copied: the shell's clipboard write, recorded (the clipboard itself needs a focused page) */
  const copies = () => ev(`window.__copies`)
  const stubClipboard = () => ev(`(window.__copies = [], navigator.clipboard.writeText = (t) => { window.__copies.push(t); return Promise.resolve() }, 1)`)
  /** the world point under a page pixel, on the camera as it is drawn now */
  const worldOf = (x: number, y: number) => ev(`(() => { const t = window.__mvJamCanvas.transform(); const r = document.querySelector('.sh-canvas').getBoundingClientRect(); return { x: Math.round((${x} - r.left - t.x) / t.s), y: Math.round((${y} - r.top - t.y) / t.s) } })()`)
  const pageOf = (wx: number, wy: number) => ev(`(() => { const t = window.__mvJamCanvas.transform(); const r = document.querySelector('.sh-canvas').getBoundingClientRect(); return { x: Math.round(r.left + t.x + ${wx} * t.s), y: Math.round(r.top + t.y + ${wy} * t.s) } })()`)
  const settle = () => until(`!window.__mvJamCanvas.cameraBusy()`, 5000).then(() => sleep(250))
  const DRAW = 'iframe[data-kind="draw"]'
  const drawPage = (sel: string, x: number, y: number) => ev(`(() => { const f = document.querySelector(${JSON.stringify(sel)}); const r = f.getBoundingClientRect(); const p = f.contentWindow.__mvDraw.engine.toView(${x}, ${y}); const k = r.width / f.offsetWidth; return { x: r.x + p.x * k, y: r.y + p.y * k } })()`)
  const frameLabel = (sel: string) => ev(`document.querySelector(${JSON.stringify(sel)})?.contentDocument?.getElementById('mv-laser-label')?.textContent ?? ''`)

  it('on the empty canvas: a black crosshair, the black card reading only x and y, and a click copies them with the frames around them', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(s, `${dev!.origin}/#/b/checkout`)
    await until(`window.__mvStore?.getState().nodes.length === 3 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvJamCanvas`, 60_000)
    await settle()
    await stubClipboard()
    await ev(`window.__mvStore.getState().setLaser(true)`)
    await until(`document.body.classList.contains('sh-targeting') && !!document.querySelector('.sh-canvas #sh-target-card')`)
    // the cursor: the Target's reticle in black (#141418) with its white halo
    expect(await ev(`getComputedStyle(document.querySelector('.sh-canvas')).cursor`)).toMatch(/data:image\/svg\+xml.*141418.* 12 12, crosshair/)
    // the gap between 02-cart (ends at 2720) and 03-pay (starts at 2880), at y 120
    const p = await pageOf(2800, 120)
    await hover(p.x, p.y)
    const w = await worldOf(p.x, p.y)
    await until(`document.querySelector('#sh-target-card.on')?.textContent === ${JSON.stringify(`x ${w.x} · y ${w.y}`)}`, 5000)
    // the frame's card's own look: the black card, below and right of the pointer
    const look = await ev(`(() => { const c = document.getElementById('sh-target-card'); const r = c.getBoundingClientRect(); const st = getComputedStyle(c); return { bg: st.backgroundColor, color: st.color, left: r.left, top: r.top } })()`)
    expect(look.bg).toBe('rgba(20, 20, 24, 0.92)')
    expect(look.color).toBe('rgb(255, 255, 255)')
    expect(Math.abs(look.left - p.x)).toBeLessThan(2)
    expect(look.top - p.y).toBeGreaterThanOrEqual(16)
    // moving rewrites the card in place - the same element, no re-render
    await ev(`(window.__card = document.getElementById('sh-target-card'), 1)`)
    await hover(p.x + 6, p.y + 3)
    const w2 = await worldOf(p.x + 6, p.y + 3)
    await until(`document.getElementById('sh-target-card').textContent === ${JSON.stringify(`x ${w2.x} · y ${w2.y}`)} && document.getElementById('sh-target-card') === window.__card`, 5000)
    // the click: the coordinates and the neighbours are copied; the card says so, with the clipboard icon, for 2 s
    // (the copied pop is held at its first frame until it is measured below, whatever the machine's load)
    await ev(`(() => { const s = document.createElement('style'); s.id = 't-hold-pop'; s.textContent = '#sh-target-card.copied { animation-play-state: paused !important }'; document.head.appendChild(s); return 1 })()`)
    await click(p.x, p.y)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toBe(`[checkout] canvas (${w.x}, ${w.y}) · between checkout/02-cart and checkout/03-pay`)
    await until(`document.getElementById('sh-target-card').textContent === 'Coordinates copied' && !!document.querySelector('#sh-target-card svg')`, 3000)
    // the copied pop happens where the card is: held at its first frame, the card is still under the click, not
    // flown in from the window's corner (the pop's transform once replaced the place)
    const popped = await ev(`(() => { const c = document.getElementById('sh-target-card'); const a = c.getAnimations()[0]; if (a) a.currentTime = 0; const r = c.getBoundingClientRect(); document.getElementById('t-hold-pop').remove(); a?.finish(); return { anim: !!a, cx: r.left + r.width / 2, top: r.top, w: r.width } })()`)
    expect(popped.anim).toBe(true)
    expect(Math.abs(popped.cx - (p.x + popped.w / 2 / 0.85))).toBeLessThan(popped.w * 0.2 + 4)
    expect(popped.top - p.y).toBeGreaterThanOrEqual(12)
    await hover(p.x + 10, p.y + 10)
    expect(await ev(`document.getElementById('sh-target-card').textContent`)).toBe('Coordinates copied')   // it holds while the pointer moves
    await sleep(2300)
    await hover(p.x + 12, p.y + 10)
    await until(`/^x -?\\d+ · y -?\\d+$/.test(document.getElementById('sh-target-card').textContent)`, 3000)
    // beside the lane's last frame
    const q = await pageOf(4280, 300)
    await stubClipboard()
    await click(q.x, q.y)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toMatch(/^\[checkout\] canvas \(\d+, \d+\) · 1\d\d right of checkout\/03-pay$/)
  }, 120_000)

  it('boards place --at puts a frame at the copied point; it stays there through a tidy and a reload', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const out = await new Promise<string>((res) => execFile(process.execPath, [CLI, 'boards', 'place', 'checkout', 'checkout/04-new', '--at', '2800,1000', '--root', root], (err, o, e) => res(err ? `ERR ${e}` : o)))
    expect(out).toMatch(/\+ checkout\/04-new on checkout at 2800,1000/)
    const node = `window.__mvStore.getState().nodes.find((n) => n.frame === 'checkout/04-new')`
    await until(`(() => { const n = ${node}; return !!n && n.x === 2800 && n.y === 1000 && n.placed === true })()`, 20_000)
    // a tidy (U) lays the board out again: every other frame moves, the user-placed one stays
    await ev(`window.__mvStore.getState().setLaser(false)`)
    await ev(`window.__mvStore.getState().runTidy()`)
    await sleep(600)
    expect(await ev(`(() => { const n = ${node}; return [n.x, n.y] })()`)).toEqual([2800, 1000])
    expect(await ev(`window.__mvStore.getState().nodes.find((n) => n.frame === 'checkout/02-cart').x`)).not.toBe(1440)
    // the tidy's save keeps the mark, and a reload opens it where it was put
    await until(`!window.__mvStore.getState().dirty`, 10_000)
    expect(JSON.parse(readFileSync(join(root, 'design/boards/checkout.json'), 'utf8')).nodes.find((n: any) => n.frame === 'checkout/04-new')).toMatchObject({ x: 2800, y: 1000, placed: true })
    await b.go(s, `${dev!.origin}/#/b/checkout`)
    await until(`window.__mvStore?.getState().nodes.length === 4`, 60_000)
    expect(await ev(`(() => { const n = ${node}; return [n.x, n.y, n.placed] })()`)).toEqual([2800, 1000, true])
    // put the board back as the next tests expect it
    writeFileSync(join(root, 'design/boards/checkout.json'), JSON.stringify(BOARD))
    await until(`window.__mvStore.getState().nodes.length === 3 && window.__mvStore.getState().nodes.find((n) => n.frame === 'checkout/02-cart').x === 1440`, 20_000)
  }, 120_000)

  it('inside a frame the card and the copy gain the frame-local point', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await until(`window.__mvStore.getState().nodes.every((n) => n.status === 'ready')`, 60_000)
    await ev(`window.__mvJamCanvas.fitNode('n_pay')`)
    await settle()
    await stubClipboard()
    await ev(`window.__mvStore.getState().setLaser(true)`)
    const PAY = 'iframe[src*="03-pay"]'
    await until(`!!document.querySelector(${JSON.stringify(PAY)})`)
    const bt = await ev(`(() => { const f = document.querySelector(${JSON.stringify(PAY)}); const r = f.getBoundingClientRect(); const k = r.width / f.offsetWidth; const q = f.contentDocument.querySelector('button').getBoundingClientRect(); return { x: Math.round(r.x + (q.x + 12) * k), y: Math.round(r.y + (q.y + q.height / 2) * k), k, fx: r.x, fy: r.y } })()`)
    await hover(bt.x, bt.y)
    // the shell's card is the empty canvas's only: over a frame, the frame's own card speaks
    await until(`!document.querySelector('#sh-target-card.on')`, 3000)
    const lx = Math.round((bt.x - bt.fx) / bt.k), ly = Math.round((bt.y - bt.fy) / bt.k)
    const text: string = await until(`(() => { const t = document.querySelector(${JSON.stringify(PAY)}).contentDocument.getElementById('mv-laser-label')?.textContent ?? ''; return /^button · .+ · \\d+, \\d+$/.test(t) && t })()`, 5000)
    const [fx, fy] = text.split(' · ').pop()!.split(', ').map(Number)
    expect(Math.abs(fx - lx)).toBeLessThanOrEqual(2)
    expect(Math.abs(fy - ly)).toBeLessThanOrEqual(2)
    // the frame's cursor is the same black reticle as the canvas's
    expect(await ev(`getComputedStyle(document.querySelector(${JSON.stringify(PAY)}).contentDocument.querySelector('button')).cursor`)).toMatch(/141418/)
    await click(bt.x, bt.y)
    await until(`window.__copies.length === 1`, 5000)
    const copied: string = (await copies())[0]
    expect(copied).toMatch(/^\[checkout ▸ checkout\]  \S*03-pay\.tsx · .*button.* · \d+, \d+$/)
    const [cx, cy] = copied.split(' · ').pop()!.split(', ').map(Number)
    expect(Math.abs(cx - lx)).toBeLessThanOrEqual(2)
    expect(Math.abs(cy - ly)).toBeLessThanOrEqual(2)
    await until(`(document.querySelector(${JSON.stringify(PAY)}).contentDocument.getElementById('mv-laser-label')?.textContent ?? '') === 'Address copied'`, 3000)
  }, 120_000)

  it('on a drawing: the element under the pointer is outlined and named with its scene point; a click copies its address; the paper reads paper', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvStore.getState().setLaser(false)`)
    await until(`(() => { try { return !!document.querySelector('${DRAW}').contentWindow.__mvDraw?.ready } catch { return false } })()`, 60_000)
    await ev(`window.__mvJamCanvas.fitNode('n_flow')`)
    await settle()
    await stubClipboard()
    await ev(`window.__mvStore.getState().setLaser(true)`)
    await until(`document.querySelector('${DRAW}').contentWindow.__mvAnchorProvider?.ready()`)
    // on the Login rectangle, right of its label (frame 04)
    const at = await drawPage(DRAW, 430, 330)
    await hover(at.x, at.y)
    const card: string = await until(`(() => { const t = document.querySelector('${DRAW}').contentDocument.getElementById('mv-laser-label')?.textContent ?? ''; return t.startsWith('rectangle') && t })()`, 5000)
    expect(card).toMatch(/^rectangle · “Login” · (42\d|43\d), (32\d|33\d)$/)
    expect(await ev(`document.querySelector('${DRAW}').contentDocument.getElementById('mv-draw-hl').style.display`)).toBe('block')
    await click(at.x, at.y)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toMatch(/^\[checkout ▸ sketches\]  \S*flow\.excalidraw · rectangle "Login" \(el rect-login\) · \d+, \d+$/)
    await until(`(document.querySelector('${DRAW}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '') === 'Address copied'`, 3000)
    // a Target click never draws: the drawing's elements are as they were
    expect(await ev(`document.querySelector('${DRAW}').contentWindow.__mvDraw.engine.elements().filter((e) => !e.isDeleted).length`)).toBe(3)
    // the paper
    await sleep(2200)
    const paper = await drawPage(DRAW, 700, 560)
    await hover(paper.x, paper.y)
    await until(`/^paper · \\d+, \\d+$/.test(document.querySelector('${DRAW}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '')`, 5000)
    await stubClipboard()
    await click(paper.x, paper.y)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toMatch(/^\[checkout ▸ sketches\]  \S*flow\.excalidraw · paper · (69\d|70\d), (55\d|56\d)$/)
  }, 120_000)

  it('a fast click on a drawing copies the element under the click - never the one a hover a moment before named (no 16 ms reuse)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvStore.getState().setLaser(false)`)
    await stubClipboard()
    await sleep(2200)   // the last copy's "Address copied" is gone
    await ev(`window.__mvStore.getState().setLaser(true)`)
    await until(`document.querySelector('${DRAW}').contentWindow.__mvAnchorProvider?.ready()`)
    // in one task: a move over the cart names it, then a click on Login lands within the same millisecond
    await ev(`(() => {
      const f = document.querySelector('${DRAW}'), w = f.contentWindow, d = f.contentDocument, eng = w.__mvDraw.engine
      const cart = eng.toView(155, 155), login = eng.toView(430, 330)
      d.dispatchEvent(new w.MouseEvent('mousemove', { clientX: cart.x, clientY: cart.y, bubbles: true }))
      if (!(d.getElementById('mv-laser-label')?.textContent ?? '').startsWith('rectangle · ')) throw new Error('the hover named nothing')
      d.elementFromPoint(login.x, login.y).dispatchEvent(new w.MouseEvent('click', { clientX: login.x, clientY: login.y, bubbles: true, cancelable: true }))
      return true
    })()`)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toMatch(/· rectangle "Login" \(el rect-login\) · (42\d|43\d), (32\d|33\d)$/)
    await ev(`window.__mvStore.getState().setLaser(false)`)
  }, 60_000)

  it('Inspect (⌥T) on a drawing outlines every element in its depth hue - a shape\'s label counts as its shape - and still names the one under the pointer', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvStore.getState().setLaser(true, true)`)
    await until(`document.querySelector('${DRAW}').contentDocument.getElementById('mv-draw-all')?.style.display === 'block'`, 5000)
    const boxes = await ev(`[...document.querySelector('${DRAW}').contentDocument.querySelectorAll('#mv-draw-all > i')].map((i) => i.style.getPropertyValue('--h'))`)
    expect(boxes).toEqual(['120', '120'])          // two rectangles; the bound label is its rectangle's
    // the DOM is never outlined inside a drawing (the inspector's rule is the code frame's)
    expect(await ev(`getComputedStyle(document.querySelector('${DRAW}').contentDocument.querySelector('canvas')).outlineStyle`)).toBe('none')
    const at = await drawPage(DRAW, 430, 330)
    await hover(at.x, at.y)
    await until(`(document.querySelector('${DRAW}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '').startsWith('rectangle · “Login”')`, 5000)
    // off: the outlines go
    await ev(`window.__mvStore.getState().setLaser(false)`)
    await until(`document.querySelector('${DRAW}').contentDocument.getElementById('mv-draw-all')?.style.display === 'none'`, 5000)
  }, 60_000)

  it('the comment branch is unchanged: comment mode names the element the same way, with no coordinates', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`window.__mvComments.getState().setMode(true)`)
    const at = await drawPage(DRAW, 430, 330)
    await hover(at.x, at.y)
    await until(`(document.querySelector('${DRAW}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '') === 'rectangle · “Login”'`, 5000)
    await ev(`window.__mvComments.getState().setMode(false)`)
  }, 60_000)

  it('a drawing opened in play: the Target names and copies its elements the same way (10.7)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(() => { window.__mvStore.getState().select('n_flow'); return true })()`)
    await ev(`document.querySelector('.sh-app').focus()`)   // the last click left the keyboard in the drawing
    await b.press(s, 'p')
    const PLAY = '.dk-playhost iframe'
    await until(`(() => { try { return !!document.querySelector('${PLAY}').contentWindow.__mvDraw?.ready } catch { return false } })()`, 60_000)
    await stubClipboard()
    await ev(`window.__mvStore.getState().setLaser(true)`)
    await until(`document.querySelector('${PLAY}').contentWindow.__mvAnchorProvider?.ready()`)
    await sleep(300)
    const at = await drawPage(PLAY, 430, 330)
    await hover(at.x, at.y)
    await until(`(document.querySelector('${PLAY}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '').startsWith('rectangle · “Login” · ')`, 5000)
    await click(at.x, at.y)
    await until(`window.__copies.length === 1`, 5000)
    expect((await copies())[0]).toMatch(/^\[checkout ▸ sketches\]  \S*flow\.excalidraw · rectangle "Login" \(el rect-login\) · \d+, \d+$/)
    await until(`(document.querySelector('${PLAY}').contentDocument.getElementById('mv-laser-label')?.textContent ?? '') === 'Address copied'`, 3000)
    await ev(`window.__mvStore.getState().setLaser(false)`)
  }, 120_000)
})
