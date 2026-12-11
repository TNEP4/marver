import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/**
 * The stage swap and `playOps` (spec 47, package 2) in a real browser. What is on screen is read from the page on every
 * animation frame - which document is drawn, and whether it has a frame in it - and from pictures of the screen itself:
 * each fixture frame fills its page with its own colour, so a blank device or a bare ground shows as no known colour.
 */

const COLOR: Record<string, string> = {
  'deck/01-red': '#c81e1e', 'deck/02-green': '#14823c', 'deck/03-blue': '#1e46c8', 'deck/04-slow': '#8c5a14', 'deck/06-late': '#5a148c', 'deck/07-after': '#148c8c',
  'app/home': '#c8961e', 'app/next': '#96c81e', 'app/slow': '#1ec896', 'two/01-pink': '#c81e96', 'two/02-grey': '#5a5a5a',
}
const page = (id: string, body = '', head = '') => `${head}
export const meta = { title: ${JSON.stringify(id)}${id.startsWith('app/') ? `, viewport: 'mobile'` : `, slide: true`} }
export default function F() { return <main id="f" data-id=${JSON.stringify(id)} style={{ height: '100vh', background: '${COLOR[id] ?? '#333'}', color: '#fff' }}><h1>${id}</h1>${body}</main> }
`
// keys of their own per board: a key two boards share keeps its iframe across a switch, which navigates it (a history entry)
const nodes = (ids: string[], name = '') => ids.map((frame, i) => ({ key: `${name}n${i}`, frame, x: i * 700, y: 0, w: frame.startsWith('app/') ? 390 : 640, h: frame.startsWith('app/') ? 844 : 360 }))
const board = (name: string, order: number, ids: string[]) => JSON.stringify({ version: 1, name, order, nodes: nodes(ids, name) })
const DECK = ['deck/01-red', 'deck/02-green', 'deck/03-blue', 'deck/04-slow', 'deck/05-broken', 'deck/06-late']

let root = ''
let dev: Dev | null = null
let browser: Browser | null = null
let s = ''
const ev = (x: string) => browser!.eval(s, x)
const until = (x: string, ms = 20_000) => browser!.until(s, x, ms)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const key = async (k: string, code = k) => {
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code }, s)
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code }, s)
}

beforeAll(async () => {
  root = fixtureRoot('mv-playswap-', {
    'design/marver.config.json': '{}',
    ...Object.fromEntries(['deck/01-red', 'deck/02-green', 'deck/03-blue', 'app/next', 'two/01-pink', 'two/02-grey'].map((id) => [`design/scenes/${id}.tsx`, page(id)])),
    // a module that takes its time, one that cannot load at all, one whose entrance is late
    'design/scenes/deck/04-slow.tsx': page('deck/04-slow', '', `await new Promise((r) => setTimeout(r, 1500))`),
    'design/scenes/deck/05-broken.tsx': `throw new Error('no such price')\nexport const meta = { slide: true }\nexport default function F() { return null }\n`,
    'design/scenes/deck/06-late.tsx': page('deck/06-late', `<p id="late" data-animate="fade" data-animate-delay="3">late</p>`),
    // a prototype's own links: to a frame that loads at once, one that takes its time, one that cannot, and nowhere
    'design/scenes/app/home.tsx': page('app/home', `<button id="next" data-goto="app/next">next</button><button id="slow" data-goto="app/slow">slow</button><button id="crash" data-goto="app/crash">crash</button><button id="gone" data-goto="app/gone">gone</button><button id="none">none</button>`),
    'design/scenes/app/slow.tsx': page('app/slow', '', `await new Promise((r) => setTimeout(r, 1200))`),
    'design/scenes/app/crash.tsx': `export const meta = { title: 'crash', viewport: 'mobile' }\nexport default function F() { throw new Error('crashed here') }\n`,
    'design/boards/deck.json': board('deck', 1, DECK),
    'design/boards/app.json': board('app', 2, ['app/home', 'app/next', 'app/crash', 'app/slow']),
    'design/boards/two.json': board('two', 3, ['two/01-pink', 'two/02-grey']),
    // one that presses a key and follows its own link as it opens; one that never finishes loading; one to be mended
    'design/scenes/self/keys.tsx': page('self/keys', '', `import { useEffect } from 'react'`).replace('return <main', `useEffect(() => { dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight' })); dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', code: 'Escape' })) }, [])\n return <main`),
    'design/scenes/self/moves.tsx': page('self/moves', `<a id="on" data-goto="self/end">on</a>`, `import { useEffect } from 'react'`).replace('return <main', `useEffect(() => { document.getElementById('on').click() }, [])\n return <main`),
    'design/scenes/self/end.tsx': page('self/end'),
    'design/scenes/self/never.tsx': page('self/never', '', `await new Promise(() => {})`),
    'design/scenes/mend/01-me.tsx': `throw new Error('not yet')\nexport const meta = { slide: true }\nexport default function F() { return null }\n`,
    'design/boards/self.json': board('self', 5, ['self/end', 'self/keys', 'self/moves', 'self/never']),
    'design/boards/mend.json': board('mend', 6, ['mend/01-me', 'deck/01-red']),
    'design/boards/locked.json': board('locked', 7, ['two/01-pink', 'two/02-grey']),
    // a second prototype that starts on the same frame as app
    'design/boards/app2.json': board('app2', 8, ['app/home', 'app/next']),
    'design/boards/bad.json': board('bad', 4, ['deck/05-broken', 'deck/01-red']),
    'design/publish.json': JSON.stringify({ version: 2, boards: { deck: { max: 'read', type: 'slides' }, two: { max: 'read', type: 'slides' }, bad: { max: 'read', type: 'slides' }, self: { max: 'read', type: 'slides' }, mend: { max: 'read', type: 'slides' }, locked: { max: 'read', type: 'slides', open: 'slides', lock: true } } }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
}, 120_000)
afterAll(async () => { browser?.close(); await dev?.stop(); rmSync(root, { recursive: true, force: true }) })

/** A tab on a board's canvas, its camera landed and its frames ready; `window.ops` is the shell's own playOps. */
async function canvas(name: string): Promise<void> {
  if (s) await browser!.closeTab(s)
  s = await browser!.tab({ width: 1280, height: 800 })
  await browser!.go(s, `${dev!.origin}/#/b/${name}`)
  await until(`window.__mvStore?.getState().nodes.length > 0 && window.__mvStore.getState().nodes.filter((n) => n.status === 'ready').length >= ${name === 'bad' || name === 'mend' ? 1 : 2}`, 60_000)
  await sleep(500)
  await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => {
    window.ops = m.playOps
    window.ctx = (o = {}) => { const c = new AbortController(); return Object.assign({ alive: () => !c.signal.aborted, still: false, signal: c.signal, end: () => c.abort() }, o) }
    // an answer as plain data, with how long it took
    window.run = async (p) => { const t = performance.now(); const r = await p; return { ok: r.ok, code: r.code, message: r.message, edge: r.edge, at: r.surface?.at, options: r.options?.length, ms: performance.now() - t } }
    return 1
  })`)
}
/** Watches every animation frame: the box drawn (if any) and the frame in it, or 'blank' when a device is drawn empty;
 *  'canvas' while the canvas is the view. Runs of the same thing are folded. */
const WATCH = `(() => {
  window.seen = []
  const look = () => {
    const root = document.querySelector('.sh-play'), drawn = [...document.querySelectorAll('.sh-play-stage .dev')].filter((d) => getComputedStyle(d).visibility === 'visible')
    let v = root ? 'ground' : 'canvas'
    if (drawn.length > 1) v = 'two'
    else if (drawn[0]) {
      const d = drawn[0].querySelector('iframe').contentDocument, el = d && d.getElementById('root')
      v = !el || !el.childElementCount ? 'blank' : d.getElementById('f') ? d.getElementById('f').dataset.id : 'card'
    }
    if (window.seen.at(-1) !== v) window.seen.push(v)
    window.watching = requestAnimationFrame(look)
  }
  cancelAnimationFrame(window.watching); look()
  return 1
})()`
const watch = () => ev(WATCH)
const seen = async (): Promise<string[]> => { await sleep(60); return ev(`window.seen.splice(0, window.seen.length - 1).concat(window.seen)`) }

/** The screen itself while \`act\` runs: the middle of each picture, as the fixture frame whose colour it is. */
async function film(act: () => Promise<unknown>): Promise<string[]> {
  const shots: string[] = []
  const off = browser!.on((m) => {
    if (m.method !== 'Page.screencastFrame' || m.sessionId !== s) return
    shots.push(m.params.data)
    void browser!.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, s)
  })
  await browser!.send('Page.startScreencast', { format: 'png', everyNthFrame: 1 }, s)
  await act()
  await sleep(500)
  await browser!.send('Page.stopScreencast', {}, s)
  off()
  shots.push((await browser!.send('Page.captureScreenshot', { format: 'png' }, s)).data)   // where it ended, however late the cast runs
  const px: number[][] = []
  for (const d of shots) px.push(await ev(`fetch('data:image/png;base64,${d}').then((r) => r.blob()).then(createImageBitmap).then((b) => { const c = new OffscreenCanvas(b.width, b.height).getContext('2d'); c.drawImage(b, 0, 0); return [...c.getImageData(b.width / 2, b.height * .6, 1, 1).data].slice(0, 3) })`))
  return px.map((p) => {
    const near = Object.entries(COLOR).find(([, h]) => [1, 3, 5].every((i, k) => Math.abs(parseInt(h.slice(i, i + 2), 16) - p[k]) < 12))
    return near ? near[0] : `rgb(${p.join()})`
  }).filter((v, i, a) => v !== a[i - 1])
}
const play = () => ev(`(() => { const s = window.__mvStore.getState(); return { board: s.board, at: s.play?.at ?? null, slides: !!s.play?.slides, hash: location.hash, next: !!s.playStage.next, failed: s.playStage.failed?.message ?? null, docs: document.querySelectorAll('.sh-play-stage iframe').length } })()`)
const doc = `document.querySelector('.sh-play-stage iframe').contentDocument`
const has = (name: string) => until(`window.__mvStore.getState().playStage.live?.up && window.__mvStore.getState().stageShown?.at === ${JSON.stringify(name)}`)
const real = (name: string, fn: () => Promise<void>, ms = 120_000) => it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)

describe('a person in play: the view never goes blank', () => {
  real('P from the canvas: the canvas is the view, in hand, until the first slide is there; Back and the address follow once', async () => {
    await canvas('deck')
    await ev(`(history.replaceState(null, '', '#/b/deck'), 1)`)
    const n = await ev(`history.length`)
    await watch()
    const shots = await film(async () => {
      await key('p', 'KeyP')
      // loading: nothing of play is drawn, and the canvas still takes the pointer
      const loading = await ev(`new Promise((r) => { const f = () => { const s = window.__mvStore.getState(); if (s.playStage.next) r({ play: s.play, hash: location.hash, play_: !!document.querySelector('.sh-play'), hit: !!document.elementFromPoint(640, 500)?.closest('.sh-canvas') }); else if (s.play) r('too late'); else requestAnimationFrame(f) }; f() })`)
      expect(loading).toEqual({ play: null, hash: '#/b/deck', play_: false, hit: true })
      await has('deck/01-red')
    })
    expect(await seen()).toEqual(['canvas', 'deck/01-red'])
    // the picture fades from the canvas to the slide: never through the white of an empty device
    expect(shots.at(-1)).toBe('deck/01-red')
    expect(shots.some((c) => /rgb\((2[45]\d,?){3}\)/.test(c) && c !== shots[0])).toBe(false)
    expect(await play()).toMatchObject({ at: 'deck/01-red', slides: true, next: false, docs: 1 })
    expect((await play()).hash).toMatch(/^#\/p\/deck\?at=deck%2F01-red/)
    expect(await ev(`history.length`)).toBe(n + 1)
  })

  real('another board from the pill: the old deck stays whole until the new board\'s first frame, then both move at once', async () => {
    await canvas('deck')
    await key('p', 'KeyP'); await has('deck/01-red')
    await sleep(400)   // the entry's own fade over the canvas
    await watch()
    await ev(`(() => { window.boards = []; window.__mvStore.subscribe((st) => { const v = st.board + ' ' + st.play?.at; if (window.boards.at(-1) !== v) window.boards.push(v) }); return 1 })()`)
    const shots = await film(async () => {
      await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => { void m.switchPlayBoard('two'); return 1 })`)
      await has('two/01-pink')
    })
    expect(await seen()).toEqual(['deck/01-red', 'two/01-pink'])
    expect(shots.filter((c) => c.startsWith('rgb'))).toEqual([])
    expect(await ev(`window.boards`)).toEqual(['deck deck/01-red', 'two two/01-pink'])
    expect(await play()).toMatchObject({ board: 'two', at: 'two/01-pink', docs: 1 })
    expect((await play()).hash).toMatch(/^#\/p\/two\?/)
  })

  real('Update: the old version stays until the new one can replace it, at the frame walked to meanwhile', async () => {
    await canvas('two')
    await key('p', 'KeyP'); await has('two/01-pink')
    writeFileSync(join(root, 'design/scenes/two/02-grey.tsx'), page('two/02-grey', '<b id="v2">2</b>'))
    await until(`!!window.__mvStore.getState().playUpdateRevision`)
    await watch()
    await ev(`document.querySelector('.sh-play-update').click(), 1`)
    await ev(`new Promise((r) => { const f = () => (window.__mvStore.getState().playStage.next ? r(1) : requestAnimationFrame(f)); f() })`)
    await key('ArrowRight')
    await until(`!window.__mvStore.getState().playStage.next && !window.__mvStore.getState().playUpdateRevision`)
    await until(`!!${doc}.getElementById('v2')`)
    const order = await seen()
    expect(order).not.toContain('blank'); expect(order).not.toContain('ground'); expect(order.at(-1)).toBe('two/02-grey')
    expect(await play()).toMatchObject({ at: 'two/02-grey', docs: 1 })
  })

  real('Esc while a board picked in play is still read: out, and it stays out', async () => {
    await canvas('deck')
    await key('p', 'KeyP'); await has('deck/01-red')
    await ev(`(() => { const base = window.fetch; window.gate = new Promise((r) => { window.open_ = r }); window.fetch = async (u, o) => { if (String(u).includes('/boards/two')) { window.asked = true; await window.gate } return base(u, o) }; return 1 })()`)
    await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => { void m.switchPlayBoard('two'); return 1 })`)
    await until(`window.asked`)
    await key('Escape')
    await until(`!window.__mvStore.getState().play`)
    await ev(`(window.open_(), 1)`)
    await sleep(900)
    expect(await play()).toMatchObject({ board: 'deck', at: null, next: false, docs: 0 })
    expect((await play()).hash).toMatch(/^#\/b\/deck/)
  })

  real('Back from one deck to another: the stage stays until the older one is there, and Forward still leads on', async () => {
    await canvas('deck')
    // a press first, each time: Chrome's Back passes over an entry a page added with no person's input before it
    await key('x', 'KeyX')
    await ev(`run(ops.enter({ frame: 'deck/04-slow' }, ctx()))`)
    await key('x', 'KeyX')
    await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => m.switchPlayBoard('two')).then(() => 1)`)
    await has('two/01-pink')
    const n = await ev(`history.length`)
    await watch()
    await ev(`(() => { window.urls = []; for (const k of ['pushState', 'replaceState']) { const f = history[k]; history[k] = function (a, b, u) { window.urls.push(k + ' ' + u); return f.call(this, a, b, u) } } return 1 })()`)
    await ev(`history.back(), 1`)
    await has('deck/04-slow')
    await sleep(200)
    expect(await seen()).toEqual(['two/01-pink', 'deck/04-slow'])
    expect(await ev(`window.urls`)).toEqual([])
    expect(await play()).toMatchObject({ board: 'deck', at: 'deck/04-slow', docs: 1 })
    await ev(`history.forward(), 1`)
    await has('two/01-pink')
    await sleep(100)
    expect(await ev(`window.urls`)).toEqual([])
    expect(await ev(`history.length`)).toBe(n)
    expect(await play()).toMatchObject({ board: 'two', at: 'two/01-pink' })
    // and the next slide is an entry of its own again
    await sleep(100)
    await key('ArrowRight'); await has('two/02-grey')
    expect(await ev(`window.urls`)).toEqual([expect.stringMatching(/^pushState #\/p\/two\?at=two%2F02-grey/)])
  })

  real('Esc onto a board that only just came: the stage waits for the frame it lands on, never for long - and not at all for one that is there', async () => {
    const leave = `(async () => { const t = performance.now(); const p = ops.leave({ fit: true }, ctx()); const key = window.__mvStore.getState().nodes.find((n) => n.frame === window.__mvStore.getState().play?.at)?.key; const at = new Promise((r) => { const f = () => (document.querySelector('.sh-play') ? requestAnimationFrame(f) : r({ ms: performance.now() - t, status: window.__mvStore.getState().nodes.find((n) => n.key === key).status })); f() }); await p; return at })()`
    await canvas('two')
    await ev(`run(ops.enter({ board: 'app', frame: 'app/next' }, ctx()))`)
    const soon = await ev(leave)
    expect(soon.status).toBe('ready'); expect(soon.ms).toBeLessThan(700)
    await sleep(600)
    // its frame is there now: gone at once
    await ev(`run(ops.enter({ frame: 'app/next' }, ctx()))`)
    expect((await ev(leave)).ms).toBeLessThan(60)
    // one that takes its time: 600 ms at most
    await canvas('two')
    await ev(`run(ops.enter({ board: 'deck', frame: 'deck/04-slow' }, ctx()))`)
    const late = await ev(leave)
    expect(late.ms).toBeGreaterThan(400); expect(late.ms).toBeLessThan(900)
  })

  real('Try again after a first entry that failed opens a fresh stage: the frame mended meanwhile shows', async () => {
    await canvas('mend')
    await key('p', 'KeyP')
    await until(`!!window.__mvStore.getState().playStage.failed`)
    writeFileSync(join(root, 'design/scenes/mend/01-me.tsx'), page('mend/01-me'))
    await sleep(600)
    await ev(`(() => { const b = document.querySelector('.sh-play-failed button'); window.tried = b.textContent; b.click(); return 1 })()`)
    await has('mend/01-me')
    expect(await ev(`[window.tried, ${doc}.getElementById('f').dataset.id]`)).toEqual(['Try again', 'mend/01-me'])
    expect((await play()).failed).toBe(null)
  })

  real('marver show on a board locked to its deck: the deck stays, and the CLI is told why', async () => {
    await canvas('locked')
    await key('p', 'KeyP'); await has('two/01-pink')
    const headers = { 'content-type': 'application/json', 'x-mv-work': JSON.parse(readFileSync(join(root, 'design/.local/dev.json'), 'utf8')).token }
    const { seq } = await (await fetch(`${dev!.origin}/__mv/api/show`, { method: 'POST', headers, body: JSON.stringify({ board: 'deck' }) })).json()
    await expect.poll(async () => (await fetch(`${dev!.origin}/__mv/api/show/acks?seq=${seq}`, { headers })).json(), { timeout: 5000 }).toEqual({ shown: 0, notice: 0, locked: 1 })
    expect(await play()).toMatchObject({ board: 'locked', at: 'two/01-pink' })
  })

  real('codex r2: a board with no way out keeps its stage at its own bare address', async () => {
    await canvas('locked')
    await key('p', 'KeyP'); await has('two/01-pink')
    await ev(`(location.hash = '#/b/locked', 1)`)
    await sleep(800)
    expect(await play()).toMatchObject({ board: 'locked', at: 'two/01-pink', docs: 1 })
    expect((await play()).hash).toMatch(/^#\/p\/locked\?/)
  })

  real('codex r2: from one prototype to another that starts on the same frame is an entry of its own: Back returns', async () => {
    await canvas('app')
    await key('p', 'KeyP'); await has('app/home')
    const n = await ev(`history.length`)
    await key('x', 'KeyX')
    await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => m.switchPlayBoard('app2')).then(() => 1)`)
    await until(`window.__mvStore.getState().board === 'app2' && location.hash.startsWith('#/p/app2')`)
    expect(await ev(`history.length`)).toBe(n + 1)
    await ev(`history.back(), 1`)
    await until(`window.__mvStore.getState().board === 'app' && location.hash.startsWith('#/p/app?')`)
  })

  real('codex r2: an old design-frame address with no slide it came from opens as it does cold, from an open deck too', async () => {
    await canvas('deck')
    await ev(`(location.hash = '#/p/deck?at=app%2Fnext&slides=1', 1)`)
    await has('deck/01-red')
    await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    await ev(`(location.hash = '#/p/deck?at=app%2Fnext&slides=1', 1)`)
    await sleep(800)
    expect(await play()).toMatchObject({ at: 'deck/01-red' })
    await has('deck/01-red')
  })

  real('codex r2: Esc while a play link to another board is still read takes it back', async () => {
    await canvas('two')
    await ev(`(() => { const base = window.fetch; window.gate = new Promise((r) => { window.open_ = r }); window.fetch = async (u, o) => { if (String(u).includes('/boards/deck')) { window.asked = true; await window.gate } return base(u, o) }; return 1 })()`)
    await ev(`(location.hash = '#/p/deck?at=deck%2F02-green&slides=1', 1)`)
    await until(`window.asked`)
    await key('Escape')
    await ev(`(window.open_(), 1)`)
    await sleep(1200)
    expect(await play()).toMatchObject({ board: 'two', at: null, next: false, docs: 0 })
  })

  real('codex r2: show waits for a played drawing, and gives way to what came meanwhile; one that never saves stays, and says so', async () => {
    await canvas('deck')
    const draw = `import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/draw/play-state.ts'))).then((m) => { m.useDrawPlay.setState({ at: 'draw/x', leave: () => { window.flushes = (window.flushes ?? 0) + 1 } }); return 1 })`
    await ev(draw)
    // a node that is not there: refused before anything is left
    expect(await ev(`window.__mvShow.showTarget({ board: 'deck', n: ['nope'] }, 'app')`)).toBe('missing')
    expect(await ev(`window.flushes ?? 0`)).toBe(0)
    // the drawing never says it saved: nothing moves
    expect(await ev(`window.__mvShow.showTarget({ board: 'two' }, 'app')`)).toBe('unsaved')
    expect(await play()).toMatchObject({ board: 'deck' })
    // a presentation opened while it waits is never closed by it
    const was = ev(`window.__mvShow.showTarget({ board: 'deck' }, 'app')`)
    await sleep(300)
    await key('p', 'KeyP'); await has('deck/01-red')
    expect(await was).toBe('stale')
    expect(await play()).toMatchObject({ at: 'deck/01-red', docs: 1 })
  }, 30_000)

  real('Back out of play with its UI hidden: the canvas, with its UI', async () => {
    await canvas('deck')
    await key('p', 'KeyP'); await has('deck/01-red')
    await key('h', 'KeyH')
    await until(`document.body.classList.contains('sh-hide-ui')`)
    await ev(`history.back(), 1`)
    await until(`!window.__mvStore.getState().play && !document.querySelector('.sh-play')`)
    expect(await ev(`document.body.classList.contains('sh-hide-ui')`)).toBe(false)
  })

  real('P pressed twice is one entry: one document, shown once', async () => {
    await canvas('deck')
    await watch()
    await ev(`(() => { window.docs = new Set(); window.__mvStore.subscribe((st) => { const n = st.playStage.next ?? st.playStage.live; if (n) window.docs.add(n.id) }); return 1 })()`)
    await key('p', 'KeyP'); await key('p', 'KeyP')
    await has('deck/01-red')
    await sleep(400)
    expect(await ev(`window.docs.size`)).toBe(1)
    expect(await seen()).toEqual(['canvas', 'deck/01-red'])
  })

  real('Esc while the stage still loads takes the entry back: the canvas, its address, and nothing after', async () => {
    await canvas('deck')
    await watch()
    await ev(`window.__mvStore.getState().select(window.__mvStore.getState().nodes.find((n) => n.frame === 'deck/04-slow').key), 1`)
    await ev(`import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/play-ops.ts'))).then((m) => { m.enterSlides({ at: 'deck/04-slow' }); return 1 })`)
    await until(`!!window.__mvStore.getState().playStage.next`, 3000)
    await key('Escape')
    expect(await play()).toMatchObject({ at: null, next: false })
    await sleep(2000)
    expect(await seen()).toEqual(['canvas'])
    expect((await play()).hash).toMatch(/^#\/b\/deck/)
  })

  real('an error on entry: its card, said with a way to try again - and the rest of the deck can be walked', async () => {
    await canvas('bad')
    await watch()
    await key('p', 'KeyP')
    await until(`!!window.__mvStore.getState().playStage.failed`)
    expect((await seen()).filter((v) => v === 'blank' || v === 'ground')).toEqual([])
    expect(await ev(`${doc}.body.innerText`)).toContain('no such price')
    expect(await ev(`document.querySelector('.sh-play-failed').innerText`)).toContain('no such price')
    expect((await play()).hash).toMatch(/^#\/p\/bad\?at=deck%2F05-broken/)
    await key('ArrowRight')
    await has('deck/01-red')
    expect(await play()).toMatchObject({ at: 'deck/01-red', failed: null })
  })

  real('a page opened straight into play: its ground, then the slide - never an empty device', async () => {
    await canvas('deck')
    await browser!.closeTab(s)
    s = await browser!.tab({ width: 1280, height: 800 })
    await browser!.send('Page.addScriptToEvaluateOnNewDocument', { source: `if (window === top) addEventListener('DOMContentLoaded', () => { ${WATCH} })` }, s)
    await browser!.go(s, `${dev!.origin}/#/p/deck?at=deck%2F02-green&slides=1`)
    await has('deck/02-green')
    const order = await seen()
    expect(order).not.toContain('blank')
    expect(order.at(-1)).toBe('deck/02-green')
    expect((await play()).hash).toMatch(/^#\/p\/deck\?at=deck%2F02-green/)
  })
})

describe('playOps: the same moves, awaited and called off', () => {
  real('enter from the canvas, step, the edge, go to a neighbour and back: each answered once it is on screen', async () => {
    await canvas('deck')
    await watch()
    const enter = await ev(`run(ops.enter({ frame: 'deck/02-green', beforeReveal: (sf) => { window.before = { at: sf.at, drawn: getComputedStyle(sf.iframe).visibility, w: sf.iframe.getBoundingClientRect().width, play: window.__mvStore.getState().play } } }, ctx())).then((r) => ({ ...r, w: document.querySelector('.sh-play-stage iframe').getBoundingClientRect().width }))`)
    expect(enter).toMatchObject({ ok: true, at: 'deck/02-green' })
    // the candidate had its final size, unseen, before it was shown
    expect(await ev(`window.before`)).toEqual({ at: 'deck/02-green', drawn: 'hidden', w: enter.w, play: null })
    expect(await ev(`ops.list()`)).toEqual({ frames: DECK, i: 1 })
    expect(await ev(`run(ops.step(-1, ctx()))`)).toMatchObject({ ok: true, at: 'deck/01-red' })
    expect(await ev(`run(ops.step(-1, ctx()))`)).toMatchObject({ ok: true, at: 'deck/01-red', edge: true })
    const times: number[] = []
    for (let i = 0; i < 10; i++) { await sleep(450); const r = await ev(`run(ops.${i % 2 ? `step(-1, ctx())` : `enter({ frame: 'deck/02-green' }, ctx())`})`); expect(r.ok).toBe(true); times.push(r.ms) }
    const far = await ev(`run(ops.enter({ frame: 'deck/06-late' }, ctx()))`)   // not a step away: imported now
    expect(far).toMatchObject({ ok: true, at: 'deck/06-late' })
    times.sort((a, b) => a - b)
    console.log(`enter ${Math.round(enter.ms)} ms; next/back p50 ${Math.round(times[5])} ms, max ${Math.round(times[9])} ms; a slide not imported yet ${Math.round(far.ms)} ms`)
    expect(times[5]).toBeLessThan(400)
    expect(await seen()).not.toContain('blank')
    expect(await ev(`ops.surface().at`)).toBe('deck/06-late')
  })

  real('a slow slide: the old one stays and the pill with it; called off, nothing of it ever shows', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    await watch()
    const r = await ev(`(async () => { const c = ctx(); const p = run(ops.enter({ frame: 'deck/04-slow' }, c)); await new Promise((r) => setTimeout(r, 300)); const mid = { at: window.__mvStore.getState().play.at, surface: ops.surface().at }; c.end(); return { mid, r: await p, after: ops.surface().at } })()`)
    expect(r).toMatchObject({ mid: { at: 'deck/01-red', surface: 'deck/01-red' }, r: { ok: false, code: 'superseded' }, after: 'deck/01-red' })
    await sleep(1800)
    expect(await seen()).toEqual(['deck/01-red'])
    expect((await play()).hash).toContain('01-red')
    // a newer ask wins, whatever the older one's import does later
    const two = await ev(`(async () => { const a = run(ops.enter({ frame: 'deck/06-late' }, ctx())); const b = run(ops.enter({ frame: 'deck/03-blue' }, ctx())); return [await a, await b] })()`)
    expect(two).toMatchObject([{ ok: false, code: 'superseded' }, { ok: true, at: 'deck/03-blue' }])
    await sleep(500)
    expect(await play()).toMatchObject({ at: 'deck/03-blue' })
  })

  real('an entry called off, and a board switch called off: the view and the address are as they were', async () => {
    await canvas('deck')
    await watch()
    const off = (o: string) => ev(`(async () => { const c = ctx(); const p = run(ops.enter(${o}, c)); await new Promise((r) => { const f = () => (window.__mvStore.getState().playStage.next ? r(1) : setTimeout(f, 5)); f() }); c.end(); return p })()`)
    expect(await off(`{ frame: 'deck/04-slow' }`)).toMatchObject({ ok: false, code: 'superseded' })
    await sleep(100)
    expect(await play()).toMatchObject({ board: 'deck', at: null, next: false })
    expect((await play()).hash).toMatch(/^#\/b\/deck/)
    await ev(`run(ops.enter({}, ctx()))`)
    expect(await off(`{ board: 'two' }`)).toMatchObject({ ok: false, code: 'superseded' })
    await sleep(1500)
    expect(await play()).toMatchObject({ board: 'deck', at: 'deck/01-red', next: false, docs: 1 })
    expect((await play()).hash).toMatch(/^#\/p\/deck\?at=deck%2F01-red/)
    expect(await seen()).toEqual(['canvas', 'deck/01-red'])
  })

  real('failures say why and leave the view: a slide that cannot load, a frame and a board that are not there', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({}, ctx()))`)
    await watch()
    const broken = await ev(`run(ops.enter({ frame: 'deck/05-broken' }, ctx()))`)
    expect(broken).toMatchObject({ ok: false, code: 'failed' }); expect(broken.message).toContain('no such price')
    expect(await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)).toMatchObject({ ok: false, code: 'missing', options: DECK.length })
    expect(await ev(`run(ops.enter({ board: 'nowhere' }, ctx()))`)).toMatchObject({ ok: false, code: 'missing' })
    const other = await ev(`run(ops.enter({ board: 'bad' }, ctx()))`)
    expect(other).toMatchObject({ ok: false, code: 'failed' })
    expect(await play()).toMatchObject({ board: 'deck', at: 'deck/01-red', next: false, docs: 1 })
    expect((await play()).hash).toMatch(/^#\/p\/deck\?at=deck%2F01-red/)
    expect(await ev(`document.querySelector('.sh-play-failed').innerText`)).toContain('no such price')
    expect(await seen()).toEqual(['deck/01-red'])
    // and the deck walks on
    expect(await ev(`run(ops.step(1, ctx()))`)).toMatchObject({ ok: true, at: 'deck/02-green' })
  })

  real('slides to a prototype and to focus, and a crash in place', async () => {
    await canvas('app')
    await ev(`run(ops.enter({}, ctx()))`)
    await watch()
    expect(await ev(`run(ops.enter({ board: 'two', frame: 'two/02-grey' }, ctx()))`)).toMatchObject({ ok: true, at: 'two/02-grey' })
    expect(await ev(`run(ops.enter({ board: 'two', as: 'prototype' }, ctx()))`)).toMatchObject({ ok: true, at: 'two/01-pink' })
    expect((await play()).slides).toBe(false)
    expect(await ev(`run(ops.enter({ frame: 'two/02-grey', as: 'focus' }, ctx()))`)).toMatchObject({ ok: true, at: 'two/02-grey' })
    expect(await ev(`window.__mvStore.getState().play.focus`)).toBe(true)
    expect(await ev(`run(ops.enter({ board: 'app', frame: 'app/next' }, ctx()))`)).toMatchObject({ ok: true, at: 'app/next' })
    expect(await seen()).toEqual(['app/home', 'two/02-grey', 'two/01-pink', 'two/02-grey', 'app/next'])
    const crash = await ev(`run(ops.enter({ frame: 'app/crash' }, ctx()))`)
    expect(crash).toMatchObject({ ok: false, code: 'failed' }); expect(crash.message).toContain('crashed here')
  })

  real('followed: a click in the stage that leads somewhere is answered once that frame is there, or with why not', async () => {
    await canvas('app')
    const click = (id: string, o = '{}') => `(async () => { const c = ctx(${o}); window.last = c; const went = ops.press(c, () => ${doc}.getElementById('${id}').click()); if (!went) return null; const r = await ops.followed(went, c); return r && { ok: r.ok, code: r.code, message: r.message, at: r.surface?.at, play: window.__mvStore.getState().play.at } })()`
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    expect(await ev(click('none'))).toBe(null)
    expect(await ev(click('next'))).toEqual({ ok: true, at: 'app/next', play: 'app/next' })
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    // called off before its frame came: the old one stays, and nothing moves after
    const off = await ev(`(async () => { const p = ${click('slow')}; setTimeout(() => window.last.end(), 200); return { r: await p, at: ops.surface()?.at } })()`)
    expect(off).toEqual({ r: { ok: false, code: 'superseded', message: expect.any(String), play: 'app/home' }, at: 'app/home' })
    await sleep(1500)
    expect(await play()).toMatchObject({ at: 'app/home' })
    expect(await ev(`${doc}.getElementById('f').dataset.id`)).toBe('app/home')
    expect(await ev(click('slow'))).toEqual({ ok: true, at: 'app/slow', play: 'app/slow' })
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    expect(await ev(click('gone'))).toMatchObject({ ok: false, code: 'failed', message: expect.stringContaining('unknown frame') })
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    expect(await ev(click('crash'))).toMatchObject({ ok: false, code: 'failed', message: expect.stringContaining('crashed here') })
  })

  real('codex r2: a swap past its deadline commits nothing, though no timer said so', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    // the deadline passes while the slide imports; its signal never fires (a renderer that slept through it)
    const r = await ev(`run(ops.enter({ frame: 'deck/04-slow' }, ctx({ by: Date.now() + 300 })))`)
    expect(r).toMatchObject({ ok: false, code: 'timeout' })
    await sleep(1800)
    expect(await ev(`${doc}.getElementById('f').dataset.id`)).toBe('deck/01-red')
    expect(await play()).toMatchObject({ at: 'deck/01-red' })
  })

  real('codex r2: followed never takes the person\'s navigation, nor calls it off', async () => {
    await canvas('app')
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    // the person's slow link, then an agent's click that leads nowhere, ended at once
    const r = await ev(`(async () => { ${doc}.getElementById('slow').click(); const c = ctx(); const went = ops.press(c, () => ${doc}.getElementById('none').click()); c.end(); return went })()`)
    expect(r).toBe(null)
    await has('app/slow')
  })

  real('codex r2: go to a slide of the frozen deck whose board node went: in place, as Next goes', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    writeFileSync(join(root, 'design/boards/deck.json'), board('deck', 1, DECK.filter((f) => f !== 'deck/03-blue')))
    await until(`!window.__mvStore.getState().nodes.some((n) => n.frame === 'deck/03-blue')`)
    const r = await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    writeFileSync(join(root, 'design/boards/deck.json'), board('deck', 1, DECK))
    expect(r).toMatchObject({ ok: true, at: 'deck/03-blue' })
    expect(r.ms).toBeLessThan(350)
  })

  real('codex r2: a prototype imports nothing ahead; a stage\'s images are decoded once per showing', async () => {
    await canvas('app')
    await ev(`run(ops.enter({ frame: 'app/home' }, ctx()))`)
    await sleep(1000)
    expect(await ev(`document.querySelector('.sh-play-stage iframe').contentWindow.performance.getEntriesByType('resource').some((e) => e.name.includes('app/next.tsx'))`)).toBe(false)
    await canvas('deck')
    await ev(`(() => { const d = HTMLImageElement.prototype.decode; window.decodes = 0; window.patch = (w) => { w.HTMLImageElement.prototype.decode = function () { window.decodes++; return d.call(this) } }; return 1 })()`)
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    await ev(`(() => { const w = document.querySelector('.sh-play-stage iframe').contentWindow; window.patch(w); const i = w.document.createElement('img'); i.src = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='; i.style.cssText = 'position:fixed;left:0;top:0;width:40px;height:40px'; w.document.body.append(i); return 1 })()`)
    await ev(`run(ops.step(1, ctx()))`)
    await ev(`run(ops.enter({ frame: 'deck/02-green' }, ctx()))`)
    expect(await ev(`window.decodes`)).toBe(1)
  })

  real('a board that cannot be left - its edit not saved - stays, with the deck on it', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({}, ctx()))`)
    await watch()
    await ev(`(() => { const base = window.fetch; window.fetch = (u, o) => (o?.method === 'PUT' && String(u).includes('/boards/') ? Promise.resolve(new Response('{"error":"no"}', { status: 500 })) : base(u, o)); const st = window.__mvStore.getState(); st.moveNode(st.nodes[0].key, 40, 0); return 1 })()`)
    expect(await ev(`run(ops.enter({ board: 'two' }, ctx()))`)).toMatchObject({ ok: false, code: 'failed', message: 'the open board could not be saved' })
    expect(await play()).toMatchObject({ board: 'deck', at: 'deck/01-red', next: false, docs: 1 })
    expect(await seen()).toEqual(['deck/01-red'])
  })

  real('a page in the background lands at the commit; a slow image holds a landing for a moment, never for long', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({}, ctx()))`)
    await ev(`(() => { const i = document.querySelector('.sh-play-stage iframe').contentDocument; const img = i.createElement('img'); img.id = 'never'; img.style.cssText = 'position:fixed;left:0;top:0;width:50px;height:50px'; img.decode = () => new Promise(() => {}); i.body.append(img); return 1 })()`)
    const held = await ev(`run(ops.enter({ frame: 'deck/02-green' }, ctx()))`)
    expect(held.ok).toBe(true); expect(held.ms).toBeGreaterThan(290); expect(held.ms).toBeLessThan(900)
    await ev(`(Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true }), window.requestAnimationFrame = () => 0, 1)`)
    expect(await ev(`run(ops.step(1, ctx()))`)).toMatchObject({ ok: true, at: 'deck/03-blue' })
  })

  real('a frame made during the show: the open deck takes it, with no flash, and only then is the list the new one', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    await watch()
    writeFileSync(join(root, 'design/scenes/deck/07-after.tsx'), page('deck/07-after'))
    writeFileSync(join(root, 'design/boards/deck.json'), board('deck', 1, [...DECK, 'deck/07-after']))
    const r = await ev(`(async () => { const p = run(ops.enter({ frame: 'deck/07-after' }, ctx())); const before = ops.list().frames.length; const a = await p; return { ...a, before, after: ops.list() } })()`)
    expect(r).toMatchObject({ ok: true, at: 'deck/07-after', before: DECK.length, after: { i: DECK.length } })
    expect(await seen()).toEqual(['deck/03-blue', 'deck/07-after'])
    expect(await play()).toMatchObject({ at: 'deck/07-after', docs: 1 })
  })

  real('the next and previous frames are imported ahead; `prepare` warms any other, and an entry before it', async () => {
    await canvas('deck')
    const loaded = (id: string) => `document.querySelector('.sh-play-stage iframe').contentWindow.performance.getEntriesByType('resource').some((e) => e.name.includes('${id}.tsx'))`
    await ev(`ops.prepare('deck/03-blue').then(() => 1)`)
    expect(await play()).toMatchObject({ at: null, hash: '#/b/deck' })
    const warm = await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    expect(warm).toMatchObject({ ok: true, at: 'deck/03-blue' }); expect(warm.ms).toBeLessThan(400)
    console.log(`enter after prepare ${Math.round(warm.ms)} ms`)
    await until(`${loaded('deck/02-green')} && ${loaded('deck/04-slow')}`, 5000)
    expect(await ev(loaded('deck/06-late'))).toBe(false)
    await ev(`ops.prepare('deck/06-late').then(() => 1)`)
    expect(await ev(loaded('deck/06-late'))).toBe(true)
    expect(await play()).toMatchObject({ at: 'deck/03-blue' })
  })

  real('still: no transition and no entrance, in place and in a new stage', async () => {
    await canvas('deck')
    const late = `(() => { const el = ${doc}.getElementById('late'); return { opacity: getComputedStyle(el).opacity, running: ${doc}.getAnimations().length } })()`
    await ev(`run(ops.enter({ frame: 'deck/06-late' }, ctx({ still: true })))`)
    expect(await ev(late)).toEqual({ opacity: '1', running: 0 })
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx({ still: true })))`)
    await ev(`run(ops.enter({ frame: 'deck/06-late' }, ctx({ still: true })))`)
    expect(await ev(late)).toEqual({ opacity: '1', running: 0 })
    // and the next plain one enters as it always did
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    await ev(`run(ops.enter({ frame: 'deck/06-late' }, ctx()))`)
    expect(Number((await ev(late)).opacity)).toBeLessThan(1)
    await until(`${late}.opacity === '1'`, 3000)
  })

  real('leave: back on the canvas at the frame it ended on; called off, the camera stays', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    expect(await ev(`run(ops.leave({ fit: true }, ctx()))`)).toMatchObject({ ok: true })
    expect(await ev(`window.__mvStore.getState().nodes.find((n) => n.key === window.__mvStore.getState().selection[0]).frame`)).toBe('deck/03-blue')
    expect(await play()).toMatchObject({ at: null, docs: 0 })
    await sleep(700)
    await ev(`run(ops.enter({ frame: 'deck/01-red' }, ctx()))`)
    const t = `document.getElementById('sh-world').parentElement.style.transform + getComputedStyle(document.getElementById('sh-world').parentElement).transform`
    const was = await ev(t)
    await ev(`(async () => { const c = ctx(); const p = ops.leave({ fit: true }, c); c.end(); await p; return 1 })()`)
    await sleep(500)
    expect(await ev(t)).toBe(was)
  })

  real('a key a frame makes up is not the person\'s: told apart, and nothing moves', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({}, ctx()))`)
    await ev(`(window.keys = [], addEventListener('message', (e) => { if (/^sh:(stage-)?key$/.test(e.data?.type)) window.keys.push([e.data.key, e.data.trusted]) }), 1)`)
    await ev(`(() => { const w = document.querySelector('.sh-play-stage iframe').contentWindow; w.focus(); w.document.body.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowRight', code: 'ArrowRight', bubbles: true })); return 1 })()`)
    await until(`window.keys.length === 1`)
    await sleep(300)
    expect(await play()).toMatchObject({ at: 'deck/01-red' })
    await key('ArrowRight')
    await has('deck/02-green')
    expect(await ev(`window.keys`)).toEqual([['ArrowRight', false], ['ArrowRight', true]])
  })

  real('what a frame does before it is seen: its keys are lost, its own link is followed - and the shell knows where it got to', async () => {
    await canvas('self')
    expect(await ev(`run(ops.enter({ frame: 'self/keys' }, ctx()))`)).toMatchObject({ ok: true, at: 'self/keys' })
    await sleep(400)
    expect(await play()).toMatchObject({ at: 'self/keys' })
    await ev(`run(ops.leave({ fit: false }, ctx()))`)
    expect(await ev(`run(ops.enter({ frame: 'self/moves' }, ctx()))`)).toMatchObject({ ok: true, at: 'self/end' })
    expect(await play()).toMatchObject({ at: 'self/end' })
  })

  real('a frame warmed ahead that never loads is let go of on time', async () => {
    await canvas('self')
    await ev(`(() => { const t = window.setTimeout; window.setTimeout = (f, ms, ...a) => t(f, ms === 120000 ? 400 : ms, ...a); return 1 })()`)
    await ev(`(void ops.prepare('self/never'), 1)`)
    expect((await play()).docs).toBe(1)
    await until(`!window.__mvStore.getState().playStage.next && !document.querySelector('.sh-play-stage iframe')`, 3000)
  })

  real('the person\'s Next to a slide still loading: the pill moves at once, an agent reads the slide on screen', async () => {
    await canvas('deck')
    await ev(`run(ops.enter({ frame: 'deck/03-blue' }, ctx()))`)
    await key('ArrowRight')
    const r = await ev(`(async () => { const pill = document.querySelector('.sh-play-nav .pos'); await null; await new Promise((r) => setTimeout(r, 0)); return { at: window.__mvStore.getState().play.at, pill: pill.textContent.split('/')[0], on: ops.surface().at, i: ops.list().i, drawn: ${doc}.getElementById('f').dataset.id } })()`)
    expect(r).toEqual({ at: 'deck/04-slow', pill: '4', on: 'deck/03-blue', i: 2, drawn: 'deck/03-blue' })
    await has('deck/04-slow')
    expect(await ev(`[ops.surface().at, ops.list().i]`)).toEqual(['deck/04-slow', 3])
  })

  real('a slide on disk the page has not heard of yet is found, not put back out by the older list', async () => {
    await canvas('two')
    await ev(`run(ops.enter({}, ctx()))`)
    // the manifest the page knew before, whatever the server pushed since (its board, an autosave would write back)
    await ev(`(window.old = window.__mvStore.getState().manifest, 1)`)
    writeFileSync(join(root, 'design/scenes/two/05-new.tsx'), page('two/05-new'))
    writeFileSync(join(root, 'design/boards/two.json'), board('two', 3, ['two/01-pink', 'two/02-grey', 'two/05-new']))
    await until(`window.__mvStore.getState().nodes.some((n) => n.frame === 'two/05-new' && !n.missing)`)
    await sleep(400)
    await ev(`(window.__mvStore.setState({ manifest: window.old }), 1)`)
    const found = await ev(`run(ops.enter({ frame: 'two/05-new' }, ctx()))`)
    expect(found).toMatchObject({ ok: true, at: 'two/05-new' })
    expect(await ev(`window.__mvStore.getState().nodes.find((n) => n.frame === 'two/05-new').missing ?? false`)).toBe(false)
  })
})
