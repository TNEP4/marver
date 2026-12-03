import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { createHash, randomBytes } from 'node:crypto'
import { execFile, spawnSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import fs, { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { syncBuiltinESMExports } from 'node:module'
import { LocalStoreError, localStore, publishedStore, putFile, removeOrphans, serveFile, storedUsage, storeExpected, storeFile, touchFile, touchPut, verifyRef, type Limits, type Store } from '../src/server/files.ts'
import { pullInto } from '../src/server/sync.ts'
import { FILE_LIMITS, type FileRef } from '../src/shared/files.ts'

/**
 * The store generalised (plan specs/43 section 2, table row "Store"): the 0.42 write path against both stores; slots per
 * person and per canvas; reservations that live exactly as long as their body may; disk room beside every outstanding
 * upload; per-person bytes and files, the canvas's count and the minimum charge; a duplicate reserving disk only; two
 * processes against one limit; the scan's time at 5000 files; a live lock holder never robbed; the data dir itself (and
 * an ancestor) swapped under a write; and sync's pull (`storeExpected`) trusting nothing.
 */

const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`
const pngOf = (w: number, h: number, tail: Buffer = Buffer.alloc(0)) => {
  const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12); ihdr[16] = 8; ihdr[17] = 6
  const idat = deflateSync(Buffer.alloc(8)); const len = Buffer.alloc(4); len.writeUInt32BE(idat.length)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, len, Buffer.from('IDAT'), idat, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4), tail])
}
const PNG = pngOf(64, 48)
const md = (s: string, pad = 0) => Buffer.from(`# ${s}\n${'x'.repeat(pad)}\n`)
const KiB = 2 ** 10, MiB = 2 ** 20
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

// ---- a server in this process around the store's own route pieces; the test says which store and who ----------------

let base = ''           // the temp folder each test works in (the anchor's parent)
let store: Store
let server: Server | null = null, port = 0

async function start() {
  server = createServer(async (req, res) => {
    const m = /^\/__mv\/api\/files\/([a-z0-9-]+)\/(f-[0-9a-f]{64})$/.exec(req.url ?? '')
    if (!m) { res.statusCode = 404; return res.end('{}') }
    const key = String(req.headers['x-key'] ?? 'a'), exempt = req.headers['x-exempt'] === '1'
    if (req.method === 'GET') return serveFile(store, req, res, m[1], m[2], new URL(req.url!, 'http://x'))
    if (req.headers['x-mv-touch'] !== undefined) return touchPut(store, req, res, m[1], m[2], () => true)
    await putFile(store, req, res, m[1], m[2], { key, exempt })
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  port = (server!.address() as { port: number }).port
}

interface Answer { status: number; json: any; body: Buffer }
function parse(buf: Buffer): Answer | null {
  const at = buf.indexOf('\r\n\r\n')
  if (at < 0) return null
  const head = buf.subarray(0, at).toString('latin1').split('\r\n')
  const body = buf.subarray(at + 4)
  let json: any = null; try { json = JSON.parse(body.toString('utf8')) } catch { json = null }
  return { status: Number(head[0].split(' ')[1]), json, body }
}
function open(method: string, target: string, headers: Record<string, string | number> = {}): { sock: Socket; write(b: Buffer): void; answer: Promise<Answer> } {
  const sock = connect(port, '127.0.0.1')
  sock.write([`${method} ${target} HTTP/1.1`, `Host: localhost:${port}`, 'Connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n')
  const chunks: Buffer[] = []
  sock.on('data', (c) => chunks.push(c))
  const answer = new Promise<Answer>((resolve, reject) => {
    const done = () => { const a = parse(Buffer.concat(chunks)); a ? resolve(a) : reject(new Error('no answer')) }
    sock.on('end', done); sock.on('close', done); sock.on('error', () => { /* close follows */ })
  })
  void answer.catch(() => null)
  return { sock, write: (b) => { if (!sock.destroyed) sock.write(b) }, answer }
}
const url = (board: string, id: string) => `/__mv/api/files/${board}/${id}`
async function put(board: string, body: Buffer, key = 'a', extra: Record<string, string> = {}): Promise<Answer> {
  const o = open('PUT', url(board, idOf(body)), { 'content-length': body.length, 'x-key': key, 'x-mv-name': 'n.md', ...extra })
  o.write(body)
  return o.answer
}
/** an upload held open: its head and the first bytes sent, the rest when the test says */
function hold(board: string, body: Buffer, key = 'a') {
  const o = open('PUT', url(board, idOf(body)), { 'content-length': body.length, 'x-key': key, 'x-mv-name': 'n.md' })
  o.write(body.subarray(0, 4))
  return { ...o, finish: () => { o.write(body.subarray(4)); return o.answer } }
}

const withLimits = (s: Store, l: Partial<Limits>): Store => ({ ...s, limits: { ...s.limits, ...l } })
const resDir = () => join(store.dir, '.reserve')
const reservations = (): any[] => (existsSync(resDir()) ? readdirSync(resDir()).map((n) => JSON.parse(readFileSync(join(resDir(), n), 'utf8'))) : [])
async function until(fn: () => boolean, ms = 2000) { const by = Date.now() + ms; while (!fn() && Date.now() < by) await sleep(10); return fn() }

beforeAll(start)
afterAll(async () => { await new Promise((r) => server?.close(r)) })
beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mv-store-pub-')))
  mkdirSync(join(base, 'data'))
  store = publishedStore(join(base, 'data'))
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

// ---- both stores --------------------------------------------------------------------------------------------------

describe.each([
  ['local', () => { mkdirSync(join(base, 'repo', 'design', '.local'), { recursive: true }); return localStore(join(base, 'repo')) }],
  ['published', () => publishedStore(join(base, 'data'))],
] as const)('the 0.42 write path on the %s store', (kind, make) => {
  it('201 then 200 with the same ref; served whole; verifyRef and storeFile agree; nothing else in the folder', async () => {
    store = make()
    const a = await put('main', PNG)
    expect(a.status).toBe(201)
    expect(a.json).toEqual({ id: idOf(PNG), name: 'n.md.png', type: 'image/png', size: PNG.length, w: 64, h: 48 })
    const b = await put('main', PNG)
    expect(b.status).toBe(200)
    expect(b.json).toEqual(a.json)
    const got = await new Promise<Answer>((r) => { const o = open('GET', url('main', idOf(PNG))); void o.answer.then(r) })
    expect(got.body.equals(PNG)).toBe(true)
    expect(verifyRef(store, 'main', a.json, { hash: true })).toBe(true)
    const f = join(base, 'x.md'); writeFileSync(f, '# x\n')
    const r = await storeFile(store, 'main', f, 'x.md')
    expect(r).toMatchObject({ type: 'text/plain', size: 4 })
    const names = readdirSync(join(store.dir, 'main')).sort()
    const want = [`${idOf(PNG)}.json`, `${idOf(PNG)}.png`, `${r.id}.json`, `${r.id}.txt`]
    // a published store records who uploaded each blob; a local one never does
    expect(names).toEqual((kind === 'published' ? [...want, `${idOf(PNG)}.by.json`, `${r.id}.by.json`] : want).sort())
    expect(reservations()).toEqual([])
    // the limits are the store's: 413 past its max
    const big = Buffer.alloc(store.limits.max + 1, 0x61)
    const o = open('PUT', url('main', idOf(big)), { 'content-length': big.length, 'x-key': 'a' })
    expect((await o.answer).status).toBe(413)
  })
})

// ---- slots, reservations, quotas -----------------------------------------------------------------------------------

describe('slots: per person, per canvas, a queue in order, then 429', () => {
  it('two at once for one person while another person goes; the canvas cap holds the rest in order', async () => {
    store = withLimits(store, { uploads: 2, perCanvas: 3, queue: 2 })
    const a = [hold('main', md('a1', 100)), hold('main', md('a2', 100)), hold('main', md('a3', 100))]
    expect(await until(() => reservations().length === 2)).toBe(true)
    await sleep(100)
    // a's third waits; b goes past it
    expect(reservations().map((r) => r.key).sort()).toEqual(['a', 'a'])
    const b1 = hold('main', md('b1', 100), 'b')
    expect(await until(() => reservations().length === 3)).toBe(true)
    // the canvas holds three: b's second waits behind a's third (queue 2), a third waiter is 429
    const b2 = hold('main', md('b2', 100), 'b')
    await sleep(100)
    const over = await put('main', md('c1'), 'c')
    expect(over.status).toBe(429)
    expect(reservations()).toHaveLength(3)
    // a's first ends: the canvas has room, a's third (first in the queue, a has room again) goes
    expect((await a[0].finish()).status).toBe(201)
    expect(await until(() => reservations().filter((r) => r.key === 'a').length === 2 && reservations().length === 3)).toBe(true)
    for (const o of [a[1], a[2], b1, b2]) expect((await o.finish()).status).toBe(201)
    expect(reservations()).toEqual([])
  })
})

describe('reservations: disk, charge and count; each lives until its own deadline', () => {
  it('records { pid, at, until, key, disk, charge, count, proc, board, id }: until is the body deadline plus a minute; a duplicate reserves disk only', async () => {
    store = withLimits(store, { bodyMs: 5000 })
    const b = md('res', 100)
    const o = hold('main', b, 'a')
    expect(await until(() => reservations().length === 1)).toBe(true)
    const r = reservations()[0]
    expect(Object.keys(r).sort()).toEqual(['at', 'board', 'charge', 'count', 'disk', 'id', 'key', 'pid', 'proc', 'until'])
    expect(r).toMatchObject({ pid: process.pid, key: 'a', disk: b.length, charge: 16 * KiB, count: 1, board: 'main', id: idOf(b) })
    expect(r.proc).toMatch(/^[0-9a-f]{16}$/)
    expect(r.until - r.at).toBe(5000 + 60_000)
    expect((await o.finish()).status).toBe(201)
    const again = hold('main', b, 'b')
    expect(await until(() => reservations().length === 1)).toBe(true)
    expect(reservations()[0]).toMatchObject({ key: 'b', disk: b.length, charge: 0, count: 0 })
    expect((await again.finish()).status).toBe(200)
  })

  it('a live process\'s reservation past its own until is gone; one within it holds; a dead one never holds', async () => {
    store = withLimits(store, { canvas: 100 * KiB })
    mkdirSync(join(store.dir, '.reserve'), { recursive: true })
    const plant = (name: string, r: object) => writeFileSync(join(resDir(), name.repeat(24) + '.json'), JSON.stringify(r))
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid!
    const now = Date.now()
    plant('a', { pid: process.pid, at: now - 10_000, until: now - 1, key: 'x', disk: 1, charge: 90 * KiB, count: 1 })
    plant('b', { pid: dead, at: now, until: now + 600_000, key: 'x', disk: 1, charge: 90 * KiB, count: 1 })
    // both stale: room for this one
    expect((await put('main', md('fits'))).status).toBe(201)
    expect(reservations()).toEqual([])
    // a live one inside its until - held long past any fixed 90 s - still counts
    plant('c', { pid: process.pid, at: now - 200_000, until: now + 600_000, key: 'x', disk: 1, charge: 80 * KiB, count: 1 })
    const full = await put('main', md('no room'))
    expect(full.status).toBe(507)
    expect(full.json).toEqual({ error: "This canvas's storage is full", code: 'full' })
  })

  it('disk room (D5): the free bytes less every outstanding upload must leave 64 MB beside this one', async () => {
    let free = 100 * MiB
    store = { ...store, freeBytes: () => free }
    expect((await put('main', md('ok'))).status).toBe(201)
    mkdirSync(resDir(), { recursive: true })
    writeFileSync(join(resDir(), 'd'.repeat(24) + '.json'), JSON.stringify({ pid: process.pid, at: Date.now(), until: Date.now() + 60_000, key: 'x', disk: 36 * MiB, charge: 0, count: 0 }))
    const r = await put('main', md('no disk'))
    expect(r.status).toBe(507)
    expect(r.json.code).toBe('full')
    free = 200 * MiB
    expect((await put('main', md('no disk'))).status).toBe(201)
  })
})

describe('quotas: the canvas, the person, the count, the minimum charge (D9)', () => {
  it('a person\'s bytes, charged at least 16 KB a blob: 507 mine for them, others and the owner unbound by it', async () => {
    store = withLimits(store, { perPerson: 40 * KiB })
    expect((await put('main', md('a1'))).status).toBe(201)
    expect((await put('main', md('a2'))).status).toBe(201)
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 32 * KiB, count: 2 })
    const r = await put('main', md('a3'))
    expect(r.status).toBe(507)
    expect(r.json).toEqual({ error: 'You have used your space on this canvas', code: 'mine' })
    expect((await put('main', md('b1'), 'b')).status).toBe(201)
    expect((await put('main', md('o1'), 'owner', { 'x-exempt': '1' })).status).toBe(201)
    expect((await put('main', md('o2'), 'owner', { 'x-exempt': '1' })).status).toBe(201)
    expect((await put('main', md('o3'), 'owner', { 'x-exempt': '1' })).status).toBe(201)
    // a duplicate charges nothing: re-uploading their own, or the bytes someone else uploaded first - even at the limit
    expect((await put('main', md('a1'))).status).toBe(200)
    expect((await put('main', md('b1'))).status).toBe(200)
    expect(JSON.parse(readFileSync(join(store.dir, 'main', `${idOf(md('b1'))}.by.json`), 'utf8'))).toEqual({ first: 'b', keys: ['b', 'a'] })
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 32 * KiB, count: 2 })
    // the limit lowered below what they hold: a duplicate still goes (disk only), a new one does not
    store = withLimits(store, { perPerson: 20 * KiB })
    expect((await put('main', md('a2'))).status).toBe(200)
    expect((await put('main', md('a4'))).json).toMatchObject({ code: 'mine' })
    expect(storedUsage(store, 'b').mine).toEqual({ charge: 16 * KiB, count: 1 })
  })

  it('a person\'s file count, the canvas\'s count and the canvas\'s charge', async () => {
    store = withLimits(store, { perPersonFiles: 2, files: 4, canvas: 80 * KiB })
    expect((await put('main', md('a1'))).status).toBe(201)
    expect((await put('main', md('a2'))).status).toBe(201)
    expect((await put('main', md('a3'))).json).toMatchObject({ code: 'mine' })
    expect((await put('main', md('b1'), 'b')).status).toBe(201)
    expect((await put('other', md('b2'), 'b')).status).toBe(201)
    // five would pass the canvas's count (4); the charge (5 x 16 KB = 80 KB) would just fit
    expect((await put('other', md('c1'), 'c')).json).toMatchObject({ code: 'full' })
    store = withLimits(store, { files: 100, canvas: 70 * KiB })
    expect((await put('other', md('c1'), 'c')).json).toMatchObject({ code: 'full' })
    expect(storedUsage(store)).toMatchObject({ charge: 64 * KiB, count: 4 })
  })
})

// ---- two processes, one volume ---------------------------------------------------------------------------------------

const FILES_TS = join(import.meta.dirname, '..', 'src', 'server', 'files.ts')
const CHILD = 'const { publishedStore, storeFile } = await import(process.env.MV_FILES_TS); const s = publishedStore(process.env.MV_D); s.limits = { ...s.limits, ...JSON.parse(process.env.MV_L) }; try { console.log(JSON.stringify({ ok: await storeFile(s, "main", process.env.MV_P, "c.md", { key: process.env.MV_K }) })) } catch (e) { console.log(JSON.stringify({ error: e.message })) }'
function child(path: string, key: string, limits: Partial<Limits>): Promise<{ ok?: FileRef; error?: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD], { timeout: 30_000, env: { ...process.env, MV_FILES_TS: FILES_TS, MV_D: join(base, 'data'), MV_P: path, MV_K: key, MV_L: JSON.stringify(limits) } }, (err, stdout) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(stdout.trim().split('\n').pop()!)) } catch { reject(new Error(`child said: ${stdout}`)) }
    })
  })
}

describe('two processes against one limit', () => {
  it('a person\'s reservation in this process refuses their upload in another; released, it fits', async () => {
    const limits = { perPerson: 40 * KiB }
    store = withLimits(store, limits)
    const big = md('held', 20 * KiB)
    const o = hold('main', big, 'a')
    expect(await until(() => reservations().length === 1)).toBe(true)
    const f = join(base, 'c.md'); writeFileSync(f, md('child', 25 * KiB))
    expect(await child(f, 'a', limits)).toEqual({ error: 'You have used your space on this canvas' })
    // someone else is not bound by a's room
    expect((await child(f, 'b', limits)).ok).toMatchObject({ type: 'text/plain' })
    o.sock.destroy()
    expect(await until(() => reservations().length === 0)).toBe(true)
    const f2 = join(base, 'c2.md'); writeFileSync(f2, md('child two', 25 * KiB))
    expect((await child(f2, 'a', limits)).ok).toMatchObject({ type: 'text/plain' })
  }, 30_000)

  it('a person\'s turns (audit A): two streaming here leave them none in another process; someone else still goes', async () => {
    const limits = { uploads: 2 }
    store = withLimits(store, limits)
    const o = [hold('main', md('one', 100), 'a'), hold('main', md('two', 100), 'a')]
    expect(await until(() => reservations().length === 2)).toBe(true)
    const f = join(base, 'c.md'); writeFileSync(f, md('child'))
    expect(await child(f, 'a', limits)).toEqual({ error: 'too many uploads at once - try again' })
    expect((await child(f, 'b', limits)).ok).toMatchObject({ type: 'text/plain' })
    for (const x of o) expect((await x.finish()).status).toBe(201)
    const f2 = join(base, 'c2.md'); writeFileSync(f2, md('child two'))
    expect((await child(f2, 'a', limits)).ok).toMatchObject({ type: 'text/plain' })
  }, 30_000)

  it('another process\'s live reservations count against a person\'s turns and the canvas\'s (audit A)', async () => {
    store = withLimits(store, { uploads: 2, perCanvas: 3 })
    mkdirSync(resDir(), { recursive: true })
    const now = Date.now()
    const plant = (n: string, key: string) => writeFileSync(join(resDir(), n.repeat(24) + '.json'), JSON.stringify({ pid: process.pid, at: now, until: now + 600_000, key, disk: 1, charge: 0, count: 0, proc: 'f'.repeat(16) }))
    plant('a', 'a'); plant('b', 'a')
    const over = await put('main', md('third for a'), 'a')
    expect(over.status).toBe(429)
    expect(over.json).toEqual({ error: 'too many uploads at once - try again' })
    // the canvas: two elsewhere and this one make three
    expect((await put('main', md('one for c'), 'c')).status).toBe(201)
    plant('c', 'x')
    expect((await put('main', md('two for c'), 'c')).status).toBe(429)
    // the other process done: every turn back
    rmSync(resDir(), { recursive: true })
    expect((await put('main', md('third for a'), 'a')).status).toBe(201)
    expect((await put('main', md('two for c'), 'c')).status).toBe(201)
  })
})

// ---- the scan's time ---------------------------------------------------------------------------------------------------

describe('accounting is a scan under the lock (r2 #22)', () => {
  it('reads 5000 sidecars and their records within the budget', () => {
    for (let b = 0; b < 10; b++) {
      const d = join(store.dir, `board-${b}`); mkdirSync(d, { recursive: true })
      for (let i = 0; i < 500; i++) {
        const id = `f-${createHash('sha256').update(`${b}/${i}`).digest('hex')}`
        writeFileSync(join(d, `${id}.json`), JSON.stringify({ type: 'text/plain', size: 1000 + i }))
        writeFileSync(join(d, `${id}.by.json`), JSON.stringify({ first: i % 2 ? 'a' : 'b', keys: ['a', 'b'] }))
      }
    }
    // the first scan of a process reads every file; each later one lists the boards and lstats the records
    const t0 = performance.now()
    expect(storedUsage(store, 'a')).toMatchObject({ count: 5000, charge: 5000 * 16 * KiB, mine: { count: 2500 } })
    const cold = performance.now() - t0
    const times: number[] = []
    for (let k = 0; k < 5; k++) { const t1 = performance.now(); const u = storedUsage(store, 'a'); times.push(performance.now() - t1); expect(u).toMatchObject({ count: 5000, mine: { count: 2500 } }) }
    const median = times.sort((x, y) => x - y)[2]
    console.log(`  the scan at 5000 files: first ${cold.toFixed(1)} ms, then median ${median.toFixed(1)} ms (budget 150 ms)`)
    expect(median).toBeLessThan(150)
    // what another process changed on disk is what the next scan says: a record replaced (its first changed by a
    // remove and a re-upload), a blob removed, one added
    const d0 = join(store.dir, 'board-0')
    const id0 = `f-${createHash('sha256').update('0/0').digest('hex')}`, id1 = `f-${createHash('sha256').update('0/1').digest('hex')}`
    rmSync(join(d0, `${id0}.by.json`)); writeFileSync(join(d0, `${id0}.by.json`), JSON.stringify({ first: 'a', keys: ['a'] }))
    rmSync(join(d0, `${id1}.json`))
    const extra = `f-${createHash('sha256').update('extra').digest('hex')}`
    writeFileSync(join(d0, `${extra}.json`), JSON.stringify({ type: 'text/plain', size: 32 * KiB })); writeFileSync(join(d0, `${extra}.by.json`), JSON.stringify({ first: 'a', keys: ['a'] }))
    expect(storedUsage(store, 'a')).toMatchObject({ count: 5000, charge: 4999 * 16 * KiB + 32 * KiB, mine: { count: 2500 - 1 + 1 + 1 } })
  })
})

// ---- locks, touches, anchors -----------------------------------------------------------------------------------------

describe('locks and touches', () => {
  it('a live holder is never robbed (503 after the wait); a dead holder\'s lock is taken at once', async () => {
    mkdirSync(store.dir, { recursive: true })
    const lock = join(store.dir, '.lock')
    writeFileSync(lock, `${randomBytes(12).toString('hex')} ${process.pid}`)
    const t = (Date.now() - 20_000) / 1000; utimesSync(lock, t, t)
    const t0 = Date.now()
    const busy = await put('main', md('busy'))
    expect(busy.status).toBe(503)
    expect(Date.now() - t0).toBeGreaterThan(4000)
    expect(existsSync(lock)).toBe(true)
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid!
    writeFileSync(lock, `${randomBytes(12).toString('hex')} ${dead}`)
    expect((await put('main', md('busy'))).status).toBe(201)
    expect(existsSync(lock)).toBe(false)
  }, 20_000)

  it('a PUT of a stored blob and a touch PUT both set its clock; a touch of nothing is 404', async () => {
    const b = md('clock')
    expect((await put('main', b)).status).toBe(201)
    const p = join(store.dir, 'main', `${idOf(b)}.txt`)
    const old = (Date.now() - 6 * 86_400_000) / 1000
    utimesSync(p, old, old)
    expect((await put('main', b, 'b')).status).toBe(200)
    expect(Date.now() - statSync(p).mtimeMs).toBeLessThan(60_000)
    utimesSync(p, old, old)
    const t = await new Promise<Answer>((r) => { const o = open('PUT', url('main', idOf(b)), { 'x-mv-touch': '1', 'content-length': 0, 'x-mv-name': 'c.md' }); void o.answer.then(r) })
    expect(t.status).toBe(200)
    expect(t.json).toEqual({ id: idOf(b), name: 'c.md', type: 'text/plain', size: b.length })
    expect(Date.now() - statSync(p).mtimeMs).toBeLessThan(60_000)
    const none = await new Promise<Answer>((r) => { const o = open('PUT', url('main', idOf(md('none'))), { 'x-mv-touch': '1', 'content-length': 0 }); void o.answer.then(r) })
    expect(none.status).toBe(404)
  })
})

describe('the anchor swapped under a write (r1 #17)', () => {
  for (const what of ['the data dir', 'an ancestor of the data dir'] as const) {
    it(`${what} swapped for a link while the body streams: 409, nothing outside, no bytes left`, async () => {
      // the anchor two levels down, so an ancestor can be swapped too
      const parent = join(base, 'vol'), dataDir = join(parent, 'data')
      mkdirSync(dataDir, { recursive: true })
      store = publishedStore(dataDir)
      const outside = join(base, 'outside')
      mkdirSync(join(outside, 'data', 'files', 'main'), { recursive: true })
      const b = md('swap', 4000)
      const o = hold('main', b)
      expect(await until(() => reservations().length === 1)).toBe(true)
      if (what === 'the data dir') { renameSync(dataDir, join(parent, 'moved')); symlinkSync(join(outside, 'data'), dataDir) }
      else { renameSync(parent, join(base, 'moved')); symlinkSync(outside, parent) }
      const a = await o.finish()
      expect(a.status).toBe(409)
      expect(readdirSync(join(outside, 'data', 'files', 'main'))).toEqual([])
      // the real folder (moved away) keeps no bytes: the temp emptied and removed
      const moved = what === 'the data dir' ? join(parent, 'moved', 'files', 'main') : join(base, 'moved', 'data', 'files', 'main')
      const left = readdirSync(moved)
      for (const f of left) expect(statSync(join(moved, f)).size).toBe(0)
      expect(left.filter((f) => !f.endsWith('.part'))).toEqual([])
    })
  }
})

// ---- sync's pull ---------------------------------------------------------------------------------------------------

describe('storeExpected: a pulled blob is committed only if it is exactly its ref (D11)', () => {
  const chunks = (b: Buffer, n = 3): AsyncIterable<Uint8Array> => ({ async *[Symbol.asyncIterator]() { const step = Math.ceil(b.length / n); for (let i = 0; i < b.length; i += step) yield b.subarray(i, i + step) } })
  const ref = (b: Buffer, o: Partial<FileRef> = {}): FileRef => ({ id: idOf(b), name: 'pulled.png', type: 'image/png', size: b.length, w: 64, h: 48, ...o })
  const left = () => { const d = join(base, 'repo', 'design', '.local', 'files', 'main'); return existsSync(d) ? readdirSync(d) : [] }
  beforeEach(() => { mkdirSync(join(base, 'repo', 'design', '.local'), { recursive: true }) })

  it('commits the right bytes, from an iterable or a web stream, as the ref says', async () => {
    const local = localStore(join(base, 'repo'))
    expect(await storeExpected(local, 'main', ref(PNG), chunks(PNG))).toEqual(ref(PNG))
    expect(verifyRef(local, 'main', ref(PNG), { hash: true })).toBe(true)
    const b = md('stream')
    const web = new ReadableStream<Uint8Array>({ start(c) { c.enqueue(new Uint8Array(b)); c.close() } })
    expect(await storeExpected(local, 'main', { id: idOf(b), name: 's.md', type: 'text/plain', size: b.length }, web)).toMatchObject({ type: 'text/plain' })
  })

  it('refuses a wrong hash, a wrong type or size, an oversize body, a short one and a slow one - leaving nothing', async () => {
    const local = localStore(join(base, 'repo'))
    const other = pngOf(64, 48, Buffer.from('tail'))
    await expect(storeExpected(local, 'main', ref(PNG, { size: other.length }), chunks(other))).rejects.toThrow(/does not match/)
    await expect(storeExpected(local, 'main', ref(PNG, { w: 65 }), chunks(PNG))).rejects.toThrow(/not what its reference says/)
    const text = md('a png?')
    const textRef: FileRef = { id: idOf(text), name: 'x.md', type: 'text/plain', size: text.length }
    await expect(storeExpected(local, 'main', textRef, chunks(Buffer.concat([text, Buffer.from('more')])))).rejects.toThrow(/larger than its reference/)
    await expect(storeExpected(local, 'main', { ...ref(text), name: 'x.gif', type: 'image/gif', size: text.length }, chunks(text))).rejects.toThrow(/not what its reference says|not one a canvas takes/)
    await expect(storeExpected(local, 'main', ref(PNG), chunks(PNG.subarray(0, 20)))).rejects.toThrow(/did not arrive whole/)
    const slow: AsyncIterable<Uint8Array> = { async *[Symbol.asyncIterator]() { yield PNG.subarray(0, 10); await sleep(500); yield PNG.subarray(10) } }
    const t0 = Date.now()
    await expect(storeExpected(local, 'main', ref(PNG), slow, { ms: 100 })).rejects.toThrow(/too long/)
    expect(Date.now() - t0).toBeLessThan(400)
    const huge = { ...ref(PNG), size: local.limits.max + 1 }
    await expect(storeExpected(local, 'main', huge, chunks(PNG))).rejects.toThrow(/Over 25 MB/)
    expect(left()).toEqual([])
  })

  /** a source that hands out `b` in pieces, holding before the last one until `go()`; what it was asked is recorded */
  function gated(b: Buffer) {
    let open!: () => void
    const gate = new Promise<void>((r) => { open = r })
    const seen = { reads: 0, stopped: false }
    const half = Math.ceil(b.length / 2)
    const src: AsyncIterable<Uint8Array> = { [Symbol.asyncIterator]: () => ({
      async next() {
        seen.reads++
        if (seen.reads === 1) return { done: false, value: b.subarray(0, half) }
        if (seen.reads === 2) { await gate; return { done: false, value: b.subarray(half) } }
        return { done: true, value: undefined }
      },
      async return() { seen.stopped = true; return { done: true, value: undefined } },
    }) }
    return { src, seen, go: open }
  }
  const resOf = (s: Store) => { const d = join(s.dir, '.reserve'); return existsSync(d) ? readdirSync(d).map((n) => JSON.parse(readFileSync(join(d, n), 'utf8'))) : [] }

  it('takes its turn and its reservation first (disk = ref.size), then streams into an exclusive temp; all released after (r1 #12)', async () => {
    const local = localStore(join(base, 'repo'))
    const g = gated(PNG)
    const pull = storeExpected(local, 'main', ref(PNG), g.src)
    expect(await until(() => g.seen.reads === 2)).toBe(true)
    // mid-body: one reservation of the ref's size, the first half already on disk in a temp - no whole-file buffer
    expect(resOf(local)).toMatchObject([{ disk: PNG.length, key: 'local' }])
    const temps = left().filter((f) => f.endsWith('.part'))
    expect(temps).toHaveLength(1)
    expect(statSync(join(local.dir, 'main', temps[0])).size).toBe(Math.ceil(PNG.length / 2))
    g.go()
    expect(await pull).toEqual(ref(PNG))
    expect(resOf(local)).toEqual([])
    expect(left().filter((f) => f.endsWith('.part'))).toEqual([])
    expect(verifyRef(local, 'main', ref(PNG), { hash: true })).toBe(true)
  })

  it('a store that cannot take it refuses before a byte is read - as the store\'s own failure, which sync retries, never quarantines (r1 #12)', async () => {
    const local = withLimits(localStore(join(base, 'repo')), { canvas: 10 })
    const g = gated(PNG)
    const e = await storeExpected(local, 'main', ref(PNG), g.src).catch((x) => x)
    expect(e).toBeInstanceOf(LocalStoreError)
    expect(e.message).toMatch(/storage is full/)
    expect(g.seen.reads).toBe(0)
    expect(resOf(local)).toEqual([])
    expect(left()).toEqual([])
    // sync's pull reads it as "could not be kept here" (tried again later), not "mismatch"
    await expect(pullInto(local, 'main', ref(PNG), new Response(new Uint8Array(PNG)))).rejects.toThrow(/could not be kept here/)
    // a mismatch mid-body releases the reservation and the temp, the source stopped
    const ok = localStore(join(base, 'repo'))
    const other = pngOf(64, 48, Buffer.from('tail'))
    const g2 = gated(other)
    g2.go()
    await expect(storeExpected(ok, 'main', ref(PNG, { size: other.length }), g2.src)).rejects.toThrow(/does not match/)
    expect(resOf(ok)).toEqual([])
    expect(left()).toEqual([])
    const g3 = gated(Buffer.concat([PNG, PNG]))
    g3.go()
    await expect(storeExpected(ok, 'main', ref(PNG), g3.src)).rejects.toThrow(/larger than its reference/)
    expect(g3.seen.stopped).toBe(true)
    expect(resOf(ok)).toEqual([])
    expect(left()).toEqual([])
  })
})

// ---- a duplicate upload and the orphan sweep (audit D) -----------------------------------------------------------------

describe('a duplicate upload whose blob goes while its body streams (audit D)', () => {
  const DAY = 86_400_000
  const age = (board: string, b: Buffer) => {
    const t = (Date.now() - 8 * DAY) / 1000
    for (const f of [`${idOf(b)}.json`, `${idOf(b)}.by.json`, `${idOf(b)}.txt`]) utimesSync(join(store.dir, board, f), t, t)
  }
  const blobsOn = (board: string) => readdirSync(join(store.dir, board)).filter((f) => !f.endsWith('.lock')).sort()

  it('the orphan sweep leaves a blob an upload is streaming a copy of: the upload stays a duplicate, charged nothing', async () => {
    store = withLimits(store, { perPerson: 16 * KiB })
    const x = md('old and unnamed')
    expect((await put('main', x, 'b')).status).toBe(201)
    age('main', x)
    // a is at their limit; x is someone else's, so its copy charges a nothing
    expect((await put('main', md('a1'), 'a')).status).toBe(201)
    const o = hold('main', x, 'a')
    expect(await until(() => reservations().length === 1)).toBe(true)
    expect(reservations()[0]).toMatchObject({ charge: 0, count: 0 })
    expect(await removeOrphans(store, () => new Set())).toEqual([])
    expect((await o.finish()).status).toBe(200)
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 16 * KiB, count: 1 })
    // released (and its clock, refreshed by that 200, old again), the next sweep takes it
    age('main', x)
    expect(await removeOrphans(store, () => new Set([idOf(md('a1'))]))).toEqual([idOf(x)])
  })

  it('gone anyway (a sweep that does not know the upload, a hand): the commit charges it under the store lock - 507 mine or full, nothing placed', async () => {
    store = withLimits(store, { perPerson: 16 * KiB, canvas: 48 * KiB })
    const x = md('old and unnamed'), y = md('another')
    // the canvas full: 3 x 16 KB of 48
    expect((await put('main', x, 'b')).status).toBe(201)
    expect((await put('main', y, 'd')).status).toBe(201)
    expect((await put('main', md('a1'), 'a')).status).toBe(201)
    const drop = (b: Buffer) => { for (const f of [`${idOf(b)}.json`, `${idOf(b)}.by.json`, `${idOf(b)}.txt`]) rmSync(join(store.dir, 'main', f)) }
    // a, at their limit, re-uploads x; x goes mid-body: placing it new would be a's second 16 KB
    const o = hold('main', x, 'a')
    expect(await until(() => reservations().length === 1)).toBe(true)
    drop(x)
    const r = await o.finish()
    expect(r.status).toBe(507)
    expect(r.json).toEqual({ error: 'You have used your space on this canvas', code: 'mine' })
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 16 * KiB, count: 1 })
    // e (room of their own) re-uploads y; y goes, and others take the canvas's room it left meanwhile
    const ow = hold('main', y, 'e')
    expect(await until(() => reservations().length === 1)).toBe(true)
    drop(y)
    expect((await put('main', md('c1'), 'c')).status).toBe(201)
    expect((await put('main', md('c2'), 'f')).status).toBe(201)
    const r2 = await ow.finish()
    expect(r2.status).toBe(507)
    expect(r2.json).toMatchObject({ code: 'full' })
    expect(blobsOn('main').some((f) => f.startsWith(idOf(x)) || f.startsWith(idOf(y)))).toBe(false)
    expect(storedUsage(store)).toMatchObject({ charge: 48 * KiB, count: 3 })
    expect(reservations()).toEqual([])
    // with room, gone anyway is simply new: 201
    store = withLimits(store, { perPerson: 64 * KiB, canvas: 128 * KiB })
    expect((await put('main', x, 'b')).status).toBe(201)
    const again = hold('main', x, 'a')
    expect(await until(() => reservations().length === 1)).toBe(true)
    drop(x)
    expect((await again.finish()).status).toBe(201)
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 32 * KiB, count: 2 })
  })
})

describe('bytes lost under a sidecar that stays (security verification r1)', () => {
  it('a re-upload at capacity repairs them: 201, charged nothing more - the sidecar was still counted', async () => {
    store = withLimits(store, { perPerson: 16 * KiB, canvas: 32 * KiB })
    const x = md('lost bytes'), y = md('the other')
    expect((await put('main', x, 'a')).status).toBe(201)
    expect((await put('main', y, 'b')).status).toBe(201)
    expect(storedUsage(store)).toMatchObject({ charge: 32 * KiB, count: 2 })
    // the bytes go, the sidecar and the uploader record stay: still counted, still a's
    rmSync(join(store.dir, 'main', `${idOf(x)}.txt`))
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 16 * KiB, count: 1 })
    const r = await put('main', x, 'a')
    expect(r.status).toBe(201)
    expect(storedUsage(store)).toMatchObject({ charge: 32 * KiB, count: 2 })
    expect(storedUsage(store, 'a').mine).toEqual({ charge: 16 * KiB, count: 1 })
  })
})

// ---- reads through the held chain (audit E) ----------------------------------------------------------------------------

describe.each([
  ['local', () => { mkdirSync(join(base, 'repo', 'design', '.local'), { recursive: true }); return localStore(join(base, 'repo')) }],
  ['published', () => publishedStore(join(base, 'data'))],
] as const)('a read of the %s store never leaves it (audit E)', (_kind, make) => {
  /** node:fs's `name` wrapped so that, around its first call on a path that `match`es, `before` and `after` run - a swap
   *  landing between the store's checks and its open (files.ts imports node:fs by name, so the builtin's ESM bindings are
   *  synced to the wrapper, then back) */
  async function around<T>(name: 'lstatSync' | 'openSync', match: (p: string) => boolean, before: () => void, after: (() => void) | null, fn: () => T | Promise<T>): Promise<T> {
    const orig = (fs as any)[name]
    let fired = false
    ;(fs as any)[name] = function (this: unknown, p: unknown, ...rest: unknown[]) {
      if (fired || typeof p !== 'string' || !match(p)) return orig.call(this, p, ...rest)
      fired = true
      before()
      try { return orig.call(this, p, ...rest) } finally { after?.() }
    }
    syncBuiltinESMExports()
    try { return await fn() } finally { (fs as any)[name] = orig; syncBuiltinESMExports() }
  }
  const inside = md('inside', 64), outsideBytes = Buffer.from(inside.toString().replace('inside', 'OUTSDE'))
  /** the anchor's twin outside: the same folders and names, its own bytes of the same size */
  function twin(id: string, bytes: Buffer): string {
    const out = join(base, 'outside'), d = join(out, ...store.parts, 'main')
    mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `${id}.json`), JSON.stringify({ type: 'text/plain', size: bytes.length }))
    writeFileSync(join(d, `${id}.txt`), bytes)
    const t = (Date.now() - 2 * 86_400_000) / 1000
    utimesSync(join(d, `${id}.txt`), t, t)
    return out
  }
  const swap = (out: string) => { renameSync(store.anchor, join(base, 'moved')); symlinkSync(out, store.anchor) }
  const back = () => { rmSync(store.anchor); renameSync(join(base, 'moved'), store.anchor) }
  const get = (id: string) => new Promise<Answer>((r) => { const o = open('GET', url('main', id)); void o.answer.then(r) })

  for (const how of ['swapped', 'swapped and swapped back'] as const) {
    it(`the anchor ${how} around the blob's open: the serve answers 404, never the outside bytes; the touch touches nothing outside`, async () => {
      store = make()
      expect(outsideBytes.length).toBe(inside.length)
      expect((await put('main', inside)).status).toBe(201)
      const id = idOf(inside), out = twin(id, outsideBytes)
      const blob = (p: string) => p.endsWith(`${id}.txt`)
      const g = await around('openSync', blob, () => swap(out), how === 'swapped' ? null : back, () => get(id))
      expect(g.body.includes(Buffer.from('OUTSDE'))).toBe(false)
      expect(g.status).toBe(404)
      if (how === 'swapped') back()
      // the store is whole again: served as stored
      expect((await get(id)).body.equals(inside)).toBe(true)
      const before = statSync(join(out, ...store.parts, 'main', `${id}.txt`)).mtimeMs
      await expect(around('openSync', blob, () => swap(out), how === 'swapped' ? null : back, () => touchFile(store, 'main', id))).rejects.toMatchObject({ status: 503 })
      if (how === 'swapped') back()
      expect(statSync(join(out, ...store.parts, 'main', `${id}.txt`)).mtimeMs).toBe(before)
    })
  }

  it('verifyRef never vouches for a blob that is only outside: the anchor swapped before its sidecar is looked at', async () => {
    store = make()
    expect((await put('main', inside)).status).toBe(201)
    // the bytes outside are whole and hash right, but this store never stored them
    const only = md('only outside'), id = idOf(only), out = twin(id, only)
    const ref: FileRef = { id, name: 'o.md', type: 'text/plain', size: only.length }
    expect(verifyRef(store, 'main', ref, { hash: true })).toBe(false)
    const ok = await around('lstatSync', (p) => p.endsWith(`${id}.json`) && !lstatSync(store.anchor).isSymbolicLink(), () => swap(out), null, () => verifyRef(store, 'main', ref, { hash: true }))
    back()
    expect(ok).toBe(false)
  })
})
