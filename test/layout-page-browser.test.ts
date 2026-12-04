import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/**
 * Spec 45 on the page, two windows on one composed board (slice P's real-browser case): a REAL `marver dev` with Live
 * Jam on (a stand-in `claude` on PATH), a REAL Chrome. Window A looks closely at slide 3; window B has slide 1
 * selected. Another writer rewrites the board (as `boards tidy` does: every position and `tidied`):
 *  1. each window keeps the frame it looked at where it was on screen (within 1 px), at the same zoom (L7);
 *  2. each says "Your session tidied Deck: ..." once (Part 3), and neither runs a reflow or a save of its own;
 *  3. a drag in A makes the board arranged - saved, and read by B (L8);
 *  4. a drag A has not saved yet, when another writer gets there first, is kept on top of that write (Codex r4-1);
 *  5. a reload while A's camera is flying commits at once, unanchored, and the camera lands where it was sent.
 * Skips without Chrome.
 */

const FRAME = (t: string) => `export const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ padding: 24 }}><h2>${t}</h2></main>\n`
const at = (i: number) => ({ x: i * 600, y: 0 })
const NODES = [1, 2, 3, 4].map((i) => ({ key: `n${i}`, frame: `d/0${i}`, ...at(i - 1), w: 390, h: 844 }))
const board = (extra: Record<string, unknown> = {}, nodes: unknown[] = NODES) => ({ version: 1, name: 'deck', order: 0, auto: false, layout: { rows: [['d']] }, nodes, ...extra })
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha = (t: string) => createHash('sha256').update(t).digest('hex')

let root = '', bin = ''
let dev: Dev | null = null
let browser: Browser | null = null
let A = '', B = ''
const file = () => join(root, 'design/boards/deck.json')
const disk = () => JSON.parse(readFileSync(file(), 'utf8'))
/** another writer (a run, the session's tidy): the whole file, at once */
const writeBoard = (b: unknown) => { const t = JSON.stringify(b, null, 2) + '\n'; writeFileSync(file(), t); return sha(t) }

beforeAll(async () => {
  root = fixtureRoot('mv-layout-page-', {
    'design/config.ts': "export default { jam: { agent: 'claude', concurrency: 1 } }\n",
    ...Object.fromEntries([1, 2, 3, 4].map((i) => [`design/scenes/d/0${i}.tsx`, FRAME(`Slide ${i}`)])),
    'design/boards/deck.json': JSON.stringify(board(), null, 2) + '\n',
  })
  bin = mkdtempSync(join(tmpdir(), 'mv-layout-page-bin-'))
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'claude'), 0o755)
  dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
  browser = await Browser.launch()
  if (!browser) return
  A = await browser.tab({ width: 1200, height: 800 })
  B = await browser.tab({ width: 1200, height: 800 })
  for (const s of [A, B]) {
    await browser.go(s, `${dev.origin}/#/b/deck`)
    await browser.until(s, `!!window.__mvStore && !!window.__mvJamCanvas && __mvStore.getState().nodes.length === 4 && __mvStore.getState().nodes.every((n) => n.status === 'ready')`, 45_000)
    await browser.until(s, `!__mvJamCanvas.cameraBusy()`, 5000)
  }
}, 150_000)
afterAll(async () => {
  for (const s of [A, B]) if (browser && s) await browser.closeTab(s).catch(() => {})
  browser?.close()
  await dev?.stop()
  for (const d of [root, bin]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

const ev = (s: string, js: string) => browser!.eval(s, js)
/** a node's box on screen, and the camera's zoom */
const rect = (s: string, key: string) => ev(s, `(() => { const r = document.querySelector('.sh-node[data-node="${key}"]').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, z: __mvJamCanvas.transform().s } })()`)
const toasts = (s: string, start: string) => ev(s, `__mvStore.getState().toasts.map((t) => t.text).filter((t) => t.startsWith(${JSON.stringify(start)}))`)

describe('spec 45 on the page: two windows, one board', () => {
  it('a rewrite of the board keeps each window\'s view, says the tidy once, and starts no reflow; a drag arranges the board for both', async (ctx) => {
    if (!browser) return ctx.skip()
    // A looks closely at slide 3; B sees the board with slide 1 selected
    await ev(A, `__mvJamCanvas.fitNode('n3'), 1`)
    await ev(B, `__mvStore.getState().select('n1'), __mvJamCanvas.fitAll(), 1`)
    for (const s of [A, B]) await browser.until(s, `!__mvJamCanvas.cameraBusy()`, 5000)
    await sleep(200)
    const a0 = await rect(A, 'n3'), b0 = await rect(B, 'n1')
    expect(a0.z).toBeGreaterThan(b0.z)

    // the session's tidy: every frame moves, the board says why
    const moved = NODES.map((n, i) => ({ ...n, x: 300 + i * 700, y: 400 + i * 50 }))
    const sha1 = writeBoard(board({ tidied: { at: new Date().toISOString(), why: 'slides back in one row' } }, moved))
    for (const s of [A, B]) await browser.until(s, `__mvStore.getState().boardHash === ${JSON.stringify(sha1)} && __mvStore.getState().nodes.find((n) => n.key === 'n4').x === 2400`, 15_000)
    await sleep(300)
    const a1 = await rect(A, 'n3'), b1 = await rect(B, 'n1')
    expect(Math.abs(a1.x - a0.x), 'A: slide 3 stays put').toBeLessThanOrEqual(1)
    expect(Math.abs(a1.y - a0.y)).toBeLessThanOrEqual(1)
    expect(a1.z).toBe(a0.z)
    expect(Math.abs(b1.x - b0.x), 'B: slide 1 stays put').toBeLessThanOrEqual(1)
    expect(Math.abs(b1.y - b0.y)).toBeLessThanOrEqual(1)
    expect(b1.z).toBe(b0.z)
    for (const s of [A, B]) expect(await toasts(s, 'Your session tidied')).toEqual(['Your session tidied Deck: slides back in one row'])

    // neither window lays the board out again, nor writes it
    await sleep(1500)
    expect(sha(readFileSync(file(), 'utf8'))).toBe(sha1)
    for (const s of [A, B]) expect(await ev(s, `JSON.stringify(__mvStore.getState().nodes.map((n) => [n.key, n.x, n.y]))`)).toBe(JSON.stringify(moved.map((n) => [n.key, n.x, n.y])))

    // the owner drags slide 2 in A: the board is theirs now, in the file and in B
    await ev(A, `__mvStore.getState().moveNode('n2', 1000, 2000), 1`)
    expect(await toasts(A, 'You moved a frame')).toEqual(["You moved a frame, so Marver now leaves Deck's layout to you. Press Tidy (U) to hand it back."])
    await browser.until(A, `!__mvStore.getState().dirty`, 10_000)
    expect(disk().arranged).toBe(true)
    await browser.until(B, `__mvStore.getState().arranged === true && __mvStore.getState().nodes.find((n) => n.key === 'n2').y === 2000`, 15_000)
    expect(await toasts(B, 'You moved a frame')).toEqual([])
  }, 120_000)

  it('Codex r4-1: a drag not saved yet when another writer gets there first is kept on top of that write', async (ctx) => {
    if (!browser) return ctx.skip()
    // hold A's autosave back until the other write has landed
    await ev(A, `(() => { const s = __mvStore.getState(); window.__save = s.save; __mvStore.setState({ save: () => Promise.resolve(false) }); s.moveNode('n4', 5000, 3000); return 1 })()`)
    const other = disk()
    other.nodes = other.nodes.map((n: any) => (n.key === 'n1' ? { ...n, x: -900 } : n))
    writeBoard(other)
    await sleep(500)   // the watcher's word reaches A, which is dirty: it waits for its own save (App.tsx)
    await ev(A, `__mvStore.setState({ save: window.__save }), __mvStore.getState().save()`)
    await browser.until(A, `!__mvStore.getState().dirty`, 10_000)
    const d = disk()
    expect(d.nodes.find((n: any) => n.key === 'n4')).toMatchObject({ x: 5000, y: 3000 })
    expect(d.nodes.find((n: any) => n.key === 'n1')).toMatchObject({ x: -900 })
    expect(d.arranged).toBe(true)
    expect(await toasts(A, 'the board changed')).toEqual(['the board changed - your last move was kept'])
    await browser.until(B, `__mvStore.getState().nodes.find((n) => n.key === 'n4').x === 5000 && __mvStore.getState().nodes.find((n) => n.key === 'n1').x === -900`, 15_000)
  }, 60_000)

  it('a reload while the camera flies commits at once, unanchored: the camera lands where it was sent', async (ctx) => {
    if (!browser) return ctx.skip()
    const r = await ev(A, `(async () => {
      const busy = []
      const off = __mvStore.subscribe((s, p) => { if (s.nodes !== p.nodes) busy.push(__mvJamCanvas.cameraBusy()) })
      __mvJamCanvas.zoomTo(0.37)
      const flying = __mvJamCanvas.cameraBusy()
      const ok = await __mvStore.getState().boot(undefined, 'disk')
      const stillFlying = __mvJamCanvas.cameraBusy()
      off()
      return { flying, ok, stillFlying, busy }
    })()`)
    expect(r.flying).toBe(true)
    expect(r.ok).toBe(true)
    expect(r.stillFlying, 'the reload did not wait for the camera').toBe(true)
    expect(r.busy[0]).toBe(true)
    await browser.until(A, `!__mvJamCanvas.cameraBusy()`, 5000)
    expect(await ev(A, `__mvJamCanvas.transform().s`)).toBeCloseTo(0.37, 3)
  }, 30_000)
})
