/**
 * Captures in the shell (spec 27, Part 3): `S` starts one, `E` ends it - everything you say, write
 * and do while it is open is one timeline, on one clock.
 *
 * The frames record what happens inside them (frame-host/trail.js) and post it here; this module
 * owns everything else: the capture ids, the load-bound handshake per mounted instance (a frame can
 * show twice; a document replaced mid-capture never binds), canvas-mode clicks and hovers (the
 * shell's overlay keeps the click and asks the frame what is under it), the UI steps the shell
 * itself takes (select, device, theme, copy, interactive mode), notes, pictures - and the end: the
 * flush, the drain, the seal, and the post of the sealed record.
 *
 * A capture is recording, then draining, then sealed. One records at a time: `S` while one records
 * starts nothing - it is ended (E) or dropped (Esc) first. Each message lands in the capture whose
 * id it carries.
 */
import { onScreen, usable } from './inset.ts'
import { create } from 'zustand'
import { slideSize } from '../const.ts'
import { CONFIG, PUBLISHED, SLIDE_INTRINSIC, geometryCause, layoutOn, stoppedFor, useStore, type Node } from './store.ts'
import { UNPLACED } from './hash.ts'
import type { Bundle, CaptureRecord, Step, View } from '../../server/jam/types.ts'
import type { ComposerFile } from './composer.tsx'
import { forgetHeard, RATE, setWordsListener, voiceBegin, voiceDrop, voiceEnd } from './jam-voice.ts'
import { startSteps, touchedFrames } from '../../shared/capture-frames.ts'
import { onStageSize, stageSize } from './stage-size.ts'
import { api, holdsReload } from './api.ts'
import { unsavedWhen, workChanged } from './unsaved.ts'
import { bytesOf } from './recorder-core.ts'
import { LIVE_PICTURE_MS, liveAsk, takeLive } from './live-picture.ts'
import { onStroke, onStrokeEnter, onStrokeStart, finishStroke, type LaserStroke } from './laser-strokes.ts'
import { admitReply, drawRefOf, dropPath, laserStepOf, strokeAskOf, strokeWork, thin, type LaserWork, type WorkFrame } from './jam-laser.ts'
import { saidBetween } from '../../shared/laser-path.ts'
import { useDrawPlay } from './draw/play-state.ts'
import { onCommentsStored } from './comment-stored.ts'
import { END_STROKES, PICTURES, STROKE_MAX, endStrokeOf, pictureRoom, picturesAtCap, strokeCrop, type PictureWhy, type StrokeBox } from '../../shared/stroke.ts'
import { cleanRuns, drawingStroke, renderStroke, requestStrokePicture, setStrokeTaker, uploadExport, type StrokeAsk, type StrokeMarkAsk } from './stroke-picture.ts'

const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
const now = () => performance.timeOrigin + performance.now()
const rand = (n = 6) => Math.random().toString(36).slice(2, 2 + n).padEnd(n, '0')
/** One recorder answers a flush within this; one that does not is noted in the record. */
const FLUSH_MS = 500
const PROBE_MS = 500
/** A picture is a render on the server: two at once in a cold browser on a busy Mac (a model downloading,
 *  words being transcribed) took 5-6 s in a trial, so the page waits long enough not to throw a good one away. */
const PICTURE_MS = 20_000
/** Spec 40 10.10, 10.18: a stroke's path probe is answered within this, or the stroke keeps no `over` from that frame. */
const PATH_MS = 800
/** Overflow at admission (10.18): 200 strokes at most, 16 steps of headroom under the server's 5,000 for the closing
 *  steps, and runs thinned to 8 points while the record passes 1,500,000 characters. */
const MAX_STROKES = 200
const MAX_STEPS = 5000
const HEADROOM = 16
const THIN_AT = 1_500_000

// ---- mounted instances: one per canvas node, and the play stage ------------------------------------

interface Instance { key: string; iframe: HTMLIFrameElement; nonce?: string; doc?: Document | null; captureDoc?: string }
const instances = new Map<string, Instance>()
const post = (inst: Instance, msg: unknown) => { try { inst.iframe.contentWindow?.postMessage(msg, location.origin) } catch { /* gone */ } }
/** Is this message from the document the instance bound to? Checked on EVERY message: a document
 *  replaced since - even before its `load` fired - is dropped. */
const current = (inst: Instance) => !!inst.doc && inst.iframe.contentDocument === inst.doc

/** The instance's iframe fired `load` - a new document: nothing from it is accepted until it answers
 *  a hello carrying the nonce sent now, while that exact Document is still current. */
export function frameLoaded(key: string, iframe: HTMLIFrameElement | null) {
  if (!iframe) return
  const inst: Instance = { key, iframe, nonce: `n-${rand(10)}`, doc: iframe.contentDocument }
  instances.set(key, inst)
  post(inst, { type: 'sh:capture-hello', nonce: inst.nonce })
}
export function frameGone(key: string) { instances.delete(key) }

/** A frame (or the stage) became ready: tell it whether a capture records, and the keys owned now. */
export function frameReady(key: string) {
  const inst = instances.get(key)
  if (!inst) return
  // a recorder installed after `load` (the stage mounts late) missed the hello: ask again, while the
  // Document the hello was bound to is still the one in the iframe
  if (inst.nonce && current(inst)) post(inst, { type: 'sh:capture-hello', nonce: inst.nonce })
  const cur = useJamCapture.getState().current
  if (cur) post(inst, { type: 'sh:capture', id: cur, on: true })
  post(inst, { type: 'sh:keys', owned: ownedNow, on: onNow })
}

// ---- owned keys, mirrored into every frame ------------------------------------------------------------

/** Always owned: ⌘K / Ctrl+K open search (spec 35) - forwarded by a focused frame like any owned key. Not on a
 *  published canvas, which has no search: there the key stays the browser's. */
const ALWAYS = PUBLISHED ? [] : ['Ctrl+k', 'Meta+k']
let ownedNow: string[] = [...ALWAYS]
let onNow: string[] = []
/** The keys the shell owns right now (`[Ctrl+][Meta+][Alt+][Shift+]key`), posted to every instance on
 *  change: a frame consumes them itself (before a focused button sees ⏎) and forwards them. `on`: the letters of the
 *  shell modes on now ('t' while the Target is on) - the only plain letters a drawing being edited gives up (spec 40
 *  10.2; keys.js). */
export function setOwnedKeys(keys: string[], on: string[] = []) {
  const next = [...new Set([...keys, ...ALWAYS])].sort()
  const nextOn = [...new Set(on)].sort()
  if (next.join() === ownedNow.join() && nextOn.join() === onNow.join()) return
  ownedNow = next
  onNow = nextOn
  for (const inst of instances.values()) post(inst, { type: 'sh:keys', owned: ownedNow, on: onNow })
}

// ---- the captures -------------------------------------------------------------------------------------

export interface Point { n: number; key: string; x: number; y: number }   // a numbered point, in frame-local px
interface Cap {
  id: string
  state: 'recording' | 'draining'
  board: string
  t0: number
  steps: (Step & { seq?: number; src?: string })[]
  seen: Set<string>                        // `${instance}|${captureDoc}|${seq}` - dedupe
  points: Point[]
  pictures: string[]
  probes: number                           // probe answers still out
  shots: number                            // picture requests still out
  /** its timing (spec 27a Part D): when E was pressed, the wait for its last words, each picture's time, the missing ones;
   *  `live` (A4.6 #36): the app's pictures of the stage kept, the ones that failed, and the renders that replaced them */
  timing?: { endAt?: number; wordsMs?: number; pics: number[]; late: number; failed: number; live?: { count: number; failed: number; fellBack: number } }
  shotFrames: string[]                     // frames pictured (or being pictured) in it: an automatic picture is taken once per frame
  /** spec 40 10.14: the laser strokes on each frame (requestStrokePicture) - its end picture carries them all - and the
   *  stroke pictures still being taken (their own budget) */
  strokes: { frame: string; key: string; n?: number; runs: [number, number][][]; draw: boolean }[]
  strokeShots: number
  review?: boolean                         // ended with ⇧E: it waits for its read-back (E: queued once sealed)
  endShot?: boolean                        // its end pictures were asked for (once its steps were all in)
  inherited?: string[]                     // Resume: the frames the capture it continues was about (its card's)
  endSizes?: Record<string, { w: number; h: number; play?: true }>   // the sizes as they were at E (what it was about, then)
  endNodes?: { key: string; frame: string; w: number; h: number; visible: boolean }[]   // every instance at E (a step answering late is sized by these)
  sizes: Record<string, { w: number; h: number; play?: true }>   // each frame's size when it was last touched (`play`: on the stage's device)
  keys: Record<string, string>             // each frame's instance last touched (a frame can sit on a board twice)
  sizedAt: Record<string, number>          // when the touch that sized each frame happened (a late answer of an older one is ignored)
  hearing: boolean                         // its words are still coming (the microphone's `final` not in)
  flushWait: Map<string, string>           // instance -> the captureDoc whose flush we wait for
  reviewing?: { card: string; batch: string; rev: number }
  /** Resume: the draft this capture continues, and when recording resumed */
  resumes?: { id: string; at: number }
  /** the Jam session it was made in (Part 5) */
  session?: string
  /** Codex r4-2: the server had not acknowledged it as open when recording began (it is told again until it does) */
  unregistered?: true
  /** spec 40 5b: each stroke recorded in it, by its number - what its step is rebuilt from as its probes answer (a
   *  resumed capture's inherited strokes are not here: they are frozen, 10.18) */
  lasers: Map<number, { work: LaserWork; step: Step }>
  /** the highest stroke number in it (a resume continues from the draft's, 10.11) */
  laserN: number
  /** the overflow rules said so, once each */
  laserFull?: true
  laserThinned?: true
  /** ended in play with strokes in it: the stage's end picture waits until they are all in, so it carries them */
  playEnd?: string
}

interface CaptureState {
  /** the capture recording now */
  current: string | null
  caps: Record<string, Cap>
  /** the notes card: open, and the text not yet added (kept until the capture ends) */
  noteOpen: boolean
  noteDraft: string
  /** 0.42 (plan D5): the note's chips, beside its words - stored under the capture's board; Stop, the drain and a page
   *  leaving commit the stored ones with the words and count the rest (`filesDropped`), never waiting for an upload */
  noteFiles: ComposerFile[]
  /** a number that changes on every capture change - for components to redraw (timer, counts) */
  tick: number
  /** Start one - never while one records (it says so instead). True once it records. */
  /** `session`: the session it belongs to, when the caller knows it before the queue shows it (Start). A session's
   *  capture waits (2 s at most) for the server to acknowledge it as open before it records (spec 45, Codex r4-2) */
  start(reviewing?: Cap['reviewing'], session?: string): Promise<boolean>
  /** E: it goes straight to the queue once it seals; ⇧E (`review`): its read-back opens to check and add to first */
  end(review?: boolean): void
  drop(): void
  /** a note's words and its stored files (0.42: words, files or both) */
  note(text: string, files?: ComposerFile[]): void
  setNoteOpen(open: boolean): void
  setNoteDraft(text: string): void
  setNoteFiles(files: ComposerFile[]): void
  picture(frame?: string): void
  /** the captures sealed, in order, and the card the server made of each - the read-back of one stopped to review
   *  (`review`: ⇧E, or J's wrap-up) opens when capturing stops; one stopped with E never opens anything */
  sealed: { id: string; card?: { id: string; rev: number }; review?: true }[]
  /** sealed captures the server does not hold yet (kept, sent again until it takes them) */
  unsent: string[]
  /** the server did not answer the last send: what is unsent waits for it (sent again every 5 s) */
  away: boolean
  /** Continue a draft that ended too soon: its record is loaded and recording goes on from where it
   *  stopped, under a new id that takes the draft's place when it seals. Dropping it leaves the draft. */
  resume(draft: string, ready?: () => Promise<boolean>): Promise<boolean>
  /** drafts being continued right now (recording, sealing or waiting to send) - the lane hides them */
  resuming: string[]
  /** sealed captures the server refused for their size, kept here for recovery - each a tile on the lane (r2 #2) */
  refused: string[]
  /** the draft whose Resume is settling (its edits saving, its record loading): its read-back's words are
   *  locked meanwhile, so nothing typed can race the start - set by the caller (resumeDraft) before its
   *  first wait, cleared when the Resume is over */
  settling: string | null
  /** the capture ended last (E or ⇧E): if it was stopped to review, its read-back is the one that opens, whatever
   *  seals first */
  lastEnded: string | null
}

/** A note's files as its step keeps them (0.42, plan D5): the stored chips' refs (10 at most); the rest - still
 *  uploading, failed, refused - counted in `filesDropped` and never waited for (`refusedToo`: false at ⏎, where a
 *  refused chip already said why and is simply not sent). The server keeps a ref only when it is stored on the
 *  capture's board. */
export function noteStep(files: ComposerFile[], atSend: boolean): { files?: import('../../shared/files.ts').FileRef[]; filesDropped?: number } {
  const stored = files.flatMap((f) => (f.state === 'stored' ? [f.ref] : [])).slice(0, 10)
  const dropped = files.filter((f) => f.state !== 'stored' && !(atSend && f.state === 'refused')).length + Math.max(0, files.filter((f) => f.state === 'stored').length - 10)
  return { ...(stored.length ? { files: stored } : {}), ...(dropped ? { filesDropped: dropped } : {}) }
}

const mutate = (fn: (s: CaptureState) => void) => useJamCapture.setState((s) => { fn(s); return { caps: { ...s.caps }, tick: s.tick + 1 } })
const capOf = (id: string): Cap | undefined => useJamCapture.getState().caps[id]

/** Add a step to a capture (in place; the timeline is sorted at the seal, by `at` then `seq`). */
function addStep(id: string, step: Step & { seq?: number; src?: string }, keys?: string[], auto = false) {
  mutate((s) => { const c = s.caps[id]; if (c) { c.steps.push(step); sample(c, step, keys, auto) } })
}
/** The stage laid out again (a resize, a device, Fill, a document's width): the frame on it, while a capture records,
 *  is measured as it is now - the last measurement before it leaves the stage is the one kept. */
if (typeof window !== 'undefined') onStageSize(() => {
  const id = useJamCapture.getState().current
  const st = useStore.getState()
  if (!id || !st.play || st.play.at !== stageSize.at) return
  mutate((s) => { const c = s.caps[id]; if (c && c.state === 'recording') c.sizes[stageSize.at] = { w: stageSize.w, h: stageSize.h, play: true } })
})
const sampleSize = sample   // (the watcher has a `sample` of its own)
/** Leaving play selects the frame it ended on: that selection is the shell's, not a touch (until then) */
let playLeftAt = 0
/** A frame's size on screen now: in play the stage's device, on the canvas its node (the one in view). */
function sizeNow(f: string, key?: string): { w: number; h: number; play?: true } | undefined {
  const st = useStore.getState()
  if (st.play) {
    if (st.play.at !== f) return undefined
    // the stage as play last laid it out (a document's reading width, a slide's stage, the window when it fills);
    // before play has laid this screen out, the same rules play follows: a slide's own stage, the window, the preset
    if (stageSize.at === f && stageSize.w > 0 && stageSize.h > 0) return { w: stageSize.w, h: stageSize.h, play: true }
    const entry = st.manifest?.frames.find((x) => x.id === f)
    const slide = (entry && slideSize(entry, CONFIG.viewports)) ?? (st.play.slides ? SLIDE_INTRINSIC : null)
    if (slide) return { w: Math.round(slide.width), h: Math.round(slide.height), play: true }
    if (st.play.device === 'fill') { const u = usable(); return { w: u.width, h: u.height, play: true } }
    const v = CONFIG.viewports[st.play.device]
    return v ? { w: Math.round(v.width), h: Math.round(v.height), play: true } : undefined
  }
  // a drawing opened in play: as it is shown there (spec 40 10.7)
  if (drawPlayAt() === f) { const z = drawPlaySize(); if (z) return { ...z, play: true } }
  // the instance touched first; else the one in view; else any
  const n = (key ? st.nodes.find((x) => x.key === key && x.frame === f) : undefined) ?? visibleNodes().find((x) => x.frame === f) ?? st.nodes.find((x) => x.frame === f)
  return n && n.w > 0 && n.h > 0 ? { w: Math.round(n.w), h: Math.round(n.h) } : undefined
}
/** A frame as it was at E (a capture finishing): its touched instance, else the one then in view, else any. */
function sizeAtEnd(c: Cap, f: string, key?: string): { w: number; h: number; play?: true } | undefined {
  const ns = (c.endNodes ?? []).filter((n) => n.frame === f)
  // a touch of a canvas instance (it names one): that instance as it was at E - over a size seen on the stage
  const touched = key ? ns.find((x) => x.key === key) : undefined
  if (touched && touched.w > 0 && touched.h > 0) return { w: touched.w, h: touched.h }
  if (c.sizes[f]?.play) return c.sizes[f]
  const n = ns.find((x) => x.key === c.keys[f]) ?? ns.find((x) => x.visible) ?? ns[0]
  return n && n.w > 0 && n.h > 0 ? { w: n.w, h: n.h } : undefined
}
/** Each frame a step touches, at the size it is as it is touched (a frame visited on a phone in play keeps the
 *  phone's size, wherever the capture ends). */
function sample(c: Cap, step: { at?: number; event: string; frame?: string; to?: string; frames?: readonly unknown[]; src?: string; view?: { frames?: string[] } }, keys?: string[], auto = false) {
  const nodes = useStore.getState().nodes
  // (a view of one frame - the stage as play opens, a frame zoomed to - is a frame it is about)
  const viewed = step.event === 'view' && step.view?.frames?.length === 1 ? step.view.frames : []
  // (a laser stroke's frames are sized as they were sampled when it ended - jam-laser.ts - never here)
  for (const f of [step.frame, step.to, ...(step.event === 'select' ? (step.frames ?? []) as string[] : []), ...viewed]) {
    if (!f) continue
    // a touch older than the one that sized this frame (its answer came late) changes nothing
    if (step.at !== undefined && (c.sizedAt[f] ?? -Infinity) > step.at) continue
    // the instance it came from (a step's own frame document), or the selected one showing this frame
    const k = [step.src, ...(keys ?? [])].find((x) => x && nodes.some((n) => n.key === x && n.frame === f))
    if (k) c.keys[f] = k
    const z = c.state === 'draining' && c.endNodes ? sizeAtEnd(c, f, k) : sizeNow(f, c.keys[f])
    // a view (play left, a fit) is not a touch: what was seen on the stage keeps the stage's size until the frame is
    // used on the canvas
    if (z && !((auto || step.event === 'view') && c.sizes[f]?.play && !z.play)) {
      c.sizes[f] = z
      if (step.at !== undefined) c.sizedAt[f] = step.at
      // a step answering after E (a hover in flight) was a touch at E: the size kept for E follows the instance it
      // touched - for the seal and the end pictures alike
      if (c.state === 'draining' && c.endSizes && !auto && step.event !== 'view') c.endSizes[f] = z
    }
  }
}

const frameIdOf = (key: string): string | undefined => key === DRAW_PLAY ? drawPlayAt() ?? undefined : useStore.getState().nodes.find((n) => n.key === key)?.frame
/** A drawing opened in play (spec 40 10.7): its instance key, the drawing, and its size as shown. */
const DRAW_PLAY = 'draw-play'
const drawPlayAt = (): string | null => useDrawPlay.getState().at
function drawPlaySize(): { w: number; h: number } | undefined {
  const f = instances.get(DRAW_PLAY)?.iframe
  return f && f.clientWidth > 0 && f.clientHeight > 0 ? { w: Math.round(f.clientWidth), h: Math.round(f.clientHeight) } : undefined
}
/** The view: in play the stage; on the canvas the frames on screen, the one most on screen first (a capture that
 *  touched nothing is about that one, shared/capture-frames.ts) - or, at the start only, the frames selected (a
 *  selection is the capture's focus, not what it keeps seeing). */
const viewNow = (focus = false): View => {
  const s = useStore.getState()
  // in play or slides the surface is the stage: its screen, its device, its theme
  if (s.play) {
    const vp = CONFIG.viewports[s.play.device]
    return { board: s.board, frames: [s.play.at], theme: s.play.theme, viewport: s.play.device, ...(vp ? { width: vp.width, height: vp.height } : {}), mode: s.play.slides ? 'slides' : 'play' }
  }
  // a drawing opened in play (spec 40 10.7): the drawing is the surface, as the stage is
  const dp = drawPlayAt()
  if (dp) { const z = drawPlaySize(); return { board: s.board, frames: [dp], theme: s.viewTheme, ...(z ? { width: z.w, height: z.h } : {}), mode: 'play' } }
  const sel = s.selection.map((k) => s.nodes.find((n) => n.key === k)).filter((n): n is Node => !!n)
  const shown = focus && sel.length ? sel : byArea(visibleNodes())
  const first = shown[0]
  return {
    board: s.board, frames: [...new Set(shown.map((n) => n.frame))], theme: first?.theme ?? s.viewTheme,
    ...(first ? { width: Math.round(first.w), height: Math.round(first.h) } : {}),
    zoom: Math.round((s.scale ?? 1) * 100) / 100, mode: s.interact ? 'interact' : 'canvas',
  }
}

/** These nodes ordered by how much of each is on screen, largest first (a stable sort: equal ones keep their order). */
function byArea(nodes: Node[]): Node[] {
  const area = (n: Node) => {
    const r = document.querySelector(`.sh-node[data-node="${CSS.escape(n.key)}"]`)?.getBoundingClientRect()
    const v = r ? onScreen(r) : null
    return v ? v.width * v.height : 0
  }
  return nodes.map((n) => [n, area(n)] as const).sort((a, b) => b[1] - a[1]).map(([n]) => n)
}

/** The nodes actually on screen now - the canvas's instances whose box meets the viewport, left of
 *  nothing that covers it (the panel and the lane leave their own room). */
export function visibleNodes(): Node[] {
  const s = useStore.getState()
  const out: Node[] = []
  for (const n of s.nodes) {
    if (n.missing) continue
    const el = document.querySelector(`.sh-node[data-node="${CSS.escape(n.key)}"]`)
    const r = el?.getBoundingClientRect()
    // on screen below the scroll edge (inset.ts): a frame under the Mac app's strip is not in view
    if (r && onScreen(r)) out.push(n)
  }
  return out.slice(0, 20)
}

// ---- UI steps: the shell's own, written the moment they happen, only while recording ----------------

let unwatch: (() => void) | null = null
function watchUi() {
  unwatch?.()
  // the frames in view, once the camera has settled (two looks a beat apart agree): a pan to another
  // frame, described without a click, still names it
  // (the set of frames, in any order: the same frames ranked differently by a small pan are not a new view)
  const sig = () => { const v = viewNow(); return `${[...(v.frames ?? [])].sort().join()}@${Math.round((v.zoom ?? 1) * 20) / 20}` }   // frames and zoom
  let lastView = sig()
  let sample = lastView
  const settle = setInterval(() => {
    const id = useJamCapture.getState().current
    if (!id || useStore.getState().play || drawPlayAt()) return
    const now_ = sig()
    if (now_ === sample && now_ !== lastView) { lastView = now_; addStep(id, { at: now(), event: 'view', view: viewNow() }) }
    sample = now_
  }, 600)
  let prev = useStore.getState()
  const unsub = useStore.subscribe((s) => {
    const id = useJamCapture.getState().current
    const p = prev
    prev = s
    if (!id) return
    const at = now()
    if (p.play && !s.play) playLeftAt = performance.now()
    if (s.selection.join() !== p.selection.join() && s.selection.length) {
      addStep(id, { at, event: 'select', frames: [...new Set(s.selection.map((k) => frameIdOf(k)).filter((f): f is string => !!f))] }, s.selection, performance.now() - playLeftAt < 200)
    }
    // what a person did to a node, never what the manifest did (a frame file's theme edited mid-capture is no step)
    if (geometryCause() !== 'manifest') for (const n of s.nodes) {
      const o = p.nodes.find((x) => x.key === n.key)
      if (!o) continue
      // a device change: the node took a preset's size (its width names the viewport)
      if (o.w !== n.w && n.sizeMode === 'device') {
        const vp = Object.entries(CONFIG.viewports).find(([, v]) => v.width === Math.round(n.w))
        addStep(id, { at, frame: n.frame, event: 'device', viewport: vp?.[0] ?? 'custom', width: Math.round(n.w), height: Math.round(n.h), src: n.key })
      } else if ((Math.round(o.w) !== Math.round(n.w) || Math.round(o.h) !== Math.round(n.h)) && n.sizeMode !== 'device' && s.resized !== p.resized && s.resized?.key === n.key) {
        // (a person resized it - never a measurement: only a resize sets `resized`)
        // dragged to a size of its own: a step like a device, and the size it is about now - one step per drag (a
        // drag moves it on every frame: the last step of it, still going, takes the new size)
        const lastSteps = capOf(id)?.steps ?? []
        const last = lastSteps[lastSteps.length - 1] as (Step & { src?: string }) | undefined
        if (last && last.event === 'device' && last.src === n.key && last.viewport === 'custom' && at - last.at < 1500) {
          mutate((st) => { const c = st.caps[id]; const l = c?.steps[c.steps.length - 1] as (Step & { src?: string; width?: number; height?: number }) | undefined; if (c && l) { l.width = Math.round(n.w); l.height = Math.round(n.h); l.at = at; sampleSize(c, l) } })
        } else addStep(id, { at, frame: n.frame, event: 'device', viewport: 'custom', width: Math.round(n.w), height: Math.round(n.h), src: n.key })
      }
      if (o.theme !== n.theme && s.viewTheme === p.viewTheme && (n.theme === 'light' || n.theme === 'dark')) addStep(id, { at, frame: n.frame, event: 'theme', theme: n.theme, src: n.key })
    }
    if (s.viewTheme !== p.viewTheme && (s.viewTheme === 'light' || s.viewTheme === 'dark')) addStep(id, { at, event: 'theme', theme: s.viewTheme })
    // play: the stage's device and theme through the shell's controls (its screen comes from the stage)
    if (s.play && p.play) {
      if (s.play.theme !== p.play.theme && (s.play.theme === 'light' || s.play.theme === 'dark')) addStep(id, { at, frame: s.play.at, event: 'theme', theme: s.play.theme })
      if (s.play.device !== p.play.device) { const vp = CONFIG.viewports[s.play.device]; addStep(id, { at, frame: s.play.at, event: 'device', viewport: s.play.device, width: vp?.width ?? 0, height: vp?.height ?? 0 }) }
    }
    // a screen change the SHELL made (arrows, the walker, a variant): the stage reports its own
    // navigation itself, so a change it reported (sh:stage-at) is not recorded twice
    if (s.play && p.play && s.play.at !== p.play.at) {
      if (stageNav !== s.play.at) screenStep(id, at, s.play.at)
    }
    if (!!s.play !== !!p.play) addStep(id, { at, event: 'view', view: viewNow() })
    if (!!s.interact !== !!p.interact) addStep(id, { at, ...(s.interact || p.interact ? { frame: frameIdOf((s.interact ?? p.interact)!), src: (s.interact ?? p.interact)! } : {}), event: 'interact', on: !!s.interact })
  })
  // a drawing opened in play, or closed: the surface changed (spec 40 10.7)
  const unDraw = useDrawPlay.subscribe((s, p) => {
    const id = useJamCapture.getState().current
    if (!id || s.at === p.at) return
    if (!s.at) playLeftAt = performance.now()
    addStep(id, { at: now(), event: 'view', view: viewNow() })
  })
  unwatch = () => { unsub(); unDraw(); clearInterval(settle) }
}

/** Words heard for a capture (recording or still draining): one `words` step per phrase, at its first
 *  word, each word with its time on the capture's clock (sample 0 = the capture's start). */
setWordsListener((capture, words) => {
  const c = capOf(capture)
  if (!c || !words.length) return
  const ms = (sample: number) => c.t0 + (sample / RATE) * 1000
  addStep(capture, { at: ms(words[0].at), event: 'words', text: words.map((w) => w.w).join(' '), words: words.map((w) => ({ w: w.w, at: ms(w.at) })) })
})

/** A copy happened (path or image, of which frame) - never what the clipboard holds. */
export function recordCopy(what: 'path' | 'image', frame: string) {
  const id = useJamCapture.getState().current
  if (id) addStep(id, { at: now(), frame, event: 'copied', what })
}

// ---- trail from the frames ---------------------------------------------------------------------------

/** A frame or the stage posted something about a capture. `key` is the instance it came from. Returns
 *  true when the message was a capture message (handled or dropped). */
export function onFrameMessage(key: string, data: Record<string, any>): boolean {
  const t = data.type
  if (t !== 'sh:capture-hello' && t !== 'sh:trail' && t !== 'sh:probe' && t !== 'sh:capture-flushed' && t !== 'sh:probe-path-reply') return false
  const inst = instances.get(key)
  if (!inst || !current(inst)) return true
  if (t === 'sh:capture-hello') {
    if (inst.nonce && data.nonce === inst.nonce && typeof data.captureDoc === 'string') {
      inst.captureDoc = data.captureDoc; inst.nonce = undefined
      // bound: tell this document what it may have missed (a frame can be ready before its load fires)
      frameReady(key)
    }
    return true
  }
  if (!inst.captureDoc || data.captureDoc !== inst.captureDoc) return true
  if (t === 'sh:probe') { probeAnswered(key, data); return true }
  if (t === 'sh:probe-path-reply') { pathAnswered(key, data); return true }
  const cap = typeof data.id === 'string' ? capOf(data.id) : undefined
  if (!cap) return true                                   // a capture neither recording nor draining
  if (t === 'sh:capture-flushed') {
    if (cap.flushWait.get(key) === data.captureDoc) { mutate((s) => { s.caps[cap.id]?.flushWait.delete(key) }); trySeal(cap.id) }
    return true
  }
  const dedupe = `${key}|${data.captureDoc}|${data.seq}`
  if (cap.seen.has(dedupe)) return true
  cap.seen.add(dedupe)
  const at = Number(data.at)
  if (!Number.isFinite(at)) return true
  const frame = typeof data.frame === 'string' ? data.frame : frameIdOf(key)
  const base = { at, seq: Number(data.seq) || 0, src: key, ...(frame ? { frame } : {}) }
  const mode = data.mode === 'play' ? 'play' : data.mode === 'canvas' ? 'canvas' : 'interact'
  switch (data.event) {
    case 'pick': case 'click': case 'hover': {
      const pt = data.point && Number.isFinite(data.point.x) ? { x: data.point.x, y: data.point.y } : null
      const n = data.event === 'hover' ? undefined : cap.points.length + 1
      mutate((s) => {
        const c = s.caps[cap.id]
        if (!c) return
        if (n && pt) c.points.push({ n, key, x: pt.x, y: pt.y })
        // `pos`: where it was, frame px (spec 40 10.18) - `point` stays the marker number
        c.steps.push({ ...base, event: data.event, bundle: cleanBundle(data.bundle), mode, ...(n ? { point: n } : {}), ...(pt ? { pos: posOf(pt) } : {}) }); sample(c, { at: base.at, event: data.event, frame: base.frame, src: key })
      })
      if (data.event === 'pick' && frame) void shoot(cap.id, frame, 'pick', key === 'stage' ? undefined : key)
      return true
    }
    case 'field': addStep(cap.id, { ...base, event: 'field', bundle: cleanBundle(data.bundle), value: String(data.value ?? '') }); return true
    case 'screen': screenStep(cap.id, at, String(data.to ?? ''), base.seq); return true
    case 'scroll': if (Number.isFinite(Number(data.y))) addStep(cap.id, { ...base, event: 'scroll', y: Number(data.y) }); return true
    default: return true
  }
}

const posOf = (p: { x: number; y: number }) => ({ x: Math.round(p.x * 10) / 10, y: Math.round(p.y * 10) / 10 })
/** A frame's bundle (`{ el: { semantics: { tag, quote, testId, ariaLabel, role }, cssPath, source } }`,
 *  safeBundle) as the record keeps it: flat, strings only - a masked one keeps its '•••'. */
/** One screen change - each navigation once, by whoever made it (revisits are their own lines). */
function screenStep(id: string, at: number, to: string, seq?: number) {
  if (!capOf(id) || !to) return
  addStep(id, { at, frame: to, event: 'screen', to, ...(seq !== undefined ? { seq } : {}) })
}
/** The stage moved itself to `at` (sh:stage-at): its recorder has the step; the shell's play state
 *  follows without a second line. */
let stageNav: string | null = null
/** Run the play-state update the stage's own navigation causes: during it (and only during it) the
 *  shell does not record a second line. */
export function stageNavigated(at: string, update: () => void) { stageNav = at; try { update() } finally { stageNav = null } }

export const cleanBundle = (b: unknown): Bundle => {
  const o = (b && typeof b === 'object' ? b : {}) as Record<string, any>
  const el = (o.el && typeof o.el === 'object' ? o.el : o) as Record<string, any>
  const sem = (el.semantics && typeof el.semantics === 'object' ? el.semantics : el) as Record<string, unknown>
  const out: Bundle = {}
  for (const k of ['tag', 'quote', 'testId', 'ariaLabel', 'role'] as const) if (typeof sem[k] === 'string') out[k] = sem[k] as string
  for (const k of ['cssPath', 'source'] as const) if (typeof el[k] === 'string') out[k] = el[k] as string
  // the element's box and where in it it was hit (spec 40 5b: kept, no longer dropped), a drawing's element (section 7:
  // a frame's `draw`, or a comment anchor's `el.draw` - its paper point as the paper)
  const fin = (v: unknown) => typeof v === 'number' && Number.isFinite(v)
  const r = o.rect
  if (r && [r.x, r.y, r.w, r.h].every(fin)) out.rect = { x: Math.round(r.x * 10) / 10, y: Math.round(r.y * 10) / 10, w: Math.round(r.w * 10) / 10, h: Math.round(r.h * 10) / 10 }
  const pos = o.pos
  if (pos && fin(pos.fx) && fin(pos.fy)) out.pos = { fx: Math.round(pos.fx * 1000) / 1000, fy: Math.round(pos.fy * 1000) / 1000 }
  const d = o.draw ?? el.draw
  const draw = d && typeof d === 'object' && d.at && typeof d.at === 'object' ? drawRefOf({ type: 'paper', x: d.at.x, y: d.at.y, rev: d.rev }) : drawRefOf(d)
  if (draw) out.draw = draw
  return out
}

// ---- canvas-mode clicks and hovers: the overlay keeps the click and asks the frame ------------------

const probes = new Map<string, { cap: string; key: string; at: number; event: 'click' | 'hover'; x: number; y: number; timer: ReturnType<typeof setTimeout>; selectStep?: Step }>()

const local = (iframe: HTMLIFrameElement, clientX: number, clientY: number) => {
  const r = iframe.getBoundingClientRect()
  const sx = iframe.clientWidth ? r.width / iframe.clientWidth : 1
  const sy = iframe.clientHeight ? r.height / iframe.clientHeight : 1
  return { x: (clientX - r.left) / sx, y: (clientY - r.top) / sy }
}

function probe(key: string, event: 'click' | 'hover', clientX: number, clientY: number, pressAt?: number) {
  const id = useJamCapture.getState().current
  const inst = instances.get(key)
  if (!id || !inst || !current(inst)) return
  const at = now()
  const { x, y } = local(inst.iframe, clientX, clientY)
  const req = `r-${rand(8)}`
  // one act, one line: the select this very click made (the overlay selects on pointerdown) is folded
  // into it when it answers - found now, by reference, whatever lands in the timeline meanwhile
  const frameNow = frameIdOf(key)
  const capNow = capOf(id)
  // the select made between this press and its release (the overlay selects on pointerdown) - however
  // long the press; a selection made before the press is its own line
  const selectStep = event === 'click' && capNow && pressAt !== undefined ? [...capNow.steps].reverse().find((x) => x.event === 'select' && x.at >= pressAt - 5 && x.at <= at && x.frames.length === 1 && x.frames[0] === frameNow) : undefined
  const timer = setTimeout(() => {
    probes.delete(req)
    mutate((s) => { const c = s.caps[id]; if (c) { c.probes -= 1; c.steps.push({ at, frame: frameIdOf(key), event: 'missing', what: `the ${event} at ${Math.round(x)},${Math.round(y)} never answered` }) } })
    trySeal(id)
  }, PROBE_MS)
  probes.set(req, { cap: id, key, at, event, x, y, timer, selectStep })
  mutate((s) => { const c = s.caps[id]; if (c) c.probes += 1 })
  post(inst, { type: 'sh:probe', id, req, x, y })
}

function probeAnswered(key: string, data: Record<string, any>) {
  const p = probes.get(String(data.req ?? ''))
  if (!p || p.key !== key) return
  probes.delete(String(data.req))
  clearTimeout(p.timer)
  const frame = frameIdOf(key)
  mutate((s) => {
    const c = s.caps[p.cap]
    if (!c) return
    c.probes -= 1
    if (!data.bundle) return
    const n = p.event === 'click' ? c.points.length + 1 : undefined
    if (n) c.points.push({ n, key, x: p.x, y: p.y })
    // one act, one line: a click that also selected its frame is one click that names the selection
    const i = p.selectStep ? c.steps.indexOf(p.selectStep as (typeof c.steps)[number]) : -1
    const selects = i >= 0
    if (selects) c.steps.splice(i, 1)
    c.steps.push({ at: p.at, ...(frame ? { frame } : {}), event: p.event, bundle: cleanBundle(data.bundle), mode: 'canvas', ...(n ? { point: n } : {}), pos: posOf(p), ...(selects ? { selects: true } : {}) }); sample(c, { at: p.at, event: p.event, frame, src: key })
  })
  trySeal(p.cap)
  // a click on a field: you mean to type there - the frame turns interactive and the caret goes in the
  // field, so the letters you type are the field's and never end, restart or drop the capture
  if (p.event === 'click' && data.field === true && useJamCapture.getState().current === p.cap) focusField(p.key, p.x, p.y)
}

function focusField(key: string, x: number, y: number) {
  const st = useStore.getState()
  if (st.play || !st.nodes.some((n) => n.key === key)) return
  if (st.interact !== key) st.setInteract(key)
  // after the overlay has stepped aside (interact removes it): focus the iframe, then the field in it
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const inst = instances.get(key)
    if (!inst || !current(inst)) return
    try { inst.iframe.focus() } catch { /* gone */ }
    post(inst, { type: 'sh:focus-at', x, y })
  }))
}

/** The canvas overlay saw a click (not a drag) on a node while a capture records. */
export function canvasClick(key: string, clientX: number, clientY: number, pressAt?: number) { cancelDwell(); probe(key, 'click', clientX, clientY, pressAt) }
/** When the press began, on the capture clock - the overlay calls this on pointerdown. */
export const pressNow = (): number => now()

let dwell: { key: string; cap: string; x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null
/** A capture ending (or dropped) takes its pending hover with it: a dwell belongs to one capture. */
const cancelDwell = () => { if (dwell) { clearTimeout(dwell.timer); dwell = null } }
let lastHover = 0
/** The pointer moved over a node in canvas mode: a hold of 0.8 s without moving past 4 px is a hover
 *  (at most one every 2 s); moving or leaving cancels it. */
export function canvasPointer(key: string | null, clientX = 0, clientY = 0) {
  if (dwell && (!key || key !== dwell.key || Math.hypot(clientX - dwell.x, clientY - dwell.y) > 4)) { clearTimeout(dwell.timer); dwell = null }
  const cur = useJamCapture.getState().current
  if (!key || dwell || !cur) return
  dwell = { key, cap: cur, x: clientX, y: clientY, timer: setTimeout(() => {
    const d = dwell
    dwell = null
    if (!d || d.cap !== useJamCapture.getState().current || performance.now() - lastHover < 2_000) return
    lastHover = performance.now()
    probe(d.key, 'hover', d.x, d.y)
  }, 800) }
  pointerAt = { key, at: performance.now() }
}
/** the node under the pointer lately - where `I` shoots */
let pointerAt: { key: string; at: number } | null = null
/** The laser's layer has the pointer (spec 40 10.4): the node under it is where `I` shoots - and it is never a hover
 *  (a pending one goes). */
export function pointerOver(key: string | null) {
  cancelDwell()
  if (key) pointerAt = { key, at: performance.now() }
}

// ---- the laser (spec 40 5b, 10.8-10.12, 10.18): one step per stroke, its frames asked what it went over ----------

/** The stage's showing sequence now (stage/main.tsx `__mvStage.seq`), read straight from its same-origin document. */
const showingOf = (inst: Instance | undefined): number | undefined => {
  try { const r = (inst?.iframe.contentWindow as { __mvStage?: { seq?: unknown } } | null)?.__mvStage; return typeof r?.seq === 'number' ? r.seq : undefined } catch { return undefined }
}
/** Each stroke's stage showing as it began (a swap mid-stroke makes its probe stale). */
const strokeShowing = new Map<string, number>()
/** Each stroke's frame documents as it entered each frame instance (code review r3 #4): its points there are about that
 *  document - one the frame reloaded and handshook since is another (null: the frame had none yet). */
const strokeDocs = new Map<string, Map<string, string | null>>()
const pathProbes = new Map<string, { cap: string; key: string; doc: string; showing?: number; frame: string; n: number; wf: WorkFrame; timer: ReturnType<typeof setTimeout> }>()
let pathSeq = 0

/** A stroke's step rebuilt from its work (a probe answered, gave up, the record was thinned, its words joined). */
function rebuild(c: Cap, n: number) {
  const l = c.lasers.get(n)
  if (!l) return
  const i = c.steps.indexOf(l.step as (typeof c.steps)[number])
  const next = laserStepOf(l.work, n, cleanBundle)
  if (i >= 0) c.steps[i] = next
  l.step = next
}

/** A stroke ended while a capture records: its step, now, with nothing it went over yet - then one path probe per
 *  frame it crossed (10.10), counted in the work the seal waits for. Past the limits (10.18) it is not recorded: a
 *  missing step says so, once. */
function recordStroke(stroke: LaserStroke) {
  const showing = strokeShowing.get(stroke.id)
  strokeShowing.delete(stroke.id)
  const docs = strokeDocs.get(stroke.id)
  strokeDocs.delete(stroke.id)
  const id = useJamCapture.getState().current
  const c = id ? capOf(id) : undefined
  if (!id || !c || c.state !== 'recording') return
  const held = c.steps.reduce((k, x) => k + (x.event === 'laser' ? 1 : 0), 0)
  if (held >= MAX_STROKES || c.steps.length >= MAX_STEPS - HEADROOM) {
    if (!c.laserFull) mutate((st) => { const x = st.caps[id]; if (x) { x.laserFull = true; x.steps.push({ at: stroke.startedAt, event: 'missing', what: `strokes were not recorded from here on - the capture holds ${held >= MAX_STROKES ? `${MAX_STROKES} strokes` : 'all the steps it can'}` }) } })
    return
  }
  const work = strokeWork(stroke)
  const n = c.laserN + 1
  const step = laserStepOf(work, n, cleanBundle)
  mutate((st) => {
    const x = st.caps[id]
    if (!x) return
    x.laserN = n
    x.steps.push(step)
    x.lasers.set(n, { work, step })
    // each frame it went over is touched (10.9): sized as it is now, on the instance it was drawn on
    for (const f of work.frames) sample(x, { at: step.at, event: 'laser', frame: f.frame, src: f.key })
  })
  for (const f of work.frames) askPath(id, n, f, f.key === 'stage' ? showing : undefined, docs?.has(f.key) ? docs.get(f.key) : undefined)
  // no frame to ask (or none answers): its pictures now
  pictureStroke(id, n)
  fitRecord(id)
}

/** Spec 40 10.14: once every frame a stroke crossed has said what it went over (or given up), each frame's picture of it
 *  is asked for - its frame's first, so the step's own picture is the one the budget keeps when room runs out. Every
 *  frame is asked even past the 6 stroke pictures: that is how its end picture learns the stroke (stroke-picture.ts).
 *  Called before the seal is tried, so the seal waits for the pictures under way. */
function pictureStroke(id: string, n: number) {
  const c = capOf(id)
  const l = c?.lasers.get(n)
  if (!c || !l || l.work.pictured || l.work.frames.some((f) => !f.done)) return
  l.work.pictured = true
  const main = l.step.frame
  const order = [...l.work.frames].sort((a, b) => Number(b.frame === main) - Number(a.frame === main))
  for (const f of order) {
    const ask = strokeAskOf(f, l.step as Extract<Step, { event: 'laser' }>, isDrawing(f.frame))
    // cropped to the stroke's own box plus 25 % (5b) - never grown to a mark's: a stroke across a button inside a page
    // also crossed the page, and its picture would be the whole frame
    const crop = ask && strokeCrop(ask.runs)
    if (ask) void requestStrokePicture({ captureId: id, frameKey: f.key, frame: f.frame, n, runs: ask.runs, marks: ask.marks, ...(crop ? { crop } : {}) })
  }
}

/** One frame's path probe (`entered`: the frame's document as the stroke came over it): the points it crossed (64 at most) - as kept at each pointer event, in `space` (code review r2
 *  #5), and split into their runs (`lens`: each run a visit of its own, r2 #4) - with the request's whole identity (10.18). */
function askPath(id: string, n: number, f: WorkFrame, showing?: number, entered?: string | null) {
  const inst = instances.get(f.key)
  if (!inst || !current(inst) || !inst.captureDoc || !f.points.length) { f.done = true; return }
  // the frame loaded another document since the stroke came over it (a reload and its handshake mid-stroke): its points
  // are about the one that went - never probed against this one (code review r3 #4)
  if (entered !== undefined && entered !== inst.captureDoc) {
    f.done = true
    mutate((st) => { st.caps[id]?.steps.push({ at: now(), frame: f.frame, event: 'missing', what: `stroke ${n} on ${f.frame}: the frame reloaded under it - what it went over is not known` }) })
    return
  }
  // the stage moved to another screen since the stroke began: what it would answer is about another screen
  if (f.key === 'stage' && showing !== undefined && showingOf(inst) !== showing) {
    f.done = true
    mutate((st) => { st.caps[id]?.steps.push({ at: now(), frame: f.frame, event: 'missing', what: `stroke ${n} on ${f.frame}: the screen changed under it - what it went over is not known` }) })
    return
  }
  const requestId = `pp-${rand(10)}`
  const doc = inst.captureDoc
  const timer = setTimeout(() => {
    if (!pathProbes.delete(requestId)) return
    f.done = true
    mutate((st) => { const x = st.caps[id]; if (x) { x.probes -= 1; rebuild(x, n); x.steps.push({ at: now(), frame: f.frame, event: 'missing', what: `what stroke ${n} went over in ${f.frame} never answered` }) } })
    pictureStroke(id, n)
    trySeal(id)
  }, PATH_MS)
  pathProbes.set(requestId, { cap: id, key: f.key, doc, ...(showing !== undefined ? { showing } : {}), frame: f.frame, n, wf: f, timer })
  mutate((st) => { const x = st.caps[id]; if (x) x.probes += 1 })
  post(inst, { type: 'sh:probe-path', id, requestId, key: f.key, doc, ...(showing !== undefined ? { showing } : {}), seq: ++pathSeq, points: f.points, lens: f.lens, ...(f.space ? { space: f.space } : {}) })
}

/** A path probe answered. Dropped unless it is the answer to a request still out, from the same instance and document,
 *  for the same capture and showing (a reply after the seal, a navigation or a replaced capture - 10.10, 10.18). */
function pathAnswered(key: string, data: Record<string, any>) {
  const p = pathProbes.get(String(data.requestId ?? ''))
  if (!p || p.key !== key || data.id !== p.cap || data.doc !== p.doc || data.captureDoc !== p.doc || data.key !== key) return
  if (p.showing !== undefined && data.showing !== p.showing) return
  if (typeof data.frame === 'string' && data.frame !== p.frame) return
  pathProbes.delete(String(data.requestId))
  clearTimeout(p.timer)
  // the stage moved on since it answered (a reply posted just before a navigation, handled after it - code review r2
  // #9): what it says it went over is about the screen the stroke was on, but its scroll and boxes may be the next
  // one's - settled now as not known, as a swap before the ask is
  if (p.showing !== undefined && showingOf(instances.get(key)) !== p.showing) {
    p.wf.done = true
    mutate((st) => { const x = st.caps[p.cap]; if (x) { x.probes -= 1; rebuild(x, p.n); x.steps.push({ at: now(), frame: p.frame, event: 'missing', what: `stroke ${p.n} on ${p.frame}: the screen changed under it - what it went over is not known` }) } })
    pictureStroke(p.cap, p.n)
    trySeal(p.cap)
    return
  }
  p.wf.reply = admitReply(data)
  p.wf.done = true
  mutate((st) => { const x = st.caps[p.cap]; if (x) { x.probes -= 1; rebuild(x, p.n) } })
  pictureStroke(p.cap, p.n)
  trySeal(p.cap)
}

/** Bounded at admission (10.18): while the record passes 1,500,000 characters, its strokes' runs are thinned to 8
 *  points; then the oldest paths go (what they went over, their words and picture stay). A resumed capture's inherited
 *  strokes are never touched. Said once, in a missing step. */
function fitRecord(id: string) {
  const size = (x: Cap) => JSON.stringify(x.steps).length
  const c = capOf(id)
  if (!c || size(c) <= THIN_AT) return
  mutate((st) => {
    const x = st.caps[id]
    if (!x) return
    for (const [n, l] of x.lasers) if (!l.work.thin) { thin(l.work); rebuild(x, n) }
    for (const n of [...x.lasers.keys()].sort((a, b) => a - b)) {
      if (size(x) <= THIN_AT) break
      const l = x.lasers.get(n)!
      if (!l.work.noPath) { dropPath(l.work); rebuild(x, n) }
    }
    if (!x.laserThinned) { x.laserThinned = true; x.steps.push({ at: now(), event: 'missing', what: 'the record grew large: the strokes\' paths were thinned (what they went over and the words stay)' }) }
  })
}

/** At the seal, once the words are in (10.12): each stroke's words, from 1 s before it to 1.5 s after it, clamped to
 *  the capture. A resumed capture's inherited strokes keep theirs, frozen. */
function joinSaid(c: Cap) {
  const words = c.steps.flatMap((x) => (x.event === 'words' ? x.words ?? [] : []))
  // the capture's last instant: its last step, or the last word of its last phrase
  const end = Math.max(c.t0, ...c.steps.map((x) => x.at), ...words.map((w) => w.at))
  for (const [n, l] of c.lasers) {
    const s = l.work.stroke
    const said = saidBetween(words, Math.max(c.t0, s.startedAt - 1000), Math.min(Math.max(end, s.startedAt + s.dur), s.startedAt + s.dur + 1500))
    if (said !== (l.work.said ?? '')) { l.work.said = said || undefined; rebuild(c, n) }
  }
}

if (typeof window !== 'undefined') {
  onStrokeStart((st) => { const v = showingOf(instances.get('stage')); if (v !== undefined) strokeShowing.set(st.id, v) })
  onStrokeEnter((e) => {
    let m = strokeDocs.get(e.id)
    if (!m) { m = new Map(); strokeDocs.set(e.id, m) }
    if (!m.has(e.key)) m.set(e.key, instances.get(e.key)?.captureDoc ?? null)
  })
  onStroke(recordStroke)
}

// ---- comments written during a capture (spec 40 10.13), a Target click on the empty canvas (section 2) ----------

if (typeof window !== 'undefined') onCommentsStored((events) => {
  const id = useJamCapture.getState().current
  if (!id) return
  const at = now()
  for (const e of events) {
    if ((e.type !== 'create' && e.type !== 'reply') || e.agent || !e.id) continue
    const threadId = e.type === 'create' ? e.commentId : e.parentId
    if (!threadId) continue
    // a reply's frame and anchor are its thread's
    const thread = e.type === 'reply' ? threadOf(threadId) : undefined
    const frame = e.frame ?? thread?.frame
    const anchor = e.anchor ?? thread?.anchor
    const body = String(e.body ?? '')
    addStep(id, { at, ...(frame ? { frame } : {}), event: 'comment', threadId, eventId: e.id, ...(e.type === 'reply' ? { reply: true as const } : {}),
      ...(anchor ? { anchor: cleanBundle(anchor) } : {}), excerpt: body.length > 280 ? body.slice(0, 279) + '…' : body, ...(/@marver\b/i.test(body) ? { queued: true as const } : {}) })
  }
})
/** A thread this page knows (the comment store's), for a reply's frame and anchor. */
let threadOf: (id: string) => { frame?: string; anchor?: unknown } | undefined = () => undefined
void import('./comments-store.ts').then(({ useComments }) => { threadOf = (tid) => useComments.getState().threads.find((t) => t.id === tid) as { frame?: string; anchor?: unknown } | undefined })

/** A Target click on the empty canvas while a capture records (spec 40 section 2): a `place` step - where, in world px,
 *  and the frames around it. True when a capture took it (the click copies nothing then, as a pick in a frame). */
export function recordPlace(world: { x: number; y: number }, near?: string | null): boolean {
  const id = useJamCapture.getState().current
  if (!id || !Number.isFinite(world.x) || !Number.isFinite(world.y)) return false
  addStep(id, { at: now(), event: 'place', where: { world: { x: Math.round(world.x), y: Math.round(world.y) } }, ...(near ? { near } : {}) })
  return true
}

// ---- pictures ------------------------------------------------------------------------------------------

/** A stroke drawn on a picture (spec 40 10.14): its runs and numbered marks - document px of the frame (a drawing: its
 *  units) - and its crop (none: the whole frame, an end picture); `n` the stroke's number. */
interface StrokeShot { runs: [number, number][][]; marks: StrokeMarkAsk[]; crop?: StrokeBox; n?: number; starts?: number[] }
/** A drawing frame: its stroke pictures are its own exports */
const isDrawing = (frame: string) => useStore.getState().manifest?.frames.find((x) => x.id === frame)?.kind === 'draw'

/** What a capture's pictures use of its budget (shared/stroke.ts `PICTURES`): its ordinary ones (picks, I, the end)
 *  and its stroke pictures, each with those still being taken. */
function picturesUsed(c: Cap): { ordinary: number; stroke: number } {
  const strokeDone = c.steps.filter((x) => x.event === 'picture' && x.why === 'stroke').length
  return { ordinary: c.pictures.length - strokeDone + c.shots - c.strokeShots, stroke: strokeDone + c.strokeShots }
}

/**
 * One picture of `frame` - one bounded operation with one settlement, counted in `shots` from its start, so the seal
 * waits for it (A4.6 #36): in the Mac app, when the shot is eligible (live-picture.ts, decided here at the trigger), the
 * app's picture of the stage and its upload, under one deadline; on any failure there - and everywhere else - the
 * server's render, as in 0.28. One step at the end: a picture (`source: 'live'` for a live one), or the render's
 * missing step when that fails too; a live failure alone adds none.
 *
 * Spec 40 10.14: the budget - 12 ordinary pictures with 3 kept for the end (a pick or I takes none once 9 are used),
 * and 6 stroke pictures of their own. A `stroke` is drawn on it: a stroke's own picture (`why: 'stroke'`, cropped) or an
 * end picture with every stroke on its frame (taken even when the frame was pictured before) - never a live picture
 * (the stroke has faded from the screen): the server's render with the stroke injected, or a drawing's own export.
 * Resolves to the picture's id, or null.
 */
function shoot(id: string, frame: string, why: PictureWhy, key?: string, stroke?: StrokeShot): Promise<string | null> {
  const c = capOf(id)
  if (!c || !pictureRoom(why, picturesUsed(c))) return Promise.resolve(null)
  // each picture is a render on the server, and the capture waits for it as it ends: a point or the end
  // pictures a frame once - only I asks for another, and a frame with strokes gets its end picture again
  if ((why === 'pick' || (why === 'end' && !stroke)) && c.shotFrames.includes(frame)) return Promise.resolve(null)
  const live = stroke ? null : liveAsk(frame)
  // the instance pictured is the one this frame is about (its size for the run's pictures)
  // (an I picture is a touch at this instant: a hover from before it, answering late, never overrides it)
  const touchAt = now()
  mutate((s) => { const x = s.caps[id]; if (x) { if (why !== 'stroke' && !x.shotFrames.includes(frame)) x.shotFrames.push(frame); if (why === 'key') sample(x, { at: touchAt, event: 'picture', frame, src: key }) } })
  const at = now()
  // the instance it was seen in: its size (a responsive defect is shot as seen) and its theme
  const st = useStore.getState()
  const n = (key ? st.nodes.find((x) => x.key === key && x.frame === frame) : undefined) ?? st.nodes.find((x) => x.frame === frame)
  // as it was seen: on the stage's device now, or as it was on the stage (left play since), or its node
  const seen = c.sizes[frame]
  // after E: as the frame was at E (a resize while it finishes is not part of it); else as it is seen now
  const atEnd = c.state === 'draining' ? c.endSizes?.[frame] ?? (c.endNodes ? sizeAtEnd(c, frame) : undefined) ?? seen : undefined
  const onStage = (st.play && st.play.at === frame) || drawPlayAt() === frame ? sizeNow(frame) : undefined
  const size = atEnd ? { width: atEnd.w, height: atEnd.h } : onStage ? { width: onStage.w, height: onStage.h } : seen?.play && why !== 'key' ? { width: seen.w, height: seen.h } : n ? { width: n.w, height: n.h } : undefined
  const theme = st.play && st.play.at === frame ? st.play.theme : n?.theme ?? st.viewTheme
  mutate((s) => { const x = s.caps[id]; if (x) { x.shots += 1; if (why === 'stroke') x.strokeShots += 1 } })
  const t0 = performance.now()
  let answer!: (pid: string | null) => void
  const result = new Promise<string | null>((r) => { answer = r })
  // `drew`: the stroke is on the picture (an end picture whose drawing could not draw it is a plain render)
  const done = (pid: string | null, late: boolean, source?: 'live' | 'drawing-export', drew = !!stroke) => {
    mutate((s) => {
      const x = s.caps[id]
      if (!x) return
      x.shots -= 1
      if (why === 'stroke') x.strokeShots -= 1
      const tm = (x.timing ??= { pics: [], late: 0, failed: 0 })
      if (pid) tm.pics.push(Math.round(performance.now() - t0)); else if (late) tm.late++; else tm.failed++
      if (live) { const l = (tm.live ??= { count: 0, failed: 0, fellBack: 0 }); if (source) l.count++; else { l.failed++; if (pid) l.fellBack++ } }
      if (pid) {
        x.pictures.push(pid)
        x.steps.push({ at, frame, event: 'picture', id: pid, why, ...(source ? { source } : {}), ...(why === 'stroke' && stroke?.n !== undefined ? { n: stroke.n } : {}), ...(why === 'end' && drew ? { strokes: true as const } : {}) })
        // the laser step of this stroke names its picture (spec 40 5b `picture`)
        // (kept in its work, so a rebuild - a probe answering late, the words joined - keeps it: its own frame's, else
        // the first that landed)
        const l = why === 'stroke' && stroke?.n !== undefined ? x.lasers.get(stroke.n) : undefined
        if (l) { if (!l.work.pictures?.[frame]) { (l.work.pictures ??= {})[frame] = pid; rebuild(x, stroke!.n!) } }
        else if (why === 'stroke' && stroke?.n !== undefined) for (const y of x.steps as (Step & { n?: unknown; picture?: unknown })[]) if ((y.event as string) === 'laser' && y.n === stroke.n && y.frame === frame && y.picture === undefined) y.picture = pid
      }
      else x.steps.push({ at, frame, event: 'missing', what: `no ${why === 'stroke' ? `picture of stroke${stroke?.n !== undefined ? ` ${stroke.n}` : ''} on` : 'picture of'} ${frame} - ${late ? `it took over ${PICTURE_MS / 1000} s` : 'the render failed'}` })
    })
    trySeal(id)
    answer(pid)
  }
  // `null`: a plain render with no overlay - say so explicitly (an `undefined` argument would take the default, the stroke)
  const render = (withStroke: StrokeShot | null = stroke ?? null) => {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), PICTURE_MS)
    // settled exactly once - a picture, or a missing one - whatever fails: the request, its body, the abort
    let settled = false
    const finish = (pid: string | null) => { if (settled) return; settled = true; clearTimeout(timer); done(pid, ctl.signal.aborted, undefined, !!withStroke) }
    const body = { capture: id, frame, theme, ...(size ? { w: Math.round(size.width), h: Math.round(size.height) } : {}) }
    if (withStroke) {
      // the numeric overlay contract: marks need their box here (a code frame has no element geometry to look up)
      const marks = withStroke.marks.flatMap((m) => (m.rect ? [{ n: m.n, rect: m.rect, ...(m.crossed ? { crossed: true as const, ...(m.pos ? { pos: m.pos } : {}) } : {}) }] : []))
      void renderStroke({ ...body, stroke: { runs: withStroke.runs, marks, ...(withStroke.crop ? { crop: withStroke.crop } : {}), ...(withStroke.starts ? { starts: withStroke.starts } : {}) } }, ctl.signal).then(finish)
      return
    }
    api('jam/picture', {
      method: 'POST', signal: ctl.signal, headers: { 'content-type': 'application/json', 'x-mv-c': csrf() },
      body: JSON.stringify(body),
    }).then(async (r) => (r.ok ? ((await r.json()) as { id?: string }).id ?? null : null))
      .catch(() => null)
      .then((pid) => finish(typeof pid === 'string' ? pid : null))
  }
  // a stroke on a drawing: the drawing's own export, from the instance it was drawn on (the drawing's units); no drawing
  // to ask - a stroke's picture is missing, an end picture is the plain render
  if (stroke && isDrawing(frame)) {
    const inst = (key ? instances.get(key) : undefined) ?? [...instances.values()].find((i) => frameIdOf(i.key) === frame)
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), PICTURE_MS)
    void drawingStroke(inst?.iframe.contentWindow, { runs: stroke.runs, marks: stroke.marks, ...(stroke.crop ? { crop: stroke.crop } : {}), ...(stroke.starts ? { starts: stroke.starts } : {}), dark: theme === 'dark' }, ctl.signal)
      .then((blob) => (blob && capOf(id) ? uploadExport(blob, id, frame, why === 'stroke' ? 'stroke' : undefined, ctl.signal) : null))
      .then((pid) => {
        clearTimeout(timer)
        if (!capOf(id)) return answer(null)
        if (pid) done(pid, false, 'drawing-export')
        // its drawing could not draw it: the plain render of the frame - never the stroke's overlay, whose runs are the
        // drawing's scene units, drawn over a render in document px (code review r2 #8)
        else if (why === 'end') render(null)
        else done(null, ctl.signal.aborted)
      })
    return result
  }
  if (!live) { render(); return result }
  // the call and the upload under one deadline; a result after it is dropped, and the render starts. Sealed meanwhile
  // (the page left: sealOnLeave sealed it as it stood), nothing changes
  const ctl = new AbortController()
  const timer = setTimeout(() => ctl.abort(), LIVE_PICTURE_MS)
  void takeLive(live, id, () => !!capOf(id), ctl.signal).then((pid) => {
    clearTimeout(timer)
    if (!capOf(id)) return answer(null)
    if (pid && !ctl.signal.aborted) done(pid, false, 'live')
    else render()
  })
  return result
}

/** The frame an instance shows: a canvas node's, or what plays on the stage */
const frameOfKey = (key: string): string | undefined => (key === 'stage' || key === 'draw-play' ? useStore.getState().play?.at : frameIdOf(key))

/** requestStrokePicture's taker (stroke-picture.ts): the stroke is noted on its frame for the end picture, then pictured
 *  on its own while the stroke pictures last - only while its capture records (a stroke finished at E is still in). */
setStrokeTaker((ask: StrokeAsk) => {
  const c = capOf(ask.captureId)
  const frame = ask.frame ?? frameOfKey(ask.frameKey)
  if (!c || !frame) return Promise.resolve(null)
  const runs = cleanRuns(ask.runs)
  const marks = (Array.isArray(ask.marks) ? ask.marks : []).filter((m) => Number.isInteger(m?.n) && m.n >= 1 && m.n <= STROKE_MAX.label && (!!m.rect || typeof m.id === 'string'))
  if (!runs.length) return Promise.resolve(null)
  const n = Number.isInteger(ask.n) ? ask.n : undefined
  mutate((s) => { s.caps[c.id]?.strokes.push({ frame, key: ask.frameKey, ...(n !== undefined ? { n } : {}), runs, draw: isDrawing(frame) }) })
  const crop = ask.crop ?? strokeCrop(runs, marks) ?? undefined
  return shoot(c.id, frame, 'stroke', ask.frameKey, { runs, marks, ...(crop ? { crop } : {}), ...(n !== undefined ? { n } : {}) })
})

/** An end picture's stroke (shared/stroke.ts `endStrokeOf`: the 64 newest strokes on the frame, numbered by their `n`) -
 *  the older ones it leaves off are said in a missing step. */
function endStroke(c: Cap, frame: string): StrokeShot | undefined {
  const e = endStrokeOf(c.strokes, frame)
  if (!e) return undefined
  const { left, ...shot } = e
  // said in the record (once a frame): the agent reads the picture knowing it is not every stroke
  if (left > 0) mutate((s) => { s.caps[c.id]?.steps.push({ at: now(), frame, event: 'missing', what: `the end picture of ${frame} shows its ${END_STROKES.strokes} newest strokes - ${left} older ${left === 1 ? 'one is' : 'ones are'} on their own pictures and steps only` }) })
  return shot
}

// ---- start, end, seal ----------------------------------------------------------------------------------

const broadcast = (msg: unknown) => { for (const inst of instances.values()) post(inst, msg) }

/** The session is being wrapped up (its talk flushing, its record being written): no capture starts. */
let sessionEnding = false
/** A session capture's start is waiting for the server's acknowledgement (Codex r4-2). */
let registering = false
const newCaptureId = () => `cap-${Date.now()}-${rand(6)}`
export const setSessionEnding = (on: boolean) => { sessionEnding = on }

/** A capture of a session tells the server it is open - recording, sealing, waiting to send - and renews
 *  that every 20 s until it lands or is dropped: the session's record waits for it, whatever tab ends it. */
const openOnServer = new Map<string, { session: string; timer: ReturnType<typeof setInterval> }>()
const tellOpen = (capture: string, session: string, on: boolean) => {
  void api('jam/capture-open', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: JSON.stringify({ capture, session, on }) })
    .then(async (r) => { if (on && r.status === 409 && (await r.json().catch(() => null))?.ended) leftOutOfSession(capture) }, () => {})
}
/** The server had already written the session's record (in another tab) when it heard of this capture: it is
 *  not in that record - it goes on as a capture of its own, and you are told. */
const toldOutside = new Set<string>()
function leftOutOfSession(capture: string) {
  // said once, whichever answer says it first (the registration's, or the upload's) - whatever order they come in
  if (toldOutside.has(capture)) return
  toldOutside.add(capture)
  releaseOpen(capture, false)
  useJamCapture.setState((st) => {
    const c = st.caps[capture]
    if (!c?.session) return {}
    const { session: _gone, ...rest } = c
    return { caps: { ...st.caps, [capture]: rest as Cap } }
  })
  useStore.getState().toast('the session ended in another tab - this capture is on its own, not in its record')
}
/** Codex r4-2: how long a session capture waits for the server's acknowledgement before it records anyway. */
export const REGISTER_MS = 2000
/** Tell the server a capture of `session` is open, and hear its answer: `ok` (acknowledged), `ended` (the session's
 *  record is written), or `failed` (no answer, or another refusal). */
async function sendOpen(capture: string, session: string): Promise<'ok' | 'ended' | 'failed'> {
  try {
    const r = await api('jam/capture-open', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: JSON.stringify({ capture, session, on: true }) })
    if (r.ok) return 'ok'
    return r.status === 409 && (await r.json().catch(() => null))?.ended ? 'ended' : 'failed'
  } catch { return 'failed' }
}
/** A capture recording though its open was never acknowledged: told again every second until it is (or it is gone,
 *  or the server refuses it outright - the 20 s renewal goes on either way). */
function registerLate(capture: string, session: string) {
  const again = () => {
    const c = capOf(capture)
    if (!c?.unregistered || c.session !== session) return
    void sendOpen(capture, session).then((r) => { if (heardOpen(capture, session, r) === 'failed') setTimeout(again, 1000) })
  }
  setTimeout(again, 1000)
}
/** An answer to a capture's open that came after recording began. `ok` marks it registered - unless the capture was
 *  let go here meanwhile (dropped, landed, on its own): the server is then told it is closed again, so it never waits
 *  for a capture nobody holds. `ended`: it goes on as a capture of its own. */
function heardOpen(capture: string, session: string, r: 'ok' | 'ended' | 'failed'): 'ok' | 'ended' | 'failed' {
  if (r === 'ended') { if (capOf(capture)?.session === session) leftOutOfSession(capture) }
  else if (r === 'ok') {
    if (openOnServer.get(capture)?.session !== session) tellOpen(capture, session, false)
    else mutate((st) => { const x = st.caps[capture]; if (x) delete x.unregistered })
  }
  return r
}
/** `told`: the open was just sent (start's registration) - only the renewal starts here */
function holdOpen(capture: string, session: string, told = false) {
  if (!told) tellOpen(capture, session, true)
  const timer = setInterval(() => {
    const st = useJamCapture.getState()
    if (st.current === capture || st.caps[capture] || st.unsent.includes(capture) || pendingUploads.has(capture)) tellOpen(capture, session, true)
    else releaseOpen(capture, false)
  }, 20_000)
  openOnServer.set(capture, { session, timer })
}
/** Stop renewing (it landed - the server knows - or it was dropped: say so). */
function releaseOpen(capture: string, tell: boolean) {
  const o = openOnServer.get(capture)
  if (!o) return
  clearInterval(o.timer)
  openOnServer.delete(capture)
  if (tell) tellOpen(capture, o.session, false)
}

/** The session running now (the queue view holds it), if any. */
let sessionNow: () => string | undefined = () => undefined
/** A card's frames as the server holds them (a resumed capture counts the ones it carries on). */
let cardFrames: (id: string) => string[] = () => []
void import('./jam-queue.ts').then(({ useJamQueue }) => {
  sessionNow = () => useJamQueue.getState().session?.id
  cardFrames = (id) => useJamQueue.getState().cards?.find((c) => c.id === id)?.frames ?? []
})

/** `pre`: a session capture start registered first - its id, and whether the server acknowledged it (Codex r4-2) */
function begin(reviewing?: Cap['reviewing'], from?: CaptureRecord, session = sessionNow(), pre?: { id: string; told: boolean }): boolean {
  const s = useStore.getState()
  // checked here, as recording starts: a Resume that began loading before the session's wrap-up never
  // starts recording into it
  if (sessionEnding) { s.toast('the session is being wrapped up - a moment'); return false }
  // a capture becomes a thread on a board: the Not on a board view takes none (as it takes no comment)
  if (s.board === UNPLACED) { s.toast('captures need a board - open one first'); return false }
  const id = pre?.id ?? newCaptureId()
  const t = now()
  // Resume: the draft's steps, moved up so its last step meets this instant (the pause between the two
  // is not part of the capture), its pictures and its numbered points; then recording goes on
  // (to just before this instant: everything carried over is strictly before `resumes.at`, the new part after)
  // (the latest instant in it: a step's, or a word's inside the last phrase - every carried word stays
  // before the resume)
  // (a stroke ends at `at + dur` - spec 40 10.18: its end is the capture's end too)
  const latest = from ? Math.max(...from.timeline.flatMap((x) => [x.at, ...(x.event === 'words' && x.words ? x.words.map((w) => w.at) : []), ...(x.event === 'laser' ? [x.at + x.dur] : [])]), -Infinity) : 0
  const shift = from && Number.isFinite(latest) ? t - 1 - latest : 0
  // (a phrase's words move with it - each word keeps its place in the phrase)
  const steps = from ? from.timeline.map((x) => ({ ...x, at: x.at + shift, ...(x.event === 'words' && x.words ? { words: x.words.map((w) => ({ ...w, at: w.at + shift })) } : {}) }) as Step) : []
  const cap: Cap = {
    id, state: 'recording', board: s.board, t0: from ? (steps[0]?.at ?? t) : t, steps, seen: new Set(),
    points: steps.flatMap((x) => ('point' in x && typeof x.point === 'number' ? [{ n: x.point, key: '', x: 0, y: 0 }] : [])), pictures: from ? [...from.pictures] : [],
    sizes: { ...(from?.sizes ?? {}) }, keys: {}, sizedAt: {},
    probes: 0, shots: 0, strokes: [], strokeShots: 0, shotFrames: steps.flatMap((x) => (x.event === 'picture' && x.frame ? [x.frame] : [])), hearing: false, flushWait: new Map(), ...(reviewing ? { reviewing } : {}), ...(from ? { resumes: { id: from.id, at: t }, inherited: cardFrames(from.id) } : {}),
    lasers: new Map(), laserN: Math.max(0, ...steps.flatMap((x) => (x.event === 'laser' ? [x.n] : []))),
    ...(session ? { session } : {}),
    ...(pre && session && !pre.told ? { unregistered: true as const } : {}),
  }
  // what is on screen and selected as it starts - a resumed one too, just after the resume (you may have
  // moved to another frame in the pause: the record names it)
  // (both marked `start`: where the owner was when they pressed S - context, never a reservation; the frames they
  // touch after are what it is about, and these count only when nothing else was touched - 0.44 fix D)
  const at0 = from ? t + 1 : cap.t0
  // starting with frames selected makes them its focus (on the canvas - in play, and in a drawing's play, the stage is
  // the surface and the canvas's selection is hidden behind it: Codex r1 #2)
  const dp0 = drawPlayAt()
  cap.steps.push(...startSteps(at0, viewNow(true), s.selection.map((k) => frameIdOf(k)).filter((f): f is string => !!f), { play: !!s.play, drawPlay: dp0 }))
  // the sizes it starts with: the stage's device in play, the selected frames on the canvas
  if (s.play) { const z = sizeNow(s.play.at); if (z) cap.sizes[s.play.at] = z } else if (dp0) { const z = sizeNow(dp0); if (z) cap.sizes[dp0] = z } else if (s.selection.length) sample(cap, cap.steps[cap.steps.length - 1] as { event: string; frames?: string[] }, s.selection)
  useJamCapture.setState((st) => ({ current: id, caps: { ...st.caps, [id]: cap }, tick: st.tick + 1, ...(from ? { resuming: [...st.resuming, from.id] } : {}) }))
  // a start that registered first has told the server already: one not acknowledged is told again by registerLate
  if (cap.session) holdOpen(id, cap.session, !!pre)
  if (cap.session && cap.unregistered) registerLate(id, cap.session)
  broadcast({ type: 'sh:capture', id, on: true })
  watchUi()
  void voiceBegin(id, cap.t0)   // your words, if you said yes to the microphone (spec 27 Part 4)
  return true
}

/** Stop recording `id`: flush every recorder that holds a captureDoc, wait for them, for every probe
 *  and picture still out, then seal. */
function drain(id: string) {
  const c = capOf(id)
  if (!c || c.state !== 'recording') return
  const s = useJamCapture.getState()
  // text written in the notes card and never added is the capture's last note - with its stored files (0.42, D5)
  const draft = s.noteDraft.trim()
  const files = noteStep(s.noteFiles, false)
  mutate((st) => {
    const x = st.caps[id]
    if (!x) return
    x.state = 'draining'
    ;(x.timing ??= { pics: [], late: 0, failed: 0 }).endAt = performance.now()
    // its frames' sizes as they are at E - a resize while it finishes is not part of it; and every instance as it
    // is at E, for a step that answers late (a hover still in flight names a frame then)
    x.endSizes = framesSizes(x)
    const vis = new Set(visibleNodes().map((n) => n.key))
    x.endNodes = useStore.getState().nodes.map((n) => ({ key: n.key, frame: n.frame, w: Math.round(n.w), h: Math.round(n.h), visible: vis.has(n.key) }))
    if (draft || files.files || files.filesDropped) x.steps.push({ at: now(), event: 'note', text: draft, ...files })
    for (const inst of instances.values()) if (inst.captureDoc && current(inst)) x.flushWait.set(inst.key, inst.captureDoc)
  })
  useJamCapture.setState({ noteDraft: '', noteFiles: [], noteOpen: false })
  // in play the stage is what it is about: pictured now. On the canvas the end pictures wait until every frame
  // has flushed and every probe answered (trySeal) - a hover still in flight may name the frame to picture
  const st = useStore.getState()
  // (with strokes, it waits for them as the canvas does: a stroke's frames answer after E - spec 40 10.14 - and its
  // picture is a render with the strokes on it, never the app's live picture of the moment)
  const playAt = st.play?.at
  if (playAt && capOf(id)?.lasers.size) mutate((s) => { const x = s.caps[id]; if (x) x.playEnd = playAt })
  else if (playAt) { mutate((s) => { const x = s.caps[id]; if (x) x.endShot = true }); const cc = capOf(id); void shoot(id, playAt, 'end', undefined, cc ? endStroke(cc, playAt) : undefined) }
  broadcast({ type: 'sh:capture', id, on: false })
  // the audio is cut at the key press, then its last words are awaited (15 s at most - E queues it only once they
  // are in its record, as ⇧E's read-back shows them)
  mutate((st) => { const x = st.caps[id]; if (x) x.hearing = true })
  const tWords = performance.now()
  void voiceEnd(id).then((complete) => {
    mutate((st) => {
      const x = st.caps[id]
      if (!x) return
      x.hearing = false
      ;(x.timing ??= { pics: [], late: 0, failed: 0 }).wordsMs = Math.round(performance.now() - tWords)
      if (!complete) x.steps.push({ at: now(), event: 'missing', what: 'words may be incomplete' })
    })
    trySeal(id)
  })
  setTimeout(() => {
    mutate((st) => {
      const x = st.caps[id]
      if (!x || !x.flushWait.size) return
      for (const k of x.flushWait.keys()) x.steps.push({ at: now(), frame: frameIdOf(k), event: 'missing', what: 'a frame never flushed' })
      x.flushWait.clear()
    })
    trySeal(id)
  }, FLUSH_MS)
  trySeal(id)
}

/** The end pictures, once the timeline is whole: the frames it is about not pictured in it yet, three at most -
 *  each as the instance on screen shows it (a narrow, dark second copy as itself); never every frame that
 *  happens to be in view. None touched: the one frame it began on. Returns whether any was asked for.
 *  Spec 40 10.14: the frames with laser strokes first, each pictured again with every stroke on it and numbered.
 *  0.44 fix D: then, with room left, the frames selected as it began - context for the agent, never reserved (an
 *  end picture holds nothing). */
function endPictures(id: string): boolean {
  const c = capOf(id)
  if (!c || c.endShot) return false
  mutate((s) => { const x = s.caps[id]; if (x) x.endShot = true })
  // ended in play with strokes: the stage, now that every stroke is in
  if (c.playEnd) { void shoot(id, c.playEnd, 'end', undefined, endStroke(c, c.playEnd)); return true }
  const onScreen = visibleNodes()
  // resumed: the new part's frames (what the part before was about was pictured then - its pictures are carried);
  // none touched in a fresh capture: the one frame it began on
  const since = c.resumes?.at
  const touched = touchedFrames(since === undefined ? c.steps : c.steps.filter((x) => x.at >= since), undefined, false)
  const stroked = [...new Set(c.strokes.map((x) => x.frame))]
  const plain = (touched.length || since !== undefined || stroked.length ? touched : touchedFrames(c.steps).slice(0, 1)).filter((f) => !c.shotFrames.includes(f) && !stroked.includes(f))
  // (the start selection of this part - a resumed one's own)
  const part = since === undefined ? c.steps : c.steps.filter((x) => x.at >= since)
  const startSel = part.find((x): x is Extract<Step, { event: 'select' }> => x.event === 'select' && x.start === true)?.frames ?? []
  const focus = startSel.filter((f) => !c.shotFrames.includes(f) && !stroked.includes(f) && !plain.includes(f))
  const frames = [...stroked, ...plain, ...focus].slice(0, PICTURES.endFrames)
  // each as the instance it was touched on (a stroke's, else the one in view)
  for (const f of frames) void shoot(id, f, 'end', c.keys[f] ?? [...c.strokes].reverse().find((x) => x.frame === f)?.key ?? onScreen.find((n) => n.frame === f)?.key, endStroke(c, f))
  return frames.length > 0
}

/** Each frame the capture is about, at the size it is on screen now (the instance in view, else any): a device,
 *  or a width you dragged it to. In play, the stage's device. Its run is pictured at these sizes. */
function framesSizes(c: Cap): Record<string, { w: number; h: number; play?: true }> {
  const st = useStore.getState()
  const onScreen = visibleNodes()
  const frames = new Set([...(c.inherited ?? []), ...touchedFrames(c.steps, undefined, true, c.resumes?.at)])
  const out: Record<string, { w: number; h: number; play?: true }> = {}
  for (const f of frames) {
    // seen in play: as it was on the stage's device; on the canvas: as its node is now (a resize after the last
    // touch counts); else as it was sampled
    const sampled = c.sizes[f]
    if (sampled?.play) { out[f] = sampled; continue }
    // no instance known for it in this recording (carried on by a Resume, or seen without one): as measured then
    if (!c.keys[f] && sampled) { out[f] = sampled; continue }
    if (st.play && st.play.at === f) { const z = sizeNow(f); if (z) out[f] = z; continue }
    const k = c.keys[f]
    const n = (k ? st.nodes.find((x) => x.key === k && x.frame === f) : undefined) ?? onScreen.find((x) => x.frame === f) ?? st.nodes.find((x) => x.frame === f)
    if (n && n.w > 0 && n.h > 0) out[f] = { w: Math.round(n.w), h: Math.round(n.h) }
    else if (sampled) out[f] = { w: sampled.w, h: sampled.h }
  }
  return out
}

/** The sizes it seals with: as they were at E; a frame only named by a step that came in after (a hover still in
 *  flight) as it was sampled when that step came - never as it is now. */
function sealedSizes(c: Cap): Record<string, { w: number; h: number; play?: true }> {
  if (!c.endSizes) return framesSizes(c)
  const out = { ...c.endSizes }
  for (const f of new Set([...(c.inherited ?? []), ...touchedFrames(c.steps, undefined, true, c.resumes?.at)])) if (!out[f] && c.sizes[f]) out[f] = c.sizes[f]
  return out
}

/** Jam timings (spec 27a Part D): numbers only, to the dev server's local log - best effort, never in the way. */
const perf = (body: Record<string, unknown>, keepalive = false) => {
  try { void api('perf/jam', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: JSON.stringify(body), ...(keepalive ? { keepalive: true } : {}) }).catch(() => {}) } catch { /* never in the way */ }
}
/** A capture's timing as it seals: E to sealed (none when the page sealed it), the wait for its words, its pictures. */
function timeCapture(c: Cap, interrupted: boolean) {
  const t = c.timing
  perf({ kind: 'capture', capture: c.id, ...(t?.endAt !== undefined && !interrupted ? { sealMs: performance.now() - t.endAt } : {}),
    ...(t?.wordsMs !== undefined ? { wordsWaitMs: t.wordsMs } : {}),
    pictures: { count: t?.pics.length ?? 0, ms: t?.pics ?? [], late: t?.late ?? 0, failed: t?.failed ?? 0, ...(t?.live ? { live: t.live } : {}) }, ...(interrupted ? { interrupted: true } : {}) }, interrupted)
}
const uploadTries = new Map<string, number>()

/** A capture's sealed record: its steps in time order, internal fields stripped, its context, view, pictures and
 *  sizes. `interrupted`: sealed by its page leaving, as it stood. */
function buildRecord(c: Cap, steps: Cap['steps'], interrupted = false): CaptureRecord {
  const timeline = [...steps].sort((a, b) => a.at - b.at || (a.seq ?? 0) - (b.seq ?? 0)).map(({ seq: _s, src: _k, ...step }) => step as Step)
  return {
    format: 'marver.jam.capture', v: 1, id: c.id,
    context: { canvas: location.host, board: c.board, ...(c.session ? { session: c.session } : {}), ...(c.reviewing ? { reviewing: c.reviewing } : {}), ...(c.resumes ? { resumes: c.resumes } : {}), ...(interrupted ? { interrupted: true as const } : {}), ...(c.review ? { review: true as const } : {}) },
    view: (timeline.find((x) => x.event === 'view') as Extract<Step, { event: 'view' }> | undefined)?.view ?? {},
    timeline, pictures: c.pictures, ...(() => { const sizes = sealedSizes(c); return Object.keys(sizes).length ? { sizes } : {} })(),
  }
}

function trySeal(id: string) {
  const c = capOf(id)
  if (!c || c.state !== 'draining' || c.flushWait.size || c.probes > 0) return
  // every step is in: now the end pictures - sealing waits only for those actually under way (one refused at
  // the picture limit is never waited for)
  if (!c.endShot) endPictures(id)
  const c2 = capOf(id)
  if (!c2 || c2.shots > 0 || c2.hearing) return
  // the words are all in: each stroke's are joined now (spec 40 10.12)
  joinSaid(c2)
  const record = buildRecord(c2, c2.steps)
  timeCapture(c2, false)
  // sealed: drop everything for this id that arrives later
  useJamCapture.setState((st) => { const caps = { ...st.caps }; delete caps[id]; return { caps, tick: st.tick + 1, sealed: [...st.sealed, { id, ...(c2.review ? { review: true as const } : {}) }] } })
  forgetHeard(id)
  keepSealed(record)
  void upload(record)
}

// ---- the sealed record is kept until the server has it ----------------------------------------------

/** Kept per workspace: another project served later on the same port never receives this one's captures. */
const KEPT = `mv-jam-sealed:${CONFIG.workspace ?? 'unknown'}`
const syncUnsent = () => useJamCapture.setState({ unsent: [...pendingUploads.keys()] })
/** A capture is still open (a page that goes seals and sends it), or sealed and not taken by the server yet (waiting,
 *  or on its way): the recorder leaves a page's keepalive allowance to it (spec 28 A1.7). By state, not by the order
 *  the pagehide listeners run in. */
export const capturesPending = (): boolean => { const s = useJamCapture.getState(); return s.unsent.length > 0 || Object.keys(s.caps).length > 0 || refusedVolatile.size > 0 }
const keepSealed = (r: CaptureRecord) => { try { const all = JSON.parse(localStorage.getItem(KEPT) ?? '{}'); all[r.id] = r; localStorage.setItem(KEPT, JSON.stringify(all)) } catch { /* memory only */ } pendingUploads.set(r.id, r); syncUnsent() }
const forgetKept = (id: string) => { try { const all = JSON.parse(localStorage.getItem(KEPT) ?? '{}'); delete all[id]; localStorage.setItem(KEPT, JSON.stringify(all)) } catch { /* memory only */ } }
const pendingUploads = new Map<string, CaptureRecord>()

/** Records the server refused for their size (spec 40 10.18, code review r2 #2): kept for recovery - in this browser under
 *  their own key (never sent again: the next page would only be refused again), or in this page's memory when that write
 *  failed (then leaving the page asks first, as for an unsent one). Each has a tile on the lane until it is saved as a
 *  file or discarded. */
const REFUSED_KEY = `mv-jam-refused:${CONFIG.workspace ?? 'unknown'}`
const refusedRecords = new Map<string, CaptureRecord>()
const refusedVolatile = new Set<string>()
const syncRefused = () => useJamCapture.setState({ refused: [...refusedRecords.keys()] })
function refuse(r: CaptureRecord) {
  pendingUploads.delete(r.id); syncUnsent()
  refusedRecords.set(r.id, r)
  let kept = false
  try { const all = JSON.parse(localStorage.getItem(REFUSED_KEY) ?? '{}'); all[r.id] = r; localStorage.setItem(REFUSED_KEY, JSON.stringify(all)); kept = true } catch { /* memory only */ }
  // moved out of the outbox (the next page would send it again, only to be refused): only once it is kept under its own key
  if (kept) { forgetKept(r.id); refusedVolatile.delete(r.id) } else refusedVolatile.add(r.id)
  syncRefused()
  releaseOpen(r.id, true)
  // the draft it resumed never left the server: it is back on the lane, to resume again or decide
  const was = r.context.resumes?.id
  if (was) useJamCapture.setState((st) => ({ resuming: st.resuming.filter((x) => x !== was) }))
  workChanged()
  useStore.getState().toast('the capture is too large to send - it is kept in this browser (its tile can save it as a file)')
}
/** A refused record, as kept (for its tile). */
export const refusedRecord = (id: string): CaptureRecord | undefined => refusedRecords.get(id)
/** Its tile's Save the record: the record as a JSON file, to keep or hand on - it stays kept here too. */
export function saveRefused(id: string): boolean {
  const r = refusedRecords.get(id)
  if (!r) return false
  try {
    const url = URL.createObjectURL(new Blob([JSON.stringify(r, null, 2)], { type: 'application/json' }))
    const a = document.createElement('a')
    a.href = url; a.download = `${id}.json`
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 10_000)
    return true
  } catch { return false }
}
/** `id` taken out of the records kept under `key`: true once no copy of it is left there (none was ever written - the
 *  storage is off, or it holds none - counts). False when the copy is there and could not be removed. */
function removeStored(key: string, id: string): boolean {
  let raw: string | null
  try { raw = localStorage.getItem(key) } catch { return true }   // storage off: nothing was ever kept there
  if (raw === null) return true
  let all: Record<string, unknown>
  try { all = JSON.parse(raw) } catch { return true }             // unreadable: no page would load it either
  if (!all || typeof all !== 'object' || !(id in all)) return true
  delete all[id]
  try { localStorage.setItem(key, JSON.stringify(all)); return true } catch { return false }
}
/** Its tile's Discard: gone from this browser for good - its kept copy, and the outbox's sealed copy when keeping it under
 *  its own key had failed (code review r3 #2: that copy is what a reload would send again). A copy that could not be
 *  removed keeps it as it was - its tile, its menu - and says so. */
export function discardRefused(id: string): boolean {
  if (!refusedRecords.has(id)) return false
  const gone = removeStored(REFUSED_KEY, id) && removeStored(KEPT, id)
  if (!gone) { useStore.getState().toast('the capture could not be discarded - try again'); return false }
  refusedRecords.delete(id)
  refusedVolatile.delete(id)
  syncRefused()
  workChanged()
  return true
}
/** taken by the server, waiting only for its card on the page's queue: never posted again (a retry for another capture,
 *  a page shown again) - its one wait goes on, and its Sending tile with it */
const acked = new Set<string>()
/** posted, its answer not back yet: a retry round meanwhile leaves it alone (its answer starts the one wait) */
const inflight = new Set<string>()
let retryTimer: ReturnType<typeof setTimeout> | null = null
/** Post a sealed record - the same id, idempotent on the server - until it takes. A refusal about the
 *  record itself (not the network) is final and said once; a dev server that is away is waited for. */
/** A record light enough for a page that is going (spec 40 10.8): its strokes without their runs and dwells - what they
 *  went over, their words and boxes stay. Never a resumed capture's inherited strokes (10.18, code review r2 #1): they
 *  are frozen - the server's continuity check compares them unchanged - so only the strokes after the resume are lightened. */
export function lighten(r: CaptureRecord): CaptureRecord {
  const since = r.context.resumes?.at
  return { ...r, timeline: r.timeline.map((x) => {
    if (x.event !== 'laser' || (since !== undefined && x.at < since)) return x
    const { world: _w, dwell: _d, ...rest } = x
    return { ...rest, frames: x.frames.map(({ runs: _r, scene: _s, ...f }) => f) }
  }) }
}
/** The server refused it for its size: it stays in this browser, never dropped (10.18). */
const tooLarge = (error?: string) => !!error && /too large|bad timeline/.test(error)
/** What the server says when another record holds the id: a lightened copy sent as a page went may be the one it took */
const OTHER_COPY = 'a different capture is stored under this id'
const KEEPALIVE = 60_000
const payloadBytes = (record: CaptureRecord) => bytesOf(JSON.stringify({ record, workspace: CONFIG.workspace }))

/**
 * `leaving`: the page is going. `light`: send its lightened copy (the one a page that went may have landed).
 *
 * Code review r2 #1: a page that is going can send 60 kB at most - a record with strokes past that sends its lightened
 * copy (lighten: the new strokes' paths go first) when that fits, but the copy kept here for recovery is the FULL record,
 * always: refused or never answered, the full one is sent again (from this page if it stays, else the next). When the
 * light copy did land, the full one is told another copy holds its id - and its light copy is sent once, which the
 * server takes as the record it holds. When even the light copy does not fit, nothing is lightened: the full record is
 * sent and kept, as any record.
 */
async function upload(full: CaptureRecord, o: { leaving?: boolean; light?: boolean } = {}): Promise<void> {
  if (acked.has(full.id) || inflight.has(full.id)) return
  const leaving = !!o.leaving
  const strokes = full.timeline.some((x) => x.event === 'laser')
  let record = full
  if (o.light && strokes) record = lighten(full)
  else if (leaving && strokes && payloadBytes(full) >= KEEPALIVE) {
    const light = lighten(full)
    if (payloadBytes(light) < KEEPALIVE) record = light
  }
  const isLight = record !== full
  type Verdict = { ok?: boolean; card?: { id: string; rev: number }; error?: string; outside?: boolean; held?: string }
  let r: Verdict | null = null
  try {
    // the workspace it was made in travels with it: another project served on this port refuses it
    uploadTries.set(record.id, (uploadTries.get(record.id) ?? 0) + 1)
    const tUp = performance.now()
    const payload = JSON.stringify({ record, workspace: CONFIG.workspace })
    // a page that is going sends with keepalive (64 kB at most, counted in UTF-8 bytes as the body carries it - not
    // `.length`: notes in another script are wider) so the request outlives it; a bigger one, the next page
    inflight.add(record.id)
    let res: Response, body: Verdict | null
    try {
      res = await api('jam/capture', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: payload, ...(leaving && bytesOf(payload) < KEEPALIVE ? { keepalive: true } : {}) })
      body = (await res.json().catch(() => null)) as Verdict | null
    } finally { inflight.delete(record.id) }
    // only an explicit verdict on THIS record is final: taken (200, naming its card) or refused as a
    // record (400, saying why). Anything else - jam not running yet, another workspace, an unreadable
    // answer, a gate, a server error - is the server being away: keep it and try again
    r = res.ok && body?.ok === true && body.card?.id === record.id ? body
      : res.status === 400 && body && typeof body.error === 'string' ? body : null
    if (r?.ok) { perf({ kind: 'upload', capture: record.id, ms: performance.now() - tUp, tries: uploadTries.get(record.id) ?? 1 }, leaving); uploadTries.delete(record.id) }
  } catch { r = null }
  if (!r) {
    if (!retryTimer) useStore.getState().toast('the capture is kept here and will be sent when marver dev answers')
    retryTimer ??= setTimeout(() => { retryTimer = null; for (const x of pendingUploads.values()) void upload(x) }, 5_000)
    if (!useJamCapture.getState().away) useJamCapture.setState({ away: true })
    return
  }
  if (useJamCapture.getState().away) useJamCapture.setState({ away: false })
  // its lightened copy refused (it went as the page left, and the page stayed): the full record is what is kept - sent
  // again now, as itself (code review r2 #1)
  if (!r.ok && isLight && !o.light) { void upload(full); return }
  // another copy holds its id: the lightened one a page that went sent, which landed - sent once as that copy, the
  // server takes it as the one it holds
  if (!r.ok && r.error === OTHER_COPY && !isLight && strokes && JSON.stringify(lighten(full)) !== JSON.stringify(full)) { void upload(full, { light: true }); return }
  // refused for its size: kept in this browser for recovery, never dropped (spec 40 10.18, code review r2 #2) - this page
  // stops sending it, its tile says so (Save the record, Discard), and a draft it resumed is back on the lane
  if (!r.ok && tooLarge(r.error)) {
    refuse(full)
    return
  }
  forgetKept(record.id)
  releaseOpen(record.id, !r.ok)   // it landed (the server knows); refused, it is no longer open either
  useJamCapture.setState((st) => ({ sealed: st.sealed.map((x) => (x.id === record.id ? { ...x, ...(r!.card ? { card: r!.card } : {}) } : x)) }))
  // what stands for it here - its Sending tile, a resumed draft kept off the lane - stays until the queue holds its
  // card: the answer comes before the push that carries it, and in between the lane showed the old draft's To confirm
  // in its place, or (nothing else on it) folded away and came back. A refresh that fails is not the end of the wait
  if (r.ok) {
    if (acked.has(record.id)) return   // another answer for it already started its wait
    acked.add(record.id); try { await untilQueued(record.id) } finally { acked.delete(record.id) }
  }
  pendingUploads.delete(record.id); syncUnsent()
  // the resumed draft it replaced was dropped on the server - it leaves the lane for good; refused, it shows again
  const was = record.context.resumes?.id
  if (was) useJamCapture.setState((st) => ({ resuming: st.resuming.filter((x) => x !== was) }))
  if (!r.ok) useStore.getState().toast(`the capture could not be kept: ${r.error ?? 'unknown error'}`)
  else {
    // stopped with E and the queue would not take it: it waits on the lane as a draft - said once, nothing opens
    if (r.held) useStore.getState().toast(`the capture was not queued - it waits on the lane as a draft: ${r.held}`)
    // it reached the server after its session ended (another tab wrote the record): on its own
    if (r.outside) leftOutOfSession(record.id)
  }
}

/** Until the page's queue holds this card: loaded now (a load that hangs is given 10 s), then again after 2, 4, 8 s and every 10 s on, unless a push
 *  brings it first - never given up on, so what stands for it never leaves the lane before its card is there. Any
 *  answer to a load ends it too: built after the canvas took the card, a view shows it (every card waiting or under way
 *  is shown, any other for a minute after it last changed) - unless it was finished elsewhere and has left the lane
 *  (another tab reviewed it while this page's refreshes failed), and then there is nothing left to wait for. */
async function untilQueued(id: string): Promise<void> {
  const q = (await import('./jam-queue.ts')).useJamQueue
  const held = () => !!q.getState().cards?.some((c) => c.id === id)
  if (held()) return
  // a push that brings the card ends the wait at any moment - a load that hangs never holds it up
  let pushed = (): void => {}
  const push = new Promise<true>((res) => { pushed = () => res(true) })
  const un = q.subscribe(() => { if (held()) pushed() })
  try {
    const after = <T,>(ms: number, v: T) => new Promise<T>((res) => setTimeout(() => res(v), ms))
    for (let wait = 2_000; !held(); wait = Math.min(wait * 2, 10_000)) {
      // a refresh that hangs is given 10 s, then cancelled and the next one asked - it never stops the retries, and
      // abandoned requests never pile up on the browser's connections. Only a refresh still unanswered at its 10 s is
      // cancelled: one that answered, or that a push overtook, is left alone (it answers in a moment, and its view is
      // applied only if newer than the push's). Cancelling those too (as each wait ended) reached whatever else on the
      // page watches its requests - a browser extension's fetch hook - as a rejection it never handles, printed by Vite
      // in the marver dev terminal on every E (29 Oct)
      const ac = new AbortController()
      const hang = setTimeout(() => ac.abort(), 10_000)
      const answered = await Promise.race([q.getState().load({ signal: ac.signal }).finally(() => clearTimeout(hang)), push, after(10_000, false)])
      if (answered) return
      await Promise.race([push, after(wait, undefined)])
    }
  } finally { un() }
}

/** Was this capture (recording, sealing or not sent yet) stopped to review (⇧E, J)? E's never was. */
export function endedToReview(id: string): boolean {
  const s = useJamCapture.getState()
  return !!(s.caps[id]?.review ?? s.sealed.find((x) => x.id === id)?.review ?? pendingUploads.get(id)?.context.review)
}

/** A capture still recording, or finishing (its pictures and last words coming in), lives only in this page until it
 *  seals; a sealed one is kept in localStorage until it lands. Leaving the page asks first - unsaved.ts's one
 *  `beforeunload`, which hears this module's two reasons below - and if you leave anyway (`pagehide`: a close, a
 *  reload, a navigation, the back-forward cache alike), every capture not sealed yet is sealed at once, as it stood,
 *  for good: a missing step says so, the server keeps it as a draft (one already stopped with E is queued, as E does),
 *  and it goes out like any sealed record not sent yet - from the next page, or this one if it comes back. Carrying on
 *  is Resume, with a new id. Best effort: a crash or a killed process fires nothing. */
let guarded = false
function guardUnload() {
  if (guarded || typeof window === 'undefined') return
  guarded = true
  window.addEventListener('pagehide', () => sealOnLeave())
  // back from the back-forward cache: what was kept goes out now (never amended, never dropped)
  window.addEventListener('pageshow', (e) => { if (e.persisted) for (const r of pendingUploads.values()) void upload(r) })
}

/** Seal every capture not sealed yet, as it stands, and tear it down as a drop does - synchronously: the page is going. */
export function sealOnLeave() {
  // a stroke in progress ends with the page (spec 40 10.10) - recorded first, what it went over unknown
  if (useJamCapture.getState().current) finishStroke()
  const s = useJamCapture.getState()
  const caps = Object.values(s.caps)
  if (!caps.length) return
  const draft = s.noteDraft.trim()
  const files = noteStep(s.noteFiles, false)
  const records: CaptureRecord[] = []
  for (const c of caps) {
    const at = now()
    joinSaid(c)
    const steps = [...c.steps]
    // text written in the notes card and never added is the capture's last note, as at E
    if (c.id === s.current && (draft || files.files || files.filesDropped)) steps.push({ at, event: 'note', text: draft, ...files })
    steps.push({ at, event: 'missing', what: c.state === 'recording' ? 'the page closed while it recorded' : 'the page closed before it finished' })
    // stopped with E and still finishing (its last words, its pictures): you sent it to work - it is queued as E does,
    // the missing step saying what it lacks, never brought back as a draft to confirm. Recording, or stopped to
    // review: a draft that waits for its read-back
    records.push(buildRecord(c, steps, c.state === 'recording' || !!c.review))
    timeCapture(c, true)
    // its frames stop recording, its microphone is let go; a late picture or word finds nothing to change
    broadcast({ type: 'sh:capture', id: c.id, on: false })
    voiceDrop(c.id)
    forgetHeard(c.id)
  }
  cancelDwell()
  unwatch?.(); unwatch = null
  useJamCapture.setState((st) => ({ current: null, caps: {}, noteOpen: false, noteDraft: '', noteFiles: [], tick: st.tick + 1, sealed: [...st.sealed, ...records.map((r) => ({ id: r.id }))] }))
  for (const r of records) { keepSealed(r); void upload(r, { leaving: true }) }
}

/** Records sealed in an earlier page that never reached the server: sent again at boot. */
export function resendSealed() {
  guardUnload()
  try {
    const all = JSON.parse(localStorage.getItem(KEPT) ?? '{}') as Record<string, CaptureRecord>
    // a session's capture waiting to be sent is still open: the server is told again until it lands
    for (const r of Object.values(all)) { pendingUploads.set(r.id, r); if (r.context?.session && !openOnServer.has(r.id)) holdOpen(r.id, r.context.session); void upload(r) }
    syncUnsent()
    // a resumed capture still to send keeps its draft off the lane until it lands
    const was = Object.values(all).flatMap((r) => (r.context?.resumes?.id ? [r.context.resumes.id] : []))
    if (was.length) useJamCapture.setState((st) => ({ resuming: [...new Set([...st.resuming, ...was])] }))
  } catch { /* none */ }
  // refused for their size in an earlier page: their tiles, never sent again
  try {
    const refused = JSON.parse(localStorage.getItem(REFUSED_KEY) ?? '{}') as Record<string, CaptureRecord>
    for (const r of Object.values(refused)) if (r && typeof r.id === 'string') refusedRecords.set(r.id, r)
    if (refusedRecords.size) syncRefused()
  } catch { /* none */ }
}

// the canvas answered again after it stopped (spec 28 A1.11): the page reloads only when no capture is
// recording or finishing - a sealed one waits in localStorage and goes out from the next page
holdsReload(() => capturesPending())
// leaving the page with a capture open, or one sealed and not taken by the server yet - a memory-only one too, its
// localStorage copy failed - asks first (spec 28 A2.9); the Mac app hears the same two reasons
unsavedWhen('capture-recording', () => Object.keys(useJamCapture.getState().caps).length > 0)
// (a refused record kept only in this page's memory - its localStorage copy failed - is as unsent: it asks too)
unsavedWhen('capture-unsent', () => useJamCapture.getState().unsent.length > 0 || refusedVolatile.size > 0)

/** Codex r4-2: tell the server a capture of `sess` is open and wait (REGISTER_MS at most) for its answer, before it
 *  records. Null while another start registers (that one is starting). `letGo`: the capture never began - the server
 *  is told it is closed again (now, or when a late answer comes). */
async function registerOpen(sess: string): Promise<{ id: string; told: boolean; ended: boolean; letGo: () => void } | null> {
  if (registering) return null
  registering = true
  const id = newCaptureId()
  let answer: 'ok' | 'ended' | 'failed' | 'late'
  const opened = sendOpen(id, sess)
  try { answer = await Promise.race([opened, new Promise<'late'>((r) => setTimeout(() => r('late'), REGISTER_MS))]) }
  finally { registering = false }
  // an answer still on its way lands as one the one-second retry heard (one for a capture that never began closes it)
  if (answer === 'late') void opened.then((r) => heardOpen(id, sess, r))
  // (an `ended` answer is an answer too: the capture goes on as one of its own)
  return { id, told: answer === 'ok' || answer === 'ended', ended: answer === 'ended', letGo: () => { if (answer === 'ok') tellOpen(id, sess, false) } }
}
/** Begin a capture whose open `registerOpen` sent. */
function beginRegistered(reviewing: Cap['reviewing'] | undefined, from: CaptureRecord | undefined, sess: string, pre: { id: string; told: boolean; ended: boolean; letGo: () => void }): boolean {
  if (!begin(reviewing, from, sess, pre)) { pre.letGo(); return false }
  if (pre.ended) leftOutOfSession(pre.id)
  return true
}

/** Resume's work, while the caller holds `settling`: load the record, let the caller settle, start. */
async function resumeNow(draft: string, ready?: () => Promise<boolean>): Promise<boolean> {
  let rec: CaptureRecord | null = null
  try {
    const r = await api(`jam/capture?id=${encodeURIComponent(draft)}`, { headers: { 'x-mv-c': csrf() } })
    const body = r.ok ? ((await r.json()) as { record?: CaptureRecord; sealed?: boolean }) : null
    if (body?.record && body.sealed !== true) { useStore.getState().toast('the capture changed after it was sealed - it cannot be resumed'); return false }
    rec = body?.record ?? null
  } catch { rec = null }
  if (!rec) { useStore.getState().toast('the capture could not be loaded to resume it'); return false }
  if (useJamCapture.getState().current) return false
  if (rec.context.board !== useStore.getState().board) { useStore.getState().toast('open the capture\'s board to resume it'); return false }
  // the caller's last word before recording starts (the draft's edit saved, it is still a draft)
  if (ready && !(await ready())) return false
  // as things are NOW: nothing recording, still on the capture's board
  if (useJamCapture.getState().current) return false
  if (rec.context.board !== useStore.getState().board) { useStore.getState().toast('open the capture\'s board to resume it'); return false }
  const sess = sessionNow()
  if (!sess || !layoutOn()) return begin(rec.context.reviewing, rec, sess)
  // Codex r4-2 (code r1 #3): a resumed session capture registers before it records, as a new one does
  const pre = await registerOpen(sess)
  if (!pre) return false
  // Codex code r2 #2: the draft may have changed while it registered (queued from another tab): the caller's test
  // again, and the registration let go when it no longer holds - nothing records
  if (ready && !(await ready())) { pre.letGo(); return false }
  // as things are NOW, once more: nothing recording, not wrapping up, still on the capture's board
  if (useJamCapture.getState().current || sessionEnding) { pre.letGo(); return false }
  if (rec.context.board !== useStore.getState().board) { pre.letGo(); useStore.getState().toast('open the capture\'s board to resume it'); return false }
  return beginRegistered(rec.context.reviewing, rec, sess, pre)
}

export const useJamCapture = create<CaptureState>((set, get) => ({
  current: null,
  caps: {},
  noteOpen: false,
  noteDraft: '',
  noteFiles: [],
  tick: 0,
  sealed: [],
  unsent: [],
  away: false,
  resuming: [],
  refused: [],
  lastEnded: null,
  settling: null,
  async resume(draft, ready) {
    if (stoppedFor('Jam needs the canvas running')) return false   // spec 28 A1.11: nothing to take it
    if (get().current) { useStore.getState().toast('a capture is recording - press E to end it first'); return false }
    if (sessionEnding) { useStore.getState().toast('the session is being wrapped up - a moment'); return false }
    return resumeNow(draft, ready)
  },
  async start(reviewing, session) {
    // the canvas stopped (spec 28 A1.11): a new capture waits for it - one recording goes on, and is kept
    if (!get().current && stoppedFor('Jam needs the canvas running')) return false
    // one capture at a time: the one recording is ended or dropped first
    if (get().current) { useStore.getState().toast('a capture is recording - press E to end it first'); return false }
    if (sessionEnding) { useStore.getState().toast('the session is being wrapped up - a moment'); return false }
    const sess = session ?? sessionNow()
    if (!sess || !layoutOn()) return begin(reviewing, undefined, session)
    // Codex r4-2: a session's capture is open on the server before it records - `boards tidy` refuses while one is -
    // waiting 2 s at most; past that it records anyway, and keeps telling the server until it hears back
    const pre = await registerOpen(sess)
    if (!pre) return false   // S pressed again while the first one registers: that one is starting
    // what may have happened meanwhile, as at the top
    if (get().current || sessionEnding) { pre.letGo(); return false }
    return beginRegistered(reviewing, undefined, sess, pre)
  },
  end(review = false) {
    const id = get().current
    if (!id) return
    // a stroke still being drawn is the capture's: it ends now, with it (spec 40 10.10)
    finishStroke()
    // ⇧E: its record says so, and it waits for its read-back; E: the server makes its card queued - no read-back,
    // nothing opens or moves here
    if (review) mutate((st) => { const x = st.caps[id]; if (x) x.review = true })
    set({ current: null, lastEnded: id })
    cancelDwell()
    drain(id)
    unwatch?.(); unwatch = null
  },
  drop() {
    const id = get().current
    if (!id) return
    broadcast({ type: 'sh:capture', id, on: false })
    cancelDwell()
    voiceDrop(id)
    releaseOpen(id, true)
    // a resumed capture dropped: its draft is still there, as it was
    const was = get().caps[id]?.resumes?.id
    set((s) => { const caps = { ...s.caps }; delete caps[id]; return { current: null, caps, noteOpen: false, noteDraft: '', noteFiles: [], tick: s.tick + 1, ...(was ? { resuming: s.resuming.filter((x) => x !== was) } : {}) } })
    unwatch?.(); unwatch = null
  },
  note(text, files) {
    const id = get().current
    const t = text.trim()
    // ⏎ with its chips all stored (the composer sends only then); a refused chip is not sent and not counted - it said why
    const f = noteStep(files ?? [], true)
    if (!id || (!t && !f.files)) return
    addStep(id, { at: now(), event: 'note', text: t, ...f })
    set({ noteDraft: '', noteFiles: [] })
  },
  setNoteOpen(open) { set({ noteOpen: open && !!get().current }) },
  setNoteDraft(text) { set({ noteDraft: text }) },
  setNoteFiles(files) { set({ noteFiles: files }) },
  picture(frame) {
    const id = get().current
    if (!id) return
    const s = useStore.getState()
    if (s.play) { shoot(id, frame ?? s.play.at, 'key'); return }   // in play: the screen on stage
    const dp = drawPlayAt()
    if (dp) { shoot(id, frame ?? dp, 'key', DRAW_PLAY); return }   // a drawing opened in play is play too (spec 40 10.7)
    const key = pointerAt && performance.now() - pointerAt.at < 5_000 ? pointerAt.key : s.selection[s.selection.length - 1]
    const f = frame ?? (key ? frameIdOf(key) : undefined)
    if (f) shoot(id, f, 'key', key)
  },
}))

// a capture opened, sealed or taken by the server: what this page holds changed (unsaved.ts)
useJamCapture.subscribe((s, p) => { if (Object.keys(s.caps).length !== Object.keys(p.caps).length || s.unsent.length !== p.unsent.length || s.refused.length !== p.refused.length) workChanged() })

/** What the capture tile shows (spec 40 5c): the timer, and each count apart - laser strokes, Target picks, clicks,
 *  comments written during it, pictures - and the notes. UI steps (select, device, theme) are recorded, never counted. */
/** `pictures` are the ordinary ones (picks, I, the end - a stroke's picture belongs to its stroke, counted as laser), and
 *  `picturesMax` says picks and I take no more: 9 while recording, the 3 left kept for the end (spec 40 10.18). */
export function captureCounts(c: Cap | undefined, t = now()): { time: string; laser: number; target: number; clicks: number; comments: number; pictures: number; picturesMax: boolean; notes: number } {
  if (!c) return { time: '0:00', laser: 0, target: 0, clicks: 0, comments: 0, pictures: 0, picturesMax: false, notes: 0 }
  const ordinary = c.pictures.length - c.steps.filter((x) => x.event === 'picture' && x.why === 'stroke').length
  const sec = Math.max(0, Math.floor((t - c.t0) / 1000))
  const n = (event: string) => c.steps.filter((x) => (x.event as string) === event).length
  return {
    time: `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`,
    // the laser and comment steps come with their own parts of spec 40 (5b, 10.13): counted once they are recorded
    // (a Target click on the empty canvas is a Target pick too - spec 40 section 2)
    laser: n('laser'), target: n('pick') + n('place'), clicks: n('click'), comments: n('comment'), pictures: ordinary, picturesMax: picturesAtCap(ordinary),
    notes: n('note'),
  }
}

if (typeof window !== 'undefined' && (import.meta as any).env?.DEV) { (window as any).__mvJamCapture = useJamCapture; (window as any).__mvJamInstances = instances; (window as any).__mvJamVisible = visibleNodes }
