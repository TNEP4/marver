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
import { atomNodes, dropAtoms, parseLayout, tidy, type BoardLayout } from '../client/shell/tidy.ts'   // pure: the canvas's own layout
import { boardNodeKeys, boardRev, composedBoard, frameSize, insertBand, layoutBoard, NODE_HEADER, nodeSize, noteColumnKey, hostsSceneNote, noteReserve, parkNode, sceneNoteHost, type GeoFrame, type GeoInput, type GeoNode } from '../shared/board-geometry.ts'
import { readArranged, readTidied, type Tidied } from '../shared/layout-fields.ts'
import type { GeoCtx } from './board-geometry.ts'   // a type only: the loader imports this module
import { appendEvents, readLog, replay, type CommentEvent } from './comments.ts'
import { offId } from './jam/types.ts'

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
export interface BoardFields { order?: number; folder?: string; title?: string; description?: string; type?: string; capability?: string; status?: string; reason?: string
  /** spec 45: the orchestrator's last `boards tidy` */
  tidied?: Tidied }
export function boardFields(json: unknown, validName: (n: unknown) => n is string): BoardFields {
  const o = json as { order?: unknown; folder?: unknown; title?: unknown; description?: unknown; type?: unknown; capability?: unknown; status?: unknown; reason?: unknown; tidied?: unknown } | null
  const title = readTitle(o?.title)
  const description = readDescription(o?.description)
  const type = readType(o?.type), capability = readCapability(o?.capability), status = readStatusWord(o?.status), reason = readReason(o?.reason)
  const tidied = readTidied(o?.tidied)
  return {
    ...(typeof o?.order === 'number' && Number.isFinite(o.order) ? { order: o.order } : {}),
    ...(validName(o?.folder) ? { folder: o.folder } : {}),
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(type ? { type } : {}),
    ...(capability ? { capability } : {}),
    ...(status ? { status } : {}),
    ...(reason ? { reason } : {}),
    ...(tidied ? { tidied } : {}),
  }
}

/** The fields a board's file owns that the shell's save shape never carries: an autosave keeps
 *  each one from disk when the incoming board omits it (spec 20 - the fields survive every write). `tidied` (spec 45) is
 *  the orchestrator's last `boards tidy`; `arranged` is the page's own and deliberately not here, so a page save without
 *  it clears it. */
export const AUTHOR_FIELDS = ['order', 'folder', 'title', 'description', 'type', 'capability', 'status', 'reason', 'tidied'] as const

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

/** What write-time placement reads (spec 45 Part 1): the loader's shared context (board-geometry.ts `geoContext`) - the
 *  frames and scenes as the manifest lists them, the config's viewports, the committed Doc heights and the measured note
 *  heights. A writer is handed it only while Live Jam's layout is on (layout-state.ts `layoutOn`); without it every
 *  writer here writes as 0.44 did. */
export type PlaceGeo = Pick<GeoCtx, 'frames' | 'scenes' | 'viewports' | 'heights' | 'noteHeights'>

const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A board's JSON as the shared geometry reads it (spec 45 L13): its nodes keyed as the page keys them, each note column's
 *  measured height (design/.local/note-heights.json, by `noteColumnKey`, the scene's note on the node that hosts it where
 *  the file has it now), and the recipe - the file's, or `layout` in its place. `nodes[i]` of the input is
 *  `json.nodes[index[i]]`. The one reading for the loader (board-geometry.ts `readGeoBoard`) and the writers here. */
export function geoInputOf(geo: PlaceGeo, board: string, b: Record<string, unknown>, layout: unknown = b.layout): { input: GeoInput; index: number[] } {
  const raw: unknown[] = Array.isArray(b.nodes) ? b.nodes : []
  const keys = boardNodeKeys(board, raw)
  const index: number[] = []
  raw.forEach((n, i) => { if (n && typeof (n as { frame?: unknown }).frame === 'string') index.push(i) })
  const nodes: GeoNode[] = index.map((i, k) => {
    const n = raw[i] as Record<string, unknown>
    return {
      key: keys[k], frame: n.frame as string,
      ...(isNum(n.x) ? { x: n.x } : {}), ...(isNum(n.y) ? { y: n.y } : {}),
      ...(isNum(n.w) ? { w: n.w } : {}), ...(isNum(n.h) ? { h: n.h } : {}),
      ...(typeof n.sizeMode === 'string' ? { sizeMode: n.sizeMode } : {}),
      ...(n.placed === true ? { placed: true } : {}),
    }
  })
  const byId = new Map(geo.frames.map((f) => [f.id, f]))
  const at = nodes.map((n) => ({ key: n.key, frame: n.frame, x: n.x ?? 0, y: n.y ?? 0, missing: !byId.has(n.frame) }))
  const hostOf = new Map<string, string>()
  for (const s of geo.scenes) {
    if (!s.note) continue
    const h = sceneNoteHost(at, (id) => byId.get(id)?.scene, s.name)
    if (h) hostOf.set(h, s.note)
  }
  const noteH = (key: string, frame: string) => geo.noteHeights[noteColumnKey(frame, byId.get(frame)?.note, hostOf.get(key))] ?? 0
  const input: GeoInput = {
    nodes, frames: geo.frames, scenes: geo.scenes, viewports: geo.viewports, heights: geo.heights, noteH,
    layout, ...(b.sceneRows !== undefined ? { sceneRows: b.sceneRows } : {}), ...(b.auto === true ? { auto: true } : {}),
  }
  return { input, index }
}

/** What `boards pin` did: the frames it added, the ones the board already showed, and what it could not do about the
 *  board's recipe (spec 45: a recipe with rows and columns together gets no band - said, never guessed). */
export interface Pinned { added: string[]; already: string[]; findings?: string[] }

/** `boards pin`: append frames to a board as nodes. A frame the board already shows is skipped (every frame, on an `auto`
 *  board). Never creates a board; a malformed one is the human's to fix. With `geo` (Live Jam's layout on, spec 45 Part
 *  1) every new node is written with a size and a position, never without: on a board the canvas lays out itself, a
 *  scene new to the board gets a band of its own on the board's axis, a frame of a scene with its own recipe joins the
 *  end of it, and each node goes to its slot in the board's layout - or, where that slot holds a card already (a held
 *  one, a board that drifted), on from it to the first free place (Codex r4-4); on a board arranged by hand, or in a
 *  device view, nothing but the node changes, and it is parked where it overlaps no card. Without `geo` the node has no
 *  position and the canvas lays it out, as 0.44 did. */
export function pinFrames(root: string, board: string, frames: readonly string[], live: readonly string[], geo?: PlaceGeo): Pinned {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - make it first (npx marver boards new ${board})`)
  const out = withFileLock(boardLock(dir, board), 5_000, () => pinLocked(file, board, frames, live, geo))
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}
function pinLocked(file: string, board: string, frames: readonly string[], live: readonly string[], geo?: PlaceGeo): Pinned {
  const content = readFileSync(file, 'utf8')
  const { json, error } = parseBoard(content)
  if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
  const shown = new Set(framesOn(json, live))
  const already = frames.filter((f) => shown.has(f))
  const added = [...new Set(frames.filter((f) => !shown.has(f)))]
  if (!added.length) return { added, already }
  const obj = json as Record<string, unknown>
  const had: unknown[] = Array.isArray(obj.nodes) ? obj.nodes : []
  obj.nodes = [...had, ...added.map((frame) => ({ frame }))]
  const findings = geo ? arrangePinned(geo, board, obj, had.length) : []
  // a temp file renamed over the board, and only over the file as read: a write that landed
  // meanwhile (the shell's autosave, another agent) is never overwritten
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n', { flag: 'wx' })
  if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while pinning - try again`) }
  renameSync(tmp, file)
  return { added, already, ...(findings.length ? { findings } : {}) }
}

/** Spec 45 Part 1, for `boards pin`: the nodes from `from` on are the new ones (frames only). Edits `b` - its recipe and
 *  the new nodes' sizes and positions; no other node moves. Returns what it could not do about the recipe. */
function arrangePinned(geo: PlaceGeo, board: string, b: Record<string, unknown>, from: number): string[] {
  const byId = new Map(geo.frames.map((f) => [f.id, f]))
  const sceneOf = (id: string) => byId.get(id)?.scene ?? id.split('/')[0]
  const all = b.nodes as Record<string, unknown>[]
  const findings: string[] = []
  // the canvas lays it out itself, and Marver may: a recipe, scene rows or the auto board, not arranged by the owner,
  // not in a device view (its positions are that view's)
  const composed = composedBoard(b) && !readArranged(b.arranged) && typeof b.deviceView !== 'string'
  if (composed) {
    const before = new Set(all.slice(0, from).filter((n) => !!n && typeof n.frame === 'string').map((n) => sceneOf(n.frame as string)))
    for (const scene of new Set(all.slice(from).map((n) => sceneOf(n.frame as string)))) {
      if (before.has(scene)) continue
      const r = insertBand(b.layout, b.sceneRows, scene)
      if (r.layout !== undefined) b.layout = r.layout
      if (r.sceneRows !== undefined) b.sceneRows = r.sceneRows
      if (r.finding) findings.push(r.finding)
    }
    for (const n of all.slice(from)) {
      const frame = n.frame as string, scene = sceneOf(frame), group = byId.get(frame)?.variantGroup
      joinSceneRecipe(b.layout, scene, frame, group, (atom) => !!group && byId.get(`${scene}/${atom}`)?.variantGroup === group && `${scene}/${atom}` !== frame)
    }
  }
  const { input, index } = geoInputOf(geo, board, b)
  const slots = composed ? layoutBoard(input).positions : null
  const groupOf = (f: string) => byId.get(f)?.variantGroup
  // every card already on the board, sized as the canvas sizes it; each new node joins them once it has its place
  const cards = input.nodes.flatMap((n, i) => (index[i] < from && isNum(n.x) && isNum(n.y)
    ? [{ frame: n.frame, x: n.x, y: n.y, ...nodeSize(n, byId.get(n.frame), geo.viewports, geo.heights) }] : []))
  input.nodes.forEach((n, i) => {
    if (index[i] < from) return
    const node = all[index[i]]
    const f: GeoFrame = byId.get(n.frame) ?? { id: n.frame, scene: sceneOf(n.frame) }
    const size = frameSize(f, geo.viewports, geo.heights)
    const p = parkNode(cards, f, size, groupOf, slots?.get(n.key), hostsSceneNote(cards, f, geo.scenes, (id) => byId.get(id)?.scene))   // a frame gone from disk hosts nothing: the page skips it (Codex code r3)
    node.x = p.x; node.y = p.y
    // a content (Doc) node saves no size - the canvas measures it, as it saves one
    if (!size.auto) { node.w = Math.round(size.w); node.h = Math.round(size.h) }
    cards.push({ frame: n.frame, x: p.x, y: p.y, w: size.w, h: size.h })
  })
  return findings
}

/** A frame pinned to a scene with its own recipe (`layout.scenes[scene]`, rows or columns) joins it (spec 45 Part 1):
 *  right after the last variant of its group the recipe names (`sibling`: is this atom one), else at the end of its
 *  last lane. Nothing when the recipe names the frame or its group already, or has no lane to join. Edits `layout` in
 *  place. */
function joinSceneRecipe(layout: unknown, scene: string, frame: string, group: string | undefined, sibling: (atom: unknown) => boolean): void {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return
  const scenes = (layout as { scenes?: unknown }).scenes
  const flow = scenes && typeof scenes === 'object' && !Array.isArray(scenes) ? (scenes as Record<string, unknown>)[scene] as Record<string, unknown> | undefined : undefined
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) return
  const axis = Array.isArray(flow.rows) && !Array.isArray(flow.columns) ? 'rows' : Array.isArray(flow.columns) && !Array.isArray(flow.rows) ? 'columns' : null
  if (!axis) return
  const rel = (id: string) => (id.startsWith(`${scene}/`) ? id.slice(scene.length + 1) : id)
  const name = rel(frame), g = group ? rel(group) : undefined
  const lanes = (flow[axis] as unknown[]).filter((e): e is unknown[] => Array.isArray(e))
  if (lanes.some((l) => l.includes(name) || (g !== undefined && l.includes(g)))) return
  // a sibling of its variant group the recipe names one by one: right after the last of them
  const home = lanes.filter((l) => l.some(sibling)).at(-1)
  if (home) { let i = home.length - 1; while (!sibling(home[i])) i--; home.splice(i + 1, 0, name); return }
  const last = lanes.at(-1)
  if (last) last.push(name)
}

// ---- boards place (F1): a frame next to another, through Marver ----------------------------------------

/** A frame as `boards place` sizes and lays it out: the manifest's entry (what the canvas does it from). */
export interface PlaceFrameInfo { id: string; scene?: string; variantGroup?: string; variant?: string; slide?: boolean; viewport?: string; contentWidth?: number
  /** 'draw': a drawing (spec 38), sized by its file's header (`size`), never by a viewport */
  kind?: string; size?: { w: number; h: number }
  /** its sticky note (spec 18) - read only while Live Jam's layout is on (spec 45: the gap leaves room for it) */
  note?: string }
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
  held?: boolean
  /** spec 45: frames below its band moved down to make room for its note */
  pushed?: number }

/** What `boards place` reads about notes while Live Jam's layout is on (spec 45 Part 1): every scene with its note, and
 *  the note column heights the page measured (design/.local/note-heights.json, by `noteColumnKey`). */
export interface PlaceNotes { scenes: readonly { name: string; note?: string }[]; noteHeights: Readonly<Record<string, number>> }

/** The note column in front of a frame's node at `at` (spec 18, as the canvas draws it): `w` the room it takes - its
 *  own note, and its scene's when it shows it (the scene's first node in reading order: no other node of the scene
 *  above it or left of it in its row) - and `col` how far down from the node's top the column runs, as the page
 *  measured it (0: not measured, and it counts as its card). */
function noteRoom(notes: PlaceNotes, nodes: readonly { frame: string; x?: number; y?: number }[], self: object | null, frame: string,
  at: { x: number; y: number }, info: (id: string) => PlaceFrameInfo | undefined, sceneOf: (id: string) => string): { w: number; col: number } {
  const scene = sceneOf(frame)
  const sceneNote = notes.scenes.find((s) => s.name === scene)?.note
  const hosts = !!sceneNote && !nodes.some((o) => o !== self && o.frame !== frame && !!info(o.frame) && sceneOf(o.frame) === scene
    && isNum(o.x) && isNum(o.y) && (o.y < at.y || (o.y === at.y && o.x < at.x)))
  const own = info(frame)?.note
  const w = noteReserve(!!own, hosts)
  return { w, col: w ? notes.noteHeights[noteColumnKey(frame, own, hosts ? sceneNote : undefined)] ?? 0 : 0 }
}

/** A frame's size on the canvas when its node does not say: the one rule (shared/board-geometry.ts frameSize) the
 *  shell's defaultSize, the deck PDF and `boards pin`/`place` all read. */
const sizeOf = (f: PlaceFrameInfo | undefined, viewports: Record<string, { width: number; height: number }>, heights: Record<string, number>): { w: number; h: number; auto: boolean } =>
  frameSize(f, viewports, heights)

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
 *  there - or its variant group's, when the recipe names the group - out of wherever it was (with the spacer that led
 *  into it, as the canvas drops a name it cannot show). An anchor the recipe does not name leaves the frame unnamed too:
 *  both follow the recipe in list order; a frame whose group the recipe names stays in its group (spec 46). `groupOf`:
 *  a frame's variant group, only when no frame has that name. */
function placeInRecipe(layout: unknown, scene: string, frame: string, anchor: string, rel: 'after' | 'before', groupOf: (id: string) => string | undefined): void {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) return
  const scenes = (layout as { scenes?: unknown }).scenes
  const flow = scenes && typeof scenes === 'object' && !Array.isArray(scenes) ? (scenes as Record<string, unknown>)[scene] as Record<string, unknown> | undefined : undefined
  if (!flow || typeof flow !== 'object' || Array.isArray(flow)) return
  // rows AND columns: the canvas lays the scene out in list order (its one default lane)
  const axis = Array.isArray(flow.rows) && !Array.isArray(flow.columns) ? 'rows' : Array.isArray(flow.columns) && !Array.isArray(flow.rows) ? 'columns' : null
  if (!axis) return
  const name = (id: string) => (id.startsWith(`${scene}/`) ? id.slice(scene.length + 1) : id)
  const f = name(frame), fg = groupOf(frame), ag = groupOf(anchor)
  const isLane = (e: unknown): e is unknown[] => Array.isArray(e)
  if (fg && (flow[axis] as unknown[]).some((e) => isLane(e) && e.includes(name(fg)))) return
  // out of its lane, with the spacer that led into it - and a lane it was alone in goes too
  const kept = dropAtoms(flow[axis] as unknown[], (x) => x === f)
  const home = kept.find((e): e is unknown[] => isLane(e) && e.includes(name(anchor)))
  const a = home ? name(anchor) : ag ? name(ag) : undefined
  const lane = home ?? (a === undefined ? undefined : kept.find((e): e is unknown[] => isLane(e) && e.includes(a)))
  if (lane) lane.splice(lane.indexOf(a) + (rel === 'after' ? 1 : 0), 0, f)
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
  frames: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {},
  notes?: PlaceNotes): Placed {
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
    const b = json as Record<string, unknown>
    const r = placeOn(b, board, frame, rel, anchor, frames, viewports, heights, notes)
    if (r.already) return r
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(b, null, 2) + '\n', { flag: 'wx' })
    // a writer that does not take the lock (git, an editor) wrote it meanwhile: never overwritten
    if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while placing - try again`) }
    renameSync(tmp, file)
    return r
  })
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}

/** `boards place`'s placement on a board as read (`placeFrame`, and `putBack`'s dry run on a copy): edits it, or says why
 *  not; `already` when nothing changed. */
function placeOn(json: Record<string, unknown>, board: string, frame: string, rel: 'after' | 'before', anchor: string,
  frames: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }>, heights: Record<string, number>,
  notes?: PlaceNotes): Placed {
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
  let shifted = 0, pushed = 0
  if (laidOut) {
    const a = size(A)
    const f = M ? size(M) : sizeOf(info(frame), viewports, heights)
    const gap = Math.max(140, Math.max(a.w, f.w) * 0.12)
    // spec 45 (Live Jam's layout on): the canvas tidy's gap - room for the note in front of the frame on the right, its
    // own and the scene's when it shows it (shared/board-geometry.ts laneGap, with the nodes' own widths)
    const room4 = (n: N | null, id: string, at: { x: number; y: number }) => (notes ? noteRoom(notes, nodes, n, id, at, info, sceneOf) : { w: 0, col: 0 })
    // its row: every placed node beside the anchor (overlapping it top to bottom)
    const inRow = (n: N) => num(n.x) && num(n.y) && n.y < A.y! + a.h && n.y + size(n).h > A.y!
    const row = nodes.filter((n) => n !== M && inRow(n))
    // already the anchor's neighbour on that side, in its row: it stays where it is
    const there = !!M && inRow(M) && (() => {
      const order = [...row, M].sort((p, q) => p.x! - q.x!)
      return order.indexOf(M) === order.indexOf(A) + (rel === 'after' ? 1 : -1)
    })()
    if (!there) {
      let X: number, room: number
      if (rel === 'after') {
        const rf = room4(M ?? null, frame, { x: A.x! + a.w + gap, y: A.y! }).w
        X = A.x! + a.w + gap + rf; room = f.w + gap + rf
      } else {
        // before: the frame takes the anchor's slot, its own note where the anchor's was; the anchor follows it, with
        // the room its note needs once the frame shows the scene's note in its place
        const ra = room4(A, A.frame, { x: A.x!, y: A.y! }).w
        const rf = room4(M ?? null, frame, { x: A.x! - ra, y: A.y! }).w
        X = A.x! - ra + rf
        const raAfter = notes && sceneOf(frame) === sceneOf(A.frame) ? noteReserve(!!info(A.frame)?.note, false) : ra
        room = X + f.w + gap + raAfter - A.x!
      }
      const from = A.x!   // before the loop moves the anchor itself (`before`): the frames after it move too
      for (const n of row) if (rel === 'after' ? n.x! > from : n.x! >= from) { n.x = Math.round(n.x! + room); shifted++ }
      node.x = Math.round(X); node.y = Math.round(A.y!)
      // a content (Doc) node saves no size - the canvas measures it, as it saves one
      if (!M) { const fi = sizeOf(info(frame), viewports, heights); if (!fi.auto) { node.w = Math.round(f.w); node.h = Math.round(f.h) } }
      // spec 45: its note column (measured, else its card) taller than its band - every band below moves down by the
      // difference, so the note never runs into the next band (the page's roomForNotes then has nothing to do)
      if (notes) {
        const now = M ? nodes : [...nodes, node]
        const card = (n: N) => n.y! + size(n).h + NODE_HEADER
        const ext = (n: N) => Math.max(card(n), n.y! + noteRoom(notes, now, n, n.frame, { x: n.x!, y: n.y! }, info, sceneOf).col)
        const band = [A, ...row].filter((n, i, l) => n !== node && l.indexOf(n) === i)
        const bottom = Math.max(...band.map(ext))
        const mine = Math.max(node.y! + f.h + NODE_HEADER, node.y! + noteRoom(notes, now, node, frame, { x: node.x!, y: node.y! }, info, sceneOf).col)
        if (mine > bottom) {
          const by = Math.round(mine - bottom)
          for (const n of nodes) if (n !== node && !band.includes(n) && num(n.x) && num(n.y) && n.y > A.y! && !inRow(n)) { n.y = n.y + by; pushed++ }
        }
      }
    }
  }
  // next to the anchor in the list (the order the canvas lays a scene out in), and in the scene's recipe
  const rest = all.filter((n) => n !== M)
  rest.splice(rest.indexOf(A) + (rel === 'after' ? 1 : 0), 0, node)
  b.nodes = rest
  // a recipe's name for a variant group is the group's only while no node it lays out is a frame of that name, as tidy
  // reads it (`atomNodes`: a group named as its original, `of: 'checkout/cart'` on checkout/cart itself, names the frame)
  const groupOf = (id: string) => {
    const g = info(id)?.variantGroup, s = sceneOf(id)
    return g && !atomNodes(nodes.filter((n) => n.placed !== true), s, g.startsWith(`${s}/`) ? g.slice(s.length + 1) : g).frames.length ? g : undefined
  }
  if (sceneOf(frame) === sceneOf(anchor)) placeInRecipe(b.layout, sceneOf(anchor), frame, anchor, rel, groupOf)
  // spec 46: a frame whose scene is no longer on a board laid out in rows (taken off it: what `boards unpin` prints to
  // put it back) brings its scene back into the anchor's lane, beside the anchor's scene
  else if (!nodes.some((n) => n !== M && sceneOf(n.frame) === sceneOf(frame))) {
    const lanes = rowLanes(b)
    const lane = lanes && !lanes.some((l) => l.includes(sceneOf(frame))) ? lanes.find((l) => l.includes(sceneOf(anchor))) : undefined
    if (lane) lane.splice(lane.indexOf(sceneOf(anchor)) + (rel === 'after' ? 1 : 0), 0, sceneOf(frame))
  }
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
  const base = { board, frame, anchor, rel, ...(held ? { held: true } : {}), ...(pushed ? { pushed } : {}) }
  if (JSON.stringify(b) === was) return { ...base, already: true, added: false, shifted: 0, laidOut }
  return { ...base, added: !M, shifted, laidOut }
}

/** A board's own lanes when it is laid out in rows - its recipe's `rows`, else its legacy scene rows - or null. */
function rowLanes(b: { layout?: unknown; sceneRows?: unknown }): unknown[][] | null {
  const l = b.layout && typeof b.layout === 'object' && !Array.isArray(b.layout) ? b.layout as Record<string, unknown> : null
  const lanes = l ? (Array.isArray(l.rows) && !Array.isArray(l.columns) ? l.rows : null) : Array.isArray(b.sceneRows) ? b.sceneRows : null
  return lanes ? lanes.filter((e): e is unknown[] => Array.isArray(e)) : null
}

/** A name in a printed command, as a shell reads it: quoted only when it must be (`s/my page`). */
export const shellWord = (s: string): string => (/^[\w./][\w./@%+:,-]*$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`)

/** Spec 46: the commands that put frames taken off a board back where they were, in the order to run them - read on the
 *  board as it was before (`was`) and checked on the board as it is now (`now`). On a board the canvas lays out itself,
 *  each frame goes beside a neighbour it had in its row (`boards place --after|--before`, one already back counts), and
 *  only when place's own check, run on a copy, keeps it there; a frame held where it was put, or on a board laid out by
 *  hand, goes back to its point (`boards pin --at`). Any other is pinned, and comes back at the end. A frame no
 *  longer on disk is not named. A spacer that left with a frame, a node's key and a scene recipe that went with its
 *  scene do not come back: "put back", never "undo". */
export function putBack(board: string, was: unknown, now: unknown, removed: readonly string[], frames: readonly PlaceFrameInfo[],
  viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {}): string[] {
  const obj = (v: unknown) => (v && typeof v === 'object' && !Array.isArray(v) ? v : {}) as Record<string, unknown>
  const b = obj(was)
  const info = (id: string) => frames.find((f) => f.id === id)
  const sceneOf = (id: string) => info(id)?.scene ?? id.split('/')[0]
  const nodes = frameNodes(b).filter((n) => !!info(n.frame))
  const gone = new Set(removed)
  const { composed, flow } = boardLayoutOf(b)
  const byHand = !composed || readArranged(b.arranged)
  const cmd = `npx marver boards`
  const lines: string[] = [], rest: string[] = []
  for (const n of nodes) {
    if (!gone.has(n.frame) || !(byHand || n.placed === true)) continue
    if (isNum(n.x) && isNum(n.y)) lines.push(`${cmd} pin ${board} ${shellWord(n.frame)} --at ${n.x},${n.y}`)
    else rest.push(n.frame)
  }
  if (!byHand) {
    const laid = nodes.filter((n) => n.placed !== true)
    const tn = laid.map((n, i) => {
      const fi = info(n.frame), d = sizeOf(fi, viewports, heights)
      return { key: String(i), frame: n.frame, scene: sceneOf(n.frame), group: fi?.variantGroup, variant: fi?.variant, w: isNum(n.w) ? n.w : d.w, h: isNum(n.h) ? n.h : d.h }
    })
    // its rows as the canvas lays it out: the frames at one height, left to right
    const rows = new Map<number, { frame: string; x: number }[]>()
    for (const p of tidy(tn, flow)) rows.set(p.y, [...rows.get(p.y) ?? [], { frame: laid[Number(p.key)].frame, x: p.x }])
    // each line placed on a copy of the board as it is now, as `boards place` places it: a line it would refuse, or
    // whose frame its layout would not keep there, is never printed
    let sim = structuredClone(obj(now))
    // the held frames the `--at` lines above put back first
    sim.nodes = [...frameNodes(sim), ...nodes.filter((n) => gone.has(n.frame) && n.placed === true && isNum(n.x) && isNum(n.y))]
    const tryPlace = (f: string, rel: 'after' | 'before', anchor: string): boolean => {
      const t = structuredClone(sim)
      try { placeOn(t, board, f, rel, anchor, frames, viewports, heights) } catch { return false }
      sim = t
      lines.push(`${cmd} place ${board} ${shellWord(f)} --${rel} ${shellWord(anchor)}`)
      return true
    }
    for (const y of [...rows.keys()].sort((p, q) => p - q)) {
      const row = rows.get(y)!.sort((p, q) => p.x - q.x).map((r) => r.frame)
      const back = row.map((f) => !gone.has(f))
      for (let more = true; more;) {
        more = false
        row.forEach((f, i) => {
          if (back[i]) return
          if ((i > 0 && back[i - 1] && tryPlace(f, 'after', row[i - 1])) || (i + 1 < row.length && back[i + 1] && tryPlace(f, 'before', row[i + 1]))) back[i] = more = true
        })
      }
      rest.push(...row.filter((_, i) => !back[i]))
    }
  }
  for (const f of rest) lines.push(`${cmd} pin ${board} ${shellWord(f)}`)
  return lines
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
  infos: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {},
  run?: { many: boolean }): PlacedAt {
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
    // spec 45 L3: a run never holds a frame on a board that lays itself out (checked again here, on the file as read)
    if (run) { const why = runAtRefusal(board, b, frames, at, infos, viewports, heights, run.many); if (why) throw new Error(why) }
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

// ---- spec 45: a run's --at, and boards free --------------------------------------------------------------------------

/** Why a Live Jam run's `--at` is refused on this board (spec 45 L3), or null: a board the canvas lays out itself (a
 *  recipe, scene rows, the auto board) is never one a run holds frames on - an `--at` there froze rows (audit D1). An
 *  arranged one is laid out by hand now (L8), as a hand board is: an `--at` there is allowed. The words name the frame
 *  nearest the point, for `--after`. The owner's `--at` is never asked. */
export function runAtRefusal(board: string, b: unknown, frames: readonly string[], at: { x: number; y: number },
  infos: readonly PlaceFrameInfo[], viewports: Record<string, { width: number; height: number }> = {}, heights: Record<string, number> = {}, many = false): string | null {
  if (!b || typeof b !== 'object' || Array.isArray(b) || !composedBoard(b as Record<string, unknown>)) return null
  if (readArranged((b as { arranged?: unknown }).arranged)) return null
  const nodes = (Array.isArray((b as { nodes?: unknown }).nodes) ? (b as { nodes: unknown[] }).nodes : [])
    .filter((n): n is { frame: string; x: number; y: number; w?: unknown; h?: unknown } => !!n && typeof (n as { frame?: unknown }).frame === 'string'
      && isNum((n as { x?: unknown }).x) && isNum((n as { y?: unknown }).y) && !frames.includes((n as { frame: string }).frame))
  // the distance from the point to each card (0 inside it); the first of equals
  let nearest: string | null = null, best = Infinity
  for (const n of nodes) {
    const d = sizeOf(infos.find((f) => f.id === n.frame), viewports, heights)
    const w = isNum(n.w) ? n.w : d.w, h = isNum(n.h) ? n.h : d.h
    const dx = Math.max(n.x - at.x, 0, at.x - (n.x + w)), dy = Math.max(n.y - at.y, 0, at.y - (n.y + h + NODE_HEADER))
    const dist = Math.hypot(dx, dy)
    if (dist < best) { best = dist; nearest = n.frame }
  }
  const pin = `npx marver boards pin ${board} ${frames.join(' ')}`
  if (!nearest) return `${board} lays its frames out itself - use \`${pin}\` without --at, and the board gives each frame its place`
  return `${board} lays its frames out itself - use \`npx marver boards place ${board} ${frames[0]} --after ${nearest}\``
    + (many && frames.length > 1 ? ` (then each next frame --after the one before), or \`${pin}\` without --at` : '')
}

/** What `boards free` did: the frames no longer held, and the scenes that got a band of their own in the board's recipe. */
export interface Freed { board: string; freed: string[]; bands: string[]; findings?: string[] }

/** `boards free <board> [scene]` (spec 45 Part 1): the frames `--at` held where they were dropped (`placed`) - all of
 *  them, or a scene's - go back to the board's layout. Each freed scene the board's recipe does not name gets a band of
 *  its own on the board's axis, in the order the held frames stood top to bottom (shared/board-geometry.ts insertBand).
 *  Nothing moves now: the next tidy lays them out. Under the board's write lock, over the file as read; nothing held,
 *  nothing written. Refused in a device view, as place is. */
export function freeFrames(root: string, board: string, scene?: string): Freed {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - make it first (npx marver boards new ${board})`)
  const out = withFileLock(boardLock(dir, board), 5_000, (): Freed => {
    const content = readFileSync(file, 'utf8')
    const { json, error } = parseBoard(content)
    if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
    const b = json as Record<string, unknown>
    if (typeof b.deviceView === 'string') throw new Error(`${board} is in a device view (${b.deviceView}) - switch it back to Default on the canvas, then free the frames`)
    const sceneOf = (id: string) => id.split('/')[0]
    type N = { frame: string; x?: unknown; y?: unknown; placed?: unknown }
    const held = (Array.isArray(b.nodes) ? b.nodes : []).filter((n): n is N => !!n && typeof (n as N).frame === 'string'
      && (n as N).placed === true && (scene === undefined || sceneOf((n as N).frame) === scene))
    if (!held.length) return { board, freed: [], bands: [] }
    // the freed scenes top to bottom: where each one's highest held frame stood
    const top = new Map<string, { y: number; x: number }>()
    for (const n of held) {
      const y = isNum(n.y) ? n.y : Infinity, x = isNum(n.x) ? n.x : Infinity, s = sceneOf(n.frame), t = top.get(s)
      if (!t || y < t.y || (y === t.y && x < t.x)) top.set(s, { y, x })
    }
    const scenes = [...top.keys()].sort((p, q) => top.get(p)!.y - top.get(q)!.y || top.get(p)!.x - top.get(q)!.x)
    const bands: string[] = [], findings: string[] = []
    for (const n of held) delete n.placed
    for (const s of scenes) {
      const r = insertBand(b.layout, b.sceneRows, s)
      if (r.layout !== undefined) b.layout = r.layout
      if (r.sceneRows !== undefined) b.sceneRows = r.sceneRows
      if (r.layout !== undefined || r.sceneRows !== undefined) bands.push(s)
      if (r.finding) findings.push(r.finding)
    }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, JSON.stringify(b, null, 2) + '\n', { flag: 'wx' })
    if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new Error(`design/boards/${board}.json changed while freeing - try again`) }
    renameSync(tmp, file)
    return { board, freed: held.map((n) => n.frame), bands, ...(findings.length ? { findings } : {}) }
  })
  if (!out) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  return out
}

// ---- spec 46: boards unpin -------------------------------------------------------------------------------------------

/** The board changed after it was read - at another rev than `base`, or written before the swap: nothing was taken off. */
export class BoardChanged extends Error {}

/** Why a run may not take frames off a board while another run changes the whole canvas (an exclusive job: a shared
 *  file) - the daemon's `holds` and a spawned run's journal read say it alike. */
export const EXCLUSIVE_HOLD = 'another run is changing the whole canvas (a shared file) - leave the board as it is until it is done, then run the command again'
/** What is a run's own, as the journal or the daemon says - never the agent: its batch, and the threads its requests came from. */
export interface RunHold { batchId: string; threads: string[] }
/** A Live Jam run's command (spec 46 D3): its guard, called under the board lock with the frames to take off - why the
 *  run may not, or what is its own (null: nothing). Being given one is what makes the caller a run. A session's run asks
 *  the daemon here (`holds`), so it answers within a few seconds, well under the lock's takeover time. */
export interface UnpinRun { check(frames: readonly string[]): string | RunHold | null | Promise<string | RunHold | null> }

export interface UnpinOpts {
  /** the rev (`boardRev`) the caller read the board at: at any other, nothing is taken off (`boards archive`'s fence) */
  base?: string
  run?: UnpinRun
  /** a frame's variant group, as the manifest has it: a group's atom leaves a scene recipe once none of its members is left */
  groupOf?: (frame: string) => string | undefined
  /** every guard, and nothing written */
  dry?: boolean
  /** a last guard under the lock (`boards archive`: the archive board still shows them) */
  still?: (frames: readonly string[]) => string | null
  /** is the frame on disk: only one that is can show a thread that moves */
  live?: (frame: string) => boolean
  /** who moves a run's own request (Marver's voice: the author and its provenance) */
  voice?: Pick<CommentEvent, 'author' | 'agent' | 'agentMeta'>
  /** called once the board is written: what came off (`boards archive` gives back its scenes) */
  off?: (r: Unpinned) => void
}
/** What `boards unpin` took off (or, `dry`, would), the rev it read the board at, the board written (`dry`: as read),
 *  and the board as read. `moved`: a run's own requests that were on the frames that
 *  left, and the frame each is on now (spec 46 D4). */
export interface Unpinned { board: string; removed: string[]; rev: string; json: Record<string, unknown>; was: Record<string, unknown>; moved: { frame: string; to: string }[] }

type FrameNode = { frame: string; [k: string]: unknown }
/** A board's frame nodes (any JSON: none when it is not a board). */
export const frameNodes = (b: unknown): FrameNode[] => {
  const nodes = b && typeof b === 'object' && !Array.isArray(b) ? (b as { nodes?: unknown }).nodes : undefined
  return (Array.isArray(nodes) ? nodes : []).filter((n): n is FrameNode => !!n && typeof (n as FrameNode).frame === 'string')
}

/** `boards unpin <board> <scene/frame ...>` (spec 46 D3): the frames' nodes off a board, and their names out of its
 *  recipe (`unpinRecipe`). No other node moves and no file is touched; `laidOut`, `tidied` and the other author fields
 *  stay. Written as `pinFrames` writes: under the board's lock, a temp file renamed over the file only as it was read.
 *  Every guard (`unpinRefusal`) is asked there, on the board as read, and a refusal writes nothing. `frames`: the frames,
 *  or how to pick them from the board as read (`boards archive`: a scene's nodes on it). */
export async function unpinFrames(root: string, board: string, frames: readonly string[] | ((b: Record<string, unknown>) => string[]), o: UnpinOpts = {}): Promise<Unpinned> {
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/ - npx marver boards lists them`)
  // the lock waited for without blocking: a run's guard asks the daemon while it is held
  const release = await takeFileLock(boardLock(dir, board), 5_000)
  if (!release) throw new Error(`design/boards/${board}.json is being written by another writer - try again`)
  try {
    const content = readFileSync(file, 'utf8')
    const { json, error } = parseBoard(content)
    if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
    const b = json as Record<string, unknown>
    const rev = boardRev(content)
    if (o.base !== undefined && rev !== o.base) throw new BoardChanged(`${board} changed since it was read - nothing was taken off it`)
    const fs = [...new Set(typeof frames === 'function' ? frames(b) : frames)]
    const why = unpinRefusal(root, board, b, fs, o)
    if (why) throw new Error(why)
    const hold = await o.run?.check(fs) ?? null
    if (typeof hold === 'string') throw new Error(hold)
    // read after the run's guard: a thread opened or an archive changed while it waited changes no byte of the board
    const comments = join(root, 'design', 'comments'), log = readLog(comments, board)
    const open = replay(log).filter((t) => !t.resolved && !!t.frame && fs.includes(t.frame)) as OpenThread[]
    const to = new Map(open.map((t) => [t.id, hold?.threads.includes(t.id) ? nearestStaying(board, b, t, fs, o.live) : null]))
    const late = threadRefusal(board, open, hold?.threads ?? [], to) ?? o.still?.(fs)
    if (late) throw new Error(late)
    if (o.dry || !fs.length) return { board, removed: fs, rev, json: b, was: b, moved: [] }
    // the run's own requests first, in one append: one that fails leaves the board as it was, and a board that is then not
    // written leaves them on a frame that stays - a thread is never on a frame that is gone
    const moves = open.map((t) => ({ t, at: to.get(t.id)! }))
    if (moves.length) try {
      appendEvents(comments, board, moves.map(({ t, at }): CommentEvent => ({ id: `${offId(hold!.batchId)}${randomBytes(6).toString('hex')}`, ts: Math.max(Date.now(), ...log.filter((e) => (e.parentId ?? e.commentId) === t.id).map((e) => e.ts + 1)), type: 'reanchor', commentId: t.id, board, ...at, ...o.voice })))
    } catch (e) { throw new Error(`this run's request could not be moved to ${moves[0].at.frame} first (${(e as Error).message}) - nothing was taken off`) }
    const was = structuredClone(b)
    const gone = new Set(fs)
    if (Array.isArray(b.nodes)) b.nodes = b.nodes.filter((n) => !(n && typeof n === 'object' && gone.has((n as { frame?: unknown }).frame as string)))
    unpinRecipe(b, fs, o.groupOf ?? (() => undefined))
    const text = JSON.stringify(b, null, 2) + '\n'
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    writeFileSync(tmp, text, { flag: 'wx' })
    if (readFileSync(file, 'utf8') !== content) { rmSync(tmp, { force: true }); throw new BoardChanged(`design/boards/${board}.json changed while unpinning - try again`) }
    renameSync(tmp, file)
    const r: Unpinned = { board, removed: fs, rev: boardRev(text), json: b, was, moved: moves.map(({ t, at }) => ({ frame: t.frame, to: at.frame })) }
    o.off?.(r)
    return r
  } finally { release() }
}

/** Why these frames may not leave this board (spec 46 D3), on the board as read under its lock - or null. */
function unpinRefusal(root: string, board: string, b: Record<string, unknown>, frames: readonly string[], o: UnpinOpts): string | null {
  if (typeof b.deviceView === 'string') return `${board} is in a device view (${b.deviceView}) - switch it back to Default on the canvas, then unpin the frames`
  if (b.auto === true) return `${board} is an auto board: it shows every frame, so none can be taken off it`
  if (o.run && boardsInOrder(root).isArchive(board)) return `${board} is an archive board - its history is Marver's: a Live Jam run never takes a frame off it`
  const on = new Set(frameNodes(b).map((n) => n.frame))
  const off = frames.filter((f) => !on.has(f))
  if (off.length) return `${off.join(', ')} ${off.length === 1 ? 'is' : 'are'} not on ${board} - nothing was taken off`
  return null
}

type OpenThread = { id: string; frame: string; nodeKey?: string }
/** Where a run's own request goes when its frame leaves the board: the node nearest to it that stays, of a frame on disk -
 *  by distance on the board, then (equally near, or nothing placed yet) by the board's order. */
export function nearestStaying(board: string, b: unknown, t: { frame: string; nodeKey?: string }, gone: readonly string[], live: (f: string) => boolean = () => true): { frame: string; nodeKey: string } | null {
  const nodes = frameNodes(b), keys = boardNodeKeys(board, nodes), at = (v: unknown) => (isNum(v) ? v : 0)
  const all = nodes.map((n, i) => ({ frame: n.frame, nodeKey: keys[i], i, x: at(n.x), y: at(n.y) }))
  const me = all.find((n) => n.frame === t.frame && n.nodeKey === t.nodeKey) ?? all.find((n) => n.frame === t.frame)
  if (!me) return null
  const far = (n: typeof me) => Math.hypot(n.x - me.x, n.y - me.y)
  const to = all.filter((n) => !gone.includes(n.frame) && live(n.frame)).sort((p, q) => far(p) - far(q) || Math.abs(p.i - me.i) - Math.abs(q.i - me.i))[0]
  return to ? { frame: to.frame, nodeKey: to.nodeKey } : null
}

/** D4: a thread open on a frame that leaves the board would vanish with it - refused, but for a run's own request
 *  (`own`), which moves to a frame that stays (`to`); with none to show it, that is refused too. */
function threadRefusal(board: string, open: readonly OpenThread[], own: readonly string[], to: ReadonlyMap<string, unknown>): string | null {
  const others = open.filter((t) => !own.includes(t.id))
  if (others.length) {
    const by = [...new Set(others.map((t) => t.frame))].map((f) => `${f} (${others.filter((t) => t.frame === f).map((t) => t.id).join(', ')})`)
    return `${others.length === 1 ? 'an open thread' : 'open threads'} on ${board}: ${by.join(', ')} - resolve them first: the thread would vanish with the frame`
  }
  const stuck = open.find((t) => !to.get(t.id))
  return stuck ? `${stuck.frame} holds this run's own request, and no other frame would stay on ${board} to show the reply - nothing was taken off: ask the owner which frame to put on ${board} first` : null
}

/** The frames that left, out of the board's recipe (spec 46): a scene with no node left goes from the board's lanes and
 *  its legacy `sceneRows`, and its own recipe (`layout.scenes[s]`) goes; a scene that keeps nodes loses only the atoms
 *  that named what left - a frame's name, a variant group's once none of its members is left. Edits `b`. */
function unpinRecipe(b: Record<string, unknown>, removed: readonly string[], groupOf: (f: string) => string | undefined): void {
  const composed = composedBoard(b)
  const sceneOf = (id: string) => id.split('/')[0]
  const rel = (id: string, s: string) => (id.startsWith(`${s}/`) ? id.slice(s.length + 1) : id)
  const names = (f: string, s: string) => { const g = groupOf(f); return g ? [rel(f, s), rel(g, s)] : [rel(f, s)] }
  const left = frameNodes(b).map((n) => n.frame)
  const layout = b.layout && typeof b.layout === 'object' && !Array.isArray(b.layout) ? b.layout as Record<string, unknown> : null
  const recipes = layout?.scenes && typeof layout.scenes === 'object' && !Array.isArray(layout.scenes) ? layout.scenes as Record<string, unknown> : null
  const gone: string[] = []
  for (const s of new Set(removed.map(sceneOf))) {
    const kept = left.filter((f) => sceneOf(f) === s)
    if (!kept.length) { gone.push(s); if (recipes && Object.hasOwn(recipes, s)) delete recipes[s]; continue }
    const flow = recipes?.[s] as Record<string, unknown> | undefined
    if (!flow || typeof flow !== 'object' || Array.isArray(flow)) continue
    const touched = new Set(removed.filter((f) => sceneOf(f) === s).flatMap((f) => names(f, s)))
    const alive = new Set(kept.flatMap((f) => names(f, s)))
    for (const axis of ['rows', 'columns'] as const) if (Array.isArray(flow[axis])) flow[axis] = dropAtoms(flow[axis] as unknown[], (a) => touched.has(a) && !alive.has(a))
    // a recipe left with no lane names nothing: it goes, and the frames left lay out as the scene's default (a later pin joins)
    if (!(['rows', 'columns'] as const).some((axis) => Array.isArray(flow[axis]) && (flow[axis] as unknown[]).some(Array.isArray))) delete recipes![s]
  }
  if (recipes && layout && !Object.keys(recipes).length) delete layout.scenes
  const isGone = (a: string) => gone.includes(a)
  if (layout) for (const axis of ['rows', 'columns'] as const) if (Array.isArray(layout[axis])) layout[axis] = dropAtoms(layout[axis] as unknown[], isGone)
  if (Array.isArray(b.sceneRows)) b.sceneRows = dropAtoms(b.sceneRows, isGone)
  // a layout of scene recipes only, its last recipe gone: the board stays one the canvas lays out (the implicit flow)
  if (layout && composed && !composedBoard(b)) layout.rows = []
}
