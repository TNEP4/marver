/**
 * Live Jam 0.45, the daemon's half of the orchestrator's layout (spec 45 Parts 2 and 5): the `layout` transport op
 * (`boards check`'s state and `boards tidy`'s one guarded write), the Layout check note, the boards a session's runs
 * finished on (`jam next` says them), and `jam done`'s own-frame checks.
 *
 * Only the daemon answers the op (one per repo), so a tidy is one synchronous section: the quiet check, the board lock
 * taken now or never, the file read and compared with `--base`, the layout computed, the undo record written, and the
 * board renamed over the file as read. The one tidy nobody asked for is the tail of a spawned run (spec 46 D1,
 * `settled`): the same guarded tidy, once per board, when the run leaves - refused is dropped, never retried.
 */
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { canonical } from './transport.ts'
import type { Batch } from './types.ts'
import type { Conn } from './conn.ts'
import type { JamConfig } from '../config.ts'
import { appendEvents, readLog, replay, type CommentEvent } from '../comments.ts'
import { deletedMessages } from '../../shared/events.ts'
import { boardLock, boardsInOrder, isRegularFile, tryFileLock } from '../boards.ts'
import { hash } from '../hash.ts'
import { geoContext, readGeoBoard, readManifestFile, type GeoBoard, type GeoCtx } from '../board-geometry.ts'
import { laidOutOf, layoutBoard, type Viewports } from '../../shared/board-geometry.ts'
import { lintBoard, recipeProblems, type LayoutFinding } from '../../shared/board-lint.ts'
import { jamLayoutOn, TIDY_WHY_MAX } from '../../shared/layout-fields.ts'
import { isBoardName } from '../../shared/board-tree.ts'
import { doneWarned, layoutStateLine, markDoneWarned, readNoteRecord, readTidyRecord, settledRefusalLine, tidyRecordFile, tidyRefusalLine, writeNoteRecord, writeTidyRecord, writeWhole, type LayoutArgs, type LayoutState, type TidyRefusal } from '../layout-state.ts'

type Out = Record<string, unknown>

/** A capture registration the daemon saw arrive and has not answered yet holds a tidy back this long at most (Codex
 *  r4-2): one older than this is a request that never finished. */
export const CAPTURE_SEEN_MS = 3_000
/** The most owner findings the Layout check note says (Part 5). */
export const NOTE_MAX = 5
/** The note's title line, and what it says when the board is clean. */
export const NOTE_TITLE = 'Layout check'
export const NOTE_CLEAN = 'Layout looks right.'
/** The `why` of the daemon's own tidy after a spawned run (spec 46 D1). */
export const SETTLED_WHY = 'after a Live Jam run'

/** Test seams: a fault between the undo record and the board's rename (S3); the tidy's one await just ended. */
export const layoutSeams: { beforeRename?: () => void; afterCtx?: () => void; beforeNote?: () => void } = {}

export interface LayoutDeps {
  root: string
  cfg: JamConfig
  /** the batches running or delivering here (runningBatches) */
  active(): Iterable<Batch>
  /** an open or landing capture (openCaps, landing) - the daemon does not know a capture's board */
  capturing(): boolean
  /** every batch in the journal (a `--run` handle is looked up there) */
  batches(): readonly Batch[]
  /** the owner's profile: the note's author */
  who(): NonNullable<CommentEvent['author']>
  /** a chat agent's `work start` hold on this frame (JamHooks.held) - a tidy waits for it as for a run */
  held?(frame: string): boolean
  /** any such hold at all (JamHooks.anyHold): an auto board shows every frame */
  anyHold?(): boolean
  /** the daemon still runs: a tidy that finds it stopped after its await writes nothing */
  live?(): boolean
  /** a batch whose delivery will post a reply - a card of it has a thread (a wrap-up has none): its leaving settles its
   *  boards (absent: every batch) */
  replies?(b: Batch): boolean
  /** the daemon wrote events to a board - nudge its pages */
  changed?(board: string): void
  log(m: string): void
}

export interface Layout {
  /** the `layout` op (LayoutArgs) for a session's connection */
  op(args: Record<string, unknown>, conn: Conn): Promise<Out>
  /** a capture registration arrived at the dev server (POST jam/capture-open): call the result once it is answered */
  captureSeen(): () => void
  /** a batch's replies are posted: a session run's boards are remembered for `jam next`. Never throws. */
  delivered(b: Batch): void
  /** a spawned batch that posted has left the daemon (spec 46 D1): for each of its boards, the guarded tidy (`tidy`
   *  false: none - boot recovery), then the Layout check note from the board as it now is, saying why a tidy was
   *  refused and what a tidy would still leave. Best effort: one board's error never stops another; never throws. */
  settled(b: Batch, tidy?: boolean): Promise<void>
  /** `jam done`, the first time the run's own frames have findings: what to say (exit 2), else null. Synchronous: the
   *  done that follows takes the queue's lock with nothing in between */
  doneCheck(b: Batch, handle: string): string | null
  /** the line `jam next` adds when nothing waits: the boards this session's runs finished on, none at work now */
  finished(conn: Conn): string
}

const HANDLE = /^r-([0-9a-f]{8})\.(\d+)$/
const BASE_LINE = 'name the rev you checked: --base <rev> (boards check prints it)'

export function createLayout(d: LayoutDeps): Layout {
  const { root } = d
  const on = () => jamLayoutOn(d.cfg)
  const commentsDir = join(root, 'design', 'comments')
  const boardsDir = join(root, 'design', 'boards')

  // the config's viewports, read once (a config change restarts the dev server, and the daemon with it)
  let viewports: Viewports | null = null
  const loadViewports = async () => { viewports ??= await import('../config.ts').then((m) => m.loadConfig(root)).then((c) => c.viewports, () => null) }
  const ctx = async (): Promise<GeoCtx> => {
    await loadViewports()
    let manifest = readManifestFile(root)
    if (!manifest) { const m = (await import('../manifest.ts')).scanFrames(root); manifest = { frames: m.frames, scenes: m.scenes } }
    return geoContext(root, manifest, viewports ?? {})
  }
  /** The same with no wait (`jam done` checks before the queue's lock, and nothing may come between): the viewports as
   *  read so far, design/manifest.json only. */
  const ctxNow = (): GeoCtx | null => {
    const manifest = readManifestFile(root)
    return manifest ? geoContext(root, manifest, viewports ?? {}) : null
  }
  if (jamLayoutOn(d.cfg)) void loadViewports().catch(() => {})

  // ---- quiet (L5, Codex r4-2, r4-3) ----

  const seen = new Map<number, number>()
  let seenN = 0
  const registering = (now = Date.now()) => {
    for (const [k, t] of seen) if (now - t > CAPTURE_SEEN_MS) seen.delete(k)
    return seen.size > 0
  }
  /** A run at work on the board: a member on it, or a frame it holds (its own or one it made) on it - a run from
   *  another board that pinned a frame here counts (r4-3). An exclusive run may change any board. */
  const busyOn = (board: string, on: (frame: string) => boolean): boolean => {
    for (const b of d.active()) {
      if (b.exclusive) return true
      if (b.members.some((m) => m.board === board)) return true
      if ([...b.frames, ...(b.created ?? [])].some(on)) return true
    }
    return false
  }
  /** A run at work that will settle this board as it leaves: a member on it, or a frame it holds or made listed there
   *  (the boards `boardsOf` gives it). */
  const settlesLater = (board: string, g: GeoBoard): boolean => {
    const listed = new Set(g.input.nodes.map((n) => n.frame))
    for (const b of d.active()) {
      if (!b.members.some((m) => m.board === board) && ![...b.frames, ...(b.created ?? [])].some((f) => listed.has(f))) continue
      // only a run that posts a reply - a thread's: a spawned one settles the board as it leaves, a session's is checked
      // by its session (spec 45). A wrap-up, spawned or the session's, has no thread and no check line: it never settles
      // the board, so the note says why it was not tidied
      if (d.replies?.(b) !== false) return true
    }
    return false
  }
  /** Whether a frame is on the board: one of its nodes - or, on an auto board, any frame at all: it shows every frame of
   *  the canvas, listed or not, and a frame a run makes joins it (Codex code r1 #4). */
  const framesOn = (g: GeoBoard): ((frame: string) => boolean) => {
    if (g.json.auto === true) return () => true
    const listed = new Set(g.input.nodes.map((n) => n.frame))
    return (f) => listed.has(f)
  }
  const capturing = () => d.capturing() || registering()
  /** A chat agent's `work start` hold on a frame of the board - on an auto board, any hold at all. */
  const chatOn = (g: GeoBoard): boolean => g.json.auto === true ? !!d.anyHold?.() : g.input.nodes.some((n) => !!d.held?.(n.frame))

  // ---- the Layout check note (Part 5, r4-7) ----

  /** Write the board's note from its owner findings: made the first time there are some, edited in place when they
   *  change (reopened first when it was resolved), resolved with "Layout looks right." when there are none. Nothing
   *  is written while the words are the ones it already says. Returns whether it wrote. */
  const writeNote = (board: string, owner: readonly string[]): boolean => {
    const lines = [...new Set(owner.map((t) => t.replace(/\s+/g, ' ').trim().slice(0, 600)).filter(Boolean))].slice(0, NOTE_MAX)
    const text = lines.map((t, i) => `${i + 1}. ${t}`).join('\n')
    const rec = readNoteRecord(root, board)
    const log = readLog(commentsDir, board)
    const thread = rec ? replay(log).find((t) => t.id === rec.commentId) : undefined
    const gone = !thread || thread.deleted === true || deletedMessages(log).has(rec!.commentId)
    const who = d.who()
    const meta = { agent: true as const, agentMeta: { ...(who.name ? { devUser: who.name } : {}) } }
    const id = (k: string) => `layout-${k}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
    const now = Date.now()
    if (!text) {
      if (!rec || gone || thread!.resolved) { if (rec && rec.text) writeNoteRecord(root, board, { commentId: rec.commentId, text: '', resolved: true }); return false }
      appendEvents(commentsDir, board, [
        { id: id('e'), ts: now, type: 'edit', commentId: rec.commentId, board, author: who, body: `${NOTE_TITLE}\n${NOTE_CLEAN}`, ...meta },
        { id: id('r'), ts: now + 1, type: 'resolve', commentId: rec.commentId, board, author: who, ...meta },
      ])
      writeNoteRecord(root, board, { commentId: rec.commentId, text: '', resolved: true })
      d.changed?.(board)
      return true
    }
    if (rec && !gone && rec.text === text) return false
    const body = `${NOTE_TITLE}\n${text}`
    if (!rec || gone) {
      const commentId = id('note')
      appendEvents(commentsDir, board, [{ id: id('c'), ts: now, type: 'create', commentId, board, author: who, body, asks: false, ...meta }])
      writeNoteRecord(root, board, { commentId, text })
    } else {
      // r4-7: findings back on a resolved thread - it opens again before its words change
      const events: CommentEvent[] = []
      if (thread!.resolved) events.push({ id: id('o'), ts: now, type: 'reopen', commentId: rec.commentId, board, author: who, ...meta })
      events.push({ id: id('e'), ts: now + 1, type: 'edit', commentId: rec.commentId, board, author: who, body, ...meta })
      appendEvents(commentsDir, board, events)
      writeNoteRecord(root, board, { commentId: rec.commentId, text })
    }
    d.changed?.(board)
    return true
  }

  // ---- the boards a batch is on ----

  /** Its members' boards and every board holding one of its frames (its own, or one it made) - never an archive board a
   *  run moved its frame to: that one is history, nothing settles or checks it. */
  const boardsOf = (b: Batch): string[] => {
    const mine = new Set([...b.frames, ...(b.created ?? [])])
    const out = new Set(b.members.map((m) => m.board).filter((x) => isBoardName(x)))
    const { files, isArchive } = boardsInOrder(root)
    for (const f of files) {
      const ns = (f.json as { nodes?: unknown } | null)?.nodes
      if (!isArchive(f.name) && Array.isArray(ns) && ns.some((n) => mine.has((n as { frame?: unknown } | null)?.frame as string))) out.add(f.name)
    }
    return [...out].filter((x) => isRegularFile(join(boardsDir, `${x}.json`))).sort()
  }

  /** The boards each session's runs finished on, by connection id (said by `jam next` until checked). */
  const finished = new Map<string, Set<string>>()

  // ---- the op ----

  const read = async (board: string, recipe?: { recipe: unknown }): Promise<{ g: GeoBoard } | { error: string }> => {
    if (typeof board !== 'string' || !isBoardName(board)) return { error: 'name a board: boards check <board>' }
    try { return { g: readGeoBoard(await ctx(), board, recipe ?? {}) } } catch (e) { return { error: (e as Error).message } }
  }

  const check = async (args: LayoutArgs, conn: Conn): Promise<Out> => {
    const r = await read(args.board)
    if ('error' in r) return { ok: false, error: r.error }
    const { g } = r
    // the record is the tidy's own only while the board is exactly what it wrote
    const rec = readTidyRecord(root, args.board)
    const state: LayoutState = !on() ? 'off'
      : busyOn(args.board, framesOn(g)) ? 'busy'
      : chatOn(g) ? 'chat'
      : capturing() ? 'capture'
      : g.arranged ? 'arranged'
      : g.tidied && rec && rec.wrote === g.sha256 ? 'tidied'
      : 'ready'
    const atWork = state === 'busy' || state === 'chat'
    if (!atWork) finished.get(conn.id)?.delete(args.board)
    let noteWritten: boolean | undefined
    if (state !== 'off' && !atWork && Array.isArray(args.notes) && !(args as { run?: unknown }).run) {
      try { noteWritten = writeNote(args.board, args.notes.filter((x): x is string => typeof x === 'string')) } catch (e) { d.log(`  jam: the Layout check note on ${args.board} could not be written - ${(e as Error).message}`) }
    }
    const run = (args as { run?: unknown }).run
    const frames = typeof run === 'string' ? runFrames(run) : undefined
    if (typeof run === 'string' && !frames) return { ok: false, error: `no run ${run} here - name it as jam next printed it (r-xxxxxxxx.N)` }
    return {
      ok: true, mode: 'check', state, rev: g.rev, line: layoutStateLine(state, args.board, g.tidied),
      ...(g.tidied ? { tidied: g.tidied } : {}), ...(noteWritten !== undefined ? { noteWritten } : {}), ...(frames ? { frames } : {}),
    }
  }

  /** A run's own frames, by its handle: the frames it holds and the ones it made. */
  const runFrames = (handle: string): string[] | undefined => {
    const m = HANDLE.exec(handle)
    const b = m ? d.batches().find((x) => x.batchId.startsWith(m[1])) : undefined
    return b ? [...new Set([...b.frames, ...(b.created ?? [])])] : undefined
  }

  const refuse = (why: TidyRefusal, board: string, extra: { base?: string; held?: number } = {}): Out => ({ ok: false, refused: why, error: tidyRefusalLine(why, board, extra) })

  /** One guarded tidy. `base` absent: the board as read under the lock (the daemon's own, spec 46 D1 - `op` requires it
   *  of a session). `by`: who the owner is told tidied it. */
  const tidy = async (args: LayoutArgs, by?: 'marver'): Promise<Out> => {
    const board = args.board
    if (typeof board !== 'string' || !isBoardName(board)) return { ok: false, error: 'name a board: boards tidy <board> --base <rev> --why "..."' }
    if (!on()) return refuse('off', board)
    const base = args.base === undefined ? undefined : typeof args.base === 'string' ? args.base.trim().toLowerCase() : ''
    if (base !== undefined && !/^[0-9a-f]{8}$/.test(base)) return { ok: false, error: BASE_LINE }
    const why = typeof args.why === 'string' ? args.why.replace(/\s+/g, ' ').trim() : ''
    if (!why) return { ok: false, error: 'say why in one line: --why "..." (the owner sees it)' }
    if (why.length > TIDY_WHY_MAX) return { ok: false, error: `--why is one line, at most ${TIDY_WHY_MAX} characters` }
    const hasRecipe = args.recipe !== undefined
    let c: GeoCtx
    try { c = await ctx() } catch (e) { return { ok: false, error: (e as Error).message } }
    if (hasRecipe) {
      const problems = recipeProblems(args.recipe, new Set(c.scenes.map((s) => s.name)))
      if (problems.length) return { ok: false, refused: 'recipe', error: `the recipe is refused: ${problems.join('; ')}` }
    }

    layoutSeams.afterCtx?.()
    // a daemon stopped during the await writes nothing (spec 46: a detached tidy must not outlive it)
    if (d.live && !d.live()) return { ok: false, error: 'Marver is stopping' }

    // ---- one synchronous section from here: nothing below awaits ----
    if (capturing()) return refuse('capture', board)
    for (const b of d.active()) if (b.exclusive || b.members.some((m) => m.board === board)) return refuse('busy', board)
    const release = tryFileLock(boardLock(boardsDir, board))
    if (!release) return refuse('locked', board)
    try {
      let g: GeoBoard
      try { g = readGeoBoard(c, board, hasRecipe ? { recipe: args.recipe } : {}) } catch (e) { return { ok: false, error: (e as Error).message } }
      if (busyOn(board, framesOn(g))) return refuse('busy', board)
      if (chatOn(g)) return refuse('chat', board)
      if (base !== undefined && g.rev !== base) return refuse('changed', board, { base })
      if (g.arranged) return refuse('arranged', board)
      if (g.archive) return refuse('archive', board)
      if (g.deviceView) return refuse('device', board)
      if (!g.composed) return { ok: false, refused: 'hand', error: `${board} has no layout of its own - give it one with --recipe, or leave it to the owner` }
      const laid = layoutBoard(g.input)
      if (laid.heldOverlaps.length) return refuse('held', board, { held: new Set(laid.heldOverlaps.map((o) => o.held)).size })
      const recipeChanged = hasRecipe && canonical(args.recipe) !== canonical(g.json.layout)
      if (!laid.moved && !recipeChanged) return { ok: true, mode: 'tidy', sha: g.sha256, moved: 0, nothing: true }

      // the new file: the positions, the recipe, the sizes it laid out around (r4-6) and `tidied`, in one write
      const json = structuredClone(g.json)
      const nodes = json.nodes as Record<string, unknown>[]
      const after = g.input.nodes.map((n, i) => {
        const p = laid.positions.get(n.key)
        if (!p) return n
        const x = Math.round(p.x), y = Math.round(p.y)
        nodes[g.index[i]].x = x; nodes[g.index[i]].y = y
        return { ...n, x, y }
      })
      if (hasRecipe) json.layout = args.recipe
      const lo = laidOutOf({ nodes: after, frames: g.input.frames, viewports: g.input.viewports, heights: g.input.heights })
      if (Object.keys(lo).length) json.laidOut = lo; else delete json.laidOut
      const tidied = { at: new Date().toISOString(), why, ...(by ? { by } : {}) }
      json.tidied = tidied
      const text = JSON.stringify(json, null, 2) + '\n'
      const wrote = hash(text)

      // the undo record first (r2 #9): after a crash before the rename, its `wrote` matches no file and Undo refuses
      const recFile = tidyRecordFile(root, board)
      let prev: string | null = null
      try { prev = readFileSync(recFile, 'utf8') } catch { prev = null }
      writeTidyRecord(root, board, { at: tidied.at, why, wrote, before: g.content })
      const tmp = `${g.file}.${randomBytes(6).toString('hex')}.tmp`
      try {
        writeFileSync(tmp, text, { flag: 'wx' })
        layoutSeams.beforeRename?.()
        // a writer that takes no lock (git, an editor) wrote it meanwhile: never overwritten
        if (readFileSync(g.file, 'utf8') !== g.content) { rmSync(tmp, { force: true }); restore(recFile, prev); return refuse('changed', board, { base: base ?? g.rev }) }
        renameSync(tmp, g.file)
      } catch (e) {
        rmSync(tmp, { force: true })
        throw e
      }
      d.log(`  jam: ${by === 'marver' ? 'Marver' : 'your session'} tidied ${board} (${laid.moved} moved${recipeChanged ? ', new recipe' : ''}): ${why}`)
      return { ok: true, mode: 'tidy', sha: wrote, moved: laid.moved, ...(recipeChanged ? { recipe: true } : {}) }
    } finally { release() }
  }

  /** The undo record as it was before a tidy that did not write (its board changed under it). */
  const restore = (file: string, prev: string | null) => {
    try { if (prev === null) rmSync(file, { force: true }); else writeWhole(file, prev) } catch { /* the record only guards Undo, which checks the sha */ }
  }

  return {
    async op(raw, conn) {
      const args = raw as unknown as LayoutArgs
      if (args.mode === 'check') return check(args, conn)
      if (args.mode === 'tidy') return args.base === undefined ? { ok: false, error: BASE_LINE } : tidy(args)
      return { ok: false, error: 'the layout op is check or tidy' }
    },
    captureSeen() {
      const k = ++seenN
      seen.set(k, Date.now())
      return () => { seen.delete(k) }
    },
    delivered(b) {
      if (!on()) return
      let boards: string[]
      try { boards = boardsOf(b) } catch { return }
      if (!boards.length) return
      const conn = b.runner?.kind === 'session' ? b.runner.conn : undefined
      if (!conn) return
      const set = finished.get(conn) ?? new Set<string>()
      for (const x of boards) set.add(x)
      finished.set(conn, set)
    },
    async settled(b, tidyToo = true) {
      if (!on()) return
      let boards: string[]
      try { boards = boardsOf(b) } catch { return }
      for (const board of boards) {
        try {
          const r = tidyToo ? await tidy({ board, mode: 'tidy', why: SETTLED_WHY }, 'marver') : null
          if (d.live && !d.live()) return
          const refused = r && r.ok === false && typeof r.refused === 'string' ? r.refused : null
          // (a board with no layout of its own is the owner's to place: nothing to say)
          if (r && r.ok === false && refused !== 'hand') d.log(`  jam: Marver ${refused ? 'did not' : 'could not'} tidy ${board} - ${String(r.error)}`)
          // the note from the board as it is now: why it was not tidied, the owner findings, what a tidy would still leave
          const c = await ctx()
          layoutSeams.beforeNote?.()
          if (d.live && !d.live()) return
          const g = readGeoBoard(c, board)
          // busy with a run on this board (a successor the pump started): nothing now, not even the note - that run is
          // changing the board, and settles it as it leaves. Busy for another reason (an exclusive run elsewhere, which
          // never settles this board): the note says so
          if (refused === 'busy' && settlesLater(board, g)) continue
          const found = lintBoard(g.input, g.lint)
          const why = refused ? settledRefusalLine(refused) : null
          writeNote(board, [
            ...(why ? [why] : []),
            ...found.filter((f) => f.who === 'owner').map((f) => f.text),
            // (what a tidy never fixes and the owner sees: a band break, a variant run's space - the recipe's own mechanics
            // are for agents, in `boards check`)
            ...found.filter((f) => f.who === 'session' && (f.check === 'band-gap' || f.check === 'variant-space')).map((f) => `A tidy would still leave this: ${f.text}`),
          ])
        } catch (e) { d.log(`  jam: the Layout check note on ${board} could not be written - ${(e as Error).message}`) }
      }
    },
    doneCheck(b, handle) {
      if (!on()) return null
      try { if (doneWarned(root, handle)) return null } catch { return null }
      const mine = [...new Set([...b.frames, ...(b.created ?? [])])]
      if (!mine.length) return null
      const boards = boardsOf(b)
      if (!boards.length) return null
      let c: GeoCtx | null
      try { c = ctxNow() } catch { return null }
      if (!c) return null
      const found: { board: string; f: LayoutFinding }[] = []
      for (const board of boards) {
        try {
          const g = readGeoBoard(c, board)
          for (const f of lintBoard(g.input, { ...g.lint, frames: mine })) found.push({ board, f })
        } catch { /* a board that cannot be read has nothing to say about these frames */ }
      }
      if (!found.length) return null
      markDoneWarned(root, handle)
      return [
        'Before you hand back - your own frames:',
        ...found.map((x) => `- ${x.board}: ${x.f.text}`),
        'Fix them, or run done again to post as it is.',
      ].join('\n')
    },
    finished(conn) {
      if (!on()) return ''
      const set = finished.get(conn.id)
      if (!set?.size) return ''
      const idle = [...set].filter((board) => {
        for (const b of d.active()) if (b.members.some((m) => m.board === board)) return false
        return true
      })
      if (!idle.length) return ''
      const as = conn.agent === 'cursor' ? ` --as ${conn.id}` : ''
      return idle.length === 1
        ? `Boards your runs finished on: ${idle[0]} - npx marver boards check ${idle[0]}${as}`
        : `Boards your runs finished on: ${idle.join(', ')} - npx marver boards check <board>${as} for each`
    },
  }
}
