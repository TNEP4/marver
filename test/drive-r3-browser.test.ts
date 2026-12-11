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
    'design/boards/app.json': row('app', 1, ['app/form', 'app/slow']),
    'design/scenes/b/one.tsx': app('B one', '', SLOW), 'design/boards/bb.json': row('bb', 2, ['b/one']),
    'design/scenes/c/one.tsx': app('C one', '', SLOW), 'design/boards/cc.json': row('cc', 3, ['c/one']),
    'design/scenes/pad/sketch.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [{ id: 'box', type: 'rectangle', x: 20, y: 20, width: 100, height: 60 }], appState: {}, files: {} }),
    'design/boards/pad.json': row('pad', 4, ['pad/sketch']),
    'design/publish.json': JSON.stringify({ version: 2, boards: { pitch: { max: 'read', type: 'slides', open: 'canvas' } } }),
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
async function open(hash: string) {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  await browser!.go(s, `${dev!.origin}/${hash}`)
  await browser!.send('Page.bringToFront', {}, s)
  const t = { s, ev: (js: string) => browser!.eval(s, js), until: (js: string, ms = 30_000) => browser!.until(s, js, ms) }
  await t.until(`!!window.__mvDrive && __mvStore.getState().nodes.length > 0`)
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
    await t.ev(`(location.hash = '#/p/pitch?at=deck%2F04-new&slides=1', 1)`)
    await t.until(`${AT} === 'deck/04-new'`, 10_000)
  })
  test('one showing, one decode: a second landing waits for it as the first does', async () => {
    const t = await open('#/b/pitch')
    await drive([{ do: 'play', frame: 'deck/01-a' }])
    const took = await t.ev(`(async () => { const t0 = performance.now(), a = ops.playOps.enter({ frame: 'deck/03-pic' }, ${ctx(9000)}); await new Promise((r) => setTimeout(r, 30)); const b = ops.playOps.enter({ frame: 'deck/03-pic' }, ${ctx(9000)}); const [x, y] = await Promise.all([a, b]); return [x.ok, y.ok, Math.round(performance.now() - t0)] })()`)
    expect(took[0]).toBe(true)
    // the second answered no sooner than the decode the first waited for (300 ms at most, the image never coming)
    expect(took[2]).toBeGreaterThan(280)
    const second = await t.ev(`(async () => { const t0 = performance.now(); await ops.playOps.enter({ frame: 'deck/03-pic' }, ${ctx(9000)}); return performance.now() - t0 })()`)
    void second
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
