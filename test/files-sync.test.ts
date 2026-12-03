import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendEvents, readLog, type CommentEvent } from '../src/server/comments.ts'
import { chunkEvents, heldWords, inDependencyOrder, liveRefs, notSentWords, POST_BYTES, PULL_FILES, pullInto, readHeld, readHeldFiles, readSyncFiles, saveCollab, serverCapabilities, syncOnce, unauthorized } from '../src/server/sync.ts'
import { commentsCommand } from '../src/cli/comments.ts'
import { localStore, storeFile, verifyRef } from '../src/server/files.ts'
import { validateEvents } from '../src/server/collab.ts'
import { serve } from '../src/server/serve.ts'
import { claimInvite, createInvite, issueDeviceSession, opaqueId } from '../src/server/auth.ts'
import { deletedMessages, replay } from '../src/shared/events.ts'
import { hasContent, imageSize, parseFilesCap, sameStored, sniffType, type FileRef, type FileType } from '../src/shared/files.ts'

// 0.42 files (plan specs/42-files-build-plan.md section 8, package A): sync holds every event carrying files from a
// server that does not store them, every file over the server's max, and what depends on a held event - so nothing
// files-bearing ever reaches an older validator, which would refuse it and with it the whole chunk of 100.

const owner = { email: 'nic@test.dev', name: 'Nic', role: 'owner' as const, createdAt: 0 }
const MB = 2 ** 20
let clock = Date.now() - 3_600_000
const tick = () => (clock += 10)
const made = new Map<string, FileRef>()
const ref = (n: number, size = 1000): FileRef => { const r: FileRef = { id: `f-${n.toString(16).padStart(64, '0')}`, name: `shot-${n}.png`, type: 'image/png', size, w: 64, h: 64 }; made.set(r.id, r); return r }
// ids as the published validator takes them (8-64 char tokens): `m('t1')` is message t1's id, `ev-…` its event's
const m = (id: string) => `msg-${id}-0000`
const create = (id: string, o: Partial<CommentEvent> = {}): CommentEvent => ({ id: `ev-${m(id)}`, ts: tick(), type: 'create', commentId: m(id), frame: 'demo/hero', board: 'main', author: { email: owner.email, name: owner.name }, body: `about ${id}`, ...o })
const reply = (id: string, parent: string, o: Partial<CommentEvent> = {}): CommentEvent => ({ id: `ev-${m(id)}`, ts: tick(), type: 'reply', commentId: m(id), parentId: m(parent), board: 'main', author: { email: owner.email, name: owner.name }, body: `re ${id}`, ...o })
const edit = (msg: string, o: Partial<CommentEvent> = {}): CommentEvent => ({ id: `ed-${msg}-${Math.random().toString(36).slice(2, 8)}`, ts: tick(), type: 'edit', commentId: m(msg), author: { email: owner.email, name: owner.name }, ...o })
const resolve = (thread: string): CommentEvent => ({ id: `rs-${thread}-${Math.random().toString(36).slice(2, 8)}`, ts: tick(), type: 'resolve', commentId: m(thread) })
const me = { email: owner.email }
const whys = (held: { id: string; why: string }[]) => Object.fromEntries(held.map((h) => [h.id, h.why]))
/** A 0.43 canvas's capability answer (Codex code r1 #7): `files` only to a client that asks with `?files=2`
 *  (FILES_CAP_QUERY) - a 0.42 shell, asking without it, is never offered uploads it cannot make. */
const capsAnswer = (p: string, caps: Record<string, unknown>) => { if (p === 'capabilities?files=2') return caps; const { files: _f, ...rest } = caps; return rest }
const isCaps = (p: string) => p === 'capabilities' || p.startsWith('capabilities?')

/** A published canvas behind a fake fetch: a 0.42 one (it refuses any `files`), or - when the answer announces
 *  `files` - the real validator, which takes them (0.43). Every POST body is kept. */
function canvas(caps: Record<string, unknown>) {
  const events: CommentEvent[] = [], batches: CommentEvent[][] = []
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const send = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    const p = String(url).replace('http://canvas.test/__mv/api/', '')
    if (isCaps(p)) return send(200, capsAnswer(p, caps))
    if (p === 'boards') return send(200, { rights: { main: 'comment' } })
    if (p === 'me') return send(200, { id: 'a'.repeat(24), operator: true })
    if (p === 'comments/main' && options?.method !== 'POST') return send(200, { events })
    // a canvas that takes files (0.43) holds every blob these tests name: a touch finds it
    const blob = /^files\/main\/(f-[0-9a-f]{64})$/.exec(p)
    if (blob && options?.method === 'PUT' && caps.files && made.has(blob[1])) { const { name: _n, ...stored } = made.get(blob[1])!; return send(200, { ...stored, name: 'x.png' }) }
    if (p === 'comments/main' && options?.method === 'POST') {
      const incoming = JSON.parse(String(options.body)).events as CommentEvent[]
      batches.push(incoming)
      const takesFiles = !!caps.files
      const bad = !takesFiles && incoming.some((e) => e.files !== undefined) ? 'this canvas does not take files yet' : validateEvents(incoming, events, owner, 'main', { operator: true })
      if (bad) return send(400, { error: bad })
      events.push(...incoming); return send(200, { accepted: incoming.length })
    }
    return send(404, {})
  })
  return { events, batches, url: 'http://canvas.test', close: () => fetchMock.mockRestore() }
}

describe('serverCapabilities: files', () => {
  const answer = (body: unknown, type = 'application/json', status = 200) => vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } }))
  it('reads { max, perMessage, full } when every number is a positive integer', async () => {
    const m = answer({ delete: true, files: { max: 10 * MB, perMessage: 10, full: true } })
    try { expect(await serverCapabilities('http://canvas.test')).toEqual({ delete: true, files: { max: 10 * MB, perMessage: 10, full: true } }) } finally { m.mockRestore() }
  })
  it('keeps uploads and gen (0.43, the shared parser)', async () => {
    const m = answer({ delete: true, files: { max: 10 * MB, perMessage: 10, uploads: 2, gen: 'g-1', mineFull: true } })
    try { expect((await serverCapabilities('http://canvas.test')).files).toEqual({ max: 10 * MB, perMessage: 10, uploads: 2, gen: 'g-1', mineFull: true }) } finally { m.mockRestore() }
  })
  it('a pre-0.42 answer (no files), an older server (404) and a gate page all mean no files', async () => {
    for (const [body, type, status] of [[{ delete: true, agentEvents: true }, 'application/json', 200], [{ error: 'unknown' }, 'application/json', 404], ['<html>sign in</html>', 'text/html', 200]] as const) {
      const m = answer(body, type, status)
      try { expect((await serverCapabilities('http://canvas.test')).files).toBeUndefined() } finally { m.mockRestore() }
    }
  })
  it('asks with ?files=2 (FILES_CAP_QUERY): a 0.43 canvas names files only then', async () => {
    const m = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url) => Response.json(capsAnswer(String(url).replace('http://canvas.test/__mv/api/', ''), { delete: true, files: { max: 10 * MB, perMessage: 10 } })))
    try {
      expect(await serverCapabilities('http://canvas.test/')).toEqual({ delete: true, files: { max: 10 * MB, perMessage: 10 } })
      expect(String(m.mock.calls[0][0])).toBe('http://canvas.test/__mv/api/capabilities?files=2')
    } finally { m.mockRestore() }
  })
  it('anything but positive safe integers is no files; full counts only when true', () => {
    for (const bad of [null, true, [], 'yes', {}, { max: 0, perMessage: 10 }, { max: -1, perMessage: 10 }, { max: 1.5, perMessage: 10 }, { max: '10', perMessage: 10 }, { max: 10 }, { max: 10, perMessage: 0 }, { max: 2 ** 60, perMessage: 10 }])
      expect(parseFilesCap(bad)).toBeUndefined()
    expect(parseFilesCap({ max: 5, perMessage: 2, full: 'yes' })).toEqual({ max: 5, perMessage: 2 })
    expect(parseFilesCap({ max: 5, perMessage: 2, extra: 1 })).toEqual({ max: 5, perMessage: 2 })
  })
})

describe('unauthorized: files', () => {
  it("holds every event with a files key against a server without files ('no-files') - create, reply, edit, an empty list too", () => {
    const t = create('t1', { files: [ref(1)] }), plain = create('t2'), r = reply('r1', 't2', { files: [ref(2)] }), clear = edit('t2', { files: [] })
    const held = unauthorized([t, plain, r, clear], [], me, { operator: true })
    expect(whys(held)).toEqual({ [t.id]: 'no-files', [r.id]: 'no-files', [clear.id]: 'no-files' })
    // no caps at all is no files too
    expect(whys(unauthorized([t], [], me))).toEqual({ [t.id]: 'no-files' })
    expect(heldWords(held)).toEqual(['3 events kept local: this canvas takes no files here - publish it with marver 0.43 or later (the old all-scenes threads take none)'])
  })
  it("holds a file over the server's max ('too-big-for-canvas'); one within it goes", () => {
    const files = { max: 10 * MB, perMessage: 10 }
    const big = create('big', { files: [ref(1, 1000), ref(2, 25 * MB)] }), ok = create('ok', { files: [ref(3, 10 * MB)] })
    const held = unauthorized([big, ok], [], me, { operator: true, files })
    expect(whys(held)).toEqual({ [big.id]: 'too-big-for-canvas' })
    expect(heldWords(held)).toEqual(['1 create kept local: a file is larger than this canvas takes'])
    // more files than a message takes there, or a list that is not one, would refuse the chunk too; no files is no hold
    const many = create('many', { files: Array.from({ length: 3 }, (_, i) => ref(10 + i)) }), bad = create('bad', { files: null as never }), none = create('none')
    expect(whys(unauthorized([many, bad, none], [], me, { operator: true, files: { max: 10 * MB, perMessage: 2 } }))).toEqual({ [many.id]: 'too-big-for-canvas', [bad.id]: 'too-big-for-canvas' })
  })
  it('a held create holds its replies, their edits and the resolve; a held reply holds only what targets it', () => {
    const t = create('t1', { files: [ref(1)] }), r = reply('r1', 't1'), e = edit('r1', { body: 'fixed' }), rs = resolve('t1')
    expect(whys(unauthorized([t, r, e, rs], [], me, { operator: true }))).toEqual({ [t.id]: 'no-files', [r.id]: 'thread-kept-here', [e.id]: 'thread-kept-here', [rs.id]: 'thread-kept-here' })
    const t2 = create('t2'), withFile = reply('r2', 't2', { files: [ref(2)] }), editOf = edit('r2', { body: 'better' }), sibling = reply('r3', 't2'), rs2 = resolve('t2')
    expect(whys(unauthorized([t2, withFile, editOf, sibling, rs2], [], me, { operator: true }))).toEqual({ [withFile.id]: 'no-files', [editOf.id]: 'thread-kept-here' })
  })
  it("'depends-on-held': every later edit of a message with a held edit - { body: '' } after a held files edit never empties the published message", () => {
    const t = create('t1')
    const early = edit('t1', { body: 'first words' })
    const filesEdit = edit('t1', { body: '', files: [ref(1)] })
    const emptied = edit('t1', { body: '' })
    const later = edit('t1', { body: 'again' })
    const other = edit('t9', { body: 'another message' })
    const held = unauthorized([t, early, filesEdit, emptied, later, other], [create('t9')], me, { operator: true })
    expect(whys(held)).toEqual({ [filesEdit.id]: 'no-files', [emptied.id]: 'depends-on-held', [later.id]: 'depends-on-held' })
    expect(heldWords(held)).toContain('2 edits kept local: an earlier change to this comment is kept local')
    // by time, not by array order: an edit written earlier but listed after stays free
    const a = edit('t1', { body: 'x', files: [ref(2)] }), b = { ...edit('t1', { body: 'older' }), ts: a.ts - 5 }
    expect(whys(unauthorized([t, a, b], [], me, { operator: true }))).toEqual({ [a.id]: 'no-files' })
  })
  it("'needs-held-change': an earlier edit that clears the words stays when the later one that adds the files is held - the server never replays an empty message", () => {
    const t = create('t1'), cleared = edit('t1', { body: '' }), withFiles = edit('t1', { files: [ref(1)] }), after = edit('t1', { body: 'and words' })
    const held = unauthorized([t, cleared, withFiles], [], me, { operator: true })
    expect(whys(held)).toEqual({ [cleared.id]: 'needs-held-change', [withFiles.id]: 'no-files' })
    expect(heldWords(held)).toContain('1 edit kept local: without a later change kept local it would leave the comment empty')
    // the message already on the server: the same, judged against what it holds; and every later edit waits behind it
    const there = create('t2'), c2 = edit('t2', { body: '' }), f2 = edit('t2', { files: [ref(2)] }), a2 = edit('t2', { body: 'more' })
    expect(whys(unauthorized([c2, f2, a2], [there], me, { operator: true }, [there]))).toEqual({ [c2.id]: 'needs-held-change', [f2.id]: 'no-files', [a2.id]: 'depends-on-held' })
    // an earlier edit that leaves words, or a clear the server's own files already cover, goes
    const words = { ...edit('t1', { body: 'other words' }), ts: withFiles.ts - 1 }
    expect(whys(unauthorized([t, words, withFiles], [], me, { operator: true }))).toEqual({ [withFiles.id]: 'no-files' })
    const hasFile = create('t3', { files: [ref(3)] }), c3 = edit('t3', { body: '' })
    expect(unauthorized([c3], [hasFile], me, { operator: true, files: { max: 10 * MB, perMessage: 10 } }, [hasFile])).toEqual([])
    // a clear whose words come back in a later edit that is sent: nothing to hold
    expect(unauthorized([t, cleared, after], [], me, { operator: true })).toEqual([])
    // deleted there: nothing to empty
    const gone: CommentEvent = { id: `del-${m('t4')}`, ts: tick(), type: 'delete', commentId: m('t4') }
    const t4 = create('t4'), c4 = edit('t4', { body: '' })
    expect(unauthorized([c4], [t4, gone], me, { operator: true }, [t4, gone])).toEqual([])
  })
  it('a later edit of a message whose edit is held for any reason waits too', () => {
    const t = create('t1'), long = edit('t1', { body: 'x'.repeat(10_001) }), after = edit('t1', { body: 'short' })
    expect(whys(unauthorized([t, long, after], [], me, { operator: true }))).toEqual({ [long.id]: 'body-refused', [after.id]: 'depends-on-held' })
  })
  it("files checks win over the author checks' early continues: Marver's publishable reply, and no account known", () => {
    const t = create('t1')
    const marver = reply('r1', 't1', { agent: true, agentMeta: { devUser: 'Nic' }, files: [ref(1)] })
    const log = [t]
    expect(whys(unauthorized([marver], log, me, { operator: true, agentEvents: true }))).toEqual({ [marver.id]: 'no-files' })
    // without files the same reply goes (the early continue)
    const { files: _f, ...plain } = marver
    expect(unauthorized([plain as CommentEvent], log, me, { operator: true, agentEvents: true })).toEqual([])
    // no address and no id here: everything else is the server's to decide - not files
    const anyone = create('t2', { files: [ref(2)], author: { email: 'someone@else.test' } })
    expect(whys(unauthorized([anyone], [], undefined, { operator: true }))).toEqual({ [anyone.id]: 'no-files' })
    expect(unauthorized([create('t3', { author: { email: 'someone@else.test' } })], [], undefined, { operator: true })).toEqual([])
  })
})

describe('syncOnce: files never reach a server without them', () => {
  it('across the 100-event chunk boundary the held events never reach the POST, and the rest goes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-files-sync-')), dir = join(root, 'design/comments'), remote = canvas({ delete: true })
    try {
      const evs: CommentEvent[] = []
      for (let i = 0; i < 150; i++) {
        // files-bearing creates either side of the boundary (98-103), a files-only reply in the second chunk
        const withFiles = i >= 98 && i <= 103
        evs.push(create(`t${i}`, withFiles ? { files: [ref(i)] } : {}))
      }
      const rok = reply('rok', 't10'), dep = reply('dep', 't100')
      evs.push(reply('rf', 't10', { body: '', files: [ref(500)] }), rok)
      evs.push(dep)                                                     // a reply in a held thread
      const fe = edit('t20', { files: [ref(501)] }), empty = edit('t20', { body: '' })
      evs.push(fe, empty)                                               // an edit after a held files edit
      appendEvents(dir, 'main', evs)
      const before = JSON.stringify(readLog(dir, 'main'))
      const out = await syncOnce(root, { url: remote.url, token: 't', email: owner.email, operator: true })
      const sent = remote.batches.flat()
      expect(remote.batches.length).toBe(2)
      expect(sent.some((e) => e.files !== undefined)).toBe(false)
      expect(sent.map((e) => e.id)).not.toContain(empty.id)
      expect(sent.map((e) => e.id)).not.toContain(dep.id)
      expect(sent.map((e) => e.id)).toContain(rok.id)
      // 6 creates + the files reply + the reply in a held thread + the files edit + the edit after it
      expect(out.main).toEqual({ pulled: 0, pushed: 144 + 1, held: 10 })
      expect(new Set(readHeld(root).main.map((h) => h.why))).toEqual(new Set(['no-files', 'thread-kept-here', 'depends-on-held']))
      // the log is untouched: held events stay, for the next sync once the canvas takes files
      expect(JSON.stringify(readLog(dir, 'main'))).toBe(before)
      // a second exchange is as clean: nothing refused, nothing new sent
      remote.batches.length = 0
      expect((await syncOnce(root, { url: remote.url, token: 't', email: owner.email, operator: true })).main).toMatchObject({ pushed: 0, held: 10 })
      expect(remote.batches).toEqual([])
    } finally { remote.close(); rmSync(root, { recursive: true, force: true }) }
  })
  it('an edit clearing the words is not sent while the later edit adding the files is held: the published message never ends empty (batch order, Codex #7)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-files-sync-order-')), dir = join(root, 'design/comments'), remote = canvas({ delete: true })
    try {
      // one message already published, one new in this batch: each cleared, then given a file, in one local batch
      const old = create('old')
      remote.events.push(old)
      appendEvents(dir, 'main', [old])
      const fresh = create('new'), clearOld = edit('old', { body: '' }), fileOld = edit('old', { files: [ref(1)] }), clearNew = edit('new', { body: '' }), fileNew = edit('new', { files: [ref(2)] })
      appendEvents(dir, 'main', [fresh, clearOld, fileOld, clearNew, fileNew])
      const out = await syncOnce(root, { url: remote.url, token: 't', email: owner.email, operator: true })
      expect(out.main).toEqual({ pulled: 0, pushed: 1, held: 4 })
      expect(remote.batches.flat().map((e) => e.id)).toEqual([fresh.id])
      expect(whys(readHeld(root).main)).toEqual({ [clearOld.id]: 'needs-held-change', [fileOld.id]: 'no-files', [clearNew.id]: 'needs-held-change', [fileNew.id]: 'no-files' })
      // what the published canvas replays: both messages keep their words
      expect(replay(remote.events).map((t) => [t.id, t.body])).toEqual([[m('old'), 'about old'], [m('new'), 'about new']])
      // once the canvas takes files, all four go and it ends as the local log does
      remote.close()
      const takes = canvas({ delete: true, files: { max: 10 * MB, perMessage: 10 } })
      try {
        takes.events.push(old, fresh)
        expect((await syncOnce(root, { url: takes.url, token: 't', email: owner.email, operator: true })).main).toEqual({ pulled: 0, pushed: 4 })
        expect(readHeld(root).main).toBeUndefined()
      } finally { takes.close() }
    } finally { remote.close(); rmSync(root, { recursive: true, force: true }) }
  })
  it("against a canvas that takes files: what fits goes, a file over its max stays ('too-big-for-canvas')", async () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-files-sync-cap-')), dir = join(root, 'design/comments'), remote = canvas({ delete: true, files: { max: 10 * MB, perMessage: 10 } })
    try {
      const fits = create('fit', { files: [ref(1, 2 * MB)] }), big = create('big', { files: [ref(2, 25 * MB)] })
      appendEvents(dir, 'main', [fits, big])
      expect((await syncOnce(root, { url: remote.url, token: 't', email: owner.email, operator: true })).main).toEqual({ pulled: 0, pushed: 1, held: 1 })
      expect(remote.batches.flat().map((e) => e.id)).toEqual([fits.id])
      expect(readHeld(root).main).toEqual([{ id: big.id, type: 'create', why: 'too-big-for-canvas' }])
    } finally { remote.close(); rmSync(root, { recursive: true, force: true }) }
  })
})

// ---- 0.43: files on published canvases (plan specs/43 section 7) ------------------------------------------------------
// Against a stub canvas (node:http) that keeps the published contract: the capability with files { max, perMessage,
// uploads, gen }; PUT files/<board>/<id> (a touch: 200 with the FileRef or 404; the bytes: 201/200, or 413/415/507);
// GET of a file a live message names; POST comments with 409 { missing }, the 100-event and 256 KB limits and the
// content invariant. Package S's real route replaces it in part 2.

type Fault = number | 'redirect' | 'slow' | 'wrong' | 'more' | 'cut'
interface Blob { bytes: Buffer; stored: { type: FileType; size: number; w?: number; h?: number } }

async function published(o: { rights?: Record<string, 'read' | 'comment'>; operator?: boolean; gen?: string; max?: number; legacy?: { board: string; frames: string[] } } = {}) {
  const state = {
    rights: o.rights ?? { main: 'comment' as const }, operator: o.operator ?? true, gen: o.gen ?? 'gen-one', max: o.max ?? 10 * MB,
    events: {} as Record<string, CommentEvent[]>, blobs: {} as Record<string, Map<string, Blob>>,
    /** every request as `METHOD what board/id`, in order */
    log: [] as string[], posts: [] as CommentEvent[][],
    putFault: new Map<string, number>(), getFault: new Map<string, Fault>(),
  }
  const blobsOf = (b: string) => (state.blobs[b] ??= new Map())
  const eventsOf = (b: string) => (state.events[b] ??= [])
  const live = (b: string) => new Set(liveRefs(eventsOf(b)).map((r) => r.id))
  const srv: Server = createServer((req, res) => {
    const send = (status: number, body: unknown) => { if (!res.headersSent) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(body)) } }
    const p = (req.url ?? '').replace(/^\/__mv\/api\//, '')
    const read = () => new Promise<Buffer>((done) => { const parts: Buffer[] = []; req.on('data', (c) => parts.push(c)); req.on('end', () => done(Buffer.concat(parts))) })
    if (isCaps(p)) return send(200, capsAnswer(p, { delete: true, agentEvents: true, drawAnchors: true, files: { max: state.max, perMessage: 10, uploads: 2, gen: state.gen } }))
    if (p === 'boards') return send(200, { rights: state.rights, ...(o.legacy ? { legacy: o.legacy } : {}) })
    if (p === 'me') return send(200, { id: 'a'.repeat(24), operator: state.operator })
    const file = /^files\/([a-z0-9-]+)\/(f-[0-9a-f]{64})$/.exec(p)
    if (file && req.method === 'PUT') {
      const [, b, id] = file
      const touch = req.headers['x-mv-touch'] === '1'
      state.log.push(`PUT ${touch ? 'touch' : 'bytes'} ${b}/${id}`)
      if (!(state.rights[b] === 'comment' || (state.operator && b in state.rights))) return void read().then(() => send(403, { error: 'forbidden' }))
      const name = decodeURIComponent(String(req.headers['x-mv-name'] ?? 'file'))
      if (touch) {
        // a touch never carries a body
        if (req.headers['content-length'] !== '0') return void read().then(() => send(400, { error: 'a touch has no body' }))
        const have = blobsOf(b).get(id)
        return void read().then(() => (have ? send(200, { id, name, ...have.stored }) : send(404, { error: 'no such file' })))
      }
      return void read().then((bytes) => {
        const fault = state.putFault.get(id)
        if (fault) return send(fault, { error: 'refused' })
        if (bytes.length > state.max) return send(413, { error: 'Over 10 MB' })
        if (`f-${createHash('sha256').update(bytes).digest('hex')}` !== id) return send(400, { error: 'the bytes do not match the file id' })
        const type = sniffType(bytes, name)
        if (!type) return send(415, { error: "Can't attach" })
        const existed = blobsOf(b).has(id)
        const dims = imageSize(bytes, type)
        const stored = { type, size: bytes.length, ...(dims ? dims : {}) }
        blobsOf(b).set(id, { bytes, stored })
        send(existed ? 200 : 201, { id, name, ...stored })
      })
    }
    if (file && req.method === 'GET') {
      const [, b, id] = file
      state.log.push(`GET file ${b}/${id}`)
      const have = blobsOf(b).get(id)
      if (!have || !live(b).has(id)) return send(404, { error: 'no such file' })
      const fault = state.getFault.get(id)
      if (typeof fault === 'number') return send(fault, { error: 'down' })
      if (fault === 'redirect') { res.writeHead(302, { location: `http://127.0.0.1:1/elsewhere` }); return void res.end() }
      const bytes = fault === 'wrong' ? Buffer.from(have.bytes.map((x) => x ^ 1)) : fault === 'more' ? Buffer.concat([have.bytes, Buffer.from('and more')]) : have.bytes
      res.writeHead(200, { 'content-type': have.stored.type, ...(fault === 'more' ? {} : { 'content-length': String(have.bytes.length) }) })
      if (fault === 'slow') { res.write(bytes.subarray(0, 1)); return }   // never finishes: the deadline ends it
      if (fault === 'cut') { res.write(bytes.subarray(0, 1)); return void setTimeout(() => res.destroy(), 20) }
      return void res.end(bytes)
    }
    const c = /^comments\/([a-z0-9-]+)$/.exec(p)
    if (c && req.method === 'GET') return send(200, { events: eventsOf(c[1]) })
    if (c && req.method === 'POST') {
      return void read().then((raw) => {
        const b = c[1]
        if (raw.length > 256 * 1024) return send(413, { error: 'body too large' })
        const { events } = JSON.parse(raw.toString()) as { events: CommentEvent[] }
        state.posts.push(events)
        state.log.push(`POST ${b} ${events.length}`)
        if (events.length > 100) return send(400, { error: 'too many events in one push' })
        const have = eventsOf(b)
        const missing: string[] = []
        for (const e of events) for (const f of Array.isArray(e.files) ? e.files : []) {
          const blob = blobsOf(b).get(f.id)
          if (!blob) missing.push(f.id)
          else if (!sameStored(f, blob.stored)) return send(400, { error: 'does not match' })
        }
        if (missing.length) return send(409, { error: 'a file is not on this canvas any more - upload it again', missing })
        // what an event names exists on the canvas or earlier in this request (the real validator: an edit or a delete
        // of a message it has not seen yet is refused, and with it the request)
        const known = new Set(have.filter((e) => e.type === 'create' || e.type === 'reply').map((e) => e.commentId))
        for (const e of events) {
          if (e.type === 'create' || e.type === 'reply') known.add(e.commentId)
          else if (e.type !== 'profile' && !known.has(e.commentId)) return send(400, { error: 'no such comment' })
        }
        // the content invariant (D7): every message the request touches keeps words or files
        const all = [...have, ...events], threads = replay(all), gone = deletedMessages(all)
        for (const e of events) {
          if (e.type === 'reply' && !threads.some((t) => t.id === e.parentId)) return send(400, { error: 'no such thread' })
          if (!(e.type === 'create' || e.type === 'reply' || e.type === 'edit') || !e.commentId || gone.has(e.commentId)) continue
          const msg = threads.find((t) => t.id === e.commentId) ?? threads.flatMap((t) => t.replies).find((r) => r.id === e.commentId)
          if (msg && !hasContent(msg)) return send(400, { error: 'a comment needs words or files' })
        }
        have.push(...events)
        send(200, { accepted: events.length })
      })
    }
    send(404, { error: 'unknown' })
  })
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()))
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`
  return {
    ...state, state, url,
    /** a blob the canvas already holds (another person's upload, or a seed) */
    hold(board: string, bytes: Buffer, ref: FileRef) { blobsOf(board).set(ref.id, { bytes, stored: { type: ref.type, size: ref.size, ...(ref.w ? { w: ref.w, h: ref.h } : {}) } }) },
    close: () => new Promise<void>((r) => { srv.closeAllConnections(); srv.close(() => r()) }),
  }
}

const repo = () => {
  const root = mkdtempSync(join(tmpdir(), 'mv-files43-'))
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  return { root, dir: join(root, 'design', 'comments'), done: () => rmSync(root, { recursive: true, force: true }) }
}
/** A text file stored in this repo's local store, as `comments reply --file` does. */
async function local(root: string, board: string, name: string, text: string): Promise<{ ref: FileRef; bytes: Buffer }> {
  const src = join(root, `src-${name}`)
  writeFileSync(src, text)
  return { ref: await storeFile(localStore(root), board, src, name), bytes: Buffer.from(text) }
}
/** The ref of bytes this repo does not hold. */
const elsewhere = (text: string, name = 'there.md'): { ref: FileRef; bytes: Buffer } => {
  const bytes = Buffer.from(text)
  return { ref: { id: `f-${createHash('sha256').update(bytes).digest('hex')}`, name, type: 'text/plain', size: bytes.length }, bytes }
}
const opCollab = (url: string) => ({ url, token: 't', email: owner.email, operator: true })
const H = 3_600_000

describe('syncOnce: blobs before events (0.43)', () => {
  it('a touch, then the bytes on 404, then the request; the next run trusts the presence cache', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'notes.md', 'the brief, version two')
      const t = create('t1', { body: '', files: [ref] })
      appendEvents(dir, 'main', [t])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toEqual({ pulled: 0, pushed: 1, files: { pulled: 0, sent: 1 } })
      expect(srv.log.filter((l) => !l.startsWith('GET file'))).toEqual([`PUT touch main/${ref.id}`, `PUT bytes main/${ref.id}`, 'POST main 1'])
      expect(srv.state.blobs.main.get(ref.id)!.stored).toEqual({ type: 'text/plain', size: ref.size })
      const cache = readSyncFiles(root)[srv.url]
      expect(cache.gen).toBe('gen-one')
      expect(Object.keys(cache.present.main)).toEqual([ref.id])
      // a reply naming the same file: no touch, no bytes - the cache says it is there
      srv.log.length = 0
      appendEvents(dir, 'main', [reply('r1', 't1', { files: [ref] })])
      expect((await syncOnce(root, opCollab(srv.url))).main).toMatchObject({ pushed: 1 })
      expect(srv.log).toEqual(['POST main 1'])
    } finally { await srv.close(); done() }
  })
  it('the presence cache counts only for the same gen and for 24 h', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'a.md', 'some words to share')
      appendEvents(dir, 'main', [create('t1', { files: [ref] })])
      await syncOnce(root, opCollab(srv.url))
      // 25 h later: a touch again (the blob is there - no bytes)
      srv.log.length = 0
      appendEvents(dir, 'main', [reply('r1', 't1', { files: [ref] })])
      await syncOnce(root, opCollab(srv.url), { now: () => Date.now() + 25 * H })
      expect(srv.log).toEqual([`PUT touch main/${ref.id}`, 'POST main 1'])
      // a new volume (a new gen) - the blob gone with the old one: the cache is dropped, the bytes go again
      srv.state.gen = 'gen-two'
      srv.state.blobs.main.clear()
      srv.log.length = 0
      appendEvents(dir, 'main', [reply('r2', 't1', { files: [ref] })])
      await syncOnce(root, opCollab(srv.url))
      expect(srv.log.filter((l) => l.startsWith('PUT') || l.startsWith('POST'))).toEqual([`PUT touch main/${ref.id}`, `PUT bytes main/${ref.id}`, 'POST main 1'])
      expect(readSyncFiles(root)[srv.url].gen).toBe('gen-two')
    } finally { await srv.close(); done() }
  })
  it('a 409 { missing } drops those ids from the cache, sends the blobs again and retries the request once', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'b.md', 'words that went missing')
      appendEvents(dir, 'main', [create('t1', { files: [ref] })])
      await syncOnce(root, opCollab(srv.url))
      // the canvas lost it (same gen - the cache is wrong)
      srv.state.blobs.main.clear()
      srv.log.length = 0
      appendEvents(dir, 'main', [reply('r1', 't1', { files: [ref] })])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toMatchObject({ pushed: 1 })
      expect(srv.log.filter((l) => !l.startsWith('GET file'))).toEqual(['POST main 1', `PUT touch main/${ref.id}`, `PUT bytes main/${ref.id}`, 'POST main 1'])
    } finally { await srv.close(); done() }
  })
})

describe('syncOnce: file holds (0.43)', () => {
  it("'file-missing-here': not on this machine and not there - held with what hangs on it; once the canvas has it, it goes", async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref, bytes } = elsewhere('made on another machine')
      const t = create('t1', { files: [ref] }), r = reply('r1', 't1'), other = create('t2')
      appendEvents(dir, 'main', [t, r, other])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toEqual({ pulled: 0, pushed: 1, held: 2 })
      expect(whys(readHeld(root).main)).toEqual({ [t.id]: 'file-missing-here', [r.id]: 'thread-kept-here' })
      expect(heldWords(readHeld(root).main)).toContain('1 create kept local: a file of this comment is not on this machine - kept local')
      expect(srv.posts.flat().map((e) => e.id)).toEqual([other.id])
      // someone uploaded it there: the touch finds it, and both go
      srv.hold('main', bytes, ref)
      expect((await syncOnce(root, opCollab(srv.url))).main).toEqual({ pulled: 0, pushed: 2 })
      expect(readHeld(root).main).toBeUndefined()
    } finally { await srv.close(); done() }
  })
  it("'file-refused' (507, 415): held with its dependents, and not sent again for an hour", async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'c.md', 'a file the canvas has no room for')
      const t = create('t1', { files: [ref] }), e = edit('t1', { body: 'better words' })
      appendEvents(dir, 'main', [t, e])
      srv.state.putFault.set(ref.id, 507)
      expect((await syncOnce(root, opCollab(srv.url))).main).toEqual({ pulled: 0, pushed: 0, held: 2 })
      expect(whys(readHeld(root).main)).toEqual({ [t.id]: 'file-refused', [e.id]: 'thread-kept-here' })
      expect(heldWords(readHeld(root).main)).toContain('1 create kept local: a file was refused by this canvas - kept local')
      srv.log.length = 0
      await syncOnce(root, opCollab(srv.url))
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([])
      // an hour on, room again: it goes
      srv.state.putFault.delete(ref.id)
      expect((await syncOnce(root, opCollab(srv.url), { now: () => Date.now() + 2 * H })).main).toEqual({ pulled: 0, pushed: 2, files: { pulled: 0, sent: 1 } })
      // a type the canvas does not take
      const { ref: r2 } = await local(root, 'main', 'd.md', 'refused as a type')
      srv.state.putFault.set(r2.id, 415)
      const t3 = create('t3', { files: [r2] })
      appendEvents(dir, 'main', [t3])
      await syncOnce(root, opCollab(srv.url))
      expect(whys(readHeld(root).main)).toEqual({ [t3.id]: 'file-refused' })
    } finally { await srv.close(); done() }
  })
  it('a transient refusal (503) leaves the event and what hangs on it unsent, unheld, and fails the run; the next run sends them', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'e.md', 'sent when the canvas is back')
      const t = create('t1', { files: [ref] }), r = reply('r1', 't1'), other = create('t2')
      appendEvents(dir, 'main', [t, r, other])
      srv.state.putFault.set(ref.id, 503)
      await expect(syncOnce(root, opCollab(srv.url))).rejects.toThrow(/sync incomplete - main: 1 event wait/)
      expect(srv.posts.flat().map((e) => e.id)).toEqual([other.id])
      expect(readHeld(root).main).toBeUndefined()
      srv.state.putFault.delete(ref.id)
      expect((await syncOnce(root, opCollab(srv.url))).main).toMatchObject({ pushed: 2 })
    } finally { await srv.close(); done() }
  })
  it("the legacy all-scenes board takes no files ('no-files', D12): no touch, no pull there", async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { main: 'comment' }, legacy: { board: 'all-scenes', frames: ['demo/hero'] } })
    try {
      const { ref } = await local(root, 'all-scenes', 'f.md', 'not on the old log')
      const t = { ...create('t1', { files: [ref] }), board: 'all-scenes' }
      appendEvents(dir, 'all-scenes', [t])
      await syncOnce(root, opCollab(srv.url))
      expect(whys(readHeld(root)['all-scenes'])).toEqual({ [t.id]: 'no-files' })
      expect(srv.log.filter((l) => l.includes('files') || l.startsWith('PUT') || l.startsWith('GET file'))).toEqual([])
    } finally { await srv.close(); done() }
  })
})

describe('chunkEvents: requests cut only where the canvas is left valid (0.43)', () => {
  it('101 small events: 100, then 1', () => {
    const evs = Array.from({ length: 101 }, (_, i) => create(`c${i}`))
    expect(chunkEvents(evs, []).chunks.map((c) => c.length)).toEqual([100, 1])
  })
  it('cuts by the serialized size: no request over 200 KB', () => {
    const evs = Array.from({ length: 40 }, (_, i) => create(`s${i}`, { body: 'x'.repeat(9_000) }))
    const { chunks } = chunkEvents(evs, [])
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(Buffer.byteLength(JSON.stringify({ events: c }))).toBeLessThanOrEqual(POST_BYTES)
    expect(chunks.flat()).toEqual(evs)
  })
  it('compensating edits of a remote message are never cut apart: the cut moves before them', () => {
    const there = create('m1')
    const fill = Array.from({ length: 100 }, (_, i) => create(`f${i}`))
    const clear = edit('m1', { body: '' }), add = edit('m1', { files: [ref(1)] })
    // a cut at 100 would fall between them: it moves to 99
    const { chunks, held } = chunkEvents([...fill.slice(0, 99), clear, add, ...fill.slice(99)], [there])
    expect(held).toEqual([])
    expect(chunks.map((c) => c.length)).toEqual([99, 3])
    expect(chunks[1].slice(0, 2)).toEqual([clear, add])
  })
  it('an asks-only edit keeps the words and passes', () => {
    const there = create('m1')
    expect(chunkEvents([edit('m1', { asks: false } as Partial<CommentEvent>)], [there])).toMatchObject({ held: [] })
  })
  it('interleaved parents and replies keep their order across cuts', () => {
    const evs: CommentEvent[] = []
    for (let i = 0; i < 70; i++) { evs.push(create(`p${i}`)); evs.push(reply(`q${i}`, `p${i}`)) }
    const { chunks } = chunkEvents(evs, [])
    expect(chunks.flat()).toEqual(evs)
    expect(chunks.map((c) => c.length)).toEqual([100, 40])
  })
  it('a reply appended before its thread, 99 others between: the thread comes up before it, never cut apart (Codex code r1 #9)', () => {
    const answer = reply('rq', 'rp'), fill = Array.from({ length: 99 }, (_, i) => create(`u${i}`)), parent = create('rp')
    const { chunks, held } = chunkEvents([answer, ...fill, parent], [])
    expect(held).toEqual([])
    expect(chunks.map((c) => c.length)).toEqual([100, 1])
    expect(chunks.flat()).toEqual([parent, answer, ...fill])
    // the server judges each request alone: every one is taken in turn
    const log: CommentEvent[] = []
    for (const c of chunks) { expect(validateEvents(c, log, owner, 'main', { operator: true })).toBeNull(); log.push(...c) }
  })
  it('every kind of dependent follows what it names; the order is kept otherwise; a message already there needs nothing', () => {
    const t = create('d1'), r = reply('d2', 'd1'), er = edit('d2', { body: 'fixed' }), et = edit('d1', { body: 'clearer' }), rs = resolve('d1')
    const react = { id: `rx-d1-${Math.random().toString(36).slice(2, 8)}`, ts: tick(), type: 'react', commentId: m('d1'), emoji: '👍', author: { email: owner.email } } as CommentEvent
    const del = { ...edit('d2'), id: 'dl-d2-0000', type: 'delete' } as CommentEvent
    const lone = create('d3'), remoteThread = create('d4'), onRemote = reply('d5', 'd4')
    expect(inDependencyOrder([er, lone, rs, react, del, r, onRemote, et, t], [remoteThread])).toEqual([t, r, er, lone, rs, react, del, onRemote, et])
    // nothing out of order: as given
    const fine = [t, r, er, lone]
    expect(inDependencyOrder(fine, [])).toEqual(fine)
  })
  it('a log appended in any order: every request is taken in turn by the real validator, what nothing depends on keeps its order', () => {
    // 60 threads, each with a reply, an edit of the reply and a resolve - timed as written, appended shuffled
    const evs: CommentEvent[] = []
    for (let i = 0; i < 60; i++) evs.push(create(`z${i}`), reply(`y${i}`, `z${i}`), edit(`y${i}`, { body: `edited ${i}` }), resolve(`z${i}`))
    let seed = 7
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) % 2 ** 31) / 2 ** 31)
    const shuffled = [...evs]
    for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]] }
    const { chunks, held } = chunkEvents(shuffled, [])
    expect(held).toEqual([])
    expect(chunks.flat().length).toBe(evs.length)
    expect(chunks.map((c) => c.length)).toEqual([100, 100, 40])
    const log: CommentEvent[] = []
    for (const c of chunks) { expect(validateEvents(c, log, owner, 'main', { operator: true })).toBeNull(); log.push(...c) }
    // what nothing depends on is never moved: the edits and resolves keep the order they were given in
    const leaves = (l: CommentEvent[]) => l.filter((e) => e.type === 'edit' || e.type === 'resolve').map((e) => e.id)
    expect(leaves(chunks.flat())).toEqual(leaves(shuffled))
  })
  it("an event whose message the push makes only after it (a malformed log's cycle) is held alone, and the rest goes", () => {
    const a = reply('ca', 'cb'), b = reply('cb', 'ca'), fine = create('cc')
    const { chunks, held } = chunkEvents([fine, a, b], [])
    expect(chunks).toEqual([[fine]])
    expect(held).toHaveLength(1)
  })
  it('no valid cut inside the limits: the smallest run that makes one is held', () => {
    const there = create('m1')
    const clear = edit('m1', { body: '' }), between = Array.from({ length: 100 }, (_, i) => create(`b${i}`)), add = edit('m1', { files: [ref(2)] }), after = create('after')
    const { chunks, held } = chunkEvents([clear, ...between, add, after], [there])
    expect(chunks).toEqual([])
    expect(held).toEqual([clear, ...between, add].map((e) => e.id))
  })
  it("one event over 200 KB is held 'too-big-to-send' (unauthorized), and the guard in the cutter", () => {
    const big = create('big', { anchor: { selector: 'x'.repeat(POST_BYTES) } as never }), small = create('small')
    expect(whys(unauthorized([big, small], [], me, { operator: true }))).toEqual({ [big.id]: 'too-big-to-send' })
    expect(heldWords([{ id: big.id, type: 'create', why: 'too-big-to-send' }])).toEqual(['1 create kept local: it is too large to send to the canvas'])
    expect(chunkEvents([big, small], [])).toEqual({ chunks: [], held: [big.id], big: [big.id] })
  })
})

describe('syncOnce: chunks against the canvas (0.43)', () => {
  it('101 events and compensating edits across the cut: every request accepted, the published message never empty', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref: f } = await local(root, 'main', 'g.md', 'the file that replaces the words')
      const there = create('m1')
      srv.state.events.main = [there]
      appendEvents(dir, 'main', [there])
      const fill = Array.from({ length: 101 }, (_, i) => create(`n${i}`))
      const clear = edit('m1', { body: '' }), add = edit('m1', { files: [f] })
      appendEvents(dir, 'main', [...fill.slice(0, 99), clear, add, ...fill.slice(99)])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toMatchObject({ pushed: 103 })
      expect(srv.posts.map((p) => p.length)).toEqual([99, 4])
      expect(replay(srv.state.events.main).find((t) => t.id === m('m1'))).toMatchObject({ body: '', files: [f] })
    } finally { await srv.close(); done() }
  })
  it('a reply, its edit and a resolve appended before their thread with 99 others between: every request taken (Codex code r1 #9)', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const thread = create('late'), answer = reply('early', 'late'), fix = edit('early', { body: 'fixed words' }), done_ = resolve('late')
      const between = Array.from({ length: 99 }, (_, i) => create(`x${i}`))
      appendEvents(dir, 'main', [answer, fix, ...between, done_, thread])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toMatchObject({ pushed: 103 })
      expect(out.main.held).toBeUndefined()
      expect(srv.posts.map((p) => p.length)).toEqual([100, 3])
      expect(srv.posts[0].slice(0, 3).map((e) => e.id)).toEqual([thread.id, answer.id, fix.id])
      expect(replay(srv.state.events.main).find((t) => t.id === m('late'))).toMatchObject({ resolved: true, replies: [{ body: 'fixed words' }] })
    } finally { await srv.close(); done() }
  })
  it("a run no request can carry is held 'needs-held-change', and what comes after it goes", async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref: f } = await local(root, 'main', 'h.md', 'far behind the clear')
      const there = create('m1')
      srv.state.events.main = [there]
      appendEvents(dir, 'main', [there])
      const clear = edit('m1', { body: '' }), between = Array.from({ length: 100 }, (_, i) => create(`w${i}`)), add = edit('m1', { files: [f] }), after = create('after')
      appendEvents(dir, 'main', [clear, ...between, add, after])
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toMatchObject({ pushed: 1, held: 102 })
      expect(srv.posts.flat().map((e) => e.id)).toEqual([after.id])
      expect(new Set(readHeld(root).main.map((h) => h.why))).toEqual(new Set(['needs-held-change']))
    } finally { await srv.close(); done() }
  })
})

describe('syncOnce: backfill and the pull (0.43)', () => {
  it("backfill: a seeded message's blob the canvas lacks is sent - on a read-only board too, by the operator only", async () => {
    const { root, dir, done } = repo()
    const op = await published({ rights: { ro: 'read' } })
    try {
      const { ref } = await local(root, 'ro', 'seed.md', 'seeded by marver build')
      const seeded = { ...create('s1', { files: [ref] }), board: 'ro' }
      op.state.events.ro = [seeded]
      appendEvents(dir, 'ro', [seeded])
      expect((await syncOnce(root, opCollab(op.url))).ro).toEqual({ pulled: 0, pushed: 0, files: { pulled: 0, sent: 1 } })
      expect(op.state.blobs.ro.has(ref.id)).toBe(true)
      // the next run trusts the cache: nothing
      op.log.length = 0
      await syncOnce(root, opCollab(op.url))
      expect(op.log.filter((l) => l.startsWith('PUT'))).toEqual([])
    } finally { await op.close() }
    const reader = await published({ rights: { ro: 'read' }, operator: false })
    try {
      const { ref } = await local(root, 'ro', 'seed2.md', 'another seed')
      reader.state.events.ro = [{ ...create('s2', { files: [ref] }), board: 'ro' }]
      await syncOnce(root, { url: reader.url, token: 't', email: owner.email, operator: false })
      expect(reader.log.filter((l) => l.startsWith('PUT'))).toEqual([])
    } finally { await reader.close(); done() }
  })
  it('backfill a canvas refuses (507, 415): never a clean silence - each file said, kept in sync-held.json, the run not failed; once taken, gone (Codex code r1 #8)', async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { ro: 'read' } })
    try {
      const full = await local(root, 'ro', 'full.md', 'the canvas is full'), odd = await local(root, 'ro', 'odd.md', 'a type it will not take')
      const seeded = [{ ...create('r1', { files: [full.ref] }), board: 'ro' }, { ...create('r2', { files: [odd.ref] }), board: 'ro' }]
      srv.state.events.ro = seeded
      appendEvents(dir, 'ro', seeded)
      srv.state.putFault.set(full.ref.id, 507)
      srv.state.putFault.set(odd.ref.id, 415)
      const out = await syncOnce(root, opCollab(srv.url), { now: () => clock })
      const notSent = [{ id: full.ref.id, name: 'full.md', why: 'file-refused' }, { id: odd.ref.id, name: 'odd.md', why: 'file-refused' }]
      expect(out.ro).toEqual({ pulled: 0, pushed: 0, files: { pulled: 0, sent: 0, notSent } })
      expect(readHeldFiles(root)).toEqual({ ro: notSent })
      expect(readHeld(root)).toEqual({})
      // within the hour nothing is sent again, and it is still said
      srv.log.length = 0
      expect((await syncOnce(root, opCollab(srv.url), { now: () => clock + 60_000 })).ro.files?.notSent).toEqual(notSent)
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([])
      // the canvas takes them an hour later: nothing left to say, and sync-held.json goes
      srv.state.putFault.clear()
      expect((await syncOnce(root, opCollab(srv.url), { now: () => clock + 2 * H })).ro).toEqual({ pulled: 0, pushed: 0, files: { pulled: 0, sent: 2 } })
      expect(readHeldFiles(root)).toEqual({})
      expect(existsSync(join(root, 'design', '.local', 'sync-held.json'))).toBe(false)
    } finally { await srv.close(); done() }
  })
  it("backfill of a file larger than the canvas takes, or one whose copy here is not the file: said, never sent", async () => {
    const { root, dir, done } = repo()
    const srv = await published({ max: 40 })
    try {
      const big = await local(root, 'main', 'big.md', 'more bytes than this small canvas takes, by far')
      const bad = await local(root, 'main', 'bad.md', 'the copy here will change')
      // the same size, other bytes: the store's size check passes, its hash does not
      writeFileSync(join(root, 'design', '.local', 'files', 'main', `${bad.ref.id}.txt`), 'THE COPY HERE WILL CHANGE')
      const seeded = [create('b1', { files: [big.ref] }), create('b2', { files: [bad.ref] })]
      srv.state.events.main = seeded
      appendEvents(dir, 'main', seeded)
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main.files?.notSent).toEqual([{ id: big.ref.id, name: 'big.md', why: 'too-big-for-canvas' }, { id: bad.ref.id, name: 'bad.md', why: 'file-missing-here' }])
      expect(srv.log.filter((l) => l.startsWith('PUT bytes'))).toEqual([])
      expect(srv.log).not.toContain(`PUT touch main/${big.ref.id}`)
    } finally { await srv.close(); done() }
  })
  it('backfill cut short (503) still fails the run, and is not said as refused', async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { ro: 'read' } })
    try {
      const { ref } = await local(root, 'ro', 'later.md', 'the canvas is busy')
      const seeded = [{ ...create('t1', { files: [ref] }), board: 'ro' }]
      srv.state.events.ro = seeded
      appendEvents(dir, 'ro', seeded)
      srv.state.putFault.set(ref.id, 503)
      await expect(syncOnce(root, opCollab(srv.url))).rejects.toThrow(/ro: 1 file could not be sent/)
      expect(readHeldFiles(root)).toEqual({})
    } finally { await srv.close(); done() }
  })
  // 0.43 security audit, finding B: backfill sent any local blob a live message there named - so the canvas, or anyone
  // commenting on it, could name the id of a file attached only to a local note and have the owner's sync upload it
  it("a message only the canvas holds, naming a file only this repo's store holds, never sends it - not on the run that pulls it, not on later runs, not when the canvas drops it again", async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const secret = await local(root, 'main', 'secret.md', 'only on this machine, on a Marver note')
      appendEvents(dir, 'main', [create('note', { agent: true, files: [secret.ref] })])
      // under the owner's own address (a canvas can write any): nothing about the event itself says it is not this repo's
      const planted = create('planted', { files: [secret.ref] })
      srv.state.events.main = [planted]
      await syncOnce(root, opCollab(srv.url), { now: () => clock })
      // pulled into the log (it is the canvas's message) and noted as pulled - its file is never sent
      expect(readLog(dir, 'main').map((e) => e.id)).toContain(planted.id)
      expect(JSON.parse(readFileSync(join(root, 'design', '.local', 'sync-pulled.json'), 'utf8'))).toEqual({ main: [planted.id] })
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([])
      // the next run: the same event is now in the log here and there - still not this repo's own
      await syncOnce(root, opCollab(srv.url), { now: () => clock + 120_000 })
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([])
      // the canvas drops it: the push would carry it back, but its file is only asked for - and held, never sent
      srv.state.events.main = []
      await syncOnce(root, opCollab(srv.url), { now: () => clock + 240_000 })
      expect(srv.log.filter((l) => l.startsWith('PUT bytes'))).toEqual([])
      expect(srv.log).toContain(`PUT touch main/${secret.ref.id}`)
      expect(whys(readHeld(root).main ?? [])).toEqual({ [planted.id]: 'file-missing-here' })
      expect(srv.state.blobs.main?.has(secret.ref.id) ?? false).toBe(false)
    } finally { await srv.close(); done() }
  })
  it("backfill sends only for the same event, here and there: a build-seeded one goes; one naming another file there, or in a Marver note's thread whose ids reached the canvas, never does", async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { ro: 'read' } })
    try {
      const seed = await local(root, 'ro', 'seed.md', 'seeded by the build')
      const note = await local(root, 'ro', 'note.md', 'on a Marver note')
      const answer = await local(root, 'ro', 'answer.md', 'my reply on that note')
      const other = await local(root, 'ro', 'other.md', 'never on that message')
      const seeded = { ...create('seed', { files: [seed.ref] }), board: 'ro' }
      const marver = { ...create('mnote', { agent: true, files: [note.ref] }), board: 'ro' }
      const mine = { ...reply('mans', 'mnote', { files: [answer.ref] }), board: 'ro' }
      const plain = { ...create('plain'), board: 'ro' }
      appendEvents(dir, 'ro', [seeded, marver, mine, plain])
      // the canvas holds all four ids - the note's thread somehow published, and the plain message naming another file
      srv.state.events.ro = [seeded, marver, mine, { ...plain, files: [other.ref] }]
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.ro).toEqual({ pulled: 0, pushed: 0, files: { pulled: 0, sent: 1 } })
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([`PUT touch ro/${seed.ref.id}`, `PUT bytes ro/${seed.ref.id}`])
      expect(existsSync(join(root, 'design', '.local', 'sync-pulled.json'))).toBe(false)
    } finally { await srv.close(); done() }
  })
  it('a sync-pulled.json that cannot be read: no file sent, no comment with files taken, the run failed and said', async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { ro: 'read' } })
    try {
      const seed = await local(root, 'ro', 'seed.md', 'seeded by the build')
      const seeded = { ...create('seed', { files: [seed.ref] }), board: 'ro' }
      appendEvents(dir, 'ro', [seeded])
      const theirs = elsewhere('a member\'s file')
      srv.hold('ro', theirs.bytes, theirs.ref)
      srv.state.events.ro = [seeded, { ...create('theirs', { files: [theirs.ref] }), board: 'ro', author: { email: 'member@x.test', name: 'Member' } }]
      writeFileSync(join(root, 'design', '.local', 'sync-pulled.json'), '{ torn')
      await expect(syncOnce(root, opCollab(srv.url))).rejects.toThrow(/sync-pulled\.json cannot be read/)
      expect(srv.log.filter((l) => l.startsWith('PUT'))).toEqual([])
      expect(readLog(dir, 'ro').map((e) => e.id)).toEqual([seeded.id])
    } finally { await srv.close(); done() }
  })
  it('the pull: a live blob missing here is fetched, verified and stored; a deleted message\'s is not', async () => {
    const { root, dir, done } = repo()
    const srv = await published({ rights: { main: 'read' } })
    try {
      const a = elsewhere('a file a reviewer attached', 'review.md'), gone = elsewhere('deleted with its message', 'gone.md')
      srv.hold('main', a.bytes, a.ref); srv.hold('main', gone.bytes, gone.ref)
      const t = create('t1', { files: [a.ref] }), d = create('t2', { files: [gone.ref] })
      srv.state.events.main = [t, d, { id: `del-${m('t2')}`, ts: tick(), type: 'delete', commentId: m('t2') }]
      const out = await syncOnce(root, opCollab(srv.url))
      expect(out.main).toMatchObject({ pulled: 2, files: { pulled: 1, sent: 0 } })
      expect(verifyRef(localStore(root), 'main', a.ref, { hash: true })).toBe(true)
      expect(verifyRef(localStore(root), 'main', gone.ref)).toBe(false)
      expect(srv.log.filter((l) => l.startsWith('GET file'))).toEqual([`GET file main/${a.ref.id}`])
      expect(Object.keys(readSyncFiles(root)[srv.url].present.main)).toEqual([a.ref.id])
      // stored: the next run asks nothing
      srv.log.length = 0
      await syncOnce(root, opCollab(srv.url))
      expect(srv.log.filter((l) => l.startsWith('GET file'))).toEqual([])
    } finally { await srv.close(); done() }
  })
  it('a pull that is not the file (wrong bytes, more bytes, the wrong type) is never stored, and waits 24 h', async () => {
    const { root, done } = repo()
    const srv = await published({ rights: { main: 'read' } })
    try {
      const wrong = elsewhere('flipped on the way'), more = elsewhere('longer than it says')
      // the bytes hash to the id, but they are text, not the PDF the ref names
      const typed = elsewhere('not a pdf at all', 'paper.pdf')
      const pdf: FileRef = { ...typed.ref, type: 'application/pdf' }
      for (const [x, r] of [[wrong, wrong.ref], [more, more.ref], [typed, pdf]] as const) srv.hold('main', x.bytes, r)
      srv.state.getFault.set(wrong.ref.id, 'wrong'); srv.state.getFault.set(more.ref.id, 'more')
      srv.state.events.main = [create('t1', { files: [wrong.ref, more.ref, pdf] })]
      const now = Date.now()
      expect((await syncOnce(root, opCollab(srv.url), { now: () => now })).main.files).toBeUndefined()
      for (const r of [wrong.ref, more.ref, pdf]) expect(verifyRef(localStore(root), 'main', r)).toBe(false)
      const marks = readSyncFiles(root)[srv.url].pulls.main
      for (const r of [wrong.ref, more.ref, pdf]) expect(marks[r.id]).toEqual({ why: 'mismatch', fails: 1, next: now + 24 * H })
      // not tried again within the day; tried again after it
      srv.log.length = 0
      await syncOnce(root, opCollab(srv.url), { now: () => now + 23 * H })
      expect(srv.log.filter((l) => l.startsWith('GET file'))).toEqual([])
      srv.state.getFault.clear()
      await syncOnce(root, opCollab(srv.url), { now: () => now + 25 * H })
      expect(verifyRef(localStore(root), 'main', wrong.ref, { hash: true })).toBe(true)
      expect(verifyRef(localStore(root), 'main', more.ref, { hash: true })).toBe(true)
      expect(verifyRef(localStore(root), 'main', pdf)).toBe(false)
    } finally { await srv.close(); done() }
  })
  it('a redirect, a slow body, a cut and a 5xx are transport failures: backoff from 1 min, doubling, to 1 h - and the run does not fail', async () => {
    const { root, done } = repo()
    const srv = await published({ rights: { main: 'read' } })
    try {
      const files = ['redirect', 'slow', 'cut', 502].map((f, i) => ({ f: f as Fault, ...elsewhere(`transport ${i}`) }))
      for (const x of files) { srv.hold('main', x.bytes, x.ref); srv.state.getFault.set(x.ref.id, x.f) }
      srv.state.events.main = [create('t1', { files: files.map((x) => x.ref) })]
      const now = Date.now()
      await syncOnce(root, opCollab(srv.url), { now: () => now, pullMs: 300 })
      let marks = readSyncFiles(root)[srv.url].pulls.main
      for (const x of files) expect(marks[x.ref.id]).toEqual({ why: 'transport', fails: 1, next: now + 60_000 })
      await syncOnce(root, opCollab(srv.url), { now: () => now + 61_000, pullMs: 300 })
      marks = readSyncFiles(root)[srv.url].pulls.main
      for (const x of files) expect(marks[x.ref.id]).toEqual({ why: 'transport', fails: 2, next: now + 61_000 + 120_000 })
      // capped at an hour
      let t = now + 61_000
      for (let i = 0; i < 6; i++) { t = readSyncFiles(root)[srv.url].pulls.main[files[3].ref.id].next; await syncOnce(root, opCollab(srv.url), { now: () => t, pullMs: 300 }) }
      expect(readSyncFiles(root)[srv.url].pulls.main[files[3].ref.id].next - t).toBe(H)
      // back up: stored, the marks gone
      srv.state.getFault.clear()
      await syncOnce(root, opCollab(srv.url), { now: () => t + 2 * H, pullMs: 2000 })
      for (const x of files) expect(verifyRef(localStore(root), 'main', x.ref, { hash: true })).toBe(true)
      expect(readSyncFiles(root)[srv.url].pulls.main).toBeUndefined()
    } finally { await srv.close(); done() }
  }, 30_000)
  it('at most 40 files a run; the rest the next run', async () => {
    const { root, done } = repo()
    const srv = await published({ rights: { main: 'read' } })
    try {
      const files = Array.from({ length: 41 }, (_, i) => elsewhere(`file number ${i}`))
      for (const x of files) srv.hold('main', x.bytes, x.ref)
      srv.state.events.main = files.map((x, i) => create(`many${i}`, { files: [x.ref] }))
      expect((await syncOnce(root, opCollab(srv.url))).main.files).toEqual({ pulled: PULL_FILES, sent: 0 })
      expect((await syncOnce(root, opCollab(srv.url))).main.files).toEqual({ pulled: 1, sent: 0 })
    } finally { await srv.close(); done() }
  }, 30_000)
})

describe('marver comments sync: the new words (0.43)', () => {
  it('says the files of comments already on the canvas that could not be sent, by reason, beside what is kept', async () => {
    expect(notSentWords([{ id: 'f-1', name: 'a.png', why: 'file-refused' }])).toEqual(['1 file of a comment already on the canvas could not be sent: refused by this canvas (too large, a type it does not take, or its storage full) - a.png'])
    expect(notSentWords(['a', 'b', 'c', 'd'].map((n) => ({ id: `f-${n}`, name: `${n}.md`, why: 'too-big-for-canvas' as const })))).toEqual(['4 files of comments already on the canvas could not be sent: larger than this canvas takes - a.md, b.md, c.md and 1 more'])
    const { root, dir, done } = repo()
    const srv = await published()
    const said: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { said.push(a.join(' ')) })
    try {
      saveCollab(root, opCollab(srv.url))
      const seed = await local(root, 'main', 'seed.md', 'seeded, then refused')
      const seeded = create('s1', { files: [seed.ref] })
      srv.state.events.main = [seeded]
      appendEvents(dir, 'main', [seeded])
      srv.state.putFault.set(seed.ref.id, 507)
      await commentsCommand(root, 'sync', undefined, {})
      expect(said).toEqual(['  main: pulled 0, pushed 0, files 0 in and 0 out - 1 file of a comment already on the canvas could not be sent: refused by this canvas (too large, a type it does not take, or its storage full) - seed.md'])
    } finally { spy.mockRestore(); await srv.close(); done() }
  })
  it('prints the files in and out, and each new reason an event is kept here', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    const said: string[] = []
    const spy = vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => { said.push(a.join(' ')) })
    try {
      saveCollab(root, opCollab(srv.url))
      const { ref } = await local(root, 'main', 'cli.md', 'sent by the cli')
      const missing = elsewhere('nowhere to be found'), refused = await local(root, 'main', 'no.md', 'refused here')
      srv.state.putFault.set(refused.ref.id, 507)
      appendEvents(dir, 'main', [create('c1', { files: [ref] }), create('c2', { files: [missing.ref] }), create('c3', { files: [refused.ref] })])
      await commentsCommand(root, 'sync', undefined, {})
      expect(said).toEqual(['  main: pulled 0, pushed 1, files 0 in and 1 out - 1 create kept local: a file of this comment is not on this machine - kept local; 1 create kept local: a file was refused by this canvas - kept local'])
    } finally { spy.mockRestore(); await srv.close(); done() }
  })
})

describe('pullInto: the store\'s storeExpected, its failures sorted', () => {
  const answer = (b: Buffer) => new Response(new Uint8Array(b), { status: 200 })
  it('stores exactly the ref; bytes that are not the file are a mismatch; this machine unable to keep right bytes is transport', async () => {
    const { root, done } = repo()
    try {
      const store = localStore(root)
      const a = elsewhere('the file itself', 'a.md')
      expect(await pullInto(store, 'main', a.ref, answer(a.bytes))).toBe('stored')
      expect(verifyRef(store, 'main', a.ref, { hash: true })).toBe(true)
      // other bytes, more bytes, fewer bytes: never the file
      const b = elsewhere('another file', 'b.md')
      expect(await pullInto(store, 'main', b.ref, answer(Buffer.from('another fill')))).toBe('mismatch')
      expect(await pullInto(store, 'main', b.ref, answer(Buffer.from('another file and then some')))).toBe('mismatch')
      expect(await pullInto(store, 'main', b.ref, answer(Buffer.from('another')))).toBe('mismatch')
      // the right bytes under a ref that lies about their type: asking again never helps
      expect(await pullInto(store, 'main', { ...b.ref, type: 'application/pdf' }, answer(b.bytes))).toBe('mismatch')
      expect(verifyRef(store, 'main', b.ref)).toBe(false)
      // the right bytes, and this machine's store has no room: tried again sooner, never a 24 h quarantine
      await expect(pullInto({ ...store, freeBytes: () => 0 }, 'main', b.ref, answer(b.bytes))).rejects.toThrow(/could not be kept here/)
      expect(await pullInto(store, 'main', b.ref, answer(b.bytes))).toBe('stored')
    } finally { done() }
  })
})

// ---- against a real published canvas (plan specs/43 section 10, part 2 of package Y) ----------------------------------

/**
 * Sync against a REAL `serve()` with a data dir (as test/files-published.test.ts starts one): the store, the route, the
 * rights and the validator of package S, not a stub. The repo syncing is another directory, connected as the operator
 * (MARVER_CLI_TOKEN), as `marver comments connect --token` leaves it.
 */
describe('syncOnce against a real published canvas (0.43)', () => {
  const PORT = 5761
  const base = `http://localhost:${PORT}`
  const TOKEN = 'f43y5e7a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e'
  let canvas = '', data = '', server: Server | null = null
  let repoRoot = '', repoDir = '', collab = { url: base, token: '', email: owner.email, operator: true }
  let member = { email: 'member@x.test', session: '', id: '' }
  // the build seeded a read-only board with a message naming a file that only the repo's store holds (D6)
  const seed = { text: 'seeded by the build, never its bytes', name: 'seed.md' }
  let seedRef: FileRef

  const blobOnCanvas = (board: string, r: FileRef) => existsSync(join(data, 'files', board, `${r.id}.txt`))
  const remoteLog = async (board: string) => ((await (await fetch(`${base}/__mv/api/comments/${board}`, { headers: { authorization: `Bearer ${collab.token}` } })).json()) as { events: CommentEvent[] }).events
  const roCreate = (id: string, o: Partial<CommentEvent> = {}) => create(id, { board: 'ro', ...o })

  beforeAll(async () => {
    canvas = realpathSync(mkdtempSync(join(tmpdir(), 'mv-sync-real-')))
    const dist = join(canvas, 'design', '.dist')
    mkdirSync(dist, { recursive: true })
    writeFileSync(join(dist, 'index.html'), '<!doctype html><html><body>BUNDLE</body></html>')
    writeFileSync(join(dist, 'meta.json'), JSON.stringify({ name: 'Sync', branding: true, notify: false, rights: { main: 'comment', ro: 'read' } }))
    data = join(canvas, 'data')
    // the owner first (the operator token acts as the owner), then a member who comments in a browser
    claimInvite(data, createInvite(data, owner.email).token, { password: 'long-enough-pass', name: owner.name })
    const s = claimInvite(data, createInvite(data, member.email).token, { password: 'long-enough-pass', name: 'Member' })
    member = { ...member, session: s.session, id: opaqueId(data, member.email) }
    // the repo: a file in its store, named by a message the build seeded on the read-only board
    const r = repo()
    repoRoot = r.root; repoDir = r.dir
    seedRef = (await local(repoRoot, 'ro', seed.name, seed.text)).ref
    const seeded = roCreate('seeded', { files: [seedRef] })
    appendEvents(repoDir, 'ro', [seeded])
    appendEvents(join(canvas, 'design', '.dist-seeds'), 'ro', [seeded])
    process.env.MARVER_DATA_DIR = data
    process.env.MARVER_PASSWORD = 'canvas-pw'
    process.env.MARVER_CLI_TOKEN = TOKEN
    server = await serve(canvas, PORT)
    collab = { ...collab, token: issueDeviceSession(data, TOKEN)!.token }
  })
  afterAll(async () => {
    if (server) await new Promise((r) => server!.close(r))
    delete process.env.MARVER_DATA_DIR; delete process.env.MARVER_PASSWORD; delete process.env.MARVER_CLI_TOKEN
    rmSync(canvas, { recursive: true, force: true })
    rmSync(repoRoot, { recursive: true, force: true })
  })

  it('a read-only board the build seeded: the operator backfills its blob; a reader then fetches it', async () => {
    expect(blobOnCanvas('ro', seedRef)).toBe(false)
    const out = await syncOnce(repoRoot, collab)
    expect(out.ro).toMatchObject({ pushed: 0, files: { pulled: 0, sent: 1 } })
    expect(blobOnCanvas('ro', seedRef)).toBe(true)
    const got = await fetch(`${base}/__mv/api/files/ro/${seedRef.id}`, { headers: { authorization: `Bearer ${member.session}` } })
    expect(got.status).toBe(200)
    expect(Buffer.from(await got.arrayBuffer()).toString()).toBe(seed.text)
    // the canvas's gen keys the cache: the next run asks nothing
    const gen = readFileSync(join(data, 'files', '.gen'), 'utf8')
    expect(readSyncFiles(repoRoot)[base]).toMatchObject({ gen, present: { ro: { [seedRef.id]: expect.any(Number) } } })
  })

  it('blobs, then events: the canvas holds the file before the comment naming it; a blob it lost (409 missing) is sent again', async () => {
    const { ref } = await local(repoRoot, 'main', 'notes.md', 'notes for the canvas')
    const c = create('blobs-first', { files: [ref] })
    appendEvents(repoDir, 'main', [c])
    const out = await syncOnce(repoRoot, collab)
    expect(out.main).toMatchObject({ pushed: 1, files: { sent: 1 } })
    expect(out.main.held).toBeUndefined()
    expect(blobOnCanvas('main', ref)).toBe(true)
    expect((await remoteLog('main')).find((e) => e.id === c.id)?.files).toEqual([ref])
    // the canvas loses the blob (a restore, a wiped volume) while the cache says it is there: the request answers 409
    // { missing }, sync forgets it, sends the bytes and asks once more
    for (const f of [`${ref.id}.txt`, `${ref.id}.json`, `${ref.id}.by.json`]) rmSync(join(data, 'files', 'main', f), { force: true })
    const again = create('names-it-again', { files: [ref], body: 'the same file, again' })
    appendEvents(repoDir, 'main', [again])
    expect((await syncOnce(repoRoot, collab)).main).toMatchObject({ pushed: 1, files: { sent: 1 } })
    expect(blobOnCanvas('main', ref)).toBe(true)
    expect((await remoteLog('main')).some((e) => e.id === again.id)).toBe(true)
    // the cache lost (a fresh clone): a touch finds the blob - its 200 is the ref (sameStored) - and no bytes go
    rmSync(join(repoRoot, 'design', '.local', 'sync-files.json'))
    const third = create('touched-only', { files: [ref], body: 'a third time' })
    appendEvents(repoDir, 'main', [third])
    const touched = await syncOnce(repoRoot, collab)
    expect(touched.main).toMatchObject({ pushed: 1 })
    expect(touched.main.files).toBeUndefined()
    expect(readSyncFiles(repoRoot)[base].present.main[ref.id]).toEqual(expect.any(Number))
  })

  it('the pull, verified end to end: a member\'s file on the canvas lands in the repo\'s store, the same bytes', async () => {
    const bytes = Buffer.from('# from a reviewer\n\nattached in the browser\n'), id = `f-${createHash('sha256').update(bytes).digest('hex')}`
    const cookie = { cookie: `mv_s=${member.session}; mv_c=tok`, 'x-mv-c': 'tok', 'x-mv-as': member.id, 'sec-fetch-site': 'same-origin' }
    const put = await fetch(`${base}/__mv/api/files/main/${id}`, { method: 'PUT', headers: { 'x-mv-name': 'review.md', ...cookie }, body: new Uint8Array(bytes) })
    expect(put.status).toBe(201)
    const theirs = await put.json() as FileRef
    const ev = { id: `ev-review-${Date.now().toString(36)}`, ts: Date.now(), type: 'create', commentId: `msg-review-${Date.now().toString(36)}`, frame: 'demo/hero', anchor: {}, author: { email: member.email, name: 'Member' }, files: [theirs] }
    const post = await fetch(`${base}/__mv/api/comments/main`, { method: 'POST', headers: { 'content-type': 'application/json', ...cookie }, body: JSON.stringify({ events: [ev] }) })
    expect(post.status).toBe(200)
    expect(verifyRef(localStore(repoRoot), 'main', theirs)).toBe(false)
    const out = await syncOnce(repoRoot, collab)
    expect(out.main).toMatchObject({ pulled: 1, files: { pulled: 1 } })
    expect(verifyRef(localStore(repoRoot), 'main', theirs, { hash: true })).toBe(true)
    expect(readFileSync(join(repoRoot, 'design', '.local', 'files', 'main', `${id}.txt`))).toEqual(bytes)
    expect(readLog(repoDir, 'main').find((e) => e.id === ev.id)?.files).toEqual([theirs])
    expect(readSyncFiles(repoRoot)[base].pulls.main).toBeUndefined()
  })

  it('a Jam asks-only edit of a Marver reply is synced and taken (r2 #35): the content invariant keeps its words', async () => {
    const thread = create('ask-marver', { body: 'a question for Marver' })
    const marver = { id: `jam-e1-${Date.now().toString(36)}`, ts: tick(), type: 'reply', commentId: `jam-r-${Date.now().toString(36)}`, parentId: thread.commentId, frame: 'demo/hero', board: 'main', author: { email: owner.email, name: owner.name }, body: 'Done - is this right?', agent: true } as CommentEvent
    appendEvents(repoDir, 'main', [thread, marver])
    expect((await syncOnce(repoRoot, collab)).main).toMatchObject({ pushed: 2 })
    const asks = { id: `jam-f-e1-${Date.now().toString(36)}`, ts: tick(), type: 'edit', commentId: marver.commentId, board: 'main', asks: true, author: { email: owner.email, name: owner.name }, agent: true } as CommentEvent
    appendEvents(repoDir, 'main', [asks])
    const out = await syncOnce(repoRoot, collab)
    expect(out.main).toMatchObject({ pushed: 1 })
    expect(out.main.held).toBeUndefined()
    const there = replay(await remoteLog('main')).find((t) => t.id === thread.commentId)!
    expect(there.replies.find((r) => r.id === marver.commentId)).toMatchObject({ body: 'Done - is this right?', asks: true })
  })

  it('101 small events: two requests (100, then 1), every one taken', async () => {
    const before = (await remoteLog('main')).length
    const many = Array.from({ length: 101 }, (_, i) => create(`small-${i}`, { body: `small ${i}` }))
    appendEvents(repoDir, 'main', many)
    const out = await syncOnce(repoRoot, collab)
    expect(out.main).toMatchObject({ pushed: 101 })
    const after = await remoteLog('main')
    expect(after.length).toBe(before + 101)
    expect(many.every((e) => after.some((x) => x.id === e.id))).toBe(true)
  })

  it('a reply, its edit and a resolve appended before their thread, 99 others between: the real canvas takes every request (Codex code r1 #9)', async () => {
    const thread = create('late-thread', { body: 'the thread, appended last' })
    const answer = reply('early-reply', 'late-thread'), fix = edit('early-reply', { body: 'fixed words' }), done = resolve('late-thread')
    const between = Array.from({ length: 99 }, (_, i) => create(`between-${i}`))
    appendEvents(repoDir, 'main', [answer, fix, ...between, done, thread])
    const out = await syncOnce(repoRoot, collab)
    expect(out.main).toMatchObject({ pushed: 103 })
    expect(out.main.held).toBeUndefined()
    const there = replay(await remoteLog('main')).find((t) => t.id === thread.commentId)!
    expect(there).toMatchObject({ resolved: true, replies: [{ id: answer.commentId, body: 'fixed words' }] })
  })

  it('a canvas whose storage is full: 507, the comment kept local as file-refused, the run not failed; the rest still goes', async () => {
    // fill the canvas past its 1 GB: sidecars count what the canvas holds (41 x 25 MB, no bytes needed for the count)
    const filler = join(data, 'files', 'filler')
    mkdirSync(filler, { recursive: true })
    for (let i = 0; i < 41; i++) writeFileSync(join(filler, `f-${i.toString(16).padStart(64, '0')}.json`), JSON.stringify({ type: 'text/plain', size: 25 * MB }))
    try {
      const { ref } = await local(repoRoot, 'main', 'late.md', 'too late for a full canvas')
      const refused = create('canvas-full', { files: [ref] }), answer = reply('on-full', 'canvas-full')
      const fine = create('words-only', { body: 'just words still go' })
      appendEvents(repoDir, 'main', [refused, answer, fine])
      const out = await syncOnce(repoRoot, collab)
      expect(out.main).toMatchObject({ pushed: 1, held: 2 })
      expect(whys(readHeld(repoRoot).main)).toEqual({ [refused.id]: 'file-refused', [answer.id]: 'thread-kept-here' })
      expect(blobOnCanvas('main', ref)).toBe(false)
      // the refusal was the canvas's storage: the same bytes, sent by hand, answer 507 `full`
      const bytes = readFileSync(join(repoRoot, 'design', '.local', 'files', 'main', `${ref.id}.txt`))
      const full = await fetch(`${base}/__mv/api/files/main/${ref.id}`, { method: 'PUT', headers: { authorization: `Bearer ${collab.token}`, 'x-mv-name': 'late.md' }, body: new Uint8Array(bytes) })
      expect(full.status).toBe(507)
      expect(await full.json()).toMatchObject({ code: 'full' })
      const there = await remoteLog('main')
      expect(there.some((e) => e.id === fine.id)).toBe(true)
      expect(there.some((e) => e.id === refused.id)).toBe(false)
      // remembered for an hour: the next run does not send the bytes again
      expect(readSyncFiles(repoRoot)[base].refused.main[ref.id]).toEqual(expect.any(Number))
    } finally { rmSync(filler, { recursive: true, force: true }) }
  })
})

describe('one sync at a time per repo (security verification r1, audit B)', () => {
  it('two runs started together in one process run one after the other, both whole', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      const { ref } = await local(root, 'main', 'c.md', 'two runs at once')
      appendEvents(dir, 'main', [create('t1', { files: [ref] })])
      const [a, b] = await Promise.all([syncOnce(root, opCollab(srv.url)), syncOnce(root, opCollab(srv.url))])
      expect(a.main).toMatchObject({ pushed: 1 })
      expect(b.main).toMatchObject({ pushed: 0 })
      // the second began after the first ended: one touch, one upload, one post - never two of each interleaved
      expect(srv.log.filter((l) => l.startsWith('PUT') || l.startsWith('POST'))).toEqual([`PUT touch main/${ref.id}`, `PUT bytes main/${ref.id}`, 'POST main 1'])
      expect(existsSync(join(root, 'design', '.local', 'sync.lock'))).toBe(false)
    } finally { await srv.close(); done() }
  })
  it('another live process holding the lock: the run stops at once and says so; a dead holder\'s lock is taken back', async () => {
    const { root, dir, done } = repo()
    const srv = await published()
    try {
      appendEvents(dir, 'main', [create('t1', { body: 'words' })])
      const lock = join(root, 'design', '.local', 'sync.lock')
      mkdirSync(join(root, 'design', '.local'), { recursive: true })
      // the test runner's parent: a live pid that is not this process
      writeFileSync(lock, `${process.ppid} abc`)
      await expect(syncOnce(root, opCollab(srv.url))).rejects.toThrow(/another comments sync is running/)
      expect(srv.log.filter((l) => l.startsWith('POST'))).toEqual([])
      expect(readFileSync(lock, 'utf8')).toBe(`${process.ppid} abc`)
      // a pid no process has: taken back, the run goes, the lock gone after
      writeFileSync(lock, '2147483646 dead')
      expect((await syncOnce(root, opCollab(srv.url))).main).toMatchObject({ pushed: 1 })
      expect(existsSync(lock)).toBe(false)
    } finally { await srv.close(); done() }
  })
})
