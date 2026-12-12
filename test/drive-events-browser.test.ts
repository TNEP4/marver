import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { decideOrigin } from '../src/server/drive.ts'

/**
 * Agent drive 0.47.1: what the canvas tells the page that embeds it without being asked - the tab out of sight and back,
 * words held and let go, the person taking back the UI an agent hid, a reload on its way - and `prepare` saying whether the
 * frame is warm. The example page of docs/agent-drive.md on another port, a real `marver dev`, a real Chrome; every message
 * the room hears is kept. Skips without Chrome.
 */
const IDS = ['01-a', '02-b', '03-c', '05-slow']
let room: Server, root = '', dev: Dev | null = null, browser: Browser | null = null, origin = ''
const tabs: string[] = []
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  const slide = (id: string, head = '') => `${head}\nexport const meta = { title: '${id}', slide: true }\nexport default function F() { return <main id="f" style={{ minHeight: '100vh', padding: 80 }}><h1>${id}</h1></main> }\n`
  root = fixtureRoot('mv-drive-events-', {
    'design/config.ts': 'export default { jam: false }\n',
    ...Object.fromEntries(IDS.map((id) => [`design/scenes/deck/${id}.tsx`, slide(id, id === '05-slow' ? 'await new Promise((r) => setTimeout(r, 1500))' : '')])),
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
