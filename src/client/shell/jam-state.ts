/**
 * Where Jam's surfaces stand in the shell (spec 27): the one focus panel (a capture's detail, a
 * review, a wrap-up, a thread), the lane's selection and its keyboard (`Q`), the review's picture view.
 */
import { create } from 'zustand'
import { cmd, type CmdHandle, type CmdOpts } from './commands.ts'

/** The focus panel. `thread` (spec 28 A4.6 #30, r1 #3): a thread no frame on its board can show - frameless, its
 *  frame gone, resolved - opened where it can be read and answered; `id` is the thread's, on `board`. */
export type Panel = { kind: 'capture' | 'review' | 'wrapup'; id: string } | { kind: 'thread'; id: string; board: string } | null

interface JamUi {
  panel: Panel
  /** the tile that opened the panel (or Q's focus) wears the accent ring */
  selected: string | null
  /** the lane has the keyboard (Q) */
  laneKeys: boolean
  /** the review: Both (before and after at once - 0.26.1) | Before | After, the frame tab, the More work composer */
  view: 'both' | 'before' | 'after'
  /** the review's page (spec 41: page 0 the answer when 2 or more frames changed, then a page per changed frame) */
  page: number
  /** @deprecated `page`'s old name, kept equal to it until its readers move (package B) */
  tab: number
  moreOpen: boolean
  /** the frames whose page was shown, per card (the name popover's and the filmstrip's ticks) */
  seen: Record<string, string[]>
  /** the card shows its pages, or the capture's read-back (⋯ Show capture) */
  pane: 'review' | 'capture'
  /** focus review is open (spec 41 section 4) */
  focus: boolean
  /** the review folded to its head (View, Give feedback, Open thread - spec 41 section 5) */
  fold: null | 'head'
  /** where the fold came from: Back to review returns there */
  foldFrom: 'card' | 'focus'
  /** the review's ⋯ menu is open */
  menu: boolean
  /** the frame name popover is open */
  pop: boolean
  /** the review round (spec 41 section 3): the decisions recorded since a review opened, keyed by card + batch */
  round: { items: { card: string; batch: string; verdict: 'good' | 'later' | 'more' | 'feedback' }[] } | null
  /** the card whose decision is in flight - one at a time */
  deciding: string | null
  /** the run whose Give feedback is in flight (its capture not recording yet): the folded head's Capture feedback is off */
  feedback: string | null
  /** bumps when the lane should come back to its right end (a new capture or draft) */
  followEnd: number
  /** the lane's done tiles shown (the Done group opened) - folded into one tile by default (0.26.1) */
  doneOpen: boolean
  /** folding hands a selected done tile's selection to the group (`doneIds`: the tiles it folds) */
  setDoneOpen(open: boolean, doneIds?: string[]): void
  /** the session's sheets (Part 5): the start sheet (J at rest), the wrap-up (J in a session) - or
   *  'wrap-pending': J pressed while a capture recorded, the wrap-up waits for its read-back to close */
  sheet: 'start' | 'wrap' | 'wrap-pending' | null
  setSheet(s: JamUi['sheet']): void
  open(panel: Panel): void
  close(): void
  setLaneKeys(on: boolean): void
  select(id: string | null): void
  flip(): void
  /** a choice in the review's switch: Both, Before or After */
  setView(view: JamUi['view']): void
  setTab(i: number): void
  setPage(i: number): void
  setMoreOpen(on: boolean): void
  setSeen(card: string, frames: string[]): void
  setPane(pane: JamUi['pane']): void
  setFocus(on: boolean): void
  setFold(fold: JamUi['fold'], from?: JamUi['foldFrom']): void
  setMenu(on: boolean): void
  setPop(on: boolean): void
  setRound(round: JamUi['round']): void
  setDeciding(card: string | null): void
  follow(): void
  /** a card's status icon asked to open its popover once (A4.6 #30): the first `TagStatus` drawing that card takes it */
  statusFor: { card: string; n: number } | null
  askStatus(card: string | null): void
  /** the status icon of the request `n` opened: it is taken */
  tookStatus(n: number): void
}

let asked = 0
export const useJamUi = create<JamUi>((set, get) => ({
  panel: null, selected: null, laneKeys: false, view: 'both', page: 0, tab: 0, moreOpen: false, followEnd: 0, sheet: null, doneOpen: false, statusFor: null,
  seen: {}, pane: 'review', focus: false, fold: null, foldFrom: 'card', menu: false, pop: false, round: null, deciding: null, feedback: null,
  askStatus(card) { set({ statusFor: card ? { card, n: ++asked } : null }) },
  tookStatus(n) { if (get().statusFor?.n === n) set({ statusFor: null }) },
  setSheet(s) { set({ sheet: s }) },
  // the next card opens on its first page; B's view carries across reviews (spec 41)
  // a thread panel names a thread, never a tile: the lane's selection stays
  // a panel opening (another review, a read-back) is never folded, and its menus start closed
  open(panel) { set({ panel, selected: panel && panel.kind !== 'thread' ? panel.id : get().selected, page: 0, tab: 0, moreOpen: false, fold: null, menu: false, pop: false, pane: 'review' }) },
  close() { set({ panel: null, moreOpen: false, fold: null, menu: false, pop: false }) },
  setLaneKeys(on) { set({ laneKeys: on }) },
  // folding: a done tile that was selected hands its selection to the group
  // the selection follows the fold: folding, a selected done tile or the collapse tile hands it to the group; opening,
  // a selected group hands it to the first done tile
  setDoneOpen(open, doneIds = []) {
    set((s) => ({
      doneOpen: open,
      ...(!open && s.selected && (s.selected === DONE_CLOSE || doneIds.includes(s.selected)) ? { selected: DONE_GROUP } : {}),
      ...(open && s.selected === DONE_GROUP ? { selected: doneIds[0] ?? DONE_CLOSE } : {}),
    }))
  },
  select(id) { set({ selected: id }) },
  // B: Both -> Before -> After -> Both
  flip() { set((s) => ({ view: s.view === 'both' ? 'before' : s.view === 'before' ? 'after' : 'both' })) },
  // a page change closes the frames popover: it belongs to the bar it opened under, which moves between the overview
  // and a frame page
  setTab(i) { set({ tab: i, page: i, pop: false }) },
  setPage(i) { set({ page: i, tab: i, pop: false }) },
  setSeen(card, frames) { set((s) => ({ seen: { ...s.seen, [card]: frames } })) },
  setPane(pane) { set({ pane }) },
  setFocus(on) { set({ focus: on }) },
  setFold(fold, from) { set({ fold, ...(from ? { foldFrom: from } : {}) }) },
  setMenu(on) { set({ menu: on }) },
  setPop(on) { set({ pop: on }) },
  setRound(round) { set({ round }) },
  setDeciding(card) { set({ deciding: card }) },
  setView(view) { set({ view }) },
  setMoreOpen(on) { set({ moreOpen: on }) },
  follow() { set((s) => ({ followEnd: s.followEnd + 1 })) },
}))

/** A click somewhere else - the canvas, a frame, inside an interactive frame: the read-back or review open
 *  closes, its tile lets go, and the lane gives the keys back (trial 1: "anywhere on the canvas should
 *  close the review card and deselect the capture card"). Words being edited in the read-back save first:
 *  the field is left before the panel goes. */
export function letGoOfTile(from?: Pick<CmdOpts, 'via' | 'in'>) {
  const s = useJamUi.getState()
  // a review folded to its head (spec 41 section 5, "The guard") stays: you are on the canvas to look and give feedback -
  // a click on a frame, the stage or a comment lets go of the lane's selection only
  if (s.fold === 'head' && s.panel?.kind === 'review') {
    if (!s.selected && !s.laneKeys) return
    if (from) cmd('jam-close', from)
    useJamUi.setState({ selected: null, laneKeys: false })
    return
  }
  if (!s.panel && !s.selected && !s.laneKeys) return
  // an input's press: it changed something, so it is a `jam-close` (R12's silence: the return above writes nothing)
  if (from) cmd('jam-close', from)
  const a = document.activeElement
  if (a instanceof HTMLElement && a.closest('.jm-focus')) a.blur()
  useJamUi.setState({ panel: null, moreOpen: false, selected: null, laneKeys: false })
}

/** A command whose work answers a boolean - `act`, `runAct`, a session's move, a tile's surface drawn (spec 30): true ends
 *  it `done`; false, or a rejection, `failed` with `code`. Hands the answer on (a rejection reads false). */
export const endOnOk = (h: CmdHandle, answer: Promise<boolean>, code = 'refused'): Promise<boolean> =>
  answer.then((ok) => { if (ok) h.done(); else h.fail(code); return ok }, () => { h.fail(code); return false })

/** What JamSurface lends the helpers that open things (jam-keys.ts): a tile's menu opened at the tile, as a right-click
 *  opens it (spec 28 A4.6 #30) - false when the tile is not drawn. */
export const jamSurface = { tileMenu: (_id: string): boolean => false }

// the review round (spec 41 section 3): it starts when a review opens with none, and ends once the review panel and focus
// review are both closed - the folded head is the review panel still, so it keeps the round
/** How many rounds have begun: a decision answered after its own round ended (a later one begun) records nothing. */
export let roundsBegun = 0
useJamUi.subscribe((s) => {
  const reviewing = s.panel?.kind === 'review'
  if (reviewing && !s.round) { roundsBegun++; useJamUi.setState({ round: { items: [] } }) }
  else if (!reviewing && !s.focus && s.round) useJamUi.setState({ round: null })
})

if (typeof window !== 'undefined' && (import.meta as any).env?.DEV) (window as any).__mvJamUi = useJamUi

// ---- the Done fold (0.26.1): two or more done tiles fold into one, at the lane's left end ------------------

/** The folded group's stop, and the collapse tile's when it is open. */
export const DONE_GROUP = 'jam-done-group'
export const DONE_CLOSE = 'jam-done-close'

/** How the lane shows `items` (oldest first): two or more done ones fold into one group; open, they lead, behind a
 *  collapse tile. `stops`: the lane's keyboard stops in that order. */
export function doneFold<T extends { id: string; state: string }>(items: T[], open: boolean): { fold: boolean; done: T[]; rest: T[]; stops: string[] } {
  const done = items.filter((t) => t.state === 'done')
  const rest = items.filter((t) => t.state !== 'done')
  const fold = done.length >= 2
  const stops = !fold ? items.map((t) => t.id) : open ? [DONE_CLOSE, ...done.map((t) => t.id), ...rest.map((t) => t.id)] : [DONE_GROUP, ...rest.map((t) => t.id)]
  return { fold, done, rest, stops }
}

/** What the Done group holds: "3 captures", "2 captures · 1 record", and "· 4 frames changed" when known. */
export function doneLine(done: { record?: boolean }[], frames: number): string {
  const records = done.filter((t) => t.record).length, captures = done.length - records
  const parts = [captures ? `${captures} capture${captures === 1 ? '' : 's'}` : '', records ? `${records} record${records === 1 ? '' : 's'}` : '', frames ? `${frames} frame${frames === 1 ? '' : 's'} changed` : ''].filter(Boolean)
  return parts.join(' · ')
}

