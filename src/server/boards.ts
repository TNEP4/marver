/**
 * Reading design/boards/ safely - the one enumerator the dev API, the build and the tests
 * share. Only REGULAR files on the board-name grammar count as boards (a symlink, dangling or
 * live, could read or publish JSON from outside the project - it is skipped, and reported so
 * the build can fail closed). The folder registry is read the same way: absent = no folders,
 * malformed = an error the human must fix, never a silently empty registry.
 */
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, sep } from 'node:path'
import { hash } from './hash.ts'   // not manifest.ts: manifest imports this module
import { ALL_SCENES, archiveLast, buildTree, flatten, folderMap, FOLDERS_FILE, framesOn, isBoardFile, isBoardName, parseFolders, readDescription, readTitle, REGISTRY_VERSION_FLAT, REGISTRY_VERSION_NESTED, type FolderRow } from '../shared/board-tree.ts'
import { readCapability, readReason, readStatusWord, readType, resolveType } from '../shared/board-types.ts'
import { dropGone, parseLayout, tidy, type BoardLayout } from '../client/shell/tidy.ts'   // pure: the canvas's own layout

/** Does realpath(dir) stay inside realpath(root)? A symlinked design/boards can't escape. */
export function underRoot(root: string, dir: string): boolean {
  try {
    const rr = realpathSync(root); const rd = realpathSync(dir)
    return rd === rr || rd.startsWith(rr + sep)
  } catch { return false }
}

/** Is design/boards a directory we may read and write? It must not be a symlink at all (a
 *  link to the repo root would list package.json as a board and let a tree write rewrite
 *  it; a link outside would publish foreign JSON) and must resolve inside the root. Absent
 *  is fine (no boards yet). Returns the error, or null. */
export function checkBoardsDir(root: string, boardsDir: string): string | null {
  return checkRealDirs(root, [[join(boardsDir, '..'), 'design'], [boardsDir, 'design/boards']])
}

/** Every EXISTING path in `dirs` (root-down order) must be a real directory inside the root -
 *  a symlinked `design` with no boards dir yet would otherwise be followed by the mkdir that
 *  creates it; a symlinked `design/scenes` would let a brief write land outside the project.
 *  An absent one ends the walk (nothing beneath it exists either). Returns the error, or null. */
export function checkRealDirs(root: string, dirs: readonly (readonly [string, string])[]): string | null {
  for (const [p, label] of dirs) {
    try { if (lstatSync(p).isSymbolicLink()) return `${label} must be a real directory, not a symlink` } catch { return null }
    if (!underRoot(root, p)) return `${label} escapes the project`
  }
  return null
}

/** A regular file (lstat: a symlink is never followed, a dangling one is not "absent"). */
export const isRegularFile = (p: string): boolean => { try { return lstatSync(p).isFile() } catch { return false } }
/** Is there ANY node at p (a dangling symlink counts)? */
export const nodeExists = (p: string): boolean => { try { lstatSync(p); return true } catch { return false } }

export interface BoardFile { name: string; file: string; content: string; sha256: string; json: unknown | null; error?: string }

/** A board file's JSON, or why it is not JSON - the parser's own words, naming the line and column (#6). */
export function parseBoard(content: string): { json: unknown; error?: string } {
  try { return { json: JSON.parse(content) } } catch (e) {
    // V8 names the line and column - except at end of input, where we point at the end ourselves
    const msg = (e as Error).message, lines = content.split('\n')
    return { json: null, error: /end of JSON input$/.test(msg) ? `${msg} (line ${lines.length} column ${lines[lines.length - 1].length + 1})` : msg }
  }
}

/** Every board file: name, raw content, hash, and its JSON (null when malformed). `skipped`
 *  names the entries that looked like boards but were not regular files. */
export function listBoardFiles(boardsDir: string): { boards: BoardFile[]; skipped: string[] } {
  const boards: BoardFile[] = [], skipped: string[] = []
  if (!existsSync(boardsDir)) return { boards, skipped }
  for (const f of readdirSync(boardsDir)) {
    if (!isBoardFile(f)) continue
    const file = join(boardsDir, f)
    if (!isRegularFile(file)) { skipped.push(f); continue }
    const content = readFileSync(file, 'utf8')
    // malformed: listed, carries no fields, and says why
    boards.push({ name: f.slice(0, -5), file, content, sha256: hash(content), ...parseBoard(content) })
  }
  return { boards, skipped }
}

/** The author-owned sidebar fields off a board's JSON, leniently: rank, folder, the title
 *  humans see, the sentence agents read, and what spec 20 adds - the board's type, the
 *  capability it shows, and a decision on its status (with its reason). */
export interface BoardFields { order?: number; folder?: string; title?: string; description?: string; type?: string; capability?: string; status?: string; reason?: string }
export function boardFields(json: unknown, validName: (n: unknown) => n is string): BoardFields {
  const o = json as { order?: unknown; folder?: unknown; title?: unknown; description?: unknown; type?: unknown; capability?: unknown; status?: unknown; reason?: unknown } | null
  const title = readTitle(o?.title)
  const description = readDescription(o?.description)
  const type = readType(o?.type), capability = readCapability(o?.capability), status = readStatusWord(o?.status), reason = readReason(o?.reason)
  return {
    ...(typeof o?.order === 'number' && Number.isFinite(o.order) ? { order: o.order } : {}),
    ...(validName(o?.folder) ? { folder: o.folder } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(type ? { type } : {}),
    ...(capability ? { capability } : {}),
    ...(status ? { status } : {}),
    ...(reason ? { reason } : {}),
  }
}

/** The fields a board's file owns that the shell's save shape never carries: an autosave keeps
 *  each one from disk when the incoming board omits it (spec 20 - the fields survive every write). */
export const AUTHOR_FIELDS = ['order', 'folder', 'title', 'description', 'type', 'capability', 'status', 'reason'] as const

export type Registry =
  | { state: 'absent'; folders: []; sha256: null }
  | { state: 'ok'; folders: FolderRow[]; sha256: string }
  | { state: 'malformed'; error: string; sha256: string | null }

/** The folder registry. `sha256` is the CAS token a tree write must echo (null = "there was
 *  no file"), so a write can never silently replace a registry it never saw. */
export function readRegistry(boardsDir: string): Registry {
  const p = join(boardsDir, FOLDERS_FILE)
  if (!nodeExists(p)) return { state: 'absent', folders: [], sha256: null }
  if (!isRegularFile(p)) return { state: 'malformed', error: `design/boards/${FOLDERS_FILE} must be a regular file, not a symlink`, sha256: null }
  const content = readFileSync(p, 'utf8')
  let raw: unknown
  try { raw = JSON.parse(content) } catch { return { state: 'malformed', error: `design/boards/${FOLDERS_FILE} is not valid JSON - fix the file`, sha256: hash(content) } }
  const parsed = parseFolders(raw)
  if (typeof parsed === 'string') return { state: 'malformed', error: `design/boards/${FOLDERS_FILE}: ${parsed}`, sha256: hash(content) }
  return { state: 'ok', folders: parsed, sha256: hash(content) }
}

/** The registry's write lock - one writer at a time across processes (the dev server's tree write,
 *  `folders add`, `init --kind`), so a read-modify-write of `_folders.json` is atomic among Marver's
 *  writers. A lock older than 10 s is a crashed writer's and is taken over. `wait` = how long to
 *  try (the CLI waits; the dev server never blocks its event loop - it answers 409 instead). */
export const REGISTRY_LOCK = '.folders.lock'
export function withRegistryLock<T>(dir: string, wait: number, fn: () => T): T | null {
  return withFileLock(join(dir, REGISTRY_LOCK), wait, fn)
}
/** One writer at a time across processes, by a lock file made with `wx`; one older than 10 s is a crashed writer's
 *  and is taken over. Waits (blocking - the CLI's way) up to `wait` ms; null when it could not get it. */
export function withFileLock<T>(lock: string, wait: number, fn: () => T): T | null {
  const t0 = Date.now()
  for (;;) {
    try { writeFileSync(lock, `${process.pid} ${Date.now()}\n`, { flag: 'wx' }); break }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try { if (Date.now() - lstatSync(lock).mtimeMs > 10_000) { rmSync(lock, { force: true }); continue } } catch { continue }
      if (Date.now() - t0 >= wait) return null
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25)
    }
  }
  try { return fn() } finally { rmSync(lock, { force: true }) }
}
/** The same lock, waited for without blocking (the dev server never stalls its event loop): the release, or null. */
export async function takeFileLock(lock: string, wait: number): Promise<(() => void) | null> {
  const t0 = Date.now()
  for (;;) {
    try { writeFileSync(lock, `${process.pid} ${Date.now()}\n`, { flag: 'wx' }); return () => rmSync(lock, { force: true }) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try { if (Date.now() - lstatSync(lock).mtimeMs > 10_000) { rmSync(lock, { force: true }); continue } } catch { continue }
      if (Date.now() - t0 >= wait) return null
      await new Promise((r) => setTimeout(r, 20))
    }
  }
}
/** The same lock, taken now or not at all - never waits, never blocks: the release, or null while another writer holds it. */
export function tryFileLock(lock: string): (() => void) | null {
  for (;;) {
    try { writeFileSync(lock, `${process.pid} ${Date.now()}\n`, { flag: 'wx' }); return () => rmSync(lock, { force: true }) }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e
      try { if (Date.now() - lstatSync(lock).mtimeMs > 10_000) { rmSync(lock, { force: true }); continue } } catch { continue }
      return null
    }
  }
}
/** A board file's write lock (F1, Codex review 7): every board writer Marver has takes it - `boards place`, `boards pin`
 *  (CLI and the sidebar's route), the canvas's save, and the sidebar's rename, status and drag (Codex review of 1e1fa0f:
 *  a rename that read the board before a placement committed wrote the placed frame away) - so a read-modify-write of
 *  one board is atomic among them. A file, not a route: a spawned run's sandbox blocks localhost. `.<board>.lock` is no
 *  board (not `*.json`). */
export const boardLock = (dir: string, board: string) => join(dir, `.${board}.lock`)

/** Append typed folders to the registry (spec 20: `init --kind`, `folders add`). Never renames,
 *  moves or retypes a folder that exists - a name already registered is skipped and reported - and
 *  never drops a field of an existing entry it does not manage. New folders rank after everything
 *  already at the root. The write is compare-and-swap: the registry is re-read just before the
 *  atomic rename, and a change since the first read (the shell's drag, another agent) starts the
 *  append over from the new file. A malformed registry is an error, never overwritten. */
export function addFolders(root: string, folders: { name: string; title?: string; type?: string }[]): { added: string[]; existing: string[] } {
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, FOLDERS_FILE)
  const done = withRegistryLock(dir, 5_000, () => appendFolders(dir, file, folders))
  if (!done) throw new Error(`design/boards/${FOLDERS_FILE} is being written by another process - try again`)
  return done
}

function appendFolders(dir: string, file: string, folders: { name: string; title?: string; type?: string }[]): { added: string[]; existing: string[] } {
  for (let attempt = 0; attempt < 5; attempt++) {
    const before = nodeExists(file) ? readFileSync(file, 'utf8') : null
    const reg = readRegistry(dir)
    if (reg.state === 'malformed') throw new Error(reg.error)
    let raw: Record<string, unknown>[] = []
    if (before !== null) {
      const j = JSON.parse(before) as { folders?: unknown }
      raw = Array.isArray(j.folders) ? (j.folders as Record<string, unknown>[]) : []
    }
    const have = new Set(raw.map((f) => f.name))
    const rootRanks = [
      ...raw.filter((f) => f.parent === undefined).map((f) => f.order),
      ...listBoardFiles(dir).boards.map((b) => { const o = b.json as { folder?: unknown; order?: unknown } | null; return o?.folder ? undefined : o?.order }),
    ].filter((o): o is number => typeof o === 'number' && Number.isFinite(o))
    let next = rootRanks.length ? Math.max(...rootRanks) + 1 : 0
    const added: string[] = [], existing: string[] = []
    const rows = [...raw]
    for (const f of folders) {
      if (have.has(f.name)) { existing.push(f.name); continue }
      rows.push({ name: f.name, order: next++, ...(f.title ? { title: f.title } : {}), ...(f.type ? { type: f.type } : {}) })
      have.add(f.name)
      added.push(f.name)
    }
    if (!added.length) return { added, existing }
    const version = rows.some((f) => f.parent !== undefined) ? REGISTRY_VERSION_NESTED : REGISTRY_VERSION_FLAT
    const tmp = `${file}.${process.pid}.${Date.now()}.${attempt}.tmp`
    writeFileSync(tmp, JSON.stringify({ version, folders: rows }, null, 2) + '\n', { flag: 'wx' })
    const now = nodeExists(file) ? readFileSync(file, 'utf8') : null
    if (now !== before) { rmSync(tmp, { force: true }); continue }   // someone wrote it meanwhile: start over from theirs
    renameSync(tmp, file)
    return { added, existing }
  }
  throw new Error(`design/boards/${FOLDERS_FILE} kept changing while folders were added - try again`)
}

/** Which board shows which frame (spec 26, Part 7): every board in sidebar order with archive boards
 *  last, the live frames each shows (shared/board-tree `framesOn`), and the frames on none. */
export interface Membership { boards: { name: string; frames: string[] }[]; unplaced: string[] }
/** The boards in sidebar order, each with its file, and which of them are archive boards: `archive` itself, or a board
 *  whose type is `archive` - its own, else its folder's, else that folder's parent's (spec 20). */
export function boardsInOrder(root: string): { order: string[]; files: BoardFile[]; isArchive: (n: string) => boolean } {
  const dir = join(root, 'design', 'boards')
  const files = checkBoardsDir(root, dir) ? [] : listBoardFiles(dir).boards
  const reg = readRegistry(dir)
  const folders = reg.state === 'ok' ? reg.folders : []
  const rows = files.map((b) => ({ name: b.name, ...boardFields(b.json, isBoardName) }))
  const tree = buildTree(rows, folders)
  const fm = folderMap(tree)
  const byName = new Map(folders.map((f) => [f.name, f]))
  const isArchive = (n: string) => {
    const folder = byName.get(fm.get(n) ?? '')
    return n === 'archive' || resolveType(rows.find((r) => r.name === n)?.type, folder?.type, folder?.parent ? byName.get(folder.parent)?.type : undefined) === 'archive'
  }
  return { order: flatten(tree), files, isArchive }
}
export function readMembership(root: string, live: readonly string[]): Membership {
  const { order, files, isArchive } = boardsInOrder(root)
  const boards = archiveLast(order, isArchive).map((name) => ({ name, frames: framesOn(files.find((b) => b.name === name)?.json, live) }))
  const on = new Set(boards.flatMap((b) => b.frames))
  return { boards, unplaced: live.filter((f) => !on.has(f)) }
}

/** What to say about frames on no board, one line each: the boards holding its scene's other frames,
 *  and the command that pins it - what `work done`, `marver link` and `comments new` print. */
export function unplacedHint(m: Membership, frames: readonly string[]): string[] {
  return frames.map((f) => {
    const scene = f.split('/')[0]
    const homes = m.boards.filter((b) => b.frames.some((x) => x !== f && x.split('/')[0] === scene)).map((b) => b.name)
    return `${f} is on no board${homes.length ? ` (its scene's other frames are on ${homes.join(', ')})` : ''} - pin it where it belongs: npx marver boards pin ${homes[0] ?? '<board>'} ${f}`
  })
}

/** `boards pin`: append frames to a board as nodes - the shell sizes and lays them out, as for any
 *  node an agent appends. A frame the board already shows is skipped (every frame, on an `auto`
 *  board). Never creates a board; a malformed one is the human's to fix. */
export function pinFrames(root: string, board: string, frames: readonly string[], live: readonly string[]): { added: string[]; already: string[] } {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - make it first (npx marver boards new ${board})`)
  const out = withFileLock(boardLock(dir, board), 5_000, () => pinLocked(file, board, frames, live))
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}
function pinLocked(file: string, board: string, frames: readonly string[], live: readonly string[]): { added: string[]; already: string[] } {
  const content = readFileSync(file, 'utf8')
  const { json, error } = parseBoard(content)
  if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
  const shown = new Set(framesOn(json, live))
  const already = frames.filter((f) => shown.has(f))
  const added = [...new Set(frames.filter((f) => !shown.has(f)))]
  if (!added.length) return { added, already }
  const obj = json as { nodes?: unknown }
  obj.nodes = [...(Array.isArray(obj.nodes) ? obj.nodes : []), ...added.map((frame) => ({ frame }))]
  // a temp file renamed over the board, and only over the file as read: a write that landed
  // meanwhile (the shell's autosave, another agent) is never overwritten
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' })
  if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while pinning - try again`) }
  renameSync(tmp, file)
  return { added, already }
}

// ---- boards place (F1): a frame next to another, through Marver ----------------------------------------

/** A frame as `boards place` sizes and lays it out: the manifest's entry (what the canvas does it from). */
export interface PlaceFrameInfo { id: string; scene?: string; variantGroup?: string; variant?: string; slide?: boolean; viewport?: string; contentWidth?: number
  /** 'draw': a drawing (spec 38), sized by its file's header (`size`), never by a viewport */
  kind?: string; size?: { w: number; h: number } }
export interface Placed { board: string; frame: string; anchor: string; rel: 'after' | 'before'
  /** already where it was asked to be: nothing written */
  already?: boolean
  /** a node added for it (else its node moved) */
  added: boolean
  /** frames moved right to make room */
  shifted: number
  /** the board has positions (else the node went next to the anchor's in its list, and the canvas lays it out) */
  laidOut: boolean
  /** the anchor is held where `--at` put it: the frame is held beside it too (user-placed), so a tidy keeps both */
  held?: boolean }

/** A frame's size on the canvas when its node does not say (the shell's defaultSize, store.ts): a slide's stage, a
 *  drawing's header size, else a content frame's width (the declared viewport wins) with its committed height (`_sizes.json`), else its viewport,
 *  else the mobile one. */
function sizeOf(f: PlaceFrameInfo | undefined, viewports: Record<string, { width: number; height: number }>, heights: Record<string, number>): { w: number; h: number; auto: boolean } {
  if (!f) return { w: 390, h: 844, auto: false }
  if (f.slide) { const vp = f.viewport ? viewports[f.viewport] : undefined; return { w: vp?.width ?? 1280, h: vp?.height ?? 720, auto: false } }
  // a drawing: the size its file's header gives it on the board, else the drawing default (manifest.ts DRAW_SIZE) - the
  // shell's own rule, never a phone's viewport
  if (f.kind === 'draw') {
    const w = Number(f.size?.w), h = Number(f.size?.h)
    return { w: Number.isFinite(w) && w > 0 ? w : 960, h: Number.isFinite(h) && h > 0 ? h : 640, auto: false }
  }
  if (f.contentWidth) {
    const vp = viewports[f.viewport ?? '']
    const w = vp?.width ?? f.contentWidth
    return { w, h: heights[`${f.id}@${w}`] ?? vp?.height ?? Math.round(w * 0.75), auto: true }
  }
  const vp = viewports[f.viewport ?? ''] ?? viewports.mobile ?? { width: 390, height: 844 }
  return { w: vp.width, h: vp.height, auto: false }
}

/** How the canvas lays a board out (store.ts): `composed` - it lays it out itself, re-running its layout whenever a Doc
 *  measures, a note lands or the window resizes (a layout recipe, scene rows, or the auto board); `flow` - the recipe it
 *  runs (the legacy scene rows as plain rows). */
export function boardLayoutOf(b: { layout?: unknown; sceneRows?: unknown; auto?: unknown }): { composed: boolean; flow?: BoardLayout } {
  const layout = parseLayout(b.layout, () => {})
  const rows = (Array.isArray(b.sceneRows) ? b.sceneRows : []).map((r: unknown) => (Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [])).filter((r) => r.length)
  const flow = layout ?? (rows.length ? { rows } : undefined)
  return { composed: !!flow || b.auto === true, ...(flow ? { flow } : {}) }
}

/** A scene's own recipe (`layout.scenes[scene]`) names its frames: the frame's name goes right next to the anchor's
 *  there, out of wherever it was (with the spacer that led into it, as the canvas drops a name it cannot show). An
 *  anchor the recipe does not name leaves the frame unnamed too: both follow the recipe in list order. */
function placeInRecipe(layout: unknown, scene: string, frame: string, anchor: string, rel: 'after' | 'before'): void {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return
  const scenes = (layout as { scenes?: unknown }).scenes
  const flow = scenes && typeof scenes === 'object' && !Array.isArray(scenes) ? (scenes as Record<string, unknown>)[scene] as Record<string, unknown> | undefined : undefined
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) return
  // rows AND columns: the canvas lays the scene out in list order (its one default lane)
  const axis = Array.isArray(flow.rows) && !Array.isArray(flow.columns) ? 'rows' : Array.isArray(flow.columns) && !Array.isArray(flow.rows) ? 'columns' : null
  if (!axis) return
  const name = (id: string) => (id.startsWith(`${scene}/`) ? id.slice(scene.length + 1) : id)
  const f = name(frame), a = name(anchor)
  const isLane = (e: unknown): e is unknown[] => Array.isArray(e)
  const src = flow[axis] as unknown[]
  const lanes = src.map((e) => (isLane(e) && e.includes(f) ? dropGone(e, (x) => x === f) : e))
  // a lane the frame was alone in goes too, with the spacer that led into it
  const kept = dropGone(lanes, (e) => e !== src[lanes.indexOf(e)] && isLane(e) && !e.some((x) => typeof x === 'string'))
  const home = kept.find((e): e is unknown[] => isLane(e) && e.includes(a))
  if (home) home.splice(home.indexOf(a) + (rel === 'after' ? 1 : 0), 0, f)
  flow[axis] = kept
}

/** `boards place <board> <frame> --after|--before <anchor>` (F1): put a frame right after (or before) another in its
 *  row, moving the frames after it right to make room - so it also plays right after it. Under the board's write lock,
 *  over the file as read. Its node is added, or moved when the frame is already on the board; a content (Doc) node is
 *  written with no size, as the canvas saves it. Its node also goes next to the anchor's in the board's list, and its
 *  name next to the anchor's in the scene's recipe when it has one: a board the canvas lays out itself (a recipe, scene
 *  rows, the auto board) re-runs its layout whenever a Doc measures, and lays a scene out in that order - so the
 *  placement survives it (Codex's review: it put the variant back at the end). Checked with the canvas's own layout
 *  before it is written: a placement it would undo (a frame of another scene, a variant group or a recipe that keeps
 *  its own order) is refused with why, never written. Refused, never guessed: the anchor not on the board, either
 *  frame on it more than once, a board in a device view. Asked again once it is there: nothing is written. A board not
 *  laid out yet (the anchor has no position) gets no positions - the canvas lays it out when it opens it. `layout`
 *  (but for the scene recipe), `sceneRows` and `laidOut` are kept as they are. */
export function placeFrame(root: string, board: string, frame: string, rel: 'after' | 'before', anchor: string,
  frames: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {}): Placed {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  if (frame === anchor) throw new Error('name two different frames: the one to place, and the one it goes next to')
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - make it first (npx marver boards new ${board})`)
  const out = withFileLock(boardLock(dir, board), 5_000, () => {
    const content = readFileSync(file, 'utf8')
    const { json, error } = parseBoard(content)
    if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
    const b = json as { nodes?: unknown; deviceView?: unknown; auto?: unknown; layout?: unknown; sceneRows?: unknown }
    if (typeof b.deviceView === 'string') throw new Error(`${board} is in a device view (${b.deviceView}) - switch it back to Default on the canvas, then place the frame`)
    type N = { frame: string; key?: string; x?: number; y?: number; w?: number; h?: number; [k: string]: unknown }
    const nodes: N[] = (Array.isArray(b.nodes) ? b.nodes : []).filter((n): n is N => !!n && typeof (n as N).frame === 'string')
    const all: unknown[] = Array.isArray(b.nodes) ? b.nodes : []
    const anchors = nodes.filter((n) => n.frame === anchor)
    if (!anchors.length) throw new Error(`${anchor} is not on ${board} - put it there first: npx marver boards pin ${board} ${anchor}`)
    if (anchors.length > 1) throw new Error(`${anchor} is on ${board} more than once - place ${frame} by hand on the canvas`)
    const mine = nodes.filter((n) => n.frame === frame)
    if (mine.length > 1) throw new Error(`${frame} is on ${board} more than once - move it by hand on the canvas`)
    const A = anchors[0], M = mine[0] as N | undefined
    const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
    const info = (id: string) => frames.find((f) => f.id === id)
    const sceneOf = (id: string) => info(id)?.scene ?? id.split('/')[0]
    const was = JSON.stringify(b)
    const size = (n: N) => { const d = sizeOf(info(n.frame), viewports, heights); return { w: num(n.w) ? n.w : d.w, h: num(n.h) ? n.h : d.h } }
    const laidOut = num(A.x) && num(A.y)
    const node: N = M ?? { frame }
    // placed beside a frame, it is in the layout again: no longer where `--at` held it (spec 40 10.16) - unless that frame
    // is itself held where `--at` put it: the board's layout (tidy, a recipe, the auto board) lays out every node but the
    // user-placed ones, so a laid-out neighbour of a held frame would leave it on the next tidy. It is held beside it
    // instead, and both stay where they are
    const held = A.placed === true && num(A.x) && num(A.y)
    if (held) node.placed = true
    else delete node.placed
    let shifted = 0
    if (laidOut) {
      const a = size(A)
      const f = M ? size(M) : sizeOf(info(frame), viewports, heights)
      const gap = Math.max(140, Math.max(a.w, f.w) * 0.12)
      // its row: every placed node beside the anchor (overlapping it top to bottom)
      const inRow = (n: N) => num(n.x) && num(n.y) && n.y < A.y! + a.h && n.y + size(n).h > A.y!
      const row = nodes.filter((n) => n !== M && inRow(n))
      // already the anchor's neighbour on that side, in its row: it stays where it is
      const there = !!M && inRow(M) && (() => {
        const order = [...row, M].sort((p, q) => p.x! - q.x!)
        return order.indexOf(M) === order.indexOf(A) + (rel === 'after' ? 1 : -1)
      })()
      if (!there) {
        const X = rel === 'after' ? A.x! + a.w + gap : A.x!
        const room = f.w + gap
        for (const n of row) if (rel === 'after' ? n.x! > A.x! : n.x! >= A.x!) { n.x = Math.round(n.x! + room); shifted++ }
        node.x = Math.round(X); node.y = Math.round(A.y!)
        // a content (Doc) node saves no size - the canvas measures it, as it saves one
        if (!M) { const fi = sizeOf(info(frame), viewports, heights); if (!fi.auto) { node.w = Math.round(f.w); node.h = Math.round(f.h) } }
      }
    }
    // next to the anchor in the list (the order the canvas lays a scene out in), and in the scene's recipe
    const rest = all.filter((n) => n !== M)
    rest.splice(rest.indexOf(A) + (rel === 'after' ? 1 : 0), 0, node)
    b.nodes = rest
    if (sceneOf(frame) === sceneOf(anchor)) placeInRecipe(b.layout, sceneOf(anchor), frame, anchor, rel)
    // a board the canvas lays out (itself, or when it opens one not laid out yet): its layout must keep it there
    const { composed, flow } = boardLayoutOf(b)
    if (!held && (composed || !laidOut)) {
      const placed = rest.filter((n): n is N => !!n && typeof (n as N).frame === 'string' && (n === node || n === A || (n as N).placed !== true))
      const tn = placed.map((n, i) => { const fi = info(n.frame); const s = size(n); return { key: String(i), frame: n.frame, scene: sceneOf(n.frame), group: fi?.variantGroup, variant: fi?.variant, w: s.w, h: s.h } })
      const at = new Map(tidy(tn, flow).map((p) => [p.key, p]))
      const pf = at.get(String(placed.indexOf(node))), pa = at.get(String(placed.indexOf(A)))
      const beside = !!pf && !!pa && pf.y === pa.y && (rel === 'after' ? pf.x > pa.x : pf.x < pa.x)
        && ![...at.values()].some((p) => p !== pf && p !== pa && p.y === pa.y && (p.x - pa.x) * (p.x - pf.x) < 0)
      if (!beside) {
        const how = composed ? `${board} lays its frames out itself` : `the canvas lays ${board} out when it opens it`
        if (sceneOf(frame) !== sceneOf(anchor)) throw new Error(`${how}, scene by scene - ${frame} (scene ${sceneOf(frame)}) cannot stay ${rel} ${anchor} (scene ${sceneOf(anchor)}): make the frame in ${sceneOf(anchor)}/ and place that, or place it by hand on the canvas`)
        throw new Error(`${how}, and its layout keeps ${sceneOf(anchor)} in an order of its own (a variant group, or the scene's recipe) - ${frame} cannot stay ${rel} ${anchor}: place it by hand on the canvas`)
      }
    }
    const base = { board, frame, anchor, rel, ...(held ? { held: true } : {}) }
    if (JSON.stringify(b) === was) return { ...base, already: true, added: false, shifted: 0, laidOut }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(b, null, 2) + '\n', { flag: 'wx' })
    // a writer that does not take the lock (git, an editor) wrote it meanwhile: never overwritten
    if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while placing - try again`) }
    renameSync(tmp, file)
    return { ...base, added: !M, shifted, laidOut }
  })
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}

// ---- boards place / pin --at (spec 40 10.16): a frame at a point of the canvas ----------------------------------------

export interface PlacedAt { board: string; at: { x: number; y: number }
  frames: { frame: string; x: number; y: number; added: boolean }[]
  /** every node already where it was asked to be: nothing written */
  already: boolean }

/** `x,y` (world px; what a Target click on the empty canvas copies) to a point, rounded - or why not. */
export function parseAt(raw: unknown): { x: number; y: number } {
  const m = typeof raw === 'string' ? /^\s*\(?\s*(-?\d+(?:\.\d+)?)\s*[, ]\s*(-?\d+(?:\.\d+)?)\s*\)?\s*$/.exec(raw) : null
  const x = m ? Number(m[1]) : NaN, y = m ? Number(m[2]) : NaN
  if (!Number.isFinite(x) || !Number.isFinite(y) || Math.abs(x) > 1e7 || Math.abs(y) > 1e7) throw new Error(`--at takes a canvas point as x,y (world px, as a Target click copies it) - "${String(raw)}" is not one`)
  return { x: Math.round(x), y: Math.round(y) }
}

/** `boards place <board> <frame> --at x,y` and `boards pin <board> <frames...> --at x,y` (spec 40 10.16): the first
 *  frame's node goes with its top-left at world (x, y), each next one to the right of the one before with the board's
 *  gap. A frame already on the board is moved (refused when it is there more than once), else a node is added (a
 *  content (Doc) node with no size, as the canvas saves it). Each node is marked user-placed (`placed: true`): tidy, a
 *  scene recipe and the auto board keep it where it was put, in every device view (its coordinates are the node's; a
 *  device view's free-form snapshot moves with it). Under the board's write lock, over the file as read; asked again
 *  once it is there, nothing is written. */
export function placeFramesAt(root: string, board: string, frames: readonly string[], at: { x: number; y: number },
  infos: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {}): PlacedAt {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  if (!frames.length) throw new Error('name the frames to place')
  if (new Set(frames).size !== frames.length) throw new Error('name each frame once')
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - make it first (npx marver boards new ${board})`)
  const out = withFileLock(boardLock(dir, board), 5_000, () => {
    const content = readFileSync(file, 'utf8')
    const { json, error } = parseBoard(content)
    if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
    const b = json as { nodes?: unknown; baseLayout?: unknown }
    type N = { frame: string; key?: string; x?: number; y?: number; w?: number; h?: number; placed?: boolean; [k: string]: unknown }
    const all: unknown[] = Array.isArray(b.nodes) ? [...b.nodes] : []
    const nodes = all.filter((n): n is N => !!n && typeof (n as N).frame === 'string')
    const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
    const info = (id: string) => infos.find((f) => f.id === id)
    const was = JSON.stringify(b)
    const base = b.baseLayout && typeof b.baseLayout === 'object' && !Array.isArray(b.baseLayout) ? b.baseLayout as Record<string, { x?: number; y?: number }> : null
    const done: PlacedAt['frames'] = []
    let x = at.x, prevW = 0
    for (const frame of frames) {
      const mine = nodes.filter((n) => n.frame === frame)
      if (mine.length > 1) throw new Error(`${frame} is on ${board} more than once - move it by hand on the canvas`)
      const d = sizeOf(info(frame), viewports, heights)
      const M = mine[0]
      const w = M && num(M.w) ? M.w : d.w
      // the next frame to the right of the one before, with the board's gap (boards place's own)
      if (done.length) x = Math.round(x + prevW + Math.max(140, Math.max(prevW, w) * 0.12))
      const node: N = M ?? { frame }
      node.x = x; node.y = at.y; node.placed = true
      if (!M) {
        if (!d.auto) { node.w = Math.round(d.w); node.h = Math.round(d.h) }
        all.push(node); nodes.push(node)
      }
      // a device view's free-form snapshot holds the node too: Default puts it back at the same point
      if (M && base && typeof M.key === 'string' && base[M.key] && typeof base[M.key] === 'object') { base[M.key].x = x; base[M.key].y = at.y }
      done.push({ frame, x, y: at.y, added: !M })
      prevW = w
    }
    b.nodes = all
    if (JSON.stringify(b) === was) return { board, at, frames: done, already: true }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(b, null, 2) + '\n', { flag: 'wx' })
    // a writer that does not take the lock (git, an editor) wrote it meanwhile: never overwritten
    if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while placing - try again`) }
    renameSync(tmp, file)
    return { board, at, frames: done, already: false }
  })
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}
