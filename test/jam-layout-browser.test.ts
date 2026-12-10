import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { upsertConn } from '../src/server/jam/conn.ts'
import { boardRev } from '../src/shared/board-geometry.ts'
import { tidyRecordFile } from '../src/server/layout-state.ts'

/**
 * Spec 45's real-browser case (Tests, "Real browser"): a REAL `marver dev` with Live Jam on and its daemon, a REAL
 * Chrome, the REAL `marver boards tidy` CLI speaking for a connected session. A composed deck; window A looks closely at
 * slide 3, window B has slide 1 selected.
 *  1. A session capture starts in B: `boards tidy` is refused with the capture line, and the board file is unchanged.
 *  2. The capture ends: `boards tidy --base <rev>` writes once.
 *  3. In A, slide 3 stays where it was on screen (within 1 px) at the same zoom; in B, slide 1 likewise.
 *  4. Neither window runs a reflow of its own, nor writes the board.
 * Spec 46 D1, with no session at work: a spawned run (a fake `claude` on PATH) leaves, Marver tidies the board, each
 * window says "Marver tidied Deck" with Undo and keeps its view; Undo puts the board back; Undo after a further change is
 * refused with the sentence, nothing written.
 * Skips without Chrome.
 */

const FRAME = (t: string) => `export const meta = { title: '${t}', viewport: 'mobile' }\nexport default () => <main style={{ padding: 24 }}><h2>${t}</h2></main>\n`
// laid out by hand once, off the recipe: a tidy moves every slide after the first
const NODES = [1, 2, 3, 4].map((i) => ({ key: `n${i}`, frame: `d/0${i}`, x: (i - 1) * 900, y: (i - 1) * 260, w: 390, h: 844 }))
const BOARD = { version: 1, name: 'deck', order: 0, auto: false, layout: { rows: [['d']] }, nodes: NODES }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const sha = (t: string) => createHash('sha256').update(t).digest('hex')
/** A fake `claude -p <goal>`: answers every member of the packet the goal names (as jam-browser.test.ts's). */
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs')
const goal = process.argv[process.argv.indexOf('-p') + 1] || ''
const file = (/design\\/\\.local\\/jam\\/packets\\/[\\w-]+\\.json/.exec(goal) || [])[0]
if (!file) process.exit(1)
const p = JSON.parse(fs.readFileSync(file, 'utf8'))
const F = '\`\`\`'
process.stdout.write(JSON.stringify({ type: 'result', result: p.members.map((m) => F + 'marver-reply ' + m.id + '\\nDone.\\n' + F).join('\\n') }) + '\\n')
`

let root = '', bin = ''
let dev: Dev | null = null
let browser: Browser | null = null
let A = '', B = ''
const file = () => join(root, 'design/boards/deck.json')
const text = () => readFileSync(file(), 'utf8')

/** the real CLI: `marver boards <args>` in the fixture, speaking for the session `as` */
const boards = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((resolve) => {
  execFile(process.execPath, [CLI, 'boards', ...args, '--root', root], { cwd: root, timeout: 30_000, env: { ...process.env, CLAUDE_CODE_SESSION_ID: '', CODEX_THREAD_ID: '', MARVER_JAM_RUN: '' } },
    (e, out, err) => resolve({ code: e ? (typeof e.code === 'number' ? e.code : 1) : 0, out: String(out), err: String(err) }))
})

beforeAll(async () => {
  root = fixtureRoot('mv-jam-layout-', {
    // runs in the background: the connection the CLI speaks for below is no session to offer them to
    'design/config.ts': "export default { jam: { agent: 'claude', concurrency: 1, runner: 'background' } }\n",
    ...Object.fromEntries([1, 2, 3, 4].map((i) => [`design/scenes/d/0${i}.tsx`, FRAME(`Slide ${i}`)])),
    'design/boards/deck.json': JSON.stringify(BOARD, null, 2) + '\n',
  })
  bin = mkdtempSync(join(tmpdir(), 'mv-jam-layout-bin-'))
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
  chmodSync(join(bin, 'claude'), 0o755)
  dev = await startDev(root, { env: { PATH: `${bin}:${process.env.PATH}` } })
  browser = await Browser.launch()
  if (!browser) return
  A = await browser.tab({ width: 1200, height: 800 })
  B = await browser.tab({ width: 1200, height: 800 })
  for (const s of [A, B]) {
    await browser.go(s, `${dev.origin}/#/b/deck`)
    await browser.until(s, `!!window.__mvStore && !!window.__mvJamCanvas && !!window.__mvJamQueue && !!window.__mvJamVoice && __mvStore.getState().nodes.length === 4 && __mvStore.getState().nodes.every((n) => n.status === 'ready') && __mvJamQueue.getState().agent === 'claude'`, 45_000)
    await browser.eval(s, `window.__mvJamVoice.getState().setChoice('no'), 1`)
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
const rect = (s: string, key: string) => ev(s, `(() => { const r = document.querySelector('.sh-node[data-node="${key}"]').getBoundingClientRect(); return { x: r.left, y: r.top, z: __mvJamCanvas.transform().s } })()`)

describe('spec 45, end to end: a capture holds the tidy back; the tidy writes once and every window keeps its view', () => {
  it('a session capture recording refuses boards tidy; once it ends, boards tidy writes once and each window keeps the frame it looked at', async (ctx) => {
    if (!browser) return ctx.skip()
    const before = text()
    expect(existsSync(file())).toBe(true)
    // nobody laid it out yet: the page keeps the file's positions (they all have one)
    for (const s of [A, B]) expect(await ev(s, `JSON.stringify(__mvStore.getState().nodes.map((n) => [n.key, n.x, n.y]))`)).toBe(JSON.stringify(NODES.map((n) => [n.key, n.x, n.y])))

    // a coding-agent session the canvas knows (its connection file), for the CLI to speak for
    const conn = upsertConn(root, 'claude', randomUUID(), { pid: process.pid, cwd: root }, Date.now(), true)

    // 1. a Jam session in B, its first capture recording at once (registered with the server before it records)
    await browser.press(B, 'j')
    await browser.until(B, `!!document.querySelector('[data-jam-sheet="start"]')`, 5000)
    for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }, B)
    await browser.until(B, `!!__mvJamQueue.getState().session && !!window.__mvJamCapture.getState().current && !window.__mvJamCapture.getState().caps[window.__mvJamCapture.getState().current].unregistered`, 10_000)
    const refused = await boards(['tidy', 'deck', '--base', boardRev(text()), '--why', 'slides back in one row', '--as', conn.id])
    expect(refused.code, refused.out + refused.err).toBe(1)
    expect(refused.err).toContain('the owner is recording a capture - try after it lands')
    expect(text()).toBe(before)
    expect(existsSync(tidyRecordFile(root, 'deck'))).toBe(false)
    const check = await boards(['check', 'deck', '--as', conn.id])
    expect(check.out.split('\n')[0]).toBe('Waiting: the owner is recording a capture')

    // 2. the capture ends (dropped here: a capture that lands as a card would start a run on the board)
    await ev(B, `window.__mvJamCapture.getState().drop(), 1`)
    await browser.until(B, `!window.__mvJamCapture.getState().current && !Object.keys(window.__mvJamCapture.getState().caps).length`, 5000)
    // the daemon hears it closed
    const end = Date.now() + 10_000
    let ready = ''
    while (Date.now() < end) { ready = (await boards(['check', 'deck', '--as', conn.id])).out.split('\n')[0]; if (ready === 'Ready to tidy') break; await sleep(300) }
    expect(ready).toBe('Ready to tidy')

    // the views: A looks closely at slide 3; B sees the board with slide 1 selected
    await ev(A, `__mvJamCanvas.fitNode('n3'), 1`)
    await ev(B, `__mvStore.getState().select('n1'), __mvJamCanvas.fitAll(), 1`)
    for (const s of [A, B]) await browser.until(s, `!__mvJamCanvas.cameraBusy()`, 5000)
    await sleep(300)
    const a0 = await rect(A, 'n3'), b0 = await rect(B, 'n1')
    expect(a0.z).toBeGreaterThan(b0.z)
    const saves0 = await Promise.all([A, B].map((s) => ev(s, `__mvStore.getState().boardHash`)))
    expect(saves0[0]).toBe(sha(before))

    const done = await boards(['tidy', 'deck', '--base', boardRev(text()), '--why', 'slides back in one row', '--as', conn.id])
    expect(done.code, done.out + done.err).toBe(0)
    expect(done.out).toMatch(/^Tidied deck: \d+ frames moved/)
    const wrote = text()
    expect(wrote).not.toBe(before)
    const json = JSON.parse(wrote)
    expect(json.tidied.why).toBe('slides back in one row')
    expect(done.out).toContain(`rev ${sha(wrote).slice(0, 8)}`)
    // one write: the undo record names exactly this file, and holds the one before it
    const rec = JSON.parse(readFileSync(tidyRecordFile(root, 'deck'), 'utf8'))
    expect(rec.wrote).toBe(sha(wrote))
    expect(rec.before).toBe(before)

    // 3. each window reloads the board the tidy wrote, keeping its view
    for (const s of [A, B]) await browser.until(s, `__mvStore.getState().boardHash === ${JSON.stringify(sha(wrote))}`, 15_000)
    await sleep(400)
    const a1 = await rect(A, 'n3'), b1 = await rect(B, 'n1')
    expect(Math.abs(a1.x - a0.x), 'A: slide 3 stays put').toBeLessThanOrEqual(1)
    expect(Math.abs(a1.y - a0.y)).toBeLessThanOrEqual(1)
    expect(a1.z).toBe(a0.z)
    expect(Math.abs(b1.x - b0.x), 'B: slide 1 stays put').toBeLessThanOrEqual(1)
    expect(Math.abs(b1.y - b0.y)).toBeLessThanOrEqual(1)
    expect(b1.z).toBe(b0.z)
    for (const s of [A, B]) expect(await ev(s, `__mvStore.getState().toasts.map((t) => t.text).filter((t) => t.startsWith('Your session tidied'))`)).toEqual(['Your session tidied Deck: slides back in one row'])

    // 4. neither window lays the board out again, nor writes it
    await sleep(1500)
    expect(text()).toBe(wrote)
    const placed = JSON.stringify(json.nodes.map((n: { key: string; x: number; y: number }) => [n.key, n.x, n.y]))
    for (const s of [A, B]) {
      expect(await ev(s, `JSON.stringify(__mvStore.getState().nodes.map((n) => [n.key, n.x, n.y]))`)).toBe(placed)
      expect(await ev(s, `__mvStore.getState().dirty`)).toBe(false)
    }
  }, 150_000)
})

describe('spec 46 D1, end to end: a spawned run leaves, Marver tidies; the toast says so, its Undo puts the board back', () => {
  /** a tag from window A, as the owner writes one */
  const tagFrom = (s: string, frame: string) => ev(s, `(async () => {
    const id = crypto.randomUUID()
    const key = __mvStore.getState().nodes.find((n) => n.frame === ${JSON.stringify(frame)}).key
    await window.__mvComments.getState().send([{ id, ts: Date.now(), type: 'create', commentId: id, frame: ${JSON.stringify(frame)}, nodeKey: key, body: '@marver make it blue' }], 'main')
    return id
  })()`)
  const marverToasts = (s: string) => ev(s, `__mvStore.getState().toasts.filter((t) => t.text.startsWith('Marver tidied')).map((t) => [t.text, t.action && t.action.label])`)
  /** the board laid out by hand again, off its recipe, and every window on it */
  const handLaid = async () => {
    writeFileSync(file(), JSON.stringify(BOARD, null, 2) + '\n')
    for (const s of [A, B]) await browser!.until(s, `__mvStore.getState().boardHash === ${JSON.stringify(sha(text()))}`, 15_000)
  }
  /** a run on d/01 that Marver tidies after: the bytes it wrote, once every window has them */
  const tidiedByMarver = async () => {
    const was = text()
    await tagFrom(A, 'd/01')
    const end = Date.now() + 45_000
    while (Date.now() < end && (text() === was || JSON.parse(text()).tidied?.by !== 'marver')) await sleep(200)
    const wrote = text()
    expect(JSON.parse(wrote).tidied).toMatchObject({ by: 'marver', why: 'after a Live Jam run' })
    for (const s of [A, B]) await browser!.until(s, `__mvStore.getState().boardHash === ${JSON.stringify(sha(wrote))}`, 15_000)
    return wrote
  }

  it('the toast says Marver tidied with Undo, the view is held; Undo restores the positions; Undo after a further change is refused', async (ctx) => {
    if (!browser) return ctx.skip()
    await handLaid()
    await ev(A, `__mvJamCanvas.fitNode('n3'), 1`)
    await browser.until(A, `!__mvJamCanvas.cameraBusy()`, 5000)
    await sleep(300)
    const a0 = await rect(A, 'n3')
    const before = text()

    const wrote = await tidiedByMarver()
    expect(wrote).not.toBe(before)
    expect(JSON.parse(readFileSync(tidyRecordFile(root, 'deck'), 'utf8')).before).toBe(before)
    for (const s of [A, B]) await browser.until(s, `__mvStore.getState().toasts.some((t) => t.text.startsWith('Marver tidied'))`, 5000)
    for (const s of [A, B]) expect(await marverToasts(s)).toEqual([['Marver tidied Deck: after a Live Jam run', 'Undo']])
    // the view is held on the reload
    await sleep(400)
    const a1 = await rect(A, 'n3')
    expect(Math.abs(a1.x - a0.x), 'A: slide 3 stays put').toBeLessThanOrEqual(1)
    expect(Math.abs(a1.y - a0.y)).toBeLessThanOrEqual(1)
    expect(a1.z).toBe(a0.z)

    // Undo from A's toast: the board as it was, every window back on the hand-laid positions
    await ev(A, `[...document.querySelectorAll('.sh-toast')].find((t) => t.textContent.includes('Marver tidied')).querySelector('.sh-toast-act').click(), 1`)
    for (const s of [A, B]) await browser.until(s, `__mvStore.getState().boardHash === ${JSON.stringify(sha(before))}`, 15_000)
    expect(text()).toBe(before)
    expect(existsSync(tidyRecordFile(root, 'deck'))).toBe(false)
    for (const s of [A, B]) expect(await ev(s, `JSON.stringify(__mvStore.getState().nodes.map((n) => [n.key, n.x, n.y]))`)).toBe(JSON.stringify(NODES.map((n) => [n.key, n.x, n.y])))

    // tidied again; the board changes after; its Undo is refused with the sentence, and nothing is written
    await tidiedByMarver()
    await browser.until(A, `__mvStore.getState().toasts.some((t) => t.text.startsWith('Marver tidied') && t.action)`, 5000)
    await ev(A, `window.__undoTidy = __mvStore.getState().toasts.find((t) => t.text.startsWith('Marver tidied')).action.run, 1`)
    const moved = JSON.parse(text()); moved.nodes[0].x += 40
    writeFileSync(file(), JSON.stringify(moved, null, 2) + '\n')
    const changed = text()
    await browser.until(A, `__mvStore.getState().boardHash === ${JSON.stringify(sha(changed))}`, 15_000)
    await ev(A, `window.__undoTidy(), 1`)
    await browser.until(A, `__mvStore.getState().toasts.some((t) => t.text === 'deck changed since the tidy - nothing was put back.')`, 10_000)
    expect(text()).toBe(changed)
  }, 150_000)
})
