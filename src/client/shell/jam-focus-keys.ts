/**
 * Focus review's keys (spec 41 section 4): one row, placed first in `jamKey`'s rows (jam-keys.ts) - the review row is off
 * while focus review is open, so one press never decides two reviews. Window keys and keys forwarded from frames and the
 * stage reach it the same way. While focus review is open it is the one keyboard owner: a key it has no use for is taken
 * and does nothing, so no canvas shortcut acts behind the black (Tab and ⌘/Ctrl keys pass).
 *
 * Also what the overlay and its row share (`useFocusUi`): the All frames sheet, the ⋯ menu, the Space hold - and the
 * moves both run (`focusMoves`), so a click and a key are one path.
 */
import { create } from 'zustand'
import { cmd, type CmdOpts } from './commands.ts'
import { decideAndNext, giveFeedback, openThread, shownLane, sync, toPage, viewOnCanvas, type Row } from './jam-keys.ts'
import { useJamUi } from './jam-state.ts'
import { useJamQueue, type JamCard } from './jam-queue.ts'
import { useJamCapture } from './jam-capture.ts'
import { useStore } from './store.ts'
import { nextInRound, pagesOf, type Page } from './review-sequence.ts'

type Ui = ReturnType<typeof useJamUi.getState>

interface FocusUi {
  /** the All frames sheet (G, the count button) */
  frames: boolean
  /** the ⋯ menu */
  menu: boolean
  /** Space held: every After shows its Before */
  hold: boolean
  set(p: Partial<Pick<FocusUi, 'frames' | 'menu' | 'hold'>>): void
}
/** Focus review's own state - what only the overlay and its row read. Reset whenever focus review opens or closes. */
export const useFocusUi = create<FocusUi>((set) => ({ frames: false, menu: false, hold: false, set: (p) => set(p) }))
if (typeof window !== 'undefined') {
  useJamUi.subscribe((s, p) => { if (s.focus !== p.focus) useFocusUi.setState({ frames: false, menu: false, hold: false }) })
  if ((import.meta as { env?: { DEV?: boolean } }).env?.DEV) (window as unknown as { __mvFocusUi: unknown }).__mvFocusUi = useFocusUi
}

/** The review on screen in focus review: the panel's card while it is in review (none: All reviewed). */
export function focusCard(ui: Pick<Ui, 'panel'> = useJamUi.getState()): JamCard | undefined {
  if (ui.panel?.kind !== 'review') return undefined
  const c = useJamQueue.getState().cards?.find((x) => x.id === ui.panel!.id)
  return c && c.state === 'review' ? c : undefined
}

/** Whether a frame is on the canvas now (its page says "Not on the canvas now" otherwise). */
export const onCanvas = (frame: string): boolean => {
  const m = useStore.getState().manifest
  return !m || m.frames.some((f) => f.id === frame)
}

/** The card's pages, as the card shows them (review-sequence.ts). */
export const focusPages = (c: JamCard | undefined): Page[] => (c ? pagesOf(c, c.shots, onCanvas) : [])

/** The frame on screen: the page's, or none on page 0 (and on a reply-only review). */
export function focusFrame(c: JamCard | undefined, page: number): string | null {
  const p = focusPages(c)[page]
  return p && p !== 'answer' ? p.frame : null
}

/** The reviews as the lane shows them (the round walks them). */
const reviews = () => shownLane(useJamQueue.getState().cards, useJamQueue.getState().run, useJamCapture.getState().resuming).filter((c) => c.state === 'review')

// ---- focus review's moves: the buttons' and the keys' one path, each recording its command ----------------------

/** Approve all changes (⏎) or Keep for later (→): the decision, then the next undecided review in focus review */
export function focusDecide(verdict: 'good' | 'later', o: CmdOpts): void {
  const c = focusCard()
  if (!c) { cmd(verdict === 'good' ? 'jam-good' : 'jam-later', o).noop('busy'); return }
  void decideAndNext(c.id, verdict, o)
}
/** Quick fix (⇧⏎): back to the card, its composer open on this frame */
export function focusQuickFix(o: CmdOpts): void {
  const h = cmd('jam-more', o)
  if (!focusCard()) { h.fail('refused'); return }
  sync(h, () => { const ui = useJamUi.getState(); ui.setFocus(false); ui.setMoreOpen(true) })
}
/** Give feedback (S): the run on the canvas, a capture linked to it (jam-keys.ts) */
export function focusFeedback(o: CmdOpts): void {
  const c = focusCard()
  if (!c) { cmd('jam-give-feedback', o).fail('refused'); return }
  void giveFeedback(c.id, o)
}
/** View on canvas (V): focus review closes, the run's frames on the canvas, this one selected */
export function focusView(o: CmdOpts): void {
  const c = focusCard()
  if (!c) { cmd('jam-view', o).fail('refused'); return }
  viewOnCanvas(c.id, focusFrame(c, useJamUi.getState().page), o)
}
/** ← the previous undecided review, in focus review */
export function focusPrevious(o: CmdOpts): void {
  const h = cmd('jam-back', o)
  const ui = useJamUi.getState(), c = focusCard()
  const n = c ? nextInRound(reviews(), ui.round, c.id, -1) : null
  if (!n) { h.noop('end'); return }
  sync(h, () => ui.open({ kind: 'review', id: n.id }))
}
/** a page: ⌥← ⌥→ ↑ ↓, a filmstrip tile, a thumbnail, a frame in All frames (which then closes) */
export function focusPage(i: number, o: CmdOpts): void {
  const n = focusPages(focusCard()).length
  useFocusUi.getState().set({ frames: false })
  toPage(i, n, o)
}
export function focusStep(d: 1 | -1, o: CmdOpts): void { focusPage(useJamUi.getState().page + d, o) }
/** B: Both, Before, After - on a frame page with a Before (page 0 and a new frame have nothing to switch) */
export function focusFlip(o: CmdOpts): void {
  const h = cmd('jam-before-after', o)
  const ui = useJamUi.getState()
  const p = focusPages(focusCard())[ui.page]
  if (!p || p === 'answer' || p.new) { h.fail('refused'); return }
  sync(h, () => ui.flip())
}
/** one of Both, Before, After clicked */
export function focusSetView(v: Ui['view'], o: CmdOpts): void {
  const h = cmd('jam-before-after', { ...o, arg: v })
  sync(h, () => useJamUi.getState().setView(v))
}
/** Space held: the Befores in place of the Afters, until it is let go (jam-focus.tsx ends it) */
export function focusHold(o: CmdOpts): void {
  const f = useFocusUi.getState()
  if (f.hold || !focusCard()) return
  sync(cmd('jam-before-after', { ...o, arg: 'hold' }), () => f.set({ hold: true }))
}
/** G, the count button: All frames opened or closed */
export function focusFrames(on: boolean, o: CmdOpts): void {
  sync(cmd('jam-frames', { ...o, arg: on ? 'open' : 'close' }), () => useFocusUi.getState().set({ frames: on, menu: false }))
}
export function focusMenu(on: boolean, o: CmdOpts): void {
  sync(cmd('jam-menu', { ...o, arg: on ? 'open' : 'close' }), () => useFocusUi.getState().set({ menu: on }))
}
/** F, Esc, ×, Back to the card: the card, on the page you were on; after All reviewed, the canvas */
export function focusClose(o: CmdOpts): void {
  sync(cmd('jam-focus-close', o), () => useJamUi.getState().setFocus(false))
}
/** ⋯ Show capture: back to the card, its capture's read-back in place of the pages */
export function focusShowCapture(o: CmdOpts): void {
  sync(cmd('jam-pane', { ...o, arg: 'capture' }), () => { const ui = useJamUi.getState(); useFocusUi.getState().set({ menu: false }); ui.setPane('capture'); ui.setFocus(false) })
}
/** ⋯ Open thread: the canvas, the review folded to its head, the run's thread open */
export function focusThread(o: CmdOpts): void {
  const h = cmd('jam-thread', o)
  const c = focusCard()
  if (!c?.thread) { h.fail('refused'); return }
  const ui = useJamUi.getState()
  useFocusUi.getState().set({ menu: false })
  ui.setFold('head', 'focus')
  ui.setFocus(false)
  void openThread(c).then((ok) => { if (ok) h.done(); else h.fail('refused') })
}

/** Keys with no use in focus review are taken and do nothing (never a canvas shortcut behind it) - but Tab moves
 *  between the overlay's buttons, and ⌘ / Ctrl keys stay the browser's and the app's. */
const passes = (d: string) => d === 'Tab' || d === 'Shift+Tab' || d.startsWith('Ctrl+') || d.startsWith('Meta+')
const swallow = (keys: Record<string, (o: CmdOpts) => void>): Record<string, (o: CmdOpts) => void> =>
  new Proxy(keys, { get: (t, d) => (typeof d === 'string' && !(d in t) && !passes(d) ? () => {} : t[d as string]) })

/** The focus row: on while focus review is open. */
export function focusRow(ui: Ui): Row {
  const f = useFocusUi.getState()
  const card = focusCard(ui)
  // the sheet or the menu open: Esc closes that first
  const escape = (o: CmdOpts) => (f.menu ? focusMenu(false, o) : f.frames ? focusFrames(false, o) : focusClose(o))
  // All reviewed (no review left): Esc to the canvas, nothing else
  if (!card) return { on: () => ui.focus, keys: swallow({ Escape: escape, f: (o) => focusClose(o) }) }
  return {
    on: () => ui.focus,
    keys: swallow({
      Enter: (o) => focusDecide('good', o),
      'Shift+Enter': (o) => focusQuickFix(o),
      ArrowRight: (o) => focusDecide('later', o),
      ArrowLeft: (o) => focusPrevious(o),
      ArrowDown: (o) => focusStep(1, o),
      ArrowUp: (o) => focusStep(-1, o),
      'Alt+ArrowRight': (o) => focusStep(1, o),
      'Alt+ArrowLeft': (o) => focusStep(-1, o),
      b: (o) => focusFlip(o),
      ' ': (o) => focusHold(o),
      g: (o) => focusFrames(!f.frames, o),
      v: (o) => focusView(o),
      s: (o) => focusFeedback(o),
      f: (o) => focusClose(o),
      Escape: escape,
    }),
  }
}
