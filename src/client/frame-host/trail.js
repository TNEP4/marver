// The capture recorder (spec 27, "One recorder, one clock") - one small module shared by canvas
// frames (bridge.js) and the play stage (stage/main.tsx). It does nothing while no capture is open.
//
//   shell -> frame : sh:capture { id, on } · sh:capture-hello { nonce } · sh:probe { id, req, x, y }
//                    sh:focus-at { x, y } · sh:laser { pointer } (the laser is on: no hover, no click - spec 40 10.4)
//                    sh:probe-path { id, requestId, key, doc, showing, seq, points, lens?, space? } (what a laser stroke went over -
//                    spec 40 10.10, probe-dom.js; a drawing answers through its provider)
//   frame -> shell : sh:capture-hello { nonce, captureDoc } · sh:probe { id, req, captureDoc, bundle, field }
//                    sh:trail { id, captureDoc, frame, seq, at, event, mode, ...payload }
//                    sh:capture-flushed { id, captureDoc, seq }
//                    sh:probe-path-reply { id, requestId, key, captureDoc, doc, showing, seq, frame, hits, scrollX, scrollY, style?,
//                    scene?, closed } (the request's identity echoed - the shell drops a reply that no longer matches; a
//                    crossed hit's `along` is where the stroke first met it, a fractional index into the points asked)
//
// On a drawing (spec 40 section 7) a click, a hover, a probe and a Target pick ask the drawing first
// (`window.__mvAnchorProvider`): the bundle names the element (`draw: { id, type, label, rev }`, the paper's scene point
// on the paper) beside its tag, as a pick on a code frame names its source line.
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
import { probeDom } from './probe-dom.js'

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
 *   createRecorder({ post, getFrame, mode, trusted, showing? })
 *     post(msg)      send to the shell
 *     getFrame()     the frame showing now (static on canvas, the current screen in play)
 *     mode           'interact' (a canvas frame - the shell's overlay keeps canvas-mode clicks, so a
 *                    click that reaches the frame is interact) or 'play' (the stage)
 *     trusted(e)     is this message the shell's?
 *     showing()      the stage's showing sequence (stage/main.tsx `__mvStage.seq`), echoed in a path probe's reply
 *   returns { pick(el, e, draw?) -> boolean, screen(to), dispose() }
 */

/** The drawing's provider, when this document is a drawing that is ready (the draw host installs it). */
const drawing = () => {
  const p = typeof window !== 'undefined' ? window.__mvAnchorProvider : null
  return p && (typeof p.ready !== 'function' || p.ready()) ? p : null
}
/** A drawing's element under a point as a bundle (spec 40 section 7): its tag and words for the reader, `draw` for the
 *  agent - the comment anchor's own lookup (anchorFor: no outline, no lock), so ids follow the drawing's rules. Null off a
 *  drawing (and for an element whose id a comment could not take: the DOM bundle stands). */
function drawBundle(x, y) {
  const P = drawing()
  if (!P || typeof P.anchorFor !== 'function') return null
  let a = null
  try { a = P.anchorFor(x, y) } catch { a = null }
  const d = a?.el?.draw
  if (!d) return null
  // a shape's words are its bound text element (its containerId the shape's id): its id goes along, `labelId`
  let lid = null
  if (!d.at && typeof P.labelIdOf === 'function') { try { lid = P.labelIdOf(d.id) } catch { lid = null } }
  const draw = d.at
    ? { type: 'paper', x: Math.round(d.at.x), y: Math.round(d.at.y), ...(Number.isInteger(d.rev) ? { rev: d.rev } : {}) }
    : { id: d.id, type: d.type, ...(d.label ? { label: d.label } : {}), ...(typeof lid === 'string' && lid ? { labelId: lid } : {}), ...(Number.isInteger(d.rev) ? { rev: d.rev } : {}) }
  return { el: { semantics: { tag: a.el.semantics?.tag ?? `excalidraw:${draw.type}`, ...(a.el.semantics?.quote ? { quote: a.el.semantics.quote } : {}) } }, draw,
    ...(a.rect ? { rect: a.rect } : {}), ...(a.pos ? { pos: a.pos } : {}) }
}
/** What is under a point, as a capture records it: the drawing's element first, else the DOM element through safeBundle. */
const bundleAt = (el, x, y) => drawBundle(x, y) ?? (el ? safeBundle(el, { x, y }) : null)
/** One per document load (spec 27): a recorder created again in the same document keeps it, so the
 *  shell's binding to this document holds. */
const captureDoc = nonce()

export function createRecorder({ post, getFrame, mode, trusted, showing }) {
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
    record('click', { bundle: bundleAt(el, e.clientX, e.clientY), point: { x: e.clientX, y: e.clientY } })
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
      const draw = drawBundle(from.x, from.y)
      if (!draw && (!el || el === document.documentElement || el === document.body)) return
      lastHoverAt = Date.now()
      record('hover', { bundle: draw ?? safeBundle(el, from), point: from }, frame)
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
      // a drawing names its element (spec 40 section 7) - and has no field to type in
      const draw = drawBundle(m.x, m.y)
      // a field there: the shell makes the frame interactive and puts the caret in it, so what you type
      // next is the field's - never a capture key
      post({ type: 'sh:probe', id: m.id, req: m.req, captureDoc, bundle: draw ?? (hit ? safeBundle(hit, { x: m.x, y: m.y }) : null), field: !draw && !!hit && inField(hit) })
    }
    else if (m.type === 'sh:probe-path' && typeof m.requestId === 'string' && Array.isArray(m.points)) {
      // what a laser stroke went over here (spec 40 10.10): one batched lookup - on a drawing its provider's, exact from
      // the element boxes (scene points back, 10.18), else the DOM's (probe-dom.js). The request's identity is echoed
      // whole, with this document's and the showing's, so the shell drops an answer that no longer matches
      // its points: the frame's viewport px - or as the shell kept them at each pointer event (code review r2 #5): `doc`
      // px (placed by the scroll now) or a drawing's `scene` units (placed by its camera now); `lens`: its runs, each a
      // visit of its own (r2 #4)
      const points = m.points.slice(0, 64)
      const lens = Array.isArray(m.lens) ? m.lens : undefined
      const sx = window.scrollX || 0, sy = window.scrollY
      const view = m.space === 'doc' ? points.map((p) => (Array.isArray(p) ? [p[0] - sx, p[1] - sy, p[2]] : p)) : points
      const P = drawing()
      let out = { hits: [], closed: false }
      try {
        if (P && typeof P.probePath === 'function') {
          const r = m.space === 'scene' ? P.probePath(points, { scene: true, lens }) : P.probePath(view, { lens })
          if (r) out = { hits: (r.hits ?? []).slice(0, 4).map((h) => ({ rel: h.rel, cover: h.cover, ms: h.ms, draw: h.draw, ...(Number.isFinite(h.along) ? { along: h.along } : {}) })), closed: !!r.closed, scene: r.scene }
        } else if (m.space !== 'scene') out = probeDom(view, document, window, lens)
      } catch { /* answered with nothing: the shell records the stroke without what it went over */ }
      post({ type: 'sh:probe-path-reply', id: m.id, requestId: m.requestId, key: m.key, doc: m.doc, seq: m.seq, captureDoc, frame: getFrame(),
        ...(typeof showing === 'function' ? { showing: showing() } : {}), scrollX: Math.round(sx), scrollY: Math.round(sy), ...out })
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
    /** A Target click: inside a capture it is the capture's pick (true); outside, inspect copies the path. On a drawing
     *  `draw` is the element the drawing named (spec 40 section 7): the pick records it, with its revision. */
    pick(el, e, draw) {
      if (!captureId) return false
      // the element is the one the click named (inspect's describeAt): a lookup here only adds its box, revision and
      // words when it finds that same element - never another one (a pointer that moved meanwhile)
      let named = null
      if (draw) {
        const near = drawBundle(e.clientX, e.clientY)
        const same = near && (draw.id ? near.draw.id === draw.id : near.draw.type === 'paper' && draw.type === 'paper')
        // the revision is the drawing's, whichever element the lookup found
        const rev = Number.isInteger(near?.draw?.rev) ? { rev: near.draw.rev } : {}
        named = same ? near : { el: { semantics: { tag: `excalidraw:${draw.type}`, ...(draw.label ? { quote: draw.label } : {}) } },
          draw: draw.id ? { id: draw.id, type: draw.type, ...(draw.label ? { label: draw.label } : {}), ...(typeof draw.labelId === 'string' && draw.labelId ? { labelId: draw.labelId } : {}), ...rev } : { type: 'paper', x: Math.round(draw.x), y: Math.round(draw.y), ...rev } }
      }
      record('pick', { bundle: named ?? safeBundle(el, { x: e.clientX, y: e.clientY }), point: { x: e.clientX, y: e.clientY } })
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
