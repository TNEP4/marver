import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { decideOrigin } from '../src/server/drive.ts'
import type { Answer, Command, Step } from '../src/shared/drive.ts'

/**
 * Agent drive whole (spec 47): the executor with the real player, elements, spotlight, camera and UI mask, in a REAL canvas.
 * First the acceptance the spec names - "go to slide 6 and point at the price", from a page that embeds the canvas - then
 * play from every state, a slide made during the talk, a prototype clicked through, and the rescue. Skips without Chrome.
 */
const slide = (t: string, body = '') => `export const meta = { title: '${t}', slide: true }\nexport default () => <main style={{ minHeight: '100vh', padding: 80 }}><h1 data-animate="fade-up" data-animate-delay="3">${t}</h1>${body}</main>\n`
const PRICE = '<p data-part="price" data-animate="fade-up" data-animate-delay="2">$9 a month</p>'
const DECK = ['01-open', '02-why', '03-how', '04-who', '05-when', '06-price', '07-close']
const app = (t: string, body: string) => `export const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ minHeight: 2400, padding: 24 }}><h1>${t}</h1>${body}</main>\n`
const board = (name: string, order: number, nodes: object[], more = {}) => JSON.stringify({ version: 1, name, order, auto: false, nodes, ...more })
const deckNodes = (names: string[]) => names.map((f, i) => ({ key: `s-${f}`, frame: `deck/${f}`, x: i * 1400, y: 0, w: 1280, h: 720 }))
let root = '', dev: Dev | null = null, browser: Browser | null = null
const tabs: string[] = []

beforeAll(async () => {
  root = fixtureRoot('mv-drive-wired-', {
    'design/config.ts': 'export default { jam: false }\n',
    ...Object.fromEntries(DECK.map((f) => [`design/scenes/deck/${f}.tsx`, slide(f, f === '06-price' ? PRICE : '')])),
    'design/boards/pitch.json': board('pitch', 0, deckNodes(DECK), { type: 'slides' }),
    'design/scenes/shop/cart.tsx': app('Cart', '<label>Email <input /></label><button data-goto="shop/pay">Buy</button><p style={{ marginTop: 1800 }} data-part="terms">Terms</p>'),
    'design/scenes/shop/pay.tsx': app('Pay', '<p data-part="total">$18</p>'),
    // a plain board with slides on it, a layout that stays from one to the next, and a link whose screen is slow to load
    'design/scenes/talk/_layout.tsx': `export default ({ children }: any) => <div><header data-part="mark">Acme</header>{children}</div>\n`,
    'design/scenes/talk/1-a.tsx': slide('a'), 'design/scenes/talk/2-b.tsx': slide('b'),
    'design/scenes/talk/app.tsx': app('App', '<button data-goto="talk/slow">Go</button>'),
    'design/scenes/talk/slow.tsx': `await new Promise((r) => setTimeout(r, 1500))\n${app('Slow', '')}`,
    'design/boards/talk.json': board('talk', 2, ['1-a', '2-b', 'app', 'slow'].map((f, i) => ({ key: `t${i}`, frame: `talk/${f}`, x: i * 1400, y: 0, w: 1280, h: 720 }))),
    // a deck whose slides link to a design frame
    'design/scenes/link/1-a.tsx': slide('l1'), 'design/scenes/link/2-b.tsx': slide('l2', '<button data-goto="link/home">See it</button>'),
    'design/scenes/link/3-c.tsx': slide('l3', '<button data-goto="link/home">Again</button>'), 'design/scenes/link/home.tsx': app('Home', '<p data-part="hello">Hi</p>'),
    'design/boards/linked.json': board('linked', 3, ['1-a', '2-b', '3-c', 'home'].map((f, i) => ({ key: `l${i}`, frame: `link/${f}`, x: i * 1400, y: 0, w: 1280, h: 720 }))),
    // two slides that are alternatives for one place, and a design frame beside them in their group
    ...Object.fromEntries([['01-one', 'slide: true'], ['02-two', "slide: true, of: 'v/pair', variant: 'a'"], ['03-three', "slide: true, of: 'v/pair', variant: 'b'"], ['04-alt', "of: 'v/pair', variant: 'c'"], ['05-five', 'slide: true']]
      .map(([f, meta]) => [`design/scenes/v/${f}.tsx`, `export const meta = { title: 'v ${f}', ${meta} }\nexport default () => <main style={{ height: '100vh' }}><h1>v ${f}</h1></main>\n`])),
    'design/boards/vars.json': board('vars', 4, ['01-one', '02-two', '03-three', '04-alt', '05-five'].map((f, i) => ({ key: `v${i}`, frame: `v/${f}`, x: i * 1400, y: 0, w: 1280, h: 720 }))),
    'design/boards/shop.json': board('shop', 1, [{ key: 'c', frame: 'shop/cart', x: 0, y: 0, w: 390, h: 844 }, { key: 'p', frame: 'shop/pay', x: 2400, y: 0, w: 390, h: 844 }, { key: 'p2', frame: 'shop/pay', x: 4800, y: 0, w: 390, h: 844 }]),
    'design/publish.json': JSON.stringify({ version: 2, boards: { pitch: { max: 'read', type: 'slides', open: 'canvas' } } }),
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
let n = 0
async function drive(steps: Step[], o: Partial<Command> = {}): Promise<Answer> {
  const token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token
  const r = await fetch(`${dev!.origin}/__mv/api/drive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token }, body: JSON.stringify({ marver: 'drive', v: 1, id: `w${++n}`, steps, ...o }) })
  return r.json()
}
async function open(hash: string, url = `${dev!.origin}/${hash}`) {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  await browser!.go(s, url)
  await browser!.send('Page.bringToFront', {}, s)
  const t = { s, ev: (js: string) => browser!.eval(s, js), until: (js: string, ms = 30_000) => browser!.until(s, js, ms), send: (m: string, p: object) => browser!.send(m, p, s) }
  if (url.includes('#')) await t.until(`!!window.__mvDrive && __mvStore.getState().nodes.length > 0 && __mvStore.getState().nodes.every((x) => x.status === 'ready')`)
  return t
}
const HOLE = `(() => { const i = document.querySelector('.sh-spot.on:not(.away) i'); if (!i) return null; const r = i.getBoundingClientRect(); return r.width > 10 && r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight })()`
const at6 = { frame: 'deck/06-price', mode: 'slides', slide: { n: 6, of: 7, label: '6' } }

describe('go to slide 6 and point at the price', () => {
  it('from a page that embeds the canvas: entered, then slide to slide - a wheel meanwhile, the iframe never replaced', async (ctx) => {
    if (!browser) return ctx.skip()
    const page = /```html\n([\s\S]*?)```/.exec(readFileSync(join(import.meta.dirname, '..', 'docs', 'agent-drive.md'), 'utf8'))![1]!.replace('http://localhost:4805', dev!.origin)
    const room = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(page) })
    await new Promise<void>((r) => room.listen(0, 'localhost', r))
    const origin = `http://localhost:${(room.address() as { port: number }).port}`
    try {
      await decideOrigin(origin, 'allow', { again: true })
      const t = await open('', origin)
      await t.until(`/ready/.test(document.getElementById('log').textContent)`)
      await t.ev(`(window.__loads = 0, document.getElementById('canvas').addEventListener('load', () => __loads++), 1)`)
      const asks = (...steps: object[]) => t.ev(`drive(...${JSON.stringify(steps)})`)
      const price = { do: 'spotlight', on: 'price' }
      expect(await asks({ do: 'ui', all: false }, { do: 'play', frame: 'deck/06-price' }, price)).toMatchObject({ ok: true, done: 3, visible: true, state: { ...at6, spotlight: 'price', ui: { all: false } } })
      expect(await asks({ do: 'go', n: 2 })).toMatchObject({ ok: true, state: { frame: 'deck/02-why', spotlight: null } })
      const going = asks({ do: 'go', n: 6 }, price)
      await t.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 500, deltaX: 0, deltaY: 30 })
      expect(await going).toMatchObject({ ok: true, state: { ...at6, spotlight: 'price' } })
      // no price there: that slide is up, and the old hole is gone
      expect(await asks({ do: 'go', n: 3 }, price)).toMatchObject({ ok: false, done: 1, error: { code: 'missing', step: 1 }, state: { frame: 'deck/03-how', spotlight: null } })
      const took: number[] = []
      for (let i = 0; i < 10; i++) took.push((await asks({ do: i % 2 ? 'back' : 'next' })).ms)
      console.log(`next/back over postMessage: ${took.join(' ')} ms`)
      expect(await t.ev('__loads')).toBe(0)
    } finally { room.close() }
  }, 90_000)
})

describe('the stage before it is on screen', () => {
  it('a slide entered from the canvas comes with its hole: the light is on the price in the first picture of it', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/pitch')
    await t.ev(`(() => { const look = () => {
      const d = [...document.querySelectorAll('.sh-play-stage .dev')].find((x) => getComputedStyle(x).visibility === 'visible'), f = d?.querySelector('iframe')
      if (!f) return requestAnimationFrame(look)
      const spot = document.querySelector('.sh-spot'), h = spot?.querySelector('i').getBoundingClientRect(), b = f.getBoundingClientRect(), k = b.width / f.offsetWidth
      const p = f.contentDocument.querySelector('[data-part=price]').getBoundingClientRect()
      window.first = { on: !!spot?.matches('.on:not(.away)'), opacity: spot && Number(getComputedStyle(spot).opacity), over: !!h && h.left <= b.left + p.left * k && h.right >= b.left + p.right * k - 1 && Math.abs(h.top + h.height / 2 - (b.top + (p.top + p.height / 2) * k)) < 30 }
    }; look(); return 1 })()`)
    expect(await drive([{ do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'price' }])).toMatchObject({ ok: true, state: { ...at6, spotlight: 'price' } })
    expect(await t.ev('window.first')).toEqual({ on: true, opacity: 1, over: true })
  }, 90_000)

  it('one kept warm by `prepare` is nowhere to be seen: not in the state, not in elements, not in the person\'s input', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/pitch')
    await drive([{ do: 'zoom', to: 'all' }])
    const before = (await drive([{ do: 'state' }])).state!
    expect(await drive([{ do: 'prepare', frame: 'deck/06-price' }])).toMatchObject({ ok: true })
    expect(await t.ev(`document.querySelectorAll('iframe[src*="/stage/"]').length`)).toBe(1)   // it is there
    expect((await drive([{ do: 'state' }])).state).toEqual(before)
    expect(await drive([{ do: 'elements' }])).toMatchObject({ ok: false, error: { code: 'missing' } })
    const click = async () => { for (const type of ['mousePressed', 'mouseReleased']) await t.send('Input.dispatchMouseEvent', { type, x: 700, y: 860, button: 'left', clickCount: 1 }) }
    await click()
    expect((await drive([{ do: 'state' }])).state!.input).toBe(1)
    const a = await drive([{ do: 'play', frame: 'deck/06-price' }])
    expect(a).toMatchObject({ ok: true, state: at6 })
    expect(await t.ev(`document.querySelectorAll('iframe[src*="/stage/"]').length`)).toBe(1)   // that one, taken
    // and heard once it is on screen, once
    const { x, y } = await t.ev(`(() => { const r = document.querySelector('.sh-play-stage iframe').getBoundingClientRect(); return { x: r.x + 30, y: r.y + 30 } })()`)
    for (const type of ['mousePressed', 'mouseReleased']) await t.send('Input.dispatchMouseEvent', { type, x, y, button: 'right', clickCount: 1 })
    expect((await drive([{ do: 'state' }])).state!.input).toBe(2)
  }, 90_000)
})

describe('a deck', () => {
  it('plays from the canvas and from another board, steps, stops at its ends, and takes a slide made during the talk', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/shop')
    const a = await drive([{ do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'price' }])
    expect(a).toMatchObject({ ok: true, state: { board: 'pitch', ...at6, title: '06-price' } })
    expect(await t.ev(HOLE)).toBe(true)
    expect(await drive([{ do: 'next' }])).toMatchObject({ ok: true, state: { frame: 'deck/07-close', spotlight: null } })
    expect(await drive([{ do: 'next' }])).toMatchObject({ ok: true, edge: true, state: { slide: { n: 7 } } })
    // made during the talk, after slide 6
    writeFileSync(join(root, 'design/scenes/deck/06b-answer.tsx'), slide('Answer', PRICE))
    const names = [...DECK.slice(0, 6), '06b-answer', ...DECK.slice(6)]
    writeFileSync(join(root, 'design/boards/pitch.json'), board('pitch', 0, deckNodes(names), { type: 'slides' }))
    expect(await drive([{ do: 'play', frame: 'deck/06b-answer' }, { do: 'spotlight', on: 'price' }])).toMatchObject({ ok: true, state: { frame: 'deck/06b-answer', slide: { n: 7, of: 8, label: '6b' }, spotlight: 'price' } })
    expect(await drive([{ do: 'go', label: '7' }])).toMatchObject({ ok: true, state: { frame: 'deck/07-close' } })
    expect(await drive([{ do: 'exit' }])).toMatchObject({ ok: true, state: { board: 'pitch', mode: 'canvas', frame: null, spotlight: null, visible: expect.arrayContaining([{ node: 's-07-close', frame: 'deck/07-close' }]) } })
  }, 90_000)

  it('the person\'s key in the stage stops what is left', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/pitch')
    await drive([{ do: 'play', frame: 'deck/01-open' }])
    await t.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: 700, y: 450, button: 'left', clickCount: 1 })
    await t.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 700, y: 450, button: 'left', clickCount: 1 })
    await wait(800)
    // a spotlight that waits: nothing of that name shows until the person presses a key
    await t.ev(`(() => { const d = document.querySelector('.sh-play iframe').contentDocument, p = d.createElement('p'); p.dataset.part = 'late'; p.textContent = 'late'; p.style.opacity = '0'; d.body.append(p); return 1 })()`)
    const a = drive([{ do: 'spotlight', on: 'late' }, { do: 'ui', all: false }])
    await wait(300)
    await t.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'x', code: 'KeyX' })
    expect(await a).toMatchObject({ ok: false, done: 0, error: { code: 'interrupted', input: 'key' }, state: { ui: { all: true } } })
  }, 90_000)
})

describe('spec 48: settle', () => {
  it('a slide answers once it is still: its view transition, then its entrances, staggered; motion none at once', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/pitch')
    const STAGE = `[...document.querySelectorAll('.sh-play-stage .dev')].find((x) => getComputedStyle(x).visibility === 'visible').querySelector('iframe').contentDocument`
    const moving = `${STAGE}.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().endTime <= 5000).length`
    expect(await drive([{ do: 'play', frame: 'deck/01-open' }])).toMatchObject({ ok: true })
    const plain = await drive([{ do: 'next' }])
    expect(plain).toMatchObject({ ok: true, state: { frame: 'deck/02-why' } })
    expect(plain).not.toHaveProperty('settled')
    await wait(800)
    const settled = await drive([{ do: 'next' }], { settle: true })
    expect(settled).toMatchObject({ ok: true, settled: true, state: { frame: 'deck/03-how' } })
    expect(await t.ev(moving)).toBe(0)
    expect(await t.ev(`${STAGE}.documentElement.hasAttribute('data-sl-entered') && getComputedStyle(${STAGE}.querySelector('h1')).opacity`)).toBe('1')
    // the transition (350 ms) and the title's entrance (240 ms late, 350 ms long) came after the plain answer's paint
    expect(settled.ms).toBeGreaterThan(plain.ms + 300)
    const still = await drive([{ do: 'next' }], { settle: true, motion: 'none' })
    expect(still).toMatchObject({ ok: true, settled: true, state: { frame: 'deck/04-who' } })
    expect(still.ms).toBeLessThan(settled.ms)
    // a move with a spotlight after it, as the guide writes it: still too, the price's own entrance over
    const lit = await drive([{ do: 'go', n: 6 }, { do: 'spotlight', on: 'price' }], { settle: true })
    expect(lit).toMatchObject({ ok: true, settled: true, state: { frame: 'deck/06-price', spotlight: 'price' } })
    expect(await t.ev(moving)).toBe(0)
    expect(await t.ev(`getComputedStyle(${STAGE}.querySelector('[data-part="price"]')).opacity`)).toBe('1')
    // a move on the canvas carries no word of it
    expect(await drive([{ do: 'exit' }], { settle: true })).not.toHaveProperty('settled')
  }, 90_000)
})

describe('a plain board with slides on it', () => {
  it('a slide plays as a slide, with its number, and another frame as a prototype - no `as` needed', async (ctx) => {
    if (!browser) return ctx.skip()
    await open('#/b/talk')
    expect(await drive([{ do: 'play', frame: 'talk/2-b' }])).toMatchObject({ ok: true, state: { mode: 'slides', slide: { n: 2, of: 2, label: '2' } } })
    expect(await drive([{ do: 'play', frame: 'talk/app' }])).toMatchObject({ ok: true, state: { mode: 'prototype', slide: null } })
  }, 90_000)

  it('a light on what every slide shares belongs to its slide: the person\'s next one is not lit', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/talk')
    expect(await drive([{ do: 'play', frame: 'talk/1-a' }, { do: 'spotlight', on: 'mark' }])).toMatchObject({ ok: true, state: { spotlight: 'mark' } })
    await t.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight' })
    await t.until(`document.querySelector('.sh-play-stage iframe').contentWindow.__mvStage.at === 'talk/2-b'`)
    await wait(300)
    expect((await drive([{ do: 'state' }])).state!.spotlight).toBe(null)
    expect(await t.ev(`!!document.querySelector('.sh-spot')`)).toBe(false)
  }, 90_000)

  it('a click to a slow screen is answered there; one whose time is up never gets there', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/talk')
    await drive([{ do: 'play', frame: 'talk/app' }])
    expect(await drive([{ do: 'click', on: 'Go' }], { timeout: 500 })).toMatchObject({ ok: false, error: { code: 'timeout' }, state: { frame: 'talk/app' } })
    await wait(2000)
    expect((await drive([{ do: 'state' }])).state!.frame).toBe('talk/app')
    const u = await open('#/b/talk')
    await browser!.closeTab(t.s); tabs.splice(tabs.indexOf(t.s), 1)
    await drive([{ do: 'play', frame: 'talk/app' }])
    const a = await drive([{ do: 'click', on: 'Go' }])
    expect(a).toMatchObject({ ok: true, state: { frame: 'talk/slow' } })
    void u
  }, 90_000)

  it('nothing is pressed through a bar of the canvas, or behind its search', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/talk')
    await drive([{ do: 'play', frame: 'talk/app' }])
    await t.ev(`(() => { const b = document.querySelector('.sh-play-stage iframe').contentDocument.querySelector('button').getBoundingClientRect(), f = document.querySelector('.sh-play-stage iframe').getBoundingClientRect()
      const d = document.createElement('div'); d.id = 'cover'; d.style.cssText = 'position:fixed;z-index:999;left:' + (f.x - 5) + 'px;top:' + f.y + 'px;width:400px;height:400px'; document.body.append(d); return 1 })()`)
    expect(await drive([{ do: 'click', on: 'Go' }])).toMatchObject({ ok: false, error: { code: 'failed', message: expect.stringContaining('covers "Go"') }, state: { frame: 'talk/app' } })
    await t.ev(`(document.getElementById('cover').remove(), 1)`)
    expect(await drive([{ do: 'click', on: 'Go' }])).toMatchObject({ ok: true })
  }, 90_000)
})

describe('a slide that links to a design frame', () => {
  it('the agent sees the place the person sees, and its next and back do what the arrows do', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/linked')
    expect(await drive([{ do: 'play', frame: 'link/2-b' }, { do: 'click', on: 'See it' }])).toMatchObject({ ok: true, state: { frame: 'link/home', mode: 'slides', slide: { n: 2, of: 3 } } })
    expect(await drive([{ do: 'next' }])).toMatchObject({ ok: true, state: { frame: 'link/3-c', slide: { n: 3 } } })
    // clicked while the slide still comes in: its transition is waited for, then the press lands
    expect(await drive([{ do: 'click', on: 'Again' }])).toMatchObject({ ok: true, state: { frame: 'link/home', slide: { n: 3 } } })
    expect(await drive([{ do: 'next' }])).toMatchObject({ ok: true, edge: true, state: { frame: 'link/home', slide: { n: 3 } } })
    expect(await drive([{ do: 'back' }])).toMatchObject({ ok: true, state: { frame: 'link/3-c', slide: { n: 3 } } })
    await drive([{ do: 'click', on: 'Again' }])
    expect(await drive([{ do: 'go', n: 1 }])).toMatchObject({ ok: true, state: { frame: 'link/1-a', slide: { n: 1 } } })
  }, 90_000)
})

describe('the place off the deck, as the person walks it', () => {
  const h1 = `document.querySelector('.sh-play-stage iframe')?.contentDocument?.querySelector('h1')?.textContent`
  const POS = `document.querySelector('.sh-play-nav .pos')?.textContent`
  const at = (t: Awaited<ReturnType<typeof open>>, h: string, pos: string) => t.until(`${h1} === '${h}' && ${POS} === '${pos}'`)
  const key = async (t: Awaited<ReturnType<typeof open>>, k: string) => { for (const type of ['keyDown', 'keyUp']) await t.send('Input.dispatchKeyEvent', { type, key: k, code: k }) }
  const settle = () => wait(500)

  it('Back over a design frame met twice takes the slide it was left from that time', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/p/linked?at=link%2F2-b&slides=1', `${dev!.origin}/#/p/linked?at=link%2F2-b&slides=1`)
    await at(t, 'l2', '2/3')
    const press = () => t.ev(`(document.querySelector('.sh-play-stage iframe').contentDocument.querySelector('button').click(), 1)`)
    await press(); await at(t, 'Home', '2/3'); await settle()
    await key(t, 'ArrowRight'); await at(t, 'l3', '3/3'); await settle()
    await press(); await at(t, 'Home', '3/3'); await settle()
    await t.ev('history.go(-2), 1')
    await at(t, 'Home', '2/3'); await settle()
    await key(t, 'ArrowLeft'); await at(t, 'l2', '2/3')
  }, 90_000)

  it('a variant that is no slide keeps the place of the slide left, through a refresh; ← the slide before, → the one after', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/p/vars?at=v%2F03-three&slides=1', `${dev!.origin}/#/p/vars?at=v%2F03-three&slides=1`)
    await at(t, 'v 03-three', '3/4'); await settle()
    await key(t, ']'); await at(t, 'v 04-alt', '3/4'); await settle()
    expect(await t.ev('location.hash')).toContain('from=v%2F03-three')
    await t.ev('location.reload(), 1'); await settle()
    await at(t, 'v 04-alt', '3/4')
    await key(t, 'ArrowLeft'); await at(t, 'v 02-two', '2/4'); await settle()
    await key(t, ']'); await at(t, 'v 03-three', '3/4'); await settle()
    await key(t, ']'); await at(t, 'v 04-alt', '3/4'); await settle()
    await key(t, 'ArrowRight'); await at(t, 'v 05-five', '4/4')
  }, 90_000)
})

describe('a prototype and the canvas', () => {
  it('typed in, scrolled, clicked through: the state says where the click led', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/shop')
    expect(await drive([{ do: 'play', frame: 'shop/cart' }, { do: 'type', on: 'Email', text: 'a@b.co' }, { do: 'scroll', to: 'terms' }, { do: 'spotlight', on: 'terms' }])).toMatchObject({ ok: true, done: 4, state: { mode: 'prototype', frame: 'shop/cart', spotlight: 'terms' } })
    expect(await t.ev(HOLE)).toBe(true)
    expect(await drive([{ do: 'elements' }])).toMatchObject({ ok: true, elements: expect.arrayContaining([expect.objectContaining({ name: 'terms', onScreen: true })]) })
    expect(await drive([{ do: 'scroll', to: 'top' }, { do: 'click', on: 'Buy' }])).toMatchObject({ ok: true, state: { frame: 'shop/pay', spotlight: null } })
    expect(await drive([{ do: 'reset' }])).toMatchObject({ ok: true, state: { board: 'shop', mode: 'canvas', ui: { all: true, sidebar: true, toolbar: true } } })
  }, 90_000)

  it('an element on the canvas: zoomed to and lit where it is; two copies are asked about; no flight when none is wanted', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/shop')
    expect(await drive([{ do: 'zoom', on: 'total', frame: 'shop/pay' }])).toMatchObject({ ok: false, error: { code: 'several', options: [{ node: 'p' }, { node: 'p2' }] } })
    const a = await drive([{ do: 'zoom', on: 'total', node: 'p2' }, { do: 'spotlight', on: 'total', node: 'p2' }])
    expect(a).toMatchObject({ ok: true, state: { visible: [{ node: 'p2' }], spotlight: 'total' } })
    expect(a.state!.zoom).toBeGreaterThan(1)
    expect(await t.ev(HOLE)).toBe(true)
    const still = await drive([{ do: 'zoom', to: 'all' }], { motion: 'none' })
    expect(still).toMatchObject({ ok: true, state: { visible: [{}, {}, {}] } })
    expect(still.ms).toBeLessThan(300)
  }, 90_000)

  it('the rescue: play, a spotlight, a masked UI and a closed sidebar, all put right', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await open('#/b/shop')
    await t.ev(`(__mvStore.getState().togglePanel(), 1)`)
    await drive([{ do: 'ui', all: false, pins: false }, { do: 'play', frame: 'shop/cart' }, { do: 'spotlight', on: 'Buy' }])
    const a = await drive([{ do: 'reset' }])
    expect(a).toMatchObject({ ok: true, state: { mode: 'canvas', spotlight: null, selected: [], over: null, ui: { all: true, sidebar: true, toolbar: true, pins: true, notes: true } } })
    expect(a.state!.visible).toHaveLength(3)
  }, 90_000)
})
