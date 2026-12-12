/**
 * The stage - play mode's single mount. Unlike the frame host (one iframe
 * per frame), the stage keeps ONE tree mounted - providers + layout chain - and swaps
 * only the innermost frame on data-goto, so app shells in _layout persist across
 * navigation like a real app. Swaps ride document.startViewTransition when available;
 * agents opt into shared-element morphs with plain view-transition-name CSS.
 *
 * The shell owns chrome, device sizing, walk order, and the URL; the stage owns data-goto:
 *   stage -> shell:  sh:stage-ready · sh:stage-shown {at, set, epoch, doc} · sh:stage-at {at} · sh:stage-exit
 *                    sh:stage-error {fatal, set, at} - `fatal`: what it was asked to show is not on screen for it
 *                    sh:stage-key {key, code, trusted} (forwarded shortcuts; `trusted`: the person's own press)
 *   shell -> stage:  sh:stage-set {set, at, still, keep, by} (history / walk / restart) · sh:stage-drop {set} · sh:set-theme
 *   stage -> shell:  sh:stage-late {set} - past `by` (Date.now ms) when it was about to commit: it did not
 * A stage loads behind the one on screen (spec 47), so the shell also calls it straight through `__mvStage`: `live()` the
 * moment it is the one seen - entrances start then, never on a slide nobody sees - `near()` and `prepare()` to import ahead.
 * Jam captures (spec 27) speak the same messages here as in a canvas frame: the keys the shell owns
 * (`sh:keys` -> `sh:key`, frame-host/keys.js) and the recorder (frame-host/trail.js, mode 'play').
 */
import { Component, createElement, Profiler, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { flushSync } from 'react-dom'
import { createRoot } from 'react-dom/client'
import { frameFile, frames, layoutChain, layouts, providers } from '../frame-host/registry.ts'
import { SLIDE_DOC_CSS } from '../const.ts'
import { createInspect } from '../frame-host/inspect.js'
import { createKeys, keyAllowed } from '../frame-host/keys.js'
import { createRecorder } from '../frame-host/trail.js'
import { frameRenders } from '../frame-host/signals.js'

const params = new URLSearchParams(location.search)
// Both signals, always - same pair as the frame host: [data-theme] for attribute-keyed
// token systems, .dark for class-keyed ones (Tailwind/shadcn). Missing the class made
// play render class-keyed apps light while the canvas showed them dark.
const bootTheme = params.get('theme') ?? 'light'
/** The revisions this stage document was served with (spec 26): { epoch, doc: { frame: rev } }. */
const stamps: { epoch: string; doc: Record<string, number> } | null = (() => {
  try { return JSON.parse(document.querySelector('meta[name="mv-doc"]')?.getAttribute('content') ?? 'null') } catch { return null }
})()
// slides mode: the shell says so in the URL; the stage stamps the attributes every slide
// can key its own motion off - data-sl-play (the deck is playing) on <html> for the whole
// show, data-sl-entered once each swap settles, data-mv-slide while the mounted frame is a
// `slide: true` frame. `tr=none` and prefers-reduced-motion both skip view transitions.
const slidesMode = params.get('slides') === '1'
const deckTransition = params.get('tr') ?? 'fade'
if (slidesMode) document.documentElement.setAttribute('data-sl-play', '')

/** The deck's playback CSS - player behaviour, so it lives with the player and serves every
 *  slide, whatever its markup: one tempo (--marver-slide-tempo) for the morphs between slides
 *  and the optional entrance presets (data-animate + data-animate-delay), which stay inert
 *  until the slide has arrived. Anything beyond these is the author's own CSS or JS. */
const DECK_CSS = `
::view-transition-group(*), ::view-transition-old(root), ::view-transition-new(root) {
  animation-duration: var(--marver-slide-tempo, 350ms);
}
[data-sl-play] [data-animate] { opacity: 0 }
[data-sl-play][data-sl-entered] [data-animate] {
  opacity: 1; animation-duration: var(--marver-slide-tempo, 350ms); animation-timing-function: cubic-bezier(.2, .7, .2, 1);
  animation-fill-mode: both;
}
[data-sl-play][data-sl-entered] [data-animate="fade-up"] { animation-name: sl-fade-up }
[data-sl-play][data-sl-entered] [data-animate="fade"] { animation-name: sl-fade }
[data-sl-play][data-sl-entered] [data-animate="scale-in"] { animation-name: sl-scale-in }
[data-sl-play][data-sl-entered] [data-animate-delay="1"] { animation-delay: 80ms }
[data-sl-play][data-sl-entered] [data-animate-delay="2"] { animation-delay: 160ms }
[data-sl-play][data-sl-entered] [data-animate-delay="3"] { animation-delay: 240ms }
@keyframes sl-fade-up { from { opacity: 0; transform: translateY(18px) } to { opacity: 1; transform: none } }
@keyframes sl-fade { from { opacity: 0 } to { opacity: 1 } }
@keyframes sl-scale-in { from { opacity: 0; transform: scale(.94) } to { opacity: 1; transform: none } }
[data-sl-play][data-sl-still] [data-animate] { opacity: 1; animation: none !important }
@media (prefers-reduced-motion: reduce) {
  [data-sl-play] [data-animate] { opacity: 1; animation: none !important }
}
`
if (slidesMode) {
  const el = document.createElement('style')
  el.setAttribute('data-mv-deck', '')
  el.textContent = DECK_CSS
  document.head.appendChild(el)
}
// the slide document baseline, keyed on data-mv-slide (set per mounted frame): any mode can
// show a slide, and its geometry must not depend on what the stage showed before
{
  const base = document.createElement('style')
  base.setAttribute('data-mv-slide-doc', '')
  base.textContent = SLIDE_DOC_CSS
  document.head.appendChild(base)
}
const reducedMotion = typeof matchMedia !== 'undefined' && matchMedia('(prefers-reduced-motion: reduce)').matches
document.documentElement.dataset.theme = bootTheme
document.documentElement.classList.toggle('dark', bootTheme === 'dark')
const startId = params.get('at') ?? ''
/** The shell says when this document is the one on screen (`live`); opened on its own, it always is. */
let live = params.get('wait') !== '1'

// same-origin parent (the shell): fixed target origin so anchor bundles never leak if a
// data-goto ever navigates the stage cross-origin
const post = (msg: Record<string, unknown>) => { if (window.parent !== window) window.parent.postMessage(msg, location.origin) }

/** What a live picture binds (spec 28 A4.6 #34, r1 #5), read by the shell straight from this same-origin document - no
 *  message ordering involved (src/client/shell/live-picture.ts). `boot` is this document's; `seq` rises as every swap
 *  starts and as it commits; `at` is cleared as a swap starts and set, with `t`, in the tick the committed frame says
 *  `sh:stage-shown`. A reloaded stage is a new document: a new `boot`, and no `at` until its first frame commits. */
export interface StageRecord { boot: string; seq: number; at: string | null; t: number
  /** this document knows the frame: one made after it was served takes a fresh stage */
  has(id: string): boolean
  /** the frame failed in here: this document keeps the module it failed with, so another try takes a fresh one */
  broken(id: string): boolean
  /** imports a frame's modules; shows nothing, never throws. False: it could not be (unknown here, or it throws) */
  prepare(id: string): Promise<boolean>
  /** the frames a step away: imported once this one has settled */
  near(ids: string[]): void
  /** the latest `data-goto` followed in here, and what came of it (a swap that gave way is `over`) */
  went: { at: string; t: number; state: 'going' | 'shown' | 'over'; error?: string } | null
  /** that one goes no further, if it has not committed - and if it is still the latest */
  stay(went: StageRecord['went']): void
  /** set by the shell for the length of an agent's press (Date.now ms): a navigation the press starts commits before it,
   *  or never */
  by?: number
  /** this document is the one on screen now; `still`: with no entrance */
  live(o?: { still?: boolean }): void }
const stageRecord: StageRecord = {
  boot: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`, seq: 0, at: null, t: 0,
  went: null,
  stay() { /* the stage's own, once it is mounted */ },
  has: (id) => !!frameFile(id),
  broken: (id) => failed.has(id),
  prepare: (id) => resolve(id).then(() => true, () => false),
  near(ids) {
    const idle = (fn: () => void) => ('requestIdleCallback' in window ? requestIdleCallback(fn, { timeout: 400 }) : setTimeout(fn, 100))
    idle(() => { for (const id of ids) void stageRecord.prepare(id) })
  },
  live(o) {
    live = true
    if (o?.still) document.documentElement.setAttribute('data-sl-still', '')
    if (slidesMode && committed) document.documentElement.setAttribute('data-sl-entered', '')
  },
}
const failed = new Set<string>()
/** The last frame this document committed (null: none yet, or an error card): what a swap called off goes back to. */
let onScreen: string | null = null
/** The latest swap that committed (0: none yet), and the shell's `set` behind it, echoed so it knows which word it was. */
let committed = 0
let committedSet: number | undefined
/** The transition whose commit is still to come: called off with its swap. */
let transition: ViewTransition | null = null
;(window as unknown as { __mvStage: StageRecord }).__mvStage = stageRecord

window.addEventListener('error', (e) => post({ type: 'sh:stage-error', message: String(e.message || e.error) }))
window.addEventListener('unhandledrejection', (e) => post({ type: 'sh:stage-error', message: `unhandled rejection: ${e.reason}` }))
// pinch inside the stage must not zoom the parent page (same rule as the frame bridge)
window.addEventListener('wheel', (e) => { if (e.ctrlKey || e.metaKey) e.preventDefault() }, { passive: false })
document.addEventListener('gesturestart', (e) => e.preventDefault())
// B0.2: a nested scroll container hitting its boundary must not chain into the shell page
document.documentElement.style.overscrollBehavior = 'contain'
// 0.42 (spec 41 section 6, Drop): a file dropped on the stage never navigates it (Files drags only, after the page's
// own handlers); the shell hears a file drag came in, so its catcher comes up and a composer can take the drop
const filesDrag = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')
let fileDragTold = 0
window.addEventListener('dragenter', (e) => {
  if (!filesDrag(e) || Date.now() - fileDragTold < 250) return
  fileDragTold = Date.now()
  post({ type: 'sh:file-drag' })
})
window.addEventListener('dragover', (e) => { if (filesDrag(e)) e.preventDefault() })
window.addEventListener('drop', (e) => { if (filesDrag(e)) e.preventDefault() })

interface Mounted { id: string; Frame: ComponentType; wrappers: ComponentType[]; slide: boolean
  /** the swap that committed it: the same frame committed again (a restart on it) is a new showing */
  commit?: number }

/** Resolve a frame id to its component + wrapper chain. Modules are import()-cached by
 *  Vite, so re-resolving a chain yields the SAME component references - React keeps
 *  unchanged layout instances mounted across swaps, which is the whole point. */
async function resolve(id: string): Promise<Mounted> {
  const fileKey = frameFile(id)
  if (!fileKey) throw new Error(`unknown frame id "${id}"`)
  const mod: any = await frames[fileKey]()
  if (mod.default == null) throw new Error(`${fileKey} has no default export`)
  const wrappers: ComponentType[] = []
  const providerKey = Object.keys(providers)[0]
  if (providerKey) wrappers.push((await providers[providerKey]() as any).default)
  for (const lk of layoutChain(fileKey)) wrappers.push((await layouts[lk]() as any).default)
  return { id, Frame: mod.default, wrappers: wrappers.filter((w) => w != null), slide: mod.meta?.slide === true }
}

class Boundary extends Component<{ resetKey: string; children?: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null }
  static getDerivedStateFromError(err: Error) { return { err } }
  componentDidUpdate(prev: { resetKey: string }) {
    if (prev.resetKey !== this.props.resetKey && this.state.err) this.setState({ err: null })
  }
  componentDidCatch(err: Error) {
    // its card holds the stage now: nothing on it is the frame
    stageRecord.at = null; stageRecord.seq++; onScreen = null
    failed.add(this.props.resetKey)
    if (stageRecord.went && stageRecord.went.state !== 'over' && stageRecord.went.at === this.props.resetKey) stageRecord.went.error = err.message
    post({ type: 'sh:stage-error', message: err.message, fatal: true, at: this.props.resetKey, set: committedSet })
  }
  render() {
    if (!this.state.err) return this.props.children
    return createElement(ErrorCard, { title: 'frame crashed', message: this.state.err.message, detail: this.props.resetKey })
  }
}

/** spec 26: a frame that committed - inside the error boundary, so a crash never counts - says which
 *  frame the stage shows, at which revision (the stamp this document was served with: a frame imported
 *  later never claims more than the wrappers it renders with), for which document generation. */
function Shown({ id, commit }: { id: string; commit?: number }) {
  const said = useRef(false)
  // a tick later, and only if it is still mounted: a frame that throws from its own effects is replaced by
  // the boundary's card first, which unmounts this and cancels the report. Said once per frame shown; the record
  // follows every commit (A4.6 #34), so the same frame committed again is shown again from then
  useEffect(() => {
    const t = setTimeout(() => {
      if (!said.current) { said.current = true; post({ type: 'sh:stage-shown', at: id, set: committedSet, nav: params.get('r') ?? '', epoch: stamps?.epoch ?? '', doc: stamps?.doc[id] ?? 0, boot: stageRecord.boot }) }
      stageRecord.at = onScreen = id; stageRecord.t = Date.now()
    }, 0)
    return () => clearTimeout(t)
  }, [id, commit])
  return null
}

function ErrorCard({ title, message, detail }: { title: string; message: string; detail: string }) {
  return createElement('div', { style: { fontFamily: 'ui-monospace,monospace', fontSize: 12, padding: 16, color: '#ff8a80' } },
    createElement('div', { style: { fontWeight: 700, marginBottom: 8 } }, title),
    createElement('div', { style: { whiteSpace: 'pre-wrap' } }, message),
    createElement('div', { style: { marginTop: 8, color: '#7c859a' } }, detail),
  )
}

function Stage() {
  const [mounted, setMounted] = useState<Mounted | null>(null)
  const [err, setErr] = useState<{ id: string; message: string } | null>(null)
  const current = useRef(startId)
  const swapSeq = useRef(0)
  const asked = useRef<number | undefined>(undefined)   // the shell's `set` behind the swap under way
  const readySent = useRef(false)
  const recorder = useRef<ReturnType<typeof createRecorder> | null>(null)

  /** Swap to a frame. `announce` posts sh:stage-at (user-driven); history restores stay silent. `still`: no transition
   *  and no entrance. `keep`: a frame that cannot load leaves the one on screen, with the error said to the shell. */
  const goto = async (id: string, announce: boolean, o: { set?: number; still?: boolean; keep?: boolean; by?: number } = {}) => {
    if (id === current.current && mounted && !err) return
    const seq = ++swapSeq.current
    asked.current = o.set
    if (stageRecord.went?.state === 'going') stageRecord.went.state = 'over'
    const went: StageRecord['went'] = announce ? { at: id, t: Date.now(), state: 'going' } : null
    if (went) stageRecord.went = went
    // a live picture asked before this swap is of another showing (A4.6 #34)
    stageRecord.seq++; stageRecord.at = null
    try {
      const next = await resolve(id)
      if (seq !== swapSeq.current) return       // a newer swap superseded this one
      // the shell's deadline, by the clock: a page that slept through it commits nothing when it wakes, whatever the
      // shell's own timer has not said yet
      const late = () => { if (o.by === undefined || Date.now() < o.by) return false; back(); post({ type: 'sh:stage-late', set: o.set }); return true }
      if (late()) return
      // startViewTransition runs its callback async - recheck the seq there too, or an
      // older pending transition could commit stale state over a newer navigation.
      // current.current is advanced INSIDE apply (once the new DOM is committed), so
      // inspect.getId() never reports the new frame while the old DOM is still live -
      // a pick / anchor-resolve landing mid-swap then carries the old id and the shell
      // guards drop it instead of stamping it onto the wrong frame.
      // slides: the entrance presets re-arm per swap. The disarm (drop `entered`,
      // strip data-animate from morph-owned elements) runs INSIDE the transition's
      // update callback - after the new DOM commits, before the NEW-state capture.
      // Disarming before startViewTransition would capture the OUTGOING slide with
      // its [data-animate] elements at opacity 0 (they'd vanish from the old
      // snapshot), and a morphed element still carrying data-animate would be
      // captured transparent and pop in after the morph.
      const disarm = () => {
        if (!slidesMode) return
        document.documentElement.removeAttribute('data-sl-entered')
        // one transform owner: an element that morphs must not also run an
        // entrance preset - CSS cannot see a computed view-transition-name,
        // so the stage strips data-animate from morph-owned elements here
        for (const el of document.querySelectorAll('[data-animate]'))
          if (getComputedStyle(el).viewTransitionName !== 'none') el.removeAttribute('data-animate')
      }
      const apply = () => {
        if (seq !== swapSeq.current || late()) return
        // the slide mark first: content primitives read it while they render
        document.documentElement.toggleAttribute('data-mv-slide', next.slide)
        document.documentElement.toggleAttribute('data-sl-still', !!o.still)
        stageRecord.seq++
        committed = seq; committedSet = o.set; transition = null
        flushSync(() => { setErr(null); setMounted({ ...next, commit: seq }) })
        current.current = id
        disarm()
        // said once it is there, never before: a swap called off meanwhile has moved nothing
        if (went) { went.state = 'shown'; post({ type: 'sh:stage-at', at: id }); recorder.current?.screen(id) }
      }
      const entered = () => {
        if (!slidesMode || !live || seq !== committed) return   // a newer swap still loading leaves this slide to arrive
        document.documentElement.setAttribute('data-sl-entered', '')
      }
      // the first frame has nothing to come from: a transition would fade it in from an empty page
      const skipVt = reducedMotion || !committed || !!o.still || (slidesMode && deckTransition === 'none')
      if (document.startViewTransition && !skipVt) {
        transition = document.startViewTransition(apply)
        transition.finished.then(entered, entered)
        // dropped before it began to move - the shell gave this stage the new frame's size meanwhile: the frame is there,
        // only its animation is not. No error to report
        transition.ready.catch(() => {})
      } else if (skipVt) { apply(); entered() }
      else {
        // no view transitions here: a plain crossfade at the deck's tempo, so
        // the one-tempo contract holds even where morphs cannot
        apply(); entered()
        const raw = getComputedStyle(document.documentElement).getPropertyValue('--marver-slide-tempo').trim()
        const m = /^(\d*\.?\d+)\s*(ms|s)?$/i.exec(raw)
        const tempo = m ? parseFloat(m[1]) * (m[2]?.toLowerCase() === 's' ? 1000 : 1) : 350   // a CSS <time>: 350ms or .35s; 0 is honoured
        if (tempo > 0) document.getElementById('root')?.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: tempo, easing: 'ease-out' })
      }
    } catch (e) {
      if (seq !== swapSeq.current) return
      // past the deadline, a failure is no more said on screen than a success: the old frame stays
      if (o.by !== undefined && Date.now() >= o.by) { back(); post({ type: 'sh:stage-late', set: o.set }); return }
      failed.add(id)
      const said = { type: 'sh:stage-error', message: (e as Error).message, fatal: true, at: id, set: o.set }
      if (o.keep && onScreen !== null) { back(); post({ ...said, kept: true }); return }
      current.current = id
      onScreen = null
      setErr({ id, message: (e as Error).message })
      if (went) { went.state = 'shown'; went.error = said.message }
      post(said)
      if (announce) post({ type: 'sh:stage-at', at: id })
    }
  }

  /** The swap under way goes no further: an import that lands later, or a transition about to commit, finds a newer turn. */
  const back = () => {
    swapSeq.current++; asked.current = undefined
    stageRecord.seq++; stageRecord.at = onScreen
    if (stageRecord.went?.state === 'going') stageRecord.went.state = 'over'
    transition?.skipTransition()
  }
  stageRecord.stay = (w) => { if (w && stageRecord.went === w && w.state === 'going') back() }

  // sh:stage-ready fires ONCE, after the first frame actually commits to the DOM (not when
  // goto is merely scheduled) - the shell re-drives the review highlight on it, which must
  // resolve against a live document
  useEffect(() => {
    if (mounted && !readySent.current) { readySent.current = true; post({ type: 'sh:stage-ready', at: current.current }) }
  }, [mounted])

  useEffect(() => {
    goto(startId, false)

    // laser / comment-pick / anchor / highlight - the SAME controller the canvas
    // frames run, so review works identically in the prototype. getId reports the
    // CURRENT frame (the stage swaps in place). It self-installs its own listeners;
    // we only borrow modeActive() to keep a review click from ALSO navigating.
    const trusted = (e: MessageEvent) => e.source === window.parent && window.parent !== window && (!e.origin || e.origin === location.origin)
    // the capture recorder records against the screen showing when a thing happens
    recorder.current = createRecorder({ post, getFrame: () => current.current, mode: 'play', trusted, showing: () => stageRecord.seq })
    // the keys the shell owns right now: consumed here, ahead of the frame, and forwarded as sh:key
    // (posted inside the key's own event: `trusted` is that event's - a key a frame's script made up is not the person's)
    const keys = createKeys({ post: (m: Record<string, unknown>) => post({ ...m, trusted: !!window.event?.isTrusted }), trusted })
    const inspect = createInspect({ post, getId: () => current.current, getBoot: () => stageRecord.boot, onLaserPick: (el, e) => recorder.current?.pick(el, e) ?? false })

    // a slide may link to a design frame (data-goto): that one is the visitor's to use, so no click or Space on it advances
    const onSlide = () => slidesMode && document.documentElement.hasAttribute('data-mv-slide')

    // data-goto is handled HERE, in place - never posted up as sh:go (capture phase
    // beats any frame handler; preventDefault stops real <a href> navigations). A
    // laser/comment click owns the press instead - it must not navigate.
    const onClick = (e: MouseEvent) => {
      if (inspect.modeActive()) return
      // slides: a background click advances (posted as the Space key) - never
      // on anything interactive, and data-goto (below) always wins
      if (onSlide() && e.target instanceof Element
        && !e.target.closest('a, button, input, textarea, select, video, .mv-video, [contenteditable], [data-goto]')) {
        post({ type: 'sh:stage-key', key: ' ', code: 'Space', origin: 'click', trusted: e.isTrusted })   // spec 30 #50: a click, told apart from Space
      }
      const el = e.target instanceof Element ? e.target.closest('[data-goto]') : null
      if (!el) return
      e.preventDefault()
      e.stopPropagation()
      const target = el.getAttribute('data-goto')
      if (target) goto(target, true, { by: stageRecord.by })
    }
    document.addEventListener('click', onClick, true)

    let lPressed = false
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key === '/') { e.preventDefault(); post({ type: 'sh:stage-key', key: '/', code: e.code, meta: true, trusted: e.isTrusted }); return }
      if (e.metaKey || e.ctrlKey) return       // ⌘D is the browser's bookmark, not our theme
      // Escape always reaches the shell, even mid-typing: it decides (cancel a
      // comment/laser first, else exit) - the stage can't see review mode
      if (e.key === 'Escape') { post({ type: 'sh:stage-key', key: 'Escape', code: e.code, trusted: e.isTrusted }); return }
      if (!keyAllowed(e)) return   // the one guard: never from a field, an editable, an IME composition
      // ⌥T (inspect, spec 40 - was ⌥L): Option types a symbol on a Mac (†) - named by the key pressed
      if (e.altKey && !e.shiftKey && e.code === 'KeyT') { post({ type: 'sh:stage-key', key: 't', code: e.code, alt: true, trusted: e.isTrusted }); return }
      // every play shortcut belongs to the shell (it owns walk order + chrome) - forward.
      // t/c toggle the Target/comment mode, T (shift+t) comment outlines, C (shift+c) hides pins, l the laser (spec 40);
      // the shell acts and broadcasts back.
      if (/^Digit[0-9]$/.test(e.code) || ['d', 'h', 'r', 't', 'T', 'l', 'c', 'C', '[', ']', 'ArrowRight', 'ArrowLeft'].includes(e.key)) {
        // L is the laser's press: its repeat says it is held, and its release follows as sh:keyup (spec 40 10.1)
        if (e.key === 'l') lPressed = true
        post({ type: 'sh:stage-key', key: e.key, code: e.code, repeat: e.repeat, trusted: e.isTrusted })
      }
      // slides: Space advances - but never stolen from anything interactive
      if (onSlide() && e.key === ' ' && !(e.target instanceof Element && e.target.closest('button, input, textarea, select, video, .mv-video, a, [contenteditable]'))) {
        e.preventDefault()
        post({ type: 'sh:stage-key', key: ' ', code: e.code, trusted: e.isTrusted })
      }
    }
    window.addEventListener('keydown', onKey)
    // the release of an L forwarded above - latched, so it goes up whatever the focus became (the laser's hold ends on it)
    const onKeyUp = (e: KeyboardEvent) => { if (lPressed && e.code === 'KeyL') { lPressed = false; post({ type: 'sh:keyup', key: 'l', code: e.code }) } }
    window.addEventListener('keyup', onKeyUp)
    // the stage loses the keyboard with L still down: its release lands elsewhere - the hold is let go of (keys.js's rule)
    const onBlur = () => { if (lPressed) { lPressed = false; post({ type: 'sh:keyup', key: 'l', code: 'KeyL', cancel: true }) } }
    window.addEventListener('blur', onBlur)
    window.addEventListener('pagehide', onBlur)

    const onMsg = (e: MessageEvent) => {
      if (e.source !== window.parent || (e.origin && e.origin !== location.origin)) return
      const data = e.data
      if (data?.type === 'sh:set-theme') {
        document.documentElement.dataset.theme = data.theme
        document.documentElement.classList.toggle('dark', data.theme === 'dark')
        // spec 30 #21: a switch that names its transition is acknowledged two animation frames after, as a frame's is
        if (typeof data.t === 'string') requestAnimationFrame(() => requestAnimationFrame(() => post({ type: 'sh:theme-applied', id: 'stage', theme: data.theme, t: data.t, boot: stageRecord.boot })))
      }
      else if (data?.type === 'sh:stage-set' && typeof data.at === 'string') goto(data.at, false, { set: data.set, still: !!data.still, keep: !!data.keep, by: typeof data.by === 'number' ? data.by : undefined })
      else if (data?.type === 'sh:stage-drop' && typeof data.set === 'number' && data.set === asked.current && data.set !== committedSet) back()
    }
    window.addEventListener('message', onMsg)

    return () => {
      document.removeEventListener('click', onClick, true)
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('keyup', onKeyUp)
      window.removeEventListener('blur', onBlur)
      window.removeEventListener('pagehide', onBlur)
      window.removeEventListener('message', onMsg)
      inspect.dispose()
      keys.dispose()
      recorder.current?.dispose()
      recorder.current = null
    }
  }, [])

  if (err) return createElement(ErrorCard, { title: 'frame failed', message: err.message, detail: err.id })
  if (!mounted) return null
  // identical wrapper references across swaps -> React preserves layout state; a chain
  // that differs at depth k legitimately remounts everything below
  let tree: ReactNode = createElement(mounted.Frame)
  for (const W of [...mounted.wrappers].reverse()) tree = createElement(W, null, tree)
  return createElement(Boundary, { resetKey: mounted.id }, createElement(Shown, { key: mounted.id, id: mounted.id, commit: mounted.commit }), tree)
}

async function boot() {
  try {
    await import('virtual:sh-theme' as string)
    // the recorder's minute of this root's commits (spec 30 #36): none where nothing records
    const onRender = frameRenders(post, 'stage', () => stageRecord.boot)
    createRoot(document.getElementById('root')!).render(onRender ? createElement(Profiler, { id: 'stage', onRender }, createElement(Stage)) : createElement(Stage))
  } catch (err) {
    post({ type: 'sh:stage-error', message: (err as Error).message, fatal: true })
    document.getElementById('root')!.innerHTML =
      `<div style="font-family:ui-monospace,monospace;font-size:12px;padding:16px;color:#ff8a80">stage failed: ${String((err as Error).message).replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</div>`
  }
}

boot()
