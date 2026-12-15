/**
 * Spec 48 C on a published canvas: a real `marver build` + `serve` (Marver ID roster), a real Chrome signed in as an invited
 * reviewer. A comment on the board itself shows its pin at its point; the reviewer makes one on the empty board, and the
 * server stores it with its point and no frame; one naming a frame with a board point is refused.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot } from './dev-server.ts'
import { findChrome } from '../src/server/cdp.ts'
import { portInUse } from '../src/server/exclusive.ts'

const REVIEWER = 'ana@client.test'
const frame = (words: string) => `export default function F() { return <main style={{ padding: 40 }}><h1>${words}</h1></main> }\n`
const sha = (s: string) => createHash('sha256').update(s).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('comments on the board itself, on a published canvas (spec 48 C)', () => {
  let root = '', data = '', server: ChildProcess | null = null, log = '', b: Browser | null = null, tab = '', ORIGIN = ''
  const authFile = () => join(data, 'auth.json')
  const stored = () => { try { return readFileSync(join(data, 'comments', 'main.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

  beforeAll(async () => {
    if (!findChrome()) return
    root = fixtureRoot('mv-board-pub-', {
      'design/scenes/app/one.tsx': frame('One'),
      'design/scenes/app/two.tsx': frame('Two'),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
        { key: 'p1', frame: 'app/one', x: 0, y: 0, w: 800, h: 500 }, { key: 'p2', frame: 'app/two', x: 1000, y: 0, w: 800, h: 500 },
      ] }),
      'design/publish.json': JSON.stringify({ version: 2, boards: { main: 'comment' } }),
    })
    data = join(root, 'data')
    mkdirSync(join(data, 'comments'), { recursive: true })
    execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe', encoding: 'utf8' })
    writeFileSync(authFile(), JSON.stringify({ users: [
      { email: 'owner@studio.test', name: 'Owner', role: 'owner', auth: 'marver-id', createdAt: Date.now() },
      { email: REVIEWER, name: 'Ana', role: 'member', auth: 'marver-id', createdAt: Date.now() },
    ], invites: [], sessions: [] }, null, 2), { mode: 0o600 })
    // a comment the owner left on the board itself, between the two frames
    writeFileSync(join(data, 'comments', 'main.jsonl'), JSON.stringify({ id: 'ev-board-seed', ts: Date.now() - 60_000, type: 'create', commentId: 'th-board-seed', board: 'main', anchor: { at: { x: 900, y: 250 }, near: 'between app/one and app/two' }, author: { email: 'owner@studio.test', name: 'Owner' }, body: 'A divider here?' }) + '\n')
    const base = Number(process.env.MARVER_SLOT_BASE)
    let port = Number.isFinite(base) && base > 0 ? base + 188 : 47_640
    while (await portInUse(port)) port++
    ORIGIN = `http://localhost:${port}`
    server = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], { cwd: root, stdio: 'pipe', env: {
      ...process.env, MARVER_DATA_DIR: data, MARVER_PASSWORD: '', MARVER_CLI_TOKEN: '', MARVER_ID_ISSUER: `http://localhost:${port + 1}`, MARVER_PUBLIC_ORIGIN: ORIGIN,
    } })
    server.stdout?.on('data', (d) => { log += d })
    server.stderr?.on('data', (d) => { log += d })
    for (let i = 0; i < 120 && !log.includes('serving design/.dist'); i++) await sleep(100)
    b = await Browser.launch()
    if (!b) return
    tab = await b.tab({ width: 1440, height: 900 })
    // signed in as the invited reviewer
    const tok = randomBytes(24).toString('base64url')
    const a = JSON.parse(readFileSync(authFile(), 'utf8'))
    a.sessions.push({ tokenHash: sha(tok), emailNorm: REVIEWER, exp: Date.now() + 30 * 86_400_000 })
    writeFileSync(authFile(), JSON.stringify(a, null, 2), { mode: 0o600 })
    await b.send('Network.setCookie', { name: 'mv_s', value: tok, url: ORIGIN, httpOnly: true }, tab)
    await b.send('Network.setCookie', { name: 'mv_c', value: randomBytes(12).toString('base64url'), url: ORIGIN }, tab)
  }, 300_000)
  afterAll(async () => {
    if (b && tab) await b.closeTab(tab).catch(() => {})
    b?.close()
    if (server && server.exitCode === null) await new Promise<void>((r) => { server!.once('exit', () => r()); server!.kill('SIGTERM') })
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(tab, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(150) } throw new Error(`timed out: ${x}`) }
  const mouse = (type: string, x: number, y: number) =>
    b!.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, tab)
  const click = async (x: number, y: number) => { await mouse('mouseMoved', x, y); await sleep(40); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y) }
  const key = async (k: string, code: string, vk: number) => {
    const base = { key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }
    await b!.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, tab)
    if (k.length === 1) await b!.send('Input.dispatchKeyEvent', { type: 'char', text: k, ...base }, tab)
    await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, tab)
  }
  // the board stands still (its first fit can still be gliding): the same box for 10 frames in a row
  const still = () => ev(`new Promise((done, fail) => {
    let last = '', same = 0
    const t0 = performance.now()
    const tick = () => {
      const r = document.querySelector('[data-node="p2"]')?.getBoundingClientRect()
      const k = r ? [r.x, r.y, r.width, r.height].map((v) => v.toFixed(1)).join() : ''
      same = k && k === last ? same + 1 : 0; last = k
      if (same >= 10) return done(true)
      if (performance.now() - t0 > 20000) return fail(new Error('the board kept moving: ' + k))
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })`)

  it('shows a board comment at its point, and takes one made on the empty board - its point, no frame', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(tab, `${ORIGIN}/#/b/main`)
    await until(`document.querySelectorAll('.sh-node').length === 2`, 60_000)
    await until(`!!document.querySelector('.cm-board .cm-pin[data-thread="th-board-seed"]')`, 30_000)
    expect(await ev(`(() => { const p = document.querySelector('.cm-board .cm-pin'); return [parseFloat(p.style.left), parseFloat(p.style.top)] })()`)).toEqual([900, 250])
    await until(`!!document.querySelector('.sh-pill-btn') && !document.querySelector('.sh-pill-btn[aria-disabled]')`, 20_000)
    await key('c', 'KeyC', 67)
    await until(`document.body.classList.contains('sh-commenting')`)
    await still()
    // in the gap between the two frames, low: the empty board
    const at = await ev(`(() => { const a = document.querySelector('[data-node="p1"]').getBoundingClientRect(), r = document.querySelector('[data-node="p2"]').getBoundingClientRect(); return { x: Math.round((a.right + r.left) / 2), y: Math.round(r.top + r.height * 0.85) } })()`)
    await click(at.x, at.y)
    await until(`!!document.querySelector('.cm-board .cm-draft textarea')`, 5000)
    await b.send('Input.insertText', { text: 'room for a third step' }, tab)
    await key('Enter', 'Enter', 13)
    for (let i = 0; i < 80 && !stored().some((e) => e.type === 'create' && e.body === 'room for a third step'); i++) await sleep(150)
    const made = stored().find((e) => e.type === 'create' && e.body === 'room for a third step')
    expect(made, log).toBeTruthy()
    expect(made.frame).toBeUndefined()
    expect(made.nodeKey).toBeUndefined()
    expect(made.anchor.at.x).toBeGreaterThan(800)
    expect(made.anchor.at.x).toBeLessThan(1000)
    expect(made.anchor.near).toBe('between app/one and app/two')
    await until(`!!document.querySelector('.cm-board .cm-pin[data-thread="${made.commentId}"]')`)
  }, 180_000)

  it('refuses a board comment that names a frame', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const res = await ev(`(async () => {
      const csrf = /(?:^|;\\s*)mv_c=([\\w-]+)/.exec(document.cookie)?.[1] ?? ''
      const me = await (await fetch('/__mv/api/me')).json()
      const ev = { id: 'forged-board-1', ts: me.now ?? Date.now(), type: 'create', commentId: 'forged-board-thread', board: 'main', frame: 'app/one', nodeKey: 'p1',
        anchor: { at: { x: 1, y: 2 } }, author: { email: me.user.email }, body: 'both' }
      const r = await fetch('/__mv/api/comments/main', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf }, body: JSON.stringify({ events: [ev], as: me.user.email }) })
      return [r.status, JSON.stringify(await r.json())]
    })()`)
    expect(res).toEqual([400, JSON.stringify({ error: 'a comment on the board names no frame' })])
    expect(stored().some((e) => e.body === 'both')).toBe(false)
  })
})
