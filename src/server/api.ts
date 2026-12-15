import type { Connect } from 'vite'
import { closeSync, copyFileSync, existsSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, resolve, sep } from 'node:path'
import { ROUTE } from '../cli/name.ts'
import { hash, scanFrames, setSceneTitle, type Manifest } from './manifest.ts'
import { isConnected, localProfile } from './profile.ts'
import { ALL_SCENES, BOARD_NAME, buildTree, folderMap, FOLDERS_FILE, readDescription, readTitle, REGISTRY_VERSION_FLAT, REGISTRY_VERSION_NESTED, TITLE_MAX, TREE_PROTOCOL, validateWire, wireKids, type WireItem } from '../shared/board-tree.ts'
import { AUTHOR_FIELDS, boardFields, boardLock, checkBoardsDir, isRegularFile, listBoardFiles, parseBoard, nodeExists as nodeAt, pinFrames, readMembership, readRegistry, takeFileLock, tryFileLock, withRegistryLock } from './boards.ts'
import { HAS_STATUS, readCapability, readReason, readStatusWord, readType, resolveType, settableStatuses } from '../shared/board-types.ts'
import { annotateBoards, planNames, planWithStage, readContextFacts } from './board-status.ts'
import { autoWidthOf, keptSizes, measuringFrames, mergeSizes, readSizes, readSizesFile, serializeSizes, sizesPath, SIZES_BATCH_MAX } from './sizes.ts'
import { workspaceId } from './workspace.ts'
import { PAGE_BODY_MAX, takePageBatch, takeReloadBatch } from './perf.ts'
import { noteWrite, writerFrom } from './board-writes.ts'
import { RUN_PARAM, runIdOf, runs } from './perf-run.ts'
import type { InputsWatch } from './perf-inputs.ts'
import { checkShowTarget, UNPLACED_BOARD } from '../shared/deep-link.ts'
import { createShows } from './show.ts'
const BODY_LIMIT = 1_000_000
const CSRF_MAX_AGE = 30 * 24 * 3600

/** Read one cookie value off the request. */
function cookie(req: any, name: string): string {
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(String(req.headers.cookie ?? ''))
  return m ? m[1] : ''
}

/** The owner gate. The dev server is 127.0.0.1-only, so the live threat is a
 *  cross-origin drive-by page firing a POST at localhost. Two defenses, mirroring the published
 *  side (collab.ts:206): a double-submit cookie (mv_c is JS-readable same-origin, so a cross-origin
 *  page cannot read it to echo x-mv-c), plus an Origin allowlist. Only a POST that passes this is
 *  eligible to be ledgered, so a forged @marver can never authorize the local agent. */
export function ownerGated(req: any): boolean {
  const c = cookie(req, 'mv_c')
  if (!c || req.headers['x-mv-c'] !== c) return false
  const origin = req.headers.origin
  if (origin) {
    // Full same-origin: the Origin's host:port must equal the request's Host. Cookies are not
    // port-scoped, so a hostname-only check would let another localhost port read mv_c and pass.
    try {
      if (new URL(String(origin)).host !== String(req.headers.host ?? '')) return false
    } catch { return false }
  }
  return true
}

function json(res: any, status: number, body: unknown) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json')
  res.end(JSON.stringify(body))
}

function readBody(req: any, limit = BODY_LIMIT): Promise<string | null> {
  return new Promise((done) => {
    let size = 0
    const chunks: Buffer[] = []
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > limit) { done(null); req.destroy() } else chunks.push(c)
    })
    req.on('end', () => done(Buffer.concat(chunks).toString('utf8')))
    req.on('error', () => done(null))
  })
}

/** A raw body (A4.6 #37): `limit` counted as the bytes arrive, never trusting `content-length` - past it `large`, and
 *  nothing more is kept; `stop` ends the read where it stands. The socket is left alone, so the answer still goes out. */
function readBytes(req: any, limit: number, stop?: AbortSignal): Promise<Buffer | 'large' | 'error' | 'stopped'> {
  return new Promise((done) => {
    let size = 0, settled = false
    const chunks: Buffer[] = []
    const end = (v: Buffer | 'large' | 'error' | 'stopped') => { if (!settled) { settled = true; chunks.length = 0; done(v) } }
    req.on('data', (c: Buffer) => {
      if (settled) return
      size += c.length
      if (size > limit) end('large'); else chunks.push(c)
    })
    req.on('end', () => end(Buffer.concat(chunks)))
    req.on('error', () => end('error'))
    stop?.addEventListener('abort', () => end('stopped'), { once: true })
  })
}
/** A live picture's bytes at most (A4.6 #37): a 4096 px image of a design is well under it. */
const LIVE_PICTURE_MAX = 8 * 1024 * 1024

/** Atomic write: random temp name (no predictable symlink target), rename, and a
 *  copy-fallback only for the Windows rename errors - anything else rethrows. */
function atomicWrite(file: string, content: string) {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, content, { flag: 'wx' })
  try {
    renameSync(tmp, file)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'EEXIST' && code !== 'EPERM') { rmSync(tmp, { force: true }); throw err }
    copyFileSync(tmp, file)
    try { rmSync(tmp, { force: true }) } catch { /* the file is written - a stray temp file is not a failed write */ }
  }
}

/** A replacement that is whole or not at all, in two steps: `stageWrite` puts the new content in a temp
 *  file beside the destination; `rename` swaps it in - one syscall, so a caller can look at the
 *  destination right before it and nothing but that rename stands between the look and the write.
 *  Never the copy fallback: a copy can fail part way, or not at all, and nothing tells which. For the
 *  status write, which writes several files and must say exactly what it changed. */
function stageWrite(file: string, content: string): string {
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  const fd = openSync(tmp, 'wx')                       // ours from here: a failure below removes it
  let open = true
  try {
    writeFileSync(fd, content)
    open = false
    closeSync(fd)                                      // a close can fail too - the temp is still ours to remove
  } catch (err) {
    if (open) { try { closeSync(fd) } catch { /* closing a failed write */ } }
    discard(tmp)
    throw err
  }
  return tmp
}
const discard = (tmp: string) => { try { rmSync(tmp, { force: true }) } catch { /* a stray temp file */ } }

/** Containment beyond string prefixes: the realpath of the parent dir must stay inside base. */
function contained(target: string, base: string): boolean {
  try {
    const realBase = realpathSync(base)
    const parent = realpathSync(resolve(target, '..'))
    if (parent !== realBase && !parent.startsWith(realBase + sep)) return false
    // if the file itself exists, it must not be a symlink escaping base
    if (existsSync(target)) {
      const real = realpathSync(target)
      return real === realBase || real.startsWith(realBase + sep)
    }
    return true
  } catch { return false }
}

export function apiMiddleware(root: string, opts: { viewports?: Record<string, { width: number; height: number }>; origin?: () => string | null; bakeGen?: () => number; bakeReady?: () => Promise<void>; baked?: () => void; notify?: (event: string) => void; manifest?: () => Manifest; settled?: () => boolean; workspace?: string; inputs?: InputsWatch
  /** an event with its payload to every open shell tab (spec 31 D3: `sh:show`) */
  broadcast?: (event: string, payload: unknown) => void
  /** what this middleware starts (the file store's hourly sweep) stops with the server that made it (A1.1) */
  onClose?: (fn: () => void) => void
  /** the config's themes, and the canvas's name as the shell shows it (a deck PDF's Author, spec 31) */
  themes?: string[]; canvasName?: () => string
  /** a live picture's whole upload, read and checked, at most (A4.6 #37: 10 s; shorter in tests) */
  livePictureMs?: number
  /** the drawings (spec 38): every write to a `.excalidraw` goes through it */
  draw?: import('./draw/service.ts').DrawService
  /** agent drive (spec 47): the open pages, and one command to one of them */
  drive?: import('./drive.ts').Drive
  /** Live Jam's layout is on (spec 45 L12, layout-state.ts layoutOn): a drawing an agent makes on a board is pinned in its place */
  layout?: boolean } = {}): Connect.NextHandleFunction {
  // the run's workspace (spec 28 A1.6): a --recover run serves under an earlier address's key
  const ws = opts.workspace ?? workspaceId(root)
  // the frames as the dev server knows them now (its cached manifest), else as the disk says
  const devManifest = (): Manifest => {
    if (opts.manifest) return opts.manifest()
    try { return JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')) } catch { return scanFrames(root) }
  }
  const devFrames = () => devManifest().frames
  const boardsDir = join(root, 'design', 'boards')
  const foldersPath = join(boardsDir, FOLDERS_FILE)

  const boardPath = (name: string): string | null => {
    if (!validName(name)) return null                   // the grammar AND the 64 bound - a longer file would hide from every lister
    if (checkBoardsDir(root, boardsDir)) return null     // a symlinked design/ or boards/ is refused on EVERY path, before the mkdir could follow it
    mkdirSync(boardsDir, { recursive: true })
    const p = resolve(boardsDir, `${name}.json`)
    return contained(p, boardsDir) ? p : null
  }

  // A board name off the wire: a string, bounded, and matching the on-disk grammar. The
  // length bound caps a pathological rewrite/filename; BOARD_NAME already blocks separators.
  const validName = (n: unknown): n is string => typeof n === 'string' && n.length >= 1 && n.length <= 64 && BOARD_NAME.test(n)
  // design/boards itself: never a symlink, always inside the root (boards.ts) - checked before
  // every read and write of the directory
  const dirError = (): string | null => checkBoardsDir(root, boardsDir)
  // a symlinked board FILE could redirect a follow-through write; contained() only vets the
  // resolved target's directory, not the link itself, so check the link node directly. lstat,
  // so a DANGLING symlink is refused too (existsSync would call it absent).
  const notSymlink = (p: string): boolean => !nodeAt(p) || isRegularFile(p)
  // Does a filesystem NODE exist at p? lstat (not existsSync) so a DANGLING symlink counts as
  // present - else the no-clobber check misses it and renameSync would silently replace it.
  const nodeExists = nodeAt

  let sizesWarned = false   // a conflicted _sizes.json is said once per server, not once per settled frame
  const shows = createShows()   // `marver show` (spec 31 D3): its seq and each tab's answer

  /** A board file this request wrote (spec 30 #18), with the page and commands it names - the watcher's `sh:board`
   *  matches these bytes against it, as a candidate, never as proof. */
  const wroteBoard = (req: any, board: string, content: string) => {
    const who = writerFrom(req.headers)
    if (who) noteWrite(root, board, hash(content), who)
  }

  // boot: sweep temp files abandoned by a killed process
  try {
    for (const f of readdirSync(boardsDir)) if (f.endsWith('.tmp')) rmSync(join(boardsDir, f), { force: true })
  } catch { /* boards dir may not exist yet */ }
  // and the file store's (0.42): temp files and half-made commits older than an hour, now and then hourly
  // - the timer stops with the server (a close or a Vite restart must leave nothing running, A1.1)
  let fileSweep: ReturnType<typeof setInterval> | undefined, apiClosed = false
  opts.onClose?.(() => { apiClosed = true; if (fileSweep) clearInterval(fileSweep) })
  void import('./files.ts').then(({ localStore, sweepFileTemps }) => {
    if (apiClosed) return
    const sweep = () => { try { sweepFileTemps(localStore(root)) } catch { /* the next hour's */ } }
    sweep()
    fileSweep = setInterval(sweep, 3_600_000)
    fileSweep.unref()
  })

  /** `POST jam/picture/live?capture=&frame=` (A4.6 #37), in order: a PNG body, a capture id, a frame of the manifest, a
   *  capture not sealed; then the bytes, 8 MB at most as they arrive, their signature and the whole PNG; and the capture
   *  still not sealed, just before it is stored. Nothing is stored once `stop` (the deadline) has fired. */
  const livePicture = async (req: any, url: URL, stop: AbortSignal): Promise<[number, unknown]> => {
    const { CAPTURE_ID, addPictureBytes, checkPng, isPng, readCapture, sweepPictures } = await import('./jam/capture.ts')
    if (String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'image/png') return [415, { error: 'expected image/png' }]
    const capture = url.searchParams.get('capture') ?? '', frame = url.searchParams.get('frame') ?? ''
    // a drawing's own export with a laser stroke drawn on it (spec 40 10.14) comes the same way: the page's bytes, checked
    // whole, kept with its provenance
    const exported = url.searchParams.get('source') === 'drawing-export'
    const kind = url.searchParams.get('kind') === 'stroke' ? 'stroke' as const : undefined
    if (!CAPTURE_ID.test(capture)) return [400, { error: 'bad capture id' }]
    if (!devFrames().some((f) => f.id === frame)) return [404, { error: 'unknown frame' }]
    if (readCapture(root, capture)) return [409, { error: 'that capture is sealed' }]
    const png = await readBytes(req, LIVE_PICTURE_MAX, stop)
    if (png === 'large') return [413, { error: `a live picture is ${LIVE_PICTURE_MAX / 2 ** 20} MB at most` }]
    if (typeof png === 'string') return [400, { error: 'the picture did not arrive whole' }]
    if (!isPng(png)) return [415, { error: 'not a PNG' }]
    const checked = await checkPng(png)
    if (typeof checked === 'string') return [400, { error: `not a picture it takes: ${checked}` }]
    if (stop.aborted) return [408, { error: 'the picture took too long' }]
    // sealed while its bytes came in: the record is final, and nothing joins it
    if (readCapture(root, capture)) return [409, { error: 'that capture is sealed' }]
    sweepPictures(root)
    return [200, { id: addPictureBytes(root, png, { frame, capture, source: exported ? 'drawing-export' : 'live', ...(kind ? { kind } : {}) }) }]
  }

  return async (req, res, next) => {
    const url = new URL(req.url ?? '/', 'http://x')
    if (!url.pathname.startsWith(`${ROUTE}/api/`)) return next()
    const path = url.pathname.slice(`${ROUTE}/api/`.length)

    // Prime the double-submit cookie on the shell's first GET so csrf() has a value to echo
    // (the published side sets mv_c at sign-in; dev has no sign-in, so we set it here). JS-readable
    // by design - a same-origin page can read it, a cross-origin page cannot.
    if (req.method === 'GET' && !cookie(req, 'mv_c')) {
      res.setHeader('set-cookie', `mv_c=${randomBytes(16).toString('base64url')}; Path=/; Max-Age=${CSRF_MAX_AGE}; SameSite=Lax`)
    }

    try {
      if (path === 'policy' && req.method === 'GET') {
        // dev-only policy preview (v1.5): the shell hydrates BOARD_POLICY from
        // the repo's publish.json so an author sees slides mode exactly as
        // viewers will. Lenient by design - dev preview, not enforcement.
        try {
          const raw = JSON.parse(readFileSync(join(root, 'design', 'publish.json'), 'utf8'))
          const boards: Record<string, unknown> = {}
          for (const [n, level] of Object.entries(raw?.boards ?? {})) {
            if (typeof level !== 'object' || level === null) continue
            const p2 = level as Record<string, unknown>
            boards[n] = {
              ...(typeof p2.type === 'string' ? { type: p2.type } : {}),
              ...(typeof p2.open === 'string' ? { open: p2.open } : {}),
              ...(p2.lock === true ? { lock: true } : {}),
              ...(typeof p2.transition === 'string' ? { transition: p2.transition } : {}),
              ...(typeof p2.chrome === 'string' ? { chrome: p2.chrome } : {}),
            }
          }
          return json(res, 200, { boards })
        } catch { return json(res, 200, { boards: {} }) }
      }
      if (path === 'boards' && req.method === 'GET') {
        const de = dirError(); if (de) return json(res, 422, { error: de })
        mkdirSync(boardsDir, { recursive: true })
        // regular files on the board grammar only (boards.ts): never `_folders.json`, a temp
        // file, or a symlink. `order` ranks the board among its siblings; `folder` names the
        // sidebar folder it sits in - both author-owned, both read leniently. `sha256` is the
        // CAS token a tree write echoes for every board it touches.
        // spec 20: each board's resolved type (its own, else its folder's, else that folder's
        // parent's) and its status read from context/ - computed per read, so a change to the
        // shipped record shows on the next `sh:boards` refetch. Owner-only dev data: the
        // evidence lines ride along for the tooltip; a published build never carries them.
        const files = listBoardFiles(boardsDir).boards
        const rows = files.map((b) => ({ name: b.name, ...boardFields(b.json, validName), ...(b.error ? { error: b.error } : {}) }))
        const reg = readRegistry(boardsDir)
        const regFolders = reg.state === 'ok' ? reg.folders : []
        const tree = buildTree(rows, regFolders)
        const fm = folderMap(tree)
        const facts = readContextFacts(root)
        const notes = annotateBoards(root, files, regFolders, (n) => fm.get(n) ?? null, facts)
        // what the sidebar's status picker may offer (dev only - nothing a build reads carries it)
        // per board: with context/, In progress and Building are offered where an open plan names its capability
        const settableFor = (cap: string) => settableStatuses(facts.present, !!facts.plans.get(cap)?.length)
        const list = files.map((b, i) => { const n = notes.get(b.name); return { ...rows[i], sha256: b.sha256, ...(n ?? {}), ...(n?.status ? { settable: settableFor(n.status.capability) } : {}) } })
        return json(res, 200, list)
      }

      // A board's status, decided by a person (the sidebar's picker): `status` one of the statuses
      // this board may be set to (settableStatuses - never Done, and never what context/ decides),
      // or null to clear the decision; a blocked board says why (`reason`). Only the board's
      // `status` and `reason` change - every other field is kept, and `baseHash` (the file as the
      // caller last saw it) turns a concurrent edit into a 409, nothing written. Owner-gated.
      if (path === 'boards/status' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!parsed || typeof parsed !== 'object') return json(res, 400, { error: 'expected an object' })
        const { name, status: statusRaw, reason: reasonRaw, baseHash } = parsed as { name?: unknown; status?: unknown; reason?: unknown; baseHash?: unknown }
        if (!validName(name) || name === ALL_SCENES) return json(res, 400, { error: 'invalid board name' })
        if (baseHash !== undefined && typeof baseHash !== 'string') return json(res, 400, { error: 'invalid baseHash' })
        const status = statusRaw === null ? null : readStatusWord(statusRaw)
        if (status === undefined) return json(res, 400, { error: 'invalid status' })
        const reason = readReason(reasonRaw)
        if (status === 'blocked' && !reason) return json(res, 400, { error: 'a blocked board says why - give a reason' })
        { const de = dirError(); if (de) return json(res, 400, { error: de }) }
        const file = boardPath(name)
        if (!file) return json(res, 400, { error: 'invalid board name' })
        if (!existsSync(file)) return json(res, 404, { error: `board "${name}" does not exist` })
        // the board's write lock, as for a rename: no placement commits between this read and the write below. A folder
        // no lock can be made in is one no writer can write either: the commit below fails there and puts back what it wrote
        const unlock = await takeFileLock(boardLock(boardsDir, name), 2_000).catch((e: NodeJS.ErrnoException) => {
          if (e.code === 'EACCES' || e.code === 'EPERM' || e.code === 'EROFS') return () => {}
          throw e
        })
        if (!unlock) return json(res, 503, { error: 'the board is being written - try again' })
        try {
        if (!existsSync(file)) return json(res, 404, { error: `board "${name}" does not exist` })
        if (!notSymlink(file)) return json(res, 400, { error: 'refusing to write a symlinked board file' })
        const current = readFileSync(file, 'utf8')
        if (baseHash !== undefined && baseHash !== hash(current)) return json(res, 409, { error: 'board changed on disk', sha256: hash(current) })
        let obj: Record<string, unknown>
        try { obj = JSON.parse(current) } catch { return json(res, 422, { error: `board "${name}" is not valid JSON - fix the file` }) }
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return json(res, 422, { error: `board "${name}" is not a JSON object - fix the file` })
        // the board's type as the sidebar resolves it: its own, else its folder's, else that folder's parent's
        const reg = readRegistry(boardsDir)
        const regFolders = reg.state === 'ok' ? reg.folders : []
        const all = listBoardFiles(boardsDir).boards
        const fm = folderMap(buildTree(all.map((b) => ({ name: b.name, ...boardFields(b.json, validName) })), regFolders))
        const folder = regFolders.find((f) => f.name === fm.get(name))
        const parent = folder?.parent ? regFolders.find((f) => f.name === folder.parent) : undefined
        const type = resolveType(obj.type, folder?.type, parent?.type)
        if (!HAS_STATUS.includes(type)) return json(res, 422, { error: `a ${type} board carries no status - only feature and project boards do` })
        const facts = readContextFacts(root)
        const capability = readCapability(obj.capability) ?? name
        const plans = facts.present ? (facts.plans.get(capability) ?? []) : []
        if (status !== null && !settableStatuses(facts.present, plans.length > 0).includes(status)) {
          return json(res, 422, { error: status === 'done'
            ? 'Done is never set by hand - it comes from context/shipped.md'
            : status === 'building' || status === 'in-progress'
              ? `${status === 'building' ? 'Building' : 'In progress'} needs an open plan naming ${capability} - context/plans/`
              : `with context/, ${status} is read from the evidence - a plan, a contract, the shipped record` })
        }
        // every file this request changes: the open plans (with context/, In progress and Building are
        // their `stage`) and the board. Built first, committed together, rolled back together.
        const writes: { file: string; raw: string; next: string; plan?: string }[] = []
        if (facts.present && (status === 'building' || status === 'in-progress')) {
          // the evidence is the plan: Building writes its `stage: build`, In progress takes it away - on
          // every open plan naming the capability, so they never disagree. The board's own decision gives
          // way (a board picked Building is no longer paused), as with any status picked.
          // one plan naming the capability twice (`capabilities: [pay, pay]`) is still one file to write
          for (const p of plans.filter((x, i) => plans.findIndex((y) => y.where === x.where) === i)) {
            const file = join(root, p.where)
            if (!notSymlink(file)) return json(res, 400, { error: `refusing to write a symlinked plan (${p.where})` })
            const raw = readFileSync(file, 'utf8')
            // the plan as read now must still be the one the evidence chose: open, naming the capability
            if (!planNames(raw, capability)) return json(res, 409, { error: `${p.where} changed on disk - try again` })
            const r = planWithStage(raw, status === 'building' ? 'build' : null)
            if ('error' in r) return json(res, 422, { error: `${p.where} ${r.error} - fix the file` })
            writes.push({ file, raw, next: r.text, plan: p.where })
          }
          delete obj.status; delete obj.reason
        } else {
          if (status === null) delete obj.status; else obj.status = status
          if (status === 'blocked') obj.reason = reason; else delete obj.reason
        }
        const next = JSON.stringify(obj, null, 2) + '\n'
        writes.push({ file, raw: current, next })
        // commit, file by file: each re-read the instant before it is replaced - one that changed since
        // this request read it (an agent's edit, a plan closed meanwhile) stops the commit, never an
        // overwrite - and a stop or a failure part way puts back what was written, but only where the
        // file still holds this request's version (an edit made since is never undone). What could not be
        // put back is named, never reported as unchanged.
        const current_ = (f: string) => { try { return readFileSync(f, 'utf8') } catch { return null } }
        const done: typeof writes = []
        // every file left holding this request's change is named: one that could not be written back,
        // and one edited since it was written - that edit is kept, and so is the change under it
        // each replacement: the temp file first, then the look at the destination, then the rename -
        // so only a read and one rename stand between "it still holds what we expect" and the swap
        const undo = (): string[] => {
          const stuck: string[] = []
          for (const w of done.reverse()) {
            const label = w.plan ?? `design/boards/${name}.json`
            let tmp: string
            try { tmp = stageWrite(w.file, w.raw) } catch { stuck.push(label); continue }
            if (current_(w.file) !== w.next) { discard(tmp); stuck.push(`${label} (edited since - kept)`); continue }
            try { renameSync(tmp, w.file) } catch { discard(tmp); stuck.push(label) }
          }
          return stuck
        }
        for (const w of writes) {
          if (w.next === w.raw) continue
          let tmp: string | null = null
          try {
            tmp = stageWrite(w.file, w.next)
            const now = current_(w.file)
            if (now !== w.raw) {
              discard(tmp)
              const stuck = undo()
              if (stuck.length) return json(res, 500, { error: `${w.plan ?? `board "${name}"`} changed on disk mid-write, and ${stuck.join(', ')} still ${stuck.length === 1 ? 'holds' : 'hold'} this change - check by hand` })
              return json(res, 409, { error: `${w.plan ?? `board "${name}"`} changed on disk - try again`, ...(w.plan || now === null ? {} : { sha256: hash(now) }) })
            }
            renameSync(tmp, w.file)
            done.push(w)
            if (!w.plan) wroteBoard(req, name, w.next)
          } catch (err) {
            if (tmp) discard(tmp)
            // a rename either happened or threw: this one did not, so the destination is not ours to
            // undo - whatever it holds now (someone else's write) is never overwritten, named below
            const stuck = undo()
            // "nothing changed" only when every file is seen to hold what it held before
            const off = writes.filter((x) => x.next !== x.raw && current_(x.file) !== x.raw).map((x) => x.plan ?? `design/boards/${name}.json`)
            const named = [...new Set([...stuck, ...off.filter((o) => !stuck.some((s) => s.startsWith(o)))])]
            return json(res, 500, { error: named.length
              ? `could not write the status (${(err as Error).message}), and ${named.join(', ')} ${named.length === 1 ? 'is' : 'are'} not as before - check by hand`
              : `could not write the status (${(err as Error).message}) - nothing changed` })
          }
        }
        return json(res, 200, { name, sha256: hash(next) })
        } finally { unlock() }
      }

      // Content-frame heights (sizes.ts): read before a board's first layout, written when the shell
      // reports a settled measurement that differs. Owner-gated like every write; the frames are
      // checked against the manifest on disk, so only a live content frame at its own width lands -
      // and only a frame that renders a Doc is handed a height (one that stopped keeps its board size).
      // Neither file is ever rewritten from a bad read: an unreadable manifest (mid-rewrite) or a
      // conflicted _sizes.json refuses the write instead of pruning every height away.
      const readManifestFrames = (): { id: string; file?: string; kind?: string; contentWidth?: number; viewport?: string }[] | null => {
        try {
          const m = JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8'))
          return Array.isArray(m?.frames) ? m.frames : null
        } catch { return null }
      }
      // the reload log, the shell's half (spec 26 Part 1, spec 30 #16): what the page saw of an edit, in a batch - each
      // line rebuilt from its kind's allowlist, answered only after the append returned (#7): a 503 when it failed, which
      // the page's sender tries again
      if (path === 'perf/reload' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req, PAGE_BODY_MAX)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!Array.isArray(b?.records)) return json(res, 400, { error: 'expected { records: [...] }' })
        const answer = takeReloadBatch(root, b.records)
        return json(res, 'error' in answer ? 503 : 200, answer)
      }
      // Jam timings from the page (spec 27a Part D): a capture's and an upload's numbers - rebuilt from an allowlist
      if (path === 'perf/jam' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!b || (b.kind !== 'capture' && b.kind !== 'upload')) return json(res, 400, { error: 'kind must be capture or upload' })
        ;(await import('./perf-jam.ts')).logJam(root, b)
        return json(res, 200, { ok: true })
      }
      // spec 45 L14: the note column heights a page measured, by noteColumnKey - merged into design/.local/note-heights.json
      // (read, merge, tmp + rename), so write-time placement and `boards tidy` see the heights the page sees
      if (path === 'layout/note-heights' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const h = b?.heights
        if (!h || typeof h !== 'object' || Array.isArray(h)) return json(res, 400, { error: 'expected { heights: { [key]: h } }' })
        const { mergeNoteHeights } = await import('./layout-state.ts')
        return json(res, 200, { ok: true, changed: mergeNoteHeights(root, h) })
      }
      // the recorder's page half (spec 28 A1.7): a page's records about its board loads, gestures and errors - each
      // rebuilt from its kind's allowlist, strings cut to 200 characters, 512 KB a request at most
      if (path === 'perf/page' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        // a headless run's page (spec 28 A3.8 #17): its records stamped with its run by the server, after the cleaner, and
        // kept for its line; a run that ended takes nothing more
        const run = runIdOf(req)
        if (run && !runs.get(run)) return json(res, 409, { error: 'run ended' })
        const raw = await readBody(req, PAGE_BODY_MAX)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!Array.isArray(b?.records)) return json(res, 400, { error: 'expected { records: [...] }' })
        // acknowledged after the append returned (spec 30 #7): a 503 when it failed, which the page's sender tries again
        const answer = takePageBatch(root, b.records, run ? { run, kept: (recs) => runs.records(run, recs) } : {})
        return json(res, 'error' in answer ? 503 : 200, answer)
      }
      // headless perf runs (spec 28 A3.4, A3.8 #20-#22): run a board's script in this canvas's own headless Chrome and
      // stream its progress and lines; or read the inputs' fingerprint alone. Gated like `shot` (it spawns a browser)
      if ((path === 'perf/run' && req.method === 'POST') || (path === 'perf/inputs' && req.method === 'GET')) {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        if (path === 'perf/inputs') {
          if (!opts.inputs) return json(res, 200, { inputs: null })
          const { fingerprint, hashInputs } = await import('./perf-inputs.ts')
          // ?run=<id>: that run's own set read again now - its files outside the root are its page's, which only the
          // run knew (the review of a3-runs' fixes); without it, every file the dev server watches now
          const run = url.searchParams.get('run')
          if (run !== null) {
            const { runInputPaths } = await import('./perf-run.ts')
            const paths = runInputPaths(run)
            if (!paths) return json(res, 404, { inputs: null, error: `run ${run} is not one of the last 32 this dev server ran` })
            return json(res, 200, { run, inputs: await hashInputs(root, paths) })
          }
          return json(res, 200, { inputs: await fingerprint(root, opts.inputs) })
        }
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        const { serveRun } = await import('./perf-run.ts')
        const boards = () => (checkBoardsDir(root, boardsDir) ? [] : listBoardFiles(boardsDir).boards.filter((x) => !x.error).map((x) => x.name))
        return await serveRun(req, res, { root, origin, boards, watch: opts.inputs })
      }
      if (path === 'sizes' && req.method === 'GET') {
        const frames = readManifestFrames()
        if (!frames) return json(res, 200, { heights: {}, measuring: [] })
        // `measuring`: which content frames render a Doc NOW - the shell trusts no height, committed
        // or measured earlier in the page, for a frame that stopped measuring
        const measuring = measuringFrames(root, frames)
        return json(res, 200, { heights: keptSizes(readSizes(root), autoWidthOf(frames, opts.viewports ?? {}), measuring), measuring: [...measuring].sort() })
      }
      if (path === 'sizes' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let body: { heights?: unknown } | null
        try { body = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const incoming = body?.heights
        if (!incoming || typeof incoming !== 'object' || Array.isArray(incoming)) return json(res, 400, { error: 'expected { heights: { "scene/frame@width": height } }' })
        if (Object.keys(incoming).length > SIZES_BATCH_MAX) return json(res, 400, { error: `at most ${SIZES_BATCH_MAX} heights per write` })
        { const de = dirError(); if (de) return json(res, 400, { error: de }) }
        const frames = readManifestFrames()
        if (!frames) return json(res, 409, { error: 'design/manifest.json is missing or mid-rewrite - try again' })
        const file = sizesPath(root)
        if (!notSymlink(file)) return json(res, 400, { error: 'refusing to write a symlinked sizes file' })
        // read-merge-write in one synchronous run: no other request interleaves inside it
        const cur = readSizesFile(root)
        if (cur.state === 'invalid') {
          if (!sizesWarned) { sizesWarned = true; console.warn('  marver: design/boards/_sizes.json is not valid JSON (a merge conflict?) - resolve it, either side is fine; heights are not saved until then') }
          return json(res, 409, { error: 'design/boards/_sizes.json is not valid JSON - resolve it (either side is fine)' })
        }
        const { next, accepted } = mergeSizes(cur.heights, incoming as Record<string, unknown>, autoWidthOf(frames, opts.viewports ?? {}))
        const text = serializeSizes(next)
        const current = existsSync(file) ? readFileSync(file, 'utf8') : ''
        if (text !== current && (Object.keys(next).length || current)) { mkdirSync(boardsDir, { recursive: true }); atomicWrite(file, text) }
        return json(res, 200, { accepted })
      }

      // The folder registry: which folders exist and where they rank at the root. A separate
      // resource (not boards/<name>) so it can never shadow a board named "folders". Malformed
      // is a 422 the sidebar shows - never a silently empty registry the next drag overwrites.
      // ---- search (spec 35): the canvas's search documents, for the ⌘K lens. Built from the files (search-docs.ts),
      // kept while nothing changed (a manifest revision and the comment logs' times key it)
      if (path === 'search' && req.method === 'GET') {
        const { searchDocsCached } = await import('./search-index.ts')
        return json(res, 200, searchDocsCached(root))
      }

      if (path === 'folders' && req.method === 'GET') {
        const de = dirError(); if (de) return json(res, 422, { error: de })
        const reg = readRegistry(boardsDir)
        if (reg.state === 'malformed') return json(res, 422, { error: reg.error })
        return json(res, 200, { folders: reg.folders, sha256: reg.sha256 })
      }

      // Which board shows which frame (spec 26, Part 7): every board in sidebar order with archive
      // boards last, its live frames, and the frames on no board - the sidebar's Not on a board
      // entry and view, and where an old link or a focus exit lands.
      if (path === 'membership' && req.method === 'GET') {
        const de = dirError(); if (de) return json(res, 422, { error: de })
        return json(res, 200, readMembership(root, scanFrames(root).frames.map((f) => f.id)))
      }
      // Add to board (the Not on a board view): `{ board, frames }` appended as nodes, the ones the
      // board already shows skipped - `marver boards pin` from the canvas. Owner-gated (a mutation);
      // placed BEFORE the boards/<name> regex.
      // ---- drawings (spec 38) ------------------------------------------------------------------------------------
      // GET draw/<id> - the drawing; ?since=<rev> - the revs after it; ?describe=1[&since] - as text for an agent.
      // PUT draw/<id> - the person's save (owner only: `by` is never the client's to choose).
      // POST draw/<id> - an agent's op {op, opId} (the work token, or the owner). POST draw/new - a new drawing file.
      if (path === 'draw/new' && req.method === 'POST') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        const agent = !!token && req.headers['x-mv-work'] === token
        if (!ownerGated(req) && !agent) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: { scene?: unknown; name?: unknown; title?: unknown; size?: { w?: unknown; h?: unknown }; board?: unknown }
        try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const { DrawService, DrawOpError } = await import('./draw/service.ts')
        const w = Number(b.size?.w), h = Number(b.size?.h)
        const size = Number.isFinite(w) && Number.isFinite(h) && w >= 120 && h >= 80 && w <= 8000 && h <= 8000 ? { w: Math.round(w), h: Math.round(h) } : undefined
        try {
          const made = DrawService.create(root, typeof b.scene === 'string' && b.scene ? b.scene : 'sketches', typeof b.name === 'string' && b.name ? b.name : undefined,
            { title: typeof b.title === 'string' ? b.title.slice(0, 200) : undefined, size })
          let pinned: unknown
          if (validName(b.board)) {
            const scanned = scanFrames(root)
            const live = [...scanned.frames.map((f) => f.id)]
            if (!live.includes(made.id)) live.push(made.id)
            // spec 45 Part 1: `marver draw new <board>` is an agent's pin - written in its place, at the drawing's size
            let geo: import('./boards.ts').PlaceGeo | undefined
            if (opts.layout) {
              const { geoContext } = await import('./board-geometry.ts')
              const frames = scanned.frames.some((f) => f.id === made.id) ? scanned.frames
                : [...scanned.frames, { id: made.id, scene: made.id.split('/')[0], kind: 'draw', size: size ?? { w: 960, h: 640 } }]
              geo = geoContext(root, { frames, scenes: scanned.scenes }, opts.viewports ?? {})
            }
            pinned = pinFrames(root, b.board, [made.id], live, geo)
            wroteBoard(req, b.board, readFileSync(join(boardsDir, `${b.board}.json`), 'utf8'))
          }
          return json(res, 200, { ...made, pinned })
        } catch (err) {
          if (err instanceof DrawOpError) return json(res, 409, { error: err.message })
          throw err
        }
      }
      // POST draw-pdf {svg, title} - a drawing's PDF, vectors: its SVG printed by Chrome (the owner or the work token)
      if (path === 'draw-pdf' && req.method === 'POST') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(!!token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req, 25_000_000)
        if (raw == null) return json(res, 413, { error: 'drawing too large (25 MB)' })
        let b: { svg?: unknown; title?: unknown }
        try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (typeof b.svg !== 'string') return json(res, 400, { error: 'svg: a string' })
        const { svgToPdf, DrawPdfError } = await import('./draw/pdf.ts')
        const { findChrome } = await import('./cdp.ts')
        if (!findChrome()) return json(res, 501, { error: 'no Chrome to print with' })
        try {
          const bytes = await svgToPdf(b.svg, typeof b.title === 'string' ? b.title.slice(0, 200) : 'Drawing')
          res.setHeader('content-type', 'application/pdf')
          res.setHeader('content-length', String(bytes.byteLength))
          return res.end(Buffer.from(bytes))
        } catch (err) {
          if (err instanceof DrawPdfError) return json(res, 400, { error: err.message })
          return json(res, 500, { error: `print failed: ${(err as Error).message}` })
        }
      }
      const drawPath = /^draw\/([^/]+)$/.exec(path)
      if (drawPath && opts.draw) {
        const id = decodeURIComponent(drawPath[1])
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        const agent = !!token && req.headers['x-mv-work'] === token
        const owner = ownerGated(req)
        // a read is side-effect free and the page reading it is this canvas's own (a frame, a headless shot - whose
        // first request has no cookie yet): same-origin GETs pass; every write needs the owner or the work token
        const sameOriginRead = req.method === 'GET' && String(req.headers['sec-fetch-site'] ?? 'same-origin') !== 'cross-site'
          && (() => { const o = req.headers.origin; if (!o) return true; try { return new URL(String(o)).host === String(req.headers.host ?? '') } catch { return false } })()
        if (!owner && !agent && !sameOriginRead) return json(res, 403, { error: 'forbidden' })
        const { DrawOpError } = await import('./draw/service.ts')
        const { DrawFileError } = await import('./draw/file.ts')
        try {
          if (req.method === 'GET') {
            if (url.searchParams.get('describe') === '1') {
              const since = url.searchParams.has('since') ? Number(url.searchParams.get('since')) : undefined
              res.setHeader('content-type', 'text/plain; charset=utf-8')
              return res.end(await opts.draw.describe(id, Number.isInteger(since) ? since : undefined))
            }
            if (url.searchParams.has('since')) {
              const since = Number(url.searchParams.get('since'))
              if (!Number.isInteger(since) || since < 0) return json(res, 400, { error: 'since: a rev' })
              return json(res, 200, await opts.draw.since(id, since))
            }
            return json(res, 200, await opts.draw.get(id))
          }
          if (req.method === 'PUT') {
            if (!owner) return json(res, 403, { error: 'the person saves from the frame; an agent edits with marver draw' })
            const raw = await readBody(req, 25_000_000)
            if (raw == null) return json(res, 413, { error: 'save too large (25 MB)' })
            let body: any
            try { body = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
            if (!Number.isInteger(body?.baseRev) || !Array.isArray(body?.upserts ?? []) || !Array.isArray(body?.deletes ?? [])) return json(res, 400, { error: 'a save: {baseRev, upserts, deletes}' })
            const sid = typeof body.sid === 'string' ? body.sid.slice(0, 64) : 'anon'
            const seq = Number.isInteger(body.seq) ? body.seq : Number.MAX_SAFE_INTEGER
            return json(res, 200, await opts.draw.save(id, body, sid, seq))
          }
          if (req.method === 'POST') {
            const raw = await readBody(req, 25_000_000)
            if (raw == null) return json(res, 413, { error: 'op too large (25 MB)' })
            let body: any
            try { body = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
            const op = body?.op
            const ok = op && ((op.kind === 'add' && Array.isArray(op.elements)) || (op.kind === 'set' && typeof op.id === 'string' && op.fields && typeof op.fields === 'object')
              || (op.kind === 'move' && Array.isArray(op.ids) && Number.isFinite(op.dx) && Number.isFinite(op.dy)) || (op.kind === 'rm' && Array.isArray(op.ids)))
            if (!ok) return json(res, 400, { error: 'an op: add {elements, at?} | set {id, fields} | move {ids, dx, dy} | rm {ids}' })
            const { drawingWork } = await import('./draw/work.ts')
            if (body.run !== undefined && (!agent || typeof body.run !== 'string' || !drawingWork(root).claim(body.run))) return json(res, 409, { error: 'the owner moved this run elsewhere - stop editing and release it' })
            const by = agent ? (typeof body.by === 'string' && /^agent(:[\w.-]{1,40})?$/.test(body.by) ? body.by : 'agent') : 'owner'
            return json(res, 200, await opts.draw.op(id, op, typeof body.opId === 'string' ? body.opId.slice(0, 80) : '', by, body.run))
          }
          return json(res, 405, { error: 'GET, PUT or POST' })
        } catch (err) {
          if (err instanceof DrawOpError || err instanceof DrawFileError) return json(res, 409, { error: err.message })
          throw err
        }
      }

      if (path === 'boards/pin' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: { board?: unknown; frames?: unknown }
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const live = scanFrames(root).frames.map((f) => f.id)
        const frames = Array.isArray(parsed?.frames) ? parsed.frames.filter((f): f is string => typeof f === 'string' && live.includes(f)) : []
        if (!validName(parsed?.board) || !frames.length) return json(res, 400, { error: 'a board and frames on this canvas' })
        try {
          const pinned = pinFrames(root, parsed.board, frames, live)
          if (pinned.added.length) wroteBoard(req, parsed.board, readFileSync(join(boardsDir, `${parsed.board}.json`), 'utf8'))
          return json(res, 200, pinned)
        }
        catch (err) { return json(res, 409, { error: (err as Error).message }) }
      }

      // Rename a board: its title (what humans see - free text, written into the file) and/or
      // its file name (`to`; omitted or equal to `from` = title only - the sidebar's path: a
      // board's file name is its identity for agents, publish.json, URLs and comment threads, so
      // the sidebar never moves it; an agent may). `baseHash` = the file as the caller last saw
      // it: a 409 (`sha256` answered) when it changed since, nothing written - a title never
      // overwrites an agent's concurrent edit. Order: the move first (a refused move changes
      // nothing), then the title into the file under its final name, every other field kept.
      // Answers the name and, when the file was rewritten, its new hash. Owner-gated (a
      // mutation). Placed BEFORE the boards/<name> regex so 'rename'/'reorder' are never
      // captured as ordinary board names.
      if (path === 'boards/rename' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!parsed || typeof parsed !== 'object') return json(res, 400, { error: 'expected an object' })
        const { from, to: toRaw, title: titleRaw, baseHash } = parsed as { from?: unknown; to?: unknown; title?: unknown; baseHash?: unknown }
        const to = toRaw === undefined ? from : toRaw
        if (!validName(from) || !validName(to)) return json(res, 400, { error: 'invalid board name' })
        if (titleRaw !== undefined && (typeof titleRaw !== 'string' || Array.from(titleRaw).length > TITLE_MAX)) return json(res, 400, { error: 'invalid title' })
        if (baseHash !== undefined && typeof baseHash !== 'string') return json(res, 400, { error: 'invalid baseHash' })
        if (to === ALL_SCENES || from === ALL_SCENES) return json(res, 400, { error: 'invalid rename' })
        if (to === from && titleRaw === undefined) return json(res, 400, { error: 'invalid rename' })
        { const de = dirError(); if (de) return json(res, 400, { error: de }) }
        const fromPath = boardPath(from), toPath = boardPath(to)
        if (!fromPath || !toPath) return json(res, 400, { error: 'invalid board name' })
        if (!existsSync(fromPath)) return json(res, 404, { error: `board "${from}" does not exist` })
        // the board's write lock (`boards place`, `boards pin`, the canvas's save): the read below and the write (or the
        // move) are one step among Marver's writers - a placement committed between them would be written away (Codex
        // review). Waited for without blocking; still held after 2 s, a 503 (try again)
        const unlock = await takeFileLock(boardLock(boardsDir, from), 2_000)
        if (!unlock) return json(res, 503, { error: 'the board is being written - try again' })
        try {
        if (!existsSync(fromPath)) return json(res, 404, { error: `board "${from}" does not exist` })
        if (!notSymlink(fromPath)) return json(res, 400, { error: 'refusing to rename a symlinked board file' })
        const current = readFileSync(fromPath, 'utf8')
        if (baseHash !== undefined && baseHash !== hash(current)) return json(res, 409, { error: 'board changed on disk', sha256: hash(current) })
        let obj: Record<string, unknown> | null = null
        if (titleRaw !== undefined) {
          // the title goes into the file it names, everything else untouched (a malformed file
          // is the human's to fix first - never rewritten from a guess)
          let parsedBoard: unknown
          try { parsedBoard = JSON.parse(current) } catch { return json(res, 422, { error: `board "${from}" is not valid JSON - fix the file` }) }
          if (!parsedBoard || typeof parsedBoard !== 'object' || Array.isArray(parsedBoard)) return json(res, 422, { error: `board "${from}" is not a JSON object - fix the file` })
          obj = parsedBoard as Record<string, unknown>
        }
        let next: string | undefined
        if (obj) {
          const title = readTitle(titleRaw)
          if (title) obj.title = title; else delete obj.title
          next = JSON.stringify(obj, null, 2) + '\n'
        }
        if (to !== from) {
          // Persisted comments are board-keyed in three places a file move can't follow (the
          // local JSONL, the client's in-memory union, and the remote-canonical sync). A move is
          // only safe on a board with no threads and no live connection.
          if (isConnected(root)) return json(res, 409, { error: 'disconnect before renaming boards - comment sync is board-keyed' })
          if (existsSync(join(root, 'design', 'comments', `${from}.jsonl`))) return json(res, 409, { error: 'rename a board before commenting on it - this board has threads' })
          if (nodeExists(toPath)) return json(res, 409, { error: `a board named "${to}" already exists` })   // lstat: a dangling symlink counts
          // Atomic no-clobber: the destination is created with `wx` (a title rides in it) or
          // link()ed (EEXIST if the name exists) - closing the check->move TOCTOU - then the old
          // name is dropped. A crash between leaves both names, never a clobbered board and never
          // a moved-but-untitled one. Filesystems without hardlinks fall back to the checked
          // rename (the nodeExists guard above already covered the common race).
          try { if (next !== undefined) writeFileSync(toPath, next, { flag: 'wx' }); else linkSync(fromPath, toPath) }
          catch (err) {
            const code = (err as NodeJS.ErrnoException).code
            if (code === 'EEXIST') return json(res, 409, { error: `a board named "${to}" already exists` })
            // ONLY a filesystem that genuinely lacks hardlinks falls back to a checked rename; any
            // other error (ENOSPC, EACCES, ...) rethrows to the outer 500 rather than silently
            // taking the clobber-prone path.
            if (next !== undefined || (code !== 'EPERM' && code !== 'ENOSYS' && code !== 'ENOTSUP' && code !== 'EOPNOTSUPP')) throw err
            if (nodeExists(toPath)) return json(res, 409, { error: `a board named "${to}" already exists` })
            renameSync(fromPath, toPath)
            return json(res, 200, { name: to })
          }
          rmSync(fromPath)
          if (next !== undefined) wroteBoard(req, to, next)
          return json(res, 200, { name: to, ...(next !== undefined ? { sha256: hash(next) } : {}) })
        }
        atomicWrite(toPath, next!)
        wroteBoard(req, to, next!)
        return json(res, 200, { name: to, sha256: hash(next!) })
        } finally { unlock() }
      }

      // A scene's title - what humans see in the sidebar. Written into the YAML front matter of
      // the scene's `_brief.md` (created front-matter-only when there is no brief); the directory
      // never moves from here - a scene rename changes every frame id, an agent's refactor.
      if (path === 'scenes/rename' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!parsed || typeof parsed !== 'object') return json(res, 400, { error: 'expected an object' })
        const { scene, title } = parsed as { scene?: unknown; title?: unknown }
        // a scene is what the manifest scan calls one: a directory under design/scenes with
        // frames in it - no other grammar, and never a path
        if (typeof scene !== 'string' || !scene || scene.length > 128 || /[\\/]/.test(scene) || scene === '.' || scene === '..') return json(res, 400, { error: 'invalid scene name' })
        if (typeof title !== 'string' || Array.from(title).length > TITLE_MAX) return json(res, 400, { error: 'invalid title' })
        if (!scanFrames(root).scenes.some((sc) => sc.name === scene)) return json(res, 400, { error: `scene "${scene}" does not exist (no frames under design/scenes/${scene}/)` })
        const e = setSceneTitle(root, scene, readTitle(title) ?? '')
        if (e) return json(res, 400, { error: e })
        return json(res, 200, { ok: true })
      }

      // Arrange the sidebar: the body is the WHOLE tree - boards as strings, folders as
      // `{ folder, items }` (a top-level folder's items may hold folders: its sub-folders) - plus `base`, the sha256 the client last saw for every board it
      // names and for the registry (null = no file). Every mutation (drag, new/rename/delete
      // folder, move) is this one write: each named board gets its sibling index as `order`
      // and its `folder` set or deleted (the folder it sits in directly, at either level); the
      // registry becomes exactly the folders in the tree, a sub-folder carrying its `parent`
      // (an absent one is gone) - version 2 only when one does, so a flat registry stays
      // readable by an older Marver. Boards the tree does not name are untouched.
      // PREFLIGHT before any write: every named board must exist as a regular, well-formed
      // file whose hash matches `base` - else 409 with the stale names (the client refetches
      // and replays its intent) and NOTHING is written. So a concurrent agent edit of a board's
      // `folder` or a second tab's drag is never silently overwritten. The per-file writes that
      // follow are each atomic; a crash between them leaves a valid (partly moved) tree, never a
      // corrupt file. Answers the new hash of every file written so the shell's autosave of the
      // active board keeps its CAS token current. Owner-gated.
      if (path === 'boards/reorder' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!parsed || typeof parsed !== 'object') return json(res, 400, { error: 'expected an object' })
        const { tree, base } = parsed as { tree?: unknown; base?: unknown }
        const bad = validateWire(tree)
        if (bad) return json(res, 400, { error: bad })
        const b = base as { boards?: Record<string, unknown>; folders?: unknown } | null
        if (!b || typeof b !== 'object' || !b.boards || typeof b.boards !== 'object' || (b.folders !== null && typeof b.folders !== 'string')) return json(res, 400, { error: 'expected base hashes' })
        { const de = dirError(); if (de) return json(res, 400, { error: de }) }
        const reply = (status: number, body: unknown) => ({ status, body })
        // one writer at a time with `folders add` and `init --kind` (another process): never block the
        // event loop on it - a held lock is a 409 the shell already answers by reloading and replaying
        mkdirSync(boardsDir, { recursive: true })   // the lock lives beside the registry - the first folder creates both
        const locked = withRegistryLock(boardsDir, 0, () => {
          // preflight the registry, and the LIST: a board that appeared since the client looked is
          // stale too (a folder it names would outlive the client's "delete folder"; the replay
          // sees it and moves it with the rest)
          const reg = readRegistry(boardsDir)
          if (reg.state === 'malformed') return reply(422, { error: reg.error })
          // a shell that predates nesting reads a nested registry flat and would post it back flat,
          // with a current hash: refuse it, and say what to do (never a 409 - it would only replay)
          if (reg.state === 'ok' && reg.folders.some((f) => f.parent) && (parsed as { protocol?: unknown }).protocol !== TREE_PROTOCOL) {
            return reply(422, { error: 'this tab predates folders in folders - reload the canvas, then try again' })
          }
          if (reg.sha256 !== b.folders) return reply(409, { error: 'folders changed on disk', stale: [FOLDERS_FILE] })
          const unseen = listBoardFiles(boardsDir).boards.map((x) => x.name).filter((n) => !(n in b.boards!))
          if (unseen.length) return reply(409, { error: 'boards changed on disk', stale: unseen })
          // preflight every named board: present, regular, well-formed, unchanged since the client looked
          const plan: { name: string; path: string; obj: Record<string, unknown>; order: number; folder: string | null }[] = []
          const stale: string[] = []
          const consider = (name: string, order: number, folder: string | null): string | null => {
            const p = boardPath(name)
            if (!p || !isRegularFile(p)) { stale.push(name); return null }
            const content = readFileSync(p, 'utf8')
            if (b.boards![name] !== hash(content)) { stale.push(name); return null }
            let obj: unknown
            try { obj = JSON.parse(content) } catch { return `board "${name}" is not valid JSON - fix the file` }
            if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return `board "${name}" is not a JSON object - fix the file`
            plan.push({ name, path: p, obj: obj as Record<string, unknown>, order, folder })
            return null
          }
          // what the registry holds beyond what a tree write manages - a folder's type when the shell
          // that posted predates types (a 0.21 tab), and any field a newer Marver wrote - survives the
          // rewrite: a write never drops what it did not understand
          const onDisk = new Map<string, Record<string, unknown>>()
          try {
            const raw = JSON.parse(readFileSync(join(boardsDir, FOLDERS_FILE), 'utf8')) as { folders?: unknown }
            if (Array.isArray(raw.folders)) for (const r of raw.folders) if (r && typeof r === 'object' && typeof (r as { name?: unknown }).name === 'string') onDisk.set((r as { name: string }).name, r as Record<string, unknown>)
          } catch { /* absent - nothing to keep */ }
          const MANAGED = new Set(['name', 'order', 'parent', 'title', 'description', 'type'])
          const folders: Record<string, unknown>[] = []
          const walk = (list: WireItem[], parent: string | null): string | null => {
            for (const [i, it] of list.entries()) {
              if (typeof it === 'string') { const e = consider(it, i, parent); if (e) return e; continue }
              const title = readTitle(it.title), description = readDescription(it.description)
              const disk = onDisk.get(it.folder)
              const type = readType(it.type) ?? readType(disk?.type)
              const kept = disk ? Object.fromEntries(Object.entries(disk).filter(([k]) => !MANAGED.has(k))) : {}
              folders.push({ ...kept, name: it.folder, order: i, ...(parent ? { parent } : {}), ...(title ? { title } : {}), ...(description ? { description } : {}), ...(type ? { type } : {}) })
              const e = walk(wireKids(it) as WireItem[], it.folder)
              if (e) return e
            }
            return null
          }
          { const e = walk(tree as WireItem[], null); if (e) return reply(422, { error: e }) }
          if (stale.length) return reply(409, { error: 'boards changed on disk', stale })
          // write: only the files whose fields actually change (an untouched board keeps its hash)
          const sha256: Record<string, string> = {}
          const writes = plan.filter((w) => !(w.obj.order === w.order && (w.folder ? w.obj.folder === w.folder : w.obj.folder === undefined)))
          // each under the board's write lock (`boards place`, `boards pin`, the canvas's save), every one taken before
          // anything is written: one held now (a placement under way) is a 409 the shell answers by reloading and
          // replaying - never a write under its feet (Codex review), and never part of a drag
          const unlocks: (() => void)[] = []
          try {
          for (const w of writes) {
            const u = tryFileLock(boardLock(boardsDir, w.name))
            if (!u) return reply(409, { error: 'boards changed on disk', stale: [w.name] })
            unlocks.push(u)
          }
          for (const w of writes) {
            // re-checked at the moment of writing, not only at preflight: an author's save landing
            // while an earlier board in this batch was written is never overwritten
            if (hash(readFileSync(w.path, 'utf8')) !== b.boards![w.name]) return reply(409, { error: 'boards changed on disk', stale: [w.name] })
            w.obj.order = w.order
            if (w.folder) w.obj.folder = w.folder; else delete w.obj.folder
            const next = JSON.stringify(w.obj, null, 2) + '\n'
            atomicWrite(w.path, next)
            wroteBoard(req, w.name, next)
            sha256[w.name] = hash(next)
          }
          mkdirSync(boardsDir, { recursive: true })
          // the registry too, at the moment of writing: an editor's save since the preflight wins
          const regNow = nodeAt(foldersPath) ? hash(readFileSync(foldersPath, 'utf8')) : null
          if (regNow !== b.folders) return reply(409, { error: 'folders changed on disk', stale: [FOLDERS_FILE] })
          let foldersSha: string | null = null
          if (folders.length) {
            const version = folders.some((f) => f.parent) ? REGISTRY_VERSION_NESTED : REGISTRY_VERSION_FLAT
            const next = JSON.stringify({ version, folders }, null, 2) + '\n'
            atomicWrite(foldersPath, next)
            foldersSha = hash(next)
          }
          else rmSync(foldersPath, { force: true })                 // no folders = no registry file

          return reply(200, { ok: true, sha256: { boards: sha256, folders: foldersSha } })
          } finally { for (const u of unlocks) u() }
        })
        if (!locked) return json(res, 409, { error: 'folders changed on disk', stale: [FOLDERS_FILE] })
        return json(res, locked.status, locked.body)

      }

      // The tidied toast's Undo (spec 46 D1): the board as it was before its last tidy - a session's or Marver's own -
      // only while it is still exactly what that tidy wrote, as `boards tidy --undo`. Refused (409) with the sentence the
      // owner reads, and while Live Jam's layout is off. Owner-gated (a mutation); never the reserved name or a symlink.
      const undoMatch = /^boards\/([^/]+)\/tidy-undo$/.exec(path)
      if (undoMatch && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const board = undoMatch[1]
        if (!validName(board) || board === ALL_SCENES) return json(res, 400, { error: 'invalid board name' })
        const { tidyRefusalLine, undoTidy } = await import('./layout-state.ts')
        if (!opts.layout) return json(res, 409, { error: tidyRefusalLine('off', board) })   // a layout write, as every other
        { const de = dirError(); if (de) return json(res, 400, { error: de }) }
        const r = undoTidy(root, board, 0)   // never waits: the lock's holder may be this process, on this event loop
        if (!r.ok) return json(res, 409, { error: r.line })
        wroteBoard(req, board, r.wrote!)
        return json(res, 200, { ok: true, line: r.line })
      }

      const boardMatch = /^boards\/([^/]+)$/.exec(path)
      if (boardMatch) {
        const p = boardPath(boardMatch[1])
        if (!p) return json(res, 400, { error: 'invalid board name' })
        if (req.method === 'GET') {
          // a board that does not exist yet is a normal state, not an error: 200 + board:null keeps
          // the devtools console clean. A leftover all-scenes.json is read here only, for the node
          // keys an old link names (spec 26, Part 7)
          if (!existsSync(p)) return json(res, 200, { board: null })
          const content = readFileSync(p, 'utf8')
          const parsed = parseBoard(content)
          if (parsed.error) return json(res, 422, { error: `design/boards/${boardMatch[1]}.json is not valid JSON - ${parsed.error}` })
          return json(res, 200, { board: parsed.json, sha256: hash(content) })
        }
        if (req.method === 'PUT') {
          if (boardMatch[1] === ALL_SCENES) return json(res, 400, { error: `"${ALL_SCENES}" is a reserved name` })
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
          let body: { board: unknown; baseHash?: string; mustExist?: boolean }
          try { body = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          // A9: an autosave of a previously-loaded board must never RESURRECT it. If the file
          // was renamed or deleted out from under the shell (agent, git, another tab), reject
          // instead of creating a ghost. Genuine board creation comes without mustExist.
          if (body.mustExist && !existsSync(p)) return json(res, 409, { error: 'board no longer exists on disk', gone: true })
          // the board's write lock (`boards place`, `boards pin`): its read-compare-write is one step among Marver's
          // writers. Waited for without blocking; still held after 2 s, a 503 the shell retries (never the 409 that reloads)
          mkdirSync(boardsDir, { recursive: true })
          const unlock = await takeFileLock(boardLock(boardsDir, boardMatch[1]), 2_000)
          if (!unlock) return json(res, 503, { error: 'the board is being written - try again' })
          try {
          const current = existsSync(p) ? readFileSync(p, 'utf8') : ''
          if (current && body.baseHash !== hash(current)) {
            let disk: unknown = null
            try { disk = JSON.parse(current) } catch { /* malformed on disk; hash still tells the truth */ }
            return json(res, 409, { error: 'board changed on disk', board: disk, sha256: hash(current) })
          }
          mkdirSync(boardsDir, { recursive: true })
          // Preserve author-owned fields the shell does not manage (AUTHOR_FIELDS): the board's
          // rank, its folder, title and description, and spec 20's type, capability, status and
          // reason live in the file but never ride the shell's save shape, so a routine autosave
          // would otherwise strip them. Carry each over from disk when the incoming board omits
          // it - and only a well-formed one (boardFields reads leniently).
          const incoming = body.board as Record<string, unknown> | null
          if (incoming && typeof incoming === 'object' && current) {
            try {
              const disk = JSON.parse(current) as Record<string, unknown>
              const valid = boardFields(disk, validName) as Record<string, unknown>
              for (const k of AUTHOR_FIELDS) if (incoming[k] === undefined && valid[k] !== undefined) incoming[k] = disk[k]
            } catch { /* malformed disk */ }
          }
          const next2 = JSON.stringify(body.board, null, 2) + '\n'
          atomicWrite(p, next2)
          wroteBoard(req, boardMatch[1], next2)
          return json(res, 200, { sha256: hash(next2) })
          } finally { unlock() }
        }
      }

      // ---- shot: render one frame headless and hand back a PNG path. Exists for the
      // Live Jam verify loop: shell-ful agents and humans reach the renderer here (`marver shot`), and so does a
      // spawned Claude run, through the look tool of `marver jam permit` (isolated=1, outside its sandbox); a run
      // with no shell uses the file-drop inbox (plugin.ts). Owner-gated like `work`: it SPAWNS a browser and writes a file, so a
      // cross-origin drive-by must not be able to trigger it - the owner cookie (shell) or
      // the dev-session token (CLI) is required, both unreachable cross-origin.
      if (path === 'shot' && req.method === 'GET') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const frameId = url.searchParams.get('frame') ?? ''
        const theme = url.searchParams.get('theme') ?? 'light'
        // scale 1-4 (default 2); w/h = the canvas node's size when the shell asks for "what the
        // node shows" (planShot clamps); format=png streams the bytes back (the shell's copy-as-
        // image) with the JSON summary riding in x-mv-shot - the file still lands in .local/shots.
        const scale = url.searchParams.has('scale') ? Number(url.searchParams.get('scale')) : undefined
        const dim = (k: string) => { const v = Math.round(Number(url.searchParams.get(k))); return url.searchParams.has(k) && Number.isFinite(v) ? v : undefined }   // CDP wants integers
        const size = { w: dim('w'), h: dim('h') }
        const asPng = url.searchParams.get('format') === 'png'
        // isolated=1 (spec 46 Part 5, the look tool's): behind the render proxy, a file of its own, what it refused said
        const isolated = url.searchParams.get('isolated') === '1' ? { refused: [] as string[] } : undefined
        // Origin from the ACTUAL listening socket, never the client-controlled Host header - so a
        // spoofed Host can't point the headless render at another server. Falls back to Host only
        // if the socket address is unavailable (the request already passed the owner/token gate).
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        const { shootFrame } = await import('./shot.ts')
        const r = await shootFrame({ root, viewports: opts.viewports ?? {}, frameId, theme, origin, scale, size, ...(isolated ? { isolated } : {}) })
        if (!r.ok) return json(res, r.error.startsWith('unknown frame') ? 404 : r.error.startsWith('invalid ') ? 400 : 503, { error: r.error, ...(isolated ? { refused: isolated.refused } : {}) })
        const summary = { path: r.path, frame: frameId, theme, width: r.width, height: r.height, scale: r.scale, ...(r.truncated ? { truncated: true } : {}), ...(r.unsettled ? { unsettled: true } : {}), ...(r.note ? { note: r.note } : {}), recaptures: r.recaptures, ...(isolated ? { refused: isolated.refused } : {}) }
        if (!asPng) return json(res, 200, summary)
        const png = readFileSync(join(root, r.path))
        // base64url: a header must be ASCII, a frame id or note need not be
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store', 'x-mv-shot': Buffer.from(JSON.stringify(summary)).toString('base64url') })
        return res.end(png)
      }

      // ---- pdf: deck PDFs (spec 31 Part A), one job per canvas. `POST pdf {board, theme?, notes?, paper?, mode?,
      // keepGoing?}` starts one (202 and its id; 409 with the running one's id; 404 an unknown board; 400 a board that
      // cannot print or a budget passed); `GET pdf/<job>` is its status, `GET pdf/<job>/file` the finished PDF,
      // `DELETE pdf/<job>` cancels it. Gated like `shot` on every route: the owner (shell) or the dev token (CLI).
      const pdfRoute = /^pdf(?:\/([^/]*)(\/file)?)?$/.exec(path)
      if (pdfRoute) {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const pdf = await import('./pdf.ts')
        if (pdfRoute[1] === undefined) {
          if (req.method !== 'POST') return json(res, 405, { error: 'POST to start a PDF' })
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
          let b: Record<string, unknown>
          try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          if (!b || typeof b !== 'object' || Array.isArray(b)) return json(res, 400, { error: 'expected an object' })
          if (!validName(b.board)) return json(res, 400, { error: 'board must be a board name' })
          const opt = <T,>(k: string, ok: (v: unknown) => boolean): T | undefined | null => (b[k] === undefined ? undefined : ok(b[k]) ? b[k] as T : null)
          const theme = opt<string>('theme', (v) => typeof v === 'string' && /^[a-z0-9-]{1,32}$/i.test(v))
          const notes = opt<boolean>('notes', (v) => typeof v === 'boolean')
          const paper = opt<'letter' | 'a4'>('paper', (v) => v === 'letter' || v === 'a4')
          const mode = opt<'auto' | 'raster' | 'vector'>('mode', (v) => v === 'auto' || v === 'raster' || v === 'vector')
          const keepGoing = opt<boolean>('keepGoing', (v) => typeof v === 'boolean')
          for (const [k, v] of Object.entries({ theme, notes, paper, mode, keepGoing })) if (v === null) return json(res, 400, { error: `invalid ${k}` })
          const { docRev } = await import('./marks.ts')
          const { installedVersion } = await import('./update.ts')
          const ctx = {
            root, origin: opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`, viewports: opts.viewports ?? {}, themes: opts.themes ?? ['light', 'dark'],
            canvasName: opts.canvasName?.() ?? root.split(sep).pop() ?? 'canvas', version: installedVersion() ?? '0.0.0',
            frames: () => devManifest().frames, scenes: () => devManifest().scenes, settled: opts.settled ?? (() => true), docRev: (id: string) => docRev(root, devManifest().frames, id),
            layout: opts.layout === true,
          }
          const r = await pdf.startPdfJob(ctx, { board: b.board, ...(theme ? { theme } : {}), ...(notes ? { notes } : {}), ...(paper ? { paper } : {}), ...(mode ? { mode } : {}), ...(keepGoing ? { keepGoing } : {}) })
          if (!r.ok) return json(res, r.status, { error: r.error, ...(r.job ? { job: r.job } : {}) })
          return json(res, 202, pdf.jobStatus(r.job))
        }
        const j = pdf.getJob(pdfRoute[1])
        if (!j || j.root !== root) return json(res, 404, { error: 'no such PDF job - a finished one is kept for an hour' })
        if (pdfRoute[2]) {
          if (req.method !== 'GET') return json(res, 405, { error: 'GET the file' })
          if (j.state !== 'done' || !j.file) return json(res, 409, { error: j.state === 'running' ? 'the PDF is not finished yet' : `the export ${j.state}${j.error ? ` - ${j.error}` : ''}` })
          // streamed: a PDF may be hundreds of MB
          const { createReadStream, statSync } = await import('node:fs')
          let size: number
          try { size = statSync(j.file).size } catch { return json(res, 410, { error: 'the PDF is gone - export it again' }) }
          res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': size, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
            'content-disposition': `attachment; filename="${j.filename.replace(/[^A-Za-z0-9._-]/g, '_')}"` })
          const st = createReadStream(j.file)
          st.on('error', () => res.destroy())
          // a download cut short closes the file too
          res.on('close', () => st.destroy())
          return st.pipe(res)
        }
        if (req.method === 'GET') return json(res, 200, pdf.jobStatus(j))
        if (req.method === 'DELETE') { pdf.cancelPdfJob(j.id); return json(res, 200, { job: j.id, cancelled: j.state === 'running' || j.state === 'cancelled' }) }
        return json(res, 405, { error: 'GET or DELETE a job' })
      }

      // ---- shots: many frames as ONE operation - one browser, several frames at a time inside
      // it, one entry per frame in the order asked. The verify loop's "show me the scene". Same
      // gate as `shot`. 400 for a malformed ask, 404 for an empty scene, 503 when no browser could
      // start; once work has begun the answer is 200 and every entry speaks for itself.
      if (path === 'shots' && req.method === 'POST') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let parsed: unknown
        try { parsed = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return json(res, 400, { error: 'expected an object' })
        const body = parsed as Record<string, unknown>
        const theme = body.theme === undefined ? 'light' : body.theme
        if (typeof theme !== 'string' || !/^[a-z0-9-]+$/i.test(theme)) return json(res, 400, { error: 'invalid theme' })
        const scale = body.scale === undefined ? undefined : body.scale
        if (scale !== undefined && !(Number.isInteger(scale) && (scale as number) >= 1 && (scale as number) <= 4)) return json(res, 400, { error: 'invalid scale' })
        if (body.isolated !== undefined && typeof body.isolated !== 'boolean') return json(res, 400, { error: 'invalid isolated' })
        if (body.check !== undefined && typeof body.check !== 'boolean') return json(res, 400, { error: 'invalid check' })
        if (body.check && ['isolated', 'deadline', 'scale'].some((k) => body[k] !== undefined)) return json(res, 400, { error: 'a check takes no isolated, deadline or scale' })
        // deadline (ms from now, the look's): an isolated batch answers then with the frames it has, and one not yet begun by then,
        // or once the caller has gone, is skipped
        if (body.deadline !== undefined && !(typeof body.deadline === 'number' && body.deadline >= 0 && body.deadline <= 600_000)) return json(res, 400, { error: 'invalid deadline' })
        const by = typeof body.deadline === 'number' ? Date.now() + body.deadline : Infinity
        let gone = false
        res.on('close', () => { if (!res.writableEnded) gone = true })
        // isolated (spec 46 Part 5, the look tool's): the batch behind the render proxy; what it refused, for the batch
        const isolated = body.isolated ? { refused: [] as string[] } : undefined
        const { checkBatch, resolveFrames, shootBatch } = await import('./shot.ts')
        const sel = resolveFrames(root, body)
        if (!sel.ok) return json(res, sel.status, { error: sel.error })
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        try {
          // `check` (spec 48 H, `marver check`): does each frame render - the same render, no picture
          if (body.check) return json(res, 200, { check: 1, results: await checkBatch({ root, viewports: opts.viewports ?? {}, frames: sel.frames, theme, origin }) })
          const results = await shootBatch({ root, viewports: opts.viewports ?? {}, frames: sel.frames, theme, origin, scale: scale as number | undefined, ...(isolated ? { isolated, given: () => gone || Date.now() >= by, ...(by < Infinity ? { by } : {}) } : {}) })
          return json(res, 200, { results, ...(isolated ? { refused: isolated.refused } : {}) })
        } catch (err) {
          return json(res, 503, { error: (err as Error).message })
        }
      }

      // ---- anchor: which visible element of a frame does an agent's --on / --at name (spec 26)?
      // The CLI asks before it pins a note; the frame renders headless, no screenshot. Same gate as
      // `shot` (it spawns a browser). 400 for a request it cannot start on; otherwise 200 and the
      // answer says found, refused (none, several) or unchecked.
      if (path === 'anchor' && req.method === 'POST') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const { readTarget } = await import('../shared/anchor.ts')
        const target = readTarget(b ?? {})
        if (typeof target === 'string') return json(res, 400, { error: target })
        const others = Array.isArray(b.others) ? b.others.filter((o: any) => typeof o?.key === 'string').slice(0, 200) : []
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        const { checkAnchor, CheckInputError } = await import('./anchor-check.ts')
        try {
          return json(res, 200, await checkAnchor({ root, viewports: opts.viewports ?? {}, origin, frameId: String(b.frame ?? ''), target, others,
            viewport: typeof b.viewport === 'string' ? b.viewport : undefined, theme: typeof b.theme === 'string' ? b.theme : undefined }))
        } catch (err) {
          if (err instanceof CheckInputError) return json(res, 400, { error: err.message })
          throw err
        }
      }

      // ---- bakes: compile frames so they can SLEEP on the canvas (spec 16) - the textures that replace
      // their backdrop-filters, computed and certified by headless Chrome at each node's own width/theme.
      // Many frames, one browser; the disk cache first. Owner-gated like shot (spawns a browser).
      if (path === 'bakes' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let body: { asks?: unknown } | null
        try { body = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!body || typeof body !== 'object' || !Array.isArray(body.asks) || !body.asks.length || body.asks.length > 200) return json(res, 400, { error: 'asks must list 1-200 frames' })
        const { bakeBatch, ASK_MAX, NORMAL_OWNER, RUN_ENDED } = await import('./bake.ts')
        // a headless run's sleeps (spec 28 A3.8 #19): its compiles are its own - never joined with a normal caller's,
        // never filling the shared cache without their posters - and its frame URLs name it, so nothing they render
        // asks for a poster. A run that has ended compiles nothing more.
        const run = runIdOf(req)
        let manifest: { frames?: { id: string; file: string; kind: string }[] } = {}
        try { manifest = JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')) } catch { /* no manifest yet */ }
        const frames = new Map((manifest.frames ?? []).map((f) => [f.id, f]))
        const asks: { frame: string; theme: string; w: number; h: number }[] = []
        const docs: (string | undefined)[] = []
        for (const a of body.asks as Record<string, unknown>[]) {
          const frame = typeof a?.frame === 'string' ? a.frame : ''
          const theme = typeof a?.theme === 'string' && /^[a-z0-9-]{1,32}$/i.test(a.theme) ? a.theme : ''
          const w = Math.round(Number(a?.w)), h = Math.round(Number(a?.h))
          if (!frames.has(frame) || !theme || !(w >= 120 && h >= 80 && w <= ASK_MAX.side && h <= ASK_MAX.side && w * h <= ASK_MAX.area)) return json(res, 400, { error: `invalid ask for "${frame}"` })
          asks.push({ frame, theme, w, h })
          docs.push(typeof a?.doc === 'string' ? a.doc : undefined)
        }
        // spec 26: the compiler renders the newest source - never for a document behind its frame
        const { docRev } = await import('./marks.ts')
        const all = devManifest().frames
        // an edit in flight has not been published yet: what compiles now may already be newer than any stamp
        const pending = opts.settled ? !opts.settled() : false
        const behind = docs.map((d, i) => d !== undefined && (pending || d !== docRev(root, all, asks[i].frame)))
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        const { ROUTE } = await import('../cli/name.ts')
        // a start decides first whether it reuses the last session's bakes (bake-reuse.ts): waited for as long as a
        // compile is (waitMs below), then the page asks again
        if (opts.bakeReady) {
          let t: ReturnType<typeof setTimeout> | undefined
          const decided = await Promise.race([opts.bakeReady().then(() => true), new Promise<boolean>((r) => { t = setTimeout(() => r(false), 2500) })])
          clearTimeout(t)
          if (!decided) {
            const { stillCompiling } = await import('./bake.ts')
            return json(res, 200, { gen: opts.bakeGen?.() ?? 0, answers: asks.map((a, i) => ({ ...a, ok: false as const, error: stillCompiling(), ...(docs[i] ? { doc: docs[i] } : {}) })) })
          }
        }
        const gen = opts.bakeGen?.() ?? 0
        const current = asks.filter((_, i) => !behind[i])
        const named = (u: string) => (run ? `${u}&${RUN_PARAM}=${run}` : u)
        const baked = run && !runs.get(run) ? current.map((a) => ({ ...a, ok: false as const, error: RUN_ENDED })) : await bakeBatch({
          root, gen, asks: current, live: () => opts.bakeGen?.() ?? 0, owner: run ?? NORMAL_OWNER,
          // a compile that landed in the cache asks for a reuse record - from the commit itself, whether or not this
          // request still waits for it
          log: (a) => { if (a.ok) opts.baked?.(); if (a.ok) console.log(`  bake: ${a.frame} ${a.theme} ${a.w}x${a.h} - ${a.targets.length} effects, ${a.rejected} stay live, ${a.ms} ms`); else console.log(`  bake: ${a.frame} ${a.theme} ${a.w}x${a.h} - stays live: ${a.error}`) },
          urlFor: (ask) => { const f = frames.get(ask.frame)!; return named(f.kind === 'html' ? `${origin}/${f.file}?theme=${encodeURIComponent(ask.theme)}` : `${origin}${ROUTE}/${f.kind === 'draw' ? 'draw' : 'frame'}/?id=${encodeURIComponent(ask.frame)}&theme=${encodeURIComponent(ask.theme)}`) },
          urlBase: `${ROUTE}/bakes`,
          // never hold the page's connection for a compile: the browser has six per host, and a
          // comment or a board save must not queue behind a frame compiling (issue #23)
          waitMs: 2500,
        })
        // and after: an edit published while it compiled means the textures may show newer code than the stamp
        const after = docs.map((d, i) => d !== undefined && (!!opts.settled && !opts.settled() || d !== docRev(root, devManifest().frames, asks[i].frame)))
        let k = 0
        const answers = asks.map((a, i) => {
          const r = behind[i] ? null : baked[k++]
          return { ...(r && !after[i] ? r : { ...a, ok: false as const, error: 'the document is behind its frame' }), ...(docs[i] ? { doc: docs[i] } : {}) }
        })
        return json(res, 200, { gen, answers })
      }

      // ---- poster: render `<clip>.poster.png` for a local video that has none (the Video
      // primitive asks when its conventional poster 404s). Owner-gated like shot: it spawns a
      // browser and writes into design/assets/. Idempotent - an existing file is never redone.
      // A POST (spec 28 A1.11): a GET that wrote was how a page left open could reach another project.
      if (path === 'poster' && req.method === 'POST') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req, 4096)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const src = typeof b?.src === 'string' ? b.src : ''
        const { ensurePoster, isLocalClip } = await import('./poster.ts')
        const { isLocalAssetRef } = await import('./build.ts')
        if (!isLocalAssetRef(src) || !isLocalClip(src)) return json(res, 400, { error: 'src must be a clip under design/assets/' })
        const r = await ensurePoster(join(root, 'design', 'assets'), src)
        if (!r.ok) return json(res, r.error.includes('does not exist') ? 404 : 503, { error: r.error })
        return json(res, 200, { path: `design/assets/${src}.poster.png`, generated: r.generated })
      }

      // ---- comments: the dev mirror of serve's collab API - same shapes,
      // so the shell ships ONE client. Identity is the local profile (it's the
      // designer's machine); rights are 'comment' everywhere locally.
      if (path === 'me' && req.method === 'GET') {
        const prof = localProfile(root)
        return json(res, 200, { user: prof, role: 'owner', local: true, connected: isConnected(root) })
      }
      if (path === 'profile' && req.method === 'POST') {
        // same gate as the comments POST: identity feeds the published push author, so a
        // drive-by page must never be able to rewrite it
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const dir = join(root, 'design', '.local')
        mkdirSync(dir, { recursive: true })
        // patch over profile.json ONLY (never bake the connect identity into the local file);
        // avatars must be small raster data-URIs - same bar the published server holds
        const { validAvatar } = await import('./collab.ts')
        let cur: Record<string, unknown> = {}
        try { cur = JSON.parse(readFileSync(join(dir, 'profile.json'), 'utf8')) } catch { /* first save */ }
        const prof = {
          ...cur,
          ...(typeof b.name === 'string' && b.name.trim() ? { name: b.name.trim() } : {}),
          ...(typeof b.email === 'string' ? { email: b.email.trim() } : {}),
          ...(b.avatar === '' ? { avatar: undefined } : validAvatar(b.avatar) ? { avatar: b.avatar } : {}),
        }
        atomicWrite(join(dir, 'profile.json'), JSON.stringify(prof, null, 2) + '\n')
        return json(res, 200, { user: localProfile(root) })
      }
      // Sidebar marks (spec 25): what changed since you looked. Owner-only, dev only - a
      // published canvas has none. The manifest the dev server keeps is the frame list.
      if (path === 'marks' || path === 'marks/seen') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { readMarks, markSeen } = await import('./marks.ts')
        const manifest = devManifest()
        if (path === 'marks' && req.method === 'GET') return json(res, 200, readMarks(root, manifest))
        if (path === 'marks/seen' && req.method === 'POST') {
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large' })
          let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          // { epoch, frames: { id: the revision you saw } } - refused from another epoch (spec 26)
          if (!b?.frames || typeof b.frames !== 'object' || Array.isArray(b.frames)) return json(res, 400, { error: 'frames: { id: revision } required' })
          if (!markSeen(root, manifest.frames, b.epoch, b.frames)) return json(res, 409, { error: 'the marks started over - read them again' })
          opts.notify?.('sh:marks')                                  // every other open tab clears it too
          return json(res, 200, { ok: true })
        }
        return json(res, 405, { error: 'method not allowed' })
      }
      // ---- show (spec 31 D3): `marver show` puts a place in front of the human - every open tab moves to it, or, holding
      // unsent words, says so with a notice. The dev token (the CLI) or the owner; the target checked against the hash
      // grammar (never a raw hash), its board one that exists. The tabs answer on show/ack; the CLI reads show/acks
      if (path === 'show' || path === 'show/ack' || path === 'show/acks') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        const tokenOk = !!token && req.headers['x-mv-work'] === token
        if (path === 'show' && req.method === 'POST') {
          if (!ownerGated(req) && !tokenOk) return json(res, 403, { error: 'forbidden' })
          const raw = await readBody(req, 16 * 1024)
          if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
          let b: unknown; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          const t = checkShowTarget(b)
          if (!t) return json(res, 400, { error: 'not a show target: { board, n?, f?, s?, c? } in the link grammar' })
          if (t.board !== UNPLACED_BOARD && (dirError() || !listBoardFiles(boardsDir).boards.some((x) => x.name === t.board))) return json(res, 404, { error: `no board "${t.board}"` })
          const { seq, cmd } = shows.start(t)
          opts.broadcast?.('sh:show', cmd)
          return json(res, 200, { seq })
        }
        if (path === 'show/ack' && req.method === 'POST') {
          if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
          const raw = await readBody(req, 4096)
          let b: any = null; try { b = raw == null ? null : JSON.parse(raw) } catch { /* below */ }
          return shows.ack(b?.seq, b?.page, b?.outcome) ? json(res, 200, { ok: true }) : json(res, 400, { error: 'not an answer to a show kept here' })
        }
        if (path === 'show/acks' && req.method === 'GET') {
          if (!ownerGated(req) && !tokenOk) return json(res, 403, { error: 'forbidden' })
          const a = shows.acks(Number(url.searchParams.get('seq')))
          return a ? json(res, 200, a) : json(res, 404, { error: 'no such show' })
        }
        return json(res, 405, { error: 'method not allowed' })
      }
      // ---- drive (spec 47): a command to one open page, answered once; and the pages. The dev token alone - never the
      // owner's cookie, which any page of this canvas holds: a page drives through its own door, with its own rights
      if (opts.drive && (path === 'drive' || path === 'drive/pages')) {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!token || req.headers['x-mv-work'] !== token) return json(res, 403, { error: 'forbidden' })
        if (req.method !== (path === 'drive' ? 'POST' : 'GET')) return json(res, 405, { error: 'method not allowed' })
        if (path === 'drive/pages') return json(res, 200, { pages: opts.drive.pages() })
        const raw = await readBody(req, 512 * 1024)
        if (raw == null) return json(res, 400, { error: 'body too large or unreadable' })
        let b: unknown; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        return json(res, 200, await opts.drive.run(b))
      }
      if (path === 'work') {
        // The working-state rail (work.ts): chat-driven agents mark the frames they are
        // building so the canvas glows before the first component exists. Auth is the
        // owner cookie (a browser surface) OR the dev.json token (the CLI/agent path -
        // readable only by processes that can already read the repo).
        const { workActivity, readDevInfo, WORK_TTL_DEFAULT, WORK_TTL_MAX } = await import('./work.ts')
        const tokenOk = () => {
          const t = readDevInfo(root)?.token
          return !!t && req.headers['x-mv-work'] === t
        }
        if (req.method === 'GET') {
          if (!ownerGated(req) && !tokenOk()) return json(res, 403, { error: 'forbidden' })
          // the snapshot a page asks for as it starts listening (it may have missed the last broadcast):
          // the frames, and the boards showing them
          const { boardsShowing, activityClock } = await import('./work.ts')
          const frames = workActivity.active()
          return json(res, 200, { frames, boards: boardsShowing(root, frames), drawings: workActivity.drawings(), seq: activityClock.seq })
        }
        if (req.method === 'POST') {
          if (!ownerGated(req) && !tokenOk()) return json(res, 403, { error: 'forbidden' })
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large' })
          let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          const frames: string[] = Array.isArray(b.frames) ? b.frames.filter((f: unknown) => typeof f === 'string' && f) : []
          const on = b.on !== false
          // this endpoint only ever touches CLI-scoped leases - jam jobs keep their own
          if (!on && b.all === true) {
            // the frames an agent finishes all at once changed too (spec 25) - an edit to a shared kit included
            const done = workActivity.active().filter((f) => workActivity.has(f, 'cli'))
            if (done.length) { (await import('./marks.ts')).recordChanged(root, devFrames(), done, { doc: false }); opts.notify?.('sh:marks') }
            workActivity.clearAll('cli'); (await import('./jam/reserve.ts')).saveHolds(root, workActivity); return json(res, 200, { frames: workActivity.active() })
          }
          if (!frames.length) return json(res, 400, { error: 'frames required' })
          const ttl = Math.min(Math.max(Number(b.ttlMs) || WORK_TTL_DEFAULT, 10_000), WORK_TTL_MAX)
          // one reservation table (spec 27): a frame a jam batch holds, or any new hold while a job that
          // changes a shared file waits or runs, is refused - a hold the agent already has may renew
          const { refuseHold, saveHolds } = await import('./jam/reserve.ts')
          if (on) {
            const refused = frames.map((f) => refuseHold(f, workActivity.has(f, 'cli'))).find(Boolean)
            if (refused) return json(res, 409, { error: refused, frames: workActivity.active() })
          }
          for (const f of frames) on ? workActivity.mark(f, ttl, 'cli') : workActivity.clear(f, 'cli')
          saveHolds(root, workActivity)
          // the agent says it changed these: a mark for whoever has not looked yet (spec 25)
          if (!on) { (await import('./marks.ts')).recordChanged(root, devFrames(), frames, { doc: false }); opts.notify?.('sh:marks'); return json(res, 200, { frames: workActivity.active() }) }
          // the other half of showing the work: the boards these frames sit on that still read Backlog or To
          // do - a feature being worked on is In progress, and its evidence says so (the CLI prints how)
          let behind: { board: string; status: string; capability: string }[] = []
          let contextPresent = false
          try {
            // one fresh read of the board files for both questions - which boards show these frames (a node
            // appended a moment ago included, before the watcher has re-indexed) and what each one says
            const files = listBoardFiles(boardsDir).boards
            const want = new Set(frames)
            const lit = new Set(files.filter((b) => {
              const j = b.json as { auto?: unknown; nodes?: unknown } | null
              return j?.auto === true || (Array.isArray(j?.nodes) && j.nodes.some((n) => !!n && typeof n === 'object' && want.has((n as { frame?: unknown }).frame as string)))
            }).map((b) => b.name))
            const reg = readRegistry(boardsDir)
            const regFolders = reg.state === 'ok' ? reg.folders : []
            const fm = folderMap(buildTree(files.map((b) => ({ name: b.name, ...boardFields(b.json, validName) })), regFolders))
            const facts = readContextFacts(root)
            contextPresent = facts.present
            const notes = annotateBoards(root, files.filter((b) => lit.has(b.name)), regFolders, (n) => fm.get(n) ?? null, facts)
            behind = [...notes].filter(([, a]) => a.status && (a.status.status === 'backlog' || a.status.status === 'todo'))
              .map(([board, a]) => ({ board, status: a.status!.status, capability: a.status!.capability }))
          } catch { /* advisory - the work is lit either way */ }
          return json(res, 200, { frames: workActivity.active(), behind, context: contextPresent })
        }
      }
      if (path === 'jam/queue' && req.method === 'GET') {
        // the cards, for the status icons by a tag's time (and, with captures, the lane) - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { jamLive } = await import('./jam/live.ts')
        return json(res, 200, jamLive.view?.() ?? { agent: null, cards: [], unavailable: true })   // not a view: a page waiting on a card asks again
      }
      if (path === 'jam/card' && req.method === 'POST') {
        // one move on one card: { id, rev, action } - applied only at that rev; anything else is refused
        // with the current card
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const { ACTIONS } = await import('./jam/queue.ts')
        // `frames` (spec 41, Quick fix): the frames a `more` is about, full frame ids
        const framesOk = b?.frames === undefined || (Array.isArray(b.frames) && b.frames.length <= 50 && b.frames.every((f: unknown) => typeof f === 'string' && f.length > 0 && f.length <= 300))
        // `files` (0.42): a Quick fix's or a read-back note's files, FileRefs the store answered - checked against the
        // card's board by the queue before anything is kept
        const { validFileRefs, FILE_LIMITS } = await import('../shared/files.ts')
        const filesOk = b?.files === undefined || validFileRefs(b.files, FILE_LIMITS.local.perMessage)
        if (!b || typeof b.id !== 'string' || !Number.isInteger(b.rev) || !ACTIONS.includes(b.action) || (b.body !== undefined && typeof b.body !== 'string') || !framesOk || !filesOk) return json(res, 400, { error: 'expected { id, rev, action, body?, frames?, files? }' })
        if ('kind' in b) return json(res, 400, { error: 'a capture has no category' })
        const { jamLive, FRAME_NOT_IN_RUN } = await import('./jam/live.ts')
        if (!jamLive.act) return json(res, 409, { error: 'jam is not running here' })
        // (`files: []` is kept, not dropped: on a note sent again after its answer was lost it clears the files the first
        // send kept - omitted means keep them, empty means none)
        const extra = { ...(b.frames?.length ? { frames: b.frames as string[] } : {}), ...(b.files !== undefined ? { files: b.files } : {}) }
        const r = await jamLive.act(b.id, b.rev, b.action, b.body, Object.keys(extra).length ? extra : undefined)
        return json(res, r.ok ? 200 : r.status ?? (r.error === FRAME_NOT_IN_RUN ? 400 : 409), r)
      }
      if (path === 'jam/audio-ticket' && req.method === 'POST') {
        // a single-use ticket (30 s) for the audio socket - owner only (spec 27 Part 4)
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { issueTicket, speechLive } = await import('./jam/audio.ts')
        if (!speechLive.svc) return json(res, 409, { error: 'jam is not running here' })
        return json(res, 200, { ticket: issueTicket() })
      }
      if (path === 'jam/voice' && (req.method === 'GET' || req.method === 'POST')) {
        // words on this Mac: whether they can run, the model's download (POST starts it, after you said yes)
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { speechLive } = await import('./jam/audio.ts')
        const { downloadModels, downloadState, DOWNLOAD_MB } = await import('./jam/speech-models.ts')
        if (!speechLive.svc) return json(res, 409, { error: 'jam is not running here' })
        // POST: { download: true } starts the model's download; { retry: true } tries the engine again
        if (req.method === 'POST') {
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large' })
          let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          // one explicit action: nothing else starts a 488 MB download
          if (b?.retry === true) speechLive.svc.retry()
          else if (b?.download === true) void downloadModels()
          else return json(res, 400, { error: 'expected { download: true } or { retry: true }' })
        }
        const st = await speechLive.svc.state()
        return json(res, 200, { ...st, download: downloadState(), mb: DOWNLOAD_MB, busy: speechLive.svc.busy() })
      }
      if (path === 'jam/session' && (req.method === 'GET' || req.method === 'POST')) {
        // the Jam session (spec 27 Part 5): GET what runs (and how long its talk is); POST start, end, or
        // end with a wrap-up that writes the record - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { jamLive } = await import('./jam/live.ts')
        if (!jamLive.session || !jamLive.view) return json(res, 409, { error: 'jam is not running here' })
        if (req.method === 'GET') {
          const ses = jamLive.view().session ?? null
          const { readTalk, talkMinutes, recordFile } = await import('./jam/session.ts')
          // where its record would go: context/sessions/, or design/sessions/ with no context/
          const folder = ses ? recordFile(root, ses.since, ses.id).replace(/[^/]+$/, '') : null
          return json(res, 200, { session: ses, talkMinutes: ses ? talkMinutes(readTalk(root, ses.id)) : 0, tags: ses ? jamLive.tags?.(ses.id) ?? 0 : 0, folder })
        }
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!b || typeof b.id !== 'string' || !['start', 'end', 'wrapup'].includes(b.action)) return json(res, 400, { error: 'expected { action, id }' })
        if (b.action === 'wrapup' && (typeof b.instructions !== 'string' || typeof b.board !== 'string')) return json(res, 400, { error: 'expected { instructions, board }' })
        // the session's talk still coming in (in this tab or another) ends here first: the transcript the
        // record reads is whole
        // (a record that could not be written is refused first, before any talk is ended - the session goes on whole)
        if (b.action === 'wrapup') { const why = jamLive.canWrap?.(b.id); if (why) return json(res, 409, { ok: false, error: why }) }
        if (b.action !== 'start') {
          const { speechLive } = await import('./jam/audio.ts')
          const whole = await (speechLive.svc?.finishTalk(b.id) ?? Promise.resolve(true)).catch(() => false)
          // a record that carries what was said is never sealed over words still being written down
          if (!whole && b.action === 'wrapup' && b.includeTalk !== false) return json(res, 409, { ok: false, error: 'what was said is still being written down - write the record again in a moment (or leave what was said out)' })
        }
        const r = await jamLive.session(b.action === 'wrapup'
          ? { action: 'wrapup', id: b.id, instructions: b.instructions, includeTalk: b.includeTalk !== false, tags: Number(b.tags) || 0, board: b.board }
          : { action: b.action, id: b.id })
        // starting a session is the one switch (spec 29b): every Claude Code, Codex and Cursor session in the repo
        // is connected - their hooks written now if they are missing
        if (r.ok && b.action === 'start') {
          const { ensureConnectors } = await import('./jam/connectors.ts')
          const connectors = ensureConnectors(root)
          jamLive.connectors = connectors
          return json(res, 200, { ...r, connectors })
        }
        return json(res, r.ok ? 200 : 409, r)
      }
      if (path === 'jam/run' && req.method === 'POST') {
        // a session run's choice (spec 29b, Part 7): { batch, gen, action: again | background | drop } - applied
        // only at that generation of its claim, whatever card it is shown on - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!b || typeof b.batch !== 'string' || !Number.isInteger(b.gen) || !['again', 'background', 'drop'].includes(b.action)) return json(res, 400, { error: 'expected { batch, gen, action }' })
        const { jamLive } = await import('./jam/live.ts')
        if (!jamLive.runAct) return json(res, 409, { error: 'jam is not running here' })
        const r = await jamLive.runAct(b.batch, b.gen, b.action)
        jamLive.refresh?.()
        return json(res, r.ok ? 200 : 409, r)
      }
      if (path === 'jam/prefs' && (req.method === 'GET' || req.method === 'POST')) {
        // the start sheet's switches (spec 29b, Part 9): MCP servers and skills, your session's context,
        // collaborators' words, the session that takes the work, a tool's connector on or off - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { readPrefs, writePrefs, validConnId } = await import('./jam/conn.ts')
        const { ensureConnectors, present } = await import('./jam/connectors.ts')
        const { jamLive } = await import('./jam/live.ts')
        const tools = (['claude', 'codex', 'cursor'] as const).filter((a) => present(a))
        // what a run Marver spawns would be (a copy of your last session, or a fresh agent: null with no daemon here) and
        // this folder, for the sheet's connect command - an absolute path, so on this owner-only route and nowhere else
        if (req.method === 'GET') return json(res, 200, { prefs: readPrefs(root), tools, connectors: jamLive.connectors ?? [], fallback: (() => { try { return jamLive.fallback?.() ?? null } catch { return null } })(), folder: root })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!b || typeof b !== 'object') return json(res, 400, { error: 'expected { mcp?, skills?, context?, others?, pick?, tool? }' })
        const p = readPrefs(root)
        for (const k of ['mcp', 'skills', 'others'] as const) if (typeof b[k] === 'boolean') p[k] = b[k]
        if (b.context === 'fork' || b.context === 'fresh') p.context = b.context
        if (b.pick === null) delete p.pick
        else if (validConnId(b.pick)) p.pick = b.pick
        let force: ('claude' | 'codex' | 'cursor')[] = []
        if (b.tool && ['claude', 'codex', 'cursor'].includes(b.tool.agent) && typeof b.tool.on === 'boolean') {
          p.off = { ...(p.off ?? {}), [b.tool.agent]: !b.tool.on }
          if (b.tool.on) { delete p.off[b.tool.agent as 'claude']; force = [b.tool.agent] }
        }
        writePrefs(root, p)
        if (force.length) jamLive.connectors = ensureConnectors(root, { force })
        jamLive.refresh?.()
        return json(res, 200, { prefs: p, tools, connectors: jamLive.connectors ?? [] })
      }
      if (path === 'jam/capture-open' && req.method === 'POST') {
        // a capture of a session is open on this page (or no longer) - the record waits for it - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { jamLive } = await import('./jam/live.ts')
        // spec 45 (Codex r4-2): `boards tidy` waits while a registration is on its way in, until it is answered
        const seen = jamLive.captureSeen?.()
        if (seen) { res.once('finish', seen); res.once('close', seen) }
        const raw = await readBody(req)
        let b: any; try { b = JSON.parse(raw ?? '') } catch { return json(res, 400, { error: 'malformed JSON' }) }
        if (!jamLive.captureOpen) return json(res, 409, { error: 'jam is not running here' })
        if (typeof b?.capture !== 'string' || typeof b?.session !== 'string') return json(res, 400, { error: 'expected { capture, session, on }' })
        const r = jamLive.captureOpen(b.capture, b.session, b.on === true)
        return r === 'ended' ? json(res, 409, { ok: false, ended: true, error: 'the session has ended' }) : json(res, 200, { ok: true })
      }
      if (path === 'jam/record' && req.method === 'GET') {
        // a session record: its file, what it says now, the agent's reply - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { jamLive } = await import('./jam/live.ts')
        const r = jamLive.record?.(url.searchParams.get('id') ?? '')
        return r ? json(res, 200, r) : json(res, 404, { error: 'no such record' })
      }
      if (path === 'jam/capture' && req.method === 'POST') {
        // the sealed capture: stored once - its card queued (E) or a draft for its read-back (⇧E) - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req, 4_000_000)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        // a capture made in another workspace (a tab left open across a port reuse) is not this one's
        if (b?.workspace !== undefined && b.workspace !== ws) return json(res, 409, { error: 'this capture was made in another workspace' })
        const { jamLive } = await import('./jam/live.ts')
        if (!jamLive.capture) return json(res, 409, { error: 'jam is not running here' })
        const r = await jamLive.capture(b?.record)
        return json(res, r.ok ? 200 : 400, r)
      }
      if (path === 'jam/capture' && req.method === 'GET') {
        // a capture's record, its edited text and its pictures' ids - owner only
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { readCapture } = await import('./jam/capture.ts')
        const id = url.searchParams.get('id') ?? ''
        const cap = readCapture(root, id)
        if (!cap) return json(res, 404, { error: 'no such capture' })
        const { jamLive } = await import('./jam/live.ts')
        // its own comment deleted: withdrawn, and what it said is nobody's to read again (Codex r8) - read from the files
        // too, so it holds with Jam off or another server running it (Codex r9)
        const { captureWithdrawn } = await import('./jam/queue.ts')
        if (jamLive.withdrawn?.(id) || captureWithdrawn(root, id, cap.record.context.board)) return json(res, 410, { error: 'this capture was withdrawn - its comment was deleted' })
        const card = jamLive.view?.().cards.find((c) => c.id === id)
        // `sealed`: the record is still the one sealed - Resume starts only from one that is
        return json(res, 200, { record: cap.record, ...(card?.edited !== undefined ? { edited: card.edited } : {}), pictures: cap.record.pictures, sealed: jamLive.sealed?.(id) ?? false })
      }
      if (path === 'jam/picture' && req.method === 'POST') {
        // shoot one capture picture into a new file - owner only; the capture must not be sealed yet
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const { CAPTURE_ID, readCapture, addPicture, sweepPictures } = await import('./jam/capture.ts')
        if (!b || typeof b.capture !== 'string' || !CAPTURE_ID.test(b.capture) || typeof b.frame !== 'string') return json(res, 400, { error: 'expected { capture, frame, theme?, viewport? }' })
        if (readCapture(root, b.capture)) return json(res, 409, { error: 'that capture is sealed' })
        const theme = typeof b.theme === 'string' && /^[a-z0-9-]+$/i.test(b.theme) ? b.theme : 'light'
        // a laser stroke drawn on it (spec 40 10.14): the numeric overlay contract, checked whole - a crop makes it that
        // stroke's own picture (at 1x: a stroke's picture is read for its place, a few hundred image tokens), none an end
        // picture with every stroke on the frame
        const { checkStroke } = await import('../shared/stroke.ts')
        const stroke = b.stroke === undefined || b.stroke === null ? undefined : checkStroke(b.stroke)
        if (typeof stroke === 'string') return json(res, 400, { error: stroke })
        const { shootFrame } = await import('./shot.ts')
        const origin = opts.origin?.() ?? `http://${req.headers.host ?? 'localhost'}`
        // the size the instance shows (a responsive defect is shot at the size it was seen at), else a named viewport
        const vp = typeof b.viewport === 'string' ? opts.viewports?.[b.viewport] : undefined
        const dim = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : undefined)
        const size = dim(b.w) ? { w: dim(b.w), h: dim(b.h) } : vp ? { w: vp.width, h: vp.height } : undefined
        // on a lane of its own: a bake pass on the shot lane would hold it past the capture's 20 s wait
        const r = await shootFrame({ root, viewports: opts.viewports ?? {}, frameId: b.frame, theme, origin, lane: 'picture', ...(size ? { size } : {}), ...(stroke ? { stroke, ...(stroke.crop ? { scale: 1 } : {}) } : {}) })
        if (!r.ok) return json(res, r.error.startsWith('unknown frame') ? 404 : 503, { error: r.error })
        sweepPictures(root)
        const unchecked = /not checked for a stale surface/.test(r.note ?? '')
        const id = addPicture(root, r.path, { frame: b.frame, capture: b.capture, ...(unchecked ? { unchecked: true as const } : {}), ...(stroke?.crop ? { kind: 'stroke' as const } : {}) })
        // a stroke's shot is a file of its own (shot.ts): the picture is its copy
        if (stroke) rmSync(join(root, r.path), { force: true })
        return json(res, 200, { id, ...(unchecked ? { unchecked: true } : {}) })
      }
      if (path === 'jam/picture/live' && req.method === 'POST') {
        // a live picture (A4.6 #37): the owner's screen in play as the Mac app read it back, its raw PNG checked whole
        // before it is stored - refused, the page takes the server's render (#36). Owner only; 10 s in all (408)
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const stop = new AbortController()
        let timer: ReturnType<typeof setTimeout> | undefined
        const late = new Promise<[number, unknown]>((done) => { timer = setTimeout(() => { stop.abort(); done([408, { error: 'the picture took too long' }]) }, opts.livePictureMs ?? 10_000) })
        const [status, body] = await Promise.race([livePicture(req, url, stop.signal), late]).finally(() => clearTimeout(timer))
        // an answer before the whole body was read (a refusal, the deadline): the rest is not waited for
        if (status === 408 || status === 413) res.setHeader('connection', 'close')
        return json(res, status, body)
      }
      if (path === 'jam/picture' && req.method === 'GET') {
        // one picture by its opaque id; the file must stay inside design/.local/jam/ - owner only. An
        // <img> cannot send x-mv-c, so a GET here proves the owner by its cookie plus a same-origin fetch
        // (the browser's Sec-Fetch-Site, which a page cannot forge); a cross-site request never passes
        const site = String(req.headers['sec-fetch-site'] ?? '')
        if (!ownerGated(req) && !(cookie(req, 'mv_c') && (site === 'same-origin' || site === 'none'))) return json(res, 403, { error: 'forbidden' })
        const { picturePath } = await import('./jam/capture.ts')
        const p = picturePath(root, url.searchParams.get('id') ?? '')
        if (!p) return json(res, 404, { error: 'no such picture' })
        const png = readFileSync(p.path)
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' })
        return res.end(png)
      }
      if (path === 'boards.rights' && req.method === 'GET') {
        // every board is commentable in dev; the published policy applies out there
        const { listBoards } = await import('./comments.ts')
        const stored = listBoards(join(root, 'design', 'comments'))
        return json(res, 200, { local: true, stored })
      }
      // what this server's comment API can do (spec 31 C.6): the published side answers the same route, an older one
      // none - a client that finds no `delete` holds its deletes back
      // files (0.42, spec 41 section 6): announced by files.ts only once its route answers - no `files`, no +
      // - and only to a caller that asks with `FILES_CAP_QUERY` (0.43, as the published server: Codex code r1 #7)
      if (path === 'capabilities' && req.method === 'GET') {
        const { asksFiles } = await import('../shared/files.ts')
        return json(res, 200, { delete: true, resolveAll: true, ...(asksFiles(url) ? await import('./files.ts').then((f) => f.filesCapability(f.localStore(root))) : {}) })
      }
      // the local file store (0.42): PUT, GET and HEAD on files/<board>/<id> - files.ts checks the grammars before
      // anything touches the disk, and hands back (false) what it does not answer
      if (path.startsWith('files/')) {
        const { filesRoute, localStore } = await import('./files.ts')
        const { readDevInfo } = await import('./work.ts')
        if (await filesRoute(localStore(root), req, res, path, url, { workToken: () => readDevInfo(root)?.token })) return
      }
      // who owns which message here (spec 31 C.2): this machine's record, never the email (own.ts). Outside
      // `comments/<board>`, so a board called `own` is safe
      if (path === 'comment-ownership' && req.method === 'GET') {
        if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
        const { ownership } = await import('./own.ts')
        return json(res, 200, { boards: ownership(root) })
      }
      // Resolve all comments, and its Undo (spec 31 B.4): owner-gated, dev only; the CLI comes with the dev token.
      // Routes of their own, so no board name can collide with them
      if ((path === 'comment-actions/resolve-all' || path === 'comment-actions/undo') && req.method === 'POST') {
        const { readDevInfo } = await import('./work.ts')
        const token = readDevInfo(root)?.token
        if (!ownerGated(req) && !(token && req.headers['x-mv-work'] === token)) return json(res, 403, { error: 'forbidden' })
        const raw = await readBody(req)
        if (raw == null) return json(res, 400, { error: 'body too large' })
        let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
        const ca = await import('./comment-actions.ts')
        const { jamLive } = await import('./jam/live.ts')
        if (typeof b?.op !== 'string' || !ca.OP_RE.test(b.op)) return json(res, 400, { error: 'expected { op: <8-64 char token>, ... }' })
        if (path === 'comment-actions/undo') {
          const u = ca.undoResolveAll(root, b.op)
          if ('error' in u) return json(res, u.status, { error: u.error })
          jamLive.poke?.()
          void backgroundPush(root)
          return json(res, u.failed.length ? 207 : 200, { ...u, summary: ca.undoSummary(u) })
        }
        const scope = ca.parseScope(b.scope)
        if (typeof scope === 'string') return json(res, 400, { error: scope })
        // the Jam check and the appends: one synchronous call, nothing awaited between (comment-actions.ts)
        const r = ca.resolveAll(root, b.op, scope, { busy: jamLive.busy, dryRun: b.dryRun === true })
        if ('error' in r) return json(res, r.status, { error: r.error })
        if (b.dryRun !== true) {
          // the queue ingests the resolves at once: its asks, review and failed items on them complete
          jamLive.poke?.()
          void backgroundPush(root)
        }
        return json(res, r.failed.length ? 207 : 200, { ...r, summary: ca.resolveSummary(r) })
      }
      const cm = /^comments\/([a-z0-9][a-z0-9-]*)$/.exec(path)
      if (cm) {
        const { appendEvents, readLog } = await import('./comments.ts')
        const dir = join(root, 'design', 'comments')
        // the page never gets a deleted message's words back (spec 31 C.4) - the log keeps them; agents read neither
        if (req.method === 'GET') { const { deletedMessages, withoutDeletedWords } = await import('../shared/events.ts'); const evs = readLog(dir, cm[1]); const gone = deletedMessages(evs); return json(res, 200, { events: evs.map((e) => withoutDeletedWords(e, gone)) }) }
        if (req.method === 'POST') {
          // Owner gate: only a same-origin, cookie-proving POST may write - and be ledgered as
          // an authorization for the Live Jam daemon.
          if (!ownerGated(req)) return json(res, 403, { error: 'forbidden' })
          const raw = await readBody(req)
          if (raw == null) return json(res, 400, { error: 'body too large' })
          let b: any; try { b = JSON.parse(raw) } catch { return json(res, 400, { error: 'malformed JSON' }) }
          const incoming = Array.isArray(b.events) ? b.events : []
          const { anchorProblems } = await import('../shared/anchor.ts')
          const anchorWhy = anchorProblems(incoming, readLog(dir, cm[1])).find(Boolean)
          if (anchorWhy) return json(res, 400, { error: anchorWhy })
          const me = localProfile(root)
          // an event names the log it is written to, or none (Codex r5): one naming another board would pass the checks
          // below against this log and be read by the shell as that board's - refused
          if (incoming.some((ev: any) => ev?.board !== undefined && ev.board !== cm[1])) return json(res, 400, { error: 'event board does not match the endpoint' })
          // files (0.42): every ref a stored blob on THIS board whose sidecar it matches, at most 10 a message (files.ts);
          // a missing blob answers 409 { missing } so the composer can mark that chip
          {
            const { checkMessageFiles, localStore } = await import('./files.ts')
            const bad = checkMessageFiles(localStore(root), cm[1], incoming, readLog(dir, cm[1]))
            if (bad) return json(res, bad.status, { error: bad.error, ...(bad.missing ? { missing: bad.missing } : {}) })
          }
          // a message id is one message's (spec 31 C.2): a new create or reply reusing one already in the log would make
          // this machine record someone else's (or Marver's) message as yours. A retry of the same event is fine.
          {
            const have = readLog(dir, cm[1])
            const evIds = new Set(have.map((e) => e.id))
            const msgIds = new Set(have.filter((e) => (e.type === 'create' || e.type === 'reply') && e.commentId).map((e) => e.commentId!))
            for (const ev of incoming) {
              if ((ev?.type !== 'create' && ev?.type !== 'reply') || evIds.has(ev.id)) continue
              if (typeof ev.commentId !== 'string' || msgIds.has(ev.commentId)) return json(res, 409, { error: 'a comment with that id already exists' })
              msgIds.add(ev.commentId)
            }
          }
          // edit and delete are the author's own (spec 31 C.2-C.4): here, this machine's record decides (own.ts) -
          // never the email, which a connect or a profile change moves. A deleted message is not edited.
          if (incoming.some((ev: any) => ev?.type === 'edit' || ev?.type === 'delete')) {
            const { ownsMessage } = await import('./own.ts')
            const { deletedMessages } = await import('../shared/events.ts')
            const { contentless } = await import('./comments.ts')
            const log = readLog(dir, cm[1])
            const gone = deletedMessages(log)
            // each message as it will stand after this whole batch (plan D7, the shared invariant both servers apply):
            // an edit that leaves out the words or the files keeps them, and two edits of one batch (one clearing the
            // words, one the files) are judged together
            const empty = contentless(log, incoming)
            // a capture's own comment is sealed into its Jam card: an edit here would change what you see, never what
            // the agent gets - its words are edited in Jam's lane, so here it can only be deleted
            const captures = new Set(log.filter((e: any) => e?.type === 'create' && e.capture && e.commentId).map((e: any) => e.commentId))
            for (const ev of incoming) {
              if (ev?.type !== 'edit' && ev?.type !== 'delete') continue
              if (typeof ev.commentId !== 'string' || !ownsMessage(root, cm[1], ev.commentId)) return json(res, 403, { error: `only its author can ${ev.type} a comment` })
              if (ev.type === 'edit' && gone.has(ev.commentId)) return json(res, 409, { error: 'that comment was deleted' })
              if (ev.type === 'edit' && captures.has(ev.commentId)) return json(res, 409, { error: 'a capture is edited in Jam - here it can only be deleted' })
              // words, files or both (0.42, plan D7): an edit may empty the words while the message keeps a file
              if (ev.type === 'edit' && ((ev.body !== undefined && typeof ev.body !== 'string') || (ev.body === undefined && ev.files === undefined) ||
                empty.has(ev.commentId)))
                return json(res, 400, { error: 'an edit needs words or files - delete the comment instead' })
            }
          }
          // fill-at-origin, never rewrite: this endpoint is where dev-born events are
          // CREATED, so completing them here is fine - but an event that already
          // carries board/author must pass through byte-identical, or the id-keyed
          // sync would hold two versions of "the same" event forever
          const stamped = incoming.map((ev: any) => {
            // Live Jam: the public POST is never allowed to set agent provenance - only the
            // daemon's in-process writer stamps agent/agentMeta. Strip any client-supplied
            // agent/agentMeta/origin so a same-origin page cannot forge a Marver-authored event.
            const { agent: _a, agentMeta: _am, origin: _o, ...clean } = ev
            return {
              ...clean,
              board: clean.board ?? cm[1],
              author: clean.author ?? (['create', 'reply', 'react', 'edit', 'delete'].includes(clean.type) ? me : undefined),
            }
          })
          // loaded BEFORE the append (Codex r3): from the append to the ledger line below nothing is awaited, so a
          // resolve-all (one synchronous step too) never sees an owner's tag in the log that is not yet ledgered as one
          const { record } = await import('./jam/ledger.ts')
          const { recordOwn } = await import('./own.ts')
          const fresh = appendEvents(dir, cm[1], stamped)
          // Authorize the owner's fresh create/reply events for the Live Jam daemon. Order is the
          // contract: appendEvents fsync'd the event FIRST (above), then we ledger it - a crash
          // between leaves the event present-but-unauthorized (won't trigger), the safe direction.
          // Agent events never reach here (they go through the daemon's in-process writer), so the
          // ledger only ever holds owner input - the fail-closed direction of atomicity.
          // Edits are ledgered too (0.26): an event's text is its body or its latest LEDGERED edit, so an
          // edit that arrived by sync is never the owner's words. An edit never starts work.
          for (const ev of fresh) if (ev.type === 'create' || ev.type === 'reply' || ev.type === 'edit') record(root, cm[1], ev.id)
          // ...and the messages are this machine's human's (spec 31 C.2): what lets them edit or delete one later
          const mine = fresh.filter((ev) => (ev.type === 'create' || ev.type === 'reply') && typeof ev.commentId === 'string').map((ev) => ev.commentId!)
          if (mine.length) recordOwn(root, cm[1], mine)
          // the queue ingests at once - a tag is a card before the watcher wakes
          ;(await import('./jam/live.ts')).jamLive.poke?.()
          // push in the background - the periodic sync catches anything this drops
          void backgroundPush(root)
          return json(res, 200, { accepted: fresh.length })
        }
      }
      if (path === 'sync' && req.method === 'POST') {
        const { loadCollab, syncOnce } = await import('./sync.ts')
        const collab = loadCollab(root)
        if (!collab) return json(res, 200, { connected: false })
        try { return json(res, 200, { connected: true, boards: await syncOnce(root, collab) }) }
        catch (err) { return json(res, 502, { connected: true, error: (err as Error).message }) }
      }

      json(res, 404, { error: 'unknown endpoint' })
    } catch (err) {
      json(res, 500, { error: (err as Error).message })
    }
  }
}


let pushTimer: ReturnType<typeof setTimeout> | null = null
/** Debounced fire-and-forget push after a local write; failures are silent - the
 *  30s sync loop is the reliability layer, this is just latency. */
function backgroundPush(root: string) {
  if (pushTimer) return
  pushTimer = setTimeout(async () => {
    pushTimer = null
    try {
      const { loadCollab, syncOnce } = await import('./sync.ts')
      const collab = loadCollab(root)
      if (collab) await syncOnce(root, collab)
    } catch { /* the loop will retry */ }
  }, 1500)
}
