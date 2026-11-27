// The one key guard (spec 27, "The keys, everywhere") - shared by canvas frames (bridge.js), the
// play stage (stage/main.tsx) and the shell's own play handler (Play.tsx).
//
// A key typed into a field is the field's: never from an input, textarea, select, contenteditable
// element, or an IME composition. The shell mirrors which keys it owns right now into every frame
// (`sh:keys { owned }`); a frame consumes an owned key itself - preventDefault() before the browser
// presses a focused button on Enter, and no handler of the frame sees it - and forwards it up as
// `sh:key { key, shift, alt, meta, ctrl, code, repeat }`, and its release as `sh:keyup { key, code }` (spec 40 10.1: the
// laser's hold ends on it) - or, when this frame loses the keyboard (blur, pagehide) with the press still down, as
// `sh:keyup { key, code, cancel: true }`. A key not owned behaves as it always did.
//
// A frame may yield its own letters (spec 40 10.2): while `window.__mvYieldLetters()` answers true - a drawing being
// edited, whose plain letters are Excalidraw's tools - an owned plain letter is not taken unless it is in `on`, the
// letters of the shell modes on right now (`sh:keys { owned, on }`: 't' while the Target is on). Esc and every key
// with a modifier are taken as before.
//
// Key descriptors: `[Ctrl+][Meta+][Alt+][Shift+]key`, a single character lowercased ('e', 's'),
// any other key by its DOM name ('Enter', 'Escape', 'ArrowLeft', 'Backspace'):
// 'Shift+Enter', 'Meta+Enter', 'Alt+ArrowLeft'. 'Shift+s' is not 's'.

const FIELD = 'input, textarea, select, [contenteditable]:not([contenteditable="false"])'

/** Is this event's target a field, or inside one (a contenteditable region counts)? */
export const inField = (t) => t instanceof Element && (t.isContentEditable || !!t.closest(FIELD))

/** Mid-composition (an IME is building a character): every key is the composition's. */
export const composing = (e) => !!e.isComposing || e.keyCode === 229

/** May a shortcut take this key at all? Not from a field, not mid-composition. */
export const keyAllowed = (e) => !composing(e) && !inField(e.target)

/** A key's name: a single character lowercased, else its name - and with Alt, a letter named by the key pressed
 *  (Option on a Mac types a symbol: ⌥T is "†"). */
export const keyName = (e) => (e.altKey && /^Key[A-Z]$/.test(e.code ?? '') ? e.code.slice(3).toLowerCase() : e.key && e.key.length === 1 ? e.key.toLowerCase() : e.key)

/** The descriptor `sh:keys` speaks. */
export function keyDescriptor(e) {
  const k = keyName(e)
  return [e.ctrlKey && 'Ctrl', e.metaKey && 'Meta', e.altKey && 'Alt', e.shiftKey && 'Shift', k].filter(Boolean).join('+')
}

/** Listen for `sh:keys` from the shell and consume + forward the keys it owns. Installs a
 *  capture-phase keydown on the window - ahead of every handler the frame has - and returns
 *  { owns(e), dispose() }. `trusted(e)` checks a message really is the shell's. */
export function createKeys({ post, trusted }) {
  let owned = new Set()
  let on = new Set()
  const onMessage = (e) => {
    if (!trusted(e)) return
    const m = e.data
    if (m && m.type === 'sh:keys' && Array.isArray(m.owned)) {
      owned = new Set(m.owned.filter((k) => typeof k === 'string'))
      on = new Set(Array.isArray(m.on) ? m.on.filter((k) => typeof k === 'string') : [])
    }
  }
  // ⌘K / Ctrl+K (search, spec 35) reaches the shell from a field too - as in every app; never mid-composition
  const always = (e) => (e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && keyName(e) === 'k' && !composing(e)
  /** A plain letter this frame keeps for itself right now (a drawing being edited), unless its mode is on. */
  const yields = (d) => /^[a-z]$/.test(d) && !on.has(d) && typeof window.__mvYieldLetters === 'function' && !!window.__mvYieldLetters()
  const owns = (e) => {
    if (owned.size === 0) return false
    const d = keyDescriptor(e)
    return owned.has(d) && (keyAllowed(e) || always(e)) && !yields(d)
  }
  // a press forwarded here keeps a latch until its keyup (spec 40 10.18): the release goes up as `sh:keyup` whatever the
  // ownership or the focus became meanwhile - the laser's hold (L held while drawing) ends on it
  const latched = new Set()
  const onKey = (e) => {
    if (!owns(e)) return
    e.preventDefault()
    e.stopImmediatePropagation()
    const key = keyName(e)
    if (e.code) latched.add(e.code)
    post({ type: 'sh:key', key, code: e.code, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey, repeat: !!e.repeat })
  }
  const onUp = (e) => {
    if (!e.code || !latched.has(e.code)) return
    latched.delete(e.code)
    post({ type: 'sh:keyup', key: keyName(e), code: e.code })
  }
  // this frame loses the keyboard with a press still down (the focus moved to another frame, the page went away): its
  // keyup will land elsewhere, or nowhere, so the press is let go of here - `cancel: true` (a hold lost with its focus,
  // as a window blur loses one in the shell: the laser turns off)
  const onBlur = () => {
    for (const code of latched) post({ type: 'sh:keyup', key: code === 'Space' ? ' ' : /^Key[A-Z]$/.test(code) ? code.slice(3).toLowerCase() : code, code, cancel: true })
    latched.clear()
  }
  window.addEventListener('message', onMessage)
  window.addEventListener('keydown', onKey, true)
  window.addEventListener('keyup', onUp, true)
  window.addEventListener('blur', onBlur)
  window.addEventListener('pagehide', onBlur)
  return {
    owns,
    dispose() {
      onBlur()
      window.removeEventListener('message', onMessage); window.removeEventListener('keydown', onKey, true); window.removeEventListener('keyup', onUp, true)
      window.removeEventListener('blur', onBlur); window.removeEventListener('pagehide', onBlur)
    },
  }
}
