import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { serve } from '../src/server/serve.ts'
import { can } from '../src/server/collab.ts'
import { claimInvite, createInvite, issueDeviceSession, opaqueId } from '../src/server/auth.ts'
import { appendEvents, contentless, readLog, replay } from '../src/server/comments.ts'
import { activityJobs, snippetOf } from '../src/server/notify.ts'
import { setBlocked } from '../src/server/share.ts'
import type { CommentEvent } from '../src/shared/events.ts'
import { FILES_CAP_QUERY, type FileRef } from '../src/shared/files.ts'

/**
 * Files on a published canvas (plan specs/43 sections 3-4, table rows "Published route" and "Validator"), through a
 * real `serve()` with a data dir: first behind a password gate (accounts, a guest, the operator), then behind an
 * identity gate (a member removed mid-session). What passes the gate, CSRF, the site, the account and the rights;
 * what a reader may fetch (only what a live message names, one 404 for the rest); the touch PUT; the attach rule and
 * the content invariant on the comment write; and the mail's words for a message of files.
 */

const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`
const md = (s: string) => Buffer.from(`# ${s}\n\nwords for ${s}\n`)
const u8 = (b: Buffer) => new Uint8Array(b)
const refOf = (b: Buffer, name = 'n.md'): FileRef => ({ id: idOf(b), name, type: 'text/plain', size: b.length })
const PW = 'canvas-pw'
const TOKEN = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b0'
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** a lock file held by a live process (this one): never taken over, waited for, 503 after 5 s */
const holdLock = (p: string) => writeFileSync(p, `${randomBytes(12).toString('hex')} ${process.pid}`)

interface Who { email: string; session: string; id: string }
function canvasRoot(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-pub-')))
  const dist = join(root, 'design', '.dist')
  mkdirSync(dist, { recursive: true })
  writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body>BUNDLE</body></html>')
  // `shows` makes the old all-scenes log a legacy board (D12)
  writeFileSync(join(dist, 'meta.json'), JSON.stringify({ name: 'Files', branding: true, rights: { main: 'comment', other: 'comment', ro: 'read' }, shows: { main: ['spec/alpha'] } }))
  return root
}
function account(data: string, email: string, name: string): Who {
  const s = claimInvite(data, createInvite(data, email).token, { password: 'long-enough-pass', name })
  return { email, session: s.session, id: opaqueId(data, email) }
}

let n = 0
const eid = (p: string) => `${p}-${Date.now().toString(36)}-${++n}x`
const create = (who: Who, files?: FileRef[], body?: string, extra: Record<string, unknown> = {}): CommentEvent =>
  ({ id: eid('e'), ts: Date.now(), type: 'create', commentId: eid('c'), frame: 'spec/alpha', anchor: {}, author: { email: who.email, name: 'X' }, ...(body !== undefined ? { body } : {}), ...(files ? { files } : {}), ...extra }) as CommentEvent

// ---- the password-gated canvas ---------------------------------------------------------------------------------------

describe('a published canvas behind a password gate', () => {
  const PORT = 5751
  const base = `http://localhost:${PORT}`
  let root = '', data = '', server: Server | null = null
  let owner: Who, member: Who, reader: Who, operator = ''
  let guest = ''

  const cookieH = (w: Who, extra: Record<string, string> = {}) => ({ cookie: `mv_s=${w.session}; mv_c=tok`, 'x-mv-c': 'tok', 'x-mv-as': w.id, 'sec-fetch-site': 'same-origin', ...extra })
  const bearerH = (s: string) => ({ authorization: `Bearer ${s}` })
  const put = (board: string, body: Buffer, headers: Record<string, string>, name = 'n.md', id = idOf(body)) =>
    fetch(`${base}/__mv/api/files/${board}/${id}`, { method: 'PUT', headers: { 'x-mv-name': encodeURIComponent(name), ...headers }, body: u8(body) })
  const touch = (board: string, id: string, headers: Record<string, string>, name = 'again.md') =>
    fetch(`${base}/__mv/api/files/${board}/${id}`, { method: 'PUT', headers: { 'x-mv-touch': '1', 'content-length': '0', 'x-mv-name': name, ...headers } })
  const get = (board: string, id: string, headers: Record<string, string> = {}, method = 'GET') => fetch(`${base}/__mv/api/files/${board}/${id}`, { method, headers })
  const post = (board: string, events: unknown[], headers: Record<string, string>) =>
    fetch(`${base}/__mv/api/comments/${board}`, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify({ events }) })
  const blobDir = (board: string) => join(data, 'files', board)

  beforeAll(async () => {
    root = canvasRoot()
    data = join(root, 'data')
    owner = account(data, 'owner@x.test', 'Owner')
    member = account(data, 'member@x.test', 'Member')
    reader = account(data, 'reader@x.test', 'Reader')
    process.env.MARVER_DATA_DIR = data
    process.env.MARVER_PASSWORD = PW
    process.env.MARVER_CLI_TOKEN = TOKEN
    server = await serve(root, PORT)
    operator = issueDeviceSession(data, TOKEN)!.token
    const g = await fetch(`${base}/__mv/auth`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${PW}`, redirect: 'manual' })
    guest = String(g.headers.get('set-cookie') ?? '').split(';')[0]
    expect(guest).toMatch(/=/)
  })
  afterAll(async () => {
    if (server) await new Promise((r) => server!.close(r))
    delete process.env.MARVER_DATA_DIR; delete process.env.MARVER_PASSWORD; delete process.env.MARVER_CLI_TOKEN
    rmSync(root, { recursive: true, force: true })
  })

  it('without gate passage: GET, HEAD and PUT are 401 JSON with no-store, never the gate page; a guest may not write', async () => {
    const b = md('gate')
    for (const [method, r] of [['GET', await get('main', idOf(b))], ['HEAD', await get('main', idOf(b), {}, 'HEAD')], ['PUT', await put('main', b, {})]] as const) {
      expect(r.status).toBe(401)
      expect(r.headers.get('cache-control')).toBe('no-store')
      if (method !== 'HEAD') expect(await r.json()).toMatchObject({ signIn: 'password' })
    }
    // past the password, an account is still needed to write: 401 with the way in
    const w = await put('main', b, { cookie: guest })
    expect(w.status).toBe(401)
    expect(await w.json()).toMatchObject({ signIn: 'password' })
    expect(existsSync(join(blobDir('main'), `${idOf(b)}.txt`))).toBe(false)
  })

  it('a cookie write pays CSRF, the site and the account; a malformed or dead Bearer beside a cookie is a cookie write', async () => {
    const b = md('csrf')
    const { 'x-mv-c': _c, ...noCsrf } = cookieH(member)
    expect(await (await put('main', b, noCsrf)).json()).toMatchObject({ code: 'csrf' })
    // `Bearer x.y` (a JWS shape) and a dead session beside the cookie used to skip the double-submit check
    expect((await put('main', b, { ...noCsrf, authorization: 'Bearer x.y' })).status).toBe(403)
    expect((await put('main', b, { ...noCsrf, authorization: 'Bearer deadsessiontoken' })).status).toBe(403)
    expect((await post('main', [create(member, undefined, 'hi')], { ...noCsrf, authorization: 'Bearer x.y' })).status).toBe(403)
    // another site: refused on both routes that take files
    expect((await put('main', b, cookieH(member, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403)
    expect((await put('main', b, cookieH(member, { 'sec-fetch-site': 'same-site' }))).status).toBe(403)
    expect((await post('main', [create(member, undefined, 'hi')], cookieH(member, { 'sec-fetch-site': 'cross-site' }))).status).toBe(403)
    // written as another account (another tab signed this browser in as someone else)
    const as = await put('main', b, cookieH(member, { 'x-mv-as': reader.id }))
    expect(as.status).toBe(409)
    expect(await as.json()).toMatchObject({ code: 'account' })
    const { 'x-mv-as': _a, ...noAs } = cookieH(member)
    expect((await put('main', b, noAs)).status).toBe(409)
    expect(existsSync(join(blobDir('main'), `${idOf(b)}.txt`))).toBe(false)
    // everything right: stored, the record names the uploader; a browser without fetch metadata is fine too
    const { 'sec-fetch-site': _s, ...noSite } = cookieH(member)
    expect((await put('main', b, noSite)).status).toBe(201)
    expect(JSON.parse(readFileSync(join(blobDir('main'), `${idOf(b)}.by.json`), 'utf8'))).toEqual({ first: member.id, keys: [member.id] })
    // the cookie and Bearer `seen` both still work (one rule, resolved once)
    expect((await post('main', [create(member, undefined, 'seen me')], cookieH(member))).status).toBe(200)
    for (const h of [cookieH(member), bearerH(member.session)]) {
      const r = await fetch(`${base}/__mv/api/seen`, { method: 'POST', headers: { 'content-type': 'application/json', ...h }, body: JSON.stringify({ board: 'main' }) })
      expect(r.status).toBe(204)
    }
  })

  it('rights: read-only refused, the operator restores on it; the legacy board is 404; a second PUT is 200 and touches', async () => {
    const b = md('ro')
    expect((await put('ro', b, cookieH(member))).status).toBe(403)
    expect((await put('ro', b, bearerH(member.session))).status).toBe(403)
    expect((await put('ro', b, bearerH(operator))).status).toBe(201)
    expect((await put('all-scenes', b, bearerH(operator))).status).toBe(404)
    expect((await get('all-scenes', idOf(b), cookieH(member))).status).toBe(404)
    // a second upload of the same bytes by someone else: 200, its record gains them, its clock is set again
    const c = md('again')
    expect((await put('main', c, cookieH(member))).status).toBe(201)
    const p = join(blobDir('main'), `${idOf(c)}.txt`)
    const old = (Date.now() - 3 * 86_400_000) / 1000; utimesSync(p, old, old)
    const again = await put('main', c, cookieH(reader), 'other name.md')
    expect(again.status).toBe(200)
    expect(await again.json()).toMatchObject({ id: idOf(c), name: 'other name.md' })
    expect(Date.now() - statSync(p).mtimeMs).toBeLessThan(60_000)
    expect(JSON.parse(readFileSync(join(blobDir('main'), `${idOf(c)}.by.json`), 'utf8'))).toEqual({ first: member.id, keys: [member.id, reader.id] })
    // a bad target is 400 whatever the method
    expect((await fetch(`${base}/__mv/api/files/main/nope`, { headers: cookieH(member) })).status).toBe(400)
  })

  it('a reader gets only what a live message names: unreferenced, other board, deleted, missing - one 404; headers as local', async () => {
    const b = md('served'), id = idOf(b)
    expect((await put('main', b, cookieH(member))).status).toBe(201)
    // uploaded, named by nothing yet: 404 even to its uploader
    const before = await get('main', id, cookieH(member))
    expect(before.status).toBe(404)
    expect(await before.json()).toEqual({ error: 'no such file' })
    const msg = create(member, [refOf(b, 'served.md')], 'see attached')
    expect((await post('main', [msg], cookieH(member))).status).toBe(200)
    // a guest past the password reads it; so do accounts; HEAD too
    for (const h of [{ cookie: guest }, cookieH(reader), bearerH(reader.session)]) {
      const r = await get('main', id, h)
      expect(r.status).toBe(200)
      expect(Buffer.from(await r.arrayBuffer()).equals(b)).toBe(true)
      expect(r.headers.get('content-type')).toBe('text/plain')
      expect(r.headers.get('cache-control')).toBe('private, no-store')
      expect(r.headers.get('x-content-type-options')).toBe('nosniff')
      expect(r.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox")
      expect(r.headers.get('cross-origin-resource-policy')).toBe('same-origin')
      expect(r.headers.get('content-disposition')).toMatch(/^attachment; filename\*=UTF-8''/)
    }
    const head = await get('main', id, { cookie: guest }, 'HEAD')
    expect(head.status).toBe(200)
    expect(head.headers.get('content-length')).toBe(String(b.length))
    // the same id on another board, an id nobody stored: 404
    expect((await get('other', id, cookieH(reader))).status).toBe(404)
    expect((await get('main', idOf(md('never')), cookieH(reader))).status).toBe(404)
    // the message deleted: gone with its words
    expect((await post('main', [{ id: eid('e'), ts: Date.now(), type: 'delete', commentId: msg.commentId, author: { email: member.email, name: 'X' } }], cookieH(member))).status).toBe(200)
    expect((await get('main', id, cookieH(reader))).status).toBe(404)
    // the log changed on disk by another writer (a restore): picked up on the next GET, no restart
    appendEvents(join(data, 'comments'), 'main', [create(owner, [refOf(b, 'restored.md')], 'restored')])
    expect((await get('main', id, cookieH(reader))).status).toBe(200)
    // a referenced blob whose bytes are gone: the same 404
    rmSync(join(blobDir('main'), `${id}.txt`))
    expect((await get('main', id, cookieH(reader))).status).toBe(404)
  })

  it('the attach rule: another\'s unreferenced blob answers as missing; a live one, your own and the operator\'s any are taken', async () => {
    const mine = md('mine'), theirs = md('theirs')
    expect((await put('main', mine, cookieH(member))).status).toBe(201)
    expect((await put('main', theirs, cookieH(reader))).status).toBe(201)
    // the reader names the member's blob, never shown anywhere: exactly a missing blob's answer
    const steal = await post('main', [create(reader, [refOf(mine)], 'mine now')], cookieH(reader))
    expect(steal.status).toBe(409)
    expect(await steal.json()).toEqual({ error: 'a file is not on this canvas any more - upload it again', missing: [idOf(mine)] })
    const ghost = await post('main', [create(reader, [refOf(md('ghost'))], 'ghost')], cookieH(reader))
    expect(ghost.status).toBe(409)
    expect(await ghost.json()).toEqual({ error: 'a file is not on this canvas any more - upload it again', missing: [idOf(md('ghost'))] })
    // your own, then a live one re-attached by someone else
    expect((await post('main', [create(member, [refOf(mine)], 'mine')], cookieH(member))).status).toBe(200)
    expect((await post('main', [create(reader, [refOf(mine, 'quoting.md')], 're-attached')], cookieH(reader))).status).toBe(200)
    // a ref that does not match what is stored (reachable only for an id one may attach): 400
    expect((await post('main', [create(reader, [{ ...refOf(theirs), size: theirs.length + 1 }], 'x')], cookieH(reader))).status).toBe(400)
    // the operator names any blob stored on the board (sync's backfill); one not stored stays missing
    const op = md('operator'), opRef = refOf(op)
    expect((await put('main', op, cookieH(member))).status).toBe(201)
    expect((await post('main', [create(owner, [opRef], 'from the repo')], bearerH(operator))).status).toBe(200)
    expect((await post('main', [create(owner, [refOf(md('nowhere'))], 'from the repo')], bearerH(operator))).status).toBe(409)
    // an accepted message touched its blob
    expect(Date.now() - statSync(join(blobDir('main'), `${opRef.id}.txt`)).mtimeMs).toBeLessThan(60_000)
    // the legacy log takes no files at all
    expect((await post('all-scenes', [{ id: eid('e'), ts: Date.now(), type: 'reply', commentId: eid('r'), parentId: 'nope-0000', author: { email: owner.email }, body: 'x', files: [opRef] }], bearerH(operator))).status).toBe(400)
  })

  it('the touch PUT: 200 with the ref for one you may attach, one 404 for missing and not yours, its clock set; never a body', async () => {
    const b = md('touch'), id = idOf(b)
    expect((await put('main', b, cookieH(member))).status).toBe(201)
    const p = join(blobDir('main'), `${id}.txt`)
    const old = (Date.now() - 5 * 86_400_000) / 1000; utimesSync(p, old, old)
    const t = await touch('main', id, cookieH(member))
    expect(t.status).toBe(200)
    expect(await t.json()).toEqual({ id, name: 'again.md', type: 'text/plain', size: b.length })
    expect(Date.now() - statSync(p).mtimeMs).toBeLessThan(60_000)
    // not theirs, and missing: the same answer
    const a = await touch('main', id, cookieH(reader)), m = await touch('main', idOf(md('absent')), cookieH(member))
    expect([a.status, m.status]).toEqual([404, 404])
    expect(await a.json()).toEqual(await m.json())
    // the account and the CSRF hold for a touch too; a touch with a body is refused
    expect((await touch('main', id, cookieH(member, { 'x-mv-as': reader.id }))).status).toBe(409)
    const withBody = await fetch(`${base}/__mv/api/files/main/${id}`, { method: 'PUT', headers: { ...cookieH(member), 'x-mv-touch': '1' }, body: u8(b) })
    expect(withBody.status).toBe(400)
    // once a live message names it, anyone who may comment there may touch it
    expect((await post('main', [create(member, [refOf(b)], 'live')], cookieH(member))).status).toBe(200)
    expect((await touch('main', id, cookieH(reader))).status).toBe(200)
  })

  it('the validator: files alone, 11 files, the content invariant across a batch, an asks-only edit, an old client\'s edit', async () => {
    const f = md('only'), ref = refOf(f)
    expect((await put('main', f, cookieH(member))).status).toBe(201)
    const only = create(member, [ref])
    expect((await post('main', [only], cookieH(member))).status).toBe(200)
    const eleven = Array.from({ length: 11 }, (_, i) => refOf(md(`eleven ${i}`)))
    expect(await (await post('main', [create(member, eleven, 'too many')], cookieH(member))).json()).toEqual({ error: 'Over 10 files' })
    expect((await post('main', [create(member, [], ' ')], cookieH(member))).status).toBe(400)
    // a words-only message cannot be emptied; a message with a file can lose its words
    const words = create(member, undefined, 'just words')
    expect((await post('main', [words], cookieH(member))).status).toBe(200)
    const edit = (c: CommentEvent, x: Record<string, unknown>) => ({ id: eid('e'), ts: Date.now(), type: 'edit', commentId: c.commentId, author: { email: member.email, name: 'X' }, ...x })
    expect((await post('main', [edit(words, { body: '' })], cookieH(member))).status).toBe(400)
    // judged as the batch leaves it: clearing the words and adding a file in one push passes
    expect((await post('main', [edit(words, { body: '' }), edit(words, { files: [ref] })], cookieH(member))).status).toBe(200)
    // an old client's files-less edit keeps the files: still served
    expect((await post('main', [edit(only, { body: 'now with words' })], cookieH(member))).status).toBe(200)
    expect((await post('main', [edit(words, { body: 'words again' }), edit(words, { files: [] })], cookieH(member))).status).toBe(200)
    expect((await get('main', ref.id, cookieH(reader))).status).toBe(200)
    // an asks-only edit keeps the words it never names - a person's, and Jam's on a Marver reply, synced by the operator
    expect((await post('main', [edit(words, { asks: true })], cookieH(member))).status).toBe(200)
    const thread = create(owner, undefined, 'a question for Marver')
    const marver = { id: `jam-e1-${eid('b')}`, ts: Date.now(), type: 'reply', commentId: `jam-r-${eid('m')}`, parentId: thread.commentId, author: { email: owner.email, name: 'Owner' }, body: 'Done - is this right?', agent: true }
    const asks = { id: `jam-f-e1-${eid('b')}`, ts: Date.now(), type: 'edit', commentId: marver.commentId, asks: true, author: { email: owner.email, name: 'Owner' }, agent: true }
    const synced = await post('main', [thread, marver, asks], bearerH(operator))
    expect(await synced.json()).toEqual({ accepted: 3 })
  })

  it('capabilities: files with uploads and gen; the canvas\'s room; mineFull never for the owner or operator', async () => {
    const caps = async (h: Record<string, string>) => ((await (await fetch(`${base}/__mv/api/capabilities?${FILES_CAP_QUERY}`, { headers: h })).json()) as any).files
    // a 0.42 shell does not ask, and is offered no files: its uploads name no account and would all be refused (r1 #7)
    for (const h of [cookieH(member), bearerH(operator)]) expect(((await (await fetch(`${base}/__mv/api/capabilities`, { headers: h })).json()) as any).files).toBeUndefined()
    const m = await caps(cookieH(member))
    expect(m).toMatchObject({ max: 10 * 2 ** 20, perMessage: 10, uploads: 2 })
    expect(m.gen).toMatch(/^[\w-]{1,64}$/)
    expect(m.full).toBeUndefined()
    expect(m.mineFull).toBeUndefined()
    expect((await caps(bearerH(operator))).gen).toBe(m.gen)
    expect(await caps({ cookie: guest })).toMatchObject({ max: 10 * 2 ** 20, gen: m.gen })
    expect(readFileSync(join(data, 'files', '.gen'), 'utf8')).toBe(m.gen)
  })

  it('two edits that together would empty a message: read, validated, touched and appended one at a time per board - the second is refused (r1 #5)', async () => {
    const f = md('race edit')
    expect((await put('main', f, cookieH(member))).status).toBe(201)
    const msg = create(member, [refOf(f)], 'words')
    expect((await post('main', [msg], cookieH(member))).status).toBe(200)
    const edit = (x: Record<string, unknown>, k: number) => ({ id: eid('e'), ts: Date.now() + k, type: 'edit', commentId: msg.commentId, author: { email: member.email, name: 'X' }, ...x })
    // the blob's lock held: the edit that keeps the file (and clears the words) waits in its touch
    const lock = join(blobDir('main'), `${idOf(f)}.lock`)
    holdLock(lock)
    const a = post('main', [edit({ body: '', files: [refOf(f)] }, 0)], cookieH(member))
    await sleep(250)
    // the edit that clears the files (and keeps the words) - alone, each is fine against the log as it was
    let bDone = false
    const b = post('main', [edit({ files: [] }, 1)], cookieH(member)).then((r) => { bDone = true; return r })
    await sleep(250)
    expect(bDone).toBe(false)
    unlinkSync(lock)
    const [ra, rb] = await Promise.all([a, b])
    expect(ra.status).toBe(200)
    expect(rb.status).toBe(400)
    expect((await rb.json()).error).toMatch(/needs words or files/)
    const m = replay(readLog(join(data, 'comments'), 'main')).find((t) => t.id === msg.commentId)!
    expect(m.files).toEqual([refOf(f)])
  })

  it('another process\'s write section on a board (its lock file beside the log) is waited for, then the write lands (r1 #5)', async () => {
    const lock = join(data, 'comments', 'main.lock')
    holdLock(lock)
    let done = false
    const w = post('main', [create(member, undefined, 'after the other process')], cookieH(member)).then((r) => { done = true; return r })
    await sleep(300)
    expect(done).toBe(false)
    unlinkSync(lock)
    expect((await w).status).toBe(200)
    expect(existsSync(lock)).toBe(false)
  })

  it('a busy blob lock is 503, retryable - the touch PUT and the comment write alike, never 404 or 409 missing (r1 #6)', async () => {
    const f = md('busy touch')
    expect((await put('main', f, cookieH(member))).status).toBe(201)
    const lock = join(blobDir('main'), `${idOf(f)}.lock`)
    holdLock(lock)
    const [t, p] = await Promise.all([touch('main', idOf(f), cookieH(member)), post('main', [create(member, [refOf(f)], 'busy')], cookieH(member))])
    expect(t.status).toBe(503)
    expect(await t.json()).toEqual({ error: 'the file store is busy - try again' })
    expect(p.status).toBe(503)
    expect((await p.json()).missing).toBeUndefined()
    expect(existsSync(lock)).toBe(true)
    unlinkSync(lock)
    expect((await touch('main', idOf(f), cookieH(member))).status).toBe(200)
    expect((await post('main', [create(member, [refOf(f)], 'not busy')], cookieH(member))).status).toBe(200)
    // a blob that is genuinely not there is still the 404 / 409 missing
    const gone = md('never stored')
    expect((await touch('main', idOf(gone), cookieH(member))).status).toBe(404)
  }, 30_000)

  it('a board named like an inherited property (`constructor`) is not published: its retained log\'s blob is never served, nobody writes there (r1 #10)', async () => {
    const f = md('ctor')
    appendEvents(join(data, 'comments'), 'constructor', [create(member, [refOf(f)], 'retained')])
    mkdirSync(blobDir('constructor'), { recursive: true })
    writeFileSync(join(blobDir('constructor'), `${idOf(f)}.json`), JSON.stringify({ type: 'text/plain', size: f.length }))
    writeFileSync(join(blobDir('constructor'), `${idOf(f)}.txt`), f)
    for (const h of [cookieH(member), cookieH(owner), bearerH(operator), { cookie: guest }]) {
      expect((await get('constructor', idOf(f), h)).status).toBe(404)
      expect((await fetch(`${base}/__mv/api/comments/constructor`, { headers: h })).status).toBe(404)
    }
    expect((await put('constructor', md('ctor 2'), bearerH(operator))).status).toBe(403)
    expect((await touch('constructor', idOf(f), bearerH(operator))).status).toBe(403)
    expect((await post('constructor', [create(member, undefined, 'hi')], cookieH(member))).status).toBe(403)
    expect(existsSync(join(blobDir('constructor'), `${idOf(md('ctor 2'))}.txt`))).toBe(false)
  })
})

describe('can: own board names only (r1 #10)', () => {
  it('an inherited name - `constructor`, or one a polluted prototype carries - is never readable or commentable', () => {
    const user = { email: 'm@x.test', role: 'member' } as any
    const rights = JSON.parse('{"main":"comment"}') as Record<string, 'read' | 'comment'>
    for (const b of ['constructor', 'hasownproperty', 'valueof', 'tostring', 'isprototypeof', 'propertyisenumerable', 'tolocalestring']) {
      expect(/^[a-z0-9][a-z0-9-]*$/.test(b)).toBe(true)
      expect(can(user, rights, b, 'read')).toBe(false)
      expect(can(user, rights, b, 'comment')).toBe(false)
    }
    const polluted = Object.assign(Object.create({ sneaky: 'comment' }), { main: 'comment' }) as Record<string, 'read' | 'comment'>
    expect(can(user, polluted, 'sneaky', 'read')).toBe(false)
    expect(can(user, polluted, 'sneaky', 'comment')).toBe(false)
    expect(can(user, polluted, 'main', 'read')).toBe(true)
    expect(can(user, polluted, 'main', 'comment')).toBe(true)
  })
})

// ---- the identity-gated canvas ---------------------------------------------------------------------------------------

describe('a published canvas behind an identity gate', () => {
  const PORT = 5752
  const base = `http://localhost:${PORT}`
  let root = '', data = '', server: Server | null = null
  let member: Who

  beforeAll(async () => {
    root = canvasRoot()
    data = join(root, 'data')
    account(data, 'owner@x.test', 'Owner')
    member = account(data, 'member@x.test', 'Member')
    process.env.MARVER_DATA_DIR = data
    process.env.MARVER_ID_ISSUER = 'https://id.example.test'
    process.env.MARVER_PUBLIC_ORIGIN = base
    server = await serve(root, PORT)
  })
  afterAll(async () => {
    if (server) await new Promise((r) => server!.close(r))
    delete process.env.MARVER_DATA_DIR; delete process.env.MARVER_ID_ISSUER; delete process.env.MARVER_PUBLIC_ORIGIN
    rmSync(root, { recursive: true, force: true })
  })

  it('signed out: 401 JSON for GET, HEAD and PUT; a member writes and reads; removed mid-session, 401 again', async () => {
    const b = md('identity'), id = idOf(b)
    const url = `${base}/__mv/api/files/main/${id}`
    for (const method of ['GET', 'HEAD', 'PUT']) {
      const r = await fetch(url, { method, ...(method === 'PUT' ? { body: u8(b) } : {}) })
      expect(r.status).toBe(401)
      expect(r.headers.get('cache-control')).toBe('no-store')
      if (method !== 'HEAD') expect(await r.json()).toMatchObject({ signIn: 'marver-id' })
    }
    const h = { cookie: `mv_s=${member.session}; mv_c=tok`, 'x-mv-c': 'tok', 'x-mv-as': member.id, 'sec-fetch-site': 'same-origin' }
    expect((await fetch(url, { method: 'PUT', headers: { ...h, 'x-mv-name': 'id.md' }, body: u8(b) })).status).toBe(201)
    const ev = create(member, [refOf(b)], 'through the identity gate')
    expect((await fetch(`${base}/__mv/api/comments/main`, { method: 'POST', headers: { ...h, 'content-type': 'application/json' }, body: JSON.stringify({ events: [ev] }) })).status).toBe(200)
    expect((await fetch(url, { headers: h })).status).toBe(200)
    // blocked: the gate stops the next request, whatever the method
    setBlocked(data, member.email, true)
    for (const method of ['GET', 'HEAD', 'PUT']) {
      const r = await fetch(url, { method, headers: h, ...(method === 'PUT' ? { body: u8(b) } : {}) })
      expect(r.status).toBe(401)
    }
  })
})

// ---- pure: the content invariant and the mail's words -----------------------------------------------------------------

describe('contentless (D7) and the mail for a message of files', () => {
  const by = { email: 'a@x.test', name: 'A' }
  const ref = refOf(md('pure'))
  const c = { id: 'e-create1', ts: 1_700_000_000_000, type: 'create', commentId: 'c-1', body: 'words', author: by } as CommentEvent
  const e = (x: Record<string, unknown>, k = 1) => ({ id: `e-edit-${k}`, ts: 1_700_000_000_000 + k, type: 'edit', commentId: 'c-1', author: by, ...x }) as CommentEvent
  it('judges each message as the whole batch leaves it; deleted messages and asks-only edits pass', () => {
    expect([...contentless([c], [e({ body: '' })])]).toEqual(['c-1'])
    expect(contentless([c], [e({ body: '' }), e({ files: [ref] }, 2)]).size).toBe(0)
    expect([...contentless([c], [e({ files: [ref] }), e({ body: '' }, 2), e({ files: [] }, 3)])]).toEqual(['c-1'])
    expect(contentless([c], [e({ asks: true })]).size).toBe(0)
    expect(contentless([c], [e({ body: '' }), { id: 'e-del', ts: 1_700_000_000_009, type: 'delete', commentId: 'c-1', author: by } as CommentEvent]).size).toBe(0)
    // an event already in the log is a retry, never judged again
    const bad = e({ body: '' })
    expect(contentless([c, bad], [bad]).size).toBe(0)
  })
  it('a message of files alone mails "sent 1 file" / "sent N files", never a file name', () => {
    expect(snippetOf({ body: '', files: [ref] })).toBe('sent 1 file')
    expect(snippetOf({ files: [ref, { ...ref, id: idOf(md('x')) }] })).toBe('sent 2 files')
    expect(snippetOf({ body: 'hello', files: [ref] })).toBe('hello')
    const now = Date.now()
    const root = { id: 'e-r1', ts: now, type: 'create', commentId: 'c-r', body: 'q', author: { email: 'b@x.test', name: 'B' } } as CommentEvent
    const reply = { id: 'e-r2', ts: now, type: 'reply', commentId: 'r-1', parentId: 'c-r', author: by, files: [{ ...ref, name: 'secret-plan.md' }] } as CommentEvent
    const jobs = [...activityJobs('main', [reply], [root, reply], () => true, now).values()]
    expect(jobs).toHaveLength(1)
    expect(jobs[0].snippet).toBe('sent 1 file')
    expect(JSON.stringify(jobs)).not.toContain('secret-plan')
  })
})
