import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { png } from './png-fixture.ts'
import type { Answer, Command, Step } from '../src/shared/drive.ts'

/**
 * Agent drive puts a stuck view right (spec 47): `reset` from focus review, the lightbox, search, a Jam sheet, comment mode
 * and a played drawing, each opened as it opens for a person - and it stays right afterwards. With it, what an agent does
 * to the UI and to the person's own folds: the toolbars, and everything hidden for a presentation back at their Esc. A
 * real `marver dev` with Live Jam on, its agent one that never runs. Skips without Chrome.
 */
const picture = png(64, 40, () => [20, 90, 200, 255])
const PIC = `f-${createHash('sha256').update(picture).digest('hex')}`
let root = '', bin = '', dev: Dev | null = null, browser: Browser | null = null
const tabs: string[] = []

beforeAll(async () => {
  bin = realpathSync(mkdtempSync(join(tmpdir(), 'mv-rescue-bin-')))
  writeFileSync(join(bin, 'claude'), '#!/usr/bin/env node\nprocess.exit(1)\n')
  chmodSync(join(bin, 'claude'), 0o755)
  const page = (t: string) => `export const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ padding: 24 }}><h1>${t}</h1><p>Pay now</p><section>Starter <button>Buy</button></section><section>Team <button>Buy</button></section><p data-part="price">$9</p></main>\n`
  root = fixtureRoot('mv-rescue-', {
    'design/scenes/demo/one.tsx': page('One'), 'design/scenes/demo/two.tsx': page('Two'),
    'design/scenes/demo/slow.tsx': `await new Promise((r) => setTimeout(r, 1500))\n${page('Slow')}`,
    'design/scenes/demo/pad.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'test', elements: [{ id: 'box', type: 'rectangle', x: 20, y: 20, width: 100, height: 60 }], appState: {}, files: {} }),
    'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
      { key: 'a', frame: 'demo/one', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'demo/two', x: 600, y: 0, w: 390, h: 844 }, { key: 's', frame: 'demo/slow', x: 2400, y: 0, w: 390, h: 844 }, { key: 'p', frame: 'demo/pad', x: 1200, y: 0, w: 960, h: 640 }] }),
    'design/comments/main.jsonl': JSON.stringify({ id: 'seed-1', ts: Date.now() - 3_600_000, type: 'create', commentId: 'thread-1', board: 'main', nodeKey: 'a', frame: 'demo/one', anchor: { el: { semantics: { quote: 'Pay now' } } }, author: { name: 'Maya', email: 'maya@studio.test' }, body: 'Two pictures',
      files: [1, 2].map((n) => ({ id: PIC, name: `${n}.png`, type: 'image/png', size: picture.length, w: 64, h: 40 })) }) + '\n',
  })
  dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close()
  await dev?.stop()
  for (const d of [root, bin]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
let n = 0
async function drive(steps: Step[], o: Partial<Command> = {}): Promise<Answer> {
  const token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token
  return (await fetch(`${dev!.origin}/__mv/api/drive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token }, body: JSON.stringify({ marver: 'drive', v: 1, id: `r${++n}`, steps, ...o }) })).json()
}
async function open() {
  const s = await browser!.tab({ width: 1440, height: 900 })
  tabs.push(s)
  await browser!.go(s, `${dev!.origin}/#/b/main`)
  await browser!.send('Page.bringToFront', {}, s)
  const t = {
    ev: (js: string) => browser!.eval(s, js), until: (js: string, ms = 10_000) => browser!.until(s, js, ms),
    key: async (key: string, more: object = {}) => { for (const type of ['keyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key, code: /^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : key, ...more }, s) },
    async click(sel: string) {
      await t.until(`!!document.querySelector(${JSON.stringify(sel)})`)
      const { x, y } = await t.ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
      for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 }, s)
    },
  }
  await t.until(`!!window.__mvDrive && __mvStore.getState().nodes.length === 4 && __mvStore.getState().nodes.every((x) => x.status === 'ready') && (__mvDrive.state().page || null)`, 60_000)
  return t
}
type Tab = Awaited<ReturnType<typeof open>>
const GOOD = { mode: 'canvas', over: null, selected: [], spotlight: null, held: null, ui: { all: true, sidebar: true, toolbar: true } }
/** An element the person sees: in the page, and wide. */
const shown = (sel: string) => `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return !!e && e.checkVisibility({ opacityProperty: true, visibilityProperty: true }) && e.getBoundingClientRect().width > 40 })()`

describe('reset', () => {
  const cases: [string, string | null, (t: Tab) => Promise<unknown>, string][] = [
    ['focus review', 'review', (t) => t.ev(`(__mvJamUi.getState().setFocus(true), 1)`), `!!document.querySelector('[aria-label="Focus review"]')`],
    ['the lightbox, over an open thread', 'lightbox', async (t) => {
      // the thread's pictures, sent to the store as a composer does
      await t.ev(`__mvXhr('/__mv/api/files/main/${PIC}', { method: 'PUT', body: Uint8Array.from(atob('${picture.toString('base64')}'), (c) => c.charCodeAt(0)), headers: { 'x-mv-c': (/mv_c=([\\w-]+)/.exec(document.cookie) || [])[1] || '', 'x-mv-name': '1.png' } }, () => {}).then((r) => r.status)`)
      await t.ev(`(location.hash = '#/b/main?f=demo/one&c=thread-1', 1)`); await wait(1200); await t.click('.cm-card .grid > button:nth-child(2)') }, `!!document.querySelector('[data-lightbox]')`],
    ['search', 'search', (t) => t.key('k', { modifiers: 4 }), `!!document.querySelector('[data-mv-transient]') || __mvDrive.state().over === 'search'`],
    ['a Jam sheet', 'session', (t) => t.key('j'), `!!document.querySelector('.jm-sheet-at')`],
    ['comment mode', 'comment', (t) => t.key('c'), `document.body.classList.contains('sh-commenting')`],
    ['a drawing that is playing', null, async (t) => { await t.ev(`(__mvStore.getState().select('p'), 1)`); await t.key('p') }, `!!document.querySelector('.dk-playhost iframe')?.contentDocument?.querySelector('canvas')`],
  ]
  for (const [name, over, into, there] of cases) {
    it(`from ${name}`, async (ctx) => {
      if (!browser) return ctx.skip()
      const t = await open()
      await into(t)
      await t.until(there)
      expect((await drive([{ do: 'state' }])).state!.over).toBe(over)
      const a = await drive([{ do: 'reset' }])
      expect(a).toMatchObject({ ok: true, state: GOOD })
      expect(a.state!.visible).toHaveLength(4)
      expect(await t.ev(there)).toBe(false)
      expect(await t.ev(`!!document.querySelector('.cm-card')`)).toBe(false)
      // it stays put right: nothing that was waiting to come back does
      await wait(700)
      expect((await drive([{ do: 'state' }])).state).toMatchObject(GOOD)
    }, 60_000)
  }
})

describe('the UI', () => {
  it('a toolbar folds and unfolds on screen, on the canvas and in play, for an agent and for the person alike', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    for (const [where, bar] of [['canvas', '.sh-pill'], ['play', '.sh-play-pill']] as const) {
      if (where === 'play') expect(await drive([{ do: 'play', frame: 'demo/one' }])).toMatchObject({ ok: true })
      const folded = `document.querySelector('${bar}').classList.contains('closed')`
      await t.until(shown(bar))
      expect((await drive([{ do: 'ui', toolbar: false }])).state!.ui.toolbar).toBe(false)
      await t.until(`${folded} && !${shown(bar)} && !document.querySelector('.sh-pill-fab').classList.contains('hidden')`)
      expect((await drive([{ do: 'ui', toolbar: true }])).state!.ui.toolbar).toBe(true)
      await t.until(shown(bar))
      // the person's ⌘/
      await t.key('/', { code: 'Slash', modifiers: 4 })
      await t.until(folded)
      expect((await drive([{ do: 'state' }])).state!.ui.toolbar).toBe(false)
      await t.key('/', { code: 'Slash', modifiers: 4 })
      await t.until(shown(bar))
    }
  }, 60_000)

  it('hidden for a presentation, and back as it was at the person\'s own Esc - the sidebar they had closed still closed', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    await t.ev(`(__mvStore.getState().togglePanel(), 1)`)
    const before = (await drive([{ do: 'state' }])).state!.ui
    expect(before.sidebar).toBe(false)
    expect((await drive([{ do: 'ui', all: false }, { do: 'play', frame: 'demo/one' }])).state!.ui).toMatchObject({ all: false, pins: false, toolbar: false })
    expect(await t.ev(shown('.sh-play-pill'))).toBe(false)
    await t.key('Escape')
    await t.until(`!document.querySelector('.sh-play')`)
    await wait(300)
    expect((await drive([{ do: 'state' }])).state!.ui).toEqual(before)
  }, 60_000)
})

describe('the UI an agent hid', () => {
  const HIDDEN = `document.body.classList.contains('sh-hide-ui')`
  it('stays hidden from play to the canvas and on to a frame; their Esc there brings it back, and does only that', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    await drive([{ do: 'ui', all: false }, { do: 'play', frame: 'demo/one' }])
    // no frame of the way out shows the UI either
    await t.ev(`(() => { window.flashes = 0; const look = () => { if (!${HIDDEN}) flashes++; window.looking = requestAnimationFrame(look) }; look(); return 1 })()`)
    expect(await drive([{ do: 'exit' }])).toMatchObject({ ok: true, state: { mode: 'canvas', ui: { all: false } } })
    expect(await t.ev('(cancelAnimationFrame(looking), flashes)')).toBe(0)
    expect(await drive([{ do: 'open', frame: 'demo/two' }])).toMatchObject({ ok: true, state: { selected: [{ node: 'b' }], ui: { all: false } } })
    await t.key('Escape')
    expect((await drive([{ do: 'state' }])).state).toMatchObject({ selected: [{ node: 'b' }], ui: { all: true, toolbar: true } })
    await t.key('Escape')   // the next one is the canvas's
    expect((await drive([{ do: 'state' }])).state!.selected).toEqual([])
  }, 60_000)
  it('is back at their Esc while play still loads: no play, and the UI', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    const a = drive([{ do: 'ui', all: false }, { do: 'play', frame: 'demo/slow' }])
    await t.until(`!!__mvStore.getState().playStage.next`)
    expect(await t.ev(HIDDEN)).toBe(true)
    await t.key('Escape')
    expect(await a).toMatchObject({ ok: false, error: { code: 'interrupted', input: 'key' } })
    await wait(1800)
    expect((await drive([{ do: 'state' }])).state).toMatchObject({ mode: 'canvas', ui: { all: true } })
    expect(await t.ev(`!!document.querySelector('.sh-play')`)).toBe(false)
  }, 60_000)
})

describe('what a stuck person has on', () => {
  it('`over` names the tool, and what blocks the view before it; the CLI says it in a person\'s words', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open(), over = async () => (await drive([{ do: 'state' }])).state!.over
    const alt = { key: '†', code: 'KeyT', modifiers: 1 }
    for (const [name, on] of [['target', () => t.key('t')], ['inspect', () => t.key(alt.key, alt)], ['laser', async () => { await t.key('Escape'); await t.key('l') }], ['comment', () => t.key('c')]] as const) {
      await on()
      expect(await over()).toBe(name)
    }
    await t.key('k', { modifiers: 4 })
    expect(await over()).toBe('search')
    expect(await drive([{ do: 'zoom', to: 'all' }])).toMatchObject({ ok: true, visible: false })   // done, behind it
    await drive([{ do: 'reset' }])
    expect(await over()).toBe(null)
  }, 60_000)
})

describe('what is pointed at', () => {
  it('elements that share a name say which they are, and that number picks one; motion none lights it with no fade', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open()
    const a = await drive([{ do: 'elements', frame: 'demo/one', find: 'Buy' }])
    expect(a.ok && a.elements!.map((e) => [e.name, e.nth])).toEqual([['Buy', 1], ['Buy', 2]])
    const all = await drive([{ do: 'elements', frame: 'demo/one' }])
    expect(all.ok && all.elements!.find((e) => e.name === 'price')).not.toHaveProperty('nth')
    expect(await drive([{ do: 'spotlight', on: { name: 'Buy', nth: 2 }, frame: 'demo/one' }], { motion: 'none' })).toMatchObject({ ok: true, state: { spotlight: 'Buy' } })
    expect(await t.ev(`getComputedStyle(document.querySelector('.sh-spot')).opacity + getComputedStyle(document.querySelector('.sh-spot')).transitionDuration`)).toBe('10s')
    await drive([{ do: 'spotlight', off: true }], { motion: 'none' })
    expect(await t.ev(`!!document.querySelector('.sh-spot')`)).toBe(false)
  }, 60_000)
})
