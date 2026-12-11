/**
 * `marver boards check` and `marver boards tidy` (spec 45, Part 2): the orchestrating session's look at a board after
 * its runs, and its one guarded tidy.
 *
 *   boards check <board> [--shot] [--run <handle>]
 *       the board's state (from the daemon), its rev, the findings for the session and for the owner; with --shot two
 *       pictures; with --run only the frame checks on that run's own frames. It writes nothing but the Layout check
 *       note, through the daemon, when the owner findings changed.
 *   boards tidy <board> --base <rev> --why "<one line>" [--recipe <file>]
 *       one write by the daemon, refused when it is not safe (layout-state.ts tidyRefusalLine).
 *   boards tidy --undo <board>
 *       the board as it was before the tidy, only while it is still exactly what the tidy wrote.
 */
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { NAME } from './name.ts'
import { loadGeoContext, readGeoBoard, type GeoBoard } from '../server/board-geometry.ts'
import { lintBoard, recipeProblems, type LayoutFinding } from '../shared/board-lint.ts'
import { isBoardName } from '../shared/board-tree.ts'
import { layoutOn, layoutStateLine, tidyRefusalLine, undoTidy, type LayoutState } from '../server/layout-state.ts'
import type { Conn } from '../server/jam/conn.ts'

/** The canvas's answer to an op, or why there is none. Injected by the tests. */
export interface LayoutTransport {
  /** the dev server runs here (its info file names a live process) */
  running(root: string): boolean
  conn(root: string, as?: string): Conn
  request(root: string, conn: Conn, args: Record<string, unknown>): Promise<Record<string, unknown>>
}

/** A Live Jam run's handle, as `jam next` prints it: the batch id's first 8 hex digits, and its generation. */
export const HANDLE = /^r-([0-9a-f]{8})\.(\d+)$/
/** The string items of a journal field (frames, created). */
export const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((f): f is string => typeof f === 'string') : [])
/** The journal's batches on disk and the one a handle names - for a command that cannot ask the daemon (no `marver dev`,
 *  or a spawned run's sandbox). Null: no journal, or not a handle. */
export function journalBatch<B extends { batchId?: unknown }>(root: string, handle: string): { batches: B[]; cards: { id?: unknown; thread?: unknown }[]; me: B | undefined; gen: number } | null {
  const m = HANDLE.exec(handle)
  if (!m) return null
  try {
    const { batches = [], cards = [] } = JSON.parse(readFileSync(join(root, 'design', '.local', 'jam-jobs.json'), 'utf8')) as { batches?: B[]; cards?: { id?: unknown; thread?: unknown }[] }
    return { batches, cards, me: batches.find((b) => typeof b.batchId === 'string' && b.batchId.startsWith(m[1])), gen: Number(m[2]) }
  } catch { return null }
}

export const DOWN_LINE = `Marver is not running here - start \`npx ${NAME} dev\``
const UNCONNECTED = (why: string) => `Not connected to Live Jam (${why}) - the state and the note need a session the canvas knows`

async function defaultTransport(): Promise<LayoutTransport> {
  const { readDevInfo } = await import('../server/work.ts')
  const { ownConn } = await import('./jam.ts')
  const { request } = await import('../server/jam/transport.ts')
  return {
    running: (root) => !!readDevInfo(root),
    conn: (root, as) => ownConn(root, process.env, as),
    request: (root, conn, args) => request(root, conn, 'layout', args, 20_000),
  }
}

export interface CheckReport {
  board: string
  /** the daemon's state, or `down` (no daemon), `unconnected` (no session it knows) */
  state: LayoutState | 'down' | 'unconnected'
  stateLine: string
  rev: string
  session: LayoutFinding[]
  owner: LayoutFinding[]
  /** --run: the run's frame findings (one list) */
  run?: { handle: string; findings: LayoutFinding[] }
  /** what tidy would refuse about the board itself, said once */
  notes: string[]
  noteWritten?: boolean
  shots?: string[]
  shotError?: string
}

/** A run's frames from the journal on disk, when the daemon cannot say (no `marver dev`). */
function journalFrames(root: string, handle: string): string[] | undefined {
  const b = journalBatch<{ batchId?: unknown; frames?: unknown; created?: unknown }>(root, handle)?.me
  return b && [...new Set([...strings(b.frames), ...strings(b.created)])]
}

export async function boardsCheck(root: string, board: string, opts: { shot?: unknown; run?: unknown; as?: unknown } = {}, t?: LayoutTransport): Promise<CheckReport> {
  if (!isBoardName(board)) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const run = opts.run === undefined ? undefined : typeof opts.run === 'string' && HANDLE.test(opts.run) ? opts.run : null
  if (run === null) throw new Error('name the run: --run <handle> (r-xxxxxxxx.N, from jam next)')
  const { loadConfig } = await import('../server/config.ts')
  const on = await loadConfig(root).then((c) => layoutOn(c), () => false)
  const ctx = await loadGeoContext(root)
  const g = readGeoBoard(ctx, board)
  const all = lintBoard(g.input, g.lint)
  const owner = all.filter((f) => f.who === 'owner'), session = all.filter((f) => f.who === 'session')
  const rep: CheckReport = { board, state: 'off', stateLine: layoutStateLine('off', board), rev: g.rev, session, owner, notes: boardNotes(g) }
  let frames: string[] | undefined
  if (on) {
    t ??= await defaultTransport()
    if (!t.running(root)) { rep.state = 'down'; rep.stateLine = DOWN_LINE }
    else {
      let conn: Conn | null = null
      try { conn = t.conn(root, typeof opts.as === 'string' ? opts.as : undefined) } catch (e) { rep.state = 'unconnected'; rep.stateLine = UNCONNECTED((e as Error).message) }
      if (conn) {
        let r: Record<string, unknown>
        try { r = await t.request(root, conn, { board, mode: 'check', ...(run ? { run } : { notes: owner.map((f) => f.text) }) }) }
        catch { r = { ok: true, state: 'down' } }
        if (r.ok === false) throw new Error(String(r.error ?? 'the canvas refused the check'))
        if (r.state === 'down') { rep.state = 'down'; rep.stateLine = DOWN_LINE }
        else {
          rep.state = r.state as LayoutState
          rep.stateLine = typeof r.line === 'string' ? r.line : layoutStateLine(rep.state, board, r.tidied as never)
          if (typeof r.noteWritten === 'boolean') rep.noteWritten = r.noteWritten
          if (Array.isArray(r.frames)) frames = r.frames.filter((f): f is string => typeof f === 'string')
        }
      }
    }
  }
  if (run) {
    frames ??= journalFrames(root, run)
    if (!frames) throw new Error(`no run ${run} here - name it as jam next printed it`)
    rep.run = { handle: run, findings: lintBoard(g.input, { ...g.lint, frames }) }
  }
  if (opts.shot) {
    const { readDevInfo } = await import('../server/work.ts')
    const info = readDevInfo(root)
    if (!info) rep.shotError = `no pictures: ${DOWN_LINE}`
    else {
      const { boardShots } = await import('../server/layout-shot.ts')
      const s = await boardShots(root, board, `http://localhost:${info.port}/`, g)
      if ('paths' in s) rep.shots = s.paths; else rep.shotError = `no pictures: ${s.error}`
    }
  }
  return rep
}

/** What `boards tidy` would refuse about the board itself, whatever its state. */
function boardNotes(g: GeoBoard): string[] {
  const out: string[] = []
  if (g.archive) out.push(`Tidy refuses it: ${tidyRefusalLine('archive', g.board)}`)
  else if (g.deviceView) out.push(`Tidy refuses it: ${tidyRefusalLine('device', g.board)}`)
  else if (!g.composed) out.push(`Tidy refuses it: ${g.board} has no layout of its own - give it one with --recipe, or leave it to the owner`)
  return out
}

export function formatCheck(r: CheckReport): string {
  const list = (fs: LayoutFinding[], none: string) => (fs.length ? fs.map((f) => `- ${f.text}`) : [`- ${none}`])
  const out = [r.stateLine, `rev ${r.rev}`, ...r.notes]
  if (r.run) out.push('', `Your run's frames (${r.run.handle}):`, ...list(r.run.findings, 'nothing to fix'))
  else {
    out.push('', 'Yours:', ...list(r.session, 'nothing'))
    out.push('', 'Tell the owner:', ...list(r.owner, 'nothing'))
    if (r.noteWritten) out.push('', `The Layout check note on ${r.board} says ${r.owner.length ? 'what changed' : 'it looks right now'}.`)
  }
  if (r.shots?.length) out.push('', 'Pictures (look at both):', ...r.shots.map((p) => `  ${p}`))
  if (r.shotError) out.push('', r.shotError)
  if (!r.run && r.state === 'ready' && !r.notes.length) out.push('', `Tidy once if it needs it: npx ${NAME} boards tidy ${r.board} --base ${r.rev} --why "<one line>"`)
  return out.join('\n')
}

/** An option's value as typed (`--name v` or `--name=v`), the last one given. */
export function rawOption(argv: readonly string[], name: string): string | undefined {
  let v: string | undefined
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === `--${name}` && i + 1 < argv.length) v = argv[i + 1]
    else if (argv[i].startsWith(`--${name}=`)) v = argv[i].slice(name.length + 3)
  }
  return v
}

export interface TidyResult { exit: 0 | 1; line: string }

export async function boardsTidy(root: string, board: string, opts: { base?: unknown; recipe?: unknown; why?: unknown; as?: unknown }, t?: LayoutTransport): Promise<TidyResult> {
  if (!isBoardName(board)) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const base = typeof opts.base === 'string' ? opts.base.trim().toLowerCase() : ''
  if (!/^[0-9a-f]{8}$/.test(base)) throw new Error(`name the rev you checked: boards tidy ${board} --base <rev> (boards check prints it)`)
  const why = typeof opts.why === 'string' ? opts.why.replace(/\s+/g, ' ').trim() : ''
  if (!why) throw new Error('say why in one line: --why "..." (the owner sees it)')
  let recipe: unknown
  if (opts.recipe !== undefined) {
    if (typeof opts.recipe !== 'string' || !opts.recipe) throw new Error('--recipe takes a JSON file: the board\'s new layout')
    try { recipe = JSON.parse(readFileSync(resolve(opts.recipe), 'utf8')) } catch (e) { throw new Error(`--recipe ${opts.recipe}: ${(e as Error).message}`) }
    const ctx = await loadGeoContext(root)
    const problems = recipeProblems(recipe, new Set(ctx.scenes.map((s) => s.name)))
    if (problems.length) return { exit: 1, line: `the recipe is refused: ${problems.join('; ')}` }
  }
  const { loadConfig } = await import('../server/config.ts')
  if (!await loadConfig(root).then((c) => layoutOn(c), () => false)) return { exit: 1, line: tidyRefusalLine('off', board) }
  t ??= await defaultTransport()
  if (!t.running(root)) return { exit: 1, line: DOWN_LINE }
  const conn = t.conn(root, typeof opts.as === 'string' ? opts.as : undefined)
  let r: Record<string, unknown>
  try { r = await t.request(root, conn, { board, mode: 'tidy', base, why, ...(recipe !== undefined ? { recipe } : {}) }) }
  catch (e) { return { exit: 1, line: (e as Error).message } }
  if (r.ok === false) return { exit: 1, line: String(r.error ?? 'refused') }
  if (r.nothing) return { exit: 0, line: `Nothing to tidy on ${board} - its frames are where its recipe puts them.` }
  const moved = Number(r.moved ?? 0)
  return { exit: 0, line: `Tidied ${board}: ${moved} frame${moved === 1 ? '' : 's'} moved${r.recipe ? ', its recipe replaced' : ''} - rev ${String(r.sha ?? '').slice(0, 8)}. Every window keeps its view. Check it again: npx ${NAME} boards check ${board} --shot. Undo: npx ${NAME} boards tidy --undo ${board}` }
}

/** `boards tidy --undo <board>`: the file as it was before the tidy, under the board lock, only while the board is
 *  exactly what the tidy wrote (L6). Undo does nothing else. */
export function boardsTidyUndo(root: string, board: string): TidyResult {
  const r = undoTidy(root, board)
  return { exit: r.ok ? 0 : 1, line: r.line }
}
