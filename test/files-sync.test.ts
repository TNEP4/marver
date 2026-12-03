import { describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appendEvents, readLog, type CommentEvent } from '../src/server/comments.ts'
import { heldWords, readHeld, serverCapabilities, syncOnce, unauthorized } from '../src/server/sync.ts'
import { validateEvents } from '../src/server/collab.ts'
import { replay } from '../src/shared/events.ts'
import { parseFilesCap, type FileRef } from '../src/shared/files.ts'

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

/** A published canvas behind a fake fetch: the real 0.42 validator (it refuses any `files`), or - when the answer
 *  announces `files` - one that takes them. Every POST body is kept. */
function canvas(caps: Record<string, unknown>) {
  const events: CommentEvent[] = [], batches: CommentEvent[][] = []
  const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    const send = (status: number, data: unknown) => new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } })
    const p = String(url).replace('http://canvas.test/__mv/api/', '')
    if (p === 'capabilities') return send(200, caps)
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
      const bad = validateEvents(takesFiles ? incoming.map(({ files: _f, ...e }) => e as CommentEvent) : incoming, events, owner, 'main', { operator: true })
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
