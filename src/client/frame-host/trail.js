// The capture recorder (spec 27, "One recorder, one clock") - one small module shared by canvas
// frames (bridge.js) and the play stage (stage/main.tsx). It does nothing while no capture is open.
//
//   shell -> frame : sh:capture { id, on } · sh:capture-hello { nonce } · sh:probe { id, req, x, y }
//                    sh:focus-at { x, y } · sh:laser { pointer } (the laser is on: no hover, no click - spec 40 10.4)
//   frame -> shell : sh:capture-hello { nonce, captureDoc } · sh:probe { id, req, captureDoc, bundle, field }
//                    sh:trail { id, captureDoc, frame, seq, at, event, mode, ...payload }
//                    sh:capture-flushed { id, captureDoc, seq }
//
// `captureDoc` is a nonce drawn once per document load - the shell's load-bound handshake learns it,
// and drops anything from a document it did not bind. `at` is when the thing happened, on the one
// clock every document on this machine shares (timeOrigin + now); `seq` numbers this document's
// messages; `frame` is the frame it happened in, taken WHEN it happened (the stage swaps frames in one
// document, so a field changed on screen A and blurred on B is A's). Every element goes out through
// safeBundle, a field's value through fieldValue - interact and play are no exception. The clipboard
// is never read, keys outside fields are never recorded.
import { fieldValue, safeBundle } from './inspect.js'
import { inField } from './keys.js'

const FIELD_IDLE_MS = 600
const HOVER_MS = 800
const HOVER_EVERY_MS = 2000
const HOVER_SLOP = 4
const SCROLL_SETTLE_MS = 400

const now = () => performance.timeOrigin + performance.now()
/** The element whose contenteditable makes `el` editable - the outermost editable ancestor. */
const editingHost = (el) => {
  if (!el.isContentEditable) return null
  let h = el
  while (h.parentElement && h.parentElement.isContentEditable) h = h.parentElement
  return h
}
const nonce = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`)

/**
 *   createRecorder({ post, getFrame, mode, trusted })
 *     post(msg)      send to the shell
 *     getFrame()     the frame showing now (static on canvas, the current screen in play)
 *     mode           'interact' (a canvas frame - the shell's overlay keeps canvas-mode clicks, so a
 *                    click that reaches the frame is interact) or 'play' (the stage)
 *     trusted(e)     is this message the shell's?
 *   returns { pick(el, e) -> boolean, screen(to), dispose() }
 */
/** One per document load (spec 27): a recorder created again in the same document keeps it, so the
 *  shell's binding to this document holds. */
const captureDoc = nonce()

export function createRecorder({ post, getFrame, mode, trusted }) {
  let captureId = null
  let seq = 0
  // fields changed and not sent yet: element -> { id, frame, at, timer }
  const pending = new Map()
  const removers = []
  const on = (target, type, fn, opts) => { target.addEventListener(type, fn, opts); removers.push(() => target.removeEventListener(type, fn, opts)) }
  // the page's listeners go on with the first capture the shell opens here - a published canvas never
  // opens one, so nothing listens there; every handler does nothing without a capture anyway
  const armers = []
  const onArmed = (...args) => { armers.push(() => on(...args)) }
  let armed = false
  const arm = () => { if (armed) return; armed = true; for (const a of armers) a() }

  const send = (id, event, payload, frame = getFrame(), at = now()) => {
    if (!id) return
    post({ type: 'sh:trail', id, captureDoc, frame, seq: ++seq, at, event, mode, ...payload })
  }
  const record = (event, payload, frame, at) => send(captureId, event, payload, frame, at)

  // ---- fields: sent when focus leaves the field, or after 600 ms idle --------------------------
  const sendField = (el) => {
    const p = pending.get(el)
    if (!p) return
    clearTimeout(p.timer)
    pending.delete(el)
    send(p.id, 'field', { bundle: safeBundle(el), value: fieldValue(el) }, p.frame, p.at)
  }
  const flushFields = (id) => { for (const [el, p] of [...pending]) if (!id || p.id === id) sendField(el) }
  const onField = (e) => {
    const el = e.target
    if (!captureId || !(el instanceof Element) || !el.matches('input, textarea, select')) return
    const was = pending.get(el)
    if (was && was.id !== captureId) sendField(el)   // a change from the capture before stays there
    const p = pending.get(el) ?? { id: captureId, frame: getFrame(), at: now(), timer: 0 }
    p.at = now()
    clearTimeout(p.timer)
    p.timer = setTimeout(() => sendField(el), FIELD_IDLE_MS)
    pending.set(el, p)
  }
  onArmed(document, 'input', onField, true)
  onArmed(document, 'change', onField, true)
  onArmed(document, 'focusout', (e) => { if (e.target instanceof Element) sendField(e.target) }, true)

  // the laser on (spec 40 10.4): the shell's layer has the pointer and records its strokes - a hover pending from before
  // goes, and nothing here records a hover or a click until it is off
  let pointerLaser = false

  // ---- clicks: passive - the click still happens; never while a pick mode is on -----------------
  let lastClickAt = 0
  onArmed(window, 'click', (e) => {
    lastClickAt = Date.now()
    cancelHover()
    if (!captureId || window.__mvPick || pointerLaser) return
    const el = e.target instanceof Element ? e.target : null
    if (!el) return
    record('click', { bundle: safeBundle(el, { x: e.clientX, y: e.clientY }), point: { x: e.clientX, y: e.clientY } })
  }, { capture: true, passive: true })

  // ---- hovers: held still 0.8 s without a click, at most one per 2 s ----------------------------
  let hoverTimer = 0
  let hoverFrom = null
  let lastHoverAt = 0
  const cancelHover = () => { clearTimeout(hoverTimer); hoverTimer = 0; hoverFrom = null }
  onArmed(document, 'mousemove', (e) => {
    if (!captureId || window.__mvPick || pointerLaser) { cancelHover(); return }
    if (hoverFrom && Math.hypot(e.clientX - hoverFrom.x, e.clientY - hoverFrom.y) <= HOVER_SLOP) return
    cancelHover()
    hoverFrom = { x: e.clientX, y: e.clientY }
    const frame = getFrame()
    hoverTimer = setTimeout(() => {
      const from = hoverFrom
      hoverTimer = 0
      if (!captureId || !from || pointerLaser || Date.now() - lastHoverAt < HOVER_EVERY_MS || Date.now() - lastClickAt < HOVER_MS) return
      const el = document.elementFromPoint(from.x, from.y)
      if (!el || el === document.documentElement || el === document.body) return
      lastHoverAt = Date.now()
      record('hover', { bundle: safeBundle(el, from), point: from }, frame)
    }, HOVER_MS)
  }, true)
  onArmed(document, 'mousedown', cancelHover, true)
  onArmed(document, 'mouseleave', cancelHover)

  // ---- the final scroll ---------------------------------------------------------------------
  // the settle wait keeps the capture, frame, time and position it began with: `E` (or `S` -> `S`)
  // inside the wait sends it with the capture's flush, before `sh:capture-flushed` - never lost
  let scrollTimer = 0
  let pendingScroll = null
  const sendScroll = (id) => {
    if (!pendingScroll || (id && pendingScroll.id !== id)) return
    const p = pendingScroll
    pendingScroll = null
    clearTimeout(scrollTimer)
    send(p.id, 'scroll', { y: p.y }, p.frame, p.at)
  }
  onArmed(window, 'scroll', () => {
    if (!captureId) return
    clearTimeout(scrollTimer)
    pendingScroll = { id: captureId, frame: getFrame(), at: performance.timeOrigin + performance.now(), y: Math.round(window.scrollY) }
    scrollTimer = setTimeout(() => sendScroll(), SCROLL_SETTLE_MS)
  }, { capture: true, passive: true })

  // ---- the shell ------------------------------------------------------------------------------
  on(window, 'message', (e) => {
    if (!trusted(e)) return
    const m = e.data
    if (!m || typeof m !== 'object') return
    if (m.type === 'sh:laser') { pointerLaser = !!m.pointer; if (pointerLaser) cancelHover() }
    else if (m.type === 'sh:capture-hello' && typeof m.nonce === 'string') post({ type: 'sh:capture-hello', nonce: m.nonce, captureDoc })
    else if (m.type === 'sh:capture' && typeof m.id === 'string') {
      if (m.on) {
        arm()
        if (captureId && captureId !== m.id) { flushFields(captureId); sendScroll(captureId) }   // `S` -> `S`: the first keeps its own
        captureId = m.id
      } else {
        // `E`: what this capture holds goes first, then the last seq - the shell seals after
        flushFields(m.id)
        sendScroll(m.id)
        if (captureId === m.id) { captureId = null; cancelHover() }
        post({ type: 'sh:capture-flushed', id: m.id, captureDoc, seq })
      }
    }
    else if (m.type === 'sh:probe' && typeof m.req !== 'undefined' && Number.isFinite(m.x) && Number.isFinite(m.y)) {
      // what is at this point, as a canvas-mode click would have hit it - nothing is clicked
      const el = document.elementFromPoint(m.x, m.y)
      const hit = el && el !== document.documentElement ? el : null
      // a field there: the shell makes the frame interactive and puts the caret in it, so what you type
      // next is the field's - never a capture key
      post({ type: 'sh:probe', id: m.id, req: m.req, captureDoc, bundle: hit ? safeBundle(hit, { x: m.x, y: m.y }) : null, field: !!hit && inField(hit) })
    }
    else if (m.type === 'sh:focus-at' && Number.isFinite(m.x) && Number.isFinite(m.y)) {
      const el = document.elementFromPoint(m.x, m.y)
      // the field itself - for rich text, its editing host (a span inside it is not focusable)
      const f = el && (el.closest('input, textarea, select') ?? editingHost(el))
      if (f && typeof f.focus === 'function') {
        f.focus({ preventScroll: true })
        // the caret at the end of what is there, as a click at the end of the text would leave it
        try {
          if (typeof f.value === 'string' && typeof f.setSelectionRange === 'function') f.setSelectionRange(f.value.length, f.value.length)
          else if (f.isContentEditable) { const r = document.createRange(); r.selectNodeContents(f); r.collapse(false); const sel = getSelection(); sel?.removeAllRanges(); sel?.addRange(r) }
        } catch { /* a type without a selection (email, number) */ }
      }
    }
  })

  return {
    /** A laser click: inside a capture it is the capture's pick (true); outside, inspect copies the path. */
    pick(el, e) {
      if (!captureId) return false
      record('pick', { bundle: safeBundle(el, { x: e.clientX, y: e.clientY }), point: { x: e.clientX, y: e.clientY } })
      return true
    },
    /** The stage moved to another screen. */
    screen(to) { record('screen', { to }, to) },
    dispose() {
      removers.forEach((f) => f())
      for (const p of pending.values()) clearTimeout(p.timer)
      pending.clear(); cancelHover(); clearTimeout(scrollTimer)
    },
  }
}
