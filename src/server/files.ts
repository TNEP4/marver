/**
 * The file stores (spec 41 section 6; plan specs/42-files-build-plan.md sections 4-5 for the local half, plan
 * specs/43-files-published-build-plan.md sections 2 and 5 for the published one): blobs by content hash under
 * `<store>/<board>/<id>.<ext>` with a sidecar `<id>.json` `{ type, size, w?, h? }`, on a published canvas an uploader
 * record `<id>.by.json` `{ first, keys }`, the write path behind `PUT /__mv/api/files/<board>/<id>`, the touch, the
 * serve, and the checks a comment write with files must pass.
 *
 * Two stores, one write path (`Store`): the dev server's and the CLI's `localStore(root)` (`design/.local/files`, the
 * local limits) and the published canvas's `publishedStore(dataDir)` (`$MARVER_DATA_DIR/files`, the published limits,
 * per-person quotas, uploader records). Every function takes the store; nothing derives a path on its own.
 *
 * Nothing here is ever read or written outside `<store>/<board>` (and the store's own `.lock`, `.gen` and `.reserve/`
 * beside the boards):
 * - the request target is checked RAW (`req.url`, before `new URL()` folds `%2e%2e`, `\` and `..` away), each segment
 *   decoded once and held to its grammar, before any filesystem call;
 * - the store's anchor (the repo root, or the data dir) must be a real directory, and each directory of the path below
 *   it is `lstat`-ed as a real directory (a symlink, live or dangling, is refused) BEFORE anything is made under it, a
 *   missing one is made alone (never `recursive`), and the board's directory must resolve inside the anchor;
 * - every file the store opens (blob, sidecar, record, temp, lock, reservation) is opened `O_NOFOLLOW` and must `fstat`
 *   as a regular file;
 * - a write re-verifies the whole directory chain, the anchor included, right before it opens its temp and right before
 *   each rename, and checks after each that the file is its own and the chain unchanged (`HeldDir`, `openInside`,
 *   `renameInside`): an upload waits (for a turn, a reservation, its body) between the first check and the write;
 * - every read of a blob, sidecar or record (the serve, the touch, `verifyRef`, the checks, the commit, the sweeps) opens
 *   through the same held chain (`openIn`): rechecked before and after the open, and the file at the path the one opened;
 * - every answer is `no-store`, every file `nosniff` with the sandbox CSP, and only the four image types inline.
 */
import { closeSync, constants, fstatSync, fsyncSync, ftruncateSync, futimesSync, lstatSync, mkdirSync, openSync, readdirSync, readSync, realpathSync, renameSync, statfsSync, unlinkSync, writeSync, type Stats } from 'node:fs'
import { createHash, randomBytes, type Hash } from 'node:crypto'
import { join, sep } from 'node:path'
import { ROUTE } from '../cli/name.ts'
import type { CommentEvent } from '../shared/events.ts'
import { cleanName, extOfType, savedName, FILE_ID, FILE_LIMITS, FULL_CANVAS, FULL_MINE, hasContent, imageSize, previewable, sameStored, sniffType, tooLarge, validFileRef, validFileRefs, validName, type FileRef, type FilesCap, type FileType, type Stored } from '../shared/files.ts'

/** A store's limits (shared/files.ts FILE_LIMITS, or a test's smaller copy). The published-only ones are absent locally. */
export interface Limits {
  max: number; perMessage: number; canvas: number; uploads: number; perCanvas: number; queue: number; bodyMs: number
  perPerson?: number; perPersonFiles?: number; files?: number; minCharge?: number
}
/** Where a store lives and what it takes (plan specs/43 section 2). `anchor` is the directory the store hangs from (the
 *  repo root, or the data dir), `parts` the folders from it down to `dir`. `freeBytes` stands in for `statfs` in tests. */
export interface Store {
  anchor: string; dir: string; limits: Limits; kind: 'local' | 'published'
  parts: readonly string[]
  freeBytes?: (dir: string) => number
}

/** The anchor as a path to hold: its realpath when it has one (a repo opened through a linked path stays usable); from
 *  then on its identity is what `holdDir` records and every write rechecks. */
const anchorOf = (p: string): string => { try { return realpathSync(p) } catch { return p } }
/** The dev server's and the CLI's store: gitignored with the rest of design/.local, never built, never synced (42 D1). */
export function localStore(root: string): Store {
  const anchor = anchorOf(root), parts = ['design', '.local', 'files']
  return { anchor, dir: join(anchor, ...parts), limits: FILE_LIMITS.local, kind: 'local', parts }
}
/** A published canvas's store, on its volume beside the comment logs (plan specs/43 section 2). */
export function publishedStore(dataDir: string): Store {
  const anchor = anchorOf(dataDir), parts = ['files']
  return { anchor, dir: join(anchor, ...parts), limits: FILE_LIMITS.published, kind: 'published', parts }
}

/** the local whole-body deadline (42 plan section 4, step 3); a store's own is `limits.bodyMs` */
export const BODY_MS = FILE_LIMITS.local.bodyMs
/** a reservation lives as long as its body may, plus a minute (plan specs/43 r2 #23) - never a fixed time */
const RESERVE_GRACE_MS = 60_000
/** a store lock is held for a short critical section; one older than this whose holder is gone was left by a crash */
const LOCK_STALE_MS = 10_000
/** a lock no section could still be inside: even a live pid (another container's, on a shared volume) loses it */
const LOCK_CEILING_MS = 600_000
/** how long a writer waits for a store lock before answering "busy" */
const LOCK_WAIT_MS = 5_000
/** temp files, partial sidecars and records are swept after an hour */
const SWEEP_AGE_MS = 3_600_000
/** a blob named by no live message is removed once its touch clock is this old (spec 41 section 6) */
export const ORPHAN_AGE_MS = 7 * 24 * 3_600_000
/** at most this many removals under one hold of the store lock (plan section 2, r3) */
const SWEEP_BATCH = 200
/** what the disk keeps free beside every outstanding upload (D5) */
const DISK_HEADROOM = 64 * 2 ** 20
const CANT = "Can't attach"
const overOf = (s: Store) => `Over ${s.limits.max / 2 ** 20} MB`

const NOFOLLOW = constants.O_NOFOLLOW ?? 0
// a FIFO planted at a store path must never block the server on open
const NONBLOCK = constants.O_NONBLOCK ?? 0
const READ = constants.O_RDONLY | NOFOLLOW | NONBLOCK
const CREATE = constants.O_CREAT | constants.O_EXCL | NOFOLLOW

/** The comments route's board grammar (api.ts `comments/<board>`), at most 64 characters. */
export const validBoard = (b: unknown): b is string => typeof b === 'string' && b.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(b)
const SIDECAR = /^f-[0-9a-f]{64}\.json$/
const RECORD = /^f-[0-9a-f]{64}\.by\.json$/
const RESERVATION = /^[0-9a-f]{24}\.json$/
/** any name a blob's files take: the bytes (by type extension), the sidecar, the record */
const BLOB_NAME = /^(f-[0-9a-f]{64})\.(?:json|by\.json|png|jpg|gif|webp|pdf|zip|mp4|mov|txt)$/
/** an account key in a record: an opaque id (or `local`) */
const KEY = /^[\w-]{1,64}$/

/** The local store's root (kept for callers that only need the path). */
export const filesDir = (root: string): string => localStore(root).dir

/** A refusal with its HTTP status, the words the composer shows and, for the two storage-full answers, their code.
 *  Exported for the published route: a 503 from `touchFile` or `withLockAsync` is "busy, try again", never "missing". */
export class Refusal extends Error {
  status: number
  code?: string
  constructor(status: number, message: string, code?: string) { super(message); this.status = status; this.code = code }
}
const bodyOf = (e: Refusal) => ({ error: e.message, ...(e.code ? { code: e.code } : {}) })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const lstatOf = (p: string): Stats | null => { try { return lstatSync(p) } catch { return null } }
/** What is at p, never following a link: nothing, a regular file, or something else (a link, a folder, a FIFO). */
const kindAt = (p: string): 'none' | 'file' | 'other' => { const s = lstatOf(p); return !s ? 'none' : s.isFile() ? 'file' : 'other' }
const realDir = (st: Stats | null): boolean => !!st && !st.isSymbolicLink() && st.isDirectory()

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

function writeAll(fd: number, b: Buffer | Uint8Array) {
  let off = 0
  while (off < b.length) off += writeSync(fd, b, off, b.length - off)
}

/** A small JSON store file (sidecar, record, reservation, lock): regular, no link, at most `max` bytes. */
function readSmall(p: string, max = 4096): string | null {
  const fd = openRegular(p)
  if (fd === null) return null
  try { const size = fstatSync(fd).size; return size > max ? null : readN(fd, size).toString('utf8') } finally { closeSync(fd) }
}

/** The anchor, then the store's folders, then `extra` (the board's folder, or `.reserve`): the anchor an existing real
 *  directory, each folder below it an existing real directory - `lstat`, so a symlink, live or dangling, is refused -
 *  or, with `create`, made alone (mode 700, never `recursive`) and `lstat`-ed again; the last must resolve inside the
 *  anchor. Checked BEFORE anything is made under it (boards.ts `checkRealDirs` says why). Throws a Refusal: 404 when
 *  absent without `create`, 422 when not real. */
function storeDir(s: Store, extra: string | null, create: boolean): string {
  const a = lstatOf(s.anchor)
  if (!a) throw new Refusal(create ? 422 : 404, create ? 'the file store has no home' : 'no such file')
  if (!realDir(a)) throw new Refusal(422, 'the file store\'s home must be a real directory, not a link')
  const parts = [...s.parts, ...(extra ? [extra] : [])]
  let p = s.anchor
  for (let i = 0; i < parts.length; i++) {
    p = join(p, parts[i])
    let st = lstatOf(p)
    if (!st) {
      if (!create) throw new Refusal(404, 'no such file')
      try { mkdirSync(p, { mode: 0o700 }) } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Refusal(500, 'the file store could not be made') }
      st = lstatOf(p)
    }
    if (!realDir(st)) throw new Refusal(422, `${parts.slice(0, i + 1).join('/')} must be a real directory, not a link`)
  }
  let inside = false
  try { const rr = realpathSync(s.anchor), rd = realpathSync(p); inside = rd.startsWith(rr + sep) } catch { /* not inside */ }
  if (!inside) throw new Refusal(422, 'the file store escapes the project')
  return p
}

/** A store folder as a write found it: the path, its realpath, and the identity (dev, inode) of the anchor and of every
 *  directory below it. An upload waits - for a turn, a reservation, its body - between `storeDir` and the write, and a
 *  path checked then can be a symlink by now: `O_NOFOLLOW` guards only the last component, so a swapped anchor (the
 *  data dir itself, plan specs/43 r1 #17), `design`, `.local`, `files` or board folder would redirect the temp and the
 *  renames. Node has no `openat`/`renameat` to anchor them to a checked directory descriptor, so each write re-verifies
 *  the chain (`recheck`) immediately before its syscall and checks the result after it (`openInside`, `renameInside`).
 *
 *  The window that remains, honestly: a swap landing between a `recheck` and the `open`/`rename` right after it still
 *  redirects that one call. The check after it catches it - the chain no longer matches, or the file at the path is not
 *  the one this request holds - and the request is refused (409) with its file truncated to nothing through its own
 *  descriptor (so no uploaded byte stays outside the store) and unlinked while its path still names it. What can stay
 *  behind is an EMPTY temp in the folder the swap pointed at, or in the real folder the swap moved away. Likewise bytes
 *  stream into the temp's descriptor: if its folder is moved out mid-body they sit there until the recheck before the
 *  rename, which truncates them. The store's small bookkeeping files (a blob's `.lock`, a `.reserve` entry) are opened
 *  by path without this dance; the sweeps recheck the chain before every removal, and a reservation's release removes
 *  only the file it wrote (its inode). */
interface HeldDir { anchor: string; parts: string[]; path: string; real: string; ids: { dev: number; ino: number }[] }

const CHANGED = 'the file store changed while storing - try again'

function holdDir(s: Store, extra: string | null, create: boolean): HeldDir {
  const path = storeDir(s, extra, create)
  const parts = [...s.parts, ...(extra ? [extra] : [])], ids: { dev: number; ino: number }[] = []
  const a = lstatOf(s.anchor)
  if (!realDir(a)) throw new Refusal(409, CHANGED)
  ids.push({ dev: a!.dev, ino: a!.ino })
  let p = s.anchor
  for (const part of parts) {
    p = join(p, part)
    const st = lstatOf(p)
    if (!realDir(st)) throw new Refusal(409, CHANGED)
    ids.push({ dev: st!.dev, ino: st!.ino })
  }
  let real = ''
  try { real = realpathSync(path) } catch { throw new Refusal(409, CHANGED) }
  const held: HeldDir = { anchor: s.anchor, parts, path, real, ids }
  recheck(held)
  return held
}

/** The chain is still what `holdDir` found: the anchor and each directory below it a real directory (never a link), the
 *  same inode, and the folder's realpath the same - else 409, nothing written. */
function recheck(h: HeldDir): void {
  const same = (st: Stats | null, i: number) => realDir(st) && st!.dev === h.ids[i].dev && st!.ino === h.ids[i].ino
  if (!same(lstatOf(h.anchor), 0)) throw new Refusal(409, CHANGED)
  let p = h.anchor
  for (let i = 0; i < h.parts.length; i++) {
    p = join(p, h.parts[i])
    if (!same(lstatOf(p), i + 1)) throw new Refusal(409, CHANGED)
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

/** A small file written whole into the held folder: an exclusive temp, then renamed over `name` (both checked). */
function writeInside(h: HeldDir, id: string, name: string, text: string): void {
  const t = openInside(h, `${id}.${randomBytes(6).toString('hex')}.part`)
  try {
    writeAll(t.fd, Buffer.from(text)); fsyncSync(t.fd)
    renameInside(h, t.path, join(h.path, name), t.fd)
  } catch (e) { discard(t.path, t.fd); throw e } finally { closeSync(t.fd) }
}

/** Open `name` in the held folder for reading (a blob, a sidecar, a record): the chain rechecked right before the open;
 *  after it, the chain rechecked again and the file at the path the one just opened (`O_NOFOLLOW`, `fstat` a regular
 *  file) - so a folder or the anchor swapped for a link between the checks and the open never serves, touches or
 *  vouches for a byte from outside the store. Null when nothing (regular) is there and the chain is intact; a chain
 *  that moved throws 409, as a write's would. The descriptor is the caller's to close. */
function openIn(h: HeldDir, name: string): number | null {
  recheck(h)
  const p = join(h.path, name)
  const fd = openRegular(p)
  try {
    recheck(h)
    if (fd !== null && !ownedAt(p, fd)) throw new Refusal(409, CHANGED)
  } catch (e) { if (fd !== null) closeSync(fd); throw e }
  return fd
}

/** A small JSON file of the held folder (sidecar, record), through `openIn`: at most `max` bytes. */
function readSmallIn(h: HeldDir, name: string, max = 4096): string | null {
  const fd = openIn(h, name)
  if (fd === null) return null
  try { const size = fstatSync(fd).size; return size > max ? null : readN(fd, size).toString('utf8') } finally { closeSync(fd) }
}

/** A sidecar's contents, by the FileRef grammar (an image carries its size, nothing else does). */
function parseStored(text: string | null): Stored | null {
  if (text === null) return null
  let o: unknown
  try { o = JSON.parse(text) } catch { return null }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null
  const keys = Object.keys(o)
  if (keys.some((k) => !['type', 'size', 'w', 'h'].includes(k))) return null
  const s = o as Stored
  if (!validFileRef({ id: 'f-' + '0'.repeat(64), name: 'x', ...s }) || s.size > FILE_LIMITS.local.max) return null
  return { type: s.type, size: s.size, ...(s.w !== undefined ? { w: s.w, h: s.h } : {}) }
}

type Side = { state: 'none' } | { state: 'bad' } | { state: 'ok'; stored: Stored }
/** The sidecar of `id` in a held board folder: absent, not a regular file or not a sidecar ('bad'), or what it holds -
 *  read through `openIn` (a chain that moved throws 409). */
function readSidecar(h: HeldDir, id: string): Side {
  const k = kindAt(join(h.path, `${id}.json`))
  if (k === 'none') { recheck(h); return { state: 'none' } }
  const stored = k === 'file' ? parseStored(readSmallIn(h, `${id}.json`)) : null
  return stored ? { state: 'ok', stored } : { state: 'bad' }
}

/** A blob's uploaders (published only, plan specs/43 D10): `first` carries the charge and never changes; `keys` every
 *  account that uploaded these bytes to this board. Uncapped - bounded by the canvas's accounts (r2 #34). */
export interface UploadRecord { first: string; keys: string[] }
/** The record of `id` in a held board folder, read through `openIn`. */
const readRecord = (h: HeldDir, id: string): UploadRecord | null => parseRecord(readSmallIn(h, `${id}.by.json`, 1 << 20))
function parseRecord(text: string | null): UploadRecord | null {
  if (text === null) return null
  try {
    const o = JSON.parse(text)
    if (!o || typeof o.first !== 'string' || !KEY.test(o.first) || !Array.isArray(o.keys) || o.keys.some((k: unknown) => typeof k !== 'string' || !KEY.test(k))) return null
    return { first: o.first, keys: o.keys }
  } catch { return null }
}

/** A stored blob on a held board folder: its sidecar, and the bytes at its type's extension a regular file of the
 *  sidecar's size, both opened through `openIn` (the serve, the touch and every check read only the store's own
 *  files). Null when any part is missing, a link, or does not match; a chain that moved throws 409. `fd` is left open
 *  for the caller. */
function openStored(h: HeldDir, id: string): { stored: Stored; fd: number; path: string } | null {
  const side = readSidecar(h, id)
  if (side.state !== 'ok') return null
  const name = `${id}.${extOfType(side.stored.type)}`
  const fd = openIn(h, name)
  if (fd === null) return null
  if (fstatSync(fd).size !== side.stored.size) { closeSync(fd); return null }
  return { stored: side.stored, fd, path: join(h.path, name) }
}

/** sha256 of the whole of fd, as a file id. */
function idOf(fd: number, size: number): string {
  const h = createHash('sha256'), b = Buffer.alloc(Math.min(size, 1 << 20) || 1)
  let pos = 0
  while (pos < size) { const k = readSync(fd, b, 0, Math.min(b.length, size - pos), pos); if (k <= 0) break; h.update(b.subarray(0, k)); pos += k }
  return pos === size ? `f-${h.digest('hex')}` : ''
}

// ---- locks: an O_EXCL file naming its holder, released only by its holder -------------------------------------------

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
/** The pid a lock file names (`<token> <pid>`), or null for one this release did not write (a 0.42 token, garbage). */
const lockPid = (text: string | null): number | null => { const m = /^[0-9a-f]{24} (\d{1,10})$/.exec(text ?? ''); return m ? Number(m[1]) : null }

/** May this lock be taken over (plan section 2, r3)? Never from a live holder: only when the pid it names is gone, or
 *  when it names none (a 0.42 lock, garbage, or one still being written) and is older than 10 s. A link or folder
 *  planted where the lock goes always may (unlink removes the node, never a link's target). A lock older than ten
 *  minutes goes whatever its pid says: no section lasts that long, and a pid seen from another container on a shared
 *  volume is not proof of anything. */
function lockStale(p: string, st: Stats, now = Date.now()): boolean {
  if (!st.isFile()) return true
  const age = now - st.mtimeMs
  if (age > LOCK_CEILING_MS) return true
  const pid = lockPid(readSmall(p, 128))
  return pid === null ? age > LOCK_STALE_MS : !alive(pid)
}

/** Run `fn` under the lock file `p`, awaiting it before the release (plan section 2, r2 #36). Not boards.ts
 *  `takeFileLock`, whose release removes the path blindly: here the release re-reads the file and removes only its
 *  own. Waiting past 5 s answers 503. One order everywhere: the store lock, then a blob lock - a blob lock is never held
 *  while waiting for the store lock. */
export async function withLockAsync<T>(p: string, fn: () => T | Promise<T>): Promise<T> {
  const mine = `${randomBytes(12).toString('hex')} ${process.pid}`
  const by = Date.now() + LOCK_WAIT_MS
  for (;;) {
    try {
      const fd = openSync(p, constants.O_WRONLY | CREATE, 0o600)
      try { writeAll(fd, Buffer.from(mine)) } finally { closeSync(fd) }
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw new Refusal(500, 'the file store could not be locked')
      const st = lstatOf(p)
      if (st && lockStale(p, st)) {
        try { unlinkSync(p); continue } catch { /* someone else did, or a folder sits there: wait, then busy */ }
      }
      if (Date.now() > by) throw new Refusal(503, 'the file store is busy - try again')
      await sleep(5 + Math.floor(Math.random() * 10))
    }
  }
  try { return await fn() } finally {
    if (readSmall(p, 128) === mine) { try { unlinkSync(p) } catch { /* gone */ } }
  }
}

// ---- accounting: a scan under the store lock, and reservation files so processes see each other ----------------------

/** The real board folders under the store (grammar names, real directories). */
function boardDirs(files: string): { board: string; dir: string }[] {
  let names: string[] = []
  try { names = readdirSync(files) } catch { return [] }
  return names.filter((n) => validBoard(n)).map((n) => ({ board: n, dir: join(files, n) })).filter((d) => realDir(lstatOf(d.dir)))
}

/** What a blob of `size` bytes is charged on this store (D9: published, at least `minCharge`). */
const chargeOf = (s: Store, size: number) => Math.max(size, s.limits.minCharge ?? 0)

export interface Usage { charge: number; count: number; mine: { charge: number; count: number } }

/** What a scan learnt of each blob, per board folder (plan section 2, r2 #22: measured at 5000 files - reading 10 000
 *  small files is ~150-170 ms on this Mac, over the budget). Two facts never change on disk, so they are remembered:
 *  a sidecar is content-addressed (its id is the hash of the bytes, its type, size and image size follow from them),
 *  and a record's `first` never changes while the same record file (inode and mtime, `lstat`-ed on every scan) stands.
 *  Every scan still lists every board and `lstat`s every record, so a blob another process added or removed is counted
 *  as the disk says - the memo only spares re-reading what cannot have changed. */
interface Seen { stored: Stored; rec?: { ino: number; mtimeMs: number; first: string | null } }
const memo = new Map<string, Map<string, Seen>>()

/** What the canvas holds, read from disk (plan section 2, r2 #22): every sidecar's charge and count, and - for `key`, on
 *  a published store - the blobs whose record names it `first`. A sidecar is what a commit makes count; a blob with no
 *  record is the canvas's alone. */
export function storedUsage(s: Store, key?: string): Usage {
  const u: Usage = { charge: 0, count: 0, mine: { charge: 0, count: 0 } }
  const records = s.kind === 'published' && !!key
  const live = new Set<string>()
  for (const { dir } of boardDirs(s.dir)) {
    let names: string[] = []
    try { names = readdirSync(dir) } catch { continue }
    live.add(dir)
    const was = memo.get(dir) ?? new Map<string, Seen>()
    const now = new Map<string, Seen>()
    const have = new Set(names)
    for (const n of names) {
      if (!SIDECAR.test(n)) continue
      const id = n.slice(0, -5)
      let seen = was.get(id)
      if (!seen) {
        const st = parseStored(readSmall(join(dir, n)))
        if (!st) continue
        seen = { stored: st }
      }
      now.set(id, seen)
      const c = chargeOf(s, seen.stored.size)
      u.charge += c; u.count++
      if (!records || !have.has(`${id}.by.json`)) continue
      const rp = join(dir, `${id}.by.json`), rs = lstatOf(rp)
      if (!rs || !rs.isFile()) continue
      if (!seen.rec || seen.rec.ino !== rs.ino || seen.rec.mtimeMs !== rs.mtimeMs) seen.rec = { ino: rs.ino, mtimeMs: rs.mtimeMs, first: parseRecord(readSmall(rp, 1 << 20))?.first ?? null }
      if (seen.rec.first === key) { u.mine.charge += c; u.mine.count++ }
    }
    memo.set(dir, now)
  }
  for (const d of memo.keys()) if (d.startsWith(s.dir + sep) && !live.has(d)) memo.delete(d)
  return u
}

/** A reservation (plan section 2, r1 #6, r2 #23): `disk` the bytes the body may write, `charge` and `count` what the
 *  blob will add to the canvas's (and `key`'s) totals - 0 for a blob already stored on that board. `board` and `id`
 *  name the blob, so the orphan sweep never removes one an upload is still streaming a copy of (its reservation charged
 *  nothing for it); `proc` the process that wrote it (a pid can repeat across containers on one volume), so the turns
 *  of other processes are counted (`reserve`). Absent in what a 0.42 process wrote. */
interface Reservation { pid: number; at: number; until: number; key: string; disk: number; charge: number; count: number; proc?: string; board?: string; id?: string }
const nat = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0
/** this process's mark on the reservations it writes */
const PROC = randomBytes(8).toString('hex')
const optStr = (o: Record<string, unknown>, k: string, re: RegExp) => (typeof o[k] === 'string' && re.test(o[k] as string) ? { [k]: o[k] as string } : {})

function parseReservation(text: string | null): Reservation | null {
  let r: Record<string, unknown> | null = null
  try { r = JSON.parse(text ?? 'null') } catch { return null }
  if (!r || typeof r !== 'object' || !nat(r.pid) || typeof r.at !== 'number') return null
  if (nat(r.disk) && nat(r.charge) && nat(r.count) && typeof r.until === 'number' && typeof r.key === 'string')
    return { pid: r.pid, at: r.at, until: r.until, key: r.key, disk: r.disk, charge: r.charge, count: r.count, ...optStr(r, 'proc', /^[0-9a-f]{16}$/), ...optStr(r, 'board', /^[a-z0-9][a-z0-9-]{0,63}$/), ...optStr(r, 'id', FILE_ID) }
  // a 0.42 process's `{ size, pid, at, id }`: its body had 30 s, plus the minute
  if (nat(r.size)) return { pid: r.pid, at: r.at, until: r.at + FILE_LIMITS.local.bodyMs + RESERVE_GRACE_MS, key: 'local', disk: r.size, charge: r.size, count: 1 }
  return null
}

/** Every live reservation; a stale one (its process gone, past its own `until`, unreadable) is removed when `prune` -
 *  only through `held` (the `.reserve` folder as `holdDir` found it), its chain rechecked before each read and each
 *  removal (Codex code r1 #11): a swap of the anchor or a folder between the listing and the unlink throws a Refusal
 *  and removes nothing through it. */
function reservations(held: HeldDir | null, now = Date.now(), prune = true): Reservation[] {
  if (!held) return []
  const reserve = held.path
  let names: string[] = []
  try { names = readdirSync(reserve) } catch { return [] }
  const out: Reservation[] = []
  for (const n of names) {
    if (!RESERVATION.test(n)) continue
    const p = join(reserve, n)
    if (prune) recheck(held)
    const r = parseReservation(readSmall(p, 1024))
    if (!r || !alive(r.pid) || now > r.until) {
      if (!prune) continue
      // a malformed one younger than a second may be mid-write by its owner: left for the next look
      const st = lstatOf(p)
      if (r || !st || now - st.mtimeMs > 1000) { recheck(held); try { unlinkSync(p) } catch { /* gone */ } }
      continue
    }
    out.push(r)
  }
  return out
}

const sum = (rs: Reservation[], f: (r: Reservation) => number) => rs.reduce((a, r) => a + f(r), 0)
/** The disk's free bytes for this store (Infinity when the system cannot say). */
function freeOf(s: Store, dir: string): number {
  if (s.freeBytes) return s.freeBytes(dir)
  try { const f = statfsSync(dir); return Number(f.bavail) * Number(f.bsize) } catch { return Infinity }
}

/** Who an upload is for (plan section 2): `key` the account (one key locally); `exempt` the owner or operator, whom no
 *  per-person limit binds (D9). */
export interface Who { key: string; exempt?: boolean }

/** The canvas's charge (a) and count (c) take `charge` and `count` beside what is stored (`u`) and every live
 *  reservation (`held`) - else 507 `full`. */
function canvasRoom(s: Store, u: Usage, held: Reservation[], charge: number, count: number, canvasMax: number): void {
  if (u.charge + sum(held, (r) => r.charge) + charge > canvasMax) throw new Refusal(507, FULL_CANVAS, 'full')
  if (s.limits.files !== undefined && u.count + sum(held, (r) => r.count) + count > s.limits.files) throw new Refusal(507, FULL_CANVAS, 'full')
}
/** The person's charge and count (b) take them beside what they hold (`u.mine`) and their live reservations - else 507
 *  `mine`. Published, not exempt only (the caller's to decide). */
function personRoom(s: Store, u: Usage, held: Reservation[], charge: number, count: number, key: string): void {
  const L = s.limits, mine = held.filter((r) => r.key === key)
  if (L.perPerson !== undefined && u.mine.charge + sum(mine, (r) => r.charge) + charge > L.perPerson) throw new Refusal(507, FULL_MINE, 'mine')
  if (L.perPersonFiles !== undefined && u.mine.count + sum(mine, (r) => r.count) + count > L.perPersonFiles) throw new Refusal(507, FULL_MINE, 'mine')
}

const TOO_MANY = 'too many uploads at once - try again'

/** Reserve room for `id` (declared `size`) on the held board folder, under the store's lock (never held while bytes
 *  stream). Every upload reserves its disk; a blob new on that board reserves its charge and count too. Granted only
 *  when (plan section 2): (a) the canvas's charge, (c) its count and (d) the disk's free room (less every outstanding
 *  upload, less 64 MB) take it - else 507 `full`; (b) published and not exempt: the person's charge and count take it -
 *  else 507 `mine`. Totals are a scan of the disk inside the lock, so two processes on one volume never both pass a
 *  limit.
 *
 *  The turns too, on a published store (audit A): `takeSlot` counts this process's uploads in memory; every other
 *  process's live reservations on the volume (another `proc`) are added to them here, under the same lock, so a person's
 *  `uploads` and the canvas's `perCanvas` hold across processes - over them, 429 as a full queue. In one process this
 *  never refuses: its own reservations are never more than its turns. A local store keeps its turns per process (the
 *  dev server's and a CLI's `reply --file` each their own, 42 plan section 4). */
/** A reservation file as written: its path and its identity, so its release removes this file and no other; `dup` when
 *  it charged nothing (the blob was on the board), which the commit must make good if the blob is gone by then. */
interface Reserved { path: string; dev: number; ino: number; dup: boolean }
async function reserve(s: Store, h: HeldDir, id: string, size: number, who: Who, bodyMs: number, canvasMax: number): Promise<Reserved> {
  storeDir(s, '.reserve', true)
  return withLockAsync(join(s.dir, '.lock'), () => {
    // checked again inside the lock: the wait for it is a moment for the folder to be swapped
    const rh = holdDir(s, '.reserve', false), res = rh.path
    const now = Date.now()
    const isNew = readSidecar(h, id).state !== 'ok'
    const charge = isNew ? chargeOf(s, size) : 0, count = isNew ? 1 : 0
    const person = s.kind === 'published' && !who.exempt
    const held = reservations(rh, now)
    const L = s.limits
    if (s.kind === 'published') {
      const others = held.filter((r) => r.proc !== PROC), here = slotsOf.get(s.dir)
      if ((here?.active.get(who.key) ?? 0) + others.filter((r) => r.key === who.key).length > L.uploads ||
        (here?.total ?? 0) + others.length > L.perCanvas) throw new Refusal(429, TOO_MANY)
    }
    const u = storedUsage(s, person && isNew ? who.key : undefined)
    // a blob already on the board adds no charge and no count: only its temp copy's disk is asked about
    if (isNew) canvasRoom(s, u, held, charge, count, canvasMax)
    if (freeOf(s, res) - sum(held, (r) => r.disk) < size + DISK_HEADROOM) throw new Refusal(507, FULL_CANVAS, 'full')
    if (person && isNew) personRoom(s, u, held, charge, count, who.key)
    const p = join(res, `${randomBytes(12).toString('hex')}.json`)
    const r: Reservation = { pid: process.pid, at: now, until: now + bodyMs + RESERVE_GRACE_MS, key: who.key, disk: size, charge, count, proc: PROC, board: h.parts[h.parts.length - 1], id }
    recheck(rh)
    const fd = openSync(p, constants.O_WRONLY | CREATE, 0o600)
    try { writeAll(fd, Buffer.from(JSON.stringify(r))); const st = fstatSync(fd); return { path: p, dev: st.dev, ino: st.ino, dup: !isNew } } finally { closeSync(fd) }
  })
}
/** The reservation released: its path removed only while it still names the file this request wrote (same device and
 *  inode, a regular file) - wherever a moved folder took it, never anything else planted at that name. */
const unreserve = (r: Reserved | null) => {
  if (!r) return
  const st = lstatOf(r.path)
  if (st && st.isFile() && st.dev === r.dev && st.ino === r.ino) { try { unlinkSync(r.path) } catch { /* swept */ } }
}

// ---- concurrency: per key and per canvas, a queue in order, then 429 ---------------------------------------------

interface Slots { active: Map<string, number>; total: number; queue: { key: string; go: (ok: boolean) => void }[] }
const slotsOf = new Map<string, Slots>()
/** A turn to stream for `key` on this store (plan section 2): `uploads` at once per key, `perCanvas` across keys, `queue`
 *  waiting in order (the first that may go, goes), then null - 429. `wait` resolves true when granted, false when
 *  cancelled first. In this process: the CLI's own uploads are its own. On a published store `reserve` adds every other
 *  process's live reservations to these counts (audit A). */
function takeSlot(s: Store, key: string): { wait: Promise<boolean>; done: () => void } | null {
  const st: Slots = slotsOf.get(s.dir) ?? { active: new Map(), total: 0, queue: [] }
  slotsOf.set(s.dir, st)
  const L = s.limits
  const free = (k: string) => st.total < L.perCanvas && (st.active.get(k) ?? 0) < L.uploads
  const take = (k: string) => { st.total++; st.active.set(k, (st.active.get(k) ?? 0) + 1) }
  const pump = () => {
    for (let i = 0; i < st.queue.length && st.total < L.perCanvas;) {
      const w = st.queue[i]
      if (free(w.key)) { st.queue.splice(i, 1); take(w.key); w.go(true) } else i++
    }
  }
  let granted = false, over = false, go: (ok: boolean) => void = () => {}
  const wait = new Promise<boolean>((r) => { go = (ok) => { if (ok) granted = true; r(ok) } })
  const me = { key, go: (ok: boolean) => go(ok) }
  if (free(key) && !st.queue.length) { take(key); go(true) }
  else if (st.queue.length >= L.queue) return null
  else { st.queue.push(me); pump() }
  const done = () => {
    if (over) return
    over = true
    if (!granted) { const i = st.queue.indexOf(me); if (i >= 0) st.queue.splice(i, 1); go(false); return }
    st.total--
    const n = (st.active.get(key) ?? 1) - 1
    if (n > 0) st.active.set(key, n); else st.active.delete(key)
    pump()
  }
  return { wait, done }
}

// ---- the commit (steps 6 and 7), shared by the PUT, storeFile and storeExpected ---------------------------------------

/** The record of `id` with `key` added (first stays first), written whole under the blob's lock. */
function addUploader(h: HeldDir, id: string, key: string): void {
  const rec = readRecord(h, id)
  if (rec?.keys.includes(key)) return
  const next: UploadRecord = rec ? { first: rec.first, keys: [...rec.keys, key] } : { first: key, keys: [key] }
  if (kindAt(join(h.path, `${id}.by.json`)) === 'other') throw new Refusal(422, 'the file store holds a link or folder where a file goes')
  writeInside(h, id, `${id}.by.json`, JSON.stringify(next))
}

/** What these bytes are, as the store takes them: sniffed type, the image's size within the pixel limit - or 415. */
function storedOf(bytes: Buffer, rawName: string): Stored {
  const type: FileType | null = sniffType(bytes, rawName)
  if (!type) throw new Refusal(415, CANT)
  let wh: { w: number; h: number } | null = null
  if (previewable(type)) {
    // 42 D11: an image always carries its size, within the pixel limit
    wh = imageSize(bytes, type)
    if (!wh || tooLarge(wh)) throw new Refusal(415, CANT)
  }
  return { type, size: bytes.length, ...(wh ? { w: wh.w, h: wh.h } : {}) }
}

/** The temp file `tmp` (open as `fd`, its bytes `bytes`, already hashed to `id`) sniffed, sized and committed under the
 *  blob's lock. An existing blob: on a published store its record gains `by` first, then its touch clock is set, 200
 *  with its sidecar plus this name (the caller discards the temp). Else, in order (plan section 2): the record, the
 *  sidecar (temp, then rename), the bytes renamed into place with their clock set, 201 (the temp is gone). An upload is
 *  never answered before its record is on disk. A link or folder where a file goes is refused, never written through;
 *  every open and rename re-verifies the folder's chain, and a blob that cannot be placed takes its fresh sidecar
 *  with it.
 *
 *  `room` (audit D): given when the upload's reservation charged nothing - the blob was on the board then. If it is not
 *  any more (the orphan sweep of a process that does not know this reservation's blob, or a hand), this commit would
 *  make a blob nobody was charged for: so the store lock is taken first (the one order: store, then blob), and a blob
 *  new after all is placed only when the canvas's and the person's charge and count take it now - else 507, as the
 *  reservation would have answered. */
interface Room { s: Store; who: Who; canvasMax: number }
async function commit(h: HeldDir, id: string, tmp: string, fd: number, bytes: Buffer, rawName: string, by: string | null, room: Room | null = null): Promise<{ status: 200 | 201; ref: FileRef }> {
  const stored = storedOf(bytes, rawName)
  const name = cleanName(rawName, stored.type)
  const refOf = (s: Stored): FileRef => ({ id, name, type: s.type, size: s.size, ...(s.w !== undefined ? { w: s.w, h: s.h } : {}) })
  const dir = h.path
  recheck(h)
  const underBlob = () => withLockAsync(join(dir, `${id}.lock`), () => {
    recheck(h)
    const blob = join(dir, `${id}.${extOfType(stored.type)}`), side = join(dir, `${id}.json`)
    const bk = kindAt(blob), sc = readSidecar(h, id)
    if (bk === 'other' || (sc.state === 'bad' && kindAt(side) === 'other')) throw new Refusal(422, 'the file store holds a link or folder where a file goes')
    if (bk === 'file' && sc.state === 'ok' && sameStored(refOf(sc.stored), stored)) {
      const fd2 = openIn(h, `${id}.${extOfType(stored.type)}`)
      try {
        if (fd2 !== null && fstatSync(fd2).size === stored.size) {
          if (by) addUploader(h, id, by)
          recheck(h)
          const now = Date.now() / 1000
          futimesSync(fd2, now, now)
          return { status: 200 as const, ref: refOf(sc.stored) }
        }
      } finally { if (fd2 !== null) closeSync(fd2) }
    }
    // a sidecar still there is still counted (storedUsage reads sidecars): bytes lost under it are a repair that adds no
    // charge and no file, never a 507 at capacity (security verification r1)
    if (room && !(sc.state === 'ok' && sameStored(refOf(sc.stored), stored))) {
      // new after all: charged now, under the store lock this commit holds (every live reservation beside it - its own
      // charged nothing)
      const person = room.s.kind === 'published' && !room.who.exempt
      let held: Reservation[] = []
      try { held = reservations(holdDir(room.s, '.reserve', false), Date.now(), false) } catch (e) { if (!(e instanceof Refusal && e.status === 404)) throw e }
      const u = storedUsage(room.s, person ? room.who.key : undefined), charge = chargeOf(room.s, stored.size)
      canvasRoom(room.s, u, held, charge, 1, room.canvasMax)
      if (person) personRoom(room.s, u, held, charge, 1, room.who.key)
    }
    if (by) addUploader(h, id, by)
    // the sidecar first, then the bytes: an interruption between leaves a sidecar without bytes, which the sweep removes
    const s = openInside(h, `${id}.${randomBytes(6).toString('hex')}.json.part`)
    let placed = false
    try {
      writeAll(s.fd, Buffer.from(JSON.stringify(stored))); fsyncSync(s.fd)
      renameInside(h, s.path, side, s.fd)
      placed = true
      fsyncSync(fd)
      renameInside(h, tmp, blob, fd)
      // the touch clock starts at the commit (D3), whatever the temp's last write said
      const now = Date.now() / 1000
      futimesSync(fd, now, now)
      return { status: 201 as const, ref: refOf(stored) }
    } catch (e) {
      // the sidecar must not claim bytes that are not there (nor stay where a swapped folder pointed)
      discard(placed ? side : s.path, s.fd)
      throw e
    } finally { closeSync(s.fd) }
  })
  return room ? withLockAsync(join(room.s.dir, '.lock'), underBlob) : underBlob()
}

// ---- the touch (D3) ---------------------------------------------------------------------------------------------------

const BUSY = 'the file store is busy - try again'
/** An operational failure as the retryable answer: a 503 stays as it is, anything else (a lock that could not be made,
 *  a chain that moved under the lock, an fs error) becomes one. */
const busyOf = (e: unknown): Refusal => e instanceof Refusal && e.status === 503 ? e : new Refusal(503, BUSY)

/** Refresh a stored blob's touch clock (its mtime) under its lock, the chain rechecked: by a touch PUT, and by an
 *  accepted message naming it, so the orphan sweep never removes a blob between a check and its touch. The stored
 *  metadata, or null ONLY when the blob is genuinely not (whole, a regular file) on that board: no board folder, a link
 *  where a folder or file goes, no sidecar, bytes of the wrong size. Everything else - the lock not taken within 5 s,
 *  the lock not makeable, the chain changing under it, `futimes` failing - throws a 503 `Refusal` (Codex code r1 #6):
 *  a busy but intact file must never read as "upload it again". Never makes anything. */
export async function touchFile(s: Store, board: string, id: string): Promise<Stored | null> {
  if (!validBoard(board) || !FILE_ID.test(id)) return null
  let h: HeldDir
  try { h = holdDir(s, board, false) } catch (e) {
    // absent (404) or not a real folder (422): nothing there to attach
    if (e instanceof Refusal && (e.status === 404 || e.status === 422)) return null
    throw busyOf(e)
  }
  try {
    return await withLockAsync(join(h.path, `${id}.lock`), () => {
      recheck(h)
      const o = openStored(h, id)
      if (!o) return null
      try { const now = Date.now() / 1000; futimesSync(o.fd, now, now); return o.stored } finally { closeSync(o.fd) }
    })
  } catch (e) { throw busyOf(e) }
}

/** Did this account upload that blob to that board (its key in the record, D10)? */
export function uploadedBy(s: Store, board: string, id: string, key: string): boolean {
  if (!validBoard(board) || !FILE_ID.test(id)) return false
  try { return !!readRecord(holdDir(s, board, false), id)?.keys.includes(key) } catch { return false }
}

/** Is that blob (sidecar and bytes, whole) stored on that board? */
export function storedOn(s: Store, board: string, id: string): Stored | null {
  if (!validBoard(board) || !FILE_ID.test(id)) return null
  let o: { stored: Stored; fd: number } | null
  try { o = openStored(holdDir(s, board, false), id) } catch { return null }
  if (!o) return null
  closeSync(o.fd)
  return o.stored
}

// ---- the route ------------------------------------------------------------------------------------------------------

export interface FilesRouteOpts {
  /** the whole body's deadline (the store's `bodyMs`; shorter in tests) */
  bodyMs?: number
  /** the canvas's cap in bytes (the store's `canvas`; smaller in tests) */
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

/** A request answered before its whole body was read (a refusal after the auth): the rest of the body is read and
 *  dropped first - at most another `max` bytes and `ms` - so a client still sending gets the answer instead of a reset
 *  when the connection closes behind it (`connection: close`). A request with no body is answered at once. */
export function refuse(req: any, res: any, status: number, body: unknown, opts: { ms?: number; max?: number } = {}) {
  const ms = opts.ms ?? 2000, max = opts.max ?? FILE_LIMITS.local.max
  if (req.method !== 'PUT' && req.method !== 'POST') return send(res, status, body)
  if (req.complete || req.readableEnded || req.destroyed || !ms) return send(res, status, body, true)
  let n = 0, over = false
  const go = () => {
    if (over) return
    over = true
    clearTimeout(timer)
    req.off?.('data', onData); req.off?.('end', go); req.off?.('error', go); req.off?.('aborted', go)
    send(res, status, body, true)
  }
  const onData = (c: Buffer) => { n += c.length; if (n > max) go() }
  const timer = setTimeout(go, ms)
  req.on('data', onData); req.on('end', go); req.on('error', go); req.on('aborted', go)
  req.resume?.()
}
const early = (s: Store, req: any, res: any, status: number, body: unknown, ms = 2000) => refuse(req, res, status, body, { ms, max: s.limits.max })

/** RFC 5987 `filename*` value. */
const ext5987 = (s: string) => encodeURIComponent(s).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16).toUpperCase())

/** The local `PUT`, `GET` and `HEAD` on `files/<board>/<id>` (`path` is the part after `/__mv/api/`, `url` the parsed
 *  request URL): the owner's alone. True when it answered; false hands the request on (the API's 404). Everything under
 *  `files/` is answered here: a target that does not parse RAW is a 400, whatever `path` it normalised to. A published
 *  canvas's route is collab.ts's, with its own rights, over the same `putFile`, `touchPut` and `serveFile`. */
export async function filesRoute(s: Store, req: any, res: any, path: string, url: URL, opts: FilesRouteOpts = {}): Promise<boolean> {
  if (!path.startsWith('files/')) return false
  const target = parseFilesTarget(String(req.url ?? ''))
  if (!target) { send(res, 400, { error: 'bad file address' }, req.method === 'PUT'); return true }
  const { ownerGated } = await import('./api.ts')
  if (req.method === 'GET' || req.method === 'HEAD') {
    // as jam/picture: an <img> cannot send x-mv-c, so the owner's cookie plus a same-origin fetch (the browser's
    // Sec-Fetch-Site, which a page cannot forge) - a cross-site request never passes
    const site = String(req.headers['sec-fetch-site'] ?? '')
    if (!ownerGated(req) && !(cookieOf(req, 'mv_c') && (site === 'same-origin' || site === 'none'))) { send(res, 403, { error: 'forbidden' }); return true }
    serveFile(s, req, res, target.board, target.id, url)
    return true
  }
  if (req.method === 'PUT') {
    const token = opts.workToken?.()
    if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) { early(s, req, res, 403, { error: 'forbidden' }); return true }
    if (req.headers['x-mv-touch'] !== undefined) { await touchPut(s, req, res, target.board, target.id, () => true); return true }
    await putFile(s, req, res, target.board, target.id, { ...opts, key: 'local', exempt: true })
    return true
  }
  res.setHeader('allow', 'GET, HEAD, PUT')
  send(res, 405, { error: 'method not allowed' }, true)
  return true
}

/** GET/HEAD: the bytes of a stored blob on that board, whole (a Range or If-* header changes nothing), with its stored
 *  type, nosniff, the sandbox CSP, CORP same-origin, inline only for the four image types, never cached. The caller has
 *  decided the reader may see it. */
export function serveFile(s: Store, req: any, res: any, board: string, id: string, url: URL) {
  // the folder held and the blob and its sidecar opened through it (openIn): a folder or the anchor swapped for a link
  // between the checks and the open serves nothing from outside the store - it reads as not there
  let o: { stored: Stored; fd: number } | null
  try { o = openStored(holdDir(s, board, false), id) } catch { o = null }
  if (!o) return send(res, 404, { error: 'no such file' })
  let bytes: Buffer
  try { bytes = req.method === 'HEAD' ? Buffer.alloc(0) : readN(o.fd, o.stored.size) } finally { closeSync(o.fd) }
  if (req.method !== 'HEAD' && bytes.length !== o.stored.size) return send(res, 404, { error: 'no such file' })
  const asked = url.searchParams.get('name')
  const name = asked !== null && validName(asked) ? savedName(asked, o.stored.type) : `${id}.${extOfType(o.stored.type)}`
  res.statusCode = 200
  res.setHeader('content-type', o.stored.type)
  res.setHeader('content-length', String(o.stored.size))
  res.setHeader('x-content-type-options', 'nosniff')
  res.setHeader('content-security-policy', "default-src 'none'; sandbox")
  res.setHeader('cross-origin-resource-policy', 'same-origin')
  res.setHeader('content-disposition', `${previewable(o.stored.type) ? 'inline' : 'attachment'}; filename*=UTF-8''${ext5987(name)}`)
  res.setHeader('cache-control', 'private, no-store')
  res.end(req.method === 'HEAD' ? undefined : bytes)
}

const rawName = (req: any): string => { try { return decodeURIComponent(String(req.headers['x-mv-name'] ?? '')) } catch { return '' } }

/** The touch PUT (plan section 2): `x-mv-touch: 1` with `content-length: 0`, no body ever read. 200 with the FileRef
 *  (its name from `x-mv-name`) only when the blob is stored on that board and `mayAttach` says this caller may name it
 *  (D10); otherwise one 404 - missing and not theirs answer alike (D2). Its clock is set under its lock. */
export async function touchPut(s: Store, req: any, res: any, board: string, id: string, mayAttach: () => boolean): Promise<void> {
  if (req.headers['x-mv-touch'] !== '1' || String(req.headers['content-length'] ?? '') !== '0' || req.headers['transfer-encoding'] !== undefined)
    return early(s, req, res, 400, { error: 'a touch carries no body' })
  let stored: Stored | null = null
  // a busy or failing store is 503, retryable - never the 404 that means "upload it again" (Codex code r1 #6)
  try { stored = mayAttach() ? await touchFile(s, board, id) : null } catch (e) { const r = busyOf(e); return send(res, r.status, bodyOf(r)) }
  if (!stored) return send(res, 404, { error: 'no such file' })
  send(res, 200, { id, name: cleanName(rawName(req), stored.type), type: stored.type, size: stored.size, ...(stored.w !== undefined ? { w: stored.w, h: stored.h } : {}) })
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

/** The eight-step write path (42 plan section 4, 43 plan section 2). The grammars and the auth are the caller's; `who`
 *  the account the upload is for (its turn, its reservation and, on a published store, its uploader record). The board's
 *  folder is held (`holdDir`) at step 2 and re-verified before the temp is opened and before each rename. */
export async function putFile(s: Store, req: any, res: any, board: string, id: string, opts: FilesRouteOpts & Who) {
  const L = s.limits
  const cl = req.headers['content-length']
  let declared: number | null = null
  if (cl !== undefined) {
    if (!/^\d{1,16}$/.test(String(cl))) return early(s, req, res, 400, { error: 'bad content-length' })
    declared = Number(cl)
  }
  // step 3 (by the length): before anything is read or made
  if (declared !== null && declared > L.max) return early(s, req, res, 413, { error: overOf(s) })
  // step 2
  let h: HeldDir
  try { h = holdDir(s, board, true) } catch (e) { return early(s, req, res, e instanceof Refusal ? e.status : 500, { error: (e as Error).message }) }
  // step 4: a turn to stream in this process, then the reservation across processes
  const slot = takeSlot(s, opts.key)
  if (!slot) return early(s, req, res, 429, { error: 'too many uploads at once - try again' })
  let gone = false
  const onGone = () => { if (!res.writableEnded) { gone = true; slot.done() } }
  res.on?.('close', onGone)
  const bodyMs = opts.bodyMs ?? L.bodyMs
  let reservation: Reserved | null = null, tmp: string | null = null, fd: number | null = null
  try {
    if (!(await slot.wait) || gone) return
    try { reservation = await reserve(s, h, id, declared ?? L.max, opts, bodyMs, opts.canvasMax ?? L.canvas) } catch (e) {
      return early(s, req, res, e instanceof Refusal ? e.status : 500, e instanceof Refusal ? bodyOf(e) : { error: 'the file store could not reserve space' })
    }
    if (gone) return
    // step 5: an exclusive temp (`<id>.<random>.part`), hashed as it arrives - opened only once the folder's chain is
    // verified again, after the wait for a turn and a reservation
    try { ;({ path: tmp, fd } = openInside(h, `${id}.${randomBytes(6).toString('hex')}.part`)) } catch (e) {
      return early(s, req, res, e instanceof Refusal ? e.status : 500, { error: e instanceof Refusal ? e.message : 'the file could not be stored' })
    }
    const hash = createHash('sha256')
    const body = await streamBody(req, res, fd, hash, L.max, bodyMs)
    if (body.end === 'large') return early(s, req, res, 413, { error: overOf(s) })
    if (body.end === 'slow') return early(s, req, res, 408, { error: 'the upload took too long' }, 0)
    if (body.end === 'aborted' || gone) return
    if (declared !== null && body.size !== declared) return send(res, 400, { error: 'the file did not arrive whole' })
    if (`f-${hash.digest('hex')}` !== id) return send(res, 400, { error: 'the bytes do not match the file id' })
    // steps 6 and 7
    const bytes = readN(fd, body.size)
    const room = reservation.dup ? { s, who: { key: opts.key, exempt: opts.exempt }, canvasMax: opts.canvasMax ?? L.canvas } : null
    const r = await commit(h, id, tmp, fd, bytes, rawName(req), s.kind === 'published' ? opts.key : null, room)
    if (r.status === 201) tmp = null
    return send(res, r.status, r.ref)
  } catch (e) {
    if (e instanceof Refusal) return send(res, e.status, bodyOf(e))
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

/** The comment-write checks (42 plan section 4): every `files` a valid list of at most `perMessage`, every id a stored
 *  blob on THIS board whose sidecar matches the ref, and words or files on a create or reply that carries `files` (D7; a
 *  batch's whole rule is comments.ts `leavesContent`). Null = take them; else the answer to send (`missing` with 409).
 *  `log` is the board's log before these events: an event already in it is a retry the append drops, so not judged. */
export function checkMessageFiles(s: Store, board: string, incoming: CommentEvent[], log: CommentEvent[]): { status: number; error: string; missing?: string[] } | null {
  const per = s.limits.perMessage
  const have = new Set(log.map((e) => e?.id))
  const refs: FileRef[] = []
  for (const ev of incoming) {
    if (!ev || typeof ev !== 'object' || !('files' in ev)) continue
    if (typeof ev.id === 'string' && have.has(ev.id)) continue
    if (ev.type !== 'create' && ev.type !== 'reply' && ev.type !== 'edit') return { status: 400, error: 'files ride only on a comment, a reply or an edit' }
    const files: unknown = (ev as { files?: unknown }).files
    if (Array.isArray(files) && files.length > per) return { status: 400, error: `Over ${per} files` }
    if (!validFileRefs(files, per)) return { status: 400, error: 'a file in this message is not one this canvas stored' }
    if ((ev.type === 'create' || ev.type === 'reply') && !hasContent(ev)) return { status: 400, error: 'a comment needs words or files' }
    refs.push(...files)
  }
  if (!refs.length) return null
  if (!validBoard(board)) return { status: 400, error: 'bad board' }
  let h: HeldDir | null = null
  try { h = holdDir(s, board, false) } catch (e) { if (!(e instanceof Refusal) || (e.status !== 404 && e.status !== 422)) return { status: 503, error: BUSY } }
  const missing = new Set<string>()
  try {
    for (const ref of refs) {
      const side = h ? readSidecar(h, ref.id) : { state: 'none' as const }
      if (side.state === 'ok' && !sameStored(ref, side.stored)) return { status: 400, error: `${ref.name} does not match the file this canvas stored` }
      const o = h && side.state === 'ok' ? openStored(h, ref.id) : null
      if (o) closeSync(o.fd)
      else missing.add(ref.id)
    }
  } catch {
    // the folder's chain moved under the reads: busy, retryable - never the 409 that refuses for good
    return { status: 503, error: BUSY }
  }
  if (missing.size) return { status: 409, error: MISSING, missing: [...missing] }
  return null
}
/** The words of a 409 `{ missing }` (the outbox shows them, plan section 8). */
export const MISSING = 'a file is not on this canvas any more - upload it again'

// ---- for the CLI, the packet and sync -------------------------------------------------------------------------------

/** Is this ref a stored blob on that board, its sidecar matching? (packets and `comments list --json` list only these)
 *  `hash`: re-hash the bytes too (the packet does - a Codex run can write the store, 42 D1). Never makes anything. */
export function verifyRef(s: Store, board: string, ref: FileRef, opts: { hash?: boolean } = {}): boolean {
  if (!validBoard(board) || !validFileRef(ref)) return false
  let o: { stored: Stored; fd: number } | null
  try { o = openStored(holdDir(s, board, false), ref.id) } catch { return false }
  if (!o) return false
  try { return sameStored(ref, o.stored) && (!opts.hash || idOf(o.fd, o.stored.size) === ref.id) } catch { return false } finally { closeSync(o.fd) }
}

/** The blob's absolute path when `verifyRef` holds, else null. */
export function blobPath(s: Store, board: string, ref: FileRef): string | null {
  if (!verifyRef(s, board, ref)) return null
  return join(s.dir, board, `${ref.id}.${extOfType(ref.type)}`)
}

/** Commit `bytes` (already hashed to `id`) through the store's own turn, reservation and commit. */
async function storeBytes(s: Store, board: string, id: string, bytes: Buffer, name: string, who: Who): Promise<FileRef> {
  const slot = takeSlot(s, who.key)
  if (!slot) throw new Error('too many uploads at once - try again')
  let reservation: Reserved | null = null, tmp: string | null = null, fd: number | null = null
  try {
    await slot.wait
    const h = holdDir(s, board, true)
    reservation = await reserve(s, h, id, bytes.length, who, s.limits.bodyMs, s.limits.canvas)
    ;({ path: tmp, fd } = openInside(h, `${id}.${randomBytes(6).toString('hex')}.part`))
    writeAll(fd, bytes)
    const r = await commit(h, id, tmp, fd, bytes, name, s.kind === 'published' ? who.key : null, reservation.dup ? { s, who, canvasMax: s.limits.canvas } : null)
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

/** Store a file from disk through the same write path minus HTTP (`marver comments reply --file`): read, size-checked,
 *  hashed, sniffed, committed under the board. Throws with the refusal's words ("Over 25 MB", "Can't attach",
 *  "This canvas's storage is full"). `name` is the name as given (the server's rules clean it, 42 D6). */
export async function storeFile(s: Store, board: string, absPath: string, name: string, who: Who = { key: 'local', exempt: true }): Promise<FileRef> {
  if (!validBoard(board)) throw new Error(`not a board name: ${board}`)
  let src: number
  try { src = openSync(absPath, constants.O_RDONLY | NONBLOCK) } catch { throw new Error(`cannot read ${absPath}`) }
  let bytes: Buffer
  try {
    const st = fstatSync(src)
    if (!st.isFile()) throw new Error(CANT)
    if (st.size > s.limits.max) throw new Error(overOf(s))
    bytes = readN(src, st.size)
    if (bytes.length > s.limits.max) throw new Error(overOf(s))
  } finally { closeSync(src) }
  if (!bytes.length) throw new Error(CANT)
  const id = `f-${createHash('sha256').update(bytes).digest('hex')}`
  return storeBytes(s, board, id, bytes, name, who)
}

/** What a pull got wrong itself (its board, its ref, its bytes, its time): thrown on as a plain Error. */
class Unfit extends Error {}
/** A pull refused by THIS machine's store, not by its bytes (a turn, a reservation - full, busy -, a folder that moved,
 *  a write that failed): `storeExpected` takes its turn and reservation before it reads a byte, so such a refusal can
 *  come before the body was read at all - sync must not read that as "not the file" (a 24 h quarantine), only as "try
 *  again later". */
export class LocalStoreError extends Error {}

/** A pulled blob, trusted for nothing (plan section 7 "Pull", D11): its turn and its reservation taken FIRST (disk =
 *  `ref.size`, as any upload of that size), then `body` streamed into an exclusive temp in the held board folder - each
 *  chunk counted (cut past `min(ref.size, the store's max)`), hashed and written as it arrives, within `opts.ms` (60 s,
 *  from the call) - then verified: whole, the hash `ref.id`, the sniffed type, size and image size the ref's; and only
 *  then committed (Codex code r1 #12: never a whole-file buffer outside the slot and reservation). Throws, with what was
 *  wrong, on any mismatch or failure - the source cancelled, the temp emptied and removed, the reservation and the turn
 *  released: nothing of it stays. The committed ref (the ref's own name). */
export async function storeExpected(s: Store, board: string, ref: FileRef, body: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>, opts: { ms?: number } = {}): Promise<FileRef> {
  // one read at a time, each raced against what is left of the deadline; the source is cancelled on any way out
  const it: { next(): Promise<IteratorResult<Uint8Array>>; stop(): void } = typeof (body as ReadableStream<Uint8Array>).getReader === 'function'
    ? (() => { const r = (body as ReadableStream<Uint8Array>).getReader(); return { next: () => r.read() as Promise<IteratorResult<Uint8Array>>, stop: () => { void r.cancel().catch(() => {}) } } })()
    : (() => { const i = (body as AsyncIterable<Uint8Array>)[Symbol.asyncIterator](); return { next: () => i.next(), stop: () => { void i.return?.()?.catch?.(() => {}) } } })()
  let ended = false
  const who: Who = { key: 'local', exempt: true }
  let slot: { wait: Promise<boolean>; done: () => void } | null = null
  let reservation: Reserved | null = null, tmp: string | null = null, fd: number | null = null
  try {
    if (!validBoard(board)) throw new Unfit(`not a board name: ${board}`)
    if (!validFileRef(ref)) throw new Unfit('not a file reference')
    if (ref.size > s.limits.max) throw new Unfit(overOf(s))
    const cap = Math.min(ref.size, s.limits.max)
    const ms = opts.ms ?? 60_000
    const by = Date.now() + ms
    slot = takeSlot(s, who.key)
    if (!slot) throw new LocalStoreError('too many uploads at once - try again')
    if (!(await slot.wait)) throw new LocalStoreError('too many uploads at once - try again')
    const h = holdDir(s, board, true)
    reservation = await reserve(s, h, ref.id, ref.size, who, ms, s.limits.canvas)
    ;({ path: tmp, fd } = openInside(h, `${ref.id}.${randomBytes(6).toString('hex')}.part`))
    const hash = createHash('sha256')
    let size = 0
    for (;;) {
      const left = by - Date.now()
      if (left <= 0) throw new Unfit('the file took too long to arrive')
      let timer: ReturnType<typeof setTimeout> | undefined
      const next = it.next().catch((e: unknown) => { throw new Unfit((e as Error)?.message ?? String(e)) })
      const step = await Promise.race([next, new Promise<'slow'>((r) => { timer = setTimeout(() => r('slow'), left) })]).finally(() => clearTimeout(timer))
      if (step === 'slow') throw new Unfit('the file took too long to arrive')
      if (step.done) { ended = true; break }
      const c = Buffer.from(step.value)
      size += c.length
      if (size > cap) throw new Unfit('the file is larger than its reference says')
      hash.update(c)
      writeAll(fd, c)
    }
    if (size !== ref.size) throw new Unfit('the file did not arrive whole')
    if (`f-${hash.digest('hex')}` !== ref.id) throw new Unfit('the file does not match its reference')
    // what the temp holds, read back through its own descriptor: the bytes that were hashed
    const bytes = readN(fd, size)
    if (bytes.length !== size) throw new LocalStoreError('the file could not be read back')
    let stored: Stored
    try { stored = storedOf(bytes, ref.name) } catch { throw new Unfit('the file is not one a canvas takes') }
    if (!sameStored(ref, stored)) throw new Unfit('the file is not what its reference says')
    const r = await commit(h, ref.id, tmp, fd, bytes, ref.name, s.kind === 'published' ? who.key : null, reservation.dup ? { s, who, canvasMax: s.limits.canvas } : null)
    if (r.status === 201) tmp = null
    return r.ref
  } catch (e) {
    if (e instanceof Unfit) throw new Error(e.message)
    if (e instanceof LocalStoreError) throw e
    // anything else is this machine's store: a Refusal (full, busy, moved), a failed write
    throw new LocalStoreError((e as Error)?.message ?? String(e))
  } finally {
    if (!ended) it.stop()
    if (tmp && fd !== null) discard(tmp, fd)
    if (fd !== null) try { closeSync(fd) } catch { /* closed */ }
    unreserve(reservation)
    slot?.done()
  }
}

// ---- the sweeps and the capability --------------------------------------------------------------------------------

/** Remove what an interrupted write left behind, older than an hour (each server's start, then hourly): temp files
 *  (`*.part`, a link planted as one included - unlink removes the link, never its target), a sidecar whose bytes never
 *  arrived, an uploader record with no sidecar, a lock whose holder is gone; and stale reservations. Never follows a
 *  link, never leaves the store: each folder is held (`holdDir`, the anchor's identity included) and its chain rechecked
 *  before every read and every removal (Codex code r1 #11) - a folder or the data dir swapped for a link mid-sweep
 *  stops that folder's sweep, nothing removed through it. */
export function sweepFileTemps(s: Store, now = Date.now()): void {
  try { storeDir(s, null, false) } catch { return }
  for (const { board } of boardDirs(s.dir)) {
    try { sweepBoardTemps(holdDir(s, board, false), now) } catch { /* absent, or the chain moved: the next hour's */ }
  }
  try { reservations(holdDir(s, '.reserve', false), now) } catch { /* none, or the chain moved */ }
  try {
    const h = holdDir(s, null, false)
    const lock = join(h.path, '.lock'), ls = lstatOf(lock)
    if (ls && now - ls.mtimeMs > SWEEP_AGE_MS && lockStale(lock, ls, now)) { recheck(h); try { unlinkSync(lock) } catch { /* gone */ } }
  } catch { /* the chain moved */ }
}

/** One board folder's leftovers (`sweepFileTemps`), every look and every removal through the held chain. */
function sweepBoardTemps(h: HeldDir, now: number): void {
  const d = h.path
  let names: string[] = []
  try { names = readdirSync(d) } catch { return }
  const drop = (p: string) => { recheck(h); try { unlinkSync(p) } catch { /* gone */ } }
  for (const n of names) {
    recheck(h)
    const p = join(d, n)
    const st = lstatOf(p)
    if (!st || now - st.mtimeMs <= SWEEP_AGE_MS) continue
    if (n.endsWith('.part')) { drop(p); continue }
    if (/^f-[0-9a-f]{64}\.lock$/.test(n)) { if (lockStale(p, st, now)) drop(p); continue }
    if (RECORD.test(n)) {
      // a record whose blob never got (or lost) its sidecar
      if (kindAt(join(d, `${n.slice(0, -8)}.json`)) !== 'file' || !st.isFile()) drop(p)
      continue
    }
    if (SIDECAR.test(n)) {
      const id = n.slice(0, -5)
      const sd = st.isFile() ? parseStored(readSmallIn(h, n)) : null
      // a sidecar without its bytes (a commit cut between the two renames), or not a sidecar at all
      if (!sd || kindAt(join(d, `${id}.${extOfType(sd.type)}`)) !== 'file') drop(p)
    }
  }
}

/** Remove the blobs no live message names (plan section 5): for each board folder of the store, every blob not in
 *  `live(board)` (the references from that board's log on disk, read at sweep time - a board no longer published keeps
 *  what its log names) whose touch clock (its bytes' mtime, read again under its own lock) is older than 7 days: the
 *  sidecar, the uploader record, then the bytes, the chain rechecked before each, never following a link. The store
 *  lock is held per board and released every 200 removals, so a reservation never waits long behind a sweep. The ids
 *  removed. */
export async function removeOrphans(s: Store, live: (board: string) => ReadonlySet<string>, now = Date.now()): Promise<string[]> {
  try { storeDir(s, null, false) } catch { return [] }
  const removed: string[] = []
  for (const { board } of boardDirs(s.dir)) {
    let refs: ReadonlySet<string>
    try { refs = live(board) } catch { continue }       // a log that cannot be read keeps everything this round
    const decided = new Set<string>()
    for (let more = true; more;) {
      more = false
      try {
        await withLockAsync(join(s.dir, '.lock'), async () => {
          const h = holdDir(s, board, false)
          // a blob an upload is streaming a copy of stays (audit D): its reservation charged nothing for it, so removing it
          // now would let the commit make a blob nobody was charged for. Live by the clock, whatever `now` says.
          let streaming = new Set<string>()
          try {
            streaming = new Set(reservations(holdDir(s, '.reserve', false), Date.now(), false).filter((r) => r.board === board && r.id).map((r) => r.id!))
          } catch (e) { if (!(e instanceof Refusal && e.status === 404)) throw e }
          let names: string[] = []
          try { names = readdirSync(h.path) } catch { return }
          const ids = [...new Set(names.map((n) => BLOB_NAME.exec(n)?.[1]).filter((x): x is string => !!x))]
          let n = 0
          for (const id of ids) {
            if (refs.has(id) || decided.has(id) || streaming.has(id)) continue
            if (n >= SWEEP_BATCH) { more = true; return }
            decided.add(id)
            const gone = await withLockAsync(join(h.path, `${id}.lock`), () => {
              recheck(h)
              const side = readSidecar(h, id)
              const bytes = side.state === 'ok' ? join(h.path, `${id}.${extOfType(side.stored.type)}`) : null
              // the touch clock: the bytes' mtime; without bytes, the newest of what is left
              const clock = [bytes, join(h.path, `${id}.json`), join(h.path, `${id}.by.json`)]
                .map((p) => (p ? lstatOf(p) : null)).filter((st): st is Stats => !!st).map((st) => st.mtimeMs)
              const at = bytes && kindAt(bytes) === 'file' ? lstatOf(bytes)!.mtimeMs : Math.max(0, ...clock)
              if (now - at <= ORPHAN_AGE_MS) return false
              const order = [`${id}.json`, `${id}.by.json`, ...(bytes ? [`${id}.${extOfType((side as { stored: Stored }).stored.type)}`] : names.filter((x) => x.startsWith(`${id}.`) && BLOB_NAME.test(x) && !x.endsWith('.json')))]
              for (const f of order) {
                const p = join(h.path, f)
                if (kindAt(p) === 'none') continue
                recheck(h)
                try { unlinkSync(p) } catch { /* gone, or a folder: left */ }
              }
              return true
            })
            if (gone) { removed.push(id); n++ }
          }
        })
      } catch { /* the store changed or is busy: the next hour's */ }
    }
  }
  return removed
}

/** The store's generation (plan section 2): a random id written once to `<dir>/.gen` - a new volume is a new one, so
 *  sync's presence cache never trusts what another volume held. A published store makes its folder for it. */
export function storeGen(s: Store): string | undefined {
  try { storeDir(s, null, s.kind === 'published') } catch { return undefined }
  const p = join(s.dir, '.gen')
  const read = () => { const t = readSmall(p, 128)?.trim(); return t && /^[\w-]{1,64}$/.test(t) ? t : undefined }
  const have = read()
  if (have) return have
  if (kindAt(p) !== 'none') return undefined
  try {
    const fd = openSync(p, constants.O_WRONLY | CREATE, 0o600)
    try { writeAll(fd, Buffer.from(randomBytes(12).toString('hex'))); fsyncSync(fd) } finally { closeSync(fd) }
  } catch { /* another process made it first */ }
  return read()
}

/** What `GET /__mv/api/capabilities` adds (plan section 2): `{ files: { max, perMessage, uploads, gen?, full?,
 *  mineFull? } }`. `full`: the canvas (its charge, its count, or the disk) has less than one `max` file of room;
 *  `mineFull`: this person - never the owner or operator (`who.exempt`) - has less than one `max` file of room in their
 *  own allocation. `gen` on a published store only. */
export function filesCapability(s: Store, who?: Who): { files: FilesCap } {
  const L = s.limits
  let u: Usage = { charge: 0, count: 0, mine: { charge: 0, count: 0 } }, held: Reservation[] = [], disk = Infinity
  const person = s.kind === 'published' && !!who && !who.exempt
  try {
    storeDir(s, null, false)
    u = storedUsage(s, person ? who!.key : undefined)
    try { held = reservations(holdDir(s, '.reserve', false), Date.now(), false) } catch { held = [] }
    disk = freeOf(s, s.dir)
  } catch { /* no store yet: all room */ }
  const room = L.max
  const full = u.charge + sum(held, (r) => r.charge) + Math.max(room, L.minCharge ?? 0) > L.canvas ||
    (L.files !== undefined && u.count + sum(held, (r) => r.count) + 1 > L.files) ||
    disk - sum(held, (r) => r.disk) < room + DISK_HEADROOM
  let mineFull = false
  if (person) {
    const mine = held.filter((r) => r.key === who!.key)
    mineFull = (L.perPerson !== undefined && u.mine.charge + sum(mine, (r) => r.charge) + room > L.perPerson) ||
      (L.perPersonFiles !== undefined && u.mine.count + sum(mine, (r) => r.count) + 1 > L.perPersonFiles)
  }
  const gen = s.kind === 'published' ? storeGen(s) : undefined
  return { files: { max: L.max, perMessage: L.perMessage, uploads: L.uploads, ...(gen ? { gen } : {}), ...(full ? { full: true } : {}), ...(mineFull ? { mineFull: true } : {}) } }
}
