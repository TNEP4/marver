import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { png } from './png-fixture.ts'
import type { Answer, Command, Step } from '../src/shared/drive.ts'

/**
 * Agent drive, code review r3 (spec 47), in a REAL canvas: a press's own navigation carries the command's deadline and is
 * the only one it waits for; play's question while an entry loads; `open` checked before a drawing is closed; a frozen
 * deck with a theme; a slide made during the talk, by its address; one decode for one showing. Skips without Chrome.
 */
const slide = (t: string, body = '', head = '') => `${head}\nexport const meta = { title: '${t}', slide: true }\nexport default () => <main id="f" style={{ minHeight: '100vh', padding: 80 }}><h1>${t}</h1>${body}</main>\n`
const app = (t: string, body = '', head = '') => `${head}\nexport const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ minHeight: '100vh', padding: 24 }}><h1>${t}</h1>${body}</main>\n`
const SLOW = `await new Promise((r) => setTimeout(r, 1500))`
const row = (name: string, order: number, frames: string[], more = {}) => JSON.stringify({ version: 1, name, order, auto: false, nodes: frames.map((frame, i) => ({ key: `${name}-${i}`, frame, x: i * 1400, y: 0, w: 1280, h: 720 })), ...more })
let images: Server, root = '', dev: Dev | null = null, browser: Browser | null = null
const tabs: string[] = []
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  const picture = png(64, 40, () => [20, 90, 200, 255])
  images = createServer((_, res) => { setTimeout(() => { res.setHeader('content-type', 'image/png'); res.setHeader('cache-control', 'no-store'); res.end(picture) }, 2500) })
  await new Promise<void>((r) => images.listen(0, 'localhost', r))
  const img = `http://localhost:${(images.address() as { port: number }).port}/p.png`
  root = fixtureRoot('mv-drive-r3-', {
    'design/config.ts': 'export default { jam: false }\n',
    'design/scenes/deck/01-a.tsx': slide('a'), 'design/scenes/deck/02-b.tsx': slide('b'),
    'design/scenes/deck/03-pic.tsx': slide('pic', `<img src="${img}" width={640} height={400} />`),
    'design/boards/pitch.json': row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic'], { type: 'slides' }),
    // Enter in a field the prototype takes itself - and, a moment later, its own slow link
    'design/scenes/app/form.tsx': app('Form', `<input aria-label="Email" onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); setTimeout(() => (document.querySelector('[data-goto]') as HTMLElement).click(), 0) } }} /><button data-goto="app/slow">Go</button>`),
    'design/scenes/app/slow.tsx': app('Slow', '', SLOW),
    // a field whose own input handler follows a slow link at once
    'design/scenes/app/eager.tsx': app('Eager', `<input aria-label="Name" onInput={() => (document.querySelector('[data-goto]') as HTMLElement).click()} /><button data-goto="app/slow">Go</button>`),
    'design/boards/app.json': row('app', 1, ['app/form', 'app/slow', 'app/eager']),
    // a slide whose module fails, late
    'design/scenes/late/01-a.tsx': slide('late a'), 'design/scenes/late/02-fails.tsx': `${SLOW}\nthrow new Error('it failed late')\nexport const meta = { slide: true }\nexport default () => null\n`,
    'design/boards/late.json': row('late', 5, ['late/01-a', 'late/02-fails'], { type: 'slides' }),
    // a board whose nodes have no key in the file
    // a board with nothing on it, its file naming no nodes; an auto board whose file still lists a deleted frame
    'design/boards/empty.json': JSON.stringify({ version: 1, name: 'empty', order: 7, auto: false }),
    'design/boards/autob.json': JSON.stringify({ version: 1, name: 'autob', order: 8, auto: true, nodes: [{ frame: 'gone/x', x: 0, y: 0, w: 390, h: 844 }, { frame: 'app/form', x: 500, y: 0, w: 390, h: 844 }] }),
    // a slide there from the start, on no deck
    'design/scenes/deck/05-kept.tsx': slide('kept'),
    'design/boards/keyless.json': JSON.stringify({ version: 1, name: 'keyless', order: 6, auto: false, nodes: [{ frame: 'app/form', x: 0, y: 0, w: 390, h: 844 }] }),
    'design/scenes/b/one.tsx': app('B one', '', SLOW), 'design/boards/bb.json': row('bb', 2, ['b/one']),
    'design/scenes/c/one.tsx': app('C one', '', SLOW), 'design/boards/cc.json': row('cc', 3, ['c/one']),
    'design/scenes/pad/sketch.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [{ id: 'box', type: 'rectangle', x: 20, y: 20, width: 100, height: 60 }], appState: {}, files: {} }),
    'design/boards/pad.json': row('pad', 4, ['pad/sketch']),
    'design/publish.json': JSON.stringify({ version: 2, boards: { pitch: { max: 'read', type: 'slides', open: 'canvas' }, late: { max: 'read', type: 'slides', open: 'canvas' } } }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close(); images?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let n = 0
async function drive(steps: Step[], o: Partial<Command> = {}): Promise<Answer> {
  const token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token
  return (await fetch(`${dev!.origin}/__mv/api/drive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token }, body: JSON.stringify({ marver: 'drive', v: 1, id: `r3-${++n}`, steps, ...o }) })).json()
}
async function open(hash: string, pre?: string, ready = `__mvStore.getState().nodes.length > 0`) {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  if (pre) await browser!.send('Page.addScriptToEvaluateOnNewDocument', { source: pre }, s)
  await browser!.go(s, `${dev!.origin}/${hash}`)
  await browser!.send('Page.bringToFront', {}, s)
  const t = { s, ev: (js: string) => browser!.eval(s, js), until: (js: string, ms = 30_000) => browser!.until(s, js, ms) }
  await t.until(`!!window.__mvDrive && ${ready}`)
  await t.ev(`Promise.all(['play-ops', 'play-stage', 'goto'].map((m) => import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/' + m + '.ts'))))).then(([o, st, g]) => { window.ops = o; window.stage = st; window.nav = g; return 1 })`)
  return t
}
const AT = `document.querySelector('.sh-play-stage iframe')?.contentWindow?.__mvStage?.at`
const ctx = (ms: number) => `({ alive: () => true, still: false, signal: new AbortController().signal, by: Date.now() + ${ms} })`
const test = (name: string, fn: () => Promise<void>) => it(name, async (c) => { if (!browser) return c.skip(); await fn() }, 90_000)

describe('a press inside the stage', () => {
  test('what it starts commits before the command\'s deadline, or never - a page that slept through it wakes to nothing', async () => {
    const t = await open('#/b/app')
    await drive([{ do: 'play', frame: 'app/form' }])
    // pressed with 300 ms left; its screen takes 1.5 s to load
    expect(await t.ev(`!!stage.pressStage(${ctx(300)}, () => document.querySelector('.sh-play-stage iframe').contentDocument.querySelector('[data-goto]').click())`)).toBe(true)
    await wait(2500)
    expect(await t.ev(AT)).toBe('app/form')
  })
  test('the prototype\'s own navigation, started after the Enter it took, is never waited for nor called off', async () => {
    const t = await open('#/b/app')
    await drive([{ do: 'play', frame: 'app/form' }])
    const a = await drive([{ do: 'type', on: 'Email', text: 'a@b.co', enter: true }], { timeout: 700 })
    expect(a).toMatchObject({ ok: true, state: { frame: 'app/form' } })
    await t.until(`${AT} === 'app/slow'`, 5000)
  })
})

describe('typing', () => {
  test('a field that follows a link as it is typed in: that navigation is the command\'s, and goes no further past its time', async () => {
    const t = await open('#/b/app')
    await drive([{ do: 'play', frame: 'app/eager' }])
    expect(await drive([{ do: 'type', on: 'Name', text: 'Ada', enter: true }], { timeout: 700 })).toMatchObject({ ok: false, error: { code: 'timeout' } })
    await wait(2500)
    expect(await t.ev(AT)).toBe('app/eager')
  })
})

describe('play', () => {
  test('two entries from the canvas: the first one\'s end leaves the second\'s question, and Esc takes the second back', async () => {
    const t = await open('#/b/pitch')
    await t.ev(`(window.b = ops.playAcross('bb', { as: 'prototype' }, nav.navigated()), window.c = ops.playAcross('cc', { as: 'prototype' }, nav.navigated()), 1)`)
    expect(await t.ev(`b.then((r) => r.code)`)).toBe('superseded')
    expect(await t.ev(`__mvStore.getState().playStage.asking`)).toBe(true)
    for (const type of ['keyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape' }, t.s)
    await wait(2500)
    expect(await t.ev(`[__mvStore.getState().board, !!__mvStore.getState().play]`)).toEqual(['pitch', false])
  })
  test('a slide of the frozen deck takes a theme, though the board no longer has it', async () => {
    const t = await open('#/b/pitch')
    await drive([{ do: 'play', frame: 'deck/02-b' }])
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/03-pic'], { type: 'slides' }))
    await wait(800)
    expect(await drive([{ do: 'play', frame: 'deck/01-a' }])).toMatchObject({ ok: true })
    const a = await drive([{ do: 'play', frame: 'deck/02-b', theme: 'dark' }])
    expect(a).toMatchObject({ ok: true, state: { frame: 'deck/02-b' } })
    expect(await t.ev(`__mvStore.getState().play.theme`)).toBe('dark')
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic'], { type: 'slides' }))
  })
  test('a slide made during the talk, by its address in the running deck: that slide, not the first', async () => {
    const t = await open('#/b/pitch')
    await drive([{ do: 'play', frame: 'deck/02-b' }])
    writeFileSync(join(root, 'design/scenes/deck/04-new.tsx'), slide('new'))
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic', 'deck/04-new'], { type: 'slides' }))
    await t.until(`__mvStore.getState().nodes.some((n) => n.frame === 'deck/04-new') && __mvStore.getState().manifest.frames.some((f) => f.id === 'deck/04-new' && f.slide)`)
    await t.ev(`(location.hash = '#/p/pitch?at=deck%2F04-new&slides=1&theme=dark&device=fill', 1)`)
    await t.until(`${AT} === 'deck/04-new'`, 10_000)
    // the address's look, on the fresh document too
    expect(await t.ev(`[__mvStore.getState().play.theme, __mvStore.getState().play.device]`)).toEqual(['dark', 'fill'])
    // and the deck is the board's now: its number, and `go` to it
    expect(await drive([{ do: 'state' }])).toMatchObject({ state: { slide: { n: 4, of: 4 } } })
    expect(await drive([{ do: 'go', n: 1 }, { do: 'go', n: 4 }])).toMatchObject({ ok: true, state: { frame: 'deck/04-new' } })
  })
  test('a slide the stage already has, added to the running deck: walked to in the same document, with the address\'s look', async () => {
    const t = await open('#/b/pitch')
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic'], { type: 'slides' }))
    await t.until(`!__mvStore.getState().nodes.some((n) => n.frame === 'deck/04-new')`)
    await drive([{ do: 'play', frame: 'deck/02-b' }])
    await t.ev(`(document.querySelector('.sh-play-stage iframe').contentWindow.__edited = 1, 1)`)
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic', 'deck/05-kept'], { type: 'slides' }))
    await t.until(`__mvStore.getState().nodes.some((n) => n.frame === 'deck/05-kept')`)
    await t.ev(`(location.hash = '#/p/pitch?at=deck%2F05-kept&slides=1&theme=dark&device=fill', 1)`)
    await t.until(`${AT} === 'deck/05-kept'`, 10_000)
    expect(await t.ev(`[document.querySelector('.sh-play-stage iframe').contentWindow.__edited, __mvStore.getState().play.theme, __mvStore.getState().play.device]`)).toEqual([1, 'dark', 'fill'])
    expect(await drive([{ do: 'state' }])).toMatchObject({ state: { slide: { n: 4, of: 4 } } })
    writeFileSync(join(root, 'design/boards/pitch.json'), row('pitch', 0, ['deck/01-a', 'deck/02-b', 'deck/03-pic'], { type: 'slides' }))
  })
  test('a configured viewport on a slide of the frozen deck is the slide\'s fit, as from the canvas', async () => {
    await open('#/b/pitch')
    expect(await drive([{ do: 'play', frame: 'deck/01-a', device: 'mobile' }])).toMatchObject({ ok: true })
    expect(await drive([{ do: 'play', frame: 'deck/02-b', device: 'mobile' }])).toMatchObject({ ok: true, state: { frame: 'deck/02-b' } })
  })
  test('a slide that fails after the deadline fails on nobody\'s screen: the old one stays, with no error card', async () => {
    const t = await open('#/b/late')
    await drive([{ do: 'play', frame: 'late/01-a' }])
    expect(await t.ev(`ops.playOps.enter({ frame: 'late/02-fails' }, ${ctx(300)}).then((r) => r.code)`)).toBe('timeout')
    await wait(2500)
    expect(await t.ev(`[${AT}, document.querySelector('.sh-play-stage iframe').contentDocument.body.innerText.includes('failed')]`)).toEqual(['late/01-a', false])
  })
  test('one showing, one decode: a second landing waits for it as the first does', async () => {
    const t = await open('#/b/pitch')
    await drive([{ do: 'play', frame: 'deck/01-a' }])
    // the image never comes: the first landing gives its decode the 300 ms it has; the second, asked meanwhile, answers no sooner
    const at = await t.ev(`(async () => { const t0 = performance.now(), when = (p) => p.then((r) => [r.ok, Math.round(performance.now() - t0)])
      const a = when(ops.playOps.enter({ frame: 'deck/03-pic' }, ${ctx(9000)}))
      await new Promise((r) => setTimeout(r, 150))
      const b = when(ops.playOps.enter({ frame: 'deck/03-pic' }, ${ctx(9000)}))
      return Promise.all([a, b]) })()`)
    expect(at[0][0]).toBe(true)
    expect(at[1][0]).toBe(true)
    expect(at[1][1]).toBeGreaterThanOrEqual(at[0][1] - 20)
  })
})

describe('open, checked before anything is left', () => {
  const playDrawing = async (t: Awaited<ReturnType<typeof open>>) => {
    await t.ev(`(__mvStore.getState().select('pad-0'), window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })), 1)`)
    await t.until(`!!document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas')`)
  }
  test('a node the Not on a board view has not, and a deleted node and scene for show: missing, and the drawing stays open', async () => {
    const t = await open('#/b/pad')
    await playDrawing(t)
    expect(await drive([{ do: 'open', board: '~unplaced', node: 'nope' }])).toMatchObject({ ok: false, error: { code: 'missing' }, state: { mode: 'drawing' } })
    expect(await t.ev(`__mvShow.showTarget({ board: 'pad', n: ['nope'], s: ['nowhere'], seq: 1 }, 'server')`)).toBe('missing')
    expect(await t.ev(`!!document.querySelector('.dk-playhost') && !!__mvStore.getState().board`)).toBe(true)
  })
  test('a node on a board whose file names no nodes: missing, and Focus stays up', async () => {
    const t = await open('#/b/empty', undefined, `__mvStore.getState().board === 'empty'`)
    // a frame on no board here, in Focus by its address
    await t.ev(`(location.hash = '#/f/app/form', 1)`)
    await t.until(`!!__mvStore.getState().play?.focus`)
    expect(await drive([{ do: 'state' }])).toMatchObject({ state: { mode: 'focus', board: 'empty' } })
    expect(await drive([{ do: 'open', node: 'nope' }])).toMatchObject({ ok: false, error: { code: 'missing' }, state: { mode: 'focus', board: 'empty' } })
  })
  test('a deleted frame\'s node an auto board still lists, or a Not on a board view that cannot be read: missing, and the drawing stays', async () => {
    const t = await open('#/b/pad')
    await playDrawing(t)
    const key = await t.ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shared/board-geometry.ts'))).then((m) => m.boardNodeKeys('autob', [{ frame: 'gone/x' }])[0])`)
    expect(await drive([{ do: 'open', board: 'autob', node: key }])).toMatchObject({ ok: false, error: { code: 'missing' }, state: { mode: 'drawing', board: 'pad' } })
    await t.ev(`(() => { const real = window.fetch; window.__realFetch = real; window.fetch = (u, i) => String(u.url ?? u).split('?')[0].endsWith('/membership') ? Promise.resolve(new Response('{}', { status: 500 })) : real(u, i); return 1 })()`)
    const r = await drive([{ do: 'open', board: '~unplaced', node: 'deck-05-kept-0' }])
    await t.ev(`(window.fetch = window.__realFetch, 1)`)
    expect(r).toMatchObject({ ok: false, error: { code: 'missing' }, state: { mode: 'drawing', board: 'pad' } })
  })
  test('a board whose nodes have no key: the key the page gives them is the one open takes', async () => {
    const t = await open('#/b/keyless')
    const key = await t.ev(`__mvStore.getState().nodes[0].key`)
    await drive([{ do: 'open', board: 'pad' }])
    expect(await drive([{ do: 'open', board: 'keyless', node: key }])).toMatchObject({ ok: true, state: { board: 'keyless', selected: [{ node: key }] } })
  })
  test('a board whose first load failed: loaded again for the node, never refused for an empty store', async () => {
    const t = await open('#/b/keyless', `(() => { const real = window.fetch.bind(window); let once = true; window.fetch = async (u, i) => { if (once && String(u.url ?? u).split('?')[0].endsWith('/boards/keyless')) { once = false; return new Response('{"error":"down"}', { status: 500, headers: { 'content-type': 'application/json' } }) } return real(u, i) } })()`, `__mvStore.getState().board === 'keyless'`)
    await t.until(`__mvStore.getState().board === 'keyless' && !__mvStore.getState().nodes.length`)
    const key = await t.ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shared/board-geometry.ts'))).then((m) => m.boardNodeKeys('keyless', [{ frame: 'app/form' }])[0])`)
    expect(await drive([{ do: 'open', board: 'keyless', node: key }])).toMatchObject({ ok: true, state: { selected: [{ node: key }] } })
  })
})

describe('show, while a drawing saves', () => {
  const playing = async () => {
    const t = await open('#/b/pad')
    await t.ev(`(__mvStore.getState().select('pad-0'), window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })), 1)`)
    await t.until(`!!document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas')`)
    // the drawing's own save, as long as asked
    const saves = (ms: number | null) => t.ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/draw/play-state.ts'))).then((m) => { m.useDrawPlay.setState({ leave: () => { ${ms === null ? '' : `setTimeout(() => m.useDrawPlay.setState({ at: null }), ${ms})`} } }); return 1 })`)
    return { t, saves }
  }
  test('a link from the Mac app waits for the drawing\'s own 3 s: one that takes 2.7 s is followed', async () => {
    const { t, saves } = await playing()
    await saves(2700)
    expect(await t.ev(`__mvShow.showTarget({ board: 'app' }, 'app')`)).toBe('shown')
  })
  test('a tab in the background answers marver show within its 3 s: one deadline, not a count of throttled polls', async () => {
    const { t, saves } = await playing()
    await saves(null)
    // a background tab: no timer runs sooner than a second
    const t0 = Date.now()
    expect(await t.ev(`(() => { const st = window.setTimeout; window.setTimeout = (f, ms, ...a) => st(f, Math.max(ms ?? 0, 1000), ...a); return __mvShow.showTarget({ board: 'app', seq: 1 }, 'server').finally(() => { window.setTimeout = st }) })()`)).toBe('unsaved')
    expect(Date.now() - t0).toBeLessThan(3000)
  })
})

describe('a drawing that is playing', () => {
  test('open to a node another board has not: missing, and the drawing stays open', async () => {
    const t = await open('#/b/pad')
    await t.ev(`(__mvStore.getState().select('pad-0'), window.dispatchEvent(new KeyboardEvent('keydown', { key: 'p' })), 1)`)
    await t.until(`!!document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas')`)
    expect(await drive([{ do: 'open', board: 'app', node: 'nope' }])).toMatchObject({ ok: false, error: { code: 'missing' }, state: { mode: 'drawing', board: 'pad' } })
    expect(await t.ev(`!!document.querySelector('.dk-playhost')`)).toBe(true)
  })
})
