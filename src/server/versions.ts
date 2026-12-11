/**
 * Versions kept by Marver (0.44, spec 44 V). Before a Live Jam run changes a scene, the scene as it was is copied to
 * design/scenes/<scene>-v<N>/ and pinned as its own band on an archive board - the chat round's procedure
 * (instructions/iterate.md), done by Marver, so every round is one board away and a restore is itself undoable.
 *
 * One version per round (R6): a run joins the version a batch still running on the scene holds, keeps none when the
 * scene is unchanged since its newest version, else takes the next number. "Unchanged" is the version's fingerprint
 * (R3): a hash of every file of the live scene as it was copied, drawings left out, so a deletion counts and nothing
 * done to mtimes can fool it; a version made in chat before 0.44 has no marker and falls back to the mtime rule.
 *
 * One lock per scene across processes (R1): design/.local/jam/versions/<scene>.lock names its holder's pid and is
 * taken from it only once that process is dead, never for its age. The daemon and `marver version` both go through
 * `keepVersion`, which takes it; which batch holds a version is written to its marker before the lock is let go.
 *
 * The copy is built in a temp folder the watcher ignores: its number is chosen first, every link and title rewritten
 * for it, then it is renamed into place whole (R2) - over an empty folder it claimed first, never over one someone
 * made (r1 #5): a target made meanwhile drops the copy, which is made again for the next number. Its marker names the board it belongs on and says whether it is pinned there yet (R4):
 * a version kept and never pinned (the board write failed, a crash) is pinned by the next call or the next daemon
 * boot. Files outside the scene folder stay live (R5); the version's brief says so.
 */
import { constants, lstatSync, readdirSync, readFileSync } from 'node:fs'
import { copyFile, link, lstat, mkdir, readdir, readFile, rename, rm, rmdir, stat, unlink, writeFile } from 'node:fs/promises'
import { createHash, randomBytes } from 'node:crypto'
import { dirname, join } from 'node:path'
import { BoardChanged, boardLock, boardsInOrder, checkBoardsDir, checkRealDirs, frameNodes, isRegularFile, nodeExists, parseBoard, readRegistry, shellWord, takeFileLock, unpinFrames, type UnpinRun } from './boards.ts'
import { extractMeta, frontMatter, sceneBrief } from './manifest.ts'

/** The most a scene folder may hold for Marver to keep a version of it. */
export const VERSION_CAP = 200 * 1024 * 1024
/** A Marver version's marker, in the version's own folder. */
export const MARKER = '_version.json'
const VERSION_NAME = /^(.+)-v(\d+)$/
const SCENE_NAME = /^[\w@+-][\w.@+-]*$/
const FRAME_EXT = /\.(tsx|jsx|html)$/
const TEXT_FILE = /\.(tsx|jsx|ts|js|mjs|cjs|html|htm|md|mdx|css|json|svg|txt|ya?ml)$/i

/** Which batch holds a version, by the process that runs it: a run beside it on the same scene joins it. */
export interface Holder { batch: string; pid: number }
export interface VersionMarker {
  base: string; n: number; at: number
  /** the round it was kept before: a capture's name, a tag's words */
  before?: string
  fingerprint: string
  /** the archive board it belongs on, named from the start */
  board: string
  /** false until that board's write succeeded */
  pinned: boolean
  holders?: Holder[]
  /** a version made in chat, given a marker as a run started from it (r1 #3) */
  adopted?: boolean
}
export interface KeepOpts {
  /** what the round is (the brief names it); none - a round started in chat */
  before?: string
  /** the batch that will edit the scene: written to the marker, so a run beside it joins */
  holder?: Holder
  /** is a holder still running or delivering? Default: its process is alive and is not this one */
  running?: (h: Holder) => boolean
  /** the version a card's earlier run kept (R7): joined while it exists */
  join?: number
  now?: number
  /** how long to wait for the scene's lock */
  wait?: number
  /** tests: the size cap, and a call just before the number is claimed (to make a target appear) */
  cap?: number
  beforeRename?: (target: string) => void | Promise<void>
}
/** A version the run starts from: taken now, joined (a batch beside it holds it), or the newest one when nothing
 *  changed since. `frames` are the version's frames; `unpinned` says why its board does not show it yet. */
export interface Kept { scene: string; n: number; board: string; how: 'took' | 'joined' | 'unchanged'; frames: string[]; unpinned?: string }
export type KeepResult = Kept | { scene: string; error: string }

const scenesDir = (root: string) => join(root, 'design', 'scenes')
const workDir = (root: string) => join(root, 'design', '.local', 'jam', 'versions')
const isDir = (p: string): boolean => { try { return lstatSync(p).isDirectory() } catch { return false } }
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/** Is this scene a kept version - a Marver one (its marker), or one named `<base>-v<N>` beside its base? */
export function isVersionScene(root: string, scene: string): boolean {
  if (!scene || !SCENE_NAME.test(scene)) return false
  if (isRegularFile(join(scenesDir(root), scene, MARKER))) return true
  const m = VERSION_NAME.exec(scene)
  return !!m && isDir(join(scenesDir(root), m[1]))
}
/** Every version scene, read once (a caller that asks about many frames). */
export function versionScenes(root: string): Set<string> {
  let names: string[]
  try { names = readdirSync(scenesDir(root)) } catch { return new Set() }
  const all = new Set(names)
  return new Set(names.filter((n) => {
    if (n.startsWith('.')) return false
    const m = VERSION_NAME.exec(n)
    return (!!m && all.has(m[1]) && isDir(join(scenesDir(root), m[1]))) || isRegularFile(join(scenesDir(root), n, MARKER))
  }))
}
/** The numbers of a scene's versions, oldest first. */
export function versionsOf(root: string, base: string): number[] {
  let names: string[]
  try { names = readdirSync(scenesDir(root)) } catch { return [] }
  return names.flatMap((n) => { const m = VERSION_NAME.exec(n); return m && m[1] === base && isDir(join(scenesDir(root), n)) ? [Number(m[2])] : [] }).sort((a, b) => a - b)
}
/** A frame's own file: its .tsx, .jsx or .html (a drawing is none). */
export function frameFileOf(root: string, frame: string): string | null {
  for (const ext of ['tsx', 'jsx', 'html']) { const f = join(scenesDir(root), `${frame}.${ext}`); if (isRegularFile(f)) return f }
  return null
}
export function readMarker(root: string, scene: string): VersionMarker | null {
  try {
    const m = JSON.parse(readFileSync(join(scenesDir(root), scene, MARKER), 'utf8')) as VersionMarker
    return m && typeof m === 'object' && typeof m.base === 'string' && typeof m.fingerprint === 'string' && typeof m.board === 'string' ? m : null
  } catch { return null }
}
async function writeMarker(dir: string, m: VersionMarker): Promise<void> {
  const file = join(dir, MARKER), tmp = join(dir, `.${MARKER}.${randomBytes(6).toString('hex')}.tmp`)
  const { holders, ...rest } = m
  await writeFile(tmp, JSON.stringify({ ...rest, ...(holders?.length ? { holders } : {}) }, null, 2) + '\n', { flag: 'wx' })
  await rename(tmp, file)
}

// ---- the scene's files ------------------------------------------------------------------------------

interface SceneFile { rel: string; abs: string; size: number }
/** Every file a version copies, path order: dot entries and links skipped (a link is never followed), and drawings
 *  left out - an .excalidraw file and its own note (a drawing is versioned by its revisions, never by a scene copy). */
async function sceneFiles(dir: string, rel = '', out: SceneFile[] = []): Promise<SceneFile[]> {
  const entries = (await readdir(join(dir, rel), { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  const names = new Set(entries.map((e) => e.name))
  for (const e of entries) {
    if (e.name.startsWith('.') || e.isSymbolicLink()) continue
    const r = rel ? `${rel}/${e.name}` : e.name
    if (e.isDirectory()) { await sceneFiles(dir, r, out); continue }
    if (!e.isFile() || e.name.endsWith('.excalidraw') || (!rel && e.name === MARKER)) continue
    if (e.name.endsWith('.note.md')) {
      const base = e.name.slice(0, -'.note.md'.length)
      if (names.has(`${base}.excalidraw`) && !['tsx', 'jsx', 'html'].some((x) => names.has(`${base}.${x}`))) continue
    }
    out.push({ rel: r, abs: join(dir, r), size: (await lstat(join(dir, r))).size })
  }
  return out
}
const fingerprintOf = (rows: { rel: string; size: number; hash: string }[]): string =>
  sha(JSON.stringify([...rows].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0)).map((r) => [r.rel, r.size, r.hash])))
/** The live scene's fingerprint now: what a version records of it as copied. */
export async function sceneFingerprint(root: string, scene: string): Promise<string> {
  const rows: { rel: string; size: number; hash: string }[] = []
  for (const f of await sceneFiles(join(scenesDir(root), scene))) { const b = await readFile(f.abs); rows.push({ rel: f.rel, size: b.length, hash: sha(b) }) }
  return fingerprintOf(rows)
}
/** Whether the live scene is still exactly what version `n` recorded. False when either cannot be read. */
export async function sameAsVersion(root: string, scene: string, n: number): Promise<boolean> {
  const was = readMarker(root, `${scene}-v${n}`)?.fingerprint
  return !!was && was === await sceneFingerprint(root, scene).catch(() => null)
}
/** A version made without a marker (in chat, before 0.44): unchanged when its newest file is at least as new as the
 *  live scene's newest (iterate.md's rule). */
async function unchangedByTime(root: string, scene: string, version: string): Promise<boolean> {
  const newest = async (dir: string) => { let t = 0; for (const f of await sceneFiles(dir)) t = Math.max(t, (await stat(f.abs)).mtimeMs); return t }
  return (await newest(join(scenesDir(root), version))) >= (await newest(join(scenesDir(root), scene)))
}
/** The frames a version folder holds, as ids, in path order (an `_` file or folder is no frame). */
export function versionFrames(root: string, version: string): string[] {
  const out: string[] = []
  const walk = (rel: string) => {
    let entries: import('node:fs').Dirent[]
    try { entries = readdirSync(join(scenesDir(root), version, rel), { withFileTypes: true }) } catch { return }
    for (const e of entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
      if (e.name.startsWith('.') || e.name.startsWith('_') || e.isSymbolicLink()) continue
      const r = rel ? `${rel}/${e.name}` : e.name
      if (e.isDirectory()) walk(r)
      else if (e.isFile() && FRAME_EXT.test(e.name)) out.push(`${version}/${r.replace(FRAME_EXT, '')}`)
    }
  }
  walk('')
  return out
}

// ---- what the copy rewrites ---------------------------------------------------------------------------

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** Every id reference inside the copy re-pointed to it: `data-goto`, Markdown `goto:` links and a scene-qualified
 *  `meta.of` - a quote (any kind) or `goto:` right before `<scene>/`. Exact: `ads/` never matches `ads-proposal/`, and
 *  a relative import (`../_kit`) is never touched - the copy is a sibling at the same depth, so it still resolves. */
export function rewriteRefs(text: string, scene: string, to: string): string {
  return text.replace(new RegExp(`(['"\`]|goto:)${esc(scene)}/`, 'g'), `$1${to}/`)
}
/** A frame's literal `meta.title` with " · v<N>" after it - or null to leave the file as it is: no literal title (a
 *  computed one, or none: the id carries -v<N>), one already suffixed, or a rewrite `extractMeta` does not read back. */
export function retitle(src: string, n: number): string | null {
  const title = extractMeta(src).title
  if (!title || /\s·\sv\d+$/.test(title)) return null
  const m = /export\s+const\s+meta\s*=\s*\{/.exec(src)
  if (!m) return null
  const from = m.index + m[0].length
  const t = /(^|[{,\s])(title|'title'|"title")(\s*:\s*)('(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\.|[^`\\])*`)/.exec(src.slice(from))
  if (!t) return null
  const want = `${title} · v${n}`
  const at = from + t.index
  const out = src.slice(0, at) + t[1] + t[2] + t[3] + JSON.stringify(want) + src.slice(at + t[0].length)
  return extractMeta(out).title === want ? out : null
}
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec']
const when = (at: number) => { const d = new Date(at); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()} at ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}` }
/** The version's `_brief.md`: its title " · v<N>", and a first paragraph (its description) on when and why it was
 *  kept; the rest of the live brief follows as it was. */
export function versionBrief(text: string | null, title: string, n: number, at: number, before?: string): string {
  const lines = (text ?? '').replace(/^﻿/, '').split(/\r?\n/)
  const fm = frontMatter(lines)
  const kept = fm.end ? lines.slice(1, Math.max(1, fm.end - 1)).filter((l) => !/^title\s*:/.test(l.trim())) : []
  const body = lines.slice(fm.end)
  while (body.length && !body[0].trim()) body.shift()
  const why = before ? `before the Live Jam round "${before.replace(/\s+/g, ' ').trim().slice(0, 80)}"` : 'before a round in chat'
  const para = `Kept by Marver on ${when(at)}, ${why}. Shared files outside this folder are live, not frozen.`
  return [...['---', `title: ${JSON.stringify(`${title} · v${n}`)}`, ...kept, '---', '', para], ...(body.length ? ['', ...body] : [])].join('\n').replace(/\n+$/, '') + '\n'
}

// ---- the lock ---------------------------------------------------------------------------------------------

const chains = new Map<string, Promise<unknown>>()
/** One keeper of a scene at a time: in this process the calls queue, and across processes the lock file names its
 *  holder - waited for while that process lives, taken back once it died. */
export function withVersionLock<T>(root: string, scene: string, wait: number, fn: () => Promise<T>): Promise<T> {
  const key = `${root}\0${scene}`
  const run = (chains.get(key) ?? Promise.resolve()).then(() => fileLocked(root, scene, wait, fn))
  const tail = run.catch(() => {})
  chains.set(key, tail)
  void tail.then(() => { if (chains.get(key) === tail) chains.delete(key) })
  return run
}
async function fileLocked<T>(root: string, scene: string, wait: number, fn: () => Promise<T>): Promise<T> {
  const release = await takeVersionLock(root, scene, wait)
  try { return await fn() } finally { await release() }
}
/** Tests: two takers in one process stand for two processes - each its own pid and its own view of who lives - and
 *  a pause right before a dead holder's lock is removed. */
export interface LockOpts { pid?: number; alive?: (pid: number) => boolean; beforeRob?: (lock: string) => void | Promise<void> }
/** Put a file at `p` with its whole content, only if nothing is there: written aside, then linked into place (a link
 *  never replaces), so a lock is never seen half-written. False when one is there. */
async function placeFile(p: string, body: string): Promise<boolean> {
  const tmp = `${p}.${randomBytes(6).toString('hex')}.tmp`
  await writeFile(tmp, body, { flag: 'wx', mode: 0o600 })
  try { await link(tmp, p); return true }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return false; throw e }
  finally { await rm(tmp, { force: true }).catch(() => {}) }
}
/** Take the scene's lock across processes; resolves to its release. */
export async function takeVersionLock(root: string, scene: string, wait: number, lo: LockOpts = {}): Promise<() => Promise<void>> {
  const de = checkRealDirs(root, [[join(root, 'design'), 'design'], [join(root, 'design', '.local'), 'design/.local']])
  if (de) throw new Error(de)
  await mkdir(workDir(root), { recursive: true })
  const p = join(workDir(root), `${scene}.lock`)
  const me = lo.pid ?? process.pid, alive = lo.alive ?? pidAlive
  const mine = `${me} ${randomBytes(8).toString('hex')}`
  const t0 = Date.now()
  while (!(await placeFile(p, mine))) {
    if (!(await holderLives(p, me, alive, lo))) continue   // it was let go, or taken back from the dead: try again
    if (Date.now() - t0 >= wait) throw new Error(`another version of ${scene} is being kept - try again`)
    await sleep(40)
  }
  return async () => { try { if (await readFile(p, 'utf8') === mine) await unlink(p) } catch { /* already gone */ } }
}
/** Does the holder of the lock file `p` live? A dead one's lock is taken back here, and false said. Taking it back is
 *  one taker's alone (r1 #1): reading, finding it dead and removing it are three steps, and a second taker between them
 *  would remove the fresh lock the first one took. So the taker first places a guard named for what it read - only one
 *  can - reads the lock again under it, removes it only if unchanged, then lets the guard go. No one else removes that
 *  lock meanwhile (its holder is dead), and no one makes a new one while it is there; a taker that comes later reads a
 *  lock that changed, and leaves it. A guard whose own holder died is taken back the same way. */
async function holderLives(p: string, me: number, alive: (pid: number) => boolean, lo: LockOpts, depth = 0): Promise<boolean> {
  let held: string
  try { held = await readFile(p, 'utf8') } catch { return false }   // let go meanwhile
  // (an empty one is from an older build, still writing - unless it said nothing for a while)
  if (!held) { try { if (Date.now() - (await lstat(p)).mtimeMs < 5_000) return true } catch { return false } }
  const pid = Number(held.split(' ')[0])
  // only this process's chain holds it here, so one naming this pid is left from an earlier process with that pid
  if (Number.isSafeInteger(pid) && pid > 0 && pid !== me && alive(pid)) return true
  if (depth > 3) return true   // guards of guards of guards: wait, never guess
  const guard = `${p}.r-${sha(held).slice(0, 16)}`
  const gm = `${me} ${randomBytes(8).toString('hex')}`
  if (!(await placeFile(guard, gm))) return holderLives(guard, me, alive, lo, depth + 1)
  try {
    let now: string | null = null
    try { now = await readFile(p, 'utf8') } catch { /* gone */ }
    if (now === held) { await lo.beforeRob?.(p); await unlink(p) }
  } finally {
    try { if (await readFile(guard, 'utf8') === gm) await unlink(guard) } catch { /* gone */ }
  }
  return false
}

// ---- keeping a version ------------------------------------------------------------------------------------

/**
 * The version a run of `scene` starts from (R6): joined when a card's earlier run kept one (`join`) or a batch still
 * running on the scene holds one (any of its versions); the newest when the scene is unchanged since it; else a new one, copied,
 * rewritten and pinned on the archive board. Never throws: a failure is a reason, and the run goes on without one.
 */
export async function keepVersion(root: string, scene: string, o: KeepOpts = {}): Promise<KeepResult> {
  if (!SCENE_NAME.test(scene) || scene === 'archive') return { scene, error: `"${scene}" is not a scene` }
  if (isVersionScene(root, scene)) return { scene, error: `${scene} is a kept version - keep its live scene` }
  // first, any version a crash or a failed write left off its board (R4): pinned before a newer one, so the bands
  // stay oldest first (each under its own scene's lock, taken and let go in turn)
  await pinPending(root).catch(() => 0)
  try { return await withVersionLock(root, scene, o.wait ?? 60_000, () => keepLocked(root, scene, o)) }
  catch (e) { return { scene, error: (e as Error).message } }
}

async function keepLocked(root: string, scene: string, o: KeepOpts): Promise<KeepResult> {
  const design = join(root, 'design'), src = join(scenesDir(root), scene)
  if (checkRealDirs(root, [[design, 'design'], [scenesDir(root), 'design/scenes'], [src, `design/scenes/${scene}`]])) return { scene, error: 'a link in the scene folder leads elsewhere' }
  if (!isDir(src)) return { scene, error: `there is no scene ${scene}` }
  const running = o.running ?? ((h: Holder) => h.pid !== process.pid && pidAlive(h.pid))
  const have = versionsOf(root, scene)
  if (o.join !== undefined && have.includes(o.join)) return hold(root, scene, o.join, 'joined', o, running)
  // a version a batch still running on the scene holds - any of them, not only the newest (r1 #4: a retry holds the
  // older one its card kept): this run is part of that round. The newest such, if two are held.
  for (const n of [...have].reverse()) {
    if (readMarker(root, `${scene}-v${n}`)?.holders?.some((h) => (!o.holder || h.batch !== o.holder.batch) && running(h))) return hold(root, scene, n, 'joined', o, running)
  }
  const newest = have.at(-1)
  if (newest !== undefined) {
    const name = `${scene}-v${newest}`
    const mk = readMarker(root, name)
    if (mk ? mk.fingerprint === await sceneFingerprint(root, scene) : await unchangedByTime(root, scene, name)) return hold(root, scene, newest, 'unchanged', o, running)
  }
  return take(root, scene, (newest ?? 0) + 1, o)
}

/** A version this run starts from without copying: its holder written to its marker before the lock is let go,
 *  holders no longer running dropped. A version made in chat has no marker: it is given one as it is adopted (r1 #3),
 *  or a run beside this one would never see it held. Adopted unchanged, its fingerprint is the live scene's now (equal
 *  to it, by the mtime rule); joined, none - the scene has changed since. Pinned: a chat version is never Marver's to
 *  pin. */
async function hold(root: string, scene: string, n: number, how: 'joined' | 'unchanged', o: KeepOpts, running: (h: Holder) => boolean): Promise<Kept> {
  const name = `${scene}-v${n}`
  const mk = readMarker(root, name)
  const board = mk?.board ?? archiveBoardFor(root, scene)
  if (o.holder) {
    const was = mk ?? { base: scene, n, at: o.now ?? Date.now(), fingerprint: how === 'unchanged' ? await sceneFingerprint(root, scene) : '', board, pinned: true, adopted: true }
    const holders = [...(was.holders ?? []).filter((h) => h.batch !== o.holder!.batch && running(h)), o.holder]
    await writeMarker(join(scenesDir(root), name), { ...was, holders }).catch(() => {})
  }
  return { scene, n, board, how, frames: versionFrames(root, name) }
}

async function take(root: string, scene: string, first: number, o: KeepOpts): Promise<KeepResult> {
  const src = join(scenesDir(root), scene)
  const files = await sceneFiles(src)
  if (files.reduce((s, f) => s + f.size, 0) > (o.cap ?? VERSION_CAP)) return { scene, error: 'the scene folder is over 200 MB' }
  const board = archiveBoardFor(root, scene)
  const at = o.now ?? Date.now()
  const title = sceneBrief(root, scene).title ?? scene
  await mkdir(workDir(root), { recursive: true })
  let n = first
  for (let tries = 0; tries < 20; tries++, n++) {
    while (nodeExists(join(scenesDir(root), `${scene}-v${n}`))) n++
    const name = `${scene}-v${n}`
    const tmp = join(workDir(root), `tmp-${randomBytes(6).toString('hex')}`)
    try {
      // the copy, rewritten for its number: links into the scene now lead into the version, frame titles say it
      const rows: { rel: string; size: number; hash: string }[] = []
      for (const f of files) {
        let buf: Buffer
        try { buf = await readFile(f.abs) } catch { continue }   // gone since it was listed
        rows.push({ rel: f.rel, size: buf.length, hash: sha(buf) })
        const dst = join(tmp, f.rel)
        await mkdir(dirname(dst), { recursive: true })
        if (TEXT_FILE.test(f.rel) && !buf.includes(0)) {
          let text = rewriteRefs(buf.toString('utf8'), scene, name)
          const parts = f.rel.split('/')
          if (/\.(tsx|jsx)$/.test(f.rel) && !parts.some((x) => x.startsWith('_'))) text = retitle(text, n) ?? text
          await writeFile(dst, text)
        } else await copyFile(f.abs, dst, constants.COPYFILE_FICLONE)
      }
      let brief: string | null = null
      try { brief = await readFile(join(tmp, '_brief.md'), 'utf8') } catch { /* none: one is written */ }
      await writeFile(join(tmp, '_brief.md'), versionBrief(brief, title, n, at, o.before))
      const holders = o.holder ? [o.holder] : []
      await writeMarker(tmp, { base: scene, n, at, ...(o.before ? { before: o.before.slice(0, 200) } : {}), fingerprint: fingerprintOf(rows), board, pinned: false, holders })
      const target = join(scenesDir(root), name)
      await o.beforeRename?.(target)
      // made meanwhile (by hand): this copy names the wrong version - it is made again for the next number. A rename
      // replaces an EMPTY folder (r1 #5), so the number is claimed first with a folder of its own - made only if
      // nothing is there - and the copy then renamed over that empty claim, whole: the watcher sees it at once. A file
      // put in the claim meanwhile fails the rename; that folder is left to whoever wrote in it.
      const taken = (e: unknown) => ['ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'EISDIR'].includes((e as NodeJS.ErrnoException).code ?? '')
      try { await mkdir(target) } catch (e) { if (taken(e)) { await rm(tmp, { recursive: true, force: true }); continue } throw e }
      try { await rename(tmp, target) } catch (e) {
        if (taken(e)) { await rm(tmp, { recursive: true, force: true }); continue }
        await rmdir(target).catch(() => {})   // the claim, if still empty
        throw e
      }
    } catch (e) { await rm(tmp, { recursive: true, force: true }).catch(() => {}); return { scene, error: `the copy failed: ${(e as Error).message}` } }
    const frames = versionFrames(root, name)
    // (an older one still off its board goes first - it is pinned with this one at the next call, in order)
    const behind = versionsOf(root, scene).some((k) => k < n && readMarker(root, `${scene}-v${k}`)?.pinned === false)
    const unpinned = behind ? 'an older version of the scene is not on its board yet' : await pinVersion(root, board, scene, name, frames)
    if (!unpinned) { const mk = readMarker(root, name); if (mk) await writeMarker(join(scenesDir(root), name), { ...mk, pinned: true }).catch(() => {}) }
    return { scene, n, board, how: 'took', frames, ...(unpinned ? { unpinned } : {}) }
  }
  return { scene, error: 'every version number tried was taken' }
}

/** Let a batch go of the version it held: a run started after it no longer joins it. */
export async function releaseVersion(root: string, scene: string, n: number, batch: string): Promise<void> {
  await withVersionLock(root, scene, 5_000, async () => {
    const name = `${scene}-v${n}`
    const mk = readMarker(root, name)
    if (!mk?.holders?.some((h) => h.batch === batch)) return
    await writeMarker(join(scenesDir(root), name), { ...mk, holders: mk.holders.filter((h) => h.batch !== batch) })
  })
}

// ---- the archive board ------------------------------------------------------------------------------------

/** Where a scene's versions go (V4): the archive board that holds its newest version, else `archive`. */
export function archiveBoardFor(root: string, scene: string): string {
  const { order, files, isArchive } = boardsInOrder(root)
  const archives = order.filter(isArchive)
  for (const n of [...versionsOf(root, scene)].reverse()) {
    const pre = `${scene}-v${n}/`
    const hit = archives.find((a) => {
      const j = files.find((f) => f.name === a)?.json as { nodes?: unknown } | null | undefined
      return Array.isArray(j?.nodes) && j.nodes.some((x) => typeof (x as { frame?: unknown } | null)?.frame === 'string' && (x as { frame: string }).frame.startsWith(pre))
    })
    if (hit) return hit
  }
  return 'archive'
}

/** How the version's band lays out: the live scene's recipe on the first board that has one, else one row of its
 *  frames in order, each variant group one atom. */
function recipeFor(root: string, scene: string, version: string, frames: string[]): unknown {
  const { order, files, isArchive } = boardsInOrder(root)
  for (const name of order) {
    if (isArchive(name)) continue
    const r = (files.find((f) => f.name === name)?.json as { layout?: { scenes?: Record<string, unknown> } } | null)?.layout?.scenes?.[scene]
    if (r && typeof r === 'object' && !Array.isArray(r)) return structuredClone(r)
  }
  return rowOf(root, version, frames)
}
/** One row of a band's frames in order, each variant group one atom. */
function rowOf(root: string, version: string, frames: string[]): unknown {
  const atoms: string[] = []
  for (const f of frames) {
    let of: string | undefined
    try { const file = frameFileOf(root, f); if (file && !file.endsWith('.html')) of = extractMeta(readFileSync(file, 'utf8')).of } catch { /* its name, then */ }
    const atom = of ? (of.startsWith(`${version}/`) ? of.slice(version.length + 1) : of) : f.slice(version.length + 1)
    if (!atoms.includes(atom)) atoms.push(atom)
  }
  return { rows: [atoms] }
}

/** Pin a version on its archive board as its own band: a node per frame, and - on a board laid out in rows - a lane
 *  of its own after a spacer, with the scene's recipe. Under the board's write lock, over the file as read (a write
 *  that lands meanwhile starts it over, three times). Idempotent: what is there already is not added again. Never a
 *  live board, never publish.json. The `archive` board is made the first time. Returns why it could not, or null.
 *  `t.recipe` (spec 46, `boards archive`): the band's recipe, given - null for none, then one row of the frames, never
 *  another board's; `t.strict`: a board Marver cannot add a band to (`bandRefusal`) is refused inside the lock, nothing
 *  written. (`t.beforeSwap`, `t.beforeCreate`: tests, a writer between the read and the swap, or before the archive board is made.) */
export async function pinVersion(root: string, board: string, scene: string, version: string, frames: string[],
  t: { beforeSwap?: (file: string) => void | Promise<void>; beforeCreate?: (file: string) => void | Promise<void>; recipe?: unknown; strict?: boolean } = {}): Promise<string | null> {
  const dir = join(root, 'design', 'boards')
  if (checkBoardsDir(root, dir)) return 'the boards folder is a link'
  await mkdir(dir, { recursive: true })
  const file = join(dir, `${board}.json`)
  const release = await takeFileLock(boardLock(dir, board), 5_000)
  if (!release) return 'the archive board is being written, try again'
  try {
    // the archive board, made the first time - under its lock, whole, and never over one that appeared meanwhile (git, an
    // editor): a temp file linked into place, which fails if the board is there - then that board is the one pinned on
    if (!nodeExists(file) && board === 'archive') {
      const reg = readRegistry(dir)
      const folder = reg.state === 'ok' && reg.folders.some((f) => f.name === 'archive') ? { folder: 'archive' } : {}
      const fresh = { version: 1, name: 'archive', order: 90, auto: false, type: 'archive', ...folder, layout: { rows: [] }, nodes: [] }
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
      try {
        await writeFile(tmp, JSON.stringify(fresh, null, 2) + '\n', { flag: 'wx' })
        await t.beforeCreate?.(file)
        await link(tmp, file).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'EEXIST') throw e })
      } finally { await rm(tmp, { force: true }) }
    }
    if (!isRegularFile(file)) return `there is no board ${board}`
    for (let tries = 0; tries < 3; tries++) {
      const content = await readFile(file, 'utf8')
      const { json, error } = parseBoard(content)
      if (error || !json || typeof json !== 'object' || Array.isArray(json)) return `design/boards/${board}.json is not a board`
      const b = json as { auto?: unknown; nodes?: unknown; layout?: unknown }
      if (t.strict) { const why = bandRefusal(board, b); if (why) return why }
      if (b.auto === true) return null   // it shows every frame already
      const nodes: unknown[] = Array.isArray(b.nodes) ? b.nodes : []
      const there = new Set(nodes.map((x) => (x as { frame?: unknown } | null)?.frame))
      const add = frames.filter((f) => !there.has(f))
      let changed = add.length > 0
      b.nodes = [...nodes, ...add.map((frame) => ({ frame }))]
      const layout = b.layout && typeof b.layout === 'object' && !Array.isArray(b.layout) ? b.layout as { rows?: unknown[]; columns?: unknown; scenes?: unknown } : null
      if (layout && Array.isArray(layout.rows) && !Array.isArray(layout.columns)) {
        if (!layout.rows.some((l) => Array.isArray(l) && l.includes(version))) { if (layout.rows.length) layout.rows.push({ space: 4 }); layout.rows.push([version]); changed = true }
        const scenes = layout.scenes && typeof layout.scenes === 'object' && !Array.isArray(layout.scenes) ? layout.scenes as Record<string, unknown> : undefined
        // a recipe given (`boards archive`) is the band's as it stands now: written again when it changed since (a run again
        // after its board changed); none - one row of the band's frames on this board
        const want = t.recipe === undefined ? undefined
          : t.recipe ?? rowOf(root, version, frameNodes(b).map((n) => n.frame).filter((f) => f.startsWith(`${version}/`)))
        if (want === undefined ? !scenes?.[version] : JSON.stringify(scenes?.[version]) !== JSON.stringify(want)) {
          layout.scenes = { ...(scenes ?? {}), [version]: want ?? recipeFor(root, scene, version, frames) }; changed = true
        }
      }
      if (!changed) return null
      const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
      await writeFile(tmp, JSON.stringify(b, null, 2) + '\n', { flag: 'wx' })
      await t.beforeSwap?.(file)   // tests: another writer, between the read and the swap
      // a writer that does not take the lock (git, an editor) wrote it meanwhile: never overwritten - read again
      if (await readFile(file, 'utf8') !== content) { await rm(tmp, { force: true }); continue }
      await rename(tmp, file)
      return null
    }
    return `design/boards/${board}.json kept changing, try again`
  } finally { release() }
}

/** Pin every Marver version not on its board yet (R4: the write failed, or a crash came between the rename and it),
 *  each under its scene's lock - one busy now is left for the next call. How many it pinned. */
export async function pinPending(root: string): Promise<number> {
  let names: string[]
  try { names = readdirSync(scenesDir(root)) } catch { return 0 }
  let pinned = 0
  // oldest first, by number - never the folder listing's order (r1 #6: v10 would land before v2, for good)
  const pending = names.flatMap((name) => {
    const mk = readMarker(root, name)
    return mk && mk.pinned === false && SCENE_NAME.test(mk.base) && name === `${mk.base}-v${mk.n}` ? [{ name, base: mk.base, n: mk.n }] : []
  }).sort((a, b) => (a.base < b.base ? -1 : a.base > b.base ? 1 : a.n - b.n))
  // (one that could not be pinned keeps its scene's newer ones off the board too, so they never pass it)
  const stuck = new Set<string>()
  for (const { name, base } of pending) {
    if (stuck.has(base)) continue
    let ok = false
    try {
      await withVersionLock(root, base, 2_000, async () => {
        const now = readMarker(root, name)
        if (!now || now.pinned !== false) { ok = true; return }
        if (await pinVersion(root, now.board, now.base, name, versionFrames(root, name))) return
        await writeMarker(join(scenesDir(root), name), { ...now, pinned: true })
        pinned++; ok = true
      })
    } catch { /* busy or failing: the next call tries again */ }
    if (!ok) stuck.add(base)
  }
  return pinned
}

// ---- spec 46: boards archive ------------------------------------------------------------------------------

/** Where `boards archive` takes a scene: a kept version (`<base>-v<N>`) to its base's archive board, any other scene to
 *  its own versions' (`archiveBoardFor`), else `archive`. */
export function archiveDestination(root: string, scene: string): string {
  const base = isVersionScene(root, scene) ? readMarker(root, scene)?.base ?? VERSION_NAME.exec(scene)?.[1] : undefined
  return archiveBoardFor(root, base ?? scene)
}

/** Why `boards archive` may not add a band to this archive board, or null: Marver adds one only to a board laid out in
 *  rows (`layout.rows`, no `columns`) - an auto board, a columns recipe or a board laid out by hand is refused. */
export function bandRefusal(board: string, json: unknown): string | null {
  const b = json as { auto?: unknown; layout?: { rows?: unknown; columns?: unknown } } | null
  if (!b || typeof b !== 'object' || Array.isArray(b)) return `design/boards/${board}.json is not a board - fix the file; nothing was written`
  if (b.auto === true) return `the archive board ${board} shows every frame by itself (auto) - Marver adds no band there; nothing was written`
  if (!b.layout || typeof b.layout !== 'object' || !Array.isArray(b.layout.rows) || Array.isArray(b.layout.columns))
    return `the archive board ${board} is not laid out in rows (columns, or by hand) - Marver adds a band only to a rows archive board; nothing was written`
  return null
}

/** A scene `boards archive` moved: the archive board it is on, and its frames taken off the board (none: `already`). */
export interface ArchivedScene { scene: string; archive: string; frames: string[]; already?: boolean }

/** `boards archive <board> <scene ...>` (spec 46 D3): each whole scene from a live board to its archive board, as a
 *  band of its own carrying its recipe as it stands on `<board>`, then off `<board>`. Files never move. Three steps,
 *  each complete under its own lock, never nested: (1) `<board>` read once - its rev, each scene's nodes on it and its
 *  recipe there - with unpin's guards as a dry run; (2) pinned on the archive, the destination checked again inside
 *  its lock (`bandRefusal`); (3) exactly those frames unpinned, fenced on the rev of (1). A board changed in between
 *  keeps the scene on both boards, and says so; run again, it finishes. A scene no longer on `<board>` is done only
 *  when its archive board shows it. Returns the scenes, and `<board>` as read in (1) and as written in (3): what puts
 *  them back. (`t`: tests, a writer after the read and after the pin.) */
export async function archiveScenes(root: string, board: string, scenes: readonly string[],
  o: { run?: UnpinRun; groupOf?: (frame: string) => string | undefined } = {},
  t: { afterRead?: () => void | Promise<void>; afterPin?: () => void | Promise<void>; afterUnpin?: () => void | Promise<void> } = {}): Promise<{ archived: ArchivedScene[]; was: Record<string, unknown>; now: Record<string, unknown> }> {
  if (!scenes.length) throw new Error('name the scenes: boards archive <board> <scene ...>')
  for (const s of scenes) if (!SCENE_NAME.test(s)) throw new Error(`"${s}" is not a scene - name a scene (its folder); to take single frames off: npx marver boards unpin`)
  if (boardsInOrder(root).isArchive(board)) throw new Error(`${board} is an archive board - boards archive takes a scene from a live board to its archive`)
  const sceneOf = (f: string) => f.split('/')[0]
  /** an archive board as its file says now (undefined: none yet) */
  const now = (name: string): unknown => { const f = join(root, 'design', 'boards', `${name}.json`); return isRegularFile(f) ? parseBoard(readFileSync(f, 'utf8')).json : undefined }
  // 1. read once: the rev, the scenes' nodes on the board, their recipes there - unpin's guards asked, nothing written
  const read = await unpinFrames(root, board, (b) => frameNodes(b).map((n) => n.frame).filter((f) => scenes.includes(sceneOf(f))), { ...o, dry: true })
  const plan = [...new Set(scenes)].map((scene) => ({ scene, archive: archiveDestination(root, scene), frames: read.removed.filter((f) => sceneOf(f) === scene) }))
  for (const p of plan) {
    const there = now(p.archive)
    if (!p.frames.length) {
      // run again after it was moved: done, when its archive board shows it
      if (!frameNodes(there).some((n) => sceneOf(n.frame) === p.scene)) throw new Error(`${p.scene} is not on ${board}`)
      continue
    }
    // every destination before any write (and again inside its lock)
    const why = there === undefined ? null : bandRefusal(p.archive, there)
    if (why) throw new Error(why)
  }
  await t.afterRead?.()
  // 2. a band of its own on its archive board, with its recipe on <board> - never another board's
  const recipes = (read.json.layout as { scenes?: unknown } | undefined)?.scenes
  const pinned: string[] = []
  for (const p of plan) {
    if (!p.frames.length) continue
    const r = recipes && typeof recipes === 'object' && !Array.isArray(recipes) ? (recipes as Record<string, unknown>)[p.scene] : undefined
    const why = await pinVersion(root, p.archive, p.scene, p.scene, p.frames, { recipe: r && typeof r === 'object' && !Array.isArray(r) ? structuredClone(r) : null, strict: true })
    if (why) throw new Error(pinned.length ? `${why} - ${pinned.join(', ')} archived already, still on ${board} too: run the command again` : why)
    pinned.push(p.scene)
  }
  await t.afterPin?.()
  // 3. exactly those frames off <board>, only while it is as read in 1 - a frame added meanwhile never leaves unarchived
  //    and only while each archive board still shows them - asked right before, and again after
  const frames = plan.flatMap((p) => p.frames)
  const on = [...new Set(plan.filter((p) => p.frames.length).map((p) => p.archive))].join(', ')
  const lost = () => plan.flatMap((p) => { const shown = new Set(frameNodes(now(p.archive)).map((n) => n.frame)); return p.frames.filter((f) => !shown.has(f)) })
  let after = read.json
  if (frames.length) {
    let gone: string[] = []
    try { after = (await unpinFrames(root, board, frames, { ...o, base: read.rev, still: () => (gone = lost()).length ? 'lost' : null })).json }
    catch (e) {
      gone = lost()   // as it is now: never "archived on" an archive board that lost them meanwhile
      if (gone.length) throw new Error(`${on} no longer shows ${gone.join(', ')} (it changed meanwhile) - nothing was taken off ${board}; run the command again`)
      if (e instanceof BoardChanged) throw new Error(`archived on ${on}; ${board} changed meanwhile, nothing was taken off it - run the command again`)
      throw new Error(`archived on ${on}; nothing was taken off ${board}: ${(e as Error).message} - run the command again`)
    }
    await t.afterUnpin?.()
    gone = lost()
    if (gone.length) throw new Error(`taken off ${board}, but ${on} no longer shows ${gone.join(', ')} (it changed meanwhile) - put them back: npx marver boards pin ${board} ${gone.map(shellWord).join(' ')}`)
  }
  return { archived: plan.map((p) => (p.frames.length ? p : { ...p, already: true })), was: read.json, now: after }
}
