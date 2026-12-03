import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync, lutimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ORPHAN_AGE_MS, publishedStore, removeOrphans, sweepFileTemps, touchFile, type Store } from '../src/server/files.ts'
import { appendEvents, liveFileIds } from '../src/server/comments.ts'
import { collabHandler } from '../src/server/collab.ts'
import type { CommentEvent } from '../src/shared/events.ts'
import type { FileRef } from '../src/shared/files.ts'

/**
 * Orphans and sweeps on a published canvas (plan specs/43 section 5, table row "Orphans"): a blob no live message names
 * goes once its touch clock is 7 days old - sidecar, record, then bytes; one a log names stays, on a board no longer
 * published too; a touch keeps it; a deleted message's blob goes after its 7 days; an acceptance racing the sweep either
 * touches a blob that stays or finds it gone, never in between; links are never followed and a swapped data dir is
 * never swept through; and collab's own sweep runs at boot against every log on disk.
 */

const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`
const DAY = 86_400_000
let base = '', data = ''
let store: Store

/** a whole blob on a board, its clock `age` ms ago, its record naming `first` */
function blob(board: string, text: string, age: number, first = 'a'.repeat(24)): FileRef {
  const b = Buffer.from(`${text}\n`), id = idOf(b)
  const d = join(store.dir, board); mkdirSync(d, { recursive: true })
  writeFileSync(join(d, `${id}.json`), JSON.stringify({ type: 'text/plain', size: b.length }))
  writeFileSync(join(d, `${id}.by.json`), JSON.stringify({ first, keys: [first] }))
  writeFileSync(join(d, `${id}.txt`), b)
  const t = (Date.now() - age) / 1000
  for (const f of [`${id}.json`, `${id}.by.json`, `${id}.txt`]) utimesSync(join(d, f), t, t)
  return { id, name: `${text}.md`, type: 'text/plain', size: b.length }
}
const files = (board: string) => (existsSync(join(store.dir, board)) ? readdirSync(join(store.dir, board)).sort() : [])
const has = (board: string, r: FileRef) => existsSync(join(store.dir, board, `${r.id}.txt`))
let n = 0
const ev = (x: Record<string, unknown>): CommentEvent => ({ id: `e-${++n}-orphan`, ts: Date.now(), author: { email: 'a@x.test', name: 'A' }, ...x }) as CommentEvent
const liveFrom = (logs: Record<string, CommentEvent[]>) => (board: string) => liveFileIds(logs[board] ?? [])

beforeEach(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mv-orphans-')))
  data = join(base, 'data'); mkdirSync(data)
  store = publishedStore(data)
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('removeOrphans', () => {
  it('an unreferenced blob older than 7 days goes whole; a younger one, a referenced one and a touched one stay', async () => {
    const old = blob('main', 'old', 8 * DAY), young = blob('main', 'young', 6 * DAY), named = blob('main', 'named', 30 * DAY), touched = blob('main', 'touched', 9 * DAY)
    expect(await touchFile(store, 'main', touched.id)).toMatchObject({ type: 'text/plain' })
    const logs = { main: [ev({ type: 'create', commentId: 'c-1', body: '', files: [named] })] }
    expect(await removeOrphans(store, liveFrom(logs))).toEqual([old.id])
    expect(files('main').filter((f) => f.startsWith(old.id))).toEqual([])
    for (const r of [young, named, touched]) expect(has('main', r)).toBe(true)
    // the clock is the bytes' mtime: an old sidecar beside fresh bytes is not old
    const t = (Date.now() - 20 * DAY) / 1000
    utimesSync(join(store.dir, 'main', `${young.id}.json`), t, t)
    expect(await removeOrphans(store, liveFrom(logs))).toEqual([])
  })

  it('a deleted message\'s blob goes after its 7 days; an edit that replaced the list frees the old file; keeping the list keeps it', async () => {
    const a = blob('main', 'a', 8 * DAY), b = blob('main', 'b', 8 * DAY), c = blob('main', 'c', 8 * DAY)
    const logs = { main: [
      ev({ type: 'create', commentId: 'c-1', body: 'x', files: [a] }),
      ev({ type: 'delete', commentId: 'c-1' }),
      ev({ type: 'create', commentId: 'c-2', body: 'y', files: [b] }),
      ev({ type: 'edit', commentId: 'c-2', files: [c] }),
      ev({ type: 'edit', commentId: 'c-2', body: 'words only, files kept' }),
    ] }
    expect((await removeOrphans(store, liveFrom(logs))).sort()).toEqual([a.id, b.id].sort())
    expect(has('main', c)).toBe(true)
  })

  it('an acceptance racing the sweep: its touch either keeps the blob or finds it gone - never a message naming a removed blob', async () => {
    const refs = Array.from({ length: 30 }, (_, i) => blob('main', `race ${i}`, 10 * DAY))
    const sweep = removeOrphans(store, () => new Set())
    const touches = await Promise.all(refs.map((r) => touchFile(store, 'main', r.id)))
    await sweep
    refs.forEach((r, i) => expect(!!touches[i]).toBe(has('main', r)))
  })

  it('more than 200 orphans on one board: all go, the store lock released between batches', async () => {
    for (let i = 0; i < 230; i++) blob('main', `many ${i}`, 8 * DAY)
    const gone = await removeOrphans(store, () => new Set())
    expect(gone).toHaveLength(230)
    expect(files('main')).toEqual([])
    expect(existsSync(join(store.dir, '.lock'))).toBe(false)
  })

  it('never follows a link: a planted link is removed itself, its target kept; a linked board folder is never entered', async () => {
    const outside = join(base, 'outside'); mkdirSync(outside)
    writeFileSync(join(outside, 'target'), 'keep')
    const id = idOf(Buffer.from('linked'))
    const d = join(store.dir, 'main'); mkdirSync(d, { recursive: true })
    writeFileSync(join(d, `${id}.json`), JSON.stringify({ type: 'text/plain', size: 4 }))
    symlinkSync(join(outside, 'target'), join(d, `${id}.txt`))
    const t = (Date.now() - 9 * DAY) / 1000
    utimesSync(join(d, `${id}.json`), t, t); lutimesSync(join(d, `${id}.txt`), t, t)
    // a board folder that is a link to a folder holding an old blob
    mkdirSync(join(outside, 'board'))
    const ob = Buffer.from('outside\n'), oid = idOf(ob)
    writeFileSync(join(outside, 'board', `${oid}.json`), JSON.stringify({ type: 'text/plain', size: ob.length })); writeFileSync(join(outside, 'board', `${oid}.txt`), ob)
    for (const f of [`${oid}.json`, `${oid}.txt`]) utimesSync(join(outside, 'board', f), t, t)
    symlinkSync(join(outside, 'board'), join(store.dir, 'linked'))
    await removeOrphans(store, () => new Set())
    expect(readFileSync(join(outside, 'target'), 'utf8')).toBe('keep')
    expect(files('main')).toEqual([])
    expect(readdirSync(join(outside, 'board')).sort()).toEqual([`${oid}.json`, `${oid}.txt`].sort())
  })

  it('the data dir swapped for a link mid-sweep: nothing is removed through it', async () => {
    blob('alpha', 'one', 8 * DAY)
    const two = blob('bravo', 'two', 8 * DAY)
    // the outside holds a copy of the store, every blob old
    const outside = join(base, 'outside')
    let swapped = false
    const live = (board: string) => {
      if (board === 'bravo' && !swapped) {
        swapped = true
        renameSync(data, join(base, 'moved'))
        mkdirSync(join(outside, 'files', 'bravo'), { recursive: true })
        for (const f of readdirSync(join(base, 'moved', 'files', 'bravo'))) writeFileSync(join(outside, 'files', 'bravo', f), readFileSync(join(base, 'moved', 'files', 'bravo', f)))
        const t = (Date.now() - 9 * DAY) / 1000
        for (const f of readdirSync(join(outside, 'files', 'bravo'))) utimesSync(join(outside, 'files', 'bravo', f), t, t)
        symlinkSync(outside, data)
      }
      return new Set<string>()
    }
    await removeOrphans(store, live)
    expect(readdirSync(join(outside, 'files', 'bravo')).filter((f) => f.startsWith(two.id))).toHaveLength(3)
    expect(existsSync(join(base, 'moved', 'files', 'bravo', `${two.id}.txt`))).toBe(true)
  })
})

describe('sweepFileTemps on the published store', () => {
  it('an hour-old record with no sidecar goes, a fresh one stays; old temps go', () => {
    const d = join(store.dir, 'main'); mkdirSync(d, { recursive: true })
    const a = idOf(Buffer.from('a')), b = idOf(Buffer.from('b'))
    writeFileSync(join(d, `${a}.by.json`), JSON.stringify({ first: 'x', keys: ['x'] }))
    writeFileSync(join(d, `${b}.by.json`), JSON.stringify({ first: 'x', keys: ['x'] }))
    writeFileSync(join(d, `${a}.123456789abc.part`), 'half')
    const t = (Date.now() - 2 * 3_600_000) / 1000
    utimesSync(join(d, `${a}.by.json`), t, t); utimesSync(join(d, `${a}.123456789abc.part`), t, t)
    sweepFileTemps(store)
    expect(readdirSync(d)).toEqual([`${b}.by.json`])
  })

  /** Run `fn` with node:fs's `name` wrapped so that `before(path)` runs ahead of the first call whose path matches - a
   *  swap landing between the sweep's listing and its look at one file (files.ts imports node:fs by name, so the
   *  builtin's ESM bindings are synced to the wrapper, then back). */
  function onFirst<T>(name: 'lstatSync' | 'openSync', match: (p: string) => boolean, before: () => void, fn: () => T): T {
    const orig = (fs as any)[name]
    let fired = false
    ;(fs as any)[name] = function (this: unknown, p: unknown, ...rest: unknown[]) {
      if (!fired && typeof p === 'string' && match(p)) { fired = true; before() }
      return orig.call(this, p, ...rest)
    }
    syncBuiltinESMExports()
    try { return fn() } finally { (fs as any)[name] = orig; syncBuiltinESMExports() }
  }
  const HOUR2 = (Date.now() - 2 * 3_600_000) / 1000
  /** the data dir swapped for a link to `outside`, which holds a copy of the store with every file two hours old */
  function swapData(outside: string) {
    renameSync(data, join(base, 'moved'))
    const copy = (from: string, to: string) => {
      mkdirSync(to, { recursive: true })
      for (const f of readdirSync(from, { withFileTypes: true })) {
        if (f.isDirectory()) copy(join(from, f.name), join(to, f.name))
        else { writeFileSync(join(to, f.name), readFileSync(join(from, f.name))); utimesSync(join(to, f.name), HOUR2, HOUR2) }
      }
    }
    copy(join(base, 'moved'), outside)
    symlinkSync(outside, data)
  }

  it('the data dir swapped for a link mid-sweep (r1 #11): no temp, record or sidecar is removed through it', () => {
    const d = join(store.dir, 'main'); mkdirSync(d, { recursive: true })
    const a = idOf(Buffer.from('a'))
    for (const f of [`${a}.111111111111.part`, `${a}.222222222222.part`, `${a}.by.json`]) { writeFileSync(join(d, f), 'x'); utimesSync(join(d, f), HOUR2, HOUR2) }
    const outside = join(base, 'outside')
    // the first look at a temp of the real folder: the listing is done, the data dir becomes a link
    onFirst('lstatSync', (p) => p.endsWith('.part') && p.startsWith(d), () => swapData(outside), () => sweepFileTemps(store))
    expect(readdirSync(join(outside, 'files', 'main')).sort()).toEqual([`${a}.111111111111.part`, `${a}.222222222222.part`, `${a}.by.json`].sort())
    // nothing of the real folder (moved away) was removed through the link either - the next hour's sweep takes them
    expect(readdirSync(join(base, 'moved', 'files', 'main')).sort()).toEqual([`${a}.111111111111.part`, `${a}.222222222222.part`, `${a}.by.json`].sort())
  })

  it('the data dir swapped for a link while stale reservations are pruned (r1 #11): none is removed through it', () => {
    const res = join(store.dir, '.reserve'); mkdirSync(res, { recursive: true })
    const dead = { pid: 2 ** 22 + 7, at: Date.now() - 7_200_000, until: Date.now() - 3_600_000, key: 'k', disk: 1, charge: 1, count: 1 }
    const names = ['a'.repeat(24), 'b'.repeat(24)].map((n) => `${n}.json`)
    for (const n of names) writeFileSync(join(res, n), JSON.stringify(dead))
    const outside = join(base, 'outside')
    onFirst('openSync', (p) => p.startsWith(res) && p.endsWith('.json'), () => swapData(outside), () => sweepFileTemps(store))
    expect(readdirSync(join(outside, 'files', '.reserve')).sort()).toEqual(names.sort())
    // unswapped, the same sweep prunes them
    rmSync(data); renameSync(join(base, 'moved'), data)
    sweepFileTemps(store)
    expect(readdirSync(res)).toEqual([])
  })
})

describe("collab's own sweep, at boot", () => {
  it('reads every log on disk - a board no longer published keeps what its log names; the rest goes', async () => {
    const dist = join(base, 'dist'); mkdirSync(dist)
    writeFileSync(join(dist, 'meta.json'), JSON.stringify({ name: 'X', rights: { main: 'comment' } }))
    const kept = blob('retired', 'kept', 20 * DAY), dropped = blob('retired', 'dropped', 20 * DAY), live = blob('main', 'live', 20 * DAY), stray = blob('main', 'stray', 20 * DAY)
    appendEvents(join(data, 'comments'), 'retired', [ev({ type: 'create', commentId: 'c-r', body: 'old board', files: [kept] })])
    appendEvents(join(data, 'comments'), 'main', [ev({ type: 'create', commentId: 'c-m', body: 'live', files: [live] })])
    collabHandler(data, dist)
    const by = Date.now() + 3000
    while (Date.now() < by && (has('retired', dropped) || has('main', stray))) await new Promise((r) => setTimeout(r, 20))
    expect([has('retired', kept), has('retired', dropped), has('main', live), has('main', stray)]).toEqual([true, false, true, false])
    expect(ORPHAN_AGE_MS).toBe(7 * DAY)
    expect(statSync(join(store.dir, 'main', `${live.id}.txt`)).size).toBe(live.size)
  })
})
