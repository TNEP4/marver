import { drawingWork } from './draw/work.ts'
import { DrawService } from './draw/service.ts'
import type { Plugin, ViteDevServer } from 'vite'
import { boardsChanged, pinningBoards, workActivity, workClock } from './work.ts'
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, watch, writeFileSync } from 'node:fs'
import { dirname, isAbsolute, join, sep } from 'node:path'
import { hash } from './manifest.ts'
import { NAME, PKG, ROUTE } from '../cli/name.ts'
import { loadConfig, type ShConfig } from './config.ts'
import { layoutOn } from './layout-state.ts'
import { scanFrames, writeManifest, affectedFrameIds, isNoteFile, noteFileFor, type FrameEntry, type Manifest } from './manifest.ts'
import { checkBoardsDir, isRegularFile, listBoardFiles, nodeExists, parseBoard, readMembership } from './boards.ts'
import { ALL_SCENES } from '../shared/board-tree.ts'
import { contentOnly } from '../shared/frames.ts'
import { docRev, docRevs, freshFrames, initMarks, observe, recordChanged } from './marks.ts'
import { guardUpdates, updatesBeginPlugin, updatesPlugin, type Touched, type UpdateHooks } from './updates.ts'
import { createChanges, type Attribution, type UpdateCause } from './changes.ts'
import { logReloadLines, tidyPerfDir } from './perf.ts'
import { writerOf } from './board-writes.ts'
import { apiMiddleware } from './api.ts'
import { createDrive } from './drive.ts'
import { resetPdf } from './pdf-reset.ts'
import { checkRealDirs } from './boards.ts'
import { SIZES_FILE } from './sizes.ts'
import { routesMiddleware } from './routes.ts'
import { logoRoute } from './logo.ts'
import { canvasIdentity } from './identity.ts'
import { guardMiddleware } from './guard.ts'
import { checkUpdate, installedVersion, updateStatus } from './update.ts'
import { workspaceId } from './workspace.ts'
import { originOf } from './slots.ts'
import { perfRunBarrier, runs, runT } from './perf-run.ts'
import { loadedFiles, type InputsWatch } from './perf-inputs.ts'
import { adoptable, digestOf, drifted, extraKey, marverData, neverBumps, QUIET_MS, readRecord, rel, removeRecord, trySig, under, unwatchedAtStart, WATCH_LATENCY_MS, writeRecord } from './bake-reuse.ts'
import { findChrome } from './cdp.ts'
import { searchForWorkspaceRoot } from 'vite'
import type { DocProof } from './proof.ts'
import { createLiveHub, liveChanged, liveRoute, liveSnapshot, type LiveInput } from './app-live.ts'
import { listBoards, readLog, replay, type Thread } from './comments.ts'
import { jamLive } from './jam/live.ts'

const VIRTUAL_THEME = 'virtual:sh-theme'
const VIRTUAL_CONFIG = 'virtual:sh-config'
const VIRTUAL_DATA = 'virtual:sh-data'

export interface PluginCtx {
  root: string
  clientDir: string
  config: ShConfig
  /** the config's files' sigs before the boot loaded it (bake-reuse.ts bootSnapshot) */
  bakeBoot?: Map<string, string>
  detectedThemeCss: string | null
  /** spec 28 A1.6: this run's workspace - a `--recover` run serves under an earlier address's key.
   *  Default: the project's own (workspace.ts). */
  workspace?: string
  /** spec 28 A1.1, dev only: the start this server belongs to - what configureServer makes (watchers,
   *  sweeps, timers) is closed with it when the start fails before Vite ever listens, and, named for the
   *  server it was made for, when that server's construction throws (a restart's, which Vite survives);
   *  what this plugin keeps across Vite restarts, only when the start ends. `defer` answers a withdrawal */
  startup?: {
    defer(close: () => unknown, server?: ViteDevServer): () => void
    /** each file watcher Marver's plugin makes, as it is made: its error is the start's to say (dev.ts watchGuard) */
    watch?: <W extends { on(event: 'error', fn: (err: Error) => void): unknown }>(w: W) => W
  }
  /** spec 28 A1.4, dev only: what signs the shell's document for the app - this run's instance, the slot
   *  file's key and port. Never logged, never served */
  proof?: DocProof
}

/** Vite's virtual modules whose ids look like paths (/@react-refresh, /@vite/client, /@id/...) - named, never guessed
 *  from a missing file: a real file deleted since Vite read it taints instead. */
const VIRTUAL = /^\/@/

/** A module whose code reaches a pre transform as the file's own bytes (an asset reaches it as `export default url`). */
const TEXT_MODULE = /\.(m?[jt]sx?|c[jt]s|css|scss|sass|less|styl|json|html|md|mdx)$/

export function marverPlugin(ctx: PluginCtx): Plugin[] {
  const { root, clientDir, config } = ctx
  // the run's workspace (A1.6): CONFIG.workspace, the capture check and every request's check read this one value
  const ws = ctx.workspace ?? workspaceId(root)
  /** a watcher this plugin makes, handed to the start (its error is said, not Node's crash) - as it is, outside one */
  const guarded = <W extends { on(event: 'error', fn: (err: Error) => void): unknown }>(w: W): W => ctx.startup?.watch?.(w) ?? w

  // the project's line in the manifest; re-read from design/config.ts when that file changes
  // (the rest of the config still needs a restart - only the two orientation fields are live)
  let project = { name: canvasIdentity(root, config).local, description: config.description }
  const projectInfo = () => project
  let manifest: Manifest = scanFrames(root, projectInfo())
  let devServer: ViteDevServer | null = null
  let served = 0   // servers configured: more than one is a Vite restart
  // a headless run's inputs (spec 28 A3.8 #21) read the watcher of the server serving NOW: a Vite restart closes the
  // one a run began with, and its end and the next runs read the new one. Its 'ready' waited for, 30 s at most
  const watching: { server: ViteDevServer | null; watcher: ViteDevServer['watcher'] | null; ready: boolean; waiters: Set<() => void> } = { server: null, watcher: null, ready: false, waiters: new Set() }
  const inputs: InputsWatch = {
    ready: () => (watching.ready ? Promise.resolve(true) : new Promise((resolve) => {
      const done = () => { clearTimeout(t); resolve(true) }
      const t = setTimeout(() => { watching.waiters.delete(done); resolve(watching.ready) }, runT().watcherReadyMs)
      watching.waiters.add(done)
    })),
    watched: () => watching.watcher?.getWatched() ?? {},
    // a run's own page's files outside the root, read in this server's module graph (the review of a3-runs' fixes)
    loaded: (urls) => {
      const s = watching.server
      return s ? loadedFiles(urls, s.config.root, s.environments?.client?.moduleGraph ?? null, s.config.base) : []
    },
  }
  // the live stream's sources (spec 28 A4.6 #7): kept across Vite restarts, so a recompute re-reads only a log that changed
  const live = liveSources(root)
  // bakes that survive a restart (bake-reuse.ts): every file Vite compiled, with its sig when first compiled - kept
  // across Vite restarts. Those the watcher does not watch (outside the root, an ignored folder) join the digest
  const seenSig = new Map<string, string>()   // extraKey -> sig
  const seenPaths = new Set<string>()
  // the reuse state of this process, kept across Vite restarts (the config and Tailwind set up at boot are too): the
  // boot's view of what a session cannot see, whether the session may still write a record, the record's own list
  const reuse = { bootU: null as Map<string, string> | null, tainted: false, extraKnown: new Set<string>(), recordOnDisk: false, onExtra: () => { /* the serving server's */ } }
  const taint = (why: string) => {
    if (!reuse.tainted) console.log(`  bakes: ${why} - this session's bakes are not kept for the next start`)
    reuse.tainted = true
    reuse.recordOnDisk = false
    try { removeRecord(root) } catch { /* best-effort */ }
  }
  const pkgDir = dirname(dirname(clientDir))
  const pkgReal = (() => { try { return realpathSync(pkgDir) } catch { return pkgDir } })()
  /** A file a frame used that the digest must list by path, first seen: its sig when Vite read it - proved by reading it
   *  again between two stats and finding the code Vite compiled (a text module), else the session is tainted. A new
   *  one drops the record at once: a bake that used it must never land under a record that does not list it. */
  const firstSight = (file: string, code: string | null) => {
    if (seenPaths.has(file)) return
    seenPaths.add(file)
    if (!unwatchedAtStart(root, file) || under(pkgReal, file) || file === pkgReal) return
    // a virtual module that looks like a path (Vite's /@react-refresh, /@vite/client, a plugin's /__x): no file, and no
    // folder of its first segment - a real file deleted since Vite read it is not one, and taints below
    if (VIRTUAL.test(file)) return
    const key = extraKey(root, file)
    const s1 = trySig(file)
    if (s1 === '-') return taint(`${key.slice(2)} was gone when it was compiled`)
    if (code != null) {
      let bytes: string | null = null
      try { bytes = readFileSync(file, 'utf8') } catch { /* below */ }
      const s2 = trySig(file)
      if (!s1 || s1 !== s2 || bytes !== code) return taint(`${key.slice(2)} changed while it was compiled`)
    } else return taint(`${key.slice(2)} was compiled in a way its bytes cannot be checked against`)
    seenSig.set(key, s1)
    if (!reuse.extraKnown.has(file)) {
      if (reuse.recordOnDisk) { reuse.recordOnDisk = false; try { removeRecord(root) } catch { /* best-effort */ } }
      reuse.onExtra()
    }
  }
  const wsRoot = (() => { try { return searchForWorkspaceRoot(root) } catch { return root } })()
  const bootId = String(process.hrtime.bigint())   // opaque, boot-scoped: a restart never mints a "lower" rev
  let invRev = 0
  const pendingInv = new Set<string>()
  const pendingChanges = new Set<string>()   // the changes those frames' next send carries (spec 30 #12)
  const flushInv = debounce(() => {
    if (!devServer || !pendingInv.size) return
    const frameIds = [...pendingInv]; pendingInv.clear()
    const carried = [...pendingChanges]; pendingChanges.clear()
    const revision = `${bootId}:${++invRev}`
    // with each frame's doc revision: a node waits until a document of it shows that one
    const docs = docRevs(root, manifest.frames)
    devServer.ws.send('sh:frame-invalidated', { frameIds, revision, epoch: docs?.epoch, docs: docs ? Object.fromEntries(frameIds.map((id) => [id, docs.doc[id] ?? 0])) : undefined })
    changes.invalidate(revision, frameIds.length, carried)
  }, 120)

  // Calm updates (spec 26): an edit reached these frames. The marks look first (the static index
  // and fingerprints record every frame that reads the file, loaded or not), then the frames Vite's
  // graph found that the index missed; the frames that must reload get a queued, lease-aware reload.
  // The publication barrier (spec 26: stamps may lag the code, never lead it). A change is in flight from
  // the moment Vite's watcher hands it to the plugins (watchChange) until Vite has run our last
  // hot-update hook in every environment - then one more tick, past the invalidation Vite does after
  // its hooks (a create or delete is invalidated only there). Nothing records a revision while a change
  // is in flight: a document served then could be stamped with code it does not run yet. Each event
  // counts on its own; one Vite never brings to the hooks is invalidated by us before it lands.
  const inFlight = new Map<string, { events: number; hits: number; timer: ReturnType<typeof setTimeout> }>()
  const late = new Map<string, number>()   // hooks still owed by events that timed out: never credited to a newer one
  const envs = () => Object.keys(devServer?.environments ?? { client: 1 }).length
  // spec 30 #8: one immutable token per watcher event, its line at its end; this state outlives a server, as inFlight does
  const changes = createChanges({ root, envs, write: (lines) => logReloadLines(root, lines) })
  const waiting: (() => void)[] = []
  const settled = () => inFlight.size === 0
  const whenSettled = (fn: () => void) => { if (settled()) fn(); else waiting.push(fn) }
  // one callback failing (a marks write the disk refused) never strands the others, nor stops dev
  const drain = () => { if (settled()) for (const fn of waiting.splice(0)) try { fn() } catch (e) { console.warn(`[marver] ${(e as Error).message}`) } }
  const done = (file: string) => {
    const f = inFlight.get(file)
    if (!f) return
    if (--f.events > 0) return
    clearTimeout(f.timer)
    inFlight.delete(file)
    drain()
  }
  const flying = (file: string) => {
    const f = inFlight.get(file) ?? { events: 0, hits: 0, timer: undefined as unknown as ReturnType<typeof setTimeout> }
    f.events++
    clearTimeout(f.timer)
    f.timer = setTimeout(() => {
      // Vite never finished it (a hook stalled): no module may serve old code - its own, a glob that
      // lists it, anything - so every module is invalidated before it lets go. Rare, and only slower.
      for (const env of Object.values(devServer?.environments ?? {})) env.moduleGraph.invalidateAll()
      late.set(file, (late.get(file) ?? 0) + f.events * envs() - f.hits)
      inFlight.delete(file); changes.expire(file); drain()
    }, 10_000)
    inFlight.set(file, f)
  }
  // this state outlives a server: a Vite restart (an .env edit) re-runs configureServer below on it. So it stops with
  // the start, never with one server (A1.1)
  ctx.startup?.defer(() => { flushInv.cancel(); for (const f of inFlight.values()) clearTimeout(f.timer) })
  // ...and the change that caused the restart lands nowhere: no hook ever runs for it. The restart lets it go - every
  // change in flight then, since the new server compiles every module afresh from disk, so none can serve older code
  // than its stamp. Its safety timer was its only way out before: for 10 s after an .env edit the barrier stayed shut
  // (every bake answered "behind its frame", the marks waited) and then invalidated the new server's every module. The
  // old server's modules are invalidated as the timer would have (it may answer a request or two before it closes);
  // a hook it still runs for one of them is owed, never credited to a newer event
  const restartLetsGo = (old: ViteDevServer | null) => {
    if (!inFlight.size) return
    for (const env of Object.values(old?.environments ?? {})) env.moduleGraph.invalidateAll()
    for (const [file, f] of [...inFlight]) {
      clearTimeout(f.timer)
      late.set(file, (late.get(file) ?? 0) + f.events * envs() - f.hits)
      inFlight.delete(file); changes.expire(file)
    }
    drain()
  }
  const landed = (file: string) => {
    const owed = late.get(file)
    if (owed) { if (owed > 1) late.set(file, owed - 1); else late.delete(file); return }   // a timed-out event's hook
    const f = inFlight.get(file)
    if (!f) return
    if (++f.hits < envs()) return   // other environments still to run
    f.hits = 0
    setTimeout(() => done(file), 0)
  }
  const observeMarks = () => observed(observe(root, manifest.frames))
  const observeLater = () => whenSettled(() => { if (observeMarks()) { devServer?.ws.send('sh:marks', {}); liveChanged() } })
  /** when the dependency optimiser last renamed the pre-bundles (spec 48 G): a page-wide reload that passed with their
   *  browser hash changed - Vite keeps that hash unless it must reload; a tsconfig edit reloads with it unchanged */
  let depsAt = 0, depsHash: string | undefined
  const depsHashNow = () => (devServer?.environments.client as { depsOptimizer?: { metadata?: { browserHash?: string } } } | undefined)?.depsOptimizer?.metadata?.browserHash
  const hooks: UpdateHooks = {
    // a tick later: Vite finishes this update after the hooks (it invalidates the modules it walks), so
    // a revision is published - and a document stamped with it - only once its code is there to serve.
    // `at` stays in this closure (spec 30 #8): the deferred line writes what it was given, never a lookup
    onFrames: (t: Touched, cause, at) => {
      const release = changes.hold(at)
      setTimeout(() => whenSettled(() => { try { record(t, cause, at) } finally { release() } }), 0)
    },
    onReload(p, passed, at) {
      const h = passed ? depsHashNow() : undefined
      if (h && h !== depsHash) { if (depsHash) depsAt = Date.now(); depsHash = h }
      changes.fullReload(p, passed, at)
    },
  }
  function record(t: Touched, cause: UpdateCause, at: Attribution) {
    const seen = observe(root, manifest.frames, t.file ? { file: t.file } : {})   // this edit's frames only
    // an unattributed reload reloads what is loaded, and leaves the marks to the look at the disk above
    const doc = t.unattributed ? [] : t.doc.filter((id) => !seen.doc.includes(id))
    const touched = t.touched.filter((id) => !seen.doc.includes(id) && !seen.note.includes(id) && !doc.includes(id))
    if (doc.length) recordChanged(root, manifest.frames, doc, { doc: true })
    if (touched.length) recordChanged(root, manifest.frames, touched, { doc: false })
    const reload = [...new Set([...seen.doc, ...t.doc])]
    for (const id of reload) pendingInv.add(id)
    if (reload.length && at.token) pendingChanges.add(at.token.change)
    flushInv()
    if (reload.length || touched.length || seen.note.length) { devServer?.ws.send('sh:marks', {}); liveChanged() }
    changes.update(cause, t.file, reload, t.touched, at)
  }

  /** No theme is only a problem for app frames: a canvas made of content frames alone (Doc, Md,
   *  Diagram ship their own styling) needs none (#4). The shell decides its banner from the live
   *  manifest; the config carries only whether a theme exists. */
  const themeMissing = () => themeFile() == null && !contentOnly(manifest.frames)

  /** Theme resolution: design/theme.css wrapper > configured > detected > empty (spec §5.4). */
  const themeFile = (): string | null => {
    const wrapper = join(root, 'design', 'theme.css')
    if (existsSync(wrapper)) return wrapper
    if (config.theme && existsSync(join(root, config.theme))) return join(root, config.theme)
    if (ctx.detectedThemeCss && existsSync(join(root, ctx.detectedThemeCss))) return join(root, ctx.detectedThemeCss)
    return null
  }

  const main: Plugin = {
    name: 'marver',
    watchChange(id, change) { if (devServer) { flying(id); changes.watch(id, change.event) } },
    // A7: run our handleHotUpdate BEFORE @vitejs/plugin-react's. A marver frame exports `meta`
    // (a non-component) alongside its component, so React Fast Refresh refuses to hot-update it
    // and broadcasts a GLOBAL full-reload (the shell "white zap") as a side effect. By emptying
    // ctx.modules first for a controlled frame, react's hook then sees nothing to refresh and
    // never fires that reload - the shell drives a lease-aware rev-stamped iframe reload instead.
    enforce: 'pre',

    resolveId(id) {
      if (id === VIRTUAL_THEME) {
        const f = themeFile()
        return f ?? '\0' + VIRTUAL_THEME + '.css'
      }
      if (id === VIRTUAL_CONFIG) return '\0' + VIRTUAL_CONFIG
      if (id === VIRTUAL_DATA) return '\0' + VIRTUAL_DATA
    },

    load(id) {
      if (id === '\0' + VIRTUAL_THEME + '.css') {
        if (themeMissing()) console.warn('[marver] no theme detected - frames render unstyled. Create design/theme.css importing your app\'s stylesheet (or set `theme` in design/config.ts).')
        return '/* marver: no theme configured */'
      }
      if (id === '\0' + VIRTUAL_CONFIG) {
        // setup: design/instructions/setup.md is the "no app yet" presence file (init
        // owns it) - the shell shows a banner while it exists, so the state is visible
        // in the thing the human is actually looking at
        // ownership check, not bare existence: a foreign setup.md must not lock the
        // canvas into the no-app banner
        const setupPending = (() => {
          try {
            const s = readFileSync(join(root, 'design', 'instructions', 'setup.md'), 'utf8')
            return s.startsWith('# Setup required') && s.includes('marver init')
          } catch { return false }
        })()
        // wordmark: a declared name (config `name`, else share.name) wins over the repo dir - deploy hosts build
        // from anonymous paths (/app), and the gate already wears the declared name (identity.ts)
        return `export default ${JSON.stringify({ viewports: config.viewports, themes: config.themes, zoomSpeed: config.zoomSpeed, noTheme: themeFile() == null, setup: setupPending, devices: config.devices, projectName: canvasIdentity(root, config).local, branding: config.share.branding, jam: config.jam ? { chime: config.jam.chime, capture: config.jam.capture, names: config.jam.names && config.jam.agent === 'claude', layout: layoutOn(config) } : null, workspace: ws, version: installedVersion() ?? '0.0.0' })}`
      }
      // null in dev - the shell fetches live. Builds provide the real module (build.ts).
      if (id === '\0' + VIRTUAL_DATA) return 'export default null'
    },

    /** HTML frames: inject theme + bridge into any design/**.html Vite serves.
     *  Inline scripts go through vite's html-proxy import-analysis: bare specifiers resolve
     *  through plugins (so `virtual:sh-theme` works); `/@id/` URLs are rejected there. */
    transformIndexHtml: {
      order: 'pre',
      handler(html, hctx) {
        const path = (hctx.originalUrl ?? hctx.path ?? '').split('?')[0]
        if (!path.startsWith('/design/')) return
        const bridge = '/@fs/' + join(clientDir, 'frame-host', 'bridge.js').split('\\').join('/') + '?html=1'
        // the revision this document is served with (spec 26), echoed in its sh:ready
        const frame = manifest.frames.find((f) => '/' + f.file === path)
        const stamp = frame ? docRev(root, manifest.frames, frame.id) : ''
        // head-prepend: module scripts run in DOM order, so the bridge's error listener
        // and theme init beat any authored script in the frame.
        return {
          html,
          tags: [
            { tag: 'script', attrs: { type: 'module' }, children: `import '${VIRTUAL_THEME}'`, injectTo: 'head-prepend' },
            { tag: 'script', attrs: { type: 'module', src: bridge }, injectTo: 'head-prepend' },
            ...(stamp ? [{ tag: 'meta', attrs: { name: 'mv-doc', content: stamp }, injectTo: 'head-prepend' as const }] : []),
          ],
        }
      },
    },

    async configureServer(server: ViteDevServer) {
      // A1.1: what is made here closes with the server - a Vite restart closes the old one and keeps the start
      // - or, when the start fails before Vite listens (Vite then skips its HTTP server's close, so 'close'
      // never comes), with the start that made it, and when a restart's server is never made, with it
      const closers: (() => void)[] = []
      const onClose = (fn: () => void) => { closers.push(fn) }
      const closeAll = () => { for (const fn of closers.splice(0).reverse()) { try { fn() } catch { /* already closed */ } } }
      const withdraw = ctx.startup?.defer(closeAll, server)
      server.httpServer?.once('close', () => { withdraw?.(); closeAll() })
      // a restart: Vite runs this for the new server, then closes the old one, cancelling its pending rescan and
      // its look at the marks - both are taken up here
      // a restart is an input changed (an .env edit): a headless run under way says so (spec 28 A3.8 #22) - the registry
      // is module state, kept across it - and is marked restarted, since the old server's close is about to end its
      // stream: its line says `inputs`, never `cancelled`, and the CLI says the dev server restarted
      if (served++) { restartLetsGo(devServer); manifest = scanFrames(root, projectInfo()); observeLater(); runs.restarted() }
      // spec 28 A1.11: the first middleware - a request naming another workspace, or a service worker's
      // script, is answered before anything of this project is read, written or served (guard.ts).
      // Must stay first: ahead of /api/update, the API, the frame-host route and Vite's own.
      server.middlewares.use(guardMiddleware(ws, () => (depsAt ? Date.now() - depsAt : undefined)))
      // spec 28 A3.8 #17: right after it, a headless run's writes - any it may not make - refused and counted per run
      server.middlewares.use(perfRunBarrier())
      // spec 28 A4.6 #5: the live stream right after them, ahead of everything that serves content - proved both ways
      // (app-live.ts), one hub per server, closed with it. No slot (no proof): a 404, and no hub is made
      const hub = ctx.proof ? createLiveHub({ instance: ctx.proof.instance, read: () => liveSnapshot(live.read(manifest.frames, manifest.boards)), on: (fn) => workActivity.onChange(fn) }) : null
      if (hub) onClose(() => hub.close())
      server.middlewares.use(liveRoute(hub, ctx.proof))
      // a run's inputs (A3.8 #21): the files this watcher watches - this server's from now on - and every event it fires
      // marks the runs under way, even an edit undone before they end
      const viteWatcher = server.watcher
      watching.server = server
      watching.watcher = viteWatcher
      watching.ready = (viteWatcher as unknown as { _readyEmitted?: boolean })._readyEmitted === true
      viteWatcher.once('ready', () => {
        if (watching.watcher !== viteWatcher) return
        watching.ready = true
        for (const w of watching.waiters) w()
        watching.waiters.clear()
      })
      viteWatcher.on('all', (_event, file) => runs.changed(file))
      // the source generation (see bumpGen): unique per server start - unless a start adopts a recorded one whose
      // inputs it finds unchanged (startGen, bake-reuse.ts). Bake asks wait for that decision (bakeReady)
      let bakeGen = Date.now()
      let genEvents = 0   // watched events this server has seen: one before the decision means no adoption
      let genClosed = false
      onClose(() => { genClosed = true })
      const serving = () => !genClosed && watching.server === server
      let genDecided!: () => void
      let bakedNow = () => { /* set once the start decided */ }
      const genReady = new Promise<void>((r) => { genDecided = r })
      // THE #20 FIX. registry.ts lives in node_modules, so Vite stamps its import URL
      // with ?v=<hash> and serves it `max-age=31536000,immutable` - correct for static
      // package code, poison for this one module: its TRANSFORM is dynamic (the glob
      // map tracks the host's design/ tree). A restart re-globs server-side while every
      // open tab trusts its year-long cache, and each canvas bricks with "unknown frame
      // id" - unfixable by hard reload (iframe subresources never revalidate immutable
      // entries). Forcing no-cache keeps the ETag dance honest: 304 while unchanged,
      // fresh 200 the moment the map differs.
      server.middlewares.use((req, res, next) => {
        if (req.url && req.url.includes('/frame-host/registry.ts')) {
          const orig = res.setHeader.bind(res)
          res.setHeader = ((name: string, value: unknown) =>
            orig(name, String(name).toLowerCase() === 'cache-control' ? 'no-cache' : value as any)) as any
        }
        next()
      })

      // Update discovery (dev only): one cached registry check per day (update.ts has
      // the privacy story). Two surfaces from the same result - a stdout line for the
      // terminal, and /__mv/api/update for the shell's pill. Must be registered BEFORE
      // apiMiddleware, whose unknown-endpoint 404 would eat the path.
      const update = checkUpdate(root).catch(() => null)
      update.then((latest) => {
        if (latest) console.log(`\n  update: ${PKG} ${latest} is out (installed ${installedVersion() ?? '?'}) → npm i -D ${PKG}@latest && npx ${NAME} init\n`)
      })
      server.middlewares.use((req, res, next) => {
        const url = new URL(req.url ?? '/', 'http://x')
        if (url.pathname !== `${ROUTE}/api/update`) return next()
        // spec 31 E4: always an answer - { current, latest, checkedAt, state } - read afresh under the daily TTL, so
        // a canvas that runs for days still learns of a release (the Mac app's Home card asks it too)
        void update.then(() => updateStatus(root)).then((u) => {
          res.setHeader('content-type', 'application/json')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify(u))
        }, () => { res.statusCode = 500; res.end('{}') })
      })

      // The dev server may bind IPv6 (localhost -> ::1); a hardcoded 127.0.0.1 would be refused.
      // Build the origin from the ACTUAL bound address, bracketing IPv6 and mapping wildcards to
      // loopback. Shared by /api/shot (so a spoofed Host can't redirect the render) and the
      // file-drop shot inbox below.
      const listeningOrigin = (): string | null => originOf(server.httpServer?.address())

      // Pre-middlewares: our routes + api run before Vite's html fallback.
      // the marks start with the dev server, before any page asks (spec 26)
      initMarks(root, manifest.frames)
      tidyPerfDir(root)   // the perf logs are the owner's alone, and age out (spec 28 A1.7)
      // deck PDFs (spec 31): no job outlives its server - the folder starts empty; a handout's page is served while it prints
      // a restart in this process: the jobs of the server before are cancelled, then their folder goes; and at close
      resetPdf(root)
      // only a real folder inside the project (pdf.ts jobsDirSafe): never through a link to somewhere else
      try {
        if (!checkRealDirs(root, [[join(root, 'design'), 'design'], [join(root, 'design', '.local'), 'design/.local'], [join(root, 'design', '.local', 'pdf'), 'design/.local/pdf']])) rmSync(join(root, 'design', '.local', 'pdf'), { recursive: true, force: true })
      } catch { /* best-effort */ }
      server.httpServer?.once('close', () => resetPdf(root))
      server.middlewares.use((req, res, next) => {
        if (!(req.url ?? '').startsWith(`${ROUTE}/handout/`)) return next()
        import('./pdf.ts').then((m) => m.handoutMiddleware()(req, res as never, next), next)
      })
      // the drawings (spec 38): one service every write to a `.excalidraw` goes through
      let drawHeaderChanged = () => {}
      const draw = new DrawService({
        root,
        fileOf: (id) => manifest.frames.find((f) => f.id === id && f.kind === 'draw')?.file ?? null,
        // a drawing's merged rev (spec 38): its open frames apply it; the live stream (app-live) reads nothing of it
        broadcast: (_event, patch) => server.ws.send('sh:draw', patch as any),
        headerChanged: () => drawHeaderChanged(),
      })
      await draw.register(manifest.frames.filter((f) => f.kind === 'draw').map((f) => f.id))
      const offDrawWork = drawingWork(root).service(() => draw.flush())
      onClose(offDrawWork)
      draw.startSweep()
      onClose(() => draw.stop())
      // agent drive (spec 47): this server's pages and their commands end with it. `link` is asked while it serves
      const drive = createDrive(server.ws, { link: () => `http://localhost:${new URL(listeningOrigin()!).port}/` })
      onClose(() => drive.stop())
      server.middlewares.use(apiMiddleware(root, { draw, drive, viewports: config.viewports, origin: listeningOrigin, bakeGen: () => (genClosed ? -1 : bakeGen), bakeReady: () => genReady, baked: () => bakedNow(), notify: (event) => { server.ws.send(event, {} as any); liveChanged() }, broadcast: (event, payload) => server.ws.send(event, payload as any), onClose, manifest: () => manifest, settled, workspace: ws, inputs,
        themes: config.themes, canvasName: () => canvasIdentity(root, config).local, layout: layoutOn(config) }))
      // the canvas's logo for the Mac app's tab (spec 28 A2.4, A2.9): proved like the document when asked with a nonce
      server.middlewares.use(logoRoute(root, () => canvasIdentity(root, config).logos, ctx.proof))
      server.middlewares.use(routesMiddleware(server, clientDir, {
        doc: (id) => docRev(root, manifest.frames, id),
        docs: () => docRevs(root, manifest.frames),
      }, ctx.proof))

      // the update hooks send sh:frame-invalidated through it - and through the one before it again, should this
      // server go while that one serves on (a restart whose new server could not be made)
      const before = devServer
      devServer = server
      // the pre-bundles this server serves from: once it listens, the optimiser has loaded its cache
      depsHash = depsHashNow()
      server.httpServer?.once('listening', () => { if (devServer === server) depsHash = depsHashNow() })
      onClose(() => { if (devServer === server) devServer = before })
      guardUpdates(server, root, () => manifest, hooks, changes, (sheets) => rescanTheme(sheets), join(clientDir, 'frame-host', 'registry.ts'))   // this server's: a restart that fails leaves the old one its own
      // Boot manifest + watcher (scenes/components only; boards, .local, manifest.json excluded by scope).
      // Broadcast only when the FRAMES changed - plain content edits ride HMR alone (spec
      // §5.6), and a board/folder/description edit (the manifest carries those now) must
      // never re-key the live iframes. The file itself is rewritten on any change.
      let framesKey = JSON.stringify(manifest.frames)
      let scenesKey = JSON.stringify(manifest.scenes)
      // spec 26: the frames on no board are said in the log - at boot, and whenever the list changes
      let unplacedKey = ''
      const sayUnplaced = () => {
        const { unplaced } = readMembership(root, manifest.frames.map((f) => f.id))
        const key = unplaced.join(',')
        if (key && key !== unplacedKey) console.log(`[${NAME}] not on a board (${unplaced.length}): ${unplaced.join(', ')} - every frame goes on the board it belongs to: npx ${NAME} boards pin <board> <scene/frame ...>`)
        unplacedKey = key
      }
      sayUnplaced()
      const regen = debounce(() => {
        manifest = scanFrames(root, projectInfo())   // keep the cached manifest fresh for affectedFrameIds
        void draw.register(manifest.frames.filter((f) => f.kind === 'draw').map((f) => f.id))
        sayUnplaced()
        const changed = writeManifest(root, manifest)
        observeLater()   // a frame added (a new id, a rename) or gone
        const key = JSON.stringify(manifest.frames), sKey = JSON.stringify(manifest.scenes)
        if (changed && key !== framesKey) { server.ws.send('sh:manifest', manifest as any); liveChanged() }
        // a scene's title or description changed (its brief) with the frames intact: the shell
        // relabels its rows off `sh:scenes` - no manifest apply, no iframe re-keyed
        else if (changed && sKey !== scenesKey) server.ws.send('sh:scenes', { scenes: manifest.scenes } as any)
        framesKey = key; scenesKey = sKey
      }, 150)
      onClose(regen.cancel)

      drawHeaderChanged = () => regen()
      server.watcher.on('change', (f) => { if (f.endsWith('.excalidraw')) void draw.onDisk(f).catch((err) => console.error(`[${NAME}] drawing ${f}: ${(err as Error).message}`)) })
      server.watcher.on('add', (f) => { if (f.endsWith('.excalidraw')) void draw.onDisk(f).catch(() => {}) })
      server.watcher.on('unlink', (f) => { if (f.endsWith('.excalidraw')) draw.forget(f) })
      const watched = [join(root, 'design', 'scenes'), join(root, 'design', 'components')]
      const inScope = (file: string) => watched.some((w) => file.startsWith(w))

      // Tailwind's scan set is computed when the theme CSS compiles; a NEW frame file's
      // classes silently miss until that CSS rebuilds (friction log #22 - the canvas
      // renders a confident wrong design). Two phases per add/unlink:
      //   1. invalidate the theme module chain SYNCHRONOUSLY - an iframe mounting off
      //      the manifest event can then never fetch the pre-change compiled CSS;
      //   2. reloadModule (debounced) pushes the recompiled CSS to already-open frames.
      // Stylesheets only: a theme that is a module (design/theme.ts importing its sheets) is walked through, never
      // reloaded - its update has no boundary but the frame host's entry (main.tsx, under Fast Refresh), which then ran
      // again in every frame document: a second React root on the same container, the frame's state lost, the old root left alive
      const themeModules = (): any[] => {
        const f = themeFile()
        if (!f) return []
        const out: any[] = []
        const seen = new Set<any>()
        const css = (mod: any) => String(mod.id ?? '').split('?')[0].endsWith('.css')
        const walk = (mod: any) => {
          if (!mod || seen.has(mod)) return
          seen.add(mod)
          if (css(mod)) out.push(mod)
          for (const im of mod.clientImportedModules ?? mod.importedModules ?? [])
            if (css(im)) walk(im)
        }
        for (const mod of server.moduleGraph.getModulesByFile(f) ?? []) walk(mod)
        return out
      }
      const owed = new Set<string>()   // stylesheets of a frame's own that scan what changed: Tailwind has invalidated them
      const pushTheme = debounce(() => {
        const sheets = [...owed].flatMap((f) => [...server.moduleGraph.getModulesByFile(f) ?? []])
        owed.clear()
        for (const mod of new Set([...themeModules(), ...sheets])) server.reloadModule(mod).catch(() => { /* gone mid-reload */ })
      }, 150)
      onClose(pushTheme.cancel)
      const rescanTheme = (sheets: string[] = []) => {
        for (const mod of themeModules()) server.moduleGraph.invalidateModule(mod)
        for (const f of sheets) owed.add(f)
        pushTheme()
      }

      // The source GENERATION: bumped on any watched change under the project (frames, screens, css,
      // components - anything a frame may import), so a compiled bake (design/.local/bakes/<gen>/) can
      // never outlive an edit; older generations are pruned as they are superseded.
      const localDir = join(root, 'design', '.local'), boardsDirGen = join(root, 'design', 'boards'), manifestPath = join(root, 'design', 'manifest.json')
      // the pages hear of a new generation (sleep.ts): a frame resting on an answer kept for the old one asks again only
      // then - once per burst of changes, never on a timer
      let genPush: ReturnType<typeof setTimeout> | undefined
      onClose(() => clearTimeout(genPush))
      const bumpGen = (f: string) => {
        // one predicate with the digest's (bake-reuse.ts neverBumps), on folder boundaries: design/boards-theme.ts is an
        // input like any other, design/boards/main.json is not
        if (neverBumps(root, f)) return
        bakeGen++
        genEvents++
        // the record named the generation just superseded: gone at once (an edit the record's walk already read must
        // never leave it pairing the old bakes with the new disk)
        if (reuse.recordOnDisk) { reuse.recordOnDisk = false; try { removeRecord(root) } catch { /* best-effort */ } }
        prune()
        scheduleRecord()
        clearTimeout(genPush)
        genPush = setTimeout(() => server.ws.send('sh:bake-gen', { gen: bakeGen } as any), 300)
      }
      // pruned against the generation current when the timer fires: an older timer must never delete a newer one
      const pruning = new Set<ReturnType<typeof setTimeout>>()
      const prune = () => {
        const t = setTimeout(async () => { pruning.delete(t); try { const { pruneBakes } = await import('./bake.ts'); if (serving()) pruneBakes(root, bakeGen) } catch { /* best-effort */ } }, 500)
        pruning.add(t)
      }
      onClose(() => { for (const t of pruning) clearTimeout(t) })
      // A start (bake-reuse.ts): once the watcher is ready, the inputs' digest; the record's generation adopted when it
      // matches and no watched event came first, else today's fresh one. Then the prune - never before: it would
      // delete the generation a start may adopt
      const reuseInputs = (extra: readonly string[]) => ({ root, workspaceRoot: wsRoot !== root ? wsRoot : undefined, pkgDir, version: installedVersion() ?? '0.0.0', chrome: findChrome(), watched: viteWatcher.getWatched(), extra, viteEnv: server.config.env, publicDir: typeof server.config.publicDir === 'string' && server.config.publicDir ? server.config.publicDir : (false as const) })
      let recordTimer: ReturnType<typeof setTimeout> | undefined
      onClose(() => clearTimeout(recordTimer))
      const graphFiles = (): string[] => {
        const g = (server.environments?.client?.moduleGraph ?? null) as unknown as { fileToModulesMap?: Map<string, unknown> } | null
        return g?.fileToModulesMap ? [...g.fileToModulesMap.keys()].filter((f) => isAbsolute(f) && !f.includes(`${sep}node_modules${sep}`)) : []
      }
      /** A file the client graph holds that no transform showed us (a stylesheet's inlined @import of an ignored file):
       *  its bytes at the compile are unknown - the session is tainted. */
      const graphUnseen = (): boolean => {
        // any kind of file (a stylesheet's @import, an asset it inlines, a Tailwind @plugin) - except Marver's own data,
        // which Tailwind registers as the stylesheet's dependency only because it scans it for class names
        // (design/boards/*.json, design/comments/*.jsonl) and nothing compiles from
        for (const f of graphFiles()) if (!seenPaths.has(f) && unwatchedAtStart(root, f) && !under(pkgReal, f) && !marverData(root, f)) { taint(`${rel(root, f)} was compiled unseen`); return true }
        return false
      }
      const record = async () => {
        if (!serving() || reuse.tainted || !reuse.bootU) return
        const g = bakeGen
        if (!existsSync(join(root, 'design', '.local', 'bakes', String(g)))) return   // nothing baked: no walk
        let d: ReturnType<typeof digestOf> = null
        try { d = digestOf(reuseInputs([...reuse.extraKnown, ...seenPaths])) } catch { return }
        if (!d || !serving() || bakeGen !== g) return
        // a file the client graph holds that no transform showed us (a stylesheet's inlined @import of an ignored
        // file): its bytes at the compile are unknown
        if (graphUnseen()) return
        const moved = drifted(reuse.bootU, d.u, (k) => seenSig.get(k), d.live)
        if (moved) return taint(`${moved.replace(/^\w+ /, '')} changed while the server ran`)
        // an edit the walk read is heard within the watcher's latency: it moves the generation, and nothing is written
        await new Promise((r) => { recordTimer = setTimeout(r, WATCH_LATENCY_MS) })
        recordTimer = undefined
        // a stylesheet dependency that entered the graph during the wait is checked too
        if (!serving() || reuse.tainted || bakeGen !== g || graphUnseen()) return
        try {
          if (writeRecord(root, { digest: d.digest, gen: g, extra: d.extra })) { reuse.recordOnDisk = true; reuse.extraKnown = new Set(d.extra) }
        } catch { /* best-effort: the next start is fresh */ }
      }
      const scheduleRecord = () => {
        clearTimeout(recordTimer)
        recordTimer = undefined
        if (!serving() || reuse.tainted || !reuse.bootU) return
        recordTimer = setTimeout(() => { recordTimer = undefined; void record() }, QUIET_MS)
      }
      // a compile that landed asks for a record (the start's quiet moment came before any bake) - never postponing one
      // already due, so a long first load is recorded as it goes
      bakedNow = () => { if (serving() && !reuse.tainted && graphUnseen()) return; if (!recordTimer) scheduleRecord() }
      reuse.onExtra = () => { if (serving()) scheduleRecord() }
      void (async () => {
        try {
          // the watcher's 'ready', on a timer of this server's own: its close clears it (a restart whose new server
          // fails at configure must leave nothing running - startup.test A1.1)
          const ok = await new Promise<boolean>((resolve) => {
            if (watching.ready && watching.watcher === viteWatcher) return resolve(true)
            const done = () => { clearTimeout(t); resolve(true) }
            const t = setTimeout(() => { watching.waiters.delete(done); resolve(false) }, runT().watcherReadyMs)
            watching.waiters.add(done)
            onClose(() => { clearTimeout(t); watching.waiters.delete(done); resolve(false) })
          })
          if (!serving()) return
          // a Vite restart in this process keeps what the boot set up (the config, Tailwind): never certified again
          if (served > 1) { taint('the dev server restarted in place'); return }
          // a polling watcher hears an edit as late as its interval: no fence holds
          if ((viteWatcher as unknown as { options?: { usePolling?: boolean } }).options?.usePolling) { taint('the file watcher polls'); return }
          if (!ok) return
          const rec = readRecord(root)
          const d = digestOf(reuseInputs(rec?.extra ?? []))
          if (!d) { if (rec) removeRecord(root); return }
          // the config's files as the boot loaded them: one edited since, and the compiler runs what the disk no longer says
          const boot = ctx.bakeBoot
          if (boot) {
            const now = [...d.u].filter(([k]) => k.startsWith('boot '))
            if (now.length !== boot.size || now.some(([k, v]) => boot.get(k) !== v)) { taint('the config changed while the server started'); return }
          }
          reuse.bootU = d.u
          reuse.extraKnown = new Set(d.extra)
          const g = genEvents === 0 ? adoptable(root, rec, d) : null
          if (g != null) {
            bakeGen = g
            reuse.recordOnDisk = true
            try { writeFileSync(join(root, 'design', '.local', 'bakes', String(g), 'owner'), String(process.pid)) } catch { /* best-effort */ }
            console.log(`  bakes: reusing the last session's (${d.files} inputs unchanged)`)
          } else if (rec) {
            removeRecord(root)
            console.log(`  bakes: compiled again - ${genEvents ? 'a file changed while the server started' : rec.digest !== d.digest ? 'what they depend on changed since the last session' : 'the last session\'s are gone'}`)
          }
        } catch { reuse.bootU = null }
        finally {
          try { const { pruneBakes } = await import('./bake.ts'); if (serving()) pruneBakes(root, bakeGen) } catch { /* best-effort */ }
          genDecided()
          scheduleRecord()
        }
      })()
      server.watcher.on('add', bumpGen); server.watcher.on('unlink', bumpGen); server.watcher.on('change', bumpGen)
      server.watcher.on('add', (f) => { if (inScope(f)) { regen(); rescanTheme() } })
      server.watcher.on('unlink', (f) => { if (inScope(f)) { regen(); rescanTheme() } })
      // spec 20: statuses are read from context/ (the shipped record, contracts, plans) and from
      // the briefs' `phase`. A change there re-reads the sidebar (`sh:boards`) and the manifest -
      // coalesced per burst, like the boards watcher. context/'s JSON never reaches here (Vite's
      // watch ignores it: an out-of-graph .json change full-reloads every client).
      const contextDir = join(root, 'context') + sep
      let statusTimer: ReturnType<typeof setTimeout> | undefined
      onClose(() => clearTimeout(statusTimer))
      const restatus = (f: string) => {
        if (!f.startsWith(contextDir) && !(inScope(f) && f.endsWith('_brief.md'))) return
        clearTimeout(statusTimer)
        statusTimer = setTimeout(() => { server.ws.send('sh:boards', {}); regen() }, 150)
      }
      server.watcher.on('add', restatus); server.watcher.on('unlink', restatus); server.watcher.on('change', restatus)
      // change: only meta edits matter; scanFrames re-extracts and writeManifest de-dupes writes.
      // a brief's first line is its scene's description; a note file IS its sticky (spec 18)
      server.watcher.on('change', (f) => inScope(f) && (/\.(tsx|jsx)$/.test(f) || f.endsWith('_brief.md') || isNoteFile(f)) && regen())
      // sidebar marks (spec 26): anything a frame reads changed on disk - an edit no hot update
      // carried (a sticky note, a file no page has loaded), an agent, a git pull. The fingerprints
      // say which frames; a hot update has already recorded its own, so nothing counts twice.
      const marksChanged = debounce(observeLater, 300)
      onClose(marksChanged.cancel)
      for (const ev of ['add', 'change', 'unlink'] as const) server.watcher.on(ev, (f) => { if (!f.startsWith(localDir) && !f.startsWith(boardsDirGen)) marksChanged() })
      const configFile = join(root, 'design', 'config.ts')
      server.watcher.on('change', (f) => {
        if (f !== configFile) return
        loadConfig(root).then((c) => { project = { name: canvasIdentity(root, c).local, description: c.description }; regen() }).catch(() => { /* unreadable mid-edit; the next save tries again */ })
      })

      writeManifest(root, manifest)

      // Multi-viewer board sync: Vite's watcher deliberately ignores boards/ (write-loop
      // guard, spec §5.6), so a plain fs.watch broadcasts saves instead. Every viewer
      // whose board is CLEAN re-boots on a foreign sha; the dirty one keeps its edits and
      // converges through the 409 path on its next save. Self-echo is filtered client-side
      // (own save already advanced boardHash to the broadcast sha).
      const boardsDir = join(root, 'design', 'boards')
      try {
        mkdirSync(boardsDir, { recursive: true })   // watch needs it to exist; the API creates it lazily
        const timers = new Map<string, ReturnType<typeof setTimeout>>()
        // a board that is not JSON is said once per content (#6) - at boot, and whenever it changes
        const badBoards = new Map<string, string>()   // file → hash of the invalid content last reported
        const reportBad = (file: string, content: string, error: string) => {
          if (badBoards.get(file) === hash(content)) return
          badBoards.set(file, hash(content))
          console.warn(`[marver] design/boards/${file} is not valid JSON - ${error}`)
        }
        // never through a symlinked design/boards: what lies elsewhere is never read into the log
        if (!checkBoardsDir(root, boardsDir)) for (const b of listBoardFiles(boardsDir).boards) if (b.error) reportBad(`${b.name}.json`, b.content, b.error)
        // the built-in All Scenes board is gone (spec 26): a leftover file is set aside, said once
        if (nodeExists(join(boardsDir, `${ALL_SCENES}.json`))) console.log(`[${NAME}] design/boards/${ALL_SCENES}.json is left over from the All Scenes board, gone since 0.25 - nothing reads it any more; delete it when you like (its threads stay in design/comments/)`)
        // the LIST changed (a board or the folder registry added, written, or deleted): one
        // coalesced `sh:boards` per burst, so the sidebar re-reads its tree - deletions too,
        // which the content broadcast below cannot carry (nothing left to hash)
        let listTimer: ReturnType<typeof setTimeout> | undefined
        const watcher = guarded(watch(boardsDir, (_event, file) => {
          // a board file or the size cache changed: inputs of a headless run under way (spec 28 A3.8 #21) - the main
          // watcher ignores this folder
          if (file?.endsWith('.json')) runs.changed(join(boardsDir, file))
          // the size cache (sizes.ts) is no board and no folder: the shell that wrote it already
          // holds every height in it - a sidebar re-read per settled Doc would be pure churn
          if (!file || !file.endsWith('.json') || file === SIZES_FILE || file === `${ALL_SCENES}.json`) return
          clearTimeout(listTimer)
          listTimer = setTimeout(() => { server.ws.send('sh:boards', {}); regen(); boardsChanged(root) }, 150)   // the manifest carries boards and folders too; boardsChanged re-lights the sidebar's live boards
          clearTimeout(timers.get(file))
          timers.set(file, setTimeout(() => {
            timers.delete(file)
            let content: string
            if (!isRegularFile(join(boardsDir, file))) return   // deleted, a directory, a symlink: never followed, never printed
            try { content = readFileSync(join(boardsDir, file), 'utf8') } catch { return }
            // a mid-write partial must not broadcast - viewers would reload onto garbage; a settled
            // invalid file says why, so the human and the agent both see it
            const { error } = parseBoard(content)
            if (error) { if (!checkBoardsDir(root, boardsDir)) reportBad(file, content, error); return }   // checked per read: the folder can change under us
            badBoards.delete(file)
            const name = file.replace(/\.json$/, ''), sha256 = hash(content)
            // what the writes this server saw say of who wrote it: never proven (spec 30 #18)
            server.ws.send('sh:board', { name, sha256, ...writerOf(root, name, sha256) })
          }, 120))
        }))
        onClose(() => { watcher.close(); clearTimeout(listTimer); for (const t of timers.values()) clearTimeout(t) })
      } catch { /* watch unsupported here - sync degrades to the 409 path */ }

      // The shot inbox: the file-drop transport for the Live Jam verify loop. A run with no
      // shell (droid, opencode, grok, pi) cannot run `marver shot`, and a sandbox may refuse
      // localhost, so "look at my frame" is Write-then-Read (a spawned Claude run, whose sandbox
      // closes design/.local, looks through the look tool instead). The agent drops a `<name>.request.json`
      // ({frame, theme}) here; we render and write `<name>.result.json` ({ok, path|error})
      // next to it, then remove the request. The dir is under design/.local, outside Vite's HMR watch, so requests never
      // reload the canvas.
      try {
        const inbox = join(root, 'design', '.local', 'shots')
        mkdirSync(inbox, { recursive: true })
        const origin = listeningOrigin   // the shared helper hoisted above
        const inFlight = new Set<string>()
        const processRequest = (file: string) => {
          if (!file.endsWith('.request.json') || inFlight.has(file)) return
          const reqPath = join(inbox, file)
          if (!existsSync(reqPath)) return
          inFlight.add(file)
          setTimeout(async () => {   // let the write settle before reading
            const base = file.replace(/\.request\.json$/, '')
            const resultPath = join(inbox, `${base}.result.json`)
            // CLAIM the request by an atomic rename before reading it: whatever the agent writes
            // to the canonical name from now on is a new request, picked up by the next tick, and
            // can never be deleted with this one's result. (An overwrite in the 60ms above simply
            // becomes the claimed content.)
            const claimed = join(inbox, `.${base}.${process.pid}.${Date.now().toString(36)}.claimed`)
            try { renameSync(reqPath, claimed) } catch { inFlight.delete(file); return }   // gone, or someone else's
            try {
              // atomic: an agent polling the result never reads it half-written
              const write = (r: unknown) => {
                const tmp = join(inbox, `.${base}.${process.pid}.tmp`)
                try { writeFileSync(tmp, JSON.stringify(r, null, 2)); renameSync(tmp, resultPath) } catch { try { rmSync(tmp, { force: true }) } catch { /* ignore */ } }
              }
              let spec: Record<string, unknown>
              try {
                spec = JSON.parse(readFileSync(claimed, 'utf8'))
                if (!spec || typeof spec !== 'object' || Array.isArray(spec)) throw new Error('expected an object')
              } catch (err) { write({ ok: false, error: `malformed request - ${(err as Error).message}` }); return }
              // one validator, the same rules as the API: theme, scale, and ONE way of naming frames
              const theme = spec.theme === undefined ? 'light' : spec.theme
              if (typeof theme !== 'string' || !/^[a-z0-9-]+$/i.test(theme)) { write({ ok: false, error: 'invalid theme' }); return }
              const scale = spec.scale === undefined ? undefined : spec.scale
              if (scale !== undefined && !(Number.isInteger(scale) && (scale as number) >= 1 && (scale as number) <= 4)) { write({ ok: false, error: 'invalid scale' }); return }
              const ways = ['frame', 'frames', 'scene', 'all'].filter((k) => spec[k] !== undefined)
              if (ways.length !== 1) { write({ ok: false, error: 'name the frames one way: frame (an id), frames (an array of ids), scene (a name) or all (true)' }); return }
              const o = origin()
              if (!o) { write({ ok: false, error: 'dev server has no address yet - retry' }); return }
              const { checkBatch, shootFrame, shootBatch, resolveFrames } = await import('./shot.ts')
              if (ways[0] === 'frame' && spec.check !== true) {
                if (typeof spec.frame !== 'string') { write({ ok: false, error: 'frame must be a frame id' }); return }
                write(await shootFrame({ root, viewports: config.viewports, frameId: spec.frame, theme, origin: o, scale: scale as number | undefined }))
                return
              }
              // a batch: {frames:[...]} | {scene:"name"} | {all:true} - one browser, several at a time
              // `check: true` (spec 48 H, `marver check` in a sandbox): does each frame render - no picture
              if (spec.check === true && scale !== undefined) { write({ ok: false, error: 'a check takes no scale' }); return }
              const sel = resolveFrames(root, ways[0] === 'frame' ? { frames: [spec.frame] } : spec)
              if (!sel.ok) { write({ ok: false, error: sel.error }); return }
              try {
                if (spec.check === true) { write({ ok: true, check: 1, results: await checkBatch({ root, viewports: config.viewports, frames: sel.frames, theme, origin: o }) }); return }
                const results = await shootBatch({ root, viewports: config.viewports, frames: sel.frames, theme, origin: o, scale: scale as number | undefined })
                write({ ok: true, results })
              } catch (err) { write({ ok: false, error: (err as Error).message }) }
            } finally {
              try { rmSync(claimed, { force: true }) } catch { /* ignore */ }
              inFlight.delete(file)
            }
          }, 60)
        }
        // fs.watch is the fast path; a slow sweep is the backstop, because fs.watch misses
        // events on some filesystems (macOS temp/FSEvents, network mounts) - the same reason
        // the comments daemon pairs its watcher with a rescan. Without it, an agent's request
        // file could sit unprocessed forever on exactly the machines where watching is flaky.
        const inboxWatcher = guarded(watch(inbox, { persistent: false }, (_e, file) => { if (file) processRequest(file) }))
        const sweep = setInterval(() => {
          try { for (const f of readdirSync(inbox)) processRequest(f) } catch { /* dir vanished */ }
        }, 1000)
        sweep.unref?.()
        onClose(() => { inboxWatcher.close(); clearInterval(sweep) })
      } catch { /* no inbox watcher - the HTTP/CLI transport still serves shell-ful agents */ }
    },
  }
  // what Vite compiles, at first sight (firstSight): before any other plugin's transform, so a text module's code is
  // the bytes Vite read
  const bakeInputs: Plugin = {
    name: 'marver:bake-inputs',
    enforce: 'pre',
    transform(code, id) {
      const [file, query] = id.split('?')
      if (!file || file.startsWith('\0') || !isAbsolute(file) || file.includes(`${sep}node_modules${sep}`)) return
      firstSight(file, !query && TEXT_MODULE.test(file) ? code : null)
    },
  }
  return [bakeInputs, main, updatesBeginPlugin(changes), updatesPlugin(root, () => manifest, () => devServer && hooks, landed, changes)]
}

/**
 * The live stream's four adapters (spec 28 A4.6 #7), the hub's `read()`: every board's comment log replayed - cached by
 * its `size:mtimeMs`, so a recompute re-reads only a log that changed (the logs only grow); the frames new now, from the
 * running server's marks (`freshFrames`); Jam's view (`jamLive.view()`, absent when Jam is off or its lock is held
 * elsewhere); and `marver work`'s own leases - never `active()`, which holds the Jam daemon's too (A4.6 r2 #3).
 */
export function liveSources(root: string): { read(frames: readonly Pick<FrameEntry, 'id' | 'file' | 'kind'>[], boards?: readonly { name: string; title?: string }[]): LiveInput; reads(): number } {
  const dir = join(root, 'design', 'comments')
  const cache = new Map<string, { key: string; threads: Thread[] }>()
  let reads = 0
  return {
    read(frames, manifestBoards) {
      const names = listBoards(dir)
      for (const b of cache.keys()) if (!names.includes(b)) cache.delete(b)
      const boards: LiveInput['boards'] = []
      for (const board of names) {
        let key: string
        try { const st = statSync(join(dir, `${board}.jsonl`)); key = `${st.size}:${st.mtimeMs}` } catch { continue }
        let c = cache.get(board)
        if (c?.key !== key) { reads++; c = { key, threads: replay(readLog(dir, board)) }; cache.set(board, c) }
        boards.push({ board, threads: c.threads })
      }
      const cli = workActivity.leases('cli').map(([f]) => f)
      // spec 32 F2: since when the CLI works (the process's clock, never the hub's), the boards pinning its frames, and
      // every board's title - the selector names only those its items and `work` carry
      const titles: Record<string, string> = {}
      for (const b of manifestBoards ?? []) if (b.title) titles[b.name] = b.title
      const since = workClock.since()
      return { boards, fresh: freshFrames(root, frames), jam: jamLive.view?.(), cli,
        ...(since !== undefined ? { cliSince: since } : {}), ...(cli.length ? { pinning: pinningBoards(root, cli) } : {}), titles }
    },
    reads: () => reads,
  }
}

/** The marks look at the frames on disk; true when they recorded something. */
function observed(r: { doc: string[]; note: string[] }) { return r.doc.length + r.note.length > 0 }

function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T & { cancel(): void } {
  let t: ReturnType<typeof setTimeout>
  return Object.assign(((...a: any[]) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms) }) as T, { cancel: () => clearTimeout(t) })
}

/** Extra vite plugin when the host runs Tailwind v4. The host's own @tailwindcss/vite
 *  wins (version-matched to their tailwindcss); the fallback is marver's bundled copy -
 *  Next.js hosts use @tailwindcss/postcss and never have the vite plugin (the blessed
 *  stack would otherwise render every frame without its utility classes). */
export async function tailwind4Plugin(root: string): Promise<Plugin[] | null> {
  const factories: (() => Promise<any>)[] = [
    () => import(join(root, 'node_modules', '@tailwindcss', 'vite', 'dist', 'index.mjs')),
    () => import('@tailwindcss/vite'),
  ]
  for (const load of factories) {
    try {
      const mod = await load()
      const factory = mod.default ?? mod
      const result = factory()
      return Array.isArray(result) ? result : [result]
    } catch { /* try the next source */ }
  }
  return null
}

/** Tailwind v3: inline PostCSS config extending the host's tailwind config with design/ globs. Host files untouched. */
export async function tailwind3Css(root: string): Promise<Record<string, unknown> | null> {
  for (const name of ['tailwind.config.ts', 'tailwind.config.js', 'tailwind.config.mjs', 'tailwind.config.cjs']) {
    const file = join(root, name)
    if (!existsSync(file)) continue
    try {
      const { pathToFileURL } = await import('node:url')
      const twConfig = (await import(pathToFileURL(file).href)).default
      const tailwindcss = (await import(join(root, 'node_modules', 'tailwindcss', 'lib', 'index.js').replace(/\\/g, '/'))).default
      const content = Array.isArray(twConfig.content) ? twConfig.content : twConfig.content?.files ?? []
      return {
        postcss: {
          plugins: [tailwindcss({ ...twConfig, content: [...content, './design/**/*.{ts,tsx,html}'] })],
        },
      }
    } catch (err) {
      console.warn(`[marver] could not extend Tailwind v3 config (${(err as Error).message}). Add './design/**/*.{ts,tsx,html}' to its content globs manually.`)
      return null
    }
  }
  return null
}
