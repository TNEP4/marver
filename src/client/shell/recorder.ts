/**
 * The recorder's page half (spec 28 A1.7): what each board load did, from the page - when it was asked for and
 * committed, when each frame reached its outcome, every move of a node and why, the first quiet second and settled -
 * plus gestures and errors. Records go to the dev server (POST /__mv/api/perf/page) and land in
 * design/.local/perf/page.jsonl; `npx marver perf --loads` reads them back.
 *
 * Dev only - off on a published canvas - and nothing at rest: no timer or frame of its own while no load is in flight
 * and nothing waits to be sent. The store tells it about loads and moves through its hooks (store.ts recorderHooks,
 * withCause); a frame's outcome counts only from the document its iframe shows now (`__mvBoot`, set by the frame
 * bridge). It reaches the canvas only through its dependency-free modules (ctl, admission, the frame registry), never
 * Canvas.tsx or FrameNode.tsx: a locked bundle (no canvas) imports it through the stage.
 */
import { api, isStopped } from './api.ts'
import { CONFIG, PUBLISHED, geometryCause, knownHeight, recorderHooks, reflowIdle, settleRule, useStore, type LoadCause, type Manifest, type MeasureResult, type Node, type RequestCut } from './store.ts'
import type { BoardWriter, LoadTrigger } from '../../shared/perf-records.ts'
import { admissionIdle, onAdmissionIdle } from './canvas/admission.ts'
import { canvasCtl } from './canvas/ctl.ts'
import { bootOf, iframeOf } from './canvas/frame-registry.ts'
import { adopt, bound, bytesOf, fitWithin, KEEPALIVE_BYTES, LOAD_MAX_MS, newId, Outbox, outcomeOf, QUIET_MS, SEND_MS, stackLines, type Kind, type Outcome, type PerfRecord, type Track } from './recorder-core.ts'
import { PERF_RUN, type PerfRunStatus } from './perf-run.ts'
import { displayHz } from './app-perf.ts'
import { nextSeq, PAGE_ID, perfSeams, type LoadPhase } from './recorder-seams.ts'
import type { DropReason, GestureFields } from '../../shared/perf-records.ts'
import { fullRecorder } from '../recorder-level.ts'
import { startReloads } from './recorder-reloads.ts'
import { errorCounted, modesOn, signalSink, startSignals, type SignalError } from './recorder-signals.ts'
import { currentCmd, startCommands } from './commands.ts'
import { selfCounts, startSelf } from './recorder-self.ts'
import { shownPage } from './page-shown.ts'

/** This document, in every record (and, in the app, in its hello: the app's records about this tab carry it). Minted in
 *  recorder-seams.ts, which the spec 30 streams read without importing this module. */
export { PAGE_ID }

type State = ReturnType<typeof useStore.getState>
type View = { x: number; y: number; w: number; h: number }
type Gesture = { type: 'pan' | 'zoom' | 'layout'; ms: number; frames: number; p50: number; p95: number; max: number; over17ms: number; over33ms: number; longFrames: number } & Pick<GestureFields, 'scale' | 'loaf' | 'by'>

interface Load {
  id: string; board: string; cause: LoadCause; t0: number
  committedAt?: number
  /** the last move of this load (the commit counts as one): quiet is a second after it */
  lastMoveAt: number
  /** the last move itself, never the commit - none while nothing moved: the settled or cut record's `lastMove` */
  movedAt?: number
  quietSent: boolean
  /** the visible cohort: the nodes the first camera placement after the commit showed */
  cohort?: Set<string>
  /** spec 30 #49: its cohort's frames all reached their outcome - `board-open`'s `visibleReady` step, said once */
  visibleReady?: true
  /** store changes that moved a node (before drags are merged), their distance, by cause */
  moves: number; distance: number; causes: Record<string, number>
  errors: number; errAt: Map<string, number>
  /** node key -> `${outcome}:${boot}` its last frame record said */
  reported: Map<string, string>
  done?: 'settled' | 'cut'
  /** why it was cut, request or load (a headless perf run's status says it) */
  cutReason?: string
  quietTimer?: ReturnType<typeof setTimeout>; timeout?: ReturnType<typeof setTimeout>; retry?: ReturnType<typeof setTimeout>
}

let on = false
let ws = ''
let capturesPending = (): boolean => false
let sealCaptures = (): void => {}
/** requested, not committed (or cut) yet */
const pending = new Map<string, Load>()
/** requests cut before they committed that may mount all the same (their deadline passed, the page hid or went): a
 *  few, newest last - one that mounts says so (a `commit`, `late`, its cut kept) and owns the geometry from then, its
 *  moves late */
const lapsed = new Map<string, Load>()
/** the load that owns the geometry: the last one committed */
let owner: Load | null = null
/** node key -> what its live document said (page-level: a reload of the same board keeps its documents) */
const tracks = new Map<string, Track>()
/** each node's geometry as last seen - numbers, not the node objects (a move is told by its numbers, whichever objects hold them) */
let baseline = new Map<string, { x: number; y: number; w: number; h: number }>()
const outbox = new Outbox()
/** a drag's or a resize's move record per node while it waits to be sent: the next pointermove adds to it */
const open = new Map<string, PerfRecord>()
let inFlight: PerfRecord[] = []
let sendTimer: ReturnType<typeof setTimeout> | undefined
let sending = false
/** sends whose records never landed, since the page loaded (a headless perf run's `flush()` answers with it) */
let failedSends = 0
/** records lost on this page's side since it loaded - the queue's bound, a send that never landed - however many
 *  `dropped` records said so: the count each one carries starts over, this one never does (`flush()`) */
let lostEver = 0
/** The warm-up load of a headless perf run (spec 28 A3.8 #17): the recorder runs - the driver reads `settled` from
 *  it - and posts nothing. */
const WARM = PERF_RUN?.warm === true
/** what only the canvas knows (Canvas.tsx attaches it): is a pan, zoom or layout animation running; frames asleep */
let motion = { camera: false, preset: false }
let sleeping = (): number => 0
/** errors before any load committed, and their last time by kind (as a load's) */
const unowned = { errors: 0, errAt: new Map<string, number>() }

const env = (kind: Kind, load: string, body: Record<string, unknown>): PerfRecord =>
  ({ ...Object.fromEntries(Object.entries(body).filter(([, x]) => x !== undefined)), v: 1, ws, page: PAGE_ID, load, seq: nextSeq(), ts: Date.now(), kind })
function rec(kind: Kind, load: string, body: Record<string, unknown>): PerfRecord {
  const t0 = selfCounts.on ? performance.now() : 0   // spec 30 #58: the page's `self`
  if (kind !== 'move') open.clear()   // a merged drag ends at the next record of another kind
  const r = env(kind, load, body)
  outbox.push(r)
  armSend()
  if (selfCounts.on) selfCounts.record(performance.now() - t0)
  return r
}
const ownerId = () => owner?.id ?? '-'
/** A load's phase, to whoever listens (spec 30: recorder-seams.ts `load`). */
const phase = (p: LoadPhase) => perfSeams.load.emit(p)
/** ms from the load's request; undefined for a moment before it (a document kept from an earlier load) */
const rel = (L: Load, at?: number) => (at === undefined || at < L.t0 ? undefined : Math.round(at - L.t0))
const node = (key: string) => useStore.getState().nodes.find((n) => n.key === key)
/** The document a node's iframe shows now, by the id its bridge set - absent while a new document has not run its
 *  bridge yet, or when the frame was navigated off this origin (the read throws). */
const liveBoot = (key: string): string | undefined => bootOf(iframeOf(key))
/** the URL revision the node's iframe was given */
const genOf = (key: string) => iframeOf(key)?.src.match(/[?&]r=(\d+)/)?.[1]
function trackOf(n: Node): Track {
  let t = tracks.get(n.key)
  if (!t || t.frame !== n.frame) { t = { frame: n.frame }; tracks.set(n.key, t) }
  return t
}
const cameraMoving = () => motion.camera || motion.preset || canvasCtl.cameraBusy() || useStore.getState().gesture
/** Every method: off - nothing; and the recorder never stands in the way of the canvas. */
const guard = <A extends unknown[]>(fn: (...a: A) => void) => (...a: A): void => { if (!on) return; try { fn(...a) } catch { /* never in the way */ } }

/** Start recording, once, before the first board loads (shell/main.tsx). A published canvas: nothing at all. */
export function startRecorder(opts: { capturesPending: () => boolean; sealCaptures: () => void }): void {
  const w = window as { __mvRecorderOn?: boolean }
  if (on || PUBLISHED || !CONFIG.workspace || w.__mvRecorderOn) return   // a hot-replaced module never records twice
  w.__mvRecorderOn = true
  on = true
  perfSeams.on = true
  ws = CONFIG.workspace
  capturesPending = opts.capturesPending
  sealCaptures = opts.sealCaptures
  recorderHooks.request = (board, cause, trigger, writer) => { try { return request(board, cause, trigger, writer) } catch { return '' } }
  recorderHooks.handover = guard(handover)
  recorderHooks.commit = guard(commit)
  recorderHooks.cut = guard(cutRequest)
  recorderHooks.reflowIdle = settleSoon
  onAdmissionIdle(settleSoon)
  useStore.subscribe(guard(onNodes))
  // the error's own message (not the event's "Uncaught …"), so a render error the boundary also reports is one error
  addEventListener('error', (e) => { if (e instanceof ErrorEvent) recorder.error({ source: 'shell', message: (e.error instanceof Error && e.error.message) || e.message || String(e.error), stack: (e.error as Error | undefined)?.stack }) })
  addEventListener('unhandledrejection', (e) => recorder.error({ source: 'shell', message: `unhandled rejection: ${(e.reason as Error | undefined)?.message ?? String(e.reason)}`, stack: (e.reason as Error | undefined)?.stack }))
  shownPage.addEventListener('visibilitychange', guard(() => {
    if (shownPage.visibilityState !== 'hidden') return
    if (owner && !owner.done) cut(owner, 'hidden')
    cutPending('hidden')
    if (!capturesPending()) void send()   // a capture still to send has the way out first
  }))
  addEventListener('pagehide', guard(leave))
  if (import.meta.env.DEV) (window as unknown as { __mvRecorder: unknown }).__mvRecorder = { page: PAGE_ID, ws, state, send }
  // spec 30: the streams write through the page's envelope and outbox, and start only at the full level (#57, #58)
  perfSeams.record = (kind, body, load) => { if (on) rec(kind, load ?? ownerId(), body) }
  if (!fullRecorder()) return
  for (const start of [startReloads, startSignals, startCommands, startSelf]) { try { start() } catch { /* one stream's start never stops another's, nor the page */ } }
}

/** What only the canvas knows, from Canvas.tsx when it mounts: when the camera or a layout animation starts and stops
 *  (camera-broadcast.ts's observer), and how many frames sleep. Returns the detach. */
export function attachCanvas(c: { onMotion: (fn: (m: { camera: boolean; preset: boolean }) => void) => () => void; sleeping: () => number }): () => void {
  sleeping = c.sleeping
  const off = c.onMotion((m) => { motion = { camera: m.camera, preset: m.preset }; if (on && !m.camera && !m.preset) settleSoon() })
  return () => { off(); sleeping = () => 0; motion = { camera: false, preset: false } }
}

// ---- loads ------------------------------------------------------------------------------------------------------

function request(board: string, cause: LoadCause, trigger?: LoadTrigger, writer?: BoardWriter): string {
  if (!on) return ''
  const t0 = performance.now()
  const L: Load = { id: newId(), board, cause, t0, lastMoveAt: t0, quietSent: false, moves: 0, distance: 0, causes: {}, errors: 0, errAt: new Map(), reported: new Map() }
  pending.set(L.id, L)
  // `load`, its uncommitted `cut` and its `commit` carry the request's own id (the load's, once it commits)
  // spec 30 (#17, #18, `by`): why it read the board, who may have written it, the command behind it
  const why = fullRecorder() ? { trigger, ...writer, by: currentCmd() } : {}
  rec('load', L.id, { board, cause, request: L.id, ...(cause === 'boot' ? { sinceNav: Math.round(t0) } : {}), ...why })
  phase({ phase: 'request', load: L.id, board, cause, ...(fullRecorder() ? { trigger } : {}) })
  // the deadline runs from the request: a load not settled 120 s after it was asked for is cut, committed or not - a
  // board fetch that never answers included
  L.timeout = setTimeout(guard(() => expire(L)), LOAD_MAX_MS)
  return L.id
}

function expire(L: Load): void {
  L.timeout = undefined
  if (pending.has(L.id)) cutRequest(L.id, 'timeout')
  else if (L === owner && !L.done) cut(L, 'timeout')
}

/** A request ends before it commits: superseded, failed, edited or unsaved (the store says), or its deadline passed,
 *  the page hid or went (the recorder knows). */
function cutRequest(id: string, reason: RequestCut | 'timeout' | 'hidden'): void {
  const L = pending.get(id)
  if (!L) return
  pending.delete(id)
  clearTimeout(L.timeout)
  L.timeout = undefined
  L.done = 'cut'
  L.cutReason = reason
  rec('cut', id, { reason, request: id, ms: Math.round(performance.now() - L.t0) })
  phase({ phase: 'cut', load: id, reason, request: true })
  // its fetch may still answer and mount it
  if (reason === 'timeout' || reason === 'hidden') {
    lapsed.set(id, L)
    if (lapsed.size > 8) lapsed.delete(lapsed.keys().next().value!)
  }
}
/** Every request still waiting, cut: the page hid or went. */
const cutPending = (reason: 'hidden') => { for (const id of [...pending.keys()]) cutRequest(id, reason) }

/** A request is about to commit: the load that was up ends here, its board's nodes still in the store - and before the
 *  incoming load's sizes are installed, so by its own: a Doc it waits on to settle stays one that measures, even when
 *  the incoming load read that it no longer does. */
function handover(id: string): void {
  const L = pending.get(id) ?? lapsed.get(id)
  if (L && owner && owner !== L && !owner.done) cut(owner, owner.board === L.board ? 'reload' : 'switch')
}

/** `kept`: the board read again, the nodes whose document stands - any other starts its record over, whatever it held */
function commit(id: string, nodes: readonly Node[], manifest: Manifest, kept?: ReadonlySet<string>): void {
  const L = pending.get(id) ?? lapsed.get(id)
  if (!L) return
  const late = !pending.has(id)
  handover(id)   // ended already, at the handover (store.ts) - the incoming sizes are installed by now
  pending.delete(id)
  lapsed.delete(id)
  owner = L
  L.committedAt = L.lastMoveAt = performance.now()
  // mounting is never a move: the baseline is the nodes about to mount
  baseline = new Map(nodes.map((n) => [n.key, { x: n.x, y: n.y, w: n.w, h: n.h }]))
  const keys = new Set(nodes.map((n) => n.key))
  for (const k of [...tracks.keys()]) if (!(kept ?? keys).has(k)) tracks.delete(k)
  // a request already cut (its deadline passed, the page hid) mounts all the same: said, its cut kept - its board's
  // geometry is its own from here, every move late
  rec('commit', id, { request: id, ms: Math.round(L.committedAt - L.t0), ...facts(nodes, manifest), ...(late ? { late: true } : {}) })
  phase({ phase: 'commit', load: id, ...(late ? { late: true as const } : {}) })
  if (late) return
  L.quietTimer = setTimeout(guard(() => quiet(L)), QUIET_MS)
  // a page hidden already: cut once the set that mounts this load has run - its nodes, not the board it replaces
  if (shownPage.visibilityState === 'hidden') queueMicrotask(guard(() => { if (L === owner) cut(L, 'hidden') }))
}

/** What a load mounts: its frames by kind (Marver has no image frame kind), how many measure, and how many of those
 *  open at a height already known. */
function facts(nodes: readonly Node[], m: Manifest) {
  const byKind = { hifi: 0, content: 0, html: 0 }
  let measuring = 0, savedHeights = 0
  for (const n of nodes) {
    const f = n.missing ? undefined : m.frames.find((x) => x.id === n.frame)
    if (!f) continue
    if (f.kind === 'html') byKind.html++
    else if (f.contentWidth) byKind.content++
    else byKind.hifi++
    if (settleRule(n, m) === 'measure') { measuring++; if (knownHeight(f.id, n.w)) savedHeights++ }
  }
  return { frames: nodes.length, byKind, measuring, savedHeights }
}

// ---- moves ------------------------------------------------------------------------------------------------------

/** The store changed: one reference check, and only when the nodes changed, their numbers against the baseline. A
 *  node new to it joins (a manifest's newcomer, a spawn) - never a move; one gone leaves. */
function onNodes(s: State, prev: State): void {
  if (s.nodes === prev.nodes) return
  const L = owner
  if (!L) return
  const cause = geometryCause() ?? 'unknown'
  for (const n of s.nodes) {
    const b = baseline.get(n.key)
    if (!b) { baseline.set(n.key, { x: n.x, y: n.y, w: n.w, h: n.h }); continue }
    const dx = n.x - b.x, dy = n.y - b.y, dw = n.w - b.w, dh = n.h - b.h
    if (Math.abs(dx) < 0.5 && Math.abs(dy) < 0.5 && Math.abs(dw) < 0.5 && Math.abs(dh) < 0.5) continue
    b.x = n.x; b.y = n.y; b.w = n.w; b.h = n.h
    move(L, n.key, dx, dy, dw, dh, cause)
  }
  if (baseline.size > s.nodes.length + 32) { const keys = new Set(s.nodes.map((n) => n.key)); for (const k of [...baseline.keys()]) if (!keys.has(k)) baseline.delete(k) }
  // a node gone, or now missing, may be what the load waited for
  if (!L.done) settleSoon()
}

function move(L: Load, key: string, dx: number, dy: number, dw: number, dh: number, cause: string): void {
  const late = !!L.done
  if (!late) {
    L.moves++
    L.distance += Math.hypot(dx, dy) + Math.abs(dw) + Math.abs(dh)
    L.causes[cause] = (L.causes[cause] ?? 0) + 1
    L.lastMoveAt = L.movedAt = performance.now()
    clearTimeout(L.quietTimer)
    L.quietTimer = setTimeout(guard(() => quiet(L)), QUIET_MS)
  }
  // a drag is one store change per pointermove: while its record waits to be sent, the next one adds to it
  const merges = cause === 'drag' || cause === 'resize'
  const m = merges ? open.get(key) : undefined
  if (m && m.cause === cause && m.load === L.id && outbox.has(m)) {
    m.dx = Math.round((m.dx as number) + dx); m.dy = Math.round((m.dy as number) + dy)
    m.dw = Math.round((m.dw as number) + dw); m.dh = Math.round((m.dh as number) + dh)
    outbox.touch(m)
    return
  }
  const r = rec('move', L.id, { node: key, dx: Math.round(dx), dy: Math.round(dy), dw: Math.round(dw), dh: Math.round(dh), cause, ...(late ? { late: true } : {}) })
  if (merges) open.set(key, r)
}

// ---- outcomes, quiet, settled, cut ----------------------------------------------------------------------------

function outcomeNow(n: Node, m: Manifest | null): Outcome | null {
  const rule = settleRule(n, m)
  const t = tracks.get(n.key)
  return outcomeOf(rule, t?.frame === n.frame ? t : undefined, rule === 'missing' ? undefined : liveBoot(n.key), { w: n.w, nav: n.nav, gen: genOf(n.key) })
}
/** What a message says of its document, for its track: its URL revision, and the navigation it arrived under. */
const docOf = (n: Node, data: { gen?: unknown }) => ({ gen: data.gen, nav: n.nav })
const said = (n: Node, o: Outcome | 'cut') => `${o}:${tracks.get(n.key)?.boot ?? ''}`

/** A node of the load in flight may have reached its outcome: its frame record, once per outcome and document. */
function progress(n: Node): void {
  const L = owner
  if (L && !L.done && L.committedAt !== undefined) {
    const o = outcomeNow(n, useStore.getState().manifest)
    if (o && L.reported.get(n.key) !== said(n, o)) frameRecord(L, n, o)
    visibleReadyNow(L)
  }
  settleSoon()
}

/** Spec 30 #49: the cohort's frames all reached their outcome - `board-open`'s `visibleReady` step - once per load. */
function visibleReadyNow(L: Load): void {
  if (L.visibleReady || !L.cohort || [...L.cohort].some((k) => !L.reported.has(k))) return
  L.visibleReady = true
  phase({ phase: 'visible-ready', load: L.id })
}

function frameRecord(L: Load, n: Node, outcome: Outcome | 'cut'): void {
  const t = tracks.get(n.key)
  const times = [t?.admittedAt, t?.readyAt, t?.firstMeasureAt, t?.settled?.at]
  rec('frame', L.id, {
    node: n.key, frame: n.frame, gen: genOf(n.key), boot: t?.boot,
    admitted: rel(L, t?.admittedAt), ready: rel(L, t?.readyAt), firstMeasure: rel(L, t?.firstMeasureAt), settled: rel(L, t?.settled?.at),
    outcome,
    // its document is older than the load: a reload of the same board kept it
    ...(times.some((x) => x !== undefined && x < L.t0) ? { kept: true } : {}),
  })
  L.reported.set(n.key, said(n, outcome))
}

function quiet(L: Load): void {
  L.quietTimer = undefined
  if (L !== owner || L.done) return
  if (!L.quietSent) { L.quietSent = true; rec('quiet', L.id, { ms: Math.round(L.lastMoveAt - L.t0) }) }
  trySettle()
}

let soon = false
/** Check after what notified us is done (a hook may run inside a store change). */
function settleSoon(): void {
  if (!on || soon || !owner || owner.done) return
  soon = true
  queueMicrotask(() => { soon = false; try { trySettle() } catch { /* never in the way */ } })
}

/** Settled: every node at its outcome from its live document, no reflow pending or held, admission idle, the camera
 *  still, and a second with no move. Each gate that is not open comes back on its own: the quiet timer, the reflow
 *  and admission notifications, a frame's message - the camera alone is asked again shortly. */
function trySettle(): void {
  const L = owner
  if (!L || L.done || L.committedAt === undefined) return
  if (performance.now() - L.lastMoveAt < QUIET_MS) return
  if (!reflowIdle() || !admissionIdle()) return
  if (cameraMoving()) { L.retry ??= setTimeout(guard(() => { L.retry = undefined; trySettle() }), 150); return }
  const s = useStore.getState()
  const outs = s.nodes.map((n) => outcomeNow(n, s.manifest))
  if (outs.some((o) => !o)) return
  settle(L, s, outs as Outcome[])
}

function settle(L: Load, s: State, outs: Outcome[]): void {
  ensureVisible(L)
  s.nodes.forEach((n, i) => { if (L.reported.get(n.key) !== said(n, outs[i])) frameRecord(L, n, outs[i]) })
  if (!L.quietSent) { L.quietSent = true; rec('quiet', L.id, { ms: Math.round(L.lastMoveAt - L.t0) }) }
  visibleReadyNow(L)
  rec('settled', L.id, {
    ms: Math.round(performance.now() - L.t0), moves: L.moves, distance: Math.round(L.distance), causes: L.causes, lastMove: rel(L, L.movedAt),
    visibleReadyMs: lastReady(L, s.nodes.filter((n) => L.cohort?.has(n.key))), allReadyMs: lastReady(L, s.nodes),
    missing: outs.filter((o) => o === 'missing').length, neverReady: outs.filter((o) => o === 'never-ready').length, errors: outs.filter((o) => o === 'error').length,
    weight: weight(),
  })
  finish(L, 'settled')
  phase({ phase: 'settled', load: L.id })
}

/** The load ended before it settled: another board, a reload of this one, the page hidden, or 120 s. What its nodes
 *  had reached goes with it; the others are `cut`. The cut says how many frames the board had then and how many of
 *  those were ready - one count of one set: frames added while it loaded are in it, frames removed are not. */
function cut(L: Load, reason: 'switch' | 'reload' | 'hidden' | 'timeout'): void {
  if (L.done) return
  const s = useStore.getState()
  ensureVisible(L)
  let ready = 0
  const readyNodes: Node[] = []
  for (const n of s.nodes) {
    const o = outcomeNow(n, s.manifest)
    if (o === 'settled' || o === 'ready') { ready++; readyNodes.push(n) }
    if (!o) frameRecord(L, n, 'cut')
    else if (L.reported.get(n.key) !== said(n, o)) frameRecord(L, n, o)
  }
  rec('cut', L.id, { reason, ms: Math.round(performance.now() - L.t0), lastMove: rel(L, L.movedAt), frames: s.nodes.length, ready, ...(fullRecorder() ? partialTimes(L, readyNodes) : {}) })
  L.cutReason = reason
  finish(L, 'cut')
  phase({ phase: 'cut', load: L.id, reason })
}

/** Spec 30 #19: what a cut load had ready, as `settled` computes it, over the frames ready by then - `visibleReady` says
 *  how many of the cohort that is, so a partial time is never read as the whole. */
function partialTimes(L: Load, ready: readonly Node[]) {
  const visible = ready.filter((n) => L.cohort?.has(n.key))
  return { visibleReadyMs: lastReady(L, visible), allReadyMs: lastReady(L, ready), visibleReady: visible.length }
}
/** ms from the request to the last of these nodes' ready; none while none was. */
function lastReady(L: Load, ns: readonly Node[]): number | undefined {
  const xs = ns.map((n) => tracks.get(n.key)?.readyAt).filter((x): x is number => x !== undefined)
  return xs.length ? Math.max(0, Math.round(Math.max(...xs) - L.t0)) : undefined
}

function finish(L: Load, how: 'settled' | 'cut'): void {
  L.done = how
  clearTimeout(L.quietTimer); clearTimeout(L.timeout); clearTimeout(L.retry)
  L.quietTimer = L.timeout = L.retry = undefined
}

/** A settled load's weight: elements in the shell and its frames, iframes awake and asleep, the heap (Chrome). */
function weight() {
  let domNodes = document.getElementsByTagName('*').length
  const frames = [...document.querySelectorAll<HTMLIFrameElement>('iframe.sh-live[src]')]
  for (const f of frames) { try { domNodes += f.contentDocument?.getElementsByTagName('*').length ?? 0 } catch { /* another origin */ } }
  const asleep = sleeping()
  const mem = (performance as { memory?: { usedJSHeapSize: number } }).memory
  return { domNodes, iframes: frames.length, awake: Math.max(0, frames.length - asleep), asleep, ...(mem ? { heapMB: Math.round((mem.usedJSHeapSize / 1_048_576) * 10) / 10 } : {}) }
}

// ---- the visible cohort -----------------------------------------------------------------------------------------

const HEADER = 28   // a node's title bar, part of its box (FrameNode)
const cohortIn = (v: View) => new Set(useStore.getState().nodes
  .filter((n) => n.x < v.x + v.w && n.x + n.w > v.x && n.y < v.y + v.h && n.y + n.h + HEADER > v.y).map((n) => n.key))
/** No fit landed before the load ended (a reload of the board in view): the cohort is what the camera shows. */
function ensureVisible(L: Load): void {
  if (L.cohort || L.committedAt === undefined) return
  const v = canvasCtl.view()
  L.cohort = v ? cohortIn(v) : new Set()
  rec('visible', L.id, { nodes: L.cohort.size, ms: Math.round(performance.now() - L.t0), assumed: true })
  phase({ phase: 'visible', load: L.id, nodes: L.cohort.size, assumed: true })
}

// ---- errors -----------------------------------------------------------------------------------------------------

let inError = false
/** each reason's `dropped` record while it waits to be sent (the next one adds to it): the errors past a load's 50, and
 *  what a source's rate or a frame's budget refused (spec 30 #33) */
const drops = new Map<DropReason, PerfRecord>()
function drop(reason: DropReason, n: number): void {
  const d = drops.get(reason)
  if (d && d.load === ownerId() && outbox.has(d)) { d.n = (d.n as number) + n; outbox.touch(d) }
  else drops.set(reason, rec('dropped', ownerId(), { n, reason }))
}
/** Every source (spec 30 #27-#33): ≤ 50 per load (those past it counted), the same one at most once a second; messages and
 *  stack lines cut to 200 characters; the modes on with it. An error after the load settled or was cut is `late` - the
 *  load owns the geometry for as long as its board stays open. At the `core` level, what 0.29 did. */
function logError(e: SignalError): void {
  if (inError) return
  inError = true
  try {
    const message = bound(typeof e.message === 'string' ? e.message : String(e.message ?? ''))
    if (!message) return
    const L = owner, mine = L ?? unowned
    const full = fullRecorder()
    const key = `${e.source}|${e.frame ?? ''}|${message}`, now = performance.now()
    if (now - (mine.errAt.get(key) ?? -Infinity) < 1000) { if (full) drop(e.source, 1); return }
    if (mine.errors >= 50) { drop('errors', 1); return }
    mine.errors++
    mine.errAt.set(key, now)
    const stack = Array.isArray(e.stack) ? e.stack.slice(0, 3).map((l) => bound(l)).filter((l): l is string => !!l) : stackLines(e.stack)
    const modes = full ? modesOn() : []
    rec('error', ownerId(), { source: e.source, frame: bound(e.frame), component: bound(e.component), message, ...(stack?.length ? { stack } : {}), ...(L?.done ? { late: true } : {}), ...(full ? e.fields : {}), ...(modes.length ? { modes } : {}) })
    if (modes.length) errorCounted(modes)
  } finally { inError = false }
}
// the signals stream's way in (recorder-signals.ts never imports this module)
signalSink.error = (e) => { if (on) logError(e) }
signalSink.dropped = (reason, n) => { if (on) drop(reason, n) }

// ---- sending ----------------------------------------------------------------------------------------------------

const armSend = () => { if (!sending && sendTimer === undefined && outbox.size) sendTimer = setTimeout(() => { sendTimer = undefined; void send() }, SEND_MS) }
const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
const post = (records: PerfRecord[], keepalive = false) => {
  const t0 = selfCounts.on ? performance.now() : 0   // spec 30 #58: `send`'s own work, and the bytes
  const body = JSON.stringify({ records })
  const sent = api('perf/page', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-mv-c': csrf() },
    body,
    ...(keepalive ? { keepalive: true } : {}),
  })
  if (selfCounts.on) { selfCounts.bytes += bytesOf(body); perfSeams.selfCost('send', performance.now() - t0) }
  return sent
}
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
/** The `dropped` record that says how many went, when any did (the count starts over). */
const droppedNow = (more = 0): PerfRecord[] => {
  const n = outbox.dropped + more
  outbox.dropped = 0
  lostEver += n
  return n ? [env('dropped', ownerId(), { n })] : []
}

/** Everything waiting, in one request (the queue is bounded under what the server takes); one at a time. A network
 *  failure or a server error is tried twice more, 2 s apart; a 403 primes the request cookie once (a page's first
 *  request may go before it exists, as logReload's); any other refusal is final. What never lands is counted. */
async function send(): Promise<void> {
  clearTimeout(sendTimer)
  sendTimer = undefined
  if (!on || sending || !outbox.size) return
  // a perf run's warm-up: what it recorded is the driver's to read, never the log's
  if (WARM) { outbox.takeAll(); outbox.dropped = 0; open.clear(); return }
  sending = true
  let batch: PerfRecord[] = []
  let ok = false
  try {
    batch = [...droppedNow(), ...outbox.takeAll()]
    open.clear()
    inFlight = batch
    for (let attempt = 0; attempt < 3 && !ok; attempt++) {
      if (attempt) await wait(SEND_MS)
      try {
        let r = await post(batch)
        if (r.status === 403) { await api('work').catch(() => {}); r = await post(batch) }
        if (r.ok) ok = true
        else if (r.status < 500 || isStopped(r)) break   // refused (a bad batch), or this canvas stopped: trying again cannot help
      } catch { /* the network: again */ }
    }
  } catch { /* never in the way: what it held is counted below */ }
  if (!ok) { failedSends++; outbox.dropped += batch.filter((r) => r.kind !== 'dropped').length + batch.filter((r) => r.kind === 'dropped').reduce((n, r) => n + (r.n as number), 0) }
  // spec 30 #58: every drop said by a `dropped` record that landed, whatever its reason
  else if (selfCounts.on) selfCounts.dropped += batch.reduce((n, r) => n + (r.kind === 'dropped' ? (r.n as number) || 0 : 0), 0)
  inFlight = []
  sending = false
  armSend()
}

/** The page is going. The load in flight is cut; captures go first - a capture still open is sealed here (whichever
 *  pagehide listener runs first), and while one waits to be sent or is on its way the keepalive allowance is its:
 *  the recorder sends nothing. Else its last records with keepalive, 16 KB at most, the cuts first; the rest counted. */
function leave(): void {
  if (owner && !owner.done) cut(owner, 'hidden')
  cutPending('hidden')
  clearTimeout(sendTimer)
  sendTimer = undefined
  sealCaptures()
  if (capturesPending() || WARM) return
  // a send on its way may not outlive the page: its records again (the report drops a duplicate by its seq)
  const all = [...inFlight, ...outbox.takeAll()]
  if (all.length) {
    // the cuts first, newest first: the load this page leaves in flight ends in the last of them
    const { fit, lost } = fitWithin(all.filter((r) => r.kind === 'cut').reverse(), all.filter((r) => r.kind !== 'cut'), KEEPALIVE_BYTES)
    try { void post([...fit, ...droppedNow(lost)], true).catch(() => {}) } catch { /* going anyway */ }
  }
  // then the reload lines' share (spec 30 #7), after the page's own
  perfSeams.leaving.emit()
}

// ---- a headless perf run (spec 28 A3.8 #17) ----------------------------------------------------------------------

/** The load the page has now - the newest request still waiting, else the one that owns the geometry - and where it
 *  is: requested, committed, settled or cut (with why). `sinceNav`, a boot load's request on the page's clock. */
export function currentLoad(): PerfRunStatus['load'] {
  const L = [...pending.values()].at(-1) ?? owner
  if (!L) return null
  const state = L.done ?? (L.committedAt !== undefined ? 'committed' : 'requested')
  return { id: L.id, state, ...(L.cutReason ? { reason: L.cutReason } : {}), ...(L.cause === 'boot' ? { sinceNav: Math.round(L.t0) } : {}) }
}

/** Everything recorded so far sent now, until nothing waits and nothing is on its way (15 s at most): whether every
 *  batch this page ever sent landed, and no record was ever lost to the queue's bound. The driver awaits it before it
 *  ends the page. A warm-up posts nothing: true. */
export async function flush(): Promise<boolean> {
  if (!on) return false
  if (WARM) return true
  const by = performance.now() + 15_000
  while ((sending || outbox.size) && performance.now() < by) {
    if (!sending) await send()
    else await wait(25)
  }
  return !sending && !outbox.size && !outbox.dropped && failedSends === 0 && lostEver === 0
}

// ---- for tests --------------------------------------------------------------------------------------------------

function state() {
  const s = useStore.getState()
  return {
    owner: owner && { id: owner.id, board: owner.board, cause: owner.cause, committed: owner.committedAt !== undefined, done: owner.done ?? null, cohort: owner.cohort ? [...owner.cohort] : null },
    pending: [...pending.keys()], queued: outbox.size, sending, motion, admissionIdle: admissionIdle(),
    nodes: Object.fromEntries(s.nodes.map((n) => [n.key, outcomeNow(n, s.manifest)])),
  }
}

// ---- what the shell tells it ------------------------------------------------------------------------------------

export const recorder = {
  /** A node's mount got its boot slot (FrameNode). */
  admitted: guard((key: string) => { const n = node(key); if (n) trackOf(n).admittedAt = performance.now() }),
  /** A frame document started (sh:boot): its node's story starts over - before its `load`, without polling. */
  booted: guard((key: string, data: { boot?: unknown; gen?: unknown }) => { const n = node(key); if (n) adopt(trackOf(n), data.boot, liveBoot(key), docOf(n, data)) }),
  /** sh:ready, after the shell's own generation check. */
  ready: guard((key: string, data: { boot?: unknown; gen?: unknown }) => {
    const n = node(key)
    if (!n) return
    const t = trackOf(n)
    if (!adopt(t, data.boot, liveBoot(key), docOf(n, data))) return   // a document since replaced never counts
    t.readyAt ??= performance.now()
    progress(n)
  }),
  /** sh:measure, with what the store took: only a settled report taken at the node's width settles it. */
  measured: guard((key: string, data: { boot?: unknown; gen?: unknown; settled?: unknown }, took: MeasureResult) => {
    const n = node(key)
    if (!n) return
    const t = trackOf(n)
    if (!adopt(t, data.boot, liveBoot(key), docOf(n, data))) return
    t.firstMeasureAt ??= performance.now()
    // the first settled report at a width is when the node settled there
    if (data.settled === true && took.took === 'fit' && took.w !== undefined && t.settled?.w !== took.w) t.settled = { at: performance.now(), w: took.w }
    else if (took.took === 'width') delete t.settled   // its width changed: the next report is the one
    progress(n)
  }),
  /** sh:error, after the shell's generation check: recorded, and the node's outcome when it is its live document's. */
  frameError: guard((key: string, data: { id?: unknown; boot?: unknown; gen?: unknown; message?: unknown; stack?: unknown }) => {
    // an error from a document since replaced is no error of this page's (the shell drops it before here too)
    if (typeof data.boot !== 'string' || data.boot !== liveBoot(key)) return
    const n = node(key)
    logError({ source: 'frame', frame: bound(data.id) ?? n?.frame, message: data.message, stack: data.stack })
    if (!n) return
    const t = trackOf(n)
    if (adopt(t, data.boot, liveBoot(key), docOf(n, data))) { t.errorAt ??= performance.now(); progress(n) }
  }),
  /** The ready watchdog's second silence (FrameNode): never-ready for this navigation. The frame stays loading. */
  neverReady: guard((key: string) => {
    const n = node(key)
    if (!n) return
    trackOf(n).neverReady = { at: performance.now(), nav: n.nav ?? 0 }
    progress(n)
  }),
  /** The iframe's load event: one more moment to check - it never resets an outcome. */
  loaded: guard((_key: string) => settleSoon()),
  /** Where a fit sends the camera, in world px (Canvas.tsx): the first one after a commit is the visible cohort. */
  placed: guard((view: View) => {
    const L = owner
    if (!L || L.committedAt === undefined || L.cohort) return
    L.cohort = cohortIn(view)
    rec('visible', L.id, { nodes: L.cohort.size, ms: Math.round(performance.now() - L.t0) })
    phase({ phase: 'visible', load: L.id, nodes: L.cohort.size })
  }),
  /** A pan, zoom or layout animation ended (perf.ts). */
  gesture: guard((g: Gesture) => {
    let seen = {}
    // spec 30 #34: what it ended showing, and the documents awake then (iframes minus asleep, as `weight()`)
    if (fullRecorder()) {
      const v = canvasCtl.view()
      seen = { ...(v ? { visible: cohortIn(v).size } : {}), awake: Math.max(0, document.querySelectorAll('iframe.sh-live[src]').length - sleeping()) }
    }
    rec('gesture', ownerId(), { ...g, hz: displayHz() ?? undefined, ...seen })
    settleSoon()
  }),
  /** An error the shell saw: its own (window, ShellBoundary) or the play stage's. A shell error goes out at once. */
  error: guard((e: { source: 'shell' | 'stage'; message: unknown; stack?: unknown; component?: string }) => {
    logError(e)
    if (e.source === 'shell' && !capturesPending()) void send()
  }),
}
