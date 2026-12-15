/**
 * The laser (spec 40 sections 4 and 6, 10.1-10.4): the red pointer that looks and fades exactly like Excalidraw's, on
 * L in every mode - the canvas, play, slides, a drawing opened in play and a published canvas (it needs no source, so
 * nothing gates it) - and on K inside a drawing being edited, where L is Excalidraw's line. Not the Target: `useStore`'s
 * `laser` is the Target's plumbing name (spec 40 section 1); this one is `useLaser`'s `on`.
 *
 * One state for the shell: the toolbar button, L, K, the drawing bar's Laser pointer row and the Mac app's View menu
 * item (`Laser (L)`) all drive it. The Target, comment mode and the laser are exclusive: turning one on turns the
 * others off.
 *
 * L is a press/release state machine (10.1, 10.18):
 *   - L down (never a repeat), the laser off: it turns on, and the press is held - its time and the mode it replaced
 *     (the Target or comment mode) noted.
 *   - L up: a press during which a stroke was drawn turns the laser off again and restores the mode it replaced
 *     (spring-loaded, like holding Space to pan); a press with no stroke leaves it on - a toggle (a tap, under 250 ms,
 *     is the usual one).
 *   - L down while the laser is on (not from a hold) turns it off.
 *   - Window blur, `visibilitychange` and `pointercancel` release a hold: the laser turns off. A release is honoured
 *     whatever the ownership or focus became (the frames latch the press until its keyup), with no time limit; the
 *     frame that took the press losing the keyboard first (the focus moved to another frame, its page went away) is
 *     the blur of that hold - it says so (`sh:keyup { cancel: true }`), and the laser turns off.
 *   - The Mac app's View menu toggles directly (its replayed key carries `menu: true`), and so do K, the button and the
 *     drawing bar's row.
 *
 * Turning it on also tells every frame (`sh:laser { pointer: true }`, beside the Target's own fields): trail.js then
 * records no hover or click (10.4) - the frames do not see the pointer anyway, the layer has it.
 */
import { create } from 'zustand'
import { useStore } from './store.ts'
import { useComments } from './comments-store.ts'
import { cmd, endAfterFrames, type CmdHandle, type CmdOpts } from './commands.ts'
import { finishStroke, onStroke, onStrokeStart, type LaserStroke, type StrokeStart } from './laser-strokes.ts'
import { shownPage } from './page-shown.ts'

export const useLaser = create<{ on: boolean }>(() => ({ on: false }))
export const laserOn = (): boolean => useLaser.getState().on

type Replaced = { kind: 'target'; inspect: boolean } | { kind: 'comments' } | null
/** L held: since when, what it replaced, whether a stroke was drawn during it. Only the stroke decides the release (10.1
 *  "a press shorter than 250 ms with no stroke stays on", "a press that drew a stroke turns the laser off"): a long
 *  press with nothing drawn stays on too - a slow tap, never a lost toggle. */
let hold: { t0: number; replaced: Replaced; stroked: boolean } | null = null

/** What the laser replaces when it turns on: the Target (pointer or inspect) or comment mode. */
function replacedNow(): Replaced {
  const s = useStore.getState()
  if (s.laser) return { kind: 'target', inspect: s.laserInspect }
  if (useComments.getState().commentMode) return { kind: 'comments' }
  return null
}

/** On or off, with the exclusions: the Target and comment mode go off when the laser comes on. */
function setOn(on: boolean): void {
  if (on === laserOn()) return
  if (on) {
    const s = useStore.getState()
    if (s.laser) s.setLaser(false)
    const c = useComments.getState()
    if (c.commentMode) c.setMode(false)
  } else finishStroke()
  useLaser.setState({ on })
}

function restore(r: Replaced): void {
  if (!r) return
  if (r.kind === 'target') useStore.getState().setLaser(true, r.inspect)
  else useComments.getState().setMode(true)
}

/** The toolbar button, K, the drawing bar's row: on, or off - never a hold. */
export function toggleLaser(how: CmdOpts): void {
  const h = cmd('laser-pen', how)
  hold = null
  setOn(!laserOn())
  endAfterFrames(h)
}

/** Esc: turn it off (comments close first - the caller asks them). True when it was on. */
export function laserOffBy(h: CmdHandle): boolean {
  if (!laserOn()) return false
  h.step('laser-pen-off')
  hold = null
  setOn(false)
  return true
}

/** Off, quietly (the Target or comment mode came on; a surface the laser does not live on). */
export function laserOff(): void { hold = null; setOn(false) }

/** L pressed (10.1). `repeat`: the key's auto-repeat - ignored. `menu`: the Mac app's View menu - a direct toggle. */
export function laserKeyDown(k: { repeat?: boolean; menu?: boolean }, how: CmdOpts): void {
  if (k.repeat) return
  if (k.menu) { toggleLaser(how); return }
  const h = cmd('laser-pen', how)
  if (!laserOn()) {
    const replaced = replacedNow()
    setOn(true)
    hold = { t0: performance.now(), replaced, stroked: false }
  } else { hold = null; setOn(false) }
  endAfterFrames(h)
}

/** L released (from the shell's window, a frame's or the stage's `sh:keyup`). */
export function laserKeyUp(how: CmdOpts): void {
  const was = hold
  if (!was) return
  hold = null
  if (!was.stroked) return            // a tap, or a press with nothing drawn: it stays on
  const h = cmd('laser-pen', how)
  setOn(false)
  restore(was.replaced)
  endAfterFrames(h)
}

/** A hold lost its release (blur, the page hidden, the pointer cancelled): the laser turns off. */
export function laserCancelHold(): void {
  if (!hold) return
  hold = null
  setOn(false)
}

/** The layer: a stroke began - while L is held, the release turns the laser off again. */
export function laserStroked(): void { if (hold) hold.stroked = true }

/** Is L held now (a test reads it)? */
export const laserHeld = (): boolean => !!hold

/** The plain-L test every key path uses: L with no modifier. */
export const isLaserKey = (k: { key?: string; code?: string; shift?: boolean; alt?: boolean; meta?: boolean; ctrl?: boolean }) =>
  !k.shift && !k.alt && !k.meta && !k.ctrl && (k.key === 'l' || (k.key === undefined && k.code === 'KeyL'))

// ---- the frames ---------------------------------------------------------------------------------------------------

/** Every same-origin frame of the shell: the canvas's nodes, play's stage, a drawing in play. */
function broadcast(): void {
  const s = useStore.getState()
  const msg = { type: 'sh:laser', on: s.laser, inspect: s.laserInspect, pointer: laserOn() }
  for (const f of document.querySelectorAll('iframe')) { try { f.contentWindow?.postMessage(msg, location.origin) } catch { /* gone */ } }
}

if (typeof window !== 'undefined') {
  // the exclusions, the other way: the Target or comment mode coming on turns the laser off
  useStore.subscribe((s, p) => { if (s.laser && !p.laser && laserOn()) laserOff() })
  useComments.subscribe((s, p) => { if (s.commentMode && !p.commentMode && laserOn()) laserOff() })
  useLaser.subscribe((s, p) => {
    if (s.on === p.on) return
    document.body.classList.toggle('sh-laser-pen', s.on)
    broadcast()
  })
  // the release, from the shell's own window and from frames (`sh:keyup`, latched there - keys.js, the stage)
  addEventListener('keyup', (e) => { if (e.code === 'KeyL' || e.key === 'l' || e.key === 'L') laserKeyUp({ via: 'key', in: 'shell', keys: 'l' }) }, true)
  addEventListener('message', (e) => {
    if (e.origin && e.origin !== location.origin) return
    const d = e.data
    if (!d || d.type !== 'sh:keyup' || !(d.code === 'KeyL' || d.key === 'l')) return
    // the frame that took the press lost the keyboard before its release (blur, pagehide): the hold is lost with it
    if (d.cancel === true) laserCancelHold()
    else laserKeyUp({ via: 'key', in: e.source && useStore.getState().play ? 'stage' : 'frame', keys: 'l' })
  })
  addEventListener('blur', laserCancelHold)
  shownPage.addEventListener('visibilitychange', () => { if (shownPage.visibilityState === 'hidden') laserCancelHold() })
  // dev only, for tests: the state, the hold, and the strokes handed out (laser-strokes.ts)
  if (import.meta.env?.DEV) {
    const strokes: LaserStroke[] = [], started: StrokeStart[] = []
    onStroke((st) => { strokes.push(st) })
    onStrokeStart((st) => { started.push(st) })
    ;(window as unknown as { __mvLaser: unknown }).__mvLaser = { store: useLaser, held: laserHeld, strokes, started }
  }
}
