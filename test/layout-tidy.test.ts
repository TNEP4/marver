// Spec 45 Parts 2 and 5, the daemon's half: `boards tidy` refused unless it is safe and written once when it is
// (S1, S2), Undo exact or refused (S3), the Layout check note (S4), the op answered by the daemon only (S5), and the CLI
// over it (C1, C2). Spec 46 Part 1 (D1): the tail tidy a spawned run's leaving does, with no session. A "session" is a connection whose process is this test; its commands go through the same files a
// real session's do.
import { afterEach, describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { createJam, daemonSeams, type JamCore, type JamHooks } from '../src/server/jam/daemon.ts'
import { apiMiddleware } from '../src/server/api.ts'
import { ROUTE } from '../src/cli/name.ts'
import { ALL_SCENES } from '../src/shared/board-tree.ts'
import { appendEvents, readLog, replay, type CommentEvent } from '../src/server/comments.ts'
import { record } from '../src/server/jam/ledger.ts'
import { claudeAdapter } from '../src/server/jam/adapter/claude.ts'
import { readConn, upsertConn, type Conn } from '../src/server/jam/conn.ts'
import { request } from '../src/server/jam/transport.ts'
import { layoutSeams, SETTLED_WHY } from '../src/server/jam/layout.ts'
import { read as readJournal, write as writeJournal } from '../src/server/jam/journal.ts'
import { boardRev } from '../src/shared/board-geometry.ts'
import { hash } from '../src/server/hash.ts'
import { noteRecordFile, readTidyRecord, tidyRecordFile, undoTidy } from '../src/server/layout-state.ts'
import { boardsCheck, boardsTidy, boardsTidyUndo, formatCheck, rawOption, type LayoutTransport } from '../src/cli/boards-layout.ts'
import type { JamAdapter, JobPacket } from '../src/server/jam/types.ts'
import { goalText } from '../src/server/jam/packet.ts'
import { jamRules, RULES_PATH } from '../src/server/jam/rules.ts'
import { CHECK_LINE, checkLineSelf, sessionBrief } from '../src/server/jam/session-brief.ts'
import type { JamConfig } from '../src/server/config.ts'

const CFG: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: false, capture: 'confirm', loc: true, names: false, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
const AGENT = fileURLToPath(new URL('./fixtures/jam-agent.cjs', import.meta.url))
const agent = (opts: Record<string, unknown> = {}): JamAdapter => ({
  name: 'claude', supportsSubagents: true,
  spawnArgs(goal) {
    const file = /design\/\.local\/jam\/packets\/[\w-]+\.json/.exec(goal)![0]
    return { cmd: process.execPath, args: [AGENT, file], env: { MODE: '"ok"', OPTS: JSON.stringify(opts) } }
  },
  parse: claudeAdapter.parse,
})
const SLOW = 30_000
const OWNER = { email: 'nic@local', name: 'Nic' }
const SES = 'ses-1792399514739-abcd12'
const until = async (ok: () => boolean, ms = 8_000, step?: () => unknown) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (ok()) return true; await step?.(); await new Promise((r) => setTimeout(r, 25)) }
  return ok()
}

/** A deck of three slides, its third far from where the recipe puts it; and a `home` board with one frame. */
function workspace() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-tidy-')))
  for (const d of ['design/.local', 'design/boards', 'design/scenes/deck', 'design/scenes/demo', 'design/comments']) mkdirSync(join(root, d), { recursive: true })
  writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify(OWNER))
  const frames = [
    { id: 'deck/01-a', scene: 'deck', slide: true, title: '1 · A', file: 'design/scenes/deck/01-a.tsx' },
    { id: 'deck/02-b', scene: 'deck', slide: true, title: '2 · B', file: 'design/scenes/deck/02-b.tsx' },
    { id: 'deck/03-c', scene: 'deck', slide: true, title: '3 · C', file: 'design/scenes/deck/03-c.tsx' },
    { id: 'demo/hero', scene: 'demo', title: 'Hero', file: 'design/scenes/demo/hero.tsx' },
  ]
  for (const f of frames) writeFileSync(join(root, f.file), 'export default () => <h1>x</h1>\n')
  writeFileSync(join(root, 'design', 'manifest.json'), JSON.stringify({ frames, scenes: [{ name: 'deck' }, { name: 'demo' }] }))
  const deck = { version: 1, name: 'deck', auto: false, type: 'deck', layout: { rows: [['deck']] },
    nodes: [{ key: 'n1', frame: 'deck/01-a', x: 0, y: 0 }, { key: 'n2', frame: 'deck/02-b', x: 1420, y: 0 }, { key: 'n3', frame: 'deck/03-c', x: 9000, y: 4000 }] }
  writeBoard(root, 'deck', deck)
  writeBoard(root, 'home', { version: 1, name: 'home', auto: false, layout: { rows: [['demo']] }, nodes: [{ key: 'h1', frame: 'demo/hero', x: 0, y: 0 }] })
  return root
}
const boardFile = (root: string, b: string) => join(root, 'design', 'boards', `${b}.json`)
const writeBoard = (root: string, b: string, json: unknown) => writeFileSync(boardFile(root, b), JSON.stringify(json, null, 2) + '\n')
const text = (root: string, b: string) => readFileSync(boardFile(root, b), 'utf8')
const rev = (root: string, b: string) => boardRev(text(root, b))
const tag = (root: string, board: string, frame: string, body = '@marver make it blue') => {
  const id = randomUUID()
  const ev: CommentEvent = { id, ts: Date.now(), type: 'create', commentId: id, frame, nodeKey: frame, board, author: OWNER, body }
  appendEvents(join(root, 'design', 'comments'), board, [ev])
  record(root, board, id)
  return ev
}

let cleanup: (() => void)[] = []
afterEach(() => { for (const f of cleanup.splice(0)) f(); delete layoutSeams.beforeRename; delete layoutSeams.afterCtx; delete layoutSeams.beforeNote; delete daemonSeams.redeliverMs })

async function setup(o: { cfg?: Partial<JamConfig>; adapter?: JamAdapter; hooks?: JamHooks; before?: (root: string) => void } = {}) {
  const root = workspace()
  o.before?.(root)
  const logs: string[] = []
  const jam = createJam(root, { ...CFG, ...o.cfg }, o.adapter ?? agent({ hang: true }), (m) => logs.push(m), o.hooks)
  cleanup.push(() => { jam.stop(); rmSync(root, { recursive: true, force: true }) })
  await jam.tick()
  const conn = upsertConn(root, 'claude', randomUUID(), { pid: process.pid, cwd: root }, Date.now(), true)
  const ask = (args: Record<string, unknown>, c: Conn = conn) => op('layout', args, c)
  const op = async (name: Parameters<typeof request>[2], args: Record<string, unknown>, c: Conn = conn) => {
    let out: Record<string, unknown> | undefined
    const p = request(root, readConn(root, c.id) ?? c, name, args, 20_000).then((r) => { out = r })
    await until(() => !!out, 15_000, () => jam.runs.tick())
    await p
    return out!
  }
  const tidy = (board: string, extra: Record<string, unknown> = {}) => ask({ board, mode: 'tidy', base: rev(root, board), why: 'the runs are done', ...extra })
  return { root, jam, conn, ask, op, tidy, logs }
}
/** a batch at work (the agent hangs) for a tag on `board`, about `frame` */
const working = async (jam: JamCore, root: string, board: string, frame: string) => {
  tag(root, board, frame)
  // (tick() waits for the runs it starts, and this agent never ends)
  await jam.poke(); void jam.tick()
  const ok = await until(() => jam.snapshot().batches.some((b) => b.state === 'claimed' && b.members.some((m) => m.board === board)), 8_000)
  if (!ok) console.log(JSON.stringify({ cards: jam.snapshot().cards.map((c) => [c.state, c.board, c.note]), batches: jam.snapshot().batches.map((b) => [b.state, b.members]) }))
  expect(ok).toBe(true)
}

describe('S1 tidy refusals - nothing is written for any of them', () => {
  it('a run working on the board, by its member or by a frame it holds there (r4-3)', async () => {
    const { root, jam, tidy } = await setup()
    const before = text(root, 'deck')
    // a run from home that holds deck/02-b - a frame on deck - keeps deck busy too
    await working(jam, root, 'home', 'deck/02-b')
    const r = await tidy('deck')
    expect(r).toMatchObject({ ok: false, refused: 'busy', error: 'a run is still working on deck' })
    expect(text(root, 'deck')).toBe(before)
    expect(existsSync(tidyRecordFile(root, 'deck'))).toBe(false)
  }, SLOW)

  it('an auto board: a run holding a frame the board shows but does not list is at work on it (Codex code r1 #4)', async () => {
    const { root, jam, ask, tidy } = await setup()
    // `all` lists only deck/01-a (far off): every other frame of the canvas is on it too, unlisted
    writeBoard(root, 'all', { version: 1, name: 'all', auto: true, nodes: [{ key: 'a1', frame: 'deck/01-a', x: 9000, y: 9000 }] })
    const before = text(root, 'all')
    await working(jam, root, 'home', 'demo/hero')
    expect((await ask({ board: 'all', mode: 'check' })).state).toBe('busy')
    expect(await tidy('all')).toMatchObject({ ok: false, refused: 'busy', error: 'a run is still working on all' })
    expect(text(root, 'all')).toBe(before)
    // a board that neither lists nor shows the run's frame is not held back by it
    expect((await ask({ board: 'deck', mode: 'check' })).state).not.toBe('busy')
  }, SLOW)

  it('a capture of the session open, and a registration on its way in (r4-2)', async () => {
    const { root, jam, tidy } = await setup()
    await jam.session({ action: 'start', id: SES })
    const cap = `cap-${Date.now()}-abc123`
    expect(jam.captureOpen(cap, SES, true)).toBe('ok')
    expect(await tidy('deck')).toMatchObject({ ok: false, refused: 'capture', error: 'the owner is recording a capture - try after it lands' })
    jam.captureOpen(cap, SES, false)
    const answered = jam.captureSeen()
    expect((await tidy('deck')).refused).toBe('capture')
    answered()
    expect((await tidy('deck')).ok).toBe(true)
  })

  it('changed since --base, arranged, archive, a device view, held overlaps, the lock taken, the switch off', async () => {
    const { root, ask, tidy } = await setup()
    const before = text(root, 'deck')
    expect(await ask({ board: 'deck', mode: 'tidy', base: '00000000', why: 'x' })).toMatchObject({ ok: false, refused: 'changed', error: 'deck changed since rev 00000000 - run boards check again' })
    const base = JSON.parse(before)
    for (const [over, why, line] of [
      [{ arranged: true }, 'arranged', 'deck is arranged by hand - ask the owner first'],
      [{ deviceView: 'mobile' }, 'device', 'deck is in a device view'],
    ] as const) {
      writeBoard(root, 'deck', { ...base, ...over })
      const was = text(root, 'deck')
      expect(await tidy('deck')).toMatchObject({ ok: false, refused: why, error: line })
      expect(text(root, 'deck')).toBe(was)
    }
    // held: a held card where slide 2 belongs
    writeBoard(root, 'deck', { ...base, nodes: [base.nodes[0], { ...base.nodes[1], x: 9000, y: 4000 }, { ...base.nodes[2], x: 1420, y: 0, placed: true }] })
    expect(await tidy('deck')).toMatchObject({ ok: false, refused: 'held', error: 'a tidy would overlap 1 held frames - ask the owner to free them' })
    // the lock held by another writer (V's pinVersion across an await): refused at once
    writeBoard(root, 'deck', base)
    const lock = join(root, 'design', 'boards', '.deck.lock')
    writeFileSync(lock, `${process.pid} ${Date.now()}\n`)
    const t0 = Date.now()
    expect(await tidy('deck')).toMatchObject({ ok: false, refused: 'locked', error: 'being written - try again' })
    expect(Date.now() - t0).toBeLessThan(10_000)
    rmSync(lock)
    expect(existsSync(tidyRecordFile(root, 'deck'))).toBe(false)
  })

  it('an archive board is reported, never rearranged', async () => {
    const { root, tidy } = await setup()
    writeBoard(root, 'archive', { version: 1, name: 'archive', auto: false, layout: { rows: [['deck']] }, nodes: [{ key: 'a1', frame: 'deck/01-a', x: 7000, y: 7000 }, { key: 'a2', frame: 'deck/02-b', x: 0, y: 0 }] })
    expect(await tidy('archive')).toMatchObject({ ok: false, refused: 'archive', error: 'archive boards are reported, not rearranged' })
  })

  it('the switch off', async () => {
    const { root, tidy } = await setup({ cfg: { layout: false } })
    const before = text(root, 'deck')
    expect(await tidy('deck')).toMatchObject({ ok: false, refused: 'off' })
    expect(text(root, 'deck')).toBe(before)
  })

  it('a recipe that fails its dry run', async () => {
    const { tidy } = await setup()
    const r = await tidy('deck', { recipe: { rows: [['deck'], [{ space: 600 }], ['ghost']] } })
    expect(r.ok).toBe(false)
    expect(String(r.error)).toMatch(/^the recipe is refused: .*space.*ghost/)
  })
})

describe('S2 tidy writes once', () => {
  it('the positions, the recipe, laidOut and tidied in one rename; the answer\'s sha is the file\'s; the undo record holds the file before', async () => {
    const { root, jam, tidy } = await setup()
    // a run on home never holds deck back
    await working(jam, root, 'home', 'demo/hero')
    const before = text(root, 'deck')
    const recipe = { rows: [['deck']], scenes: { deck: { rows: [['01-a', '02-b', '03-c']] } } }
    const r = await tidy('deck', { recipe })
    expect(r).toMatchObject({ ok: true, mode: 'tidy', recipe: true })
    expect(r.moved).toBeGreaterThanOrEqual(1)
    const after = text(root, 'deck')
    expect(r.sha).toBe(hash(after))
    const b = JSON.parse(after)
    expect(b.layout).toEqual(recipe)
    expect(b.tidied).toMatchObject({ why: 'the runs are done' })
    expect(b.nodes.map((n: any) => n.y)).toEqual([0, 0, 0])
    expect(b.nodes[0].x < b.nodes[1].x && b.nodes[1].x < b.nodes[2].x).toBe(true)
    const rec = readTidyRecord(root, 'deck')!
    expect([rec.wrote, rec.before, rec.why]).toEqual([hash(after), before, 'the runs are done'])
    // nothing more to do: said, nothing written
    expect(await tidy('deck')).toMatchObject({ ok: true, nothing: true, moved: 0 })
    expect(text(root, 'deck')).toBe(after)
  }, SLOW)

  it('a board with no layout of its own is left to the owner', async () => {
    const { root, tidy } = await setup()
    const b = JSON.parse(text(root, 'deck')); delete b.layout
    writeBoard(root, 'deck', b)
    expect(await tidy('deck')).toMatchObject({ ok: false, refused: 'hand' })
  })
})

describe('S3 Undo', () => {
  it('puts the file back byte for byte while it is exactly what the tidy wrote; refused after any write since', async () => {
    const { root, tidy } = await setup()
    const before = text(root, 'deck')
    expect((await tidy('deck')).ok).toBe(true)
    expect(boardsTidyUndo(root, 'deck')).toEqual({ exit: 0, line: 'Put deck back as it was before the tidy.' })
    expect(text(root, 'deck')).toBe(before)
    expect(readTidyRecord(root, 'deck')).toBeNull()
    expect(boardsTidyUndo(root, 'deck').exit).toBe(1)
    // a page drag (any write) after the tidy: refused, nothing changes
    expect((await tidy('deck')).ok).toBe(true)
    const b = JSON.parse(text(root, 'deck')); b.nodes[0].x = 33; b.arranged = true
    writeBoard(root, 'deck', b)
    const dragged = text(root, 'deck')
    expect(boardsTidyUndo(root, 'deck')).toEqual({ exit: 1, line: 'deck changed since the tidy - nothing was put back.' })
    expect(text(root, 'deck')).toBe(dragged)
  })

  it('the canvas\'s Undo never waits for the board\'s lock (it would block the event loop of the lock\'s holder): refused at once', async () => {
    const { root, tidy } = await setup()
    expect((await tidy('deck')).ok).toBe(true)
    const tidied = text(root, 'deck')
    const lock = join(root, 'design', 'boards', '.deck.lock')
    writeFileSync(lock, `${process.pid} ${Date.now()}\n`)
    const t0 = Date.now()
    expect(undoTidy(root, 'deck', 0)).toEqual({ ok: false, line: 'being written - try again' })
    expect(Date.now() - t0).toBeLessThan(500)
    rmSync(lock)
    expect(text(root, 'deck')).toBe(tidied)
    expect(undoTidy(root, 'deck', 0).ok).toBe(true)
  })

  it('a crash between the record and the rename: the board is unchanged and Undo refuses', async () => {
    const { root, tidy } = await setup()
    const before = text(root, 'deck')
    layoutSeams.beforeRename = () => { throw new Error('the power went') }
    const r = await tidy('deck')
    expect(r.ok).toBe(false)
    expect(text(root, 'deck')).toBe(before)
    expect(readTidyRecord(root, 'deck')).not.toBeNull()
    expect(boardsTidyUndo(root, 'deck').exit).toBe(1)
    expect(text(root, 'deck')).toBe(before)
  })
})

describe('S4 the Layout check note', () => {
  const thread = (root: string, board: string) => {
    const id = JSON.parse(readFileSync(noteRecordFile(root, board), 'utf8')).commentId
    return replay(readLog(join(root, 'design', 'comments'), board)).find((t) => t.id === id)!
  }
  it('check writes it when the owner findings change, edits it in place, resolves it when clean, reopens it when they return (r4-7)', async () => {
    const { root, jam, ask } = await setup()
    const before = text(root, 'deck')
    expect(await ask({ board: 'deck', mode: 'check', notes: ['one thing'] })).toMatchObject({ ok: true, state: 'ready', noteWritten: true })
    let t = thread(root, 'deck')
    expect([t.body, t.agent, t.resolved, t.frame]).toEqual(['Layout check\n1. one thing', true, false, undefined])
    expect((await ask({ board: 'deck', mode: 'check', notes: ['one thing'] })).noteWritten).toBe(false)
    await ask({ board: 'deck', mode: 'check', notes: ['one thing', 'two things'] })
    t = thread(root, 'deck')
    expect(t.body).toBe('Layout check\n1. one thing\n2. two things')
    await ask({ board: 'deck', mode: 'check', notes: [] })
    t = thread(root, 'deck')
    expect([t.body, t.resolved]).toEqual(['Layout check\nLayout looks right.', true])
    await ask({ board: 'deck', mode: 'check', notes: ['it came back'] })
    t = thread(root, 'deck')
    expect([t.body, t.resolved]).toEqual(['Layout check\n1. it came back', false])
    // one thread, never a card, and the board never changed
    expect(replay(readLog(join(root, 'design', 'comments'), 'deck')).length).toBe(1)
    await jam.poke()
    expect(jam.snapshot().cards.length).toBe(0)
    expect(text(root, 'deck')).toBe(before)
  })
})

describe('spec 46 D1: the tail tidy - a spawned run leaves, Marver tidies its boards once, guarded, then writes the note', () => {
  const thread = (root: string, board: string) => {
    const id = JSON.parse(readFileSync(noteRecordFile(root, board), 'utf8')).commentId
    return replay(readLog(join(root, 'design', 'comments'), board)).find((t) => t.id === id)!
  }
  const said = (logs: string[], re: RegExp) => logs.filter((l) => re.test(l)).length
  /** the deck with slide 2 off its place (a tidy moves it) and slide 3 held far away (an owner finding) */
  const drifted = (root: string, over: Record<string, unknown> = {}) => {
    const b = JSON.parse(text(root, 'deck'))
    b.nodes[1] = { ...b.nodes[1], x: 5000, y: 3000 }
    b.nodes[2].placed = true
    writeBoard(root, 'deck', { ...b, ...over })
  }
  /** a tag on deck, run by the spawned agent; resolves once its replies are posted */
  const runOn = async (s: Awaited<ReturnType<typeof setup>>, frame = 'deck/01-a') => {
    const n = said(s.logs, /jam: replied/)
    tag(s.root, 'deck', frame)
    await s.jam.poke()
    expect(await until(() => said(s.logs, /jam: replied/) > n, 12_000, () => s.jam.tick())).toBe(true)
  }
  const NO_TIDY = /Marver tidied/
  /** what a refused or skipped tail would have done by now */
  const settle = () => new Promise((r) => setTimeout(r, 600))

  it('one write by Marver (`by: marver`, after a Live Jam run), then the note from the board as tidied; check says Tidied by Marver', async () => {
    const s = await setup({ adapter: agent() })
    drifted(s.root)
    const home = text(s.root, 'home')
    await runOn(s)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    const after = text(s.root, 'deck'), b = JSON.parse(after)
    expect(b.tidied).toMatchObject({ why: SETTLED_WHY, by: 'marver' })
    expect([b.nodes[1].y, b.nodes[2].x]).toEqual([0, 9000])   // slide 2 back in the row; the held slide stays
    expect(readTidyRecord(s.root, 'deck')!.wrote).toBe(hash(after))
    expect(said(s.logs, /jam: Marver tidied deck \(1 moved\): after a Live Jam run/)).toBe(1)
    // the note after the tidy, from the board as it now is: the owner finding, no refusal
    const t = thread(s.root, 'deck')
    expect(t.body).toMatch(/^Layout check\n1\. 1 frame on this board is held where it was dropped/)
    expect(t.body).not.toContain('did not tidy')
    expect(t.ts).toBeGreaterThanOrEqual(Date.parse(b.tidied.at))
    expect(text(s.root, 'home')).toBe(home)
    const r = await s.ask({ board: 'deck', mode: 'check' })
    expect(String(r.line)).toMatch(/^Tidied by Marver at \d\d:\d\d \(after a Live Jam run\)$/)
  }, SLOW)

  it('a successor on the board, started by the pump that follows: refused while it works; the board is tidied when the last run leaves', async () => {
    const s = await setup({ adapter: agent({ delay: 1500 }) })
    drifted(s.root)
    const before = text(s.root, 'deck')
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke(); void s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => b.state === 'claimed'), 8_000)).toBe(true)
    // a second tag on the same frame waits for the first, and starts as it leaves
    tag(s.root, 'deck', 'deck/01-a', '@marver and bigger')
    await s.jam.poke()
    expect(await until(() => said(s.logs, /Marver did not tidy deck - a run is still working on deck/) === 1, 12_000)).toBe(true)
    expect(text(s.root, 'deck')).toBe(before)
    // the run at work changes the board and settles it as it leaves: nothing now, not even the note
    await new Promise((r) => setTimeout(r, 300))
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
    expect(await until(() => said(s.logs, NO_TIDY) === 1, 12_000, () => s.jam.tick())).toBe(true)
    await settle()
    expect(said(s.logs, NO_TIDY)).toBe(1)
    expect(JSON.parse(text(s.root, 'deck')).tidied.by).toBe('marver')
  }, SLOW)

  it('an exclusive run on another board starts as the run leaves: refused, and the note says so - that run never settles this board', async () => {
    const s = await setup({ adapter: agent({ delay: 1500 }) })
    drifted(s.root)
    const before = text(s.root, 'deck')
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke(); void s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => b.state === 'claimed'), 8_000)).toBe(true)
    // a request on home with no frame runs alone (exclusive): it waits for the deck run, and starts as it leaves
    const id = randomUUID()
    appendEvents(join(s.root, 'design', 'comments'), 'home', [{ id, ts: Date.now(), type: 'create', commentId: id, board: 'home', author: OWNER, body: '@marver tidy up the copy' }])
    record(s.root, 'home', id)
    await s.jam.poke()
    expect(await until(() => said(s.logs, /Marver did not tidy deck - a run is still working on deck/) === 1, 12_000)).toBe(true)
    expect(s.jam.snapshot().batches.some((b) => b.exclusive && b.state === 'claimed')).toBe(true)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toMatch(/^Layout check\n1\. Marver did not tidy this board: another run was at work\. Press U to tidy\.\n2\. 1 frame on this board is held/)
    expect(text(s.root, 'deck')).toBe(before)
  }, SLOW)

  it('a chat agent\'s hold on a frame of the board: check says so, every tidy is refused, and the note says why', async () => {
    const s = await setup({ adapter: agent(), hooks: { held: (f) => f === 'deck/03-c', anyHold: () => true } })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await runOn(s)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(text(s.root, 'deck')).toBe(before)
    expect(thread(s.root, 'deck').body).toMatch(/^Layout check\n1\. Marver did not tidy this board: your agent in chat was working on it\. Press U to tidy\.\n2\. 1 frame on this board is held/)
    expect(await s.ask({ board: 'deck', mode: 'check' })).toMatchObject({ state: 'chat', line: 'Your agent in chat is working on deck - check again when it is done' })
    // a session's tidy too (spec 46: the guard is every tidy's)
    expect(await s.tidy('deck')).toMatchObject({ ok: false, refused: 'chat', error: 'your agent in chat is working on deck' })
    // an auto board: any hold at all
    writeBoard(s.root, 'all', { version: 1, name: 'all', auto: true, nodes: [{ key: 'a1', frame: 'demo/hero', x: 9000, y: 9000 }] })
    expect((await s.ask({ board: 'all', mode: 'check' })).state).toBe('chat')
    expect(existsSync(tidyRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('a capture open: refused, the note says why, and nothing retries once it closes', async () => {
    const s = await setup({ adapter: agent() })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await s.jam.session({ action: 'start', id: SES })
    const cap = `cap-${Date.now()}-abc123`
    expect(s.jam.captureOpen(cap, SES, true)).toBe('ok')
    await runOn(s)
    expect(await until(() => said(s.logs, /Marver did not tidy deck - the owner is recording a capture/) === 1, 8_000)).toBe(true)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toContain('1. Marver did not tidy this board: a capture was being recorded. Press U to tidy.')
    s.jam.captureOpen(cap, SES, false)
    await settle(); await s.jam.tick(); await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, NO_TIDY)).toBe(0)
    expect(existsSync(tidyRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('a board with only drift and no earlier note, its tidy refused: a note says so', async () => {
    const s = await setup({ adapter: agent() })
    const b = JSON.parse(text(s.root, 'deck')); b.arranged = true
    writeBoard(s.root, 'deck', b)
    const before = text(s.root, 'deck')
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
    await runOn(s)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toBe('Layout check\n1. Marver did not tidy this board: you arranged it by hand. Press U to tidy.')
    expect(text(s.root, 'deck')).toBe(before)
  }, SLOW)

  it('a batch that posted nothing (its run failed): no tidy, no note', async () => {
    const s = await setup({ adapter: agent({ fail: true }) })
    drifted(s.root)
    const before = text(s.root, 'deck')
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    expect(await until(() => s.jam.snapshot().cards.some((c) => c.state === 'failed'), 12_000, () => s.jam.tick())).toBe(true)
    await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, /Marver/)).toBe(0)
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('the daemon stopped during the tidy\'s one await: nothing is written', async () => {
    const s = await setup({ adapter: agent() })
    drifted(s.root)
    const before = text(s.root, 'deck')
    let stopped = false
    layoutSeams.afterCtx = () => { s.jam.stop(); stopped = true }
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    expect(await until(() => stopped, 12_000, () => s.jam.tick())).toBe(true)
    await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(existsSync(tidyRecordFile(s.root, 'deck'))).toBe(false)
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('the daemon stopped during the note\'s await, after the tidy: no note, no comment event', async () => {
    const s = await setup({ adapter: agent() })
    drifted(s.root)
    let stopped = false
    layoutSeams.beforeNote = () => { s.jam.stop(); stopped = true }
    await runOn(s)
    expect(await until(() => stopped, 8_000)).toBe(true)
    await settle()
    expect(JSON.parse(text(s.root, 'deck')).tidied.by).toBe('marver')   // the tidy before it ran
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
    expect(readLog(join(s.root, 'design', 'comments'), 'deck').filter((e) => e.id.startsWith('layout-'))).toEqual([])
  }, SLOW)

  it('a redelivery that gave up posts nothing: no tidy, no note (the retry step shortened through daemonSeams)', async () => {
    daemonSeams.redeliverMs = 20
    const s = await setup({ adapter: agent(), hooks: { changed: () => { throw new Error('push failed') } } })
    drifted(s.root)
    const before = text(s.root, 'deck')
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    expect(await until(() => s.jam.snapshot().cards.some((c) => c.note === 'its replies could not be posted - Retry posts them'), 12_000, () => s.jam.tick())).toBe(true)
    await settle()
    expect(said(s.logs, /posting failed again/)).toBe(5)
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, /Marver/)).toBe(0)
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('the recipe\'s own mechanics never go on the note (an owner cannot act on them): boards check says them; nothing else left, no note', async () => {
    const s = await setup({ adapter: agent() })
    const b = JSON.parse(text(s.root, 'deck'))
    b.layout = { rows: [['deck'], [{ space: 400 }], [{ space: 400 }]] }
    writeBoard(s.root, 'deck', b)
    const checks = (await boardsCheck(s.root, 'deck', {}, { running: () => false } as unknown as LayoutTransport)).session.filter((f) => f.check === 'recipe').map((f) => f.text).join('\n')
    expect(checks).toContain('{space:400}')
    await runOn(s)
    expect(await until(() => said(s.logs, NO_TIDY) === 1, 8_000)).toBe(true)
    await settle()
    expect(existsSync(noteRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)

  it('the same line twice is said once', async () => {
    const s = await setup()
    await s.ask({ board: 'deck', mode: 'check', notes: ['one thing', 'one  thing', 'two'] })
    expect(thread(s.root, 'deck').body).toBe('Layout check\n1. one thing\n2. two')
  })

  it('what a tidy would still leave goes on the note: a band break that reads as "next"', async () => {
    const s = await setup({ adapter: agent() })
    // slides 1-3 in a row, the demo band under them only {space:2} away (the recipe's, so a tidy keeps it)
    const b = JSON.parse(text(s.root, 'deck'))
    b.layout = { rows: [['deck'], { space: 2 }, ['demo']] }
    b.nodes.push({ key: 'n4', frame: 'demo/hero', x: 0, y: 3000 })
    writeBoard(s.root, 'deck', b)
    await runOn(s)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toMatch(/demo sits so close to the row above that it reads as the same part of the board\. Ask your agent in chat to give it more room\./)
  }, SLOW)

  it('a wrap-up that starts as the run leaves is no run that settles the board: refused busy, and the note says so', async () => {
    const s = await setup({ cfg: { concurrency: 1 }, adapter: agent({ delay: 1500 }) })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await s.jam.session({ action: 'start', id: SES })
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke(); void s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => b.state === 'claimed'), 8_000)).toBe(true)
    // the session's record on deck waits for the one slot, and starts as the tag's run leaves
    const w = await s.jam.session({ action: 'wrapup', id: SES, instructions: 'x', includeTalk: false, tags: 0, board: 'deck' })
    expect([w.ok, w.error]).toEqual([true, undefined])
    expect(await until(() => said(s.logs, /Marver did not tidy deck - a run is still working on deck/) === 1, 12_000)).toBe(true)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toMatch(/^Layout check\n1\. Marver did not tidy this board: another run was at work\. Press U to tidy\./)
    expect(text(s.root, 'deck')).toBe(before)
  }, SLOW)

  it('a session\'s wrap-up at work on the board never checks it: a spawned run\'s refused tidy is said on the note', async () => {
    const s = await setup({ cfg: { session: true, runner: 'auto', context: 'fork', sessionMax: 1 }, adapter: agent() })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await s.jam.session({ action: 'start', id: SES })
    // the session takes its record of deck, and holds it (no done)
    const w = await s.jam.session({ action: 'wrapup', id: SES, instructions: 'x', includeTalk: false, tags: 0, board: 'deck' })
    expect([w.ok, w.error]).toEqual([true, undefined])
    void s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => !!b.offer), 8_000, () => s.jam.runs.tick())).toBe(true)
    expect(String((await s.op('next', {})).handle)).toMatch(/^r-/)
    expect(await until(() => s.jam.snapshot().batches.some((b) => b.runner?.kind === 'session'), 8_000, () => s.jam.runs.tick())).toBe(true)
    // the session is full: a tag on deck runs spawned, beside it
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke(); void s.jam.tick()
    expect(await until(() => said(s.logs, /Marver did not tidy deck - a run is still working on deck/) === 1, 15_000, () => s.jam.runs.tick())).toBe(true)
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toMatch(/^Layout check\n1\. Marver did not tidy this board: another run was at work\. Press U to tidy\./)
    expect(text(s.root, 'deck')).toBe(before)
  }, SLOW)

  it('a spawned wrap-up posts no reply (it has no thread): no tidy', async () => {
    const s = await setup({ adapter: agent() })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await s.jam.session({ action: 'start', id: SES })
    const w = await s.jam.session({ action: 'wrapup', id: SES, instructions: 'x', includeTalk: false, tags: 0, board: 'deck' })
    expect([w.ok, w.error]).toEqual([true, undefined])
    expect(await until(() => s.jam.snapshot().batches.some((b) => b.posted), 12_000, () => s.jam.tick())).toBe(true)
    await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, /Marver/)).toBe(0)
  }, SLOW)

  it('a batch whose first post failed is tidied once, when its redelivery posts (settleDelivery)', async () => {
    let failing = true
    const s = await setup({ adapter: agent(), hooks: { changed: () => { if (failing) throw new Error('push failed') } } })
    drifted(s.root)
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    expect(await until(() => said(s.logs, /jam: batch error/) === 1, 12_000, () => s.jam.tick())).toBe(true)
    expect(said(s.logs, NO_TIDY)).toBe(0)
    failing = false
    // posted again after 5 s
    expect(await until(() => said(s.logs, NO_TIDY) === 1, 15_000)).toBe(true)
    await settle()
    expect(said(s.logs, NO_TIDY)).toBe(1)
    expect(JSON.parse(text(s.root, 'deck')).tidied.by).toBe('marver')
  }, SLOW)

  it('a session\'s run: no tidy (its session checks)', async () => {
    const s = await setup({ cfg: { session: true, runner: 'auto', context: 'fork' }, adapter: agent() })
    drifted(s.root)
    const before = text(s.root, 'deck')
    await s.jam.session({ action: 'start', id: SES })
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    const t = s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => !!b.offer), 8_000, () => s.jam.runs.tick())).toBe(true)
    const n = await s.op('next', {})
    const reply = '```marver-reply m1\nDone - blue.\n```'
    let d = await s.op('done', { handle: String(n.handle), text: reply })
    if (d.warn) d = await s.op('done', { handle: String(n.handle), text: reply })
    expect(d.ok).toBe(true)
    await t
    expect(await until(() => said(s.logs, /jam: replied/) === 1, 8_000)).toBe(true)
    await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, /Marver/)).toBe(0)
  }, SLOW)

  it('boot recovery: a recovered batch\'s replies are posted and its note written - never a tidy', async () => {
    const B = '0e2bd1f4-6a4c-4c4e-9a59-2f0c6f1a7b3d'
    const s = await setup({
      adapter: agent(),
      before: (root) => {
        drifted(root)
        const t = tag(root, 'deck', 'deck/01-a')
        const j = readJournal(root)
        j.baselined = true
        j.seen = readLog(join(root, 'design', 'comments'), 'deck').map((e) => `deck|${e.id}`)
        const now = Date.now()
        j.cards.push({ id: `c-${t.id}`, kind: 'comment', board: 'deck', frames: ['deck/01-a'], thread: t.commentId, events: [t.id], state: 'working', batch: B, made: t.ts, order: t.ts, rev: 2, at: now })
        j.batches.push({ batchId: B, members: [{ id: 'm1', card: `c-${t.id}`, board: 'deck' }], frames: ['deck/01-a'], state: 'claimed', leaseUntil: 0, attempts: 1, at: now, results: { m1: { body: 'Done, saved.', asks: false, reanchors: [] } } })
        writeJournal(root, j)
      },
    })
    const before = text(s.root, 'deck')
    expect(await until(() => existsSync(noteRecordFile(s.root, 'deck')), 8_000)).toBe(true)
    expect(thread(s.root, 'deck').body).toMatch(/^Layout check\n1\. 1 frame on this board is held/)
    await settle()
    expect(text(s.root, 'deck')).toBe(before)
    expect(said(s.logs, /Marver/)).toBe(0)
    expect(existsSync(tidyRecordFile(s.root, 'deck'))).toBe(false)
  }, SLOW)
})

describe('spec 46 D1: POST boards/<board>/tidy-undo, the toast\'s Undo', () => {
  const OWNER_H = { cookie: 'mv_c=tok', 'x-mv-c': 'tok', origin: 'http://localhost:5200' }
  /** apiMiddleware driven directly (boards.test.ts's harness) */
  const post = (root: string, board: string, o: { layout?: boolean; headers?: Record<string, string> } = {}) => {
    const mw = apiMiddleware(root, { layout: o.layout ?? true })
    const req: any = { method: 'POST', url: `${ROUTE}/api/boards/${board}/tidy-undo`, headers: { host: 'localhost:5200', ...(o.headers ?? OWNER_H) }, _cbs: {} as Record<string, (a?: unknown) => void>, on(ev: string, cb: (a?: unknown) => void) { this._cbs[ev] = cb; return this }, destroy() {} }
    const res: any = { statusCode: 0, headers: {}, body: '', setHeader(k: string, v: string) { this.headers[k] = v }, end(t?: string) { this.body = t ?? ''; this._done?.() } }
    const done = new Promise<{ status: number; json: any }>((resolve) => {
      res._done = () => resolve({ status: res.statusCode, json: JSON.parse(res.body || 'null') })
      void mw(req, res, () => resolve({ status: 404, json: null }))
    })
    queueMicrotask(() => { req._cbs.data?.(Buffer.from('{}')); req._cbs.end?.() })
    return done
  }
  it('owner only, refused while the layout is off, never the reserved name or a symlinked board; puts the board back', async () => {
    const { root, tidy } = await setup()
    const before = text(root, 'deck')
    expect((await tidy('deck')).ok).toBe(true)
    const tidied = text(root, 'deck')
    expect((await post(root, 'deck', { headers: {} })).status).toBe(403)
    expect(await post(root, 'deck', { layout: false })).toEqual({ status: 409, json: { error: "Live Jam's layout is off" } })
    expect((await post(root, ALL_SCENES)).status).toBe(400)
    // a symlinked board file with the very bytes the tidy wrote: never followed
    const real = join(root, 'deck-real.json')
    writeFileSync(real, tidied)
    rmSync(boardFile(root, 'deck'))
    symlinkSync(real, boardFile(root, 'deck'))
    expect(await post(root, 'deck')).toEqual({ status: 409, json: { error: 'deck changed since the tidy - nothing was put back.' } })
    expect(readFileSync(real, 'utf8')).toBe(tidied)
    rmSync(boardFile(root, 'deck'))
    writeFileSync(boardFile(root, 'deck'), tidied)
    expect(await post(root, 'deck')).toEqual({ status: 200, json: { ok: true, line: 'Put deck back as it was before the tidy.' } })
    expect(text(root, 'deck')).toBe(before)
  })
})

describe('the session: check states, jam next, jam done', () => {
  it('check says busy, then ready, then tidied by your session, then arranged', async () => {
    const { root, jam, ask } = await setup()
    await working(jam, root, 'deck', 'deck/01-a')
    expect(await ask({ board: 'deck', mode: 'check' })).toMatchObject({ ok: true, state: 'busy', line: 'A run is still working on deck - check again when it reports', rev: rev(root, 'deck') })
    jam.stop()
    const j2 = await setup()
    expect((await j2.ask({ board: 'deck', mode: 'check' })).state).toBe('ready')
    expect((await j2.tidy('deck')).ok).toBe(true)
    const r = await j2.ask({ board: 'deck', mode: 'check' })
    expect(r.state).toBe('tidied')
    expect(String(r.line)).toMatch(/^Tidied by your session at \d\d:\d\d \(the runs are done\)$/)
    const b = JSON.parse(text(j2.root, 'deck')); b.arranged = true
    writeBoard(j2.root, 'deck', b)
    expect((await j2.ask({ board: 'deck', mode: 'check' })).state).toBe('arranged')
  }, SLOW)
})

describe('C3 jam next and jam done in a session', () => {
  it('done warns once about the run\'s own frames (exit 2 in the CLI), then posts; next names the board it finished on', async () => {
    const s = await setup({ cfg: { session: true, runner: 'auto', context: 'fork' }, adapter: agent() })
    // slide 1 numbered off its place: a finding on the run's own frame
    const m = JSON.parse(readFileSync(join(s.root, 'design', 'manifest.json'), 'utf8'))
    m.frames[0].title = '9 · A'
    writeFileSync(join(s.root, 'design', 'manifest.json'), JSON.stringify(m))
    await s.jam.session({ action: 'start', id: SES })
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    const t = s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => !!b.offer), 8_000, () => s.jam.runs.tick())).toBe(true)
    // spec 46 D2: the rules are written with the packet, and again when the run is handed to a session (a restart lost them)
    const rules = join(s.root, RULES_PATH)
    expect(readFileSync(rules, 'utf8')).toBe(jamRules({ layout: true }))
    rmSync(rules)
    const n = await s.op('next', {})
    expect(readFileSync(rules, 'utf8')).toBe(jamRules({ layout: true }))
    const handle = String(n.handle)
    expect(String(n.text)).toContain('boards check <board> --shot')
    expect(String(n.text)).toContain('Change a board only with npx marver boards place|pin|unpin|archive')
    expect(String(n.text)).toContain('- never --at on a board the canvas lays out (only where your brief says to), never tidy. Never a board file.')
    const reply = '```marver-reply m1\nDone - blue.\n```'
    const w = await s.op('done', { handle, text: reply })
    expect(w).toMatchObject({ ok: false, warn: true })
    expect(String(w.error)).toMatch(/^Before you hand back - your own frames:\n- deck: 1 of 3 slides in deck have a number that differs from their place[\s\S]*\nFix them, or run done again to post as it is\.$/)
    expect((await s.op('done', { handle, text: reply })).ok).toBe(true)
    await t
    expect((await s.op('next', {})).text).toBe('Nothing waits for this session now.\nBoards your runs finished on: deck - npx marver boards check deck')
    // checked: said no more
    await s.ask({ board: 'deck', mode: 'check' })
    expect((await s.op('next', {})).text).toBe('Nothing waits for this session now.')
  }, SLOW)

  it('off: no line in next, no warning in done', async () => {
    const s = await setup({ cfg: { session: true, runner: 'auto', context: 'fork', layout: false }, adapter: agent() })
    const m = JSON.parse(readFileSync(join(s.root, 'design', 'manifest.json'), 'utf8'))
    m.frames[0].title = '9 · A'
    writeFileSync(join(s.root, 'design', 'manifest.json'), JSON.stringify(m))
    await s.jam.session({ action: 'start', id: SES })
    tag(s.root, 'deck', 'deck/01-a')
    await s.jam.poke()
    const t = s.jam.tick()
    expect(await until(() => s.jam.snapshot().batches.some((b) => !!b.offer), 8_000, () => s.jam.runs.tick())).toBe(true)
    const n = await s.op('next', {})
    expect(String(n.text)).not.toContain('boards check')
    expect((await s.op('done', { handle: String(n.handle), text: '```marver-reply m1\nDone.\n```' })).ok).toBe(true)
    await t
    expect((await s.op('next', {})).text).toBe('Nothing waits for this session now.')
  }, SLOW)
})

describe('C3 the words agents are told', () => {
  const packet = { batchId: '12345678-aaaa-bbbb-cccc-1234567890ab', frames: ['deck/01-a'], members: [{ id: 'm1', card: 'c1', board: 'deck', frames: ['deck/01-a'], brief: { asks: [{ body: '@marver make it blue', ts: 1 }], history: [] } }] } as unknown as JobPacket
  it('the dispatcher, the worker and the packet lines, and none when off', () => {
    const on = sessionBrief(packet, 'r-12345678.1', undefined, { agent: 'claude', layout: true })
    const [disp, worker] = on.split('\n----\n')
    expect(disp).toContain(CHECK_LINE)
    expect(worker).toContain('--after <scene/frame> --run r-12345678.1; a new scene: npx marver boards pin <board> <scene/frame> --run r-12345678.1), or, asked to free held frames, npx marver boards free <board> [scene] - never --at on a board the canvas lays out (only where your brief says to), never tidy. Never a board file.')
    expect(sessionBrief(packet, 'r-12345678.1', undefined, { agent: 'codex', layout: true })).toContain(checkLineSelf())
    const off = sessionBrief(packet, 'r-12345678.1', undefined, { agent: 'claude' })
    expect(off).not.toContain('boards check')
    expect(off).not.toContain('never --at')
    const spawned = goalText(packet, true, undefined, true)
    expect(spawned).toContain('Leave the layout alone: never --at on a board the canvas lays out (only on one laid out by hand, where your brief says so), never tidy, never edit a board file')
    expect(spawned).toContain("give both files `meta.of: '<frame name>'`")
    expect(spawned).toContain('gets its own `.note.md`')
    expect(spawned).toContain("a slide's title number matches its place")
    const old = goalText(packet)
    expect(old).not.toContain('never --at')
    expect(old).not.toContain('meta.of')
  })
})

describe('C3 jam.md (the template; the tour copy is refreshed at release)', () => {
  it('templates/instructions/jam.md', () => {
    const md = readFileSync(fileURLToPath(new URL('../templates/instructions/jam.md', import.meta.url)), 'utf8')
    expect(md).not.toContain('Stay camera-safe')
    expect(md).toContain('### When you hand back a run - you own the board\'s look')
    expect(md.replace(/\s+/g, ' ')).toContain("You own the board's look, and your subagents leave it to you.")
    // spec 46 Part 1: a chat hold refuses a tidy; with no session Marver tidies
    expect(md.replace(/\s+/g, ' ')).toContain("the owner's agent in chat working on the board")
    expect(md.replace(/\s+/g, ' ')).toContain('With no session connected, Marver tidies a board itself')
    // a run's own frames moved to the rules (rules.ts block 3)
    expect(md).toContain('design/.local/jam/rules.md')
    expect(md).toContain('`jam: { layout: false }`')
    expect(md).not.toMatch(/[\u2013\u2014]/)
  })
})

describe('S5 only the daemon answers', () => {
  it('with no daemon, the request is never answered (the CLI says Marver is not running)', async () => {
    const root = workspace()
    cleanup.push(() => rmSync(root, { recursive: true, force: true }))
    const conn = upsertConn(root, 'claude', randomUUID(), { pid: process.pid, cwd: root }, Date.now(), true)
    await expect(request(root, conn, 'layout', { board: 'deck', mode: 'check' }, 600)).rejects.toThrow(/is `marver dev` running/)
  })
})

describe('C1/C2 the CLI', () => {
  const fake = (answer: (args: Record<string, unknown>) => Record<string, unknown>, running = true): LayoutTransport & { sent: Record<string, unknown>[] } => {
    const sent: Record<string, unknown>[] = []
    return { sent, running: () => running, conn: () => ({ id: 'c1' } as Conn), request: async (_r, _c, args) => { sent.push(args); return answer(args) } }
  }
  const ws = () => { const root = workspace(); cleanup.push(() => rmSync(root, { recursive: true, force: true })); return root }

  it('check: the state line, the rev, both lists; the owner findings go to the daemon for the note', async () => {
    const root = ws()
    const b = JSON.parse(text(root, 'deck')); b.nodes[1].placed = true
    writeBoard(root, 'deck', b)
    const t = fake(() => ({ ok: true, mode: 'check', state: 'ready', line: 'Ready to tidy', rev: 'x', noteWritten: true }))
    const r = await boardsCheck(root, 'deck', {}, t)
    expect([r.state, r.stateLine, r.rev]).toEqual(['ready', 'Ready to tidy', rev(root, 'deck')])
    expect(r.session.some((f) => /a tidy would move 1 frame/.test(f.text))).toBe(true)
    expect(r.owner.some((f) => f.check === 'held')).toBe(true)
    expect(t.sent[0]).toMatchObject({ board: 'deck', mode: 'check', notes: r.owner.map((f) => f.text) })
    const out = formatCheck(r)
    expect(out.split('\n').slice(0, 2)).toEqual(['Ready to tidy', `rev ${rev(root, 'deck')}`])
    expect(out).toMatch(/\nYours:\n- /)
    expect(out).toMatch(/\nTell the owner:\n- \d+ frame/)
  })

  it('check with no daemon: the findings and the not-running line, and no note asked for', async () => {
    const root = ws()
    const t = fake(() => { throw new Error('never') }, false)
    const r = await boardsCheck(root, 'deck', {}, t)
    expect(r.stateLine).toBe('Marver is not running here - start `npx marver dev`')
    expect(t.sent).toEqual([])
    expect(r.session.length).toBeGreaterThan(0)
  })

  it('check --run: only the frame checks on that run\'s frames, no note', async () => {
    const root = ws()
    const titles = JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8'))
    titles.frames[2].title = '7 · C'   // numbered off its place
    writeFileSync(join(root, 'design', 'manifest.json'), JSON.stringify(titles))
    const t = fake(() => ({ ok: true, state: 'ready', line: 'Ready to tidy', frames: ['deck/03-c'] }))
    const r = await boardsCheck(root, 'deck', { run: 'r-12345678.1' }, t)
    expect(t.sent[0]).toEqual({ board: 'deck', mode: 'check', run: 'r-12345678.1' })
    expect(r.run!.findings.map((f) => f.check)).toEqual(['deck'])
    expect(formatCheck(r)).toMatch(/Your run's frames \(r-12345678\.1\):\n- 1 of 3 slides/)
  })

  it('tidy: exit codes, the refusal line, nothing to tidy, the recipe dry run, the rev as typed', async () => {
    const root = ws()
    await expect(boardsTidy(root, 'deck', { why: 'x' }, fake(() => ({})))).rejects.toThrow(/--base <rev>/)
    await expect(boardsTidy(root, 'deck', { base: 'abcdef12' }, fake(() => ({})))).rejects.toThrow(/--why/)
    expect(await boardsTidy(root, 'deck', { base: 'abcdef12', why: 'x' }, fake(() => ({ ok: false, error: 'a run is still working on deck' })))).toEqual({ exit: 1, line: 'a run is still working on deck' })
    expect(await boardsTidy(root, 'deck', { base: 'abcdef12', why: 'x' }, fake(() => ({ ok: true, nothing: true })))).toMatchObject({ exit: 0, line: expect.stringMatching(/^Nothing to tidy on deck/) })
    const ok = await boardsTidy(root, 'deck', { base: 'abcdef12', why: 'x' }, fake(() => ({ ok: true, sha: 'f'.repeat(64), moved: 2 })))
    expect(ok).toMatchObject({ exit: 0, line: expect.stringMatching(/^Tidied deck: 2 frames moved - rev ffffffff\..*boards tidy --undo deck$/) })
    expect(await boardsTidy(root, 'deck', { base: 'abcdef12', why: 'x' }, fake(() => ({}), false))).toEqual({ exit: 1, line: 'Marver is not running here - start `npx marver dev`' })
    const f = join(root, 'bad-recipe.json')
    writeFileSync(f, JSON.stringify({ rows: [['deck'], [{ space: 3 }]], columns: [['demo']] }))
    const t = fake(() => ({ ok: true }))
    const r = await boardsTidy(root, 'deck', { base: 'abcdef12', why: 'x', recipe: f }, t)
    expect(r.exit).toBe(1)
    expect(r.line).toMatch(/^the recipe is refused: the recipe has rows and columns together/)
    expect(t.sent).toEqual([])
    expect(rawOption(['node', 'm', 'boards', 'tidy', 'deck', '--base', '01234567'], 'base')).toBe('01234567')
    expect(rawOption(['--base=00000001'], 'base')).toBe('00000001')
  })
})
