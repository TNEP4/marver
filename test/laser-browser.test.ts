/**
 * Spec 40 sections 4 and 6, 10.1-10.4 - the laser, end to end: a real `marver dev`, a real Chrome, real pointer and key
 * input (CDP). The red trail on the empty canvas and over a code frame (the frame never sees the pointer: not clicked,
 * the selection unchanged), its fade (gone about 1 s after the pointer stops, its loop stopped, nothing in the world or
 * the frame touched), wheel pan with it on (the trail stays on its world spot), the hold-L state machine (a tap
 * toggles, a hold with a stroke lets go with the key and gives the Target back, repeats ignored), Esc after a comment
 * draft, the Mac app menu's direct toggle, K inside a drawing being edited, a slide in play (a stroke never advances
 * it) and a published canvas (`marver build` + `serve`: the button, L and a trail, no source needed).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile, spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'

const el = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id, type: 'rectangle', x, y, width: 180, height: 90, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra,
})
const DRAWING = {
  type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, title: 'Flow', size: { w: 960, h: 640 } },
  elements: [el('cart', 80, 200, { index: 'a0' })], appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
// a code frame that counts what reaches it: a stroke over it must leave every count at 0
const HOME = `export const meta = { title: 'Home', viewport: 'laptop' }
if (typeof window !== 'undefined' && !window.__seen) {
  window.__seen = { down: 0, move: 0, click: 0, mutations: 0 }
  addEventListener('pointerdown', () => window.__seen.down++, true)
  addEventListener('pointermove', () => window.__seen.move++, true)
  addEventListener('click', () => window.__seen.click++, true)
}
export default () => <main style={{ padding: 40, minHeight: '100vh' }}><button id="b" style={{ width: 600, height: 400 }}>Pay</button></main>
`
const slide = (n: string) => `import { Slide } from '@marver-design/marver/content'
export const meta = { title: '${n}', slide: true }
export default () => <Slide><h1 className="sl-display" style={{ margin: 0 }}>${n}</h1></Slide>
`

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('the laser (spec 40), in a real browser', () => {
  let root = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  beforeAll(async () => {
    root = fixtureRoot('mv-laser-browser-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/app/home.tsx': HOME,
      'design/scenes/deck/one.tsx': slide('One'),
      'design/scenes/deck/two.tsx': slide('Two'),
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
        { key: 'n_home', frame: 'app/home', x: 0, y: 0, w: 1280, h: 800 },
        { key: 'n_flow', frame: 'sketches/flow', x: 1400, y: 0, w: 960, h: 640 },
      ] }),
      'design/boards/deck.json': JSON.stringify({ version: 1, name: 'deck', order: 1, auto: false, nodes: [
        { key: 'n_one', frame: 'deck/one', x: 0, y: 0, w: 1280, h: 720 },
        { key: 'n_two', frame: 'deck/two', x: 1400, y: 0, w: 1280, h: 720 },
      ] }),
      'design/publish.json': JSON.stringify({ version: 2, boards: { main: { max: 'read' }, deck: { max: 'read', type: 'slides' } } }),
    })
    dev = await startDev(root)
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
  }, 120_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    await dev?.stop()
    b?.close()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(100) } throw new Error(`timed out: ${x}`) }
  const mouse = (type: string, x: number, y: number, extra: Record<string, unknown> = {}) =>
    b!.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' && !extra.buttons ? 'none' : 'left', buttons: type === 'mouseReleased' ? 0 : 1, clickCount: 1, ...extra }, s)
  /** A stroke: press, a loop of moves, release. */
  const stroke = async (x0: number, y0: number, r = 60, steps = 16) => {
    await mouse('mouseMoved', x0, y0, { buttons: 0, button: 'none' })
    await mouse('mousePressed', x0, y0)
    for (let i = 1; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2
      await mouse('mouseMoved', x0 + Math.sin(a) * r, y0 + (1 - Math.cos(a)) * r * 0.6, { buttons: 1, button: 'left' })
      await sleep(12)
    }
    await mouse('mouseReleased', x0, y0)
  }
  const key = async (k: string, o: { up?: boolean; down?: boolean; repeat?: boolean; shift?: boolean } = {}) => {
    const code = k === 'Escape' ? 'Escape' : `Key${k.toUpperCase()}`
    const base = { key: k, code, windowsVirtualKeyCode: k === 'Escape' ? 27 : k.toUpperCase().charCodeAt(0), modifiers: o.shift ? 8 : 0 }
    if (o.up !== true) await b!.send('Input.dispatchKeyEvent', { type: k === 'Escape' ? 'rawKeyDown' : 'keyDown', ...base, ...(k === 'Escape' ? {} : { text: k }), autoRepeat: !!o.repeat }, s)
    if (o.down !== true) await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s)
  }
  const rectOf = (sel: string) => ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)})?.getBoundingClientRect(); return r ? { x: r.x, y: r.y, w: r.width, h: r.height } : null })()`)
  const on = () => ev(`window.__mvLaser.store.getState().on`)
  const paths = () => ev(`[...document.querySelectorAll('.sh-laser-layer.canvas path[data-laser-trail]')].filter((p) => (p.getAttribute('d') ?? '') !== '').length`)
  /** a point on the empty canvas: inside it, over no frame and no chrome */
  const emptyPoint = () => ev(`(() => {
    const c = document.querySelector('.sh-canvas').getBoundingClientRect()
    for (let y = c.bottom - 40; y > c.top + 80; y -= 30) for (let x = c.left + 200; x < c.right - 200; x += 30) {
      const hit = document.elementsFromPoint(x, y).find((e) => !e.closest('.sh-laser-layer'))
      if (hit && hit.closest('.sh-canvas') && !hit.closest('.sh-node, .sh-gcaption, .sh-ctx, .sh-zoom')) return { x, y }
    }
    return null
  })()`)
  const laserOffNow = async () => { if (await on()) { await ev(`window.__mvLaser.store.setState({ on: false }), 1`); await until(`!document.body.classList.contains('sh-laser-pen')`) } }

  it('L on the canvas: the layer takes the pointer, Excalidraw\'s red trail draws while pressed, and is gone about 1 s after it stops', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(s, `${dev!.origin}/#/b/main`)
    await until(`window.__mvStore?.getState().nodes.length === 2 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvLaser`, 60_000)
    // the toolbar: Laser beside the Target, its tooltip `Laser L`
    expect(await ev(`(() => { const bs = [...document.querySelectorAll('.sh-pill button')]; const t = bs.findIndex((x) => x.hasAttribute('data-laser')); const l = bs.findIndex((x) => x.hasAttribute('data-laser-pen')); return l === t + 1 })()`)).toBe(true)
    expect(await ev(`document.querySelector('.sh-canvas > .sh-laser-layer.canvas') === document.querySelector('.sh-canvas').lastElementChild`)).toBe(true)
    expect(await ev(`getComputedStyle(document.querySelector('.sh-laser-layer')).pointerEvents`)).toBe('none')
    // a tap of L: on (and it stays on - a toggle)
    await key('l')
    await until(`window.__mvLaser.store.getState().on && document.body.classList.contains('sh-laser-pen')`, 3000)
    await sleep(100)
    expect(await on()).toBe(true)
    expect(await ev(`getComputedStyle(document.querySelector('.sh-laser-layer')).pointerEvents`)).toBe('auto')
    expect(await ev(`getComputedStyle(document.querySelector('.sh-laser-layer')).cursor`)).toMatch(/^url\("data:image\/svg\+xml/)
    expect(await ev(`document.querySelector('[data-laser-pen]').classList.contains('on')`)).toBe(true)
    const p = await emptyPoint()
    expect(p).toBeTruthy()
    // nothing in the world changes while it draws and fades - no frame re-renders, no node moves
    await ev(`(() => { window.__mut = 0; window.__mo?.disconnect(); window.__mo = new MutationObserver((l) => { window.__mut += l.length }); window.__mo.observe(document.getElementById('sh-world'), { subtree: true, childList: true, attributes: true, characterData: true }); return 1 })()`)
    const t0 = await ev(`document.querySelector('.sh-laser-layer.canvas').__trails.frames`)
    await stroke(p.x, p.y - 100)
    expect(await paths()).toBe(1)
    expect(await ev(`document.querySelector('.sh-laser-layer.canvas path[data-laser-trail]').getAttribute('fill')`)).toBe('red')
    // a stroke handed out, whole: on the canvas, world points, over no frame
    const st = await ev(`window.__mvLaser.strokes.at(-1)`)
    expect(st.surface).toBe('canvas')
    expect(st.world.length).toBeGreaterThan(10)
    expect(st.screen.length).toBe(st.world.length)
    expect(st.frames).toEqual([])
    expect(st.dur).toBeGreaterThan(50)
    expect(Math.abs(st.startedAt - (await ev(`performance.timeOrigin + performance.now()`)))).toBeLessThan(5000)
    // gone about 1 s after the pointer stops, its loop stopped
    await until(`(() => [...document.querySelectorAll('.sh-laser-layer.canvas path[data-laser-trail]')].length === 0)()`, 2500)
    const t1 = await ev(`document.querySelector('.sh-laser-layer.canvas').__trails.frames`)
    expect(t1).toBeGreaterThan(t0)
    await sleep(300)
    expect(await ev(`document.querySelector('.sh-laser-layer.canvas').__trails.frames`)).toBe(t1)
    expect(await ev(`window.__mut`)).toBe(0)
    await ev(`window.__mo.disconnect(), 1`)
    expect(await on()).toBe(true)
  }, 120_000)

  it('over a code frame: the frame sees nothing - no click, no pointer, the selection unchanged; the stroke says which frame, in its own px', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const f = await rectOf('.sh-node[data-node="n_home"] iframe.sh-live')
    await ev(`window.__mvStore.getState().select('n_flow'), 1`)
    await ev(`(() => { const w = document.querySelector('.sh-node[data-node="n_home"] iframe').contentWindow; w.__seen.down = w.__seen.move = w.__seen.click = 0; return 1 })()`)
    const n = await ev(`window.__mvLaser.strokes.length`)
    await stroke(f.x + f.w / 2, f.y + f.h / 3, 50)
    await sleep(200)
    expect(await ev(`JSON.stringify(document.querySelector('.sh-node[data-node="n_home"] iframe').contentWindow.__seen)`)).toBe(JSON.stringify({ down: 0, move: 0, click: 0, mutations: 0 }))
    expect(await ev(`window.__mvStore.getState().selection`)).toEqual(['n_flow'])
    expect(await ev(`window.__mvStore.getState().interact`)).toBe(null)
    const st = await ev(`window.__mvLaser.strokes[${n}]`)
    expect(st.frames).toHaveLength(1)
    expect(st.frames[0]).toMatchObject({ key: 'n_home', frame: 'app/home' })
    const scale = st.frames[0].scale
    expect(scale).toBeGreaterThan(0)
    // the first point, in the frame's own px: the client point less the iframe's corner, over the scale
    const [vx, vy] = st.frames[0].runs[0][0]
    expect(Math.abs(vx - (f.w / 2) / scale)).toBeLessThan(2)
    expect(Math.abs(vy - (f.h / 3) / scale)).toBeLessThan(2)
    // with nothing selected, a stroke selects nothing either
    await ev(`window.__mvStore.getState().select(null), 1`)
    await stroke(f.x + f.w / 2, f.y + f.h / 3, 40)
    await sleep(150)
    expect(await ev(`window.__mvStore.getState().selection`)).toEqual([])
    // a drag never pans: the camera is where it was
    const cam = await ev(`JSON.stringify(window.__mvJamCanvas.transform())`)
    await stroke(f.x + 100, f.y + 100, 80)
    expect(await ev(`JSON.stringify(window.__mvJamCanvas.transform())`)).toBe(cam)
  }, 60_000)

  it('the wheel still pans with the laser on, and a trail stays on its world spot while the canvas moves', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await until(`document.querySelectorAll('.sh-laser-layer.canvas path[data-laser-trail]').length === 0`, 3000)
    const p = await emptyPoint()
    const x0 = await ev(`window.__mvJamCanvas.transform().x`)
    await stroke(p.x, p.y - 100, 40)
    const before = await ev(`document.querySelector('.sh-laser-layer.canvas path[data-laser-trail]').getBBox().x`)
    await b.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: p.x, y: p.y - 60, deltaX: 120, deltaY: 0 }, s)
    await until(`Math.abs(window.__mvJamCanvas.transform().x - (${x0} - 120)) < 1`, 3000)
    await sleep(40)
    const after = await ev(`(() => { const p = document.querySelector('.sh-laser-layer.canvas path[data-laser-trail]'); return p ? p.getBBox().x : null })()`)
    expect(after).not.toBe(null)
    expect(Math.abs((before - after) - 120)).toBeLessThan(8)
    expect(await on()).toBe(true)
  }, 30_000)

  it('L down while on turns it off; a held L with a stroke lets go with the key and gives the Target back; repeats are ignored', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // on -> L -> off
    expect(await on()).toBe(true)
    await key('l')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // the Target on (T), then L held: the laser replaces it while held
    await key('t')
    await until(`window.__mvStore.getState().laser`, 3000)
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on && !window.__mvStore.getState().laser`, 3000)
    expect(await ev(`window.__mvLaser.held()`)).toBe(true)
    // the key's auto-repeat changes nothing
    for (let i = 0; i < 4; i++) await key('l', { down: true, repeat: true })
    expect(await on()).toBe(true)
    const p = await emptyPoint()
    await stroke(p.x, p.y - 100, 30)
    expect(await on()).toBe(true)
    await key('l', { up: true })
    await until(`!window.__mvLaser.store.getState().on && window.__mvStore.getState().laser && !window.__mvStore.getState().laserInspect`, 3000)
    expect(await ev(`window.__mvLaser.held()`)).toBe(false)
    // a held L with no stroke is a toggle: it stays on
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on`, 3000)
    await sleep(320)
    await key('l', { up: true })
    await sleep(150)
    expect(await on()).toBe(true)
    // the Target and the laser are exclusive: T turns the laser off
    expect(await ev(`window.__mvStore.getState().laser`)).toBe(false)
    await key('t')
    await until(`window.__mvStore.getState().laser && !window.__mvLaser.store.getState().on`, 3000)
    await key('t')
    await until(`!window.__mvStore.getState().laser`, 3000)
    // a hold lost with the window (blur): the laser turns off
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on`, 3000)
    await ev(`dispatchEvent(new Event('blur')), 1`)
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    await key('l', { up: true })
  }, 60_000)

  it('Esc: an open comment draft closes first, then the laser turns off; comment mode and the laser are exclusive', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await key('l')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    await ev(`window.__mvComments.getState().setDraft({ nodeKey: 'n_home', frame: 'app/home', anchor: { x: 0.5, y: 0.5 } }), 1`)
    await key('Escape')
    await until(`!window.__mvComments.getState().draft`, 3000)
    expect(await on()).toBe(true)
    await key('Escape')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // C turns comment mode on: the laser goes; L turns the laser on: comment mode goes
    await ev(`window.__mvComments.getState().setMode(true), 1`)
    await key('l')
    await until(`window.__mvLaser.store.getState().on && !window.__mvComments.getState().commentMode`, 3000)
    await ev(`window.__mvComments.getState().setMode(true), 1`)
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    await ev(`window.__mvComments.getState().setMode(false), 1`)
  }, 30_000)

  it('the Mac app\'s View menu: Laser (L), a direct toggle (its replayed key says menu) - never a hold', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const item = await ev(`window.__mvApp.menu().find((i) => i.id === 'laser-pen')`)
    expect(item).toMatchObject({ group: 'view', label: 'Laser', hint: 'L', checked: false })
    const replay = `window.dispatchEvent(Object.assign(new KeyboardEvent('keydown', { key: 'l', code: 'KeyL', bubbles: true, cancelable: true }), { menu: true })), 1`
    await ev(replay)
    await until(`window.__mvLaser.store.getState().on`, 3000)
    expect(await ev(`window.__mvLaser.held()`)).toBe(false)
    expect(await ev(`window.__mvApp.menu().find((i) => i.id === 'laser-pen').checked`)).toBe(true)
    await ev(replay)
    await until(`!window.__mvLaser.store.getState().on`, 3000)
  }, 30_000)

  it('inside a drawing being edited: K turns on the shell\'s laser (never Excalidraw\'s), L then turns it off; with the laser off L is Excalidraw\'s line', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await laserOffNow()
    await until(`(() => { try { return !!document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw } catch { return false } })()`, 30_000)
    await ev(`window.__mvJamCanvas.fitNode('n_flow'), 1`)
    await sleep(600)
    const r = await rectOf('iframe[data-kind="draw"]')
    const inner = (x: string) => ev(`(() => { const w = document.querySelector('iframe[data-kind="draw"]').contentWindow; return (${x}) })()`)
    await mouse('mousePressed', r.x + r.w / 2, r.y + r.h / 2, { clickCount: 1 }); await mouse('mouseReleased', r.x + r.w / 2, r.y + r.h / 2, { clickCount: 1 })
    await mouse('mousePressed', r.x + r.w / 2, r.y + r.h / 2, { clickCount: 2 }); await mouse('mouseReleased', r.x + r.w / 2, r.y + r.h / 2, { clickCount: 2 })
    await until(`document.querySelector('.sh-app').classList.contains('drawing')`, 10_000)
    await until(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.appState().viewModeEnabled === false`, 10_000)
    await sleep(200)
    expect(await ev(`document.activeElement?.tagName`)).toBe('IFRAME')
    await key('k')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    expect(await inner(`w.__mvDraw.engine.appState().activeTool.type`)).not.toBe('laser')
    // L is the shell's while the laser is on (its letter is in `on`): it turns it off from inside the drawing
    await key('l')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // the laser off: L belongs to Excalidraw again - its line tool
    await key('l')
    await until(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.appState().activeTool.type === 'line'`, 3000)
    expect(await on()).toBe(false)
    // K again: on, and K once more: off (a toggle, as Excalidraw's own K is)
    await key('k')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    await key('k')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    await key('Escape')
    await key('Escape')
    await until(`!document.querySelector('.sh-app').classList.contains('drawing')`, 5000)
    // the drawing opened in play: K turns the laser on there too, its layer over the drawing draws, Esc turns it off
    await ev(`window.__mvStore.getState().select('n_flow'), 1`)
    await key('p')
    await until(`!!document.querySelector('.dk-playhost .sh-laser-layer.draw-play') && (() => { try { return !!document.querySelector('.dk-playhost iframe').contentWindow.__mvDraw } catch { return false } })()`, 20_000)
    await sleep(400)
    await key('k')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    const d = await rectOf('.dk-playhost iframe')
    const n = await ev(`window.__mvLaser.strokes.length`)
    await stroke(d.x + d.w / 2, d.y + d.h / 2, 60)
    expect(await ev(`document.querySelectorAll('.sh-laser-layer.draw-play path[data-laser-trail]').length`)).toBe(1)
    expect(await ev(`window.__mvLaser.strokes[${n}]`)).toMatchObject({ surface: 'draw-play', world: null, frames: [{ key: 'draw-play', frame: 'sketches/flow' }] })
    // the stroke drew nothing in the drawing
    expect(await ev(`document.querySelector('.dk-playhost iframe').contentWindow.__mvDraw.engine.elements().length`)).toBe(1)
    await key('Escape')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    await key('Escape')
    await until(`!document.querySelector('.dk-playhost')`, 5000)
  }, 90_000)

  it('in slides: L works on the stage, a stroke over the slide never advances it, a click with the laser off still does', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(s, 'about:blank')
    await b.go(s, `${dev!.origin}/#/b/deck`)
    await until(`window.__mvStore?.getState().board === 'deck' && window.__mvStore.getState().nodes.length === 2 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready')`, 60_000)
    await key('p')
    await until(`window.__mvStore.getState().play?.slides && window.__mvStore.getState().stageShown?.at === 'deck/one'`, 30_000)
    expect(await ev(`!!document.querySelector('.sh-play-stage > .sh-laser-layer.play')`)).toBe(true)
    // the play pill has the button too
    expect(await ev(`!!document.querySelector('.sh-play-pill [data-laser-pen]')`)).toBe(true)
    await key('l')
    await until(`window.__mvLaser.store.getState().on`, 3000)
    const r = await rectOf('.sh-play-stage .dev')
    const n = await ev(`window.__mvLaser.strokes.length`)
    await stroke(r.x + r.w / 2, r.y + r.h / 3, 60)
    await sleep(400)
    expect(await ev(`window.__mvStore.getState().play.at`)).toBe('deck/one')
    expect(await ev(`document.querySelectorAll('.sh-laser-layer.play path[data-laser-trail]').length`)).toBe(1)
    const st = await ev(`window.__mvLaser.strokes[${n}]`)
    expect(st).toMatchObject({ surface: 'play', world: null })
    expect(st.frames[0]).toMatchObject({ key: 'stage', frame: 'deck/one' })
    // a stage key forwarded from inside the stage: L (focus there) turns it off
    await ev(`document.querySelector('.sh-play-stage iframe').contentWindow.focus(), 1`)
    expect(await ev(`document.activeElement === document.querySelector('.sh-play-stage iframe')`)).toBe(true)
    await key('l')
    await until(`!window.__mvLaser.store.getState().on`, 3000)
    // a hold from inside the stage: its release comes back as the stage's sh:keyup
    await key('l', { down: true })
    await until(`window.__mvLaser.store.getState().on && window.__mvLaser.held()`, 3000)
    await key('l', { down: true, repeat: true })
    await stroke(r.x + r.w / 2, r.y + r.h / 3, 40)
    expect(await on()).toBe(true)
    expect(await ev(`document.activeElement === document.querySelector('.sh-play-stage iframe')`)).toBe(true)
    await key('l', { up: true })
    await until(`!window.__mvLaser.store.getState().on && !window.__mvLaser.held()`, 3000)
    expect(await ev(`window.__mvStore.getState().play.at`)).toBe('deck/one')
    // off: a click on the slide advances, as always
    await mouse('mousePressed', r.x + r.w / 2, r.y + r.h / 3); await mouse('mouseReleased', r.x + r.w / 2, r.y + r.h / 3)
    await until(`window.__mvStore.getState().play.at === 'deck/two'`, 5000)
    await key('Escape')
    await until(`!window.__mvStore.getState().play`, 5000)
  }, 90_000)

  it('a published canvas (marver build + serve): the Laser button, L and a trail - no source needed, nothing recorded', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const built = await new Promise<{ code: number; out: string }>((resolve) => execFile(process.execPath, [CLI, 'build', '--root', root], { cwd: root, env: { ...process.env, CI: '1', MARVER_NO_UPDATE_CHECK: '1' }, timeout: 180_000 }, (e, so, se) => resolve({ code: e ? Number(e.code) || 1 : 0, out: so + se })))
    expect(built.code, built.out).toBe(0)
    const { portInUse } = await import('../src/server/exclusive.ts')
    const base = Number(process.env.MARVER_SLOT_BASE)
    let port = Number.isFinite(base) && base > 0 ? base + 191 : 47_691
    while (await portInUse(port)) port++
    const server = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], { cwd: root, stdio: 'pipe', env: { ...process.env, MARVER_DATA_DIR: '', MARVER_PASSWORD: '', MARVER_ID_ISSUER: '' } })
    let served = ''
    server.stdout!.on('data', (d) => { served += String(d) })
    server.stderr!.on('data', (d) => { served += String(d) })
    try {
      for (let i = 0; i < 80 && !served.includes(`localhost:${port}`); i++) await sleep(250)
      expect(served, served).toContain(`localhost:${port}`)
      await b.go(s, `http://localhost:${port}/#/b/main`)
      await until(`document.querySelectorAll('.sh-node iframe.sh-live').length === 2 && !!document.querySelector('.sh-laser-layer.canvas')`, 60_000)
      // the source is not revealed here: no Target - and the laser all the same
      expect(await ev(`!!document.querySelector('.sh-pill [data-laser]')`)).toBe(false)
      expect(await ev(`!!document.querySelector('.sh-pill [data-laser-pen]')`)).toBe(true)
      await sleep(500)
      await key('l')
      await until(`document.body.classList.contains('sh-laser-pen')`, 3000)
      const f = await rectOf('.sh-node iframe.sh-live')
      await stroke(f.x + f.w / 2, f.y + f.h / 3, 50)
      expect(await ev(`document.querySelectorAll('.sh-laser-layer.canvas path[data-laser-trail]').length`)).toBe(1)
      await until(`document.querySelectorAll('.sh-laser-layer.canvas path[data-laser-trail]').length === 0`, 2500)
      await key('Escape')
      await until(`!document.body.classList.contains('sh-laser-pen')`, 3000)
      // the button turns it on too
      const btn = await rectOf('.sh-pill [data-laser-pen]')
      await mouse('mousePressed', btn.x + btn.w / 2, btn.y + btn.h / 2); await mouse('mouseReleased', btn.x + btn.w / 2, btn.y + btn.h / 2)
      await until(`document.body.classList.contains('sh-laser-pen')`, 3000)
    } finally {
      server.kill('SIGTERM')
    }
  }, 240_000)
})
