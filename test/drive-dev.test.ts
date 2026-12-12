import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { WebSocket } from 'ws'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'
import type { Step } from '../src/shared/drive.ts'

/**
 * Agent drive (spec 47) against a REAL `marver dev`: pages are real Vite sockets (a stand-in for the shell, which answers
 * what the test tells it to), the commands come over HTTP and from the built CLI. The rules themselves: drive.test.ts.
 */
let root = ''
let dev: Dev
const sockets: WebSocket[] = []

beforeAll(async () => {
  const frame = 'export default () => null\n'
  root = fixtureRoot('mv-drive-dev-', {
    'design/config.ts': 'export default { jam: false }\n',
    'design/scenes/deck/06-price.tsx': frame, 'design/scenes/deck/07-end.tsx': frame, 'design/scenes/loose/one.tsx': frame,
    'design/boards/pitch.json': JSON.stringify({ version: 1, name: 'pitch', order: 1, auto: false, nodes: ['deck/06-price', 'deck/07-end'].map((frame, i) => ({ key: `n${i}`, frame, x: i * 500, y: 0, w: 390, h: 844 })) }),
  })
  dev = await startDev(root)
}, 120_000)
afterEach(() => { for (const s of sockets.splice(0)) s.terminate() })
afterAll(async () => { await dev?.stop(); if (root) rmSync(root, { recursive: true, force: true }) })

const until = async <T>(ask: () => T | Promise<T>, ms = 15_000): Promise<NonNullable<T>> => {
  for (const by = Date.now() + ms; Date.now() < by; await new Promise((r) => setTimeout(r, 25))) { const v = await ask(); if (v) return v }
  throw new Error('timed out')
}
const token = () => JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token as string
const http = (path: string, body?: unknown, key = token()) => fetch(`${dev.origin}/__mv/api/${path}`, { method: body === undefined ? 'GET' : 'POST', headers: { 'x-mv-work': key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) })
const pages = async () => (await (await http('drive/pages')).json()).pages as { id: string; label: string; visible: boolean }[]
const marver = (...args: string[]) => new Promise<{ code: number; out: string; err: string }>((r) => {
  execFile(process.execPath, [CLI, 'drive', ...args, '--root', root], { timeout: 20_000 }, (e, out, err) => r({ code: e ? Number(e.code) : 0, out, err }))
})

const state = { page: 'p', place: 1, input: 0, board: 'pitch', mode: 'slides', frame: 'deck/06-price', title: 'Price', slide: { n: 6, of: 11, label: '6' }, selected: [], visible: [], zoom: 1, spotlight: null, ui: { all: true, sidebar: true, toolbar: true, pins: true, notes: true, folders: true }, over: null, held: null, hand: null }

/** A page: its socket as Vite's client opens it, said hello; it answers each command with `reply` (none: it stays silent). */
async function page(label: string, o: { visible?: boolean; reply?: (id: string) => object } = {}) {
  const wsToken = (await (await fetch(`${dev.origin}/@vite/client`)).text()).match(/const wsToken = "([^"]+)"/)![1]
  const ws = new WebSocket(`${dev.origin.replace('http', 'ws')}/?token=${wsToken}`, 'vite-hmr', { headers: { origin: dev.origin } })
  sockets.push(ws)
  const got: { event: string; data: any }[] = []
  const say = (event: string, data: unknown) => ws.send(JSON.stringify({ type: 'custom', event, data }))
  ws.on('message', (m) => {
    const p = JSON.parse(String(m))
    if (p.type !== 'custom') return
    got.push(p)
    if (p.event === 'sh:drive' && o.reply) say('sh:drive-answer', { req: p.data.req, answer: o.reply(p.data.command.id) })
  })
  await new Promise((r, j) => { ws.once('open', r); ws.once('error', j) })
  say('sh:drive-hello', { label, visible: o.visible ?? true })
  const hello = await until(() => got.find((g) => g.event === 'sh:drive-page'))
  return { ws, say, id: hello.data.id as string, sent: () => got.filter((g) => g.event === 'sh:drive').map((g) => g.data.command.steps as Step[]), got }
}
const ok = (more: object = {}) => (id: string) => ({ marver: 'answer', v: 1, id, ok: true, done: 1, ms: 140, visible: true, state, ...more })

describe('marver drive on a real dev server', () => {
  it('HTTP: the dev token alone; the pages; a command answered by the one page', async () => {
    const a = await page('room', { reply: ok() })
    expect((await http('drive/pages', undefined, 'x')).status).toBe(403)
    expect((await http('drive', {}, 'x')).status).toBe(403)
    expect(await pages()).toEqual([{ id: a.id, label: 'room', visible: true }])
    const r = await http('drive', { marver: 'drive', v: 1, id: 'h1', steps: [{ do: 'next' }], page: 'room' })
    expect([r.status, await r.json()]).toEqual([200, ok()('h1')])
    expect(await (await http('drive', { steps: [] })).json()).toMatchObject({ ok: false, error: { code: 'bad' } })
    a.ws.close()
    await until(async () => !(await pages()).length)
  }, 60_000)

  it('the CLI: one line and exit 0; --json; the page it names; the words of open', async () => {
    const a = await page('browser', { reply: ok() }), b = await page('app', { visible: false, reply: ok({ visible: false }) })
    expect(await marver('go', '6')).toEqual({ code: 0, out: 'slide 6 of 11 - deck/06-price, 140 ms\n', err: '' })
    const json = await marver('next', '--json', '--page', 'app')
    expect([json.code, JSON.parse(json.out)]).toEqual([0, { ...ok({ visible: false })(''), id: expect.any(String) }])
    expect((await marver('pages')).out).toBe(`#${a.id}  browser, visible\n#${b.id}  app, in the background\n`)
    for (const [words, step] of [[['pitch'], { do: 'open', board: 'pitch' }], [['deck'], { do: 'open', board: 'pitch', scene: 'deck' }], [['deck/07-end'], { do: 'open', frame: 'deck/07-end' }], [['loose/one'], { do: 'open', frame: 'loose/one' }], [['deck/07-end', '--board', 'pitch'], { do: 'open', board: 'pitch', frame: 'deck/07-end' }]] as [string[], object][]) {
      expect((await marver('open', ...words)).code, words.join(' ')).toBe(0)
      expect(a.sent().at(-1)).toEqual([step])
    }
  }, 60_000)

  it('the CLI refuses with exit 1 and the next command: no page, two pages, no such place, a bad step', async () => {
    const none = await marver('next')
    expect([none.code, none.out]).toEqual([1, ''])
    expect(none.err).toContain(`not open anywhere - open http://localhost:${dev.port}/ - next: npx marver drive pages`)
    const a = await page('browser')
    await page('room')
    const two = await marver('next')
    expect(two.code).toBe(1)
    expect(two.err).toContain(`next: npx marver drive next --root ${root} --page "#${a.id}"`)
    expect((await marver('open', 'nowhere')).err).toMatch(/no frame or scene "nowhere".* - next: npx marver search nowhere/)
    const bad = await marver('zoom', '9', '--json')
    expect([bad.code, JSON.parse(bad.out).error]).toEqual([1, { code: 'bad', step: 0, message: expect.stringContaining('0.1 to 4') }])
  }, 60_000)

  it('the page that runs a command closes: no-page at once', async () => {
    const a = await page('browser')
    const run = marver('next')
    await until(() => a.sent().length)
    a.ws.terminate()
    expect((await run).err).toContain('the page closed, or loaded again')
  }, 60_000)

  it('allow, disallow, allowed - and the page that asks hears it at once', async () => {
    const a = await page('browser'), room = 'http://localhost:7010'
    const rights = async (ask: number) => { a.say('sh:drive-origin', { origin: room, ask }); return (await until(() => a.got.find((g) => g.event === 'sh:drive-origin' && g.data.ask === ask))).data }
    expect(await rights(1)).toEqual({ origin: room, ask: 1, allowed: false, hands: false })
    expect((await marver('allow', `${room}/`, '--hands')).out).toBe(`${room}: may move, point, click and type, on every canvas of this Mac\n`)
    expect(await rights(2)).toMatchObject({ allowed: true, hands: true })
    expect((await marver('disallow', room)).code).toBe(0)
    const again = await marver('allow', room, '--hands')
    expect([again.code, again.err]).toEqual([1, expect.stringContaining(`next: npx marver drive allow ${room} --hands --again`)])
    expect(await rights(3)).toMatchObject({ allowed: false, hands: false })
    // the suite's other files decide on rooms of their own, in the same home
    expect(JSON.parse((await marver('allowed', '--json')).out).origins.filter((o: { origin: string }) => o.origin === room)).toEqual([{ origin: room, allowed: false, hands: false }])
  }, 60_000)

  it('a Vite restart: the command under way ends, and a page that says hello again is driven', async () => {
    const a = await page('browser')
    const run = marver('next')
    await until(() => a.sent().length)
    writeFileSync(join(root, '.env'), `MV_RESTART=${Date.now()}\n`)
    expect((await run).code).toBe(1)
    await until(async () => (await pages().catch(() => null))?.length === 0)
    await page('browser', { reply: ok() })
    expect((await marver('next')).out).toBe('slide 6 of 11 - deck/06-price, 140 ms\n')
  }, 60_000)

  it('no dev server: says to start it', async () => {
    await dev.stop()
    expect((await marver('state')).err).toContain('is not running in this repo - next: npx marver dev')
  }, 30_000)
})
