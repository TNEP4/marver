import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { decideOrigin } from '../src/server/drive.ts'
import { appendEvents } from '../src/server/comments.ts'

/**
 * Agent drive 0.47.1: what the canvas tells the page that embeds it without being asked - the tab out of sight and back,
 * words held and let go, the person taking back the UI an agent hid, a reload on its way - and `prepare` saying whether the
 * frame is warm. The example page of docs/agent-drive.md on another port, a real `marver dev`, a real Chrome; every message
 * the room hears is kept. Skips without Chrome.
 */
const IDS = ['01-a', '02-b', '03-c', '05-slow', '06-slower']
let room: Server, root = '', dev: Dev | null = null, browser: Browser | null = null, origin = ''
const tabs: string[] = []
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  const slide = (id: string, head = '') => `${head}\nexport const meta = { title: '${id}', slide: true }\nexport default function F() { return <main id="f" style={{ minHeight: '100vh', padding: 80 }}><h1>${id}</h1></main> }\n`
  root = fixtureRoot('mv-drive-events-', {
    'design/config.ts': 'export default { jam: false }\n',
    ...Object.fromEntries(IDS.map((id) => [`design/scenes/deck/${id}.tsx`, slide(id, id === '05-slow' ? 'await new Promise((r) => setTimeout(r, 1500))' : id === '06-slower' ? 'await new Promise((r) => setTimeout(r, 3000))' : '')])),
    'design/scenes/pad/sketch.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [{ id: 'box', type: 'rectangle', x: 20, y: 20, width: 100, height: 60 }], appState: {}, files: {} }),
    'design/scenes/proto/one.tsx': `export const meta = { title: 'One' }\nexport default () => <main style={{ minHeight: '100vh' }}><h1>One</h1></main>\n`,
    'design/scenes/proto/two.tsx': `export const meta = { title: 'Two' }\nexport default () => <main style={{ minHeight: '100vh' }}><h1>Two</h1></main>\n`,
    'design/boards/proto.json': JSON.stringify({ version: 1, name: 'proto', order: 2, auto: false, nodes: [{ key: 'q1', frame: 'proto/one', x: 0, y: 0, w: 1440, h: 900 }, { key: 'q2', frame: 'proto/two', x: 1600, y: 0, w: 1440, h: 900 }] }),
    'design/boards/pad.json': JSON.stringify({ version: 1, name: 'pad', order: 1, auto: false, nodes: [{ key: 'p-one', frame: 'pad/sketch', x: 0, y: 0, w: 960, h: 640 }] }),
    'design/boards/deck.json': JSON.stringify({ version: 1, name: 'deck', order: 0, auto: false, nodes: IDS.map((id, i) => ({ key: `n${i}`, frame: `deck/${id}`, x: i * 1400, y: 0, w: 1280, h: 720 })) }),
  })
  dev = await startDev(root)
  const page = /```html\n([\s\S]*?)```/.exec(readFileSync(join(import.meta.dirname, '..', 'docs', 'agent-drive.md'), 'utf8'))![1]!.replace('http://localhost:4805', dev.origin)
  room = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(page) })
  await new Promise<void>((r) => room.listen(0, 'localhost', r))
  origin = `http://localhost:${(room.address() as { port: number }).port}`
  await decideOrigin(origin, 'allow', { again: true })
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close(); room?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

// in the room: every message from the canvas, kept. In the canvas: Vite's socket, kept, to play a full reload through it
const BEFORE = `if (window === top) { window.__heard = []; addEventListener('message', (e) => { const f = document.getElementById('canvas'); if (f && e.source === f.contentWindow) __heard.push(e.data) }) }
  else { const W = WebSocket; window.WebSocket = class extends W { constructor(...a) { super(...a); (window.__sockets ||= []).push(this) } } }`

async function visit() {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  const contexts = new Map<string, number>()
  const off = browser!.on((m) => { if (m.sessionId === s && m.method === 'Runtime.executionContextCreated' && m.params.context.auxData?.isDefault) contexts.set(m.params.context.auxData.frameId, m.params.context.id) })
  await browser!.send('Page.addScriptToEvaluateOnNewDocument', { source: BEFORE }, s)
  await browser!.go(s, origin)
  await browser!.send('Page.bringToFront', {}, s)
  const ev = (js: string) => browser!.eval(s, js)
  await browser!.until(s, `/ready/.test(document.getElementById('log').textContent)`, 60_000)
  const { frameTree } = await browser!.send('Page.getFrameTree', {}, s)
  const canvas = frameTree.childFrames[0].frame.id as string
  const inside = async (js: string) => {
    const r = await browser!.send('Runtime.evaluate', { expression: js, contextId: contexts.get(canvas), returnByValue: true, awaitPromise: true }, s)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value
  }
  const key = async (key: string, code = key) => { for (const type of ['keyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key, code, ...(key === 'Escape' ? { windowsVirtualKeyCode: 27 } : {}) }, s) }
  return {
    s, ev, inside, off, key,
    asks: (...steps: object[]) => ev(`drive(...${JSON.stringify(steps)})`),
    /** what the room heard since the last look, answers aside */
    told: async () => JSON.parse(await ev(`JSON.stringify(__heard.splice(0).filter((m) => m.marver !== 'answer'))`)) as any[],
    until: (js: string, ms = 10_000) => browser!.until(s, js, ms),
  }
}
const kinds = (ms: any[]) => ms.map((m) => m.marver === 'hand' ? `hand ${m.kind}` : m.marver === 'visibility' ? `visibility ${m.visible}` : m.marver === 'held' ? `held ${m.held}` : m.marver)

describe('what the canvas tells the page that embeds it', () => {
  it('ready lists the messages; the tab out of sight and back; words held, then let go - a field cleared by a script too', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    const ready = (await t.told()).find((m) => m.marver === 'ready')
    expect(ready.events).toEqual(expect.arrayContaining(['visibility', 'held', 'ui', 'reloading', 'hand']))

    const { targetInfos } = await browser.send('Target.getTargets')
    const mine = targetInfos.find((x: { url: string; type: string }) => x.type === 'page' && x.url.startsWith(origin))
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: mine.browserContextId })
    await t.until(`__heard.some((m) => m.marver === 'visibility')`)
    await browser.send('Target.closeTarget', { targetId })
    await t.until(`__heard.filter((m) => m.marver === 'visibility').length === 2`)
    expect(kinds(await t.told())).toEqual(['visibility false', 'visibility true'])

    await t.inside(`(() => { const i = document.createElement('input'); i.id = 'words'; document.body.append(i); i.value = 'not sent'; i.dispatchEvent(new Event('input', { bubbles: true })); return 1 })()`)
    await t.until(`__heard.some((m) => m.marver === 'held')`)
    expect(await t.asks({ do: 'next' })).toMatchObject({ ok: false, error: { code: 'held' } })
    await t.inside(`(document.getElementById('words').value = '', 1)`)
    await t.until(`__heard.filter((m) => m.marver === 'held').length === 2`)
    expect((await t.told()).map((m) => [m.marver, m.held, m.state.held])).toEqual([['held', 'words', 'words'], ['held', null, null]])
  }, 90_000)

  it('what a command changed is its answer\'s to say: no visibility for a search the agent closed', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.told()
    await t.ev(`(document.getElementById('canvas').focus(), 1)`)
    await browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'k', code: 'KeyK', modifiers: 4, windowsVirtualKeyCode: 75 }, t.s)
    await browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'k', code: 'KeyK', modifiers: 4, windowsVirtualKeyCode: 75 }, t.s)
    await t.until(`__heard.some((m) => m.marver === 'visibility')`)
    expect((await t.told()).filter((m) => m.marver === 'visibility')).toEqual([expect.objectContaining({ visible: false, state: expect.objectContaining({ over: 'search' }) })])
    expect(await t.asks({ do: 'reset' })).toMatchObject({ ok: true, visible: true })
    await wait(800)
    expect(kinds(await t.told())).toEqual([])
  }, 90_000)

  it('the person takes back the UI an agent hid: their Esc, H, leaving play - never the agent\'s own exit or reset', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.ev(`(document.getElementById('canvas').focus(), 1)`)
    await t.told()
    // their Esc on the canvas
    expect(await t.asks({ do: 'ui', all: false })).toMatchObject({ ok: true, state: { ui: { all: false } } })
    await t.key('Escape')
    await t.until(`__heard.some((m) => m.marver === 'ui')`)
    expect(kinds(await t.told())).toEqual(['hand esc', 'ui'])
    // the agent's own: nothing
    await t.asks({ do: 'ui', all: false })
    await t.asks({ do: 'play', frame: 'deck/01-a' })
    await t.asks({ do: 'exit' })
    await t.asks({ do: 'reset' })
    await t.asks({ do: 'ui', all: false })
    await t.asks({ do: 'ui', all: true })
    await wait(600)
    expect(kinds(await t.told())).toEqual([])
    // H
    await t.asks({ do: 'ui', all: false })
    await t.key('h', 'KeyH')
    await t.until(`__heard.some((m) => m.marver === 'ui')`)
    expect(kinds(await t.told())).toEqual(['hand key', 'ui'])
    // their Esc out of play
    await t.asks({ do: 'ui', all: false }, { do: 'play', frame: 'deck/02-b' })
    await t.ev(`(document.getElementById('canvas').focus(), 1)`)
    await t.key('Escape')
    await t.until(`__heard.some((m) => m.marver === 'ui')`)
    const left = await t.told()
    expect(kinds(left)).toEqual(['hand esc', 'ui'])
    expect(left[1].state).toMatchObject({ mode: 'canvas', ui: { all: true } })
    // `marver show` out of play brings the UI back too: nobody's doing
    await t.asks({ do: 'ui', all: false }, { do: 'play', frame: 'deck/02-b' })
    expect(await t.inside(`__mvShow.showTarget({ board: 'deck', seq: ${Date.now()} }, 'server')`)).toBe('shown')
    expect((await t.asks({ do: 'state' })).state).toMatchObject({ mode: 'canvas', ui: { all: true } })
    await wait(600)
    expect(kinds(await t.told())).toEqual([])
  }, 90_000)

  it('every way a show brings back what an agent hid is nobody\'s doing: out of play, out of a drawing, the pins a thread needs', async (ctx) => {
    if (!browser) return ctx.skip()
    appendEvents(join(root, 'design', 'comments'), 'deck', [{ id: 'e-ev-1', ts: Date.now() - 500, type: 'create', commentId: 't-ev', board: 'deck', frame: 'deck/01-a', nodeKey: 'n0', author: { name: 'Nic' }, body: 'look here' }])
    const t = await visit()
    await t.inside(`new Promise((r) => { const k = () => __mvComments.getState().threads.some((x) => x.id === 't-ev') ? r(1) : setTimeout(k, 50); k() })`)
    await t.told()
    let seq = Date.now()
    const show = (target: object) => t.inside(`__mvShow.showTarget(${JSON.stringify({ ...target, seq: ++seq })}, 'server')`)
    // out of play
    await t.asks({ do: 'ui', all: false }, { do: 'play', frame: 'deck/02-b' })
    expect(await show({ board: 'deck' })).toBe('shown')
    // out of a drawing, played
    await t.asks({ do: 'ui', all: false }, { do: 'open', board: 'pad' })
    await t.inside(`(__mvStore.getState().select('p-one'), 1)`)
    await t.ev(`(document.getElementById('canvas').focus(), 1)`)
    await t.key('p', 'KeyP')
    await t.inside(`new Promise((r) => { const k = () => document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas') ? r(1) : setTimeout(k, 50); k() })`)
    await wait(500)   // its link to the drawing's document is up
    await t.told()   // the person's own p
    expect(await show({ board: 'deck' })).toBe('shown')
    // the pins a thread needs, hidden by the agent
    await t.asks({ do: 'ui', pins: false })
    expect(await show({ board: 'deck', c: 't-ev' })).toBe('shown')
    expect((await t.asks({ do: 'state' })).state.ui.pins).toBe(true)
    await wait(600)
    expect(kinds(await t.told())).toEqual([])
  }, 90_000)

  it('the device: in the state; the person\'s own pick told, and kept from frame to frame; never told for a command\'s', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    expect((await t.asks({ do: 'state' })).state.device).toBeNull()
    const own = (await t.asks({ do: 'play', frame: 'proto/one' })).state.device
    // a script's digit key changes the device, and is nobody's pick
    await t.told()
    for (const k of [1, 2]) await t.inside(`(dispatchEvent(new KeyboardEvent('keydown', { key: '${k}', code: 'Digit${k}' })), 1)`)
    expect((await t.asks({ do: 'state' })).state.device).not.toBe(own)
    await wait(500)
    expect(kinds(await t.told())).toEqual([])
    await t.asks({ do: 'play', frame: 'proto/one', device: own })
    expect(own).toEqual(expect.any(String))
    expect(own).not.toBe('fill')
    await t.ev(`(document.getElementById('canvas').focus(), 1)`)
    await t.told()
    // Fill Window, by its digit
    for (let k = 1; k <= 9 && (await t.asks({ do: 'state' })).state.device !== 'fill'; k++) await t.key(String(k), `Digit${k}`)
    await t.until(`__heard.some((m) => m.marver === 'ui')`)
    const picked = (await t.told()).filter((m) => m.marver === 'ui')
    expect(picked.at(-1).state.device).toBe('fill')
    // the next step of the tour keeps it, across boards' frames too; a command's device is never the person's
    expect((await t.asks({ do: 'play', frame: 'proto/two' })).state).toMatchObject({ frame: 'proto/two', device: 'fill' })
    expect((await t.asks({ do: 'play', frame: 'deck/01-a', as: 'prototype' })).state).toMatchObject({ frame: 'deck/01-a', device: 'fill' })
    expect((await t.asks({ do: 'play', frame: 'proto/one', device: own })).state.device).toBe(own)
    await wait(500)
    expect(kinds(await t.told()).filter((k) => k === 'ui')).toEqual([])
    // from the canvas: the frame's own
    await t.asks({ do: 'exit' })
    await t.asks({ do: 'play', frame: 'proto/one', device: 'fill' })
    await t.asks({ do: 'exit' })
    expect((await t.asks({ do: 'play', frame: 'proto/two' })).state.device).toBe(own)
  }, 90_000)

  it('a full reload from Vite: said first, and the page that says hello again is answered', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.told()
    await t.inside(`(__sockets.find((s) => s.protocol === 'vite-hmr').dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'full-reload', path: '*' }) })), 1)`)
    await t.until(`__heard.some((m) => m.marver === 'ready')`, 60_000)
    expect(kinds(await t.told())).toEqual(['reloading', 'ready'])
    expect(await t.ev(`document.getElementById('log').textContent`)).toMatch(/the canvas loads again\nready: deck/)
  }, 90_000)
})

describe('spec 48 Part E: a canvas its page hides sleeps', () => {
  const FRAME = `document.querySelector('iframe[title="deck/01-a"]').contentWindow`
  it('display:none: its frames draw nothing and the room hears visibility false; displayed again they wake - no reload, the camera as it was', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    expect((await t.told()).find((m) => m.marver === 'ready')).toMatchObject({ sleeps: true, settle: true })
    await t.until(`!!document.getElementById('canvas')`)
    await t.inside(`(() => { window.__mark = 1; const w = ${FRAME}; w.__mark = 1; w.__n = 0; const f = () => { w.__n++; w.requestAnimationFrame(f) }; w.requestAnimationFrame(f); return 1 })()`)
    const look = async () => JSON.parse(await t.inside(`JSON.stringify({ n: ${FRAME}.__n, marks: [window.__mark, ${FRAME}.__mark], world: document.getElementById('sh-world').style.transform })`))
    await wait(300)
    const before = await look()
    expect(before.n).toBeGreaterThan(3)
    const zoom = (await t.asks({ do: 'state' })).state.zoom

    await t.ev(`(document.getElementById('canvas').style.display = 'none', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility')`)
    expect(kinds(await t.told())).toEqual(['visibility false'])
    const asleep = await look()
    await wait(500)
    expect((await look()).n - asleep.n).toBeLessThanOrEqual(1)   // its frames draw nothing, as in a tab in the background
    expect(await t.asks({ do: 'state' })).toMatchObject({ ok: true, visible: false })

    await t.ev(`(document.getElementById('canvas').style.display = '', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility')`)
    expect(kinds(await t.told())).toEqual(['visibility true'])
    await wait(300)
    const after = await look()
    expect(after.n).toBeGreaterThan(asleep.n + 3)
    expect(after.marks).toEqual([1, 1])            // the same documents: nothing loaded again
    expect(after.world).toBe(before.world)         // the camera where it was
    expect(await t.asks({ do: 'state' })).toMatchObject({ ok: true, visible: true, state: { zoom } })
  }, 90_000)

  it('hidden is a size, never an intersection: scrolled off then hidden, hidden then scrolled off, an iframe of no height', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.told()
    const frame = `document.getElementById('canvas')`
    await t.ev(`(document.body.append(Object.assign(document.createElement('div'), { style: 'height: 6000px' })), 1)`)
    /** the room's visibility messages from now, waited for until there are `n` */
    const heard = async (n: number) => { await t.until(`__heard.filter((m) => m.marver === 'visibility').length >= ${n}`); return kinds(await t.told()) }
    // scrolled fully off screen: still shown - then hidden there: told
    await t.ev(`(scrollTo(0, 5000), 1)`); await wait(400)
    await t.ev(`(${frame}.style.display = 'none', 1)`)
    expect(await heard(1)).toEqual(['visibility false'])
    // displayed again while still scrolled off: awake
    await t.ev(`(${frame}.style.display = '', 1)`)
    expect(await heard(1)).toEqual(['visibility true'])
    // the reverse: hidden in view, scrolled off while hidden, displayed off screen: awake, told once each
    await t.ev(`(scrollTo(0, 0), 1)`); await wait(300)
    await t.ev(`(${frame}.style.display = 'none', 1)`)
    expect(await heard(1)).toEqual(['visibility false'])
    await t.ev(`(scrollTo(0, 5000), 1)`); await wait(300)
    await t.ev(`(${frame}.style.display = '', 1)`)
    expect(await heard(1)).toEqual(['visibility true'])
    expect(await t.asks({ do: 'state' })).toMatchObject({ ok: true, visible: true })
    // an iframe of no height: hidden; its height back: shown
    await t.ev(`(scrollTo(0, 0), ${frame}.style.height = '0px', 1)`)
    expect(await heard(1)).toEqual(['visibility false'])
    await t.ev(`(${frame}.style.height = '', 1)`)
    expect(await heard(1)).toEqual(['visibility true'])
  }, 90_000)

  it('a room that opens before it displays: open a frame, then a node, on a board not loaded yet - each boots, asked for by name', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.ev(`(document.getElementById('canvas').style.display = 'none', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility' && !m.visible)`)
    expect(await t.asks({ do: 'open', frame: 'proto/one' })).toMatchObject({ ok: true, visible: false, state: { board: 'proto' } })
    expect(await t.inside(`__mvStore.getState().nodes.find((n) => n.key === 'q2').status`)).toBe('loading')   // not asked: it waits
    expect(await t.asks({ do: 'open', node: 'q2' })).toMatchObject({ ok: true, visible: false })
    expect(await t.inside(`__mvStore.getState().nodes.map((n) => n.status).join()`)).toBe('ready,ready')
    await t.ev(`(document.getElementById('canvas').style.display = '', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility' && m.visible)`)
  }, 90_000)

  it('hidden mid-flight: the camera lands where it was going, at once, and the move answers', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    // the camera, to a tenth of a pixel (a landing in one step may round the last digit otherwise than a flight's end)
    const world = () => t.inside(`(() => { const c = __mvJamCanvas.transform(); return [c.x, c.y, c.s].map((v) => v.toFixed(1)).join() })()`)
    expect(await t.asks({ do: 'open', frame: 'deck/01-a' })).toMatchObject({ ok: true })
    expect(await t.asks({ do: 'open', frame: 'deck/03-c' })).toMatchObject({ ok: true })
    const there = await world()
    expect(await t.asks({ do: 'open', frame: 'deck/01-a' })).toMatchObject({ ok: true })
    expect(await world()).not.toBe(there)
    // the iframe hidden while the move's flight is in the air
    await t.ev(`(window.__going = drive({ do: 'open', frame: 'deck/03-c' }), 1)`)
    await t.inside(`new Promise((r) => { const look = () => (__mvJamCanvas.cameraBusy() ? r(1) : requestAnimationFrame(look)); look() })`)
    await t.ev(`(document.getElementById('canvas').style.display = 'none', 1)`)
    const a = await t.ev(`__going`)
    expect(a).toMatchObject({ ok: true, visible: false })
    expect(a.ms).toBeLessThan(1500)
    expect(await world()).toBe(there)
    await t.ev(`(document.getElementById('canvas').style.display = '', 1)`)
    await wait(300)
    expect(await world()).toBe(there)
  }, 90_000)

  it('a frame opened while hidden is framed once shown, as it would have been shown - no fit on a box of no size', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    const camera = () => t.inside(`(() => { const c = __mvJamCanvas.transform(); return [c.x, c.y, c.s].map((v) => v.toFixed(1)).join() })()`)
    // shown: where opening deck/03-c puts the camera
    expect(await t.asks({ do: 'open', frame: 'deck/03-c' })).toMatchObject({ ok: true })
    const there = await camera()
    expect(await t.asks({ do: 'open', frame: 'deck/01-a' })).toMatchObject({ ok: true })
    // hidden: the same open answers, and the camera waits for a box
    await t.ev(`(document.getElementById('canvas').style.display = 'none', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility' && !m.visible)`)
    expect(await t.asks({ do: 'open', frame: 'deck/03-c' })).toMatchObject({ ok: true, visible: false })
    await t.ev(`(document.getElementById('canvas').style.display = '', 1)`)
    await t.until(`__heard.some((m) => m.marver === 'visibility' && m.visible)`)
    await wait(200)
    expect(await camera()).toBe(there)
    // a camera move while hidden replaces what was kept
    await t.ev(`(document.getElementById('canvas').style.display = 'none', 1)`); await wait(300)
    expect(await t.asks({ do: 'open', frame: 'deck/01-a' })).toMatchObject({ ok: true })
    expect(await t.asks({ do: 'zoom', to: 1 })).toMatchObject({ ok: true })
    const zoomed = await camera()
    await t.ev(`(document.getElementById('canvas').style.display = '', 1)`); await wait(400)
    expect(await camera()).toBe(zoomed)
  }, 90_000)

  it('a canvas that is the page itself is the tab: a root of no size changes nothing', async (ctx) => {
    if (!browser) return ctx.skip()
    const s = await browser.tab({ width: 1400, height: 900 })
    tabs.push(s)
    await browser.go(s, `${dev!.origin}/#/b/deck`)
    await browser.send('Page.bringToFront', {}, s)
    await browser.until(s, `!!window.__mvDrive && __mvStore.getState().nodes.length > 0`, 60_000)
    await browser.eval(s, `(document.documentElement.style.display = 'none', 1)`)
    await wait(300)
    expect(await browser.eval(s, `__mvDrive.run({ marver: 'drive', v: 1, id: 'top', steps: [{ do: 'state' }] }, { door: 'test', hands: () => false }).then((a) => a.visible)`)).toBe(true)
  }, 60_000)
})

describe('prepare, alone', () => {
  it('answers once the frame is warm, and says so; at once, and not warm, when it cannot be', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    // on the canvas: a stage parked at it - as the play that comes plays it (a slide as slides, on any board) - and taken
    expect(await t.asks({ do: 'prepare', frame: 'deck/05-slow' })).toMatchObject({ ok: true, warm: true, state: { mode: 'canvas' } })
    expect(await t.asks({ do: 'prepare', frame: 'deck/05-slow' })).toMatchObject({ ok: true, warm: true })
    const taken = await t.asks({ do: 'play', frame: 'deck/05-slow' })
    expect(taken).toMatchObject({ ok: true, state: { frame: 'deck/05-slow', mode: 'slides' } })
    expect(taken.ms).toBeLessThan(1000)   // its module waits 1.5 s: the stage parked is the one shown
    await t.asks({ do: 'exit' })
    // one whose frame is edited while it first loads: no longer what it shows
    const editing = t.asks({ do: 'prepare', frame: 'deck/06-slower' })
    await wait(400)
    writeFileSync(join(root, 'design/scenes/deck/06-slower.tsx'), readFileSync(join(root, 'design/scenes/deck/06-slower.tsx'), 'utf8').replace('<h1>', '<h1 data-edit="1">'))
    expect(await editing).toMatchObject({ ok: true, warm: false })
    await t.asks({ do: 'play', frame: 'deck/01-a' }); await t.asks({ do: 'exit' })   // the stale one let go of
    // one parked, and its frame edited since: no longer what it shows, and never put aside for another
    expect(await t.asks({ do: 'prepare', frame: 'deck/03-c' })).toMatchObject({ ok: true, warm: true })
    writeFileSync(join(root, 'design/scenes/deck/03-c.tsx'), readFileSync(join(root, 'design/scenes/deck/03-c.tsx'), 'utf8').replace('<h1>', '<h1 data-edit="1">'))
    await t.inside(`new Promise((r) => { const m0 = JSON.stringify(__mvStore.getState().marks); const t0 = Date.now(); const k = () => JSON.stringify(__mvStore.getState().marks) !== m0 || Date.now() - t0 > 5000 ? r(1) : setTimeout(k, 50); k() })`)
    expect(await t.asks({ do: 'prepare', frame: 'deck/03-c' })).toMatchObject({ ok: true, warm: false })
    expect(await t.asks({ do: 'play', frame: 'deck/02-b' })).toMatchObject({ ok: true, state: { frame: 'deck/02-b' } })
    // in play: imported in the open stage; one it does not know, at once
    expect(await t.asks({ do: 'prepare', frame: 'deck/05-slow' })).toMatchObject({ ok: true, warm: true, state: { frame: 'deck/02-b' } })
    const unknown = await t.asks({ do: 'prepare', frame: 'deck/99-none' })
    expect(unknown).toMatchObject({ ok: true, warm: false })
    expect(unknown.ms).toBeLessThan(300)
    // another frame loading behind the view: it is never put aside
    await t.asks({ do: 'exit' })
    await t.ev(`(window.__going = drive({ do: 'play', frame: 'deck/05-slow' }), 1)`)
    await wait(150)
    const busy = await t.asks({ do: 'prepare', frame: 'deck/03-c' })
    expect(busy).toMatchObject({ ok: true, warm: false })
    expect(busy.ms).toBeLessThan(300)
    expect(await t.ev('__going')).toMatchObject({ ok: true, state: { frame: 'deck/05-slow' } })
  }, 90_000)
})
