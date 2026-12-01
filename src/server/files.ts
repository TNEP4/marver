/**
 * The local file store (spec 41 section 6, plan specs/42-files-build-plan.md sections 4-5): blobs by content hash under
 * `design/.local/files/<board>/<id>.<ext>` with a sidecar `<id>.json` `{ type, size, w?, h? }`, the dev server's
 * `PUT`/`GET /__mv/api/files/<board>/<id>`, and the checks a comment write with files must pass.
 *
 * Nothing here is ever read or written outside `design/.local/files/<board>` (and the store's own `.lock` and
 * `.reserve/` beside the boards):
 * - the request target is checked RAW (`req.url`, before `new URL()` folds `%2e%2e`, `\` and `..` away), each segment
 *   decoded once and held to its grammar, before any filesystem call;
 * - each directory of the path is `lstat`-ed as a real directory (a symlink, live or dangling, is refused) BEFORE
 *   anything is made under it, a missing one is made alone (never `recursive`), and the board's directory must resolve
 *   inside the root;
 * - every file the store opens (blob, sidecar, temp, lock, reservation) is opened `O_NOFOLLOW` and must `fstat` as a
 *   regular file;
 * - a write re-verifies the whole directory chain right before it opens its temp and right before each rename, and
 *   checks after each that the file is its own and the chain unchanged (`HeldDir`, `openInside`, `renameInside`): an
 *   upload waits (for a turn, a reservation, its body) between the first check and the write;
 * - every answer is `no-store`, every file `nosniff` with the sandbox CSP, and only the four image types inline.
 */
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, unlinkSync, writeSync, type Stats } from 'node:fs'
import { createHash, randomBytes, type Hash } from 'node:crypto'
import { join, sep } from 'node:path'
import { ROUTE } from '../cli/name.ts'
import type { CommentEvent } from '../shared/events.ts'
import { cleanName, extOfType, FILE_ID, FILE_LIMITS, hasContent, imageSize, previewable, sameStored, sniffType, tooLarge, validFileRef, validFileRefs, validName, type FileRef, type FilesCap, type FileType, type Stored } from '../shared/files.ts'

const L = FILE_LIMITS.local
/** the whole body's deadline (plan section 4, step 3) */
export const BODY_MS = 30_000
/** a reservation older than the body deadline plus a minute belongs to an upload that can no longer be streaming */
const RESERVE_STALE_MS = BODY_MS + 60_000
/** a store lock is held for a short critical section (well under a second); one older than this was left by a crash */
const LOCK_STALE_MS = 10_000
/** how long a writer waits for a store lock before answering "busy" */
const LOCK_WAIT_MS = 5_000
/** temp files, and a sidecar whose bytes never arrived, are swept after an hour */
const SWEEP_AGE_MS = 3_600_000
const FULL = "This canvas's storage is full"
const CANT = "Can't attach"
const OVER = `Over ${L.max / 2 ** 20} MB`

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
// a FIFO planted at a store path must never block the server on open
const NONBLOCK = constants.O_NONBLOCK ?? 0
const READ = constants.O_RDONLY | NOFOLLOW | NONBLOCK
const CREATE = constants.O_CREAT | constants.O_EXCL | NOFOLLOW

/** The comments route's board grammar (api.ts `comments/<board>`), at most 64 characters. */
export const validBoard = (b: unknown): b is string => typeof b === 'string' && b.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(b)
const SIDECAR = /^f-[0-9a-f]{64}\.json$/
const RESERVATION = /^[0-9a-f]{24}\.json$/

/** The store's root: gitignored with the rest of design/.local, never built, never synced (plan D1). */
export const filesDir = (root: string): string => join(root, 'design', '.local', 'files')

/** A refusal with its HTTP status and the words the composer shows. */
class Refusal extends Error {
  status: number
  constructor(status: number, message: string) { super(message); this.status = status }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lstatOf = (p: string): Stats | null => { try { return lstatSync(p) } catch { return null } }
/** What is at p, never following a link: nothing, a regular file, or something else (a link, a folder, a FIFO). */
const kindAt = (p: string): 'none' | 'file' | 'other' => { const s = lstatOf(p); return !s ? 'none' : s.isFile() ? 'file' : 'other' }

/** Open a store file for reading: never through a symlink, and only a regular file. */
function openRegular(p: string): number | null {
  let fd: number
  try { fd = openSync(p, READ) } catch { return null }
  try { if (fstatSync(fd).isFile()) return fd } catch { /* closed below */ }
  closeSync(fd)
  return null
}

/** Exactly `n` bytes from position 0 of fd (short when the file is shorter). */
function readN(fd: number, n: number): Buffer {
  const b = Buffer.alloc(n)
  let off = 0
  while (off < n) { const k = readSync(fd, b, off, n - off, off); if (k <= 0) break; off += k }
  return off === n ? b : b.subarray(0, off)
}

function writeAll(fd: number, b: Buffer) {
  let off = 0
  while (off < b.length) off += writeSync(fd, b, off, b.length - off)
}

/** A small JSON store file (sidecar, reservation, lock): regular, no link, at most `max` bytes. */
function readSmall(p: string, max = 4096): string | null {
  const fd = openRegular(p)
  if (fd === null) return null
  try { const size = fstatSync(fd).size; return size > max ? null : readN(fd, size).toString('utf8') } finally { closeSync(fd) }
}

/** design, design/.local, design/.local/files, then `extra` (the board's folder, or `.reserve`): each an existing real
 *  directory - `lstat`, so a symlink, live or dangling, is refused - or, with `create`, made alone (mode 700, never
 *  `recursive`) and `lstat`-ed again; the last must resolve inside the root. Checked BEFORE anything is made under it
 *  (boards.ts `checkRealDirs` says why). Throws a Refusal: 404 when absent without `create`, 422 when not real. */
function storeDir(root: string, extra: string | null, create: boolean): string {
  const parts = ['design', '.local', 'files', ...(extra ? [extra] : [])]
  let p = root
  for (let i = 0; i < parts.length; i++) {
    p = join(p, parts[i])
    let st = lstatOf(p)
    if (!st) {
      if (!create) throw new Refusal(404, 'no such file')
      try { mkdirSync(p, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Refusal(500, 'the file store could not be made') }
      st = lstatOf(p)
    }
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(422, `${parts.slice(0, i + 1).join('/')} must be a real directory, not a link`)
  }
  let inside = false
  try { const rr = realpathSync(root), rd = realpathSync(p); inside = rd.startsWith(rr + sep) } catch { /* not inside */ }
  if (!inside) throw new Refusal(422, 'the file store escapes the project')
  return p
}

/** A store folder as a write found it: the path, its realpath, and the identity (dev, inode) of every directory from
 *  `design` down. An upload waits - for a turn, a reservation, its body - between `storeDir` and the write, and a path
 *  checked then can be a symlink by now: `O_NOFOLLOW` guards only the last component, so a swapped `design`, `.local`,
 *  `files` or board folder would redirect the temp and the renames. Node has no `openat`/`renameat` to anchor them to a
 *  checked directory descriptor, so each write re-verifies the chain (`recheck`) immediately before its syscall and
 *  checks the result after it (`openInside`, `renameInside`).
 *
 *  The window that remains, honestly: a swap landing between a `recheck` and the `open`/`rename` right after it still
 *  redirects that one call. The check after it catches it - the chain no longer matches, or the file at the path is not
 *  the one this request holds - and the request is refused (409) with its file truncated to nothing through its own
 *  descriptor (so no uploaded byte stays outside the store) and unlinked while its path still names it. What can stay
 *  behind is an EMPTY temp in the folder the swap pointed at, or in the real folder the swap moved away. Likewise bytes
 *  stream into the temp's descriptor: if its folder is moved out mid-body they sit there until the recheck before the
 *  rename, which truncates them. The store's small bookkeeping files (a blob's `.lock`, a `.reserve` entry: a token or
 *  `{ size, pid, at, id }`, removed by their writer) are opened by path without this dance. */
interface HeldDir { root: string; parts: string[]; path: string; real: string; ids: { dev: number; ino: number }[] }

const CHANGED = 'the file store changed while storing - try again'

function holdDir(root: string, extra: string, create: boolean): HeldDir {
  const path = storeDir(root, extra, create)
  const parts = ['design', '.local', 'files', extra], ids: { dev: number; ino: number }[] = []
  let p = root
  for (const part of parts) {
    p = join(p, part)
    const st = lstatOf(p)
    if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(409, CHANGED)
    ids.push({ dev: st.dev, ino: st.ino })
  }
  let real = ''
  try { real = realpathSync(path) } catch { throw new Refusal(409, CHANGED) }
  const held: HeldDir = { root, parts, path, real, ids }
  recheck(held)
  return held
}

/** The chain is still what `holdDir` found: each directory from `design` down a real directory (never a link), the same
 *  inode, and the folder's realpath the same - else 409, nothing written. */
function recheck(h: HeldDir): void {
  let p = h.root
  for (let i = 0; i < h.parts.length; i++) {
    p = join(p, h.parts[i])
    const st = lstatOf(p)
    if (!st || st.isSymbolicLink() || !st.isDirectory() || st.dev !== h.ids[i].dev || st.ino !== h.ids[i].ino) throw new Refusal(409, CHANGED)
  }
  let real = ''
  try { real = realpathSync(h.path) } catch { /* gone */ }
  if (real !== h.real) throw new Refusal(409, CHANGED)
}

/** Is the file at p (never following a link) the one open as fd? */
function ownedAt(p: string, fd: number): boolean {
  const at = lstatOf(p)
  if (!at || !at.isFile()) return false
  try { const mine = fstatSync(fd); return at.ino === mine.ino && at.dev === mine.dev } catch { return false }
}

/** A file of this request's that must not stay: emptied through its descriptor (wherever it now lives), then unlinked
 *  when p still names it (a path redirected elsewhere is never unlinked blindly). */
function discard(p: string, fd: number): void {
  try { ftruncateSync(fd, 0) } catch { /* closed */ }
  if (ownedAt(p, fd)) { try { unlinkSync(p) } catch { /* gone */ } }
}

/** A fresh exclusive file `name` in the held folder (`O_CREAT|O_EXCL|O_NOFOLLOW`, mode 600): the chain checked right
 *  before the open; after it, the chain checked again and the file at the path the one just opened - so it is inside
 *  the store (the folder's realpath is the store's). Any mismatch: the file discarded, 409. */
function openInside(h: HeldDir, name: string): { path: string; fd: number } {
  recheck(h)
  const path = join(h.path, name)
  let fd: number
  try { fd = openSync(path, constants.O_RDWR | CREATE, 0o600) } catch { throw new Refusal(409, CHANGED) }
  try {
    if (!fstatSync(fd).isFile()) throw new Refusal(409, CHANGED)
    recheck(h)
    if (!ownedAt(path, fd)) throw new Refusal(409, CHANGED)
  } catch (e) {
    discard(path, fd)
    closeSync(fd)
    throw e instanceof Refusal ? e : new Refusal(409, CHANGED)
  }
  return { path, fd }
}

/** Rename this request's file (open as fd) from `from` to `to` in the held folder: the chain checked right before;
 *  after, the chain checked again and what now sits at `to` the file this request wrote. A chain that changed: the file
 *  discarded through fd (it may have landed where a swapped folder pointed). Something else at `to` in the unchanged
 *  folder (the temp swapped for a link): that is removed. Either way 409. */
function renameInside(h: HeldDir, from: string, to: string, fd: number): void {
  recheck(h)
  renameSync(from, to)
  try { recheck(h) } catch (e) { discard(to, fd); throw e }
  if (!ownedAt(to, fd)) {
    try { unlinkSync(to) } catch { /* gone */ }
    throw new Refusal(409, CHANGED)
  }
}

/** A sidecar's contents, by the FileRef grammar (an image carries its size, nothing else does) and the store's limit. */
function parseStored(text: string | null): Stored | null {
  if (text === null) return null
  let o: unknown
  try { o = JSON.parse(text) } catch { return null }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const keys = Object.keys(o)
  if (keys.some((k) => !['type', 'size', 'w', 'h'].includes(k))) return null
  const s = o as Stored
  if (!validFileRef({ id: 'f-' + '0'.repeat(64), name: 'x', ...s }) || s.size > L.max) return null
  return { type: s.type, size: s.size, ...(s.w !== undefined ? { w: s.w, h: s.h } : {}) }
}

type Side = { state: 'none' } | { state: 'bad' } | { state: 'ok'; stored: Stored }
/** The sidecar of `id` in a board's folder: absent, not a regular file or not a sidecar ('bad'), or what it holds. */
function readSidecar(dir: string, id: string): Side {
  const p = join(dir, `${id}.json`)
  const k = kindAt(p)
  if (k === 'none') return { state: 'none' }
  const stored = k === 'file' ? parseStored(readSmall(p)) : null
  return stored ? { state: 'ok', stored } : { state: 'bad' }
}

/** A stored blob on that board: its sidecar, and the bytes at its type's extension a regular file of the sidecar's
 *  size. Null when any part is missing, a link, or does not match. `fd` is left open for the caller when asked. */
function openStored(dir: string, id: string): { stored: Stored; fd: number; path: string } | null {
  const side = readSidecar(dir, id)
  if (side.state !== 'ok') return null
  const path = join(dir, `${id}.${extOfType(side.stored.type)}`)
  const fd = openRegular(path)
  if (fd === null) return null
  if (fstatSync(fd).size !== side.stored.size) { closeSync(fd); return null }
  return { stored: side.stored, fd, path }
}

/** sha256 of the whole of fd, as a file id. */
function idOf(fd: number, size: number): string {
  const h = createHash('sha256'), b = Buffer.alloc(Math.min(size, 1 << 20) || 1)
  let pos = 0
  while (pos < size) { const k = readSync(fd, b, 0, Math.min(b.length, size - pos), pos); if (k <= 0) break; h.update(b.subarray(0, k)); pos += k }
  return pos === size ? `f-${h.digest('hex')}` : ''
}

// ---- locks: an O_EXCL file holding a random token, released only by its holder -------------------------------------

/** Run `fn` (synchronous, short) under the lock file `p`. Not boards.ts `takeFileLock`, whose release removes the path
 *  blindly: here the release re-reads the token and removes only its own. A lock older than 10 s was left by a crash
 *  (a section never lasts that long) and is removed; waiting past 5 s answers 503. */
async function withLock<T>(p: string, fn: () => T): Promise<T> {
  const token = randomBytes(12).toString('hex')
  const by = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const fd = openSync(p, constants.O_WRONLY | CREATE, 0o600)
      try { writeAll(fd, Buffer.from(token)) } finally { closeSync(fd) }
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Refusal(500, 'the file store could not be locked')
      const st = lstatOf(p)
      // stale (or a link planted where the lock goes): unlink removes the node itself, never what a link points at
      if (st && (Date.now() - st.mtimeMs > LOCK_STALE_MS || !st.isFile())) {
        try { unlinkSync(p); continue } catch { /* someone else did, or a folder sits there: wait, then busy */ }
      }
      if (Date.now() > by) throw new Refusal(503, 'the file store is busy - try again')
      await sleep(5 + Math.floor(Math.random() * 10))
    }
  }
  try { return fn() } finally {
    if (readSmall(p, 64) === token) { try { unlinkSync(p) } catch { /* gone */ } }
  }
}

// ---- quota: reservation files, so the dev server and the CLI see each other ------------------------------------------

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }

/** The real board folders under the store (grammar names, real directories). */
function boardDirs(files: string): string[] {
  let names: string[] = []
  try { names = readdirSync(files) } catch { return [] }
  return names.filter((n) => validBoard(n)).map((n) => join(files, n)).filter((d) => { const s = lstatOf(d); return !!s && s.isDirectory() && !s.isSymbolicLink() })
}

/** What the canvas holds: the sum of its sidecars' sizes (a sidecar is what a commit makes count). */
function storedTotal(files: string): number {
  let total = 0
  for (const d of boardDirs(files)) {
    let names: string[] = []
    try { names = readdirSync(d) } catch { continue }
    for (const n of names) {
      if (!SIDECAR.test(n)) continue
      const s = parseStored(readSmall(join(d, n)))
      if (s) total += s.size
    }
  }
  return total
}

/** Live reservations' sum; a stale one (its process gone, older than the deadline plus a minute, unreadable) is removed. */
function reservedTotal(reserve: string, now = Date.now()): number {
  let names: string[] = []
  try { names = readdirSync(reserve) } catch { return 0 }
  let total = 0
  for (const n of names) {
    if (!RESERVATION.test(n)) continue
    const p = join(reserve, n)
    let r: { size?: unknown; pid?: unknown; at?: unknown } | null = null
    try { r = JSON.parse(readSmall(p, 512) ?? 'null') } catch { r = null }
    const ok = r && Number.isSafeInteger(r.size) && (r.size as number) >= 0 && Number.isSafeInteger(r.pid) && typeof r.at === 'number'
    if (!ok || !alive(r!.pid as number) || now - (r!.at as number) > RESERVE_STALE_MS) {
      // a malformed one younger than a second may be mid-write by its owner: left for the next look
      const st = lstatOf(p)
      if (ok || !st || now - st.mtimeMs > 1000) { try { unlinkSync(p) } catch { /* gone */ } }
      continue
    }
    total += r!.size as number
  }
  return total
}

/** Reserve `size` bytes for `id` on this board against the canvas's cap, under the store's lock (never held while bytes
 *  stream). An id that already has a sidecar here reserves nothing (never charged twice). The reservation's file path,
 *  or null when nothing was reserved; 507 past the cap. */
async function reserve(root: string, dir: string, id: string, size: number, max: number): Promise<string | null> {
  const files = filesDir(root)
  storeDir(root, '.reserve', true)
  return withLock(join(files, '.lock'), () => {
    // checked again inside the lock: the wait for it is a moment for the folder to be swapped
    const res = storeDir(root, '.reserve', false)
    if (readSidecar(dir, id).state === 'ok') return null
    if (storedTotal(files) + reservedTotal(res) + size > max) throw new Refusal(507, FULL)
    const p = join(res, `${randomBytes(12).toString('hex')}.json`)
    const fd = openSync(p, constants.O_WRONLY | CREATE, 0o600)
    try { writeAll(fd, Buffer.from(JSON.stringify({ size, pid: process.pid, at: Date.now(), id }))) } finally { closeSync(fd) }
    return p
  })
}
const unreserve = (p: string | null) => { if (p) try { unlinkSync(p) } catch { /* swept */ } }

// ---- concurrency: 3 uploads stream at once in a process, 20 wait in order, then 429 ----------------------------------

const slots = { active: 0, queue: [] as ((ok: boolean) => void)[] }
/** A turn to stream, or null when the queue is full. `wait` resolves true when granted, false when cancelled first. */
function takeSlot(): { wait: Promise<boolean>; done: () => void } | null {
  let granted = false, over = false, go: (ok: boolean) => void = () => {}
  const wait = new Promise<boolean>((r) => { go = (ok) => { if (ok) granted = true; r(ok) } })
  if (slots.active < L.uploads) { slots.active++; go(true) }
  else if (slots.queue.length >= L.queue) return null
  else slots.queue.push(go)
  const done = () => {
    if (over) return
    over = true
    if (!granted) { const i = slots.queue.indexOf(go); if (i >= 0) slots.queue.splice(i, 1); go(false); return }
    const next = slots.queue.shift()
    if (next) next(true); else slots.active--
  }
  return { wait, done }
}

// ---- the commit (steps 6 and 7), shared by the PUT and storeFile ----------------------------------------------------

/** The temp file `tmp` (open as `fd`, its bytes `bytes`, already hashed to `id`) sniffed, sized and committed under the
 *  blob's lock: an existing blob answers 200 with its sidecar plus this name (the caller discards the temp); else the
 *  sidecar (temp, then rename), then the bytes renamed into place, 201 (the temp is gone). A link or folder where the
 *  blob or sidecar goes is refused, never written through; every open and rename re-verifies the folder's chain
 *  (`openInside`, `renameInside`), and a blob that cannot be placed takes its fresh sidecar with it. */
async function commit(h: HeldDir, id: string, tmp: string, fd: number, bytes: Buffer, rawName: string): Promise<{ status: 200 | 201; ref: FileRef }> {
  const type: FileType | null = sniffType(bytes, rawName)
  if (!type) throw new Refusal(415, CANT)
  let wh: { w: number; h: number } | null = null
  if (previewable(type)) {
    // plan D11: an image always carries its size, within the pixel limit
    wh = imageSize(bytes, type)
    if (!wh || tooLarge(wh)) throw new Refusal(415, CANT)
  }
  const stored: Stored = { type, size: bytes.length, ...(wh ? { w: wh.w, h: wh.h } : {}) }
  const name = cleanName(rawName, type)
  const refOf = (s: Stored): FileRef => ({ id, name, type: s.type, size: s.size, ...(s.w !== undefined ? { w: s.w, h: s.h } : {}) })
  const dir = h.path
  recheck(h)
  return withLock(join(dir, `${id}.lock`), () => {
    recheck(h)
    const blob = join(dir, `${id}.${extOfType(type)}`), side = join(dir, `${id}.json`)
    const bk = kindAt(blob), sc = readSidecar(dir, id)
    if (bk === 'other' || (sc.state === 'bad' && kindAt(side) === 'other')) throw new Refusal(422, 'the file store holds a link or folder where a file goes')
    if (bk === 'file' && sc.state === 'ok' && sameStored(refOf(sc.stored), stored)) {
      const fd2 = openRegular(blob)
      const whole = fd2 !== null && fstatSync(fd2).size === stored.size
      if (fd2 !== null) closeSync(fd2)
      if (whole) return { status: 200 as const, ref: refOf(sc.stored) }
    }
    // the sidecar first, then the bytes: an interruption between leaves a sidecar without bytes, which the sweep removes
    const s = openInside(h, `${id}.${randomBytes(6).toString('hex')}.json.part`)
    let placed = false
    try {
      writeAll(s.fd, Buffer.from(JSON.stringify(stored))); fsyncSync(s.fd)
      renameInside(h, s.path, side, s.fd)
      placed = true
      fsyncSync(fd)
      renameInside(h, tmp, blob, fd)
      return { status: 201 as const, ref: refOf(stored) }
    } catch (e) {
      // the sidecar must not claim bytes that are not there (nor stay where a swapped folder pointed)
      discard(placed ? side : s.path, s.fd)
      throw e
    } finally { closeSync(s.fd) }
  })
}

// ---- the route ------------------------------------------------------------------------------------------------------

export interface FilesRouteOpts {
  /** the whole body's deadline (plan section 4, step 3: 30 s; shorter in tests) */
  bodyMs?: number
  /** the canvas's cap in bytes (2 GB; smaller in tests) */
  canvasMax?: number
  /** the dev token's check, for the CLI's `x-mv-work` */
  workToken?: () => string | undefined
}

const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const RAW_TARGET = new RegExp(`^${escRe(ROUTE)}/api/files/([^/?#]+)/([^/?#]+)(\\?[^#]*)?$`)

/** The raw request target's board and id, or null (400). Checked before `new URL()` has normalised anything: the shape
 *  exactly; no `\` anywhere; no `%2e`, `%2f`, `%5c` (any case) or `..` in the path (the query is not a path - a
 *  download name like `v1..2.md` stays; `?name=` is held to `validName` on its own); each segment decoded once, then
 *  its grammar. */
export function parseFilesTarget(raw: string): { board: string; id: string } | null {
  const m = RAW_TARGET.exec(raw)
  if (!m) return null
  const pathPart = m[3] ? raw.slice(0, raw.length - m[3].length) : raw
  if (raw.includes('\\') || /%2e|%2f|%5c|\.\./i.test(pathPart)) return null
  let board: string, id: string
  try { board = decodeURIComponent(m[1]); id = decodeURIComponent(m[2]) } catch { return null }
  return validBoard(board) && FILE_ID.test(id) ? { board, id } : null
}

const cookieOf = (req: any, name: string): string => {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(String(req.headers?.cookie ?? ''))
  return m ? m[1] : ''
}

function send(res: any, status: number, body: unknown, close = false) {
  if (res.headersSent || res.writableEnded) return
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.setHeader('cache-control', 'private, no-store')
  res.setHeader('x-content-type-options', 'nosniff')
  // an answer before the whole body was read: the rest is not waited for
  if (close) res.setHeader('connection', 'close')
  res.end(JSON.stringify(body))
}

/** A PUT answered before its whole body was read (a refusal after the auth): the rest of the body is read and dropped
 *  first - at most another 25 MB and `ms` - so a client still sending gets the answer instead of a reset when the
 *  connection closes behind it (`connection: close`). */
function early(req: any, res: any, status: number, body: unknown, ms = 2000) {
  if (req.complete || req.readableEnded || req.destroyed || !ms) return send(res, status, body, true)
  let n = 0, over = false
  const go = () => {
    if (over) return
    over = true
    clearTimeout(timer)
    req.off?.('data', onData); req.off?.('end', go); req.off?.('error', go); req.off?.('aborted', go)
    send(res, status, body, true)
  }
  const onData = (c: Buffer) => { n += c.length; if (n > L.max) go() }
  const timer = setTimeout(go, ms)
  req.on('data', onData); req.on('end', go); req.on('error', go); req.on('aborted', go)
  req.resume?.()
}

/** RFC 5987 `filename*` value. */
const ext5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** `PUT`, `GET` and `HEAD` on `files/<board>/<id>` (`path` is the part after `/__mv/api/`, `url` the parsed request
 *  URL). True when it answered; false hands the request on (the API's 404). Everything under `files/` is answered here:
 *  a target that does not parse RAW is a 400, whatever `path` it normalised to. */
export async function filesRoute(root: string, req: any, res: any, path: string, url: URL, opts: FilesRouteOpts = {}): Promise<boolean> {
  if (!path.startsWith('files/')) return false
  const target = parseFilesTarget(String(req.url ?? ''))
  if (!target) { send(res, 400, { error: 'bad file address' }, req.method === 'PUT'); return true }
  const { ownerGated } = await import('./api.ts')
  if (req.method === 'GET' || req.method === 'HEAD') {
    // as jam/picture: an <img> cannot send x-mv-c, so the owner's cookie plus a same-origin fetch (the browser's
    // Sec-Fetch-Site, which a page cannot forge) - a cross-site request never passes
    const site = String(req.headers['sec-fetch-site'] ?? '')
    if (!ownerGated(req) && !(cookieOf(req, 'mv_c') && (site === 'same-origin' || site === 'none'))) { send(res, 403, { error: 'forbidden' }); return true }
    serve(root, req, res, target.board, target.id, url)
    return true
  }
  if (req.method === 'PUT') {
    const token = opts.workToken?.()
    if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) { early(req, res, 403, { error: 'forbidden' }); return true }
    await put(root, req, res, target.board, target.id, opts)
    return true
  }
  res.setHeader('allow', 'GET, HEAD, PUT')
  send(res, 405, { error: 'method not allowed' }, true)
  return true
}

/** GET/HEAD: the bytes of a stored blob on that board, whole (a Range or If-* header changes nothing), with its stored
 *  type, nosniff, the sandbox CSP, inline only for the four image types, never cached. */
function serve(root: string, req: any, res: any, board: string, id: string, url: URL) {
  let dir: string
  try { dir = storeDir(root, board, false) } catch { return send(res, 404, { error: 'no such file' }) }
  const s = openStored(dir, id)
  if (!s) return send(res, 404, { error: 'no such file' })
  let bytes: Buffer
  try { bytes = req.method === 'HEAD' ? Buffer.alloc(0) : readN(s.fd, s.stored.size) } finally { closeSync(s.fd) }
  if (req.method !== 'HEAD' && bytes.length !== s.stored.size) return send(res, 404, { error: 'no such file' })
  const asked = url.searchParams.get('name')
  const name = asked !== null && validName(asked) ? asked : `${id}.${extOfType(s.stored.type)}`
  res.statusCode = 200
  res.setHeader('content-type', s.stored.type)
  res.setHeader('content-length', String(s.stored.size))
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('content-security-policy', "default-src 'none'; sandbox")
  res.setHeader('cross-origin-resource-policy', 'same-origin')
  res.setHeader('content-disposition', `${previewable(s.stored.type) ? 'inline' : 'attachment'}; filename*=UTF-8''${ext5987(name)}`)
  res.setHeader('cache-control', 'private, no-store')
  res.end(req.method === 'HEAD' ? undefined : bytes)
}

type BodyEnd = 'ok' | 'large' | 'slow' | 'aborted'
/** The body into fd, hashed as it arrives, cut at `max` bytes, ended by the deadline or the client going away. */
function streamBody(req: any, res: any, fd: number, hash: Hash, max: number, ms: number): Promise<{ end: BodyEnd; size: number }> {
  return new Promise((done) => {
    let size = 0, over = false
    const finish = (end: BodyEnd) => {
      if (over) return
      over = true
      clearTimeout(timer)
      req.off?.('data', onData); req.off?.('end', onEnd); req.off?.('error', onGone); req.off?.('aborted', onGone); res.off?.('close', onClose)
      if (end !== 'ok') req.pause?.()
      done({ end, size })
    }
    const timer = setTimeout(() => finish('slow'), ms)
    const onData = (c: Buffer) => {
      if (over) return
      size += c.length
      if (size > max) return finish('large')
      try { hash.update(c); writeAll(fd, c) } catch { finish('aborted') }
    }
    const onEnd = () => finish('ok')
    const onGone = () => finish('aborted')
    const onClose = () => { if (!res.writableEnded) finish('aborted') }
    req.on('data', onData); req.on('end', onEnd); req.on('error', onGone); req.on('aborted', onGone); res.on?.('close', onClose)
    req.resume?.()
  })
}

/** The eight-step write path (plan section 4). The grammars and the auth are done by the caller. The board's folder is
 *  held (`holdDir`) at step 2 and re-verified before the temp is opened and before each rename. */
async function put(root: string, req: any, res: any, board: string, id: string, opts: FilesRouteOpts) {
  const cl = req.headers['content-length']
  let declared: number | null = null
  if (cl !== undefined) {
    if (!/^\d{1,16}$/.test(String(cl))) return early(req, res, 400, { error: 'bad content-length' })
    declared = Number(cl)
  }
  // step 3 (by the length): before anything is read or made
  if (declared !== null && declared > L.max) return early(req, res, 413, { error: OVER })
  // step 2
  let h: HeldDir
  try { h = holdDir(root, board, true) } catch (e) { return early(req, res, e instanceof Refusal ? e.status : 500, { error: (e as Error).message }) }
  // step 4: a turn to stream in this process, then the reservation across processes
  const slot = takeSlot()
  if (!slot) return early(req, res, 429, { error: 'too many uploads at once - try again' })
  let gone = false
  const onGone = () => { if (!res.writableEnded) { gone = true; slot.done() } }
  res.on?.('close', onGone)
  let reservation: string | null = null, tmp: string | null = null, fd: number | null = null
  try {
    if (!(await slot.wait) || gone) return
    try { reservation = await reserve(root, h.path, id, declared ?? L.max, opts.canvasMax ?? L.canvas) } catch (e) {
      return early(req, res, e instanceof Refusal ? e.status : 500, { error: e instanceof Refusal ? e.message : 'the file store could not reserve space' })
    }
    if (gone) return
    // step 5: an exclusive temp (`<id>.<random>.part`), hashed as it arrives - opened only once the folder's chain is
    // verified again, after the wait for a turn and a reservation
    try { ;({ path: tmp, fd } = openInside(h, `${id}.${randomBytes(6).toString('hex')}.part`)) } catch (e) {
      return early(req, res, e instanceof Refusal ? e.status : 500, { error: e instanceof Refusal ? e.message : 'the file could not be stored' })
    }
    const hash = createHash('sha256')
    const body = await streamBody(req, res, fd, hash, L.max, opts.bodyMs ?? BODY_MS)
    if (body.end === 'large') return early(req, res, 413, { error: OVER })
    if (body.end === 'slow') return early(req, res, 408, { error: 'the upload took too long' }, 0)
    if (body.end === 'aborted' || gone) return
    if (declared !== null && body.size !== declared) return send(res, 400, { error: 'the file did not arrive whole' })
    if (`f-${hash.digest('hex')}` !== id) return send(res, 400, { error: 'the bytes do not match the file id' })
    // steps 6 and 7
    let raw = ''
    try { raw = decodeURIComponent(String(req.headers['x-mv-name'] ?? '')) } catch { raw = '' }
    const bytes = readN(fd, body.size)
    const r = await commit(h, id, tmp, fd, bytes, raw)
    if (r.status === 201) tmp = null
    return send(res, r.status, r.ref)
  } catch (e) {
    if (e instanceof Refusal) return send(res, e.status, { error: e.message })
    return send(res, 500, { error: 'the file could not be stored' })
  } finally {
    // an aborted or refused request removes its own temp at once (step 8): emptied through its descriptor, wherever a
    // swapped folder put it, and unlinked while its path still names it
    if (tmp && fd !== null) discard(tmp, fd)
    if (fd !== null) try { closeSync(fd) } catch { /* closed */ }
    unreserve(reservation)
    res.off?.('close', onGone)
    slot.done()
  }
}

// ---- the comment-write checks -----------------------------------------------------------------------------------------

/** The comment-write checks (plan section 4): every `files` a valid list of at most 10, every id a stored blob on THIS
 *  board whose sidecar matches the ref, and words or files on a create or reply that carries `files` (plan D7; an
 *  edit's D7 rule is api.ts's, judged on the batch). Null = take them; else the answer to send (`missing` with 409).
 *  `log` is the board's log before these events: an event already in it is a retry the append drops, so not judged. */
export function checkMessageFiles(root: string, board: string, incoming: CommentEvent[], log: CommentEvent[]): { status: number; error: string; missing?: string[] } | null {
  const have = new Set(log.map((e) => e?.id))
  const refs: FileRef[] = []
  for (const ev of incoming) {
    if (!ev || typeof ev !== 'object' || !('files' in ev)) continue
    if (typeof ev.id === 'string' && have.has(ev.id)) continue
    if (ev.type !== 'create' && ev.type !== 'reply' && ev.type !== 'edit') return { status: 400, error: 'files ride only on a comment, a reply or an edit' }
    const files: unknown = (ev as { files?: unknown }).files
    if (Array.isArray(files) && files.length > L.perMessage) return { status: 400, error: `Over ${L.perMessage} files` }
    if (!validFileRefs(files, L.perMessage)) return { status: 400, error: 'a file in this message is not one this canvas stored' }
    if ((ev.type === 'create' || ev.type === 'reply') && !hasContent(ev)) return { status: 400, error: 'a comment needs words or files' }
    refs.push(...files)
  }
  if (!refs.length) return null
  if (!validBoard(board)) return { status: 400, error: 'bad board' }
  let dir: string | null = null
  try { dir = storeDir(root, board, false) } catch { dir = null }
  const missing = new Set<string>()
  for (const ref of refs) {
    const side = dir ? readSidecar(dir, ref.id) : { state: 'none' as const }
    if (side.state === 'ok' && !sameStored(ref, side.stored)) return { status: 400, error: `${ref.name} does not match the file this canvas stored` }
    const s = dir && side.state === 'ok' ? openStored(dir, ref.id) : null
    if (s) closeSync(s.fd)
    else missing.add(ref.id)
  }
  if (missing.size) return { status: 409, error: 'a file is not on this canvas any more - upload it again', missing: [...missing] }
  return null
}

// ---- for the CLI and the packet -------------------------------------------------------------------------------------

/** Is this ref a stored blob on that board, its sidecar matching? (packets and `comments list --json` list only these)
 *  `hash`: re-hash the bytes too (the packet does - a Codex run can write the store, plan D1). Never makes anything. */
export function verifyRef(root: string, board: string, ref: FileRef, opts: { hash?: boolean } = {}): boolean {
  if (!validBoard(board) || !validFileRef(ref)) return false
  let dir: string
  try { dir = storeDir(root, board, false) } catch { return false }
  const s = openStored(dir, ref.id)
  if (!s) return false
  try { return sameStored(ref, s.stored) && (!opts.hash || idOf(s.fd, s.stored.size) === ref.id) } catch { return false } finally { closeSync(s.fd) }
}

/** The blob's absolute path when `verifyRef` holds, else null. */
export function blobPath(root: string, board: string, ref: FileRef): string | null {
  if (!verifyRef(root, board, ref)) return null
  return join(filesDir(root), board, `${ref.id}.${extOfType(ref.type)}`)
}

/** Store a file from disk through the same write path minus HTTP (`marver comments reply --file`): read, size-checked,
 *  hashed, sniffed, committed under the board. Throws with the refusal's words ("Over 25 MB", "Can't attach",
 *  "This canvas's storage is full"). `name` is the name as given (the server's rules clean it, plan D6). */
export async function storeFile(root: string, board: string, absPath: string, name: string): Promise<FileRef> {
  if (!validBoard(board)) throw new Error(`not a board name: ${board}`)
  let src: number
  try { src = openSync(absPath, constants.O_RDONLY | NONBLOCK) } catch { throw new Error(`cannot read ${absPath}`) }
  let bytes: Buffer
  try {
    const st = fstatSync(src)
    if (!st.isFile()) throw new Error(CANT)
    if (st.size > L.max) throw new Error(OVER)
    bytes = readN(src, st.size)
    if (bytes.length > L.max) throw new Error(OVER)
  } finally { closeSync(src) }
  if (!bytes.length) throw new Error(CANT)
  const id = `f-${createHash('sha256').update(bytes).digest('hex')}`
  const slot = takeSlot()
  if (!slot) throw new Error('too many uploads at once - try again')
  let reservation: string | null = null, tmp: string | null = null, fd: number | null = null
  try {
    await slot.wait
    const h = holdDir(root, board, true)
    reservation = await reserve(root, h.path, id, bytes.length, L.canvas)
    ;({ path: tmp, fd } = openInside(h, `${id}.${randomBytes(6).toString('hex')}.part`))
    writeAll(fd, bytes)
    const r = await commit(h, id, tmp, fd, bytes, name)
    if (r.status === 201) tmp = null
    return r.ref
  } catch (e) {
    throw e instanceof Refusal ? new Error(e.message) : e
  } finally {
    if (tmp && fd !== null) discard(tmp, fd)
    if (fd !== null) try { closeSync(fd) } catch { /* closed */ }
    unreserve(reservation)
    slot.done()
  }
}

// ---- the sweep and the capability ---------------------------------------------------------------------------------

/** Remove what an interrupted write left behind, older than an hour (the dev server's start, then hourly): temp files
 *  (`*.part`, a link planted as one included - unlink removes the link, never its target), a sidecar whose bytes never
 *  arrived, a blob lock left by a crash; and stale reservations. Never follows a link, never leaves the store. */
export function sweepFileTemps(root: string, now = Date.now()): void {
  const files = filesDir(root)
  try { storeDir(root, null, false) } catch { return }
  for (const d of boardDirs(files)) {
    let names: string[] = []
    try { names = readdirSync(d) } catch { continue }
    for (const n of names) {
      const p = join(d, n)
      const st = lstatOf(p)
      if (!st || now - st.mtimeMs <= SWEEP_AGE_MS) continue
      if (n.endsWith('.part') || /^f-[0-9a-f]{64}\.lock$/.test(n)) { try { unlinkSync(p) } catch { /* gone */ } continue }
      if (SIDECAR.test(n)) {
        const id = n.slice(0, -5)
        const s = st.isFile() ? parseStored(readSmall(p)) : null
        // a sidecar without its bytes (a commit cut between the two renames), or not a sidecar at all
        if (!s || kindAt(join(d, `${id}.${extOfType(s.type)}`)) !== 'file') { try { unlinkSync(p) } catch { /* gone */ } }
      }
    }
  }
  let res: string | null = null
  try { res = storeDir(root, '.reserve', false) } catch { res = null }
  if (res) reservedTotal(res, now)
  const lock = join(files, '.lock'), ls = lstatOf(lock)
  if (ls && now - ls.mtimeMs > SWEEP_AGE_MS) { try { unlinkSync(lock) } catch { /* gone */ } }
}

/** What `GET /__mv/api/capabilities` adds: `{ files: { max, perMessage, full? } }` - `full` once the canvas holds its
 *  cap (2 GB), so the composer can say so before an upload is refused. */
export function filesCapability(root: string, canvasMax: number = L.canvas): { files?: FilesCap } {
  let total = 0
  try { storeDir(root, null, false); total = storedTotal(filesDir(root)) } catch { total = 0 }
  return { files: { max: L.max, perMessage: L.perMessage, ...(total >= canvasMax ? { full: true } : {}) } }
}
