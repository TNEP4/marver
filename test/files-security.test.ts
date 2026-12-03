import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { createHash } from 'node:crypto'
import { execFile, execFileSync, spawnSync } from 'node:child_process'
import { deflateSync } from 'node:zlib'
import { existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apiMiddleware } from '../src/server/api.ts'
import { checkMessageFiles, filesRoute, localStore, storeFile, sweepFileTemps, verifyRef } from '../src/server/files.ts'
import type { CommentEvent } from '../src/shared/events.ts'
import type { FileRef } from '../src/shared/files.ts'

/**
 * The local file store against what a hostile page, a planted link or a crafted file can do (0.42, plan
 * specs/42-files-build-plan.md section 9 "Security"; spec 41 section 6): traversal sent RAW on a socket (a URL object
 * would fold it first) through the real dev API, symlinked and dangling directories and planted links - nothing made
 * or read outside `design/.local/files/<board>` -, polyglots served as what they are sniffed to be, never inline as a
 * page, executables and unsized or huge pictures refused, two processes near the quota, a long upload, an abort, the
 * comment-write checks and per-board scoping.
 */

// ---- bytes ----------------------------------------------------------------------------------------------------------

const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`
const pngOf = (w: number, h: number, tail: Buffer = Buffer.alloc(0)) => {
  const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12); ihdr[16] = 8; ihdr[17] = 6
  const idat = deflateSync(Buffer.alloc(8)); const len = Buffer.alloc(4); len.writeUInt32BE(idat.length)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, len, Buffer.from('IDAT'), idat, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4), tail])
}
const seg = (marker: number, data: Buffer) => { const h = Buffer.from([0xff, marker, 0, 0]); h.writeUInt16BE(data.length + 2, 2); return Buffer.concat([h, data]) }
const sof = (w: number, h: number) => { const d = Buffer.alloc(15); d[0] = 8; d.writeUInt16BE(h, 1); d.writeUInt16BE(w, 3); d[5] = 3; return seg(0xc0, d) }
const JFIF = seg(0xe0, Buffer.from('JFIF\0\x01\x01\0\0\x01\0\x01\0\0', 'latin1'))
const jpegOf = (w: number, h: number) => Buffer.concat([Buffer.from([0xff, 0xd8]), JFIF, sof(w, h), seg(0xda, Buffer.alloc(10)), Buffer.alloc(64, 0x11), Buffer.from([0xff, 0xd9])])
const PNG = pngOf(64, 48)

// ---- two servers in this process: the real dev API, and filesRoute alone (for its options) -----------------------

let root = '', out = ''
let api: Server | null = null, bare: Server | null = null
let apiPort = 0, barePort = 0

async function listen(s: Server): Promise<number> { await new Promise<void>((r) => s.listen(0, '127.0.0.1', r)); return (s.address() as { port: number }).port }

interface Answer { status: number; headers: Record<string, string>; body: Buffer; json: any }
function parse(buf: Buffer): Answer | null {
  const at = buf.indexOf('\r\n\r\n')
  if (at < 0) return null
  const head = buf.subarray(0, at).toString('latin1').split('\r\n')
  const headers: Record<string, string> = {}
  for (const l of head.slice(1)) { const i = l.indexOf(':'); headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim() }
  const body = buf.subarray(at + 4)
  let json: any = null; try { json = JSON.parse(body.toString('utf8')) } catch { json = null }
  return { status: Number(head[0].split(' ')[1]), headers, body, json }
}
type Headers = Record<string, string | number>
/** A request written raw: the target goes on the wire exactly as given. */
function open(port: number, method: string, target: string, headers: Headers = {}): { sock: Socket; write(b: Buffer | string): void; answer: Promise<Answer> } {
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
const owner = (port: number) => ({ cookie: 'mv_c=tok', 'x-mv-c': 'tok', origin: `http://localhost:${port}` })
async function req(port: number, method: string, target: string, headers: Headers = {}, body?: Buffer | string): Promise<Answer> {
  const b = typeof body === 'string' ? Buffer.from(body) : body
  const o = open(port, method, target, b ? { 'content-length': b.length, ...headers } : headers)
  if (b) o.write(b)
  return o.answer
}
const target = (board: string, id: string, q = '') => `/__mv/api/files/${board}/${id}${q}`
/** PUT through the real dev API */
const put = (board: string, body: Buffer, name = 'a.png', port = apiPort) => req(port, 'PUT', target(board, idOf(body)), { ...owner(port), 'x-mv-name': encodeURIComponent(name) }, body)
const get = (board: string, id: string, extra: Headers = {}, port = apiPort) => req(port, 'GET', target(board, id), { ...owner(port), 'sec-fetch-site': 'same-origin', ...extra })
const comments = (board: string, events: unknown[]) => req(apiPort, 'POST', `/__mv/api/comments/${board}`, { ...owner(apiPort), 'content-type': 'application/json' }, JSON.stringify({ events }))

const store = (board: string) => join(root, 'design', '.local', 'files', board)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** every path under a folder, links listed (never followed) */
const tree = (dir: string): string[] => {
  if (!existsSync(dir)) return []
  const outp: string[] = []
  const walk = (d: string, rel: string) => { for (const e of readdirSync(d, { withFileTypes: true })) { outp.push(rel + e.name); if (e.isDirectory()) walk(join(d, e.name), rel + e.name + '/') } }
  walk(dir, '')
  return outp.sort()
}
const reservations = () => { const d = join(root, 'design', '.local', 'files', '.reserve'); return existsSync(d) ? readdirSync(d) : [] }

let n = 0
const eid = (p: string) => `${p}-${Date.now().toString(36)}-${++n}`
const create = (files: unknown, body?: string, extra: Record<string, unknown> = {}): any => ({ id: eid('e'), ts: Date.now(), type: 'create', commentId: eid('c'), frame: 'spec/alpha', ...(body !== undefined ? { body } : {}), files, ...extra })

beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-sec-')))
  const mw = apiMiddleware(root, {})
  api = createServer((rq, rs) => { void mw(rq as any, rs as any, () => { rs.statusCode = 404; rs.end('{}') }) })
  apiPort = await listen(api)
  bare = createServer(async (rq, rs) => {
    const url = new URL(rq.url ?? '/', 'http://x')
    const path = url.pathname.slice('/__mv/api/'.length)
    if (path.startsWith('files/') && await filesRoute(localStore(root), rq, rs, path, url, {})) return
    rs.statusCode = 404; rs.end('{}')
  })
  barePort = await listen(bare)
})
afterAll(async () => {
  await new Promise((r) => api?.close(r)); await new Promise((r) => bare?.close(r))
  rmSync(root, { recursive: true, force: true })
})
// one project for the whole file (the API middleware is made once); each test starts its store and the outside empty
beforeEach(() => {
  rmSync(join(root, 'design'), { recursive: true, force: true })
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ email: 'nic@local', name: 'Nic' }))
  out = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-outside-')))
})
afterEach(() => { rmSync(out, { recursive: true, force: true }) })

describe('the request target, raw (before URL normalisation)', () => {
  const ID = idOf(PNG)
  const traversal = [
    `/__mv/api/files/main/../main/${ID}`,
    `/__mv/api/files/x/../main/${ID}`,
    `/__mv/api/files/x/%2e%2e/main/${ID}`,
    `/__mv/api/files/x/%2E%2e/main/${ID}`,
    `/__mv/api/files/x/.%2e/main/${ID}`,
    `/__mv/api/files/main%2f..%2fx/${ID}`,
    `/__mv/api/files/main%2F..%2Fx/${ID}`,
    `/__mv/api/files/main%5c..%5cx/${ID}`,
    `/__mv/api/files/main%5C..%5Cx/${ID}`,
    `/__mv/api/files/main\\..\\x/${ID}`,
    `/__mv/api/files/x\\..\\main/${ID}`,
    `/__mv/api/files/main%252f..%252fx/${ID}`,
    `/__mv/api/files/main/%252e%252e%252f${ID}`,
    `/__mv/api/x/../files/main/${ID}`,
    `/x/../__mv/api/files/main/${ID}`,
    `/__mv/api/files/main/${ID}/..`,
    `/__mv/api/files/main/${ID}/x`,
    `/__mv/api/files//main/${ID}`,
    `/__mv/api/files/main/${ID}%00`,
    `/__mv/api/files/main/${ID}#frag`,
    `/__mv/api/files/%6dain/${ID}%`,
    `http://localhost/__mv/api/files/main/${ID}`,
  ]
  const offGrammar = [
    ['Main', ID], ['-main', ID], ['a'.repeat(65), ID], ['ma_in', ID], ['main.', ID], ['.local', ID], ['%20main', ID],
    ['main', ID.slice(0, -1)], ['main', ID + '0'], ['main', ID.toUpperCase()], ['main', 'f-' + 'g' + ID.slice(3)], ['main', 'f_' + ID.slice(2)], ['main', ID + '.png'],
  ]

  it('every traversal, encoded either way, either separator, double-encoded, or folded from elsewhere is 400 - GET and PUT', async () => {
    for (const t of traversal) {
      for (const method of ['GET', 'PUT'] as const) {
        const a = await req(apiPort, method, t, { ...owner(apiPort), 'sec-fetch-site': 'same-origin' }, method === 'PUT' ? PNG : undefined)
        expect([t, method, a.status]).toEqual([t, method, 400])
        expect(a.headers['cache-control']).toBe('private, no-store')
      }
    }
    expect(tree(join(root, 'design'))).toEqual(['.local', '.local/profile.json'])
    expect(tree(out)).toEqual([])
  })

  it('a board or an id one character off its grammar is 400; a 64-character board is a board', async () => {
    for (const [b, i] of offGrammar) {
      expect([b, i, (await req(apiPort, 'GET', target(b, i), { ...owner(apiPort), 'sec-fetch-site': 'same-origin' })).status]).toEqual([b, i, 400])
      expect([b, i, (await req(apiPort, 'PUT', target(b, i), owner(apiPort), PNG)).status]).toEqual([b, i, 400])
    }
    expect((await get('a'.repeat(64), ID)).status).toBe(404)
    expect((await put('a'.repeat(64), PNG)).status).toBe(201)
    // the board segment encoded (decoded once, then its grammar): the same board
    expect((await req(apiPort, 'GET', target('%61'.repeat(64), ID), { ...owner(apiPort), 'sec-fetch-site': 'same-origin' })).status).toBe(200)
  })
})

describe('links: nothing is made or read outside design/.local/files/<board>', () => {
  const secret = () => { writeFileSync(join(out, 'secret.png'), PNG); writeFileSync(join(out, `${idOf(PNG)}.png`), PNG); writeFileSync(join(out, `${idOf(PNG)}.json`), JSON.stringify({ type: 'image/png', size: PNG.length, w: 64, h: 48 })) }
  const before = () => tree(out)

  it('a symlinked design/.local, live or dangling: refused, nothing made through it', async () => {
    rmSync(join(root, 'design', '.local'), { recursive: true })
    symlinkSync(out, join(root, 'design', '.local'))
    secret()
    mkdirSync(join(out, 'files', 'main'), { recursive: true })
    writeFileSync(join(out, 'files', 'main', `${idOf(PNG)}.png`), PNG)
    writeFileSync(join(out, 'files', 'main', `${idOf(PNG)}.json`), JSON.stringify({ type: 'image/png', size: PNG.length, w: 64, h: 48 }))
    const was = before()
    expect((await put('main', PNG)).status).toBe(422)
    expect((await get('main', idOf(PNG))).status).toBe(404)
    expect(verifyRef(localStore(root), 'main', { id: idOf(PNG), name: 'a.png', type: 'image/png', size: PNG.length, w: 64, h: 48 })).toBe(false)
    await expect(storeFile(localStore(root), 'main', join(out, 'secret.png'), 'a.png')).rejects.toThrow(/real directory/)
    expect(before()).toEqual(was)
    rmSync(join(root, 'design', '.local'))
    symlinkSync(join(out, 'nowhere'), join(root, 'design', '.local'))
    expect((await put('main', PNG)).status).toBe(422)
    expect(existsSync(join(out, 'nowhere'))).toBe(false)
    expect(before()).toEqual(was)
  })

  it('a symlinked files folder (the board folder missing under it) and a symlinked board folder: refused', async () => {
    symlinkSync(out, join(root, 'design', '.local', 'files'))
    expect((await put('main', PNG)).status).toBe(422)
    expect(tree(out)).toEqual([])
    rmSync(join(root, 'design', '.local', 'files'))
    symlinkSync(join(out, 'gone'), join(root, 'design', '.local', 'files'))
    expect((await put('main', PNG)).status).toBe(422)
    expect(tree(out)).toEqual([])
    rmSync(join(root, 'design', '.local', 'files'))
    // the board's own folder a link to a folder that holds a valid blob and sidecar: never served, never written
    mkdirSync(join(root, 'design', '.local', 'files'))
    secret()
    symlinkSync(out, store('main'))
    const was = before()
    expect((await get('main', idOf(PNG))).status).toBe(404)
    expect((await put('main', PNG)).status).toBe(422)
    expect(checkMessageFiles(localStore(root), 'main', [create([{ id: idOf(PNG), name: 'a.png', type: 'image/png', size: PNG.length, w: 64, h: 48 }]) as CommentEvent], [])?.status).toBe(409)
    expect(before()).toEqual(was)
    // a symlinked design, and a symlinked .reserve
    rmSync(store('main'))
    symlinkSync(out, join(root, 'design', '.local', 'files', '.reserve'))
    expect((await put('main', PNG)).status).toBe(422)
    expect(before()).toEqual(was)
  })

  it('a planted blob, sidecar or lock link, and a FIFO where a blob goes: never followed, never written through', async () => {
    const id = idOf(PNG)
    secret()
    const was = before()
    mkdirSync(store('main'), { recursive: true })
    // the blob a link, with a valid sidecar beside it
    symlinkSync(join(out, 'secret.png'), join(store('main'), `${id}.png`))
    writeFileSync(join(store('main'), `${id}.json`), JSON.stringify({ type: 'image/png', size: PNG.length, w: 64, h: 48 }))
    const ref: FileRef = { id, name: 'a.png', type: 'image/png', size: PNG.length, w: 64, h: 48 }
    expect((await get('main', id)).status).toBe(404)
    expect(verifyRef(localStore(root), 'main', ref)).toBe(false)
    expect(checkMessageFiles(localStore(root), 'main', [create([ref]) as CommentEvent], [])).toMatchObject({ status: 409, missing: [id] })
    expect((await put('main', PNG)).status).toBe(422)
    expect(readFileSync(join(out, 'secret.png')).equals(PNG)).toBe(true)
    // the sidecar a link (to a valid sidecar outside), the blob real
    rmSync(join(store('main'), `${id}.png`)); rmSync(join(store('main'), `${id}.json`))
    writeFileSync(join(store('main'), `${id}.png`), PNG)
    symlinkSync(join(out, `${id}.json`), join(store('main'), `${id}.json`))
    expect((await get('main', id)).status).toBe(404)
    expect(verifyRef(localStore(root), 'main', ref)).toBe(false)
    expect((await put('main', PNG)).status).toBe(422)
    expect(before()).toEqual(was)
    // the store's lock a link: removed (the link, never its target), the write goes on
    rmSync(join(store('main'), `${id}.json`)); rmSync(join(store('main'), `${id}.png`))
    writeFileSync(join(out, 'lock'), 'keep')
    symlinkSync(join(out, 'lock'), join(root, 'design', '.local', 'files', '.lock'))
    expect((await put('main', PNG)).status).toBe(201)
    expect(readFileSync(join(out, 'lock'), 'utf8')).toBe('keep')
    // a FIFO where a blob goes: answered at once, never opened as a file
    const md = Buffer.from('fifo case\n'), mid = idOf(md)
    writeFileSync(join(store('main'), `${mid}.json`), JSON.stringify({ type: 'text/plain', size: md.length }))
    execFileSync('mkfifo', [join(store('main'), `${mid}.txt`)], { timeout: 5000 })
    const t0 = Date.now()
    expect((await get('main', mid)).status).toBe(404)
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(verifyRef(localStore(root), 'main', { id: mid, name: 'a.md', type: 'text/plain', size: md.length }, { hash: true })).toBe(false)
  })

  it('the sweep: old temps, a half-made commit and stale reservations go; a planted temp link goes without its target; fresh ones stay', async () => {
    const id = idOf(PNG)
    mkdirSync(store('main'), { recursive: true })
    const old = (Date.now() - 2 * 3_600_000) / 1000
    const d = store('main')
    writeFileSync(join(d, `${id}.aaaaaaaaaaaa.part`), 'old'); utimesSync(join(d, `${id}.aaaaaaaaaaaa.part`), old, old)
    writeFileSync(join(d, `${id}.bbbbbbbbbbbb.part`), 'fresh')
    writeFileSync(join(out, 'target'), 'keep')
    symlinkSync(join(out, 'target'), join(d, `${id}.cccccccccccc.part`)); lutimesSync(join(d, `${id}.cccccccccccc.part`), old, old)
    // a commit cut between the sidecar and the bytes: the sidecar alone (old: swept; fresh: may be mid-commit, kept)
    const other = idOf(Buffer.from('other'))
    writeFileSync(join(d, `${other}.json`), JSON.stringify({ type: 'text/plain', size: 5 })); utimesSync(join(d, `${other}.json`), old, old)
    const fresh = idOf(Buffer.from('fresh'))
    writeFileSync(join(d, `${fresh}.json`), JSON.stringify({ type: 'text/plain', size: 5 }))
    // a whole old blob stays
    writeFileSync(join(d, `${id}.png`), PNG); writeFileSync(join(d, `${id}.json`), JSON.stringify({ type: 'image/png', size: PNG.length, w: 64, h: 48 }))
    utimesSync(join(d, `${id}.json`), old, old); utimesSync(join(d, `${id}.png`), old, old)
    // reservations: a dead process's, a live one too old, a live fresh one
    const res = join(root, 'design', '.local', 'files', '.reserve'); mkdirSync(res)
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid!
    writeFileSync(join(res, 'a'.repeat(24) + '.json'), JSON.stringify({ size: 1, pid: dead, at: Date.now(), id }))
    writeFileSync(join(res, 'b'.repeat(24) + '.json'), JSON.stringify({ size: 1, pid: process.pid, at: Date.now() - 200_000, id }))
    writeFileSync(join(res, 'c'.repeat(24) + '.json'), JSON.stringify({ size: 1, pid: process.pid, at: Date.now(), id }))
    sweepFileTemps(localStore(root))
    expect(readdirSync(d).sort()).toEqual([`${fresh}.json`, `${id}.bbbbbbbbbbbb.part`, `${id}.json`, `${id}.png`].sort())
    expect(readFileSync(join(out, 'target'), 'utf8')).toBe('keep')
    expect(reservations()).toEqual(['c'.repeat(24) + '.json'])
    // the sidecar-only blob uploaded again is stored whole (and reserved nothing: it had a sidecar)
    expect((await put('main', Buffer.from('fresh'), 'f.txt')).status).toBe(201)
    expect(readFileSync(join(d, `${fresh}.txt`), 'utf8')).toBe('fresh')
  })
})

describe('what the bytes are, not what they claim', () => {
  it('polyglots are served as their sniffed type with nosniff and the sandbox CSP; HTML and SVG are text/plain attachments', async () => {
    const cases: [string, Buffer, string, string][] = [
      ['x.png', pngOf(8, 8, Buffer.from('<html><script>alert(1)</script></html>')), 'image/png', 'inline'],
      ['x.gif', Buffer.concat([Buffer.from('GIF89a'), Buffer.from([8, 0, 8, 0]), Buffer.from('=1;alert(document.cookie)//')]), 'image/gif', 'inline'],
      ['x.pdf', Buffer.from('%PDF-1.4\n<html><body onload="alert(1)"></body></html>\n'), 'application/pdf', 'attachment'],
      ['x.html', Buffer.from('<!doctype html><html><script>alert(1)</script></html>\n'), 'text/plain', 'attachment'],
      ['x.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>alert(2)</script></svg>\n'), 'text/plain', 'attachment'],
      ['x.zip', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.from('<html><script>alert(1)</script>')]), 'application/zip', 'attachment'],
    ]
    for (const [name, body, type, disp] of cases) {
      const p = await put('main', body, name)
      expect([name, p.status, p.json?.type]).toEqual([name, 201, type])
      const g = await get('main', idOf(body))
      expect([name, g.headers['content-type'], g.headers['x-content-type-options'], g.headers['content-security-policy'], g.headers['content-disposition'].split(';')[0], g.headers['cache-control']])
        .toEqual([name, type, 'nosniff', "default-src 'none'; sandbox", disp, 'private, no-store'])
      expect(g.body.equals(body)).toBe(true)
    }
  })

  it('an .exe, a .jar (ZIP magic), an unknown binary, NUL in text, HTML named .png: 415 "Can\'t attach"', async () => {
    const cases: [string, Buffer][] = [
      ['setup.exe', Buffer.concat([Buffer.from('MZ\x90\0'), Buffer.alloc(300, 7)])],
      ['tool.jar', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 3)])],
      ['app.apk', Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100, 4)])],
      ['blob.bin', Buffer.from([0, 1, 2, 3, 250, 251, 252, 253])],
      ['notes.md', Buffer.from('words\0more')],
      ['bad.md', Buffer.from([0x61, 0xff, 0xfe, 0x62])],
      ['page.png', Buffer.from('<html><script>alert(1)</script></html>')],
      ['elf', Buffer.concat([Buffer.from('\x7fELF'), Buffer.alloc(60, 1)])],
    ]
    for (const [name, body] of cases) {
      const p = await put('main', body, name)
      expect([name, p.status, p.json?.error]).toEqual([name, 415, "Can't attach"])
    }
    expect(readdirSync(store('main'))).toEqual([])
    expect(reservations()).toEqual([])
  })

  it('pictures: a 64x64 PNG claiming 100 000 x 100 000, a JPEG whose header gives no size, a looping or endless JPEG walk - 415; a sized JPEG stored with its size', async () => {
    expect((await put('main', pngOf(100_000, 100_000), 'huge.png')).status).toBe(415)
    expect((await put('main', pngOf(12_001, 10), 'wide.png')).status).toBe(415)
    expect((await put('main', pngOf(8000, 7000), 'many.png')).status).toBe(415)
    expect((await put('main', pngOf(0, 10), 'zero.png')).status).toBe(415)
    const unsized = Buffer.concat([Buffer.from([0xff, 0xd8]), JFIF, seg(0xda, Buffer.alloc(10)), Buffer.alloc(32, 9), Buffer.from([0xff, 0xd9])])
    expect((await put('main', unsized, 'nosize.jpg')).status).toBe(415)
    const looping = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe1, 0x00, 0x00]), Buffer.alloc(100, 0)])
    expect((await put('main', looping, 'loop.jpg')).status).toBe(415)
    // 10 001 empty segments before any frame header: the walk stops at its bound
    const endless = Buffer.concat([Buffer.from([0xff, 0xd8]), Buffer.alloc(4 * 10_001).fill(Buffer.from([0xff, 0xe1, 0x00, 0x02])), sof(10, 10), Buffer.from([0xff, 0xd9])])
    const t0 = Date.now()
    expect((await put('main', endless, 'endless.jpg')).status).toBe(415)
    expect(Date.now() - t0).toBeLessThan(3000)
    const ok = await put('main', jpegOf(640, 480), 'ok.jpg')
    expect(ok.status).toBe(201)
    expect(ok.json).toMatchObject({ type: 'image/jpeg', w: 640, h: 480 })
  })
})

describe('reads: authorisation before any byte, never cached, scoped to the board', () => {
  it('Range and If-* are answered 200 whole - only after the auth', async () => {
    const id = idOf(PNG)
    await put('main', PNG)
    const cond = { range: 'bytes=0-3', 'if-none-match': '*', 'if-modified-since': new Date().toUTCString(), 'if-range': 'x' }
    const a = await get('main', id, cond)
    expect(a.status).toBe(200)
    expect(a.body.equals(PNG)).toBe(true)
    expect(a.headers['content-range']).toBeUndefined()
    const denied = await req(apiPort, 'GET', target('main', id), { cookie: 'mv_c=tok', 'sec-fetch-site': 'cross-site', ...cond })
    expect(denied.status).toBe(403)
    expect(denied.body.includes(PNG.subarray(0, 8))).toBe(false)
  })

  it('every answer is no-store: stored, again, read, HEAD, and each refusal', async () => {
    const answers: Answer[] = []
    answers.push(await put('main', PNG), await put('main', PNG), await get('main', idOf(PNG)))
    answers.push(await req(apiPort, 'HEAD', target('main', idOf(PNG)), owner(apiPort)))
    answers.push(await req(apiPort, 'GET', target('main', idOf(PNG)), {}))                       // 403
    answers.push(await get('main', idOf(Buffer.from('none'))))                                  // 404
    answers.push(await req(apiPort, 'GET', `/__mv/api/files/main/..%2f${idOf(PNG)}`, owner(apiPort)))   // 400
    answers.push(await put('main', Buffer.from('MZ....'), 'x.exe'))                               // 415
    expect(answers.map((a) => a.status)).toEqual([201, 200, 200, 200, 403, 404, 400, 415])
    for (const a of answers) expect(a.headers['cache-control']).toBe('private, no-store')
  })

  it('cross-board: a blob stored on alpha is 404 on bravo, and refused when a comment on bravo attaches it', async () => {
    const r = (await put('alpha', PNG, 'hero.png')).json as FileRef
    expect((await get('alpha', r.id)).status).toBe(200)
    expect((await get('bravo', r.id)).status).toBe(404)
    const onBravo = await comments('bravo', [create([r], 'look')])
    expect(onBravo.status).toBe(409)
    expect(onBravo.json).toMatchObject({ missing: [r.id] })
    expect((await comments('alpha', [create([r], 'look')])).status).toBe(200)
    // the same bytes stored on bravo too: two blobs, each its own
    expect((await put('bravo', PNG, 'hero.png')).status).toBe(201)
    expect((await comments('bravo', [create([r])])).status).toBe(200)
  })
})

describe('the comment-write checks (through the dev API\'s comments POST)', () => {
  it('11 files, a mismatched size, an unknown id, extra keys, a bad ref; files-only, words-only and both', async () => {
    const refs: FileRef[] = []
    for (let i = 0; i < 11; i++) refs.push((await put('main', Buffer.from(`file ${i}\n`), `f${i}.md`)).json)
    const eleven = await comments('main', [create(refs, 'too many')])
    expect(eleven.status).toBe(400)
    expect(eleven.json.error).toBe('Over 10 files')
    expect((await comments('main', [create(refs.slice(0, 10), 'ten')])).status).toBe(200)
    const wrongSize = await comments('main', [create([{ ...refs[0], size: refs[0].size + 1 }], 'x')])
    expect(wrongSize.status).toBe(400)
    const wrongType = await comments('main', [create([{ ...refs[0], type: 'application/pdf' }], 'x')])
    expect(wrongType.status).toBe(400)
    const unknown = { id: idOf(Buffer.from('never uploaded')), name: 'n.md', type: 'text/plain', size: 15 }
    const miss = await comments('main', [create([refs[1], unknown], 'x')])
    expect(miss.status).toBe(409)
    expect(miss.json.missing).toEqual([unknown.id])
    expect((await comments('main', [create([{ ...refs[0], path: '/etc/passwd' }], 'x')])).status).toBe(400)
    expect((await comments('main', [create([{ ...refs[0], name: '../x' }], 'x')])).status).toBe(400)
    expect((await comments('main', [create([refs[0], refs[0]], 'x')])).status).toBe(400)
    expect((await comments('main', [create('not a list', 'x')])).status).toBe(400)
    expect((await comments('main', [create(null, 'x')])).status).toBe(400)
    // a create or reply carrying `files` needs words or a file
    expect((await comments('main', [create([])])).status).toBe(400)
    expect((await comments('main', [create([], '   ')])).status).toBe(400)
    expect((await comments('main', [create([], 'words, an empty list')])).status).toBe(200)
    const only = create([refs[2]])
    expect((await comments('main', [only])).status).toBe(200)
    const reply = { id: eid('r'), ts: Date.now(), type: 'reply', threadId: only.commentId, commentId: eid('m'), files: [refs[3]] }
    expect((await comments('main', [reply])).status).toBe(200)
    // files on an event that is not a message
    expect((await comments('main', [{ id: eid('x'), ts: Date.now(), type: 'resolve', threadId: only.commentId, files: [refs[3]] }])).status).toBe(400)
    // an edit swaps the files (the author's own message)
    expect((await comments('main', [{ id: eid('ed'), ts: Date.now(), type: 'edit', commentId: only.commentId, files: [refs[4]] }])).status).toBe(200)
    expect((await comments('main', [{ id: eid('ed'), ts: Date.now(), type: 'edit', commentId: only.commentId, files: [unknown] }])).status).toBe(409)
    // a retry of an event already stored is taken as the append's no-op
    expect((await comments('main', [only])).status).toBe(200)
  })

  it('an edit on the shared content invariant (plan specs/43 D7): judged as the batch leaves the message', async () => {
    const f: FileRef = (await put('main', Buffer.from('kept file\n'), 'k.md')).json
    const words = create(undefined, 'words only'), withFile = create([f], 'words and a file')
    expect((await comments('main', [words, withFile])).status).toBe(200)
    const edit = (c: { commentId: string }, x: Record<string, unknown>) => ({ id: eid('ed'), ts: Date.now(), type: 'edit', commentId: c.commentId, ...x })
    const empty = await comments('main', [edit(words, { body: '' })])
    expect(empty.status).toBe(400)
    expect(empty.json.error).toBe('an edit needs words or files - delete the comment instead')
    expect((await comments('main', [edit(withFile, { body: '' })])).status).toBe(200)
    // emptying the words while another edit of the batch adds a file: the message keeps a file
    expect((await comments('main', [edit(words, { body: '' }), edit(words, { files: [f] })])).status).toBe(200)
    // api.ts's stricter payload rule stays: an edit naming neither words nor files is refused
    expect((await comments('main', [edit(words, { asks: true })])).status).toBe(400)
  })

  it('checkMessageFiles on its own: null without files, and the event already in the log is not judged again', () => {
    expect(checkMessageFiles(localStore(root), 'main', [{ id: eid('e'), ts: Date.now(), type: 'create', commentId: eid('c'), body: 'words only' } as CommentEvent], [])).toBe(null)
    const ev = create([{ id: idOf(Buffer.from('gone')), name: 'g.md', type: 'text/plain', size: 4 }], 'x') as CommentEvent
    expect(checkMessageFiles(localStore(root), 'main', [ev], [])).toMatchObject({ status: 409 })
    expect(checkMessageFiles(localStore(root), 'main', [ev], [ev])).toBe(null)
  })
})

describe('a folder swapped for a link while an upload waits for its turn or streams: nothing lands outside the store', () => {
  /** every file outside that holds a byte, and every blob or sidecar name there (links and folders are listed, never followed) */
  const landed = () => tree(out).filter((f) => {
    const s = lstatSync(join(out, f))
    return (s.isFile() && s.size > 0) || /f-[0-9a-f]{64}\.(png|json)$/.test(f)
  })
  const ancestors = { 'the board folder': () => store('main'), 'design/.local/files': () => join(root, 'design', '.local', 'files') }
  /** moved: the real folder moved outside and a link to it left in its place (the temp, already open, now lives outside);
   *  replaced: the folder removed and a link to an empty folder outside put there */
  const swap = (at: string, how: 'moved' | 'replaced') => {
    if (how === 'moved') { renameSync(at, join(out, 'moved')); symlinkSync(join(out, 'moved'), at) }
    else { rmSync(at, { recursive: true }); mkdirSync(join(out, 'evil')); symlinkSync(join(out, 'evil'), at) }
  }
  const parts = () => existsSync(store('main')) ? readdirSync(store('main')).filter((f) => f.endsWith('.part')) : []

  for (const [which, at] of Object.entries(ancestors)) {
    for (const how of ['moved', 'replaced'] as const) {
      it(`${which} ${how} while the upload is queued behind three others: refused, nothing written outside`, async () => {
        // three uploads hold the three turns, their bytes still coming
        const blockers = [0, 1, 2].map((i) => {
          const o = open(barePort, 'PUT', target('main', idOf(Buffer.from(`block ${i}`))), { ...owner(barePort), 'content-length': 1000 })
          o.write(Buffer.alloc(10, 0x61))
          return o
        })
        try {
          for (let i = 0; i < 80 && parts().length < 3; i++) await sleep(25)
          expect(parts()).toHaveLength(3)
          // the fourth: checked, then waiting for a turn with its whole body sent
          const o = open(barePort, 'PUT', target('main', idOf(PNG)), { ...owner(barePort), 'content-length': PNG.length, 'x-mv-name': 'a.png' })
          o.write(PNG)
          await sleep(200)
          expect(reservations()).toHaveLength(3)
          swap(at(), how)
          for (const b of blockers) b.sock.destroy()
          const a = await o.answer
          expect([409, 422]).toContain(a.status)
          await sleep(100)
          expect(landed()).toEqual([])
        } finally { for (const b of blockers) b.sock.destroy() }
      })

      it(`${which} ${how} while the upload streams: refused at the commit, its bytes not left outside`, async () => {
        const o = open(barePort, 'PUT', target('main', idOf(PNG)), { ...owner(barePort), 'content-length': PNG.length, 'x-mv-name': 'a.png' })
        o.write(PNG.subarray(0, 40))
        for (let i = 0; i < 80 && parts().length < 1; i++) await sleep(25)
        expect(parts()).toHaveLength(1)
        swap(at(), how)
        o.write(PNG.subarray(40))
        const a = await o.answer
        expect(a.status).toBe(409)
        expect(a.json.error).toMatch(/changed while storing/)
        expect(landed()).toEqual([])
        expect(reservations()).toEqual([])
        // the same file into the store once it is real again: stored
        rmSync(at())
        if (how === 'moved') renameSync(join(out, 'moved'), at())
        expect((await put('main', PNG)).status).toBe(201)
        expect(readFileSync(join(store('main'), `${idOf(PNG)}.png`)).equals(PNG)).toBe(true)
        expect(parts()).toEqual([])
      })
    }
  }
})

// ---- two processes, one store: a child process runs storeFile (the CLI's path) beside this process's route ------------

const FILES_TS = join(import.meta.dirname, '..', 'src', 'server', 'files.ts')
const CHILD = 'const { localStore, storeFile } = await import(process.env.MV_FILES_TS); try { console.log(JSON.stringify({ ok: await storeFile(localStore(process.env.MV_R), process.env.MV_B, process.env.MV_P, process.env.MV_N) })) } catch (e) { console.log(JSON.stringify({ error: e.message })) }'
function child(board: string, path: string, name: string): Promise<{ ok?: FileRef; error?: string }> {
  return new Promise((resolve, reject) => {
    execFile(process.execPath, ['--no-warnings', '--input-type=module', '-e', CHILD], { timeout: 30_000, env: { ...process.env, MV_FILES_TS: FILES_TS, MV_R: root, MV_B: board, MV_P: path, MV_N: name } }, (err, stdout) => {
      if (err) return reject(err)
      try { resolve(JSON.parse(stdout.trim().split('\n').pop()!)) } catch (e) { reject(new Error(`child said: ${stdout}`)) }
    })
  })
}
const MiB = 2 ** 20

describe('across processes: the quota, a long upload, an abort', () => {
  it('two processes near the cap: a reservation in one refuses the other; released, it fits; committed, it counts', async () => {
    // the canvas filled to 2 GB less 40 MB (sidecars are what counts)
    const fill = store('fill'); mkdirSync(fill, { recursive: true })
    for (let i = 0; i < 81; i++) writeFileSync(join(fill, `${idOf(Buffer.from(`fill ${i}`))}.json`), JSON.stringify({ type: 'application/pdf', size: i < 80 ? 25 * MiB : 8 * MiB }))
    // this process: an upload declaring 25 MB, its bytes still coming - reserved
    const o = open(barePort, 'PUT', target('main', idOf(PNG)), { ...owner(barePort), 'content-length': 25 * MiB })
    o.write(PNG.subarray(0, 16))
    for (let i = 0; i < 40 && reservations().length === 0; i++) await sleep(25)
    expect(reservations()).toHaveLength(1)
    // the other process: 20 MB would pass the cap beside the reservation
    const big = join(out, 'big.png'); writeFileSync(big, pngOf(10, 10, Buffer.alloc(20 * MiB, 1)))
    expect(await child('main', big, 'big.png')).toEqual({ error: "This canvas's storage is full" })
    // the upload ends (aborted): its reservation goes, and the 20 MB fits
    o.sock.destroy()
    for (let i = 0; i < 40 && reservations().length; i++) await sleep(25)
    expect(reservations()).toEqual([])
    const stored = await child('main', big, 'big.png')
    expect(stored.ok).toMatchObject({ type: 'image/png', w: 10, h: 10, size: 20 * MiB + pngOf(10, 10).length })
    // committed, it counts: a 25 MB declaration here no longer fits
    const full = await req(barePort, 'PUT', target('main', idOf(Buffer.from('x'))), { ...owner(barePort), 'content-length': 25 * MiB })
    expect(full.status).toBe(507)
    expect(full.json.error).toBe("This canvas's storage is full")
    // a reservation left by a dead process never holds the store
    const dead = spawnSync(process.execPath, ['-e', ''], { timeout: 10_000 }).pid!
    writeFileSync(join(root, 'design', '.local', 'files', '.reserve', 'd'.repeat(24) + '.json'), JSON.stringify({ size: 2 ** 31, pid: dead, at: Date.now(), id: 'x' }))
    const small = join(out, 'n.md'); writeFileSync(small, 'small\n')
    expect((await child('main', small, 'n.md')).ok).toMatchObject({ type: 'text/plain', size: 6 })
    expect(reservations()).toEqual([])
  }, 60_000)

  it('an upload longer than 10 s: its reservation holds throughout, the store stays open to the other process, then 201', async () => {
    const body = Buffer.from('a long note\n'.repeat(20_000))
    const o = open(barePort, 'PUT', target('main', idOf(body)), { ...owner(barePort), 'content-length': body.length, 'x-mv-name': 'long.md' })
    const parts = 12, step = Math.ceil(body.length / parts)
    const t0 = Date.now()
    for (let i = 0; i < parts; i++) {
      o.write(body.subarray(i * step, (i + 1) * step))
      if (i === 5 || i === 10) {
        expect(reservations()).toHaveLength(1)
        const f = join(out, `n${i}.md`); writeFileSync(f, `beside ${i}\n`)
        expect((await child('main', f, `n${i}.md`)).ok).toMatchObject({ type: 'text/plain' })
      }
      await sleep(950)
    }
    const a = await o.answer
    expect(Date.now() - t0).toBeGreaterThan(10_000)
    expect(a.status).toBe(201)
    expect(a.json).toMatchObject({ id: idOf(body), name: 'long.md', type: 'text/plain', size: body.length })
    expect(reservations()).toEqual([])
    expect(readdirSync(store('main')).filter((f) => f.endsWith('.part') || f.endsWith('.lock'))).toEqual([])
  }, 60_000)

  it('an abort mid-body removes its temp and its reservation at once; a crashed lock is taken over', async () => {
    const o = open(apiPort, 'PUT', target('main', idOf(PNG)), { ...owner(apiPort), 'content-length': PNG.length })
    o.write(PNG.subarray(0, 40))
    for (let i = 0; i < 40 && reservations().length === 0; i++) await sleep(25)
    expect(readdirSync(store('main')).filter((f) => f.endsWith('.part'))).toHaveLength(1)
    o.sock.destroy()
    await sleep(150)
    expect(readdirSync(store('main'))).toEqual([])
    expect(reservations()).toEqual([])
    // a lock file left 20 s ago by a killed process
    const lock = join(root, 'design', '.local', 'files', '.lock')
    writeFileSync(lock, 'someone else'); const t = (Date.now() - 20_000) / 1000; utimesSync(lock, t, t)
    expect((await put('main', PNG)).status).toBe(201)
    expect(existsSync(lock)).toBe(false)
  })
})
