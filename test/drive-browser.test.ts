import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { decideOrigin } from '../src/server/drive.ts'
import type { Answer, Command, Step } from '../src/shared/drive.ts'

/**
 * Agent drive in the page (spec 47), against a REAL `marver dev` and a REAL Chrome: the person's input counted once wherever
 * it happens and never a script's; commands over HTTP on the canvas - places, refusals, the rescue from every mode - and
 * what a person's wheel or press does to one under way; a command during the boot; `marver show` out of play by play's own
 * way. Then the example page of docs/agent-drive.md as it is written, on another port: refused, allowed, driven, told of
 * the person, and let go. Play's own steps are tested with the player. Skips without Chrome.
 */

const FRAME = (t: string, more = '') => `export const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ minHeight: 1600, padding: 24 }}><h1>${t}</h1><input aria-label="Name" />${more}</main>\n`
const board = (name: string, order: number, nodes: object[]) => JSON.stringify({ version: 1, name, order, auto: false, nodes })
let root = '', dev: Dev | null = null, browser: Browser | null = null
const tabs: string[] = []

beforeAll(async () => {
  root = fixtureRoot('mv-drive-', {
    'design/config.ts': 'export default { jam: false }\n',
    'design/scenes/demo/one.tsx': FRAME('One'),
    'design/scenes/demo/two.tsx': FRAME('Two'),
    'design/scenes/far/three.tsx': FRAME('Three'),
    'design/boards/main.json': board('main', 0, [
      { key: 'n-one', frame: 'demo/one', x: 0, y: 0, w: 390, h: 844 },
      { key: 'n-two', frame: 'demo/two', x: 3000, y: 0, w: 390, h: 844 },
      { key: 'n-two-b', frame: 'demo/two', x: 6000, y: 0, w: 390, h: 844 },
    ]),
    'design/boards/other.json': board('other', 1, [{ key: 'n-three', frame: 'far/three', x: 0, y: 0, w: 390, h: 844 }]),
    'design/scenes/pad/sketch.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [{ id: 'box', type: 'rectangle', x: 20, y: 20, width: 100, height: 60 }], appState: {}, files: {} }),
    'design/boards/pad.json': board('pad', 3, [{ key: 'p-one', frame: 'pad/sketch', x: 0, y: 0, w: 960, h: 640 }]),
    'design/scenes/bad/crash.tsx': `export default () => { throw new Error('no plan for hunter2@example.com') }\n`,
    'design/boards/bad.json': board('bad', 4, [{ key: 'b-one', frame: 'bad/crash', x: 0, y: 0, w: 390, h: 844 }]),
    'design/boards/shut.json': board('shut', 2, [{ key: 's-one', frame: 'demo/one', x: 0, y: 0, w: 390, h: 844 }]),
    'design/publish.json': JSON.stringify({ version: 2, boards: { shut: { max: 'read', open: 'present', lock: true } } }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const token = () => JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token as string
let n = 0
const post = async (path: string, body: object) => (await fetch(`${dev!.origin}/__mv/api/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token() }, body: JSON.stringify(body) })).json()
const drive = (steps: Step[], o: Partial<Command> = {}): Promise<Answer> => post('drive', { marver: 'drive', v: 1, id: `t${++n}`, steps, ...o })
const state = async () => (await drive([{ do: 'state' }])).state!
/** "ok", or the refusal's code. */
const says = async (...steps: Step[]) => { const a = await drive(steps); return a.ok ? 'ok' : a.error.code }

async function open(hash = '#/b/main', before?: string) {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  if (before) await browser!.send('Page.addScriptToEvaluateOnNewDocument', { source: before }, s)
  await browser!.go(s, `${dev!.origin}/${hash}`)
  const t = {
    s,
    ev: (js: string) => browser!.eval(s, js),
    until: (js: string, ms = 20_000) => browser!.until(s, js, ms),
    mouse: (type: string, x: number, y: number, more = {}) => browser!.send('Input.dispatchMouseEvent', { type, x, y, ...more }, s),
    async click(x: number, y: number) { await t.mouse('mousePressed', x, y, { button: 'left', clickCount: 1 }); await t.mouse('mouseReleased', x, y, { button: 'left', clickCount: 1 }) },
    key: (key: string, more = {}) => browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', key, code: key, ...more }, s),
  }
  if (!before) await t.until(`!!window.__mvDrive && __mvStore.getState().nodes.length > 0 && __mvStore.getState().nodes.every((n) => n.status === 'ready')`)
  await browser!.send('Page.bringToFront', {}, s)
  return t
}
const COUNT = '__mvDrive.person.count()'
/** Each input told, by its kind. */
const HEAR = `(window.__kinds = [], __mvDrive.person.on((k) => __kinds.push(k)), 1)`

describe('the person\'s input', () => {
  it('counts each press, key and wheel once - in the shell, inside a frame, on the stage - and never a script\'s', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    await t.ev(HEAR)
    await t.click(700, 880)
    await t.key('Shift')
    await t.key('Escape'); await t.key('Escape', { autoRepeat: true })
    await t.mouse('mouseWheel', 700, 450, { deltaX: 0, deltaY: 10 })
    await t.until(`__kinds.length >= 3`)
    expect(await t.ev(`__kinds.join()`)).toBe('press,key,wheel')
    // a script's: the shell's window and a frame's own document
    await t.ev(`(() => { const d = document.querySelector('[data-node="n-one"] iframe').contentDocument
      for (const w of [window, d.defaultView]) { w.dispatchEvent(new KeyboardEvent('keydown', { key: 'x' })); w.dispatchEvent(new PointerEvent('pointerdown')); w.dispatchEvent(new WheelEvent('wheel')) }
      d.querySelector('input').click(); return 1 })()`)
    expect(await t.ev(COUNT)).toBe(3)
    // inside a frame the person is in: its document hears it, the shell never does
    expect(await says({ do: 'open', frame: 'demo/one' })).toBe('ok')
    await t.ev(`(__mvStore.getState().setInteract('n-one'), __kinds.length = 0, 1)`)
    await wait(300)
    await t.click(700, 500); await t.mouse('mouseWheel', 700, 500, { deltaX: 0, deltaY: 40 }); await t.key('a')
    await t.until(`__kinds.length >= 3`)
    expect(await t.ev(`__kinds.join()`)).toBe('press,wheel,key')
    // a document that loads again is heard again, once
    await t.ev(`(document.querySelector('[data-node="n-one"] iframe').contentWindow.location.reload(), __kinds.length = 0, 1)`)
    await wait(1500)
    await t.click(700, 500)
    await t.until(`__kinds.length >= 1`)
    expect(await t.ev(`__kinds.join()`)).toBe('press')
    // the stage
    await t.ev(`(__mvStore.getState().setInteract(null), 1)`)
    await t.key('p', { code: 'KeyP', text: 'p' })
    await t.until(`!!document.querySelector('.sh-play iframe')?.contentDocument?.querySelector('h1')`)
    await t.ev(`(__kinds.length = 0, 1)`)
    await t.click(700, 450); await t.key('r', { code: 'KeyR' })
    await t.until(`__kinds.length >= 2`)
    expect(await t.ev(`__kinds.join()`)).toBe('press,key')
  }, 60_000)

  it('the Mac app\'s menu is the person\'s choice: one, though the key it replays is a script\'s', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/main', `window.marverApp = Object.freeze({ v: 1, topInset: 0, hello() {}, theme() {}, busy() {}, menu() {}, onAppState: (fn) => { window.__says = fn; return () => {} }, onMenuClick: (fn) => { window.__menu = fn; return () => {} } })`)
    await t.until(`!!window.__mvDrive && __mvStore.getState().nodes.length > 0`)
    await t.ev(HEAR)
    await t.ev(`(__menu({ id: 'notes' }), 1)`)
    expect(await t.ev(`__kinds.join()`)).toBe('go')
    // its tab out of sight, as the app says it: what runs ends there, nothing else starts, and what is read still is
    await t.ev(`(() => { const real = window.fetch.bind(window); window.fetch = async (u, i) => { if (String(u.url ?? u).split('?')[0].endsWith('/boards/other')) { window.__asked = 1; await new Promise((r) => { window.__go = r }) } return real(u, i) }; return 1 })()`)
    const going = drive([{ do: 'open', board: 'other' }, { do: 'ui', all: false }])
    await t.until('window.__asked')
    await t.ev(`(__says('hidden'), 1)`)
    expect(await going).toMatchObject({ ok: false, done: 0, error: { code: 'not-here' }, state: { board: 'main', ui: { all: true } } })
    await t.ev('(__go(), 1)')
    expect(await says({ do: 'zoom', to: 'all' })).toBe('not-here')
    expect(await drive([{ do: 'state' }])).toMatchObject({ ok: true, visible: false, state: { board: 'main' } })
    expect((await (await fetch(`${dev!.origin}/__mv/api/drive/pages`, { headers: { 'x-mv-work': token() } })).json()).pages).toEqual([expect.objectContaining({ label: 'app', visible: false })])
    await t.ev(`(__says('untrusted'), 1)`)
    expect(await says({ do: 'zoom', to: 'all' })).toBe('not-here')
    expect(await says({ do: 'state' })).toBe('ok')
  }, 60_000)
})

describe('what drive keeps of a page', () => {
  it('nothing of a frame that left, or that loaded again: its listeners go with its document', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    const n = () => t.ev('__mvDrive.person.listening()')
    await t.until(`__mvDrive.person.listening() === 4`)   // the shell, and three frames
    for (let i = 0; i < 3; i++) {
      await t.ev(`(document.querySelector('[data-node="n-one"] iframe').contentWindow.location.reload(), 1)`)
      await wait(700)
    }
    await t.until(`__mvDrive.person.listening() === 4`)
    for (const board of ['other', 'main', 'other']) await drive([{ do: 'open', board }])
    await t.until(`__mvStore.getState().nodes.every((n) => n.status === 'ready')`)
    await wait(300)
    expect(await n()).toBe(2)
  }, 60_000)
})

describe('the canvas, over HTTP', () => {
  it('opens boards, scenes, frames and one copy; refuses what is not there before anything moves', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    const a = await drive([{ do: 'open', frame: 'far/three' }])
    expect(a).toMatchObject({ ok: true, done: 1, visible: true, state: { board: 'other', mode: 'canvas', selected: [{ node: 'n-three', frame: 'far/three' }], visible: [{ node: 'n-three' }], held: null, over: null } })
    const { place } = a.state!
    for (const s of [{ do: 'open', board: 'nope' }, { do: 'open', frame: 'demo/nope' }, { do: 'open', scene: 'nope' }, { do: 'open', board: 'other', frame: 'demo/one' }, { do: 'open', node: 'n-one' }] as Step[]) expect(await says(s), JSON.stringify(s)).toBe('missing')
    expect((await state()).place).toBe(place)
    expect(await drive([{ do: 'open', board: 'main', node: 'n-two-b' }])).toMatchObject({ ok: true, state: { selected: [{ node: 'n-two-b' }], visible: [{ node: 'n-two-b' }] } })
    // never added to a board
    expect(await t.ev(`__mvStore.getState().nodes.length`)).toBe(3)
    expect((await drive([{ do: 'open', scene: 'demo' }])).state!.selected).toHaveLength(3)
    const all = await drive([{ do: 'open', board: 'main' }])
    expect(all.state!.visible).toHaveLength(3)
    expect((await drive([{ do: 'zoom', to: 1 }])).state!.zoom).toBe(1)
    expect(await says({ do: 'zoom', to: 'selection' })).toBe('missing')
    await drive([{ do: 'open', node: 'n-one' }])
    expect((await drive([{ do: 'pan', y: 3 }])).state!.visible).toEqual([])
  }, 60_000)

  it('a frame that throws is said to; its own words go to the dev token\'s holder, to mend it with, and stay on its card', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    for (const a of [await drive([{ do: 'open', frame: 'bad/crash' }]), await drive([{ do: 'elements', frame: 'bad/crash' }])]) {
      expect(a).toMatchObject({ ok: false, error: { code: 'failed', message: expect.stringContaining('bad/crash shows an error') } })
      expect(JSON.stringify(a)).toContain('hunter2')
    }
    expect(await t.ev(`document.querySelector('[data-node="b-one"]').textContent`)).toContain('hunter2')
  }, 60_000)

  it('the person stops one under way, and its board never lands; a newer show does too', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    // the board's read held: the command caught on its way
    const hold = `(() => { const real = window.fetch.bind(window); window.__asked = 0
      window.__held = new Promise((r) => { window.__go = r })
      window.fetch = async (u, i) => { if (String(u.url ?? u).split('?')[0].endsWith('/boards/other')) { window.__asked++; await window.__held } return real(u, i) } })(), 1`
    await t.ev(hold)
    const a = drive([{ do: 'open', board: 'other' }, { do: 'ui', all: false }])
    await t.until('window.__asked === 1')
    await t.mouse('mouseWheel', 700, 450, { deltaX: 0, deltaY: 10 })
    expect(await a).toMatchObject({ ok: false, done: 0, error: { code: 'interrupted', input: 'wheel', step: 0 }, state: { board: 'main', ui: { all: true } } })
    const b = drive([{ do: 'open', board: 'other' }])
    await t.until('window.__asked === 2')
    await post('show', { board: 'main', f: ['demo/one'] })
    expect(await b).toMatchObject({ ok: false, error: { code: 'superseded' } })
    await t.ev('(window.__go(), 1)'); await wait(500)
    expect((await state()).board).toBe('main')
  }, 60_000)

  it('words not sent hold every move, and no read', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    await t.ev(`(() => { const f = document.createElement('textarea'); f.id = 'draft'; document.querySelector('.sh-app').append(f); f.value = 'half a thought'; f.dispatchEvent(new Event('input', { bubbles: true })); return 1 })()`)
    expect(await says({ do: 'open', board: 'other' })).toBe('held')
    expect(await says({ do: 'reset' })).toBe('held')
    expect(await state()).toMatchObject({ board: 'main', held: 'words' })
    await t.ev(`(document.getElementById('draft').remove(), 1)`)
    expect(await says({ do: 'open', board: 'other' })).toBe('ok')
  }, 60_000)

  it('reset: every mode left, the chrome and the sidebar back, nothing selected, the board whole', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    const S = '__mvStore.getState()'
    const key = (k: string, more = '') => `window.dispatchEvent(new KeyboardEvent('keydown', { key: '${k}'${more} }))`
    const hidden = `document.body.classList.contains('sh-hide-ui')`
    // each: what it takes to be there, and that it is
    for (const [what, js, there] of [
      ['inside a frame', `${S}.setInteract('n-one')`, `${S}.interact`],
      ['the Target', `${S}.setLaser(true)`, `${S}.laser`],
      ['UI hidden', key('h'), hidden],
      ['the sidebar closed', `${S}.togglePanel()`, `!${S}.panelOpen`],
      ['search', key('k', ', metaKey: true'), `__mvDrive.state().over === 'search'`],
      ['comment mode', key('c'), `document.body.classList.contains('sh-commenting')`],
      ['play, its UI hidden', `(${key('p')}, setTimeout(() => ${key('h')}, 400))`, `!!${S}.play && ${hidden}`],
    ] as const) {
      await t.ev(`(${js}, 1)`)
      await t.until(there)
      const a = await drive([{ do: 'reset' }])
      expect(a, what).toMatchObject({ ok: true, state: { mode: 'canvas', over: null, selected: [], ui: { all: true, sidebar: true } } })
      expect(a.state!.visible, what).toHaveLength(3)
      expect(await t.ev(`JSON.stringify([${S}.interact, ${S}.laser, !!${S}.play, document.body.classList.contains('sh-hide-ui'), document.body.classList.contains('sh-commenting'), !!document.querySelector('.sh-play')])`), what).toBe('[null,false,false,false,false,false]')
    }
  }, 60_000)

  it('reset leaves a played drawing by its own way out, its last stroke saved', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/pad')
    await t.ev(`(__mvStore.getState().select('p-one'), window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })), 1)`)
    await t.until(`!!document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas')`)
    expect(await state()).toMatchObject({ mode: 'drawing', frame: 'pad/sketch', visible: [] })
    expect(await says({ do: 'zoom', to: 'all' })).toBe('not-here')
    expect(await drive([{ do: 'reset' }])).toMatchObject({ ok: true, state: { mode: 'canvas', frame: null, visible: [{ node: 'p-one' }] } })
    expect(await t.ev(`!!document.querySelector('.dk-playhost')`)).toBe(false)
  }, 60_000)

  it('a command during the boot waits for it and has the camera', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/main?n=n-two', `(() => { const real = window.fetch.bind(window); window.fetch = async (u, i) => { if (String(u.url ?? u).split('?')[0].endsWith('/boards/main')) await new Promise((r) => { window.__go = r }); return real(u, i) } })()`)
    await t.until(`!!window.__mvDrive && !!window.__go`)
    const a = drive([{ do: 'open', node: 'n-one' }])
    await wait(300)
    await t.ev('(window.__go(), 1)')
    expect(await a).toMatchObject({ ok: true, state: { board: 'main', selected: [{ node: 'n-one' }], visible: [{ node: 'n-one' }] } })
    await wait(600)
    expect((await state()).visible).toEqual([{ node: 'n-one', frame: 'demo/one' }])
  }, 60_000)
})

describe('out of play', () => {
  const PLAY = `(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })), 1)`
  it('marver show leaves by play\'s own way: the UI hidden there is back', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    await t.ev(PLAY)
    await t.until(`!!document.querySelector('.sh-play')`)
    await t.ev(`(window.dispatchEvent(new KeyboardEvent('keydown', { key: 'h' })), 1)`)
    expect(await t.ev(`document.body.classList.contains('sh-hide-ui')`)).toBe(true)
    await post('show', { board: 'other' })
    await t.until(`__mvStore.getState().board === 'other' && !__mvStore.getState().play`)
    expect(await t.ev(`document.body.classList.contains('sh-hide-ui')`)).toBe(false)
  }, 60_000)
  it('a board locked to its view refuses, for show and for drive alike, and stays as it is', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/p/shut')
    await t.until(`!!document.querySelector('.sh-play iframe')?.contentDocument?.querySelector('h1')`)
    expect(await drive([{ do: 'open', board: 'main' }])).toMatchObject({ ok: false, error: { code: 'locked' }, state: { board: 'shut' } })
    expect(await t.ev(`__mvShow.showTarget({ board: 'main', seq: 1 }, 'server')`)).toBe('locked')
    expect(await t.ev(`__mvStore.getState().board + !!__mvStore.getState().play`)).toBe('shuttrue')
    expect(await t.ev(`document.querySelector('.sh-toasts').textContent`)).toMatch(/locked to this view/)
  }, 60_000)
})

describe('embedded: the example page of docs/agent-drive.md, on another port', () => {
  let room: Server, origin = ''
  beforeAll(async () => {
    const page = /```html\n([\s\S]*?)```/.exec(readFileSync(join(import.meta.dirname, '..', 'docs', 'agent-drive.md'), 'utf8'))![1]!.replace('http://localhost:4805', dev!.origin)
    room = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(page) })
    await new Promise<void>((r) => room.listen(0, 'localhost', r))
    origin = `http://localhost:${(room.address() as { port: number }).port}`
  })
  afterAll(() => { room?.close() })
  const visit = async () => {
    const s = await browser!.tab({ width: 1400, height: 900 })
    tabs.push(s)
    await browser!.go(s, origin)
    await browser!.send('Page.bringToFront', {}, s)
    return { s, ev: (js: string) => browser!.eval(s, js), logs: (re: string, ms = 20_000) => browser!.until(s, `${re}.test(document.getElementById('log').textContent)`, ms) }
  }

  it('refused, and told how; then allowed: ready, driven, answered, told of the person - the iframe never replaced', async (ctx) => {
    if (!browser) return ctx.skip()
    const no = await visit()
    await no.logs('/not allowed: npx marver drive allow/')
    await browser.closeTab(tabs.pop()!)

    await decideOrigin(origin, 'allow')
    const t = await visit()
    await t.logs('/ready: main/')
    await t.ev(`(window.__frame = document.getElementById('canvas'), window.__loads = 0, __frame.addEventListener('load', () => __loads++), 1)`)
    const asks = (...steps: object[]) => t.ev(`drive(...${JSON.stringify(steps)})`)
    expect(await asks({ do: 'open', frame: 'far/three' })).toMatchObject({ ok: true, visible: true, state: { board: 'other', input: 0, hand: null } })
    expect(await asks({ do: 'click', on: 'One' })).toMatchObject({ ok: false, error: { code: 'no-hands' } })
    expect(await t.ev('__loads')).toBe(0)
    // named by its address, for the CLI
    expect((await (await fetch(`${dev!.origin}/__mv/api/drive/pages`, { headers: { 'x-mv-work': token() } })).json()).pages).toEqual([{ id: (await asks({ do: 'state' })).state.page, label: 'room', visible: true }])
    // the person, inside the canvas
    for (const type of ['mousePressed', 'mouseReleased']) await browser.send('Input.dispatchMouseEvent', { type, x: 900, y: 760, button: 'left', clickCount: 1 }, t.s)
    await t.logs('/the person did something: press/')
    expect(await asks({ do: 'state' })).toMatchObject({ state: { input: 1, hand: expect.any(Number) } })
    // the owner's no: it ends within 5 s, and the canvas tells it nothing more
    await decideOrigin(origin, 'disallow')
    await t.logs('/not allowed/', 8000)
    expect(await t.ev(`Promise.race([drive({ do: 'state' }), new Promise((r) => setTimeout(() => r('silence'), 700))])`)).toBe('silence')
  }, 60_000)
})
