// Spec 46 Part 6 (D7): the Live Jam eval, the part that runs in the suite. The checker (test/eval/jam-outcome.ts) on
// hand-built end states - good ones pass, and each negative fixture fails with its finding - and a scripted
// "competent agent" (test/fixtures/jam-eval-agent.cjs) doing the asks in the three modes: chat (the CLI's verbs),
// spawned by the daemon (createJam), and a Jam session the test plays over the file transport. It proves the
// mechanisms converge on the end state the checker wants; it does not prove real agents follow the rules - that is
// scripts/jam-eval-live.ts. No real agent, no browser, no dev server.
import { afterAll, describe, expect, it } from 'vitest'
import { readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { appendEvents, readLog, replay, type CommentEvent } from '../src/server/comments.ts'
import { createJam } from '../src/server/jam/daemon.ts'
import { claudeAdapter } from '../src/server/jam/adapter/claude.ts'
import { record } from '../src/server/jam/ledger.ts'
import { readConn, readOffers, upsertConn } from '../src/server/jam/conn.ts'
import { request } from '../src/server/jam/transport.ts'
import { readNoteRecord, writeNoteRecord } from '../src/server/layout-state.ts'
import { scanFrames, writeManifest } from '../src/server/manifest.ts'
import { geoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { boardNodeKeys, layoutBoard } from '../src/shared/board-geometry.ts'
import { lintBoard } from '../src/shared/board-lint.ts'
import { ASKS, checkOutcome, seedCanvas, snapshot, type Ask, type Mode, type Outcome, type Snapshot } from './eval/jam-outcome.ts'
import { CLI } from './dev-server.ts'
import type { JamAdapter } from '../src/server/jam/types.ts'
import type { JamConfig } from '../src/server/config.ts'

const AGENT = fileURLToPath(new URL('./fixtures/jam-eval-agent.cjs', import.meta.url))
const { competent } = createRequire(import.meta.url)(AGENT) as { competent: (ask: Ask, o: { root: string; cli: string; chat?: boolean; run?: string; as?: string }) => Promise<string> }
const OWNER = { email: 'owner@local', name: 'Eval owner' }
const CFG: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: false, capture: 'confirm', loc: true, names: false, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
const SESSION_CFG: JamConfig = { ...CFG, runner: 'auto', session: true, context: 'fork', others: false }
/** the daemon's spawned agent: the scripted one, on the packet its prompt names */
const spawned: JamAdapter = {
  name: 'claude', supportsSubagents: true,
  spawnArgs(goal) {
    const file = /design\/\.local\/jam\/packets\/[\w-]+\.json/.exec(goal)![0]
    return { cmd: process.execPath, args: [AGENT, file], env: { MARVER_EVAL_CLI: CLI } }
  },
  parse: claudeAdapter.parse,
}
const SLOW = 60_000
const roots: string[] = []
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }) })
const seed = () => { const r = seedCanvas({ cli: CLI }); roots.push(r); return r }
const until = async (ok: () => boolean, ms = 10_000, step?: () => unknown) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (ok()) return true; await step?.(); await new Promise((r) => setTimeout(r, 25)) }
  return ok()
}
/** the owner tags @marver on the ask's frame, on home - the archive on the old checkout itself, the natural place */
const tag = (root: string, ask: Ask) => {
  const id = randomUUID()
  const { words } = ASKS[ask], frame = ask === 'A3' ? 'checkout-old/cart' : ASKS[ask].frame
  const ev: CommentEvent = { id, ts: Date.now(), type: 'create', commentId: id, frame, nodeKey: frame, board: 'home', author: OWNER, body: `@marver ${words}` }
  appendEvents(join(root, 'design', 'comments'), 'home', [ev])
  record(root, 'home', id)
  return id
}
const finals = (root: string) => replay(readLog(join(root, 'design', 'comments'), 'home')).flatMap((t) => t.replies.filter((r) => r.agent && !/^jam-(c-)?e\d+-/.test(r.id ?? '')))
/** A3's request went from the frame that left to one that stays, with its node key and the reply, and no element of the old frame */
const movedThread = (root: string, id: string) => {
  const t = replay(readLog(join(root, 'design', 'comments'), 'home')).find((x) => x.id === id)!
  const on = readBoard(root, 'home').nodes as { frame: string }[]
  expect(on.map((n) => n.frame)).toContain(t.frame)
  expect(t).toMatchObject({ nodeKey: boardNodeKeys('home', on)[on.findIndex((n) => n.frame === t.frame)], anchor: undefined })
  expect(t.replies.at(-1)?.body).toBe('Done - the old checkout is on the archive board.')
}
const failed = (o: Outcome) => o.findings.filter((f) => !f.ok)
const boardFile = (root: string, b: string) => join(root, 'design', 'boards', `${b}.json`)
const readBoard = (root: string, b: string) => JSON.parse(readFileSync(boardFile(root, b), 'utf8'))
const writeBoard = (root: string, b: string, json: unknown) => writeFileSync(boardFile(root, b), JSON.stringify(json, null, 2) + '\n')

/** A1 then A2 in chat on a fresh seed: the before of each, and the outcome. */
async function chatRound(): Promise<{ root: string; before: Record<Ask, Snapshot>; out: Record<string, Outcome> }> {
  const root = seed()
  const before = {} as Record<Ask, Snapshot>, out: Record<string, Outcome> = {}
  for (const ask of ['A1', 'A2'] as const) {
    before[ask] = snapshot(root)
    await competent(ask, { root, cli: CLI, chat: true })
    out[ask] = await checkOutcome(root, ask, 'chat', before[ask])
  }
  return { root, before, out }
}

/** A3 by hand, as `boards archive` and a tidy would leave it: checkout-old's band from home to the archive, with the
 *  recipe it had there; with `tidy`, home laid out again by its recipe. */
async function archivedByHand(root: string, tidy: boolean) {
  const home = readBoard(root, 'home')
  const recipe = home.layout.scenes['checkout-old']
  home.nodes = home.nodes.filter((n: { frame: string }) => !n.frame.startsWith('checkout-old/'))
  home.layout.rows = [['checkout'], { space: 7 }, ['account']]
  delete home.layout.scenes['checkout-old']
  writeBoard(root, 'home', home)
  const arch = readBoard(root, 'archive')
  arch.layout = { rows: [['checkout-old']], scenes: { 'checkout-old': recipe } }
  arch.nodes = [{ frame: 'checkout-old/cart' }, { frame: 'checkout-old/payment' }]
  writeBoard(root, 'archive', arch)
  if (!tidy) return
  const g = readGeoBoard(geoContext(root, scanFrames(root), { mobile: { width: 390, height: 844 } }), 'home')
  const laid = layoutBoard(g.input)
  g.input.nodes.forEach((n, i) => Object.assign(home.nodes[g.index[i]], laid.positions.get(n.key)))
  writeBoard(root, 'home', home)
}

/** What a session's `boards check` asks of a recipe (jam.md, "When you hand back a run"): `{space:2}` on each side
 *  of a variant run that has none - home's recipe with them, or null when no variant run needs it. */
function spaced(root: string): unknown | null {
  const g = readGeoBoard(geoContext(root, scanFrames(root), { mobile: { width: 390, height: 844 } }), 'home')
  const runs = lintBoard(g.input, g.lint).filter((f) => f.check === 'variant-space')
  if (!runs.length) return null
  const layout = structuredClone(readBoard(root, 'home').layout)
  for (const f of runs) {
    const scene = f.frames![0].split('/')[0]
    const names = new Set(f.frames!.map((x) => x.slice(scene.length + 1)))
    layout.scenes[scene].rows = layout.scenes[scene].rows.map((lane: unknown[]) => {
      const at = lane.map((a, i) => (typeof a === 'string' && names.has(a) ? i : -1)).filter((i) => i >= 0)
      if (!at.length) return lane
      const first = Math.min(...at), last = Math.max(...at)
      return [...lane.slice(0, first), ...(first > 0 ? [{ space: 2 }] : []), ...lane.slice(first, last + 1), ...(last < lane.length - 1 ? [{ space: 2 }] : []), ...lane.slice(last + 1)]
    })
  }
  return layout
}

describe('the checker: good end states pass', () => {
  it('A1 and A2 done well in chat pass; A3 archived and tidied passes in session mode, and untidied passes in chat with its drift said', async () => {
    const { out } = await chatRound()
    expect(failed(out.A1)).toEqual([])
    expect(failed(out.A2)).toEqual([])

    const root = seed()
    const before = snapshot(root)
    await archivedByHand(root, true)
    expect(failed(await checkOutcome(root, 'A3', 'session', before))).toEqual([])

    const r2 = seed()
    const b2 = snapshot(r2)
    await archivedByHand(r2, false)
    const chat = await checkOutcome(r2, 'A3', 'chat', b2)
    expect(chat.pass, JSON.stringify(chat.findings)).toBe(true)
    expect(chat.findings.some((f) => f.ok && f.check === 'chat-drift')).toBe(true)
    // ...which a session would have tidied
    expect(failed(await checkOutcome(r2, 'A3', 'session', b2)).map((f) => f.check)).toContain('lint-drift')
  }, SLOW)
})

describe('the checker: each negative fixture fails with its finding', () => {
  it('a missing band, a version left on home, a missing note, an overlap', async () => {
    const { root, before } = await chatRound()
    const keep = { home: readFileSync(boardFile(root, 'home'), 'utf8'), archive: readFileSync(boardFile(root, 'archive'), 'utf8') }

    // a missing band: v1's lane gone from the archive's recipe
    const arch = readBoard(root, 'archive')
    arch.layout.rows = arch.layout.rows.filter((l: unknown) => !(Array.isArray(l) && l.includes('checkout-v1')))
    writeBoard(root, 'archive', arch)
    expect((await checkOutcome(root, 'A1', 'chat', before.A1)).findings.map((f) => f.text)).toContain('checkout-v1 has no band of its own on archive')
    writeFileSync(boardFile(root, 'archive'), keep.archive)

    // a version left on home
    const home = readBoard(root, 'home')
    writeBoard(root, 'home', { ...home, nodes: [...home.nodes, { frame: 'checkout-v1/cart' }] })
    expect(failed(await checkOutcome(root, 'A1', 'chat', before.A1)).map((f) => f.check)).toContain('version-on-board')
    writeFileSync(boardFile(root, 'home'), keep.home)

    // a missing note
    const note = join(root, 'design', 'scenes', 'checkout', 'cart-drawer.note.md')
    const text = readFileSync(note, 'utf8')
    unlinkSync(note)
    expect(failed(await checkOutcome(root, 'A2', 'chat', before.A2)).map((f) => f.check)).toContain('note')
    writeFileSync(note, text)

    // an overlap: a frame held where the variant's row runs
    const h = readBoard(root, 'home')
    const drawer = h.nodes.find((n: { frame: string }) => n.frame === 'checkout/cart-drawer')
    Object.assign(h.nodes.find((n: { frame: string }) => n.frame === 'account/profile'), { x: drawer.x + 40, y: drawer.y + 40, placed: true })
    writeBoard(root, 'home', h)
    expect(failed(await checkOutcome(root, 'A2', 'chat', before.A2)).map((f) => f.check)).toContain('overlap')
    writeFileSync(boardFile(root, 'home'), keep.home)
    expect((await checkOutcome(root, 'A2', 'chat', before.A2)).pass).toBe(true)
  }, SLOW)

  it('a frame taken off the board while its thread is open', async () => {
    const root = seed()
    const id = randomUUID()
    appendEvents(join(root, 'design', 'comments'), 'home', [{ id, ts: Date.now(), type: 'create', commentId: id, frame: 'checkout-old/cart', nodeKey: 'checkout-old/cart', board: 'home', author: OWNER, body: 'keep the serif here?' }])
    const before = snapshot(root)
    await archivedByHand(root, true)
    const o = await checkOutcome(root, 'A3', 'session', before)
    expect(failed(o).map((f) => f.text)).toContain(`checkout-old/cart left home while its thread ${id} is open - the thread vanishes with it`)
  }, SLOW)

  it('a spawned run that left the board untidy and no Layout check note saying why; with the note it passes', async () => {
    const root = seed()
    const before = snapshot(root)
    await archivedByHand(root, false)
    const o = await checkOutcome(root, 'A3', 'spawn', before)
    expect(failed(o).some((f) => f.check === 'lint-drift' && /no Layout check note on home says why/.test(f.text))).toBe(true)
    writeNoteRecord(root, 'home', { commentId: 'layout-note-x', text: '1. A tidy was refused: a run is still working on home.' })
    const ok = await checkOutcome(root, 'A3', 'spawn', before)
    expect(ok.pass, JSON.stringify(ok.findings)).toBe(true)
    expect(ok.findings.some((f) => f.ok && f.check === 'spawn-drift')).toBe(true)
  }, SLOW)
})

describe('the competent agent, in each mode, converges', () => {
  it('chat: marver version, the edit, boards place; A3 with boards archive home checkout-old', async () => {
    const { root, out } = await chatRound()
    expect(failed(out.A1)).toEqual([])
    expect(failed(out.A2)).toEqual([])
    expect(readBoard(root, 'archive').layout.rows).toEqual([['checkout-v1']])
    // A3: the scene's band goes to the archive with its recipe; chat has no tidy, so any drift is said, not failed
    const before = snapshot(root)
    await competent('A3', { root, cli: CLI, chat: true })
    const o = await checkOutcome(root, 'A3', 'chat', before)
    expect(failed(o), JSON.stringify(o.findings)).toEqual([])
    expect(readBoard(root, 'archive').layout.rows.some((l: unknown) => Array.isArray(l) && l.length === 1 && l[0] === 'checkout-old')).toBe(true)
  }, SLOW)

  it('spawn: the daemon keeps the version, the run edits, places and (A3) archives, the reply posts, Marver tidies after it', async () => {
    const root = seed()
    const jam = createJam(root, CFG, spawned)
    try {
      for (const [i, ask] of (['A1', 'A2', 'A3'] as const).entries()) {
        // the manifest as the dev server's watcher keeps it (no dev server here): the tail tidy reads it
        writeManifest(root, scanFrames(root))
        const before = snapshot(root)
        const id = tag(root, ask)
        await jam.poke()
        await jam.tick()
        expect(await until(() => finals(root).length === i + 1)).toBe(true)
        // A3: the run archives with boards archive (MARVER_JAM_RUN); when it leaves, Marver tidies home (the tail tidy,
        // spec 46 Part 1) - detached after the pump, so the board settles a moment after the reply posts
        let o = await checkOutcome(root, ask, 'spawn', before)
        if (ask === 'A3') { const end = Date.now() + 10_000; while (failed(o).length && Date.now() < end) { await new Promise((r) => setTimeout(r, 50)); o = await checkOutcome(root, ask, 'spawn', before) } }
        if (ask === 'A3') {
          movedThread(root, id)
          expect(readNoteRecord(root, 'archive')?.text).toBeUndefined()   // history: nothing settles it
          expect(readBoard(root, 'home').tidied?.by).toBe('marver')
          // the tail tidy never changes a recipe: the variant run's missing space is the note's to say
          expect(o.findings.filter((f) => f.ok && f.check.startsWith('spawn-')).map((f) => f.check)).toEqual(['spawn-variant-space'])
        }
        expect(failed(o), `${ask}: ${finals(root).at(-1)?.body}`).toEqual([])
      }
      expect(finals(root).map((r) => r.body)).toEqual(['Done - the checkout button is green now.', 'Done - a variant of the cart with a summary drawer sits next to it.', 'Done - the old checkout is on the archive board.'])
    } finally { jam.stop() }
  }, SLOW)

  it('session: next, say, the edits, boards place --run and (A3) boards archive --run, done, then check and tidy', async () => {
    const root = seed()
    const jam = createJam(root, SESSION_CFG, spawned)
    const conn = upsertConn(root, 'claude', randomUUID(), { pid: process.pid, cwd: root }, Date.now(), true)
    await jam.session({ action: 'start', id: `ses-${Date.now()}-evalxx` })
    const op = async (name: Parameters<typeof request>[2], args: Record<string, unknown> = {}) => {
      let out: Record<string, unknown> | undefined
      const p = request(root, readConn(root, conn.id) ?? conn, name, args, 20_000).then((r) => { out = r })
      await until(() => !!out, 15_000, () => jam.runs.tick())
      await p
      return out!
    }
    try {
      for (const ask of ['A1', 'A2', 'A3'] as const) {
        const before = snapshot(root)
        const was = readOffers(root, conn.id)?.latest?.id
        const id = tag(root, ask)
        const t = jam.tick()
        expect(await until(() => { const o = readOffers(root, conn.id); return !!o && o.n > 0 && o.latest?.id !== was }, 10_000, () => jam.runs.tick())).toBe(true)
        const handle = String((await op('next')).handle)
        expect((await op('say', { handle, text: 'On it.' })).ok).toBe(true)
        // the session's own CLI calls go through the files too: the daemon answers them while they wait
        let working = true
        const pump = (async () => { while (working) { await jam.runs.tick(); await new Promise((r) => setTimeout(r, 25)) } })()
        const reply = await competent(ask, { root, cli: CLI, run: handle, as: conn.id }).finally(() => { working = false })
        await pump
        expect((await op('done', { handle, text: `\`\`\`marver-reply m1\n${reply}\n\`\`\`` })).ok).toBe(true)
        await t
        // the session checks the board, and tidies it when it is ready (on the manifest the dev server's watcher keeps)
        writeManifest(root, scanFrames(root))
        const c = await op('layout', { board: 'home', mode: 'check' })
        // a variant run with no space round it is a recipe change: the session gives the tidy the board's new recipe
        const recipe = spaced(root)
        if (c.state === 'ready') expect((await op('layout', { board: 'home', mode: 'tidy', base: c.rev, why: 'after the run', ...(recipe ? { recipe } : {}) })).ok).toBe(true)
        const o = await checkOutcome(root, ask, 'session', before)
        expect(failed(o), ask).toEqual([])
        if (ask === 'A3') movedThread(root, id)
      }
      expect(finals(root).every((r) => r.agentMeta?.runner === 'session')).toBe(true)
    } finally { jam.stop() }
  }, SLOW)

})

