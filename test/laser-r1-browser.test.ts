/**
 * Spec 40 10.1-10.3, 10.18 - the laser's edges (Codex code review r1), end to end: a real `marver dev` with Jam on (a
 * fake `claude` on PATH), a real Chrome, real pointer, wheel and key input (CDP).
 *   - With the laser on, the canvas's comment controls keep the pointer: a pin opens its card, the card's Reply takes
 *     the keyboard - and off them the layer draws again.
 *   - A hold of L taken by a frame (a capture owns L there) is let go of when that frame loses the keyboard before the
 *     release: the release lands in another frame, which never saw the press.
 *   - Space pans with the laser on while the keyboard is in a frame: the frame forwards it, body.sh-space comes on.
 *   - In a drawing not being edited (play), L is the press/release machine - held, a stroke, the release turns it off;
 *     K stays a direct toggle.
 *   - In play the laser's wheel scrolls what is under the pointer: a panel first, the page off it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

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
  elements: [el('cart', 80, 200, { index: 'a0' })], appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
const PAY = `export const meta = { title: 'Pay', viewport: 'laptop' }
export default () => <main style={{ padding: 120, minHeight: '100vh', boxSizing: 'border-box' }}><button id="pay" style={{ fontSize: 22, width: 360, height: 90 }}>Pay $153.60</button></main>
`
const CART = `export const meta = { title: 'Cart', viewport: 'laptop' }
export default () => <main style={{ padding: 120, minHeight: '100vh', boxSizing: 'border-box' }}><p id="total" style={{ fontSize: 30 }}>Total $153.60</p></main>
`
// a prototype with a panel of its own that scrolls, on a page that scrolls too
const PANEL = `export const meta = { title: 'Panel', viewport: 'laptop' }
export default () => <main style={{ padding: 40, minHeight: 2600, boxSizing: 'border-box' }}>
  <h1 id="top" style={{ margin: '0 0 30px', height: 200 }}>Orders</h1>
  <div id="panel" style={{ height: 320, width: 520, overflow: 'auto', border: '1px solid #999' }}><div style={{ height: 3000 }}>rows</div></div>
</main>
`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the laser\'s edges (spec 40, Codex code review r1), in a real browser', () => {
  let root = '', bin = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  beforeAll(async () => {
    root = fixtureRoot('mv-laser-r1-', {
      'design/config.ts': "export default { jam: { agent: 'claude', concurrency: 1 } }\n",
      'design/scenes/app/pay.tsx': PAY,
      'design/scenes/app/cart.tsx': CART,
      'design/scenes/app/panel.tsx': PANEL,
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
        { key: 'n_pay', frame: 'app/pay', x: 0, y: 0, w: 1280, h: 800 },
        { key: 'n_cart', frame: 'app/cart', x: 1320, y: 0, w: 1280, h: 800 },
        { key: 'n_flow', frame: 'sketches/flow', x: 0, y: 1000, w: 960, h: 640 },
        { key: 'n_panel', frame: 'app/panel', x: 1320, y: 1000, w: 1280, h: 800 },
      ] }),
    })
    bin = mkdtempSync(join(tmpdir(), 'mv-laser-r1-bin-'))
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
    chmodSync(join(bin, 'claude'), 0o755)
    dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
    await b.go(s, `${dev!.origin}/#/b/main`)
    await until(`window.__mvStore?.getState().nodes.length === 4 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvLaser && !!window.__mvComments`, 60_000)
  }, 180_000)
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
  const move = (x: number, y: number) => mouse('mouseMoved', x, y, { buttons: 0, button: 'none' })
  const click = async (x: number, y: number) => { await move(x - 4, y - 3); await sleep(40); await move(x, y); await sleep(40); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y) }
  const stroke = async (x0: number, y0: number, r = 50, steps = 14) => {
    await move(x0, y0)
    await mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) { const a = (i / steps) * Math.PI * 2; await mouse('mouseMoved', x0 + Math.sin(a) * r, y0 + (1 - Math.cos(a)) * r * 0.6, { buttons: 1, button: 'left' }); await sleep(12) }
    await mouse('mouseReleased', x0, y0)
  }
  const KEYS: Record<string, { code: string; vk: number; text?: string }> = { ' ': { code: 'Space', vk: 32, text: ' ' }, Escape: { code: 'Escape', vk: 27 } }
  const key = async (k: string, o: { up?: boolean; down?: boolean; repeat?: boolean } = {}) => {
    const d = KEYS[k] ?? { code: `Key${k.toUpperCase()}`, vk: k.toUpperCase().charCodeAt(0), text: k }
    const base = { key: k, code: d.code, windowsVirtualKeyCode: d.vk }
    if (o.up !== true) await b!.send('Input.dispatchKeyEvent', { type: d.text ? 'keyDown' : 'rawKeyDown', ...base, ...(d.text ? { text: d.text } : {}), autoRepeat: !!o.repeat }, s)
    if (o.down !== true) await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s)
  }
  const rectOf = (sel: string) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null })()`)
  const on = () => ev(`window.__mvLaser.store.getState().on`)
  const held = () => ev(`window.__mvLaser.held()`)
  const setLaser = async (v: boolean) => { await ev(`(() => { const L = window.__mvLaser.store; if (L.getState().on !== ${v}) L.setState({ on: ${v} }); return 1 })()`); await until(`document.body.classList.contains('sh-laser-pen') === ${v}`) }
  const node = (k: string) => `.sh-node[data-node="${k}"] iframe.sh-live`
  /** the keyboard into a canvas node's frame (as a click in it would leave it) */
  const focusFrame = async (k: string) => { await ev(`(document.querySelector('${node(k)}').contentWindow.focus(), 1)`); await until(`document.activeElement === document.querySelector('${node(k)}')`, 3000) }
  const focusShell = () => ev(`(window.focus(), document.querySelector('.sh-app').focus(), 1)`)
  /** each test from the same start: the laser off, no card open, no capture */
  const reset = async () => {
    await ev(`(() => { window.__mvComments.getState().setActive(null); if (window.__mvJamCapture.getState().current) window.__mvJamCapture.getState().drop(); return 1 })()`)
    await setLaser(false)
    await until(`!window.__mvJamCapture.getState().current`)
  }

  it('with the laser on, a comment pin opens its card and the card\'s Reply takes the keyboard; off them the layer draws again', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await reset()
    await ev(`window.__mvStore.getState().select('n_pay'), 1`)
    await ev(`window.__mvJamCanvas.fitNode('n_pay'), 1`)
    await until(`!window.__mvJamCanvas.cameraBusy()`, 5000)
    const id: string = await ev(`(async () => { const id = crypto.randomUUID(); await window.__mvComments.getState().send([{ id, ts: Date.now(), type: 'create', commentId: id, frame: 'app/pay', nodeKey: 'n_pay', anchor: { el: { semantics: { tag: 'button', quote: 'Pay $153.60' }, cssPath: 'main > button' } }, body: 'the button feels small' }], 'main'); return id })()`)
    const PIN = `.cm-pin[data-thread="${id}"]`
    await until(`!!document.querySelector('${PIN}')`, 10_000)
    await sleep(300)
    await setLaser(true)
    const n0 = await ev(`window.__mvLaser.strokes.length`)
    // the pin is under the layer (it lives in the transformed world): a click on it opens its card
    const p = await rectOf(PIN)
    await click(p.x + p.w / 2, p.y + p.h / 2)
    await until(`window.__mvComments.getState().active === ${JSON.stringify(id)}`, 3000)
    const CARD = `.cm-card[data-thread="${id}"] textarea`
    await until(`!!document.querySelector('${CARD}')`, 3000)
    await sleep(200)
    // the card's Reply: a click puts the keyboard in it
    await ev(`(document.activeElement?.blur?.(), 1)`)
    const r = await rectOf(CARD)
    await click(r.x + r.w / 2, r.y + r.h / 2)
    await until(`document.activeElement === document.querySelector('${CARD}')`, 3000)
    expect(await on()).toBe(true)
    expect(await ev(`window.__mvLaser.strokes.length`)).toBe(n0)
    // off the card, over the frame (its iframe takes the pointer from the shell): the layer has the pointer again - a
    // stroke draws, the frame sees nothing
    const f = await rectOf(node('n_pay'))
    const fx = f.x + f.w * 0.7, fy = f.y + f.h * 0.7
    await move(fx, fy)
    await sleep(60)
    expect(await ev(`document.querySelector('.sh-laser-layer.canvas').classList.contains('through')`)).toBe(false)
    await stroke(fx, fy, 40)
    await until(`window.__mvLaser.strokes.length === ${n0 + 1}`, 3000)
    expect(await ev(`window.__mvLaser.strokes.at(-1).frames[0]?.key`)).toBe('n_pay')
    await ev(`(window.__mvComments.getState().setActive(null), 1)`)
    await setLaser(false)
  }, 120_000)

  it('a hold of L taken by a frame is let go of when the frame loses the keyboard before the release (the release lands in another frame)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await reset()
    await focusShell()
    await ev(`window.__mvJamCapture.getState().start(), 1`)
    await until(`!!window.__mvJamCapture.getState().current`)
    await focusFrame('n_pay')
    await sleep(300)   // the frames hear what the capture owns (L among them)
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on && window.__mvLaser.held()`, 3000)
    // the keyboard moves to another frame with L still down: the frame that took the press lets go of it
    await focusFrame('n_cart')
    await until(`!window.__mvLaser.store.getState().on && !window.__mvLaser.held()`, 3000)
    // the release, in the other frame, changes nothing
    await key('l', { up: true })
    await sleep(200)
    expect(await on()).toBe(false)
    // a release in the frame that took the press is still a release (a hold with a stroke turns it off)
    await focusFrame('n_pay')
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on && window.__mvLaser.held()`, 3000)
    const f = await rectOf(node('n_pay'))
    await stroke(f.x + f.w / 2, f.y + f.h / 3, 40)
    expect(await on()).toBe(true)
    await key('l', { up: true })
    await until(`!window.__mvLaser.store.getState().on && !window.__mvLaser.held()`, 3000)
    await ev(`window.__mvJamCapture.getState().drop(), 1`)
    await until(`!window.__mvJamCapture.getState().current`)
  }, 60_000)

  it('Space pans with the laser on while the keyboard is in a frame: the frame forwards it, the layer lets the drag through', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await reset()
    await focusFrame('n_pay')
    await setLaser(true)
    await sleep(300)   // the frames hear that Space is the shell's now
    await key(' ', { down: true })
    await until(`document.body.classList.contains('sh-space')`, 3000)
    expect(await ev(`getComputedStyle(document.querySelector('.sh-laser-layer.canvas')).pointerEvents`)).toBe('none')
    // a drag pans the canvas
    const t0 = await ev(`window.__mvJamCanvas.transform()`)
    const f = await rectOf(node('n_pay'))
    const x = f.x + f.w / 2, y = f.y + f.h / 2
    await move(x, y)
    await mouse('mousePressed', x, y)
    for (let i = 1; i <= 10; i++) { await mouse('mouseMoved', x - i * 15, y, { buttons: 1, button: 'left' }); await sleep(16) }
    await mouse('mouseReleased', x - 150, y)
    await sleep(200)
    expect(t0.x - (await ev(`window.__mvJamCanvas.transform()`)).x).toBeGreaterThan(100)
    await key(' ', { up: true })
    await until(`!document.body.classList.contains('sh-space')`, 3000)
    expect(await on()).toBe(true)
    // the laser off: Space is the frame's again
    await setLaser(false)
    await sleep(300)
    await key(' ', { down: true })
    await sleep(200)
    expect(await ev(`document.body.classList.contains('sh-space')`)).toBe(false)
    await key(' ', { up: true })
  }, 60_000)

  it('in a drawing not being edited, L is the press/release machine - held, a stroke, the release turns it off - and K stays a toggle', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await reset()
    // a drawing at rest on the canvas with the keyboard in it - the path a published (view-only) drawing takes: L is not
    // Excalidraw's line there, the drawing hands it to the shell
    await focusShell()
    await ev(`window.__mvStore.getState().select(null), 1`)
    await ev(`window.__mvJamCanvas.fitNode('n_flow'), 1`)
    await until(`!window.__mvJamCanvas.cameraBusy()`, 5000)
    const DRAW = node('n_flow')
    await until(`(() => { try { const w = document.querySelector('${DRAW}').contentWindow; return !!w.__mvDraw?.ready && w.__mvDraw.engine.appState().viewModeEnabled === true } catch { return false } })()`, 30_000)
    await focusFrame('n_flow')
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on && window.__mvLaser.held()`, 3000)
    for (let i = 0; i < 3; i++) await key('l', { down: true, repeat: true })
    const d = await rectOf(DRAW)
    await stroke(d.x + d.w / 2, d.y + d.h / 2, 50)
    expect(await on()).toBe(true)
    await key('l', { up: true })
    await until(`!window.__mvLaser.store.getState().on && !window.__mvLaser.held()`, 3000)
    // a tap: on, and it stays on (a toggle); L again turns it off
    await key('l')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    await sleep(150)
    expect(await on()).toBe(true)
    await key('l')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // a hold lost with the drawing's keyboard: the laser turns off
    await key('l', { down: true })
    await until(`window.__mvLaser.held()`, 3000)
    await focusShell()
    await until(`!window.__mvLaser.store.getState().on && !window.__mvLaser.held()`, 3000)
    await key('l', { up: true })
    // K: a direct toggle - never held, its release changes nothing
    await focusFrame('n_flow')
    await key('k', { down: true })
    await until(`window.__mvLaser.store.getState().on`, 3000)
    expect(await held()).toBe(false)
    await key('k', { up: true })
    await sleep(150)
    expect(await on()).toBe(true)
    await key('k')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // the drawing was never edited, nothing drawn in it
    expect(await ev(`document.querySelector('${DRAW}').contentWindow.__mvDraw.engine.elements().length`)).toBe(1)
  }, 90_000)

  it('in play the laser\'s wheel scrolls what is under the pointer: the prototype\'s panel, and the page off it', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await reset()
    await focusShell()
    await ev(`window.__mvStore.getState().select('n_panel'), 1`)
    await key('p')
    await until(`window.__mvStore.getState().stageShown?.at === 'app/panel' && !!document.querySelector('.sh-play-stage iframe')?.contentDocument?.getElementById('panel')`, 30_000)
    await sleep(400)
    await setLaser(true)
    const inStage = (sel: string) => ev(`(() => { const f = document.querySelector('.sh-play-stage iframe'); const r = f.getBoundingClientRect(); const k = r.width / f.offsetWidth; const e = f.contentDocument.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + (e.x + e.width / 2) * k, y: r.y + (e.y + e.height / 2) * k } })()`)
    const stage = (x: string) => ev(`(() => { const w = document.querySelector('.sh-play-stage iframe').contentWindow; return (${x}) })()`)
    const panel = await inStage('#panel')
    await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: panel.x, y: panel.y, deltaX: 0, deltaY: 240 }, s)
    await until(`document.querySelector('.sh-play-stage iframe').contentDocument.getElementById('panel').scrollTop > 200`, 3000)
    expect(await stage(`w.scrollY`)).toBe(0)
    // off the panel, the page scrolls
    const top = await inStage('#top')
    await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: top.x, y: top.y, deltaX: 0, deltaY: 120 }, s)
    await until(`document.querySelector('.sh-play-stage iframe').contentWindow.scrollY > 100`, 3000)
    expect(await stage(`w.document.getElementById('panel').scrollTop`)).toBeLessThan(300)
    await setLaser(false)
    await key('Escape')
    await until(`!window.__mvStore.getState().play`, 5000)
  }, 90_000)
})
