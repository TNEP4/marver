// Shared frame bridge. TSX frames import it plainly; the plugin injects it into HTML frames
// with ?html=1, which turns on theme-from-query and auto-ready (TSX posts its own ready after boot).
//
// The laser / comment-pick / anchor / highlight machinery lives in ./inspect.js and is
// shared with the prototype stage; this bridge owns the canvas-frame concerns around it:
// theme, wheel ownership, the interaction lease, data-goto, and error reporting - and, for Jam
// captures, the keys the shell owns (keys.js) and the recorder (trail.js).
import { createInspect } from './inspect.js'
import { createKeys } from './keys.js'
import { createRecorder } from './trail.js'
import { startDocumentSignals } from './signals.js'

const isHtmlFrame = new URL(import.meta.url).searchParams.get('html') === '1'
// A search preview (spec 35): the selected result's frame, rendered in the search lens - never a canvas frame. Read
// here, the first module a frame page runs, before the providers or the frame's own code: no telemetry from this
// document, and `window.__mvPreview` lets project code skip analytics, mutations and polling (`usePreview()`).
const PREVIEW = new URLSearchParams(location.search).get('purpose') === 'search-preview'
if (PREVIEW) window.__mvPreview = true
// a preview is seen, never heard (spec 35): every audio or video in it plays muted, whatever the frame asks for
// - on the page or not (`new Audio(src).play()`), and it stays muted: `muted` reads true and ignores a set
if (PREVIEW) {
  const native = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'muted')
  const mute = (m) => { try { native?.set?.call(m, true) } catch { /* not a media element */ } }
  if (native?.set) Object.defineProperty(HTMLMediaElement.prototype, 'muted', { configurable: true, enumerable: native.enumerable, get() { return true }, set() { mute(this) } })
  const play = HTMLMediaElement.prototype.play
  HTMLMediaElement.prototype.play = function () { mute(this); return play.call(this) }
  // muted from birth, however it is made - autoplay needs no play() call (new Audio(src) with autoplay set)
  const NativeAudio = window.Audio
  if (NativeAudio) {
    // a subclass (class Tone extends Audio) keeps its own prototype: built for new.target
    const Audio = function (...args) {
      if (!new.target) throw new TypeError("Failed to construct 'Audio': Please use the 'new' operator")
      const el = Reflect.construct(NativeAudio, args, new.target); mute(el); return el
    }
    Audio.prototype = NativeAudio.prototype
    window.Audio = Audio
  }
  const create = Document.prototype.createElement
  Document.prototype.createElement = function (...args) { const el = create.apply(this, args); if (el instanceof HTMLMediaElement) mute(el); return el }
  const auto = Object.getOwnPropertyDescriptor(HTMLMediaElement.prototype, 'autoplay')
  if (auto?.set) Object.defineProperty(HTMLMediaElement.prototype, 'autoplay', { ...auto, set(v) { mute(this); auto.set.call(this, v) } })
  // autoplay on the page, and anything that starts without play(): muted as it starts
  document.addEventListener('play', (e) => { if (e.target instanceof HTMLMediaElement) mute(e.target) }, true)
  document.addEventListener('volumechange', (e) => { if (e.target instanceof HTMLMediaElement) mute(e.target) }, true)
}
// same-origin parent (the shell): a fixed target origin keeps posts (incl. picked anchor
// bundles) from leaking if this frame is ever navigated cross-origin
const post = (msg) => { if (window.parent !== window) window.parent.postMessage(msg, location.origin) }
const id = new URLSearchParams(location.search).get('id') ?? location.pathname

// One id per document (spec 28 A1.7), set before this document posts anything: its ready, measure and error carry
// it, and the shell reads the live one off this window - a message from a document since replaced never counts. The
// shell hears of a new document at once (sh:boot), so a reload of the same URL sends its node back to pending.
const BOOT = Array.from(crypto.getRandomValues(new Uint8Array(6)), (b) => b.toString(16).padStart(2, '0')).join('')
window.__mvBoot = BOOT
// the URL revision the shell gave this document (its generation guard)
const GEN = new URLSearchParams(location.search).get('r') ?? ''
post({ type: 'sh:boot', id, gen: GEN, boot: BOOT })
// the recorder's hooks in this document (spec 30 #28, #32, #33: console, element errors, their budget), before anything
// the frame's own code runs; null where nothing records (a published canvas, a `core` run)
const signals = PREVIEW ? null : startDocumentSignals({ post, id, gen: GEN, boot: BOOT })
/** An error's first three stack lines (Chrome's "at …", else "fn@url:line:col"), when it has them. */
const stackOf = (err) => {
  if (typeof err?.stack !== 'string') return undefined
  const lines = err.stack.split('\n')
  const chrome = lines.filter((l) => /^\s*at /.test(l))
  const out = (chrome.length ? chrome : lines.filter((l) => /@.*:\d+(:\d+)?$/.test(l.trim()))).slice(0, 3).map((l) => l.trim().slice(0, 200))
  return out.length ? out : undefined
}

// theme lands as BOTH signals: [data-theme] plus the `dark` class Tailwind/shadcn key on
const setTheme = (theme, t) => {
  document.documentElement.dataset.theme = theme
  document.documentElement.classList.toggle('dark', theme === 'dark')
  // the shell sleeps a frame only under the theme it has actually painted: report it, two frames later - with the
  // switch's transition and this document's id (spec 30 #21)
  requestAnimationFrame(() => requestAnimationFrame(() => post({ type: 'sh:theme-applied', id, theme, boot: BOOT, ...(typeof t === 'string' ? { t } : {}) })))
}
// the theme this document booted with (the URL's) counts as applied
requestAnimationFrame(() => requestAnimationFrame(() => post({ type: 'sh:theme-applied', id, theme: new URLSearchParams(location.search).get('theme') ?? 'light', boot: BOOT })))

if (isHtmlFrame) {
  const theme = new URLSearchParams(location.search).get('theme')
  if (theme) setTheme(theme)
}

// A6: report transient laser/comment engagement (pointer inside this frame AND a mode on) so the
// shell leases the frame - a hot update to it then defers until the pointer leaves or the mode
// ends, instead of yanking the user mid-inspect/mid-comment.
let pointerInside = false
let interactiveOn = false            // B0.2: set by sh:interactive - the play/interact target owns its own wheel
const reportInteraction = () => post({ type: 'sh:interaction', id, laser: pointerInside && inspect.isLaser(), comment: pointerInside && inspect.isPick() })

// commands come from the SHELL (parent) only - embedded app content must not drive them, and a
// navigated frame must not spoof them
const trusted = (e) => e.source === window.parent && window.parent !== window && (!e.origin || e.origin === location.origin)

// the capture recorder (trail.js): passive, and silent while no capture is open
const recorder = createRecorder({ post, getFrame: () => id, mode: 'interact', trusted })
// the keys the shell owns right now are consumed here and forwarded (keys.js) - ahead of the app
const keys = createKeys({ post, trusted })

// laser / pick / anchor / highlight - one shared controller (see inspect.js). The id is
// static here (one iframe per frame); onModeChange re-reports the lease when a mode flips.
// Inside a capture a laser click is the capture's pick, not a path copy.
const inspect = createInspect({ post, getId: () => id, getBoot: () => BOOT, onModeChange: () => reportInteraction(), onLaserPick: (el, e, draw) => recorder.pick(el, e, draw) })

document.addEventListener('mouseover', () => { if (!pointerInside) { pointerInside = true; reportInteraction() } })
document.addEventListener('mouseout', (e) => { if (!e.relatedTarget) { pointerInside = false; reportInteraction() } })
window.addEventListener('blur', () => { if (pointerInside) { pointerInside = false; reportInteraction() } })

document.addEventListener('click', (e) => {
  // laser/comment mode owns every click - a goto link must not ALSO navigate
  // (both handlers capture on document, so stopPropagation can't referee)
  if (inspect.modeActive()) return
  const el = e.target instanceof Element ? e.target.closest('[data-goto]') : null
  if (!el) return
  e.preventDefault()
  const target = el.getAttribute('data-goto')
  if (target) post({ type: 'sh:go', target })
}, true)

// Escape leaves interact mode - unless the shell owns it right now (a capture, a review): keys.js
// consumed and forwarded it already, so this never sees it
// A drawing frame (spec 38) decides for itself: Excalidraw keeps Escape while it finishes a line or a text
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !window.__mvOwnEscape) post({ type: 'sh:exit-interact' }) })

// A window error or an unhandled rejection always reaches the shell: `sh:error` is what marks the frame failed
// (App.tsx), and the recorder never stands in the way of that (spec 30 #5). It spends the document's budget (#33), which
// limits only the telemetry beside it - console and resource errors; the shell's 50 a load and its duplicate rule bound
// the `error` records.
window.addEventListener('error', (e) => { signals?.take('frame', true); post({ type: 'sh:error', id, gen: GEN, boot: BOOT, message: String(e.message || e.error), stack: stackOf(e.error) }) })
window.addEventListener('unhandledrejection', (e) => { signals?.take('frame', true); post({ type: 'sh:error', id, gen: GEN, boot: BOOT, message: `unhandled rejection: ${e.reason}`, stack: stackOf(e.reason) }) })

window.addEventListener('message', (e) => {
  // commands come from the SHELL (parent) only - embedded app content must not flip the theme
  if (e.source !== window.parent || window.parent === window) return
  if (e.origin && e.origin !== location.origin) return   // a navigated frame must not spoof commands
  if (e?.data?.type === 'sh:set-theme') setTheme(e.data.theme, e.data.t)
  // B0.2: interact/play target owns its own wheel; passive frames forward it to the canvas
  if (e?.data?.type === 'sh:interactive') {
    interactiveOn = !!e.data.on
    // mirrored on the document so content primitives can observe it (Video disarms its
    // player when the human leaves interact mode - a playing clip must not outlive the mode)
    document.documentElement.toggleAttribute('data-sh-interactive', interactiveOn)
    // leaving interact leaves the field you were typing in: the next key is a shortcut again, not a
    // letter typed into a frame you are no longer using
    if (!interactiveOn) { const a = document.activeElement; if (a && a !== document.body && typeof a.blur === 'function') a.blur() }
  }
})

if (isHtmlFrame) {
  // stamp the URL revision (see main.tsx) so the shell can drop a ready from a superseded document, this document's
  // id, and echo the revision the server stamped this document with (spec 26): what it shows
  const ready = () => post({ type: 'sh:ready', id, gen: GEN, boot: BOOT, doc: document.querySelector('meta[name="mv-doc"]')?.getAttribute('content') ?? '' })
  document.readyState === 'loading' ? addEventListener('DOMContentLoaded', ready) : ready()
}

// B0.2 wheel ownership. A frame is either the interact/play target (the APP owns wheel -
// its own scroll) or passive (laser/comment/plain view - the CANVAS owns wheel). Wheel
// events land in the iframe's document, so the shell can't see them: when passive we
// forward them to the shell, when interactive we leave them for the app (only blocking
// the browser's own ctrl/meta page pinch-zoom). preventing here is mandatory - the parent
// gets the forwarded message too late to cancel the iframe's own scroll.
window.addEventListener('wheel', (e) => {
  if (interactiveOn) { if (e.ctrlKey || e.metaKey) e.preventDefault(); return }
  e.preventDefault()
  e.stopImmediatePropagation()
  post({ type: 'sh:wheel', id, deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode,
    ctrlKey: e.ctrlKey, metaKey: e.metaKey, clientX: e.clientX, clientY: e.clientY })
}, { capture: true, passive: false })
document.addEventListener('gesturestart', (e) => e.preventDefault())
// a nested scroll container hitting its boundary must not chain into the shell page
document.documentElement.style.overscrollBehavior = 'contain'
// 0.42 (spec 41 section 6, Drop): a file dropped where this document's own code does not take it never navigates the
// frame - only Files drags are touched, after the page's own handlers (a drawing's image drop keeps its path). The shell
// hears that a file drag came in here, so its catcher comes up over the frames and a composer can take the drop.
const filesDrag = (e) => !!e.dataTransfer && Array.from(e.dataTransfer.types || []).includes('Files')
let fileDragTold = 0
window.addEventListener('dragenter', (e) => {
  if (!filesDrag(e) || Date.now() - fileDragTold < 250) return
  fileDragTold = Date.now()
  post({ type: 'sh:file-drag' })
})
window.addEventListener('dragover', (e) => { if (filesDrag(e)) e.preventDefault() })
window.addEventListener('drop', (e) => { if (filesDrag(e)) e.preventDefault() })
