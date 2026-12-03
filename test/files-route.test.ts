import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { connect, type Socket } from 'node:net'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { filesRoute, filesCapability, localStore, verifyRef, blobPath, storeFile, type FilesRouteOpts } from '../src/server/files.ts'
import { apiMiddleware } from '../src/server/api.ts'
import { FILE_LIMITS, FILES_CAP_QUERY } from '../src/shared/files.ts'

/**
 * The local file store's route (0.42, plan specs/42-files-build-plan.md sections 4 and 9 "Route"): `PUT` and `GET`/`HEAD`
 * `/__mv/api/files/<board>/<id>` through a real HTTP server in this process around `filesRoute` - requests written raw
 * on a socket, so each test says exactly what goes on the wire. Every refusal in its order, every header on the answer,
 * and the CLI's `storeFile` and the packet's `verifyRef`.
 */

// ---- bytes ----------------------------------------------------------------------------------------------------------

const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`
const pngOf = (w: number, h: number, tail: Buffer = Buffer.alloc(0)) => {
  const ihdr = Buffer.alloc(25); ihdr.writeUInt32BE(13, 0); ihdr.write('IHDR', 4, 'latin1'); ihdr.writeUInt32BE(w, 8); ihdr.writeUInt32BE(h, 12); ihdr[16] = 8; ihdr[17] = 6
  const idat = deflateSync(Buffer.alloc(8)); const len = Buffer.alloc(4); len.writeUInt32BE(idat.length)
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), ihdr, len, Buffer.from('IDAT'), idat, Buffer.alloc(4), Buffer.from([0, 0, 0, 0]), Buffer.from('IEND'), Buffer.alloc(4), tail])
}
const PNG = pngOf(64, 48)
const MD = Buffer.from('# Notes\n\nSome words.\n')

// ---- a server in this process, and raw requests -----------------------------------------------------------------

let root = ''
let server: Server | null = null
let port = 0
let opts: FilesRouteOpts = {}
const TOKEN = 'work-token-for-tests'

async function start() {
  server = createServer(async (req, res) => {
    // as api.ts: the path is what `new URL()` made of the target; files.ts checks the raw one
    const url = new URL(req.url ?? '/', 'http://x')
    if (url.pathname.startsWith('/__mv/api/')) {
      const path = url.pathname.slice('/__mv/api/'.length)
      if (path.startsWith('files/') && await filesRoute(localStore(root), req, res, path, url, { workToken: () => TOKEN, ...opts })) return
    }
    res.statusCode = 404; res.end('{"error":"not found"}')
  })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  port = (server!.address() as { port: number }).port
}

interface Answer { status: number; headers: Record<string, string>; body: Buffer; json: any }
function parse(buf: Buffer): Answer | null {
  const at = buf.indexOf('\r\n\r\n')
  if (at < 0) return null
  const head = buf.subarray(0, at).toString('latin1').split('\r\n')
  const status = Number(head[0].split(' ')[1])
  const headers: Record<string, string> = {}
  for (const l of head.slice(1)) { const i = l.indexOf(':'); headers[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim() }
  const body = buf.subarray(at + 4)
  let json: any = null; try { json = JSON.parse(body.toString('utf8')) } catch { json = null }
  return { status, headers, body, json }
}

const OWNER = () => ({ cookie: 'mv_c=tok', 'x-mv-c': 'tok', origin: `http://localhost:${port}` })
type Headers = Record<string, string | number>

/** A request held open: its head written, the body written as the test says, the answer when the server closes. */
function open(method: string, target: string, headers: Headers = {}): { sock: Socket; write(b: Buffer | string): void; end(): void; answer: Promise<Answer> } {
  const sock = connect(port, '127.0.0.1')
  const head = [`${method} ${target} HTTP/1.1`, `Host: localhost:${port}`, 'Connection: close', ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`)].join('\r\n') + '\r\n\r\n'
  sock.write(head)
  const chunks: Buffer[] = []
  sock.on('data', (c) => chunks.push(c))
  const answer = new Promise<Answer>((resolve, reject) => {
    const done = () => { const a = parse(Buffer.concat(chunks)); a ? resolve(a) : reject(new Error('no answer')) }
    sock.on('end', done); sock.on('close', done); sock.on('error', () => { /* close follows */ })
  })
  return { sock, write: (b) => { if (!sock.destroyed) sock.write(b) }, end: () => sock.end(), answer }
}
async function req(method: string, target: string, headers: Headers = {}, body?: Buffer): Promise<Answer> {
  const o = open(method, target, body ? { 'content-length': body.length, ...headers } : headers)
  if (body) o.write(body)
  return o.answer
}
const url = (board: string, id: string, q = '') => `/__mv/api/files/${board}/${id}${q}`
const put = (board: string, body: Buffer, name = 'hero.png', headers: Headers = OWNER(), id = idOf(body)) =>
  req('PUT', url(board, id), { 'x-mv-name': encodeURIComponent(name), ...headers }, body)
const get = (board: string, id: string, q = '', headers: Headers = { ...OWNER(), 'sec-fetch-site': 'same-origin' }) => req('GET', url(board, id, q), headers)
const store = (board: string) => join(root, 'design', '.local', 'files', board)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** what a board's folder holds now, temps included */
const listing = (board: string) => (existsSync(store(board)) ? readdirSync(store(board)).sort() : [])
const reservations = () => { const d = join(root, 'design', '.local', 'files', '.reserve'); return existsSync(d) ? readdirSync(d) : [] }

beforeAll(start)
afterAll(async () => { await new Promise((r) => server?.close(r)) })
beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-route-')))
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  opts = {}
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('PUT /__mv/api/files/<board>/<id>', () => {
  it('stores: 201 with the FileRef, then 200 with the same answer; the bytes and the sidecar at the plan\'s paths', async () => {
    const id = idOf(PNG)
    const a = await put('main', PNG)
    expect(a.status).toBe(201)
    expect(a.json).toEqual({ id, name: 'hero.png', type: 'image/png', size: PNG.length, w: 64, h: 48 })
    expect(a.headers['cache-control']).toBe('private, no-store')
    expect(readFileSync(join(store('main'), `${id}.png`)).equals(PNG)).toBe(true)
    expect(JSON.parse(readFileSync(join(store('main'), `${id}.json`), 'utf8'))).toEqual({ type: 'image/png', size: PNG.length, w: 64, h: 48 })
    expect(statSync(join(store('main'), `${id}.png`)).mode & 0o777).toBe(0o600)
    const again = await put('main', PNG)
    expect(again.status).toBe(200)
    expect(again.json).toEqual(a.json)
    // the same bytes under another name: the stored metadata, this request's name (plan D6) - one blob
    const other = await put('main', PNG, 'Screen Shot 1.png')
    expect(other.status).toBe(200)
    expect(other.json).toEqual({ ...a.json, name: 'Screen Shot 1.png' })
    expect(listing('main')).toEqual([`${id}.json`, `${id}.png`])
    expect(reservations()).toEqual([])
  })

  it('the name is born on the server: decoded once, cleaned, the stored extension from the bytes alone', async () => {
    const a = await put('main', MD, 'notes/../x\u0001.md')
    expect(a.status).toBe(201)
    expect(a.json).toMatchObject({ name: 'notes_.._x_.md', type: 'text/plain', size: MD.length })
    expect(a.json.w).toBeUndefined()
    expect(existsSync(join(store('main'), `${idOf(MD)}.txt`))).toBe(true)
    // a PNG named .md is a PNG; no name at all is file.<ext>; an undecodable one too
    const b = await put('two', PNG, 'pic.md')
    expect(b.json).toMatchObject({ type: 'image/png', name: 'pic.md.png' })
    expect(existsSync(join(store('two'), `${idOf(PNG)}.png`))).toBe(true)
    const c = await req('PUT', url('three', idOf(PNG)), { ...OWNER() }, PNG)
    expect(c.json.name).toBe('file.png')
    const d = await req('PUT', url('four', idOf(PNG)), { ...OWNER(), 'x-mv-name': '%E0%A4%A' }, PNG)
    expect(d.json.name).toBe('file.png')
  })

  it('auth: the owner gate, or the dev token - a cookie alone, a foreign Origin, or a wrong token is 403, nothing written', async () => {
    expect((await put('main', PNG, 'a.png', { cookie: 'mv_c=tok' })).status).toBe(403)
    expect((await put('main', PNG, 'a.png', { cookie: 'mv_c=tok', 'x-mv-c': 'other' })).status).toBe(403)
    expect((await put('main', PNG, 'a.png', { ...OWNER(), origin: 'http://localhost:1' })).status).toBe(403)
    expect((await put('main', PNG, 'a.png', { ...OWNER(), origin: 'http://evil.example' })).status).toBe(403)
    expect((await put('main', PNG, 'a.png', { 'x-mv-work': 'nope' })).status).toBe(403)
    expect(existsSync(join(root, 'design', '.local', 'files'))).toBe(false)
    const w = await put('main', PNG, 'a.png', { 'x-mv-work': TOKEN })
    expect(w.status).toBe(201)
    // without an Origin (a same-origin fetch the browser sends none on is still cookie-echoed)
    expect((await put('main', MD, 'n.md', { cookie: 'mv_c=tok', 'x-mv-c': 'tok' })).status).toBe(201)
  })

  it('413 by the declared length before reading, and by the stream without one; connection: close; no temp left', async () => {
    const big = await req('PUT', url('main', idOf(PNG)), { ...OWNER(), 'content-length': FILE_LIMITS.local.max + 1 })
    expect(big.status).toBe(413)
    expect(big.json.error).toBe('Over 25 MB')
    expect(big.headers.connection).toBe('close')
    expect(existsSync(store('main'))).toBe(false)
    // chunked, no length: counted as it streams and cut past 25 MB
    const o = open('PUT', url('main', idOf(PNG)), { ...OWNER(), 'transfer-encoding': 'chunked' })
    const piece = Buffer.alloc(1 << 20, 0x41)
    let answered = false
    void o.answer.then(() => { answered = true }, () => { answered = true })
    for (let i = 0; i < 30 && !answered && !o.sock.destroyed; i++) {
      o.write(`${piece.length.toString(16)}\r\n`); o.write(piece); o.write('\r\n')
      await new Promise((r) => { if (!o.sock.writableNeedDrain) return setImmediate(r); o.sock.once('drain', r); o.sock.once('close', r) })
    }
    o.write('0\r\n\r\n')
    const a = await o.answer
    expect(a.status).toBe(413)
    expect(a.headers.connection).toBe('close')
    await sleep(50)
    expect(listing('main').filter((f) => f.endsWith('.part'))).toEqual([])
    expect(reservations()).toEqual([])
  }, 30_000)

  it('408 when the body is slower than the deadline; its temp and reservation removed', async () => {
    opts = { bodyMs: 300 }
    const o = open('PUT', url('main', idOf(PNG)), { ...OWNER(), 'content-length': PNG.length })
    o.write(PNG.subarray(0, 10))
    const a = await o.answer
    expect(a.status).toBe(408)
    expect(a.headers.connection).toBe('close')
    await sleep(50)
    expect(listing('main')).toEqual([])
    expect(reservations()).toEqual([])
  })

  it('415 "Can\'t attach" for bytes it does not take; 400 when the bytes are not the id; nothing kept', async () => {
    const exe = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 1)])
    const a = await put('main', exe, 'setup.exe')
    expect(a.status).toBe(415)
    expect(a.json.error).toBe("Can't attach")
    const wrong = await put('main', PNG, 'a.png', OWNER(), idOf(MD))
    expect(wrong.status).toBe(400)
    expect(wrong.json.error).toMatch(/do not match/)
    // a body shorter than its length never arrives whole
    const o = open('PUT', url('main', idOf(PNG)), { ...OWNER(), 'content-length': PNG.length })
    o.write(PNG.subarray(0, 20)); o.sock.end()
    await o.answer.catch(() => null)
    await sleep(100)
    expect(listing('main')).toEqual([])
    expect(reservations()).toEqual([])
  })

  it('507 past the canvas\'s cap (shrunk for the test); a blob already there is never charged again', async () => {
    const first = await put('main', PNG)
    expect(first.status).toBe(201)
    opts = { canvasMax: PNG.length + 10 }
    const full = await put('main', MD, 'n.md')
    expect(full.status).toBe(507)
    expect(full.json.error).toBe("This canvas's storage is full")
    expect(full.headers.connection).toBe('close')
    // the same PNG again: it already has a sidecar here, so it reserves nothing
    expect((await put('main', PNG)).status).toBe(200)
    expect(reservations()).toEqual([])
  })

  it('429 past 3 streaming and 20 waiting; the queue moves on as they end', async () => {
    const held = Array.from({ length: 23 }, () => {
      const o = open('PUT', url('main', idOf(PNG)), { ...OWNER(), 'content-length': PNG.length })
      void o.answer.catch(() => null)
      return o
    })
    await sleep(400)
    const over = await put('main', MD, 'n.md')
    expect(over.status).toBe(429)
    // every body arrives: three stream at a time, the waiting ones take their turn as each ends - all 23 stored
    for (const o of held) o.write(PNG)
    const all = await Promise.all(held.map((o) => o.answer))
    expect(all.map((a) => a.status).sort()).toEqual([...Array(22).fill(200), 201])
    expect((await put('main', MD, 'n.md')).status).toBe(201)
    expect(listing('main').filter((f) => f.endsWith('.part'))).toEqual([])
    expect(reservations()).toEqual([])
  }, 30_000)

  it('an aborted upload removes its temp and its reservation at once', async () => {
    const o = open('PUT', url('main', idOf(PNG)), { ...OWNER(), 'content-length': PNG.length })
    void o.answer.catch(() => null)
    o.write(PNG.subarray(0, 30))
    await sleep(150)
    expect(listing('main').filter((f) => f.endsWith('.part'))).toHaveLength(1)
    expect(reservations()).toHaveLength(1)
    o.sock.destroy()
    await sleep(150)
    expect(listing('main')).toEqual([])
    expect(reservations()).toEqual([])
  })

  it('other methods are 405', async () => {
    const a = await req('POST', url('main', idOf(PNG)), OWNER(), PNG)
    expect(a.status).toBe(405)
    expect(a.headers.allow).toBe('GET, HEAD, PUT')
  })
})

describe('GET and HEAD /__mv/api/files/<board>/<id>', () => {
  it('the bytes with the stored type, nosniff, the sandbox CSP, inline for an image, no-store, no validators', async () => {
    const id = idOf(PNG)
    await put('main', PNG)
    const a = await get('main', id)
    expect(a.status).toBe(200)
    expect(a.body.equals(PNG)).toBe(true)
    expect(a.headers['content-type']).toBe('image/png')
    expect(a.headers['content-length']).toBe(String(PNG.length))
    expect(a.headers['x-content-type-options']).toBe('nosniff')
    expect(a.headers['content-security-policy']).toBe("default-src 'none'; sandbox")
    expect(a.headers['content-disposition']).toBe(`inline; filename*=UTF-8''${id}.png`)
    expect(a.headers['cache-control']).toBe('private, no-store')
    expect(a.headers.etag).toBeUndefined()
    expect(a.headers['last-modified']).toBeUndefined()
    expect(a.headers['accept-ranges']).toBeUndefined()
    // ?name= (held to validName) names the download; a bad one falls back to <id>.<ext>
    expect((await get('main', id, `?name=${encodeURIComponent('Hero shot (1).png')}`)).headers['content-disposition']).toBe("inline; filename*=UTF-8''Hero%20shot%20%281%29.png")
    expect((await get('main', id, `?name=${encodeURIComponent('a/b.png')}`)).headers['content-disposition']).toBe(`inline; filename*=UTF-8''${id}.png`)
    expect((await get('main', id, `?name=${encodeURIComponent('v1..2.png')}`)).headers['content-disposition']).toBe("inline; filename*=UTF-8''v1..2.png")
    // HEAD: the same headers, no body
    const h = await req('HEAD', url('main', id), { ...OWNER() })
    expect(h.status).toBe(200)
    expect(h.headers['content-length']).toBe(String(PNG.length))
    expect(h.headers['content-type']).toBe('image/png')
    expect(h.body.length).toBe(0)
  })

  it('anything else downloads: text/plain attachment with filename*', async () => {
    const r = await put('main', MD, 'notes.md')
    const a = await get('main', r.json.id, '?name=notes.md')
    expect(a.headers['content-type']).toBe('text/plain')
    expect(a.headers['content-disposition']).toBe("attachment; filename*=UTF-8''notes.md")
    expect(a.body.equals(MD)).toBe(true)
  })

  it('auth as jam/picture: the owner gate, or the cookie with a same-origin or direct fetch - never cross-site', async () => {
    const id = idOf(PNG)
    await put('main', PNG)
    expect((await get('main', id, '', { cookie: 'mv_c=tok', 'sec-fetch-site': 'same-origin' })).status).toBe(200)
    expect((await get('main', id, '', { cookie: 'mv_c=tok', 'sec-fetch-site': 'none' })).status).toBe(200)
    expect((await get('main', id, '', { ...OWNER() })).status).toBe(200)
    expect((await get('main', id, '', { cookie: 'mv_c=tok', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await get('main', id, '', { cookie: 'mv_c=tok', 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect((await get('main', id, '', { cookie: 'mv_c=tok' })).status).toBe(403)
    expect((await get('main', id, '', { 'sec-fetch-site': 'same-origin' })).status).toBe(403)
    expect((await req('HEAD', url('main', id), { cookie: 'mv_c=tok', 'sec-fetch-site': 'cross-site' })).status).toBe(403)
  })

  it('per board: a blob stored on one board is 404 on another; an unknown id is 404', async () => {
    const id = idOf(PNG)
    await put('alpha', PNG)
    expect((await get('alpha', id)).status).toBe(200)
    const b = await get('bravo', id)
    expect(b.status).toBe(404)
    expect(b.headers['cache-control']).toBe('private, no-store')
    expect(existsSync(store('bravo'))).toBe(false)
    expect((await get('alpha', idOf(MD))).status).toBe(404)
  })
})

describe('storeFile, verifyRef and blobPath (the CLI and the packet)', () => {
  it('storeFile runs the same path minus HTTP: a FileRef, the same blob as a PUT, and its refusals in words', async () => {
    const f = join(root, 'hero.png'); writeFileSync(f, PNG)
    const r = await storeFile(localStore(root), 'main', f, 'hero.png')
    expect(r).toEqual({ id: idOf(PNG), name: 'hero.png', type: 'image/png', size: PNG.length, w: 64, h: 48 })
    expect((await put('main', PNG)).status).toBe(200)
    const exe = join(root, 'a.exe'); writeFileSync(exe, Buffer.concat([Buffer.from('MZ'), Buffer.alloc(50)]))
    await expect(storeFile(localStore(root), 'main', exe, 'a.exe')).rejects.toThrow("Can't attach")
    const big = join(root, 'big.md'); writeFileSync(big, Buffer.alloc(FILE_LIMITS.local.max + 1, 0x61))
    await expect(storeFile(localStore(root), 'main', big, 'big.md')).rejects.toThrow('Over 25 MB')
    await expect(storeFile(localStore(root), '../x', f, 'a.png')).rejects.toThrow()
    expect(listing('main').filter((x) => x.endsWith('.part'))).toEqual([])
  })

  it('verifyRef holds only for a stored, matching blob on that board; with hash it re-reads the bytes', async () => {
    const r = (await put('main', PNG)).json
    expect(verifyRef(localStore(root), 'main', r)).toBe(true)
    expect(verifyRef(localStore(root), 'main', r, { hash: true })).toBe(true)
    expect(blobPath(localStore(root), 'main', r)).toBe(join(store('main'), `${r.id}.png`))
    expect(verifyRef(localStore(root), 'other', r)).toBe(false)
    expect(verifyRef(localStore(root), 'main', { ...r, size: r.size + 1 })).toBe(false)
    expect(verifyRef(localStore(root), 'main', { ...r, w: 65 })).toBe(false)
    expect(verifyRef(localStore(root), 'main', { ...r, extra: 1 } as any)).toBe(false)
    // the same size, other bytes (a run wrote the store, plan D1): only the re-hash sees it
    const p = join(store('main'), `${r.id}.png`)
    const changed = Buffer.from(PNG); changed[changed.length - 1] ^= 0xff
    writeFileSync(p, changed)
    expect(verifyRef(localStore(root), 'main', r)).toBe(true)
    expect(verifyRef(localStore(root), 'main', r, { hash: true })).toBe(false)
    rmSync(p)
    expect(verifyRef(localStore(root), 'main', r)).toBe(false)
    expect(blobPath(localStore(root), 'main', r)).toBe(null)
    // never makes the store
    const fresh = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-empty-')))
    expect(verifyRef(localStore(fresh), 'main', r)).toBe(false)
    expect(existsSync(join(fresh, 'design'))).toBe(false)
    rmSync(fresh, { recursive: true, force: true })
  })
})

describe('the files capability', () => {
  it('GET capabilities announces { max, perMessage }, and full once the canvas holds its cap; the API hands files/ to the route', async () => {
    const mw = apiMiddleware(root, {})
    const s = createServer((rq, rs) => { void mw(rq as any, rs as any, () => { rs.statusCode = 404; rs.end('{}') }) })
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r))
    const p = (s.address() as { port: number }).port
    try {
      const caps = async () => (await fetch(`http://127.0.0.1:${p}/__mv/api/capabilities?${FILES_CAP_QUERY}`)).json()
      expect(await caps()).toEqual({ delete: true, resolveAll: true, files: { max: 25 * 2 ** 20, perMessage: 10, uploads: 3 } })
      // only a caller that asks is offered files (Codex code r1 #7)
      expect(await (await fetch(`http://127.0.0.1:${p}/__mv/api/capabilities`)).json()).toEqual({ delete: true, resolveAll: true })
      expect(await (await fetch(`http://127.0.0.1:${p}/__mv/api/capabilities?files=1`)).json()).toEqual({ delete: true, resolveAll: true })
      // through the API: a PUT and a GET answered by the store
      const h = { cookie: 'mv_c=tok', 'x-mv-c': 'tok', 'x-mv-name': 'hero.png' }
      const put1 = await fetch(`http://127.0.0.1:${p}/__mv/api/files/main/${idOf(PNG)}`, { method: 'PUT', headers: h, body: PNG })
      expect(put1.status).toBe(201)
      const got = await fetch(`http://127.0.0.1:${p}/__mv/api/files/main/${idOf(PNG)}`, { headers: { cookie: 'mv_c=tok', 'x-mv-c': 'tok' } })
      expect(Buffer.from(await got.arrayBuffer()).equals(PNG)).toBe(true)
      // the canvas at its cap: full
      const fill = store('fill'); mkdirSync(fill, { recursive: true })
      for (let i = 0; i < 82; i++) writeFileSync(join(fill, `${idOf(Buffer.from(`fill ${i}`))}.json`), JSON.stringify({ type: 'application/pdf', size: 25 * 2 ** 20 }))
      expect((await caps()).files).toEqual({ max: 25 * 2 ** 20, perMessage: 10, uploads: 3, full: true })
      expect(filesCapability({ ...localStore(root), limits: { ...FILE_LIMITS.local, canvas: 10 ** 12 } }).files).toEqual({ max: 25 * 2 ** 20, perMessage: 10, uploads: 3 })
    } finally { await new Promise((r) => s.close(r)) }
  })
})
