/**
 * Live Jam 0.45 layout state on disk (spec 45, Contract): the switch, the files under design/.local/layout/, and the
 * `layout` transport op's argument and answer types. Local and disposable like the rest of design/.local: nothing here
 * is committed, and a missing or broken file reads as absent.
 *
 *   design/.local/layout/<board>.tidy.json     { at, why, wrote, before }  - a tidy (`boards tidy`, or the daemon's
 *                                                                              after a Live Jam run), before its board
 *                                                                              rename; removed by its Undo
 *   design/.local/layout/<board>.note.json     { commentId, text }         - the Layout check note and its last text
 *   design/.local/note-heights.json            { "<noteColumnKey>": h }    - POST layout/note-heights (read, merge,
 *                                                                              tmp + rename)
 *   design/.local/layout/done-warned/<run>.json { at }                      - `jam done` showed the run's own-frame
 *                                                                              findings once
 */
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { isBoardName } from '../shared/board-tree.ts'
import { jamLayoutOn, type Tidied } from '../shared/layout-fields.ts'
import { boardLock, isRegularFile, withFileLock } from './boards.ts'
import { hash } from './hash.ts'
import type { ShConfig } from './config.ts'

/** The switch (L12): Live Jam on, and `jam.layout` not false. Read by the CLI, the daemon and the dev server (which
 *  hands it to the page as `CONFIG.jam.layout`). A published canvas has no daemon and the page reads it as off. */
export const layoutOn = (config: Pick<ShConfig, 'jam'>): boolean => jamLayoutOn(config.jam)

export const localDir = (root: string) => join(root, 'design', '.local')
export const layoutDir = (root: string) => join(localDir(root), 'layout')
export const noteHeightsFile = (root: string) => join(localDir(root), 'note-heights.json')

const boardFile = (root: string, board: string, ext: string) => {
  if (!isBoardName(board)) throw new Error(`"${board}" is not a board name`)
  return join(layoutDir(root), `${board}.${ext}.json`)
}
export const tidyRecordFile = (root: string, board: string) => boardFile(root, board, 'tidy')
export const noteRecordFile = (root: string, board: string) => boardFile(root, board, 'note')
/** A run's handle as a file name: its own characters where they are safe, never a path. */
export const doneWarnedFile = (root: string, run: string) => {
  const safe = run.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80)
  if (!safe) throw new Error('name the run')
  return join(layoutDir(root), 'done-warned', `${safe}.json`)
}

/** Write a file whole: a temp file beside it, renamed over it. */
export function writeWhole(file: string, text: string): void {
  mkdirSync(join(file, '..'), { recursive: true })
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, text, { flag: 'wx' })
  try { renameSync(tmp, file) } catch (err) { rmSync(tmp, { force: true }); throw err }
}
const readJson = (file: string): unknown => {
  try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return null }
}
const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, unknown> : null)

// ---- the tidy's undo record (L6) ----------------------------------------------------------------------------------

/** What `boards tidy --undo` puts back: the board file's text before the tidy, and the sha256 (full hex) of the text
 *  the tidy wrote - Undo is refused unless the board is still exactly that. */
export interface TidyRecord extends Tidied { wrote: string; before: string }

export function readTidyRecord(root: string, board: string): TidyRecord | null {
  const o = obj(readJson(tidyRecordFile(root, board)))
  if (!o || typeof o.at !== 'string' || typeof o.why !== 'string' || typeof o.wrote !== 'string' || !/^[0-9a-f]{64}$/.test(o.wrote) || typeof o.before !== 'string') return null
  return { at: o.at, why: o.why, wrote: o.wrote, before: o.before }
}
/** Written before the board's rename (r2 #9): after a crash between the two, `wrote` matches no file and Undo refuses. */
export const writeTidyRecord = (root: string, board: string, rec: TidyRecord): void =>
  writeWhole(tidyRecordFile(root, board), JSON.stringify(rec) + '\n')
export const removeTidyRecord = (root: string, board: string): void => rmSync(tidyRecordFile(root, board), { force: true })

/** Undo the board's last tidy (L6): the file as it was before, only while the board is still exactly what the tidy
 *  wrote. One for `boards tidy --undo` and the canvas's toast (spec 46 D1). `wait`: how long to wait for the board's
 *  lock - the dev server passes 0, since a wait blocks its event loop, and with it a writer of its own holding the lock. */
export function undoTidy(root: string, board: string, wait = 5_000): { ok: boolean; line: string; wrote?: string } {
  if (!isBoardName(board)) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards'), file = join(dir, `${board}.json`)
  const out = withFileLock(boardLock(dir, board), wait, () => {
    // the record under the lock: a tidy that committed while this waited is the one undone
    const rec = readTidyRecord(root, board)
    if (!rec) return { ok: false, line: `No tidy of ${board} to undo.` }
    // a symlinked board file is never followed
    if (!isRegularFile(file)) return { ok: false, line: undoRefusedLine(board) }
    const content = readFileSync(file, 'utf8')
    if (hash(content) !== rec.wrote) return { ok: false, line: undoRefusedLine(board) }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, rec.before, { flag: 'wx' })
      if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); return { ok: false, line: undoRefusedLine(board) } }
      renameSync(tmp, file)
    } catch (e) { rmSync(tmp, { force: true }); throw e }
    removeTidyRecord(root, board)
    return { ok: true, line: `Put ${board} back as it was before the tidy.`, wrote: rec.before }
  })
  return out ?? { ok: false, line: tidyRefusalLine('locked', board) }
}

// ---- the Layout check note (L9, Part 5) ---------------------------------------------------------------------------

/** The board's one Layout check comment and the text it last said (the owner findings, numbered). */
export interface NoteRecord { commentId: string; text: string; resolved?: boolean }

export function readNoteRecord(root: string, board: string): NoteRecord | null {
  const o = obj(readJson(noteRecordFile(root, board)))
  if (!o || typeof o.commentId !== 'string' || !o.commentId || typeof o.text !== 'string') return null
  return { commentId: o.commentId, text: o.text, ...(o.resolved === true ? { resolved: true } : {}) }
}
export const writeNoteRecord = (root: string, board: string, rec: NoteRecord): void =>
  writeWhole(noteRecordFile(root, board), JSON.stringify(rec) + '\n')

// ---- measured note heights (L14) ----------------------------------------------------------------------------------

/** The biggest note column height kept, in world px (a column taller than this is a bug, not a note). */
export const NOTE_HEIGHT_MAX = 20_000
/** The most columns the file keeps (oldest first out is not tracked: a merge that would pass it keeps what it has). */
export const NOTE_HEIGHTS_MAX = 5_000
const validHeight = (k: string, v: unknown): v is number =>
  k.length > 0 && k.length <= 300 && typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= NOTE_HEIGHT_MAX

/** The note column heights the page measured, by `noteColumnKey`. Absent or broken: none. */
export function readNoteHeights(root: string): Record<string, number> {
  const o = obj(readJson(noteHeightsFile(root)))
  const out: Record<string, number> = {}
  if (o) for (const [k, v] of Object.entries(o)) if (validHeight(k, v)) out[k] = Math.round(v)
  return out
}

/** Merge measured heights into the file (read, merge, tmp + rename). A height of 0 removes the column. Invalid
 *  entries are ignored. Returns how many entries changed. */
export function mergeNoteHeights(root: string, patch: Record<string, unknown>): number {
  const cur = readNoteHeights(root)
  let changed = 0
  for (const [k, v] of Object.entries(patch)) {
    if (v === 0) { if (k in cur) { delete cur[k]; changed++ } continue }
    if (!validHeight(k, v)) continue
    const h = Math.round(v)
    if (cur[k] === h) continue
    if (!(k in cur) && Object.keys(cur).length >= NOTE_HEIGHTS_MAX) continue
    cur[k] = h; changed++
  }
  if (changed) {
    const sorted: Record<string, number> = {}
    for (const k of Object.keys(cur).sort()) sorted[k] = cur[k]
    writeWhole(noteHeightsFile(root), JSON.stringify(sorted, null, 1) + '\n')
  }
  return changed
}

// ---- jam done's one warning ---------------------------------------------------------------------------------------

export const doneWarned = (root: string, run: string): boolean => existsSync(doneWarnedFile(root, run))
export const markDoneWarned = (root: string, run: string): void =>
  writeWhole(doneWarnedFile(root, run), JSON.stringify({ at: new Date().toISOString() }) + '\n')

// ---- the `layout` transport op (Part 2) ---------------------------------------------------------------------------

/** The op's arguments: `check` asks the daemon for the board's state (and, with `notes`, writes the Layout check note
 *  with those owner findings); `tidy` asks it to tidy once, guarded (L5). */
export interface LayoutArgs {
  board: string
  mode: 'check' | 'tidy'
  /** tidy: the `rev` the session checked (board-geometry.ts boardRev) */
  base?: string
  /** tidy: a replacement for the board's `layout`, checked by a dry run first */
  recipe?: unknown
  /** tidy: one line, kept in `tidied.why` and said to the owner */
  why?: string
  /** check: the owner findings the CLI computed (board-lint.ts), for the Layout check note */
  notes?: string[]
}

/** The board's state, as `boards check` says it on its first line. */
export type LayoutState = 'busy' | 'chat' | 'capture' | 'arranged' | 'tidied' | 'ready' | 'off'

export type LayoutAnswer =
  | { ok: true; mode: 'check'; state: LayoutState; rev: string; tidied?: Tidied; noteWritten?: boolean }
  | { ok: true; mode: 'tidy'; sha: string; moved: number; nothing?: boolean }
  | { ok: false; error: string }

/** The state line `boards check` prints (Part 2, "Words the owner sees"). */
export function layoutStateLine(state: LayoutState, board: string, tidied?: Tidied): string {
  switch (state) {
    case 'busy': return `A run is still working on ${board} - check again when it reports`
    case 'chat': return `Your agent in chat is working on ${board} - check again when it is done`
    case 'capture': return 'Waiting: the owner is recording a capture'
    case 'arranged': return 'Arranged by the owner - Marver leaves its layout alone'
    case 'tidied': {
      const t = tidied ? new Date(tidied.at) : null
      const hm = t && Number.isFinite(t.getTime()) ? `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}` : 'an earlier time'
      return `Tidied by ${tidied?.by === 'marver' ? 'Marver' : 'your session'} at ${hm}${tidied?.why ? ` (${tidied.why})` : ''}`
    }
    case 'ready': return 'Ready to tidy'
    case 'off': return "Live Jam's layout is off"
  }
}

/** Why `boards tidy` is refused, one line each (exit 1). */
export type TidyRefusal = 'busy' | 'chat' | 'capture' | 'changed' | 'arranged' | 'archive' | 'device' | 'held' | 'locked' | 'off'
export function tidyRefusalLine(why: TidyRefusal, board: string, extra: { base?: string; held?: number } = {}): string {
  switch (why) {
    case 'busy': return `a run is still working on ${board}`
    case 'chat': return `your agent in chat is working on ${board}`
    case 'capture': return 'the owner is recording a capture - try after it lands'
    case 'changed': return `${board} changed since rev ${extra.base ?? '?'} - run boards check again`
    case 'arranged': return `${board} is arranged by hand - ask the owner first`
    case 'archive': return 'archive boards are reported, not rearranged'
    case 'device': return `${board} is in a device view`
    case 'held': return `a tidy would overlap ${extra.held ?? 0} held frames - ask the owner to free them`
    case 'locked': return 'being written - try again'
    case 'off': return "Live Jam's layout is off"
  }
}
/** Why the daemon's own tidy after a Live Jam run did not happen, as the Layout check note says it to the owner (spec 46
 *  D1); null when the note says nothing about it: a board with no layout of its own is the owner's to place. (When a run at
 *  work on the board settles it again as it leaves, layout.ts `settled` writes no note at all.) */
export function settledRefusalLine(why: string): string | null {
  const reason = ({
    busy: 'another run was at work', capture: 'a capture was being recorded', chat: 'your agent in chat was working on it', changed: 'it changed while Marver tidied it',
    arranged: 'you arranged it by hand', archive: 'it is an archive board', device: 'it is in a device view',
    held: 'it would overlap frames held where they were dropped', locked: 'it was being written',
  } as Partial<Record<string, string>>)[why]
  return reason ? `Marver did not tidy this board: ${reason}. Press U to tidy.` : null
}
/** Undo refused (L6). */
export const undoRefusedLine = (board: string): string => `${board} changed since the tidy - nothing was put back.`
