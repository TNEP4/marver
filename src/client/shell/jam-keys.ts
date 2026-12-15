/**
 * Jam's keys (spec 27, Part 3, "The keys, everywhere") - the table, in one place. For each key the
 * first state below that is on AND handles that key takes it; a key no state lists falls through to
 * the shell's own keys, unchanged (`J` during a capture, `S` during a review still work):
 *
 *   the laser on          L the laser (off - or a hold's press) · Esc turns it off, after an open comment (a published
 *                         canvas has this row, with or without its source)
 *   the Target on         T the Target · ⌥T inspect · Esc turns it off (with the laser's, the rows of a published canvas)
 *   a read-back open      ⏎ confirm · K keep · R resume (it ended too soon) · Esc drop
 *   the notes card open   Esc closes the card · N puts the focus back in its field
 *   a capture open        E end (queued at once) · ⇧E end to review · S says to end it first · T Target · ⌥T inspect ·
 *                         L the laser · N notes card · I picture · Esc drop
 *   a review open         ⏎ looks good · ⇧⏎ more work · → later / next · ← back · B before/after ·
 *                         ⌥← ⌥→ frame tabs · Esc leave
 *   a thread panel open   Esc close it
 *   the lane has the keys ← → move · ⏎ open · ⌘⏎ do next · K keep · ⌫ drop · Esc leave
 *   a session sheet open  ⏎ start (the start sheet) · Esc close it
 *   always                S start a capture · J the session (start it, or end it) · Q the lane · V next capture to review
 *
 * The same table says which keys the shell owns right now; they are mirrored into every frame (a
 * frame consumes an owned key - before a focused button sees ⏎ - and forwards it). `Tab` is never
 * owned. A tag's card never reaches `Q`, `V`, `K` or `⌘⏎`: it lives in its thread. A drawing being edited keeps its
 * plain letters (Excalidraw's tools: V select, Q lock, S stroke, T text...) unless that letter's mode is on - the
 * mirror says which (`on`: 't' while the Target is on, 'l' while the laser is, a capture's e n i t l while it records;
 * spec 40 10.2), and the draw host drops
 * the rest. L, T and ⌥T never act on a key's auto-repeat (10.1): a held L is the laser's hold, not a stutter.
 *
 * A key the table takes is a command (spec 30 R12), named in its row and started before what it does; one no state takes
 * records nothing here (the shell's own handler has it). State set in the key's turn ends two frames on (`sync`); work
 * that answers a boolean ends on the answer (`endOnOk`).
 */
import type { FileRef } from '../../shared/files.ts'
import { discardRefused, useJamCapture, setOwnedKeys } from './jam-capture.ts'
import { useJamQueue, type JamCard } from './jam-queue.ts'
import { nextInRound, pagesOf, roundFrames } from './review-sequence.ts'
import { DONE_CLOSE, DONE_GROUP, doneFold, endOnOk, jamSurface, roundsBegun, useJamUi } from './jam-state.ts'
import { pressJ, startSession, wrapWrite } from './jam-session.tsx'
import { clearMoreDraft } from './jam-panel.tsx'
import { CONFIG, PUBLISHED, SOURCE_REVEALED, useStore } from './store.ts'
import { ALL_SCENES } from '../../shared/board-tree.ts'
import { holdsReload } from './api.ts'
import { navigated, switchFor } from './goto.ts'
import { unsavedWhen, workChanged } from './unsaved.ts'
import { cmd, endAfterFrames, type CmdHandle, type CmdOpts } from './commands.ts'
import { focusRow } from './jam-focus-keys.ts'
import { laserKeyDown, laserOffBy, laserOn, useLaser } from './laser.ts'
import { leaveDrawing, useDrawPlay } from './draw/play-state.ts'
import { commentsEscape } from './comment-keys.ts'
import type { CmdIn } from '../../shared/perf-records.ts'

export interface KeyIn { key: string; shift?: boolean; alt?: boolean; meta?: boolean; ctrl?: boolean
  /** the key's auto-repeat (a frame's `sh:key` says it): L, T and ⌥T ignore it (spec 40 10.1) */
  repeat?: boolean
  /** the Mac app's View menu replayed it: the laser toggles directly, never a hold */
  menu?: boolean
}
/** `[Ctrl+][Meta+][Alt+][Shift+]key`, a letter lowercase - the frames' descriptor (keys.js). */
export const descriptor = (k: KeyIn): string =>
  `${k.ctrl ? 'Ctrl+' : ''}${k.meta ? 'Meta+' : ''}${k.alt ? 'Alt+' : ''}${k.shift ? 'Shift+' : ''}${k.key.length === 1 ? k.key.toLowerCase() : k.key}`

/** The lane's captures (and a wrap-up), in the order made - the run when one lasts. */
export function laneCards(cards: JamCard[] | null, run: { since: number } | null): JamCard[] {
  if (!cards) return []
  // a dropped capture leaves the lane at once (done and kept ones stay in their run)
  return cards.filter((c) => (c.kind === 'capture' || c.kind === 'wrapup') && c.state !== 'dropped' && (run ? c.made >= run.since : c.state !== 'done' && c.state !== 'kept'))
    .sort((a, b) => a.made - b.made)
}
/** The lane as shown: a draft being resumed steps aside (the recording stands for it) while it is a draft. */
export function shownLane(cards: JamCard[] | null, run: { since: number } | null, resuming: string[]): JamCard[] {
  return laneCards(cards, run).filter((c) => !(c.state === 'draft' && resuming.includes(c.id)))
}
const lane = () => shownLane(useJamQueue.getState().cards, useJamQueue.getState().run, useJamCapture.getState().resuming)
/** Captures refused for their size, kept in this browser (code review r3 #1): tiles of their own on the lane - with no card,
 *  in the order made - that keep the lane up, take the lane's keys (their menu on Enter, Discard on Backspace) and Q. */
export function refusedTiles(cards: JamCard[] | null, caps: Record<string, unknown>, unsent: string[], refused: string[]): { id: string; state: 'failed'; made: number }[] {
  const known = new Set((cards ?? []).map((c) => c.id))
  return refused.filter((id) => !known.has(id) && !caps[id] && !unsent.includes(id)).map((id) => ({ id, state: 'failed' as const, made: Number(/^cap-(\d+)-/.exec(id)?.[1] ?? 0) }))
}
/** The lane's stops for its keys: its cards and the refused captures' tiles, in the order made. */
const laneStops = (): { id: string; state: string; made: number }[] => {
  const c = useJamCapture.getState()
  return [...lane(), ...refusedTiles(useJamQueue.getState().cards, c.caps, c.unsent, c.refused)].sort((a, b) => a.made - b.made)
}
const toReview = () => lane().filter((c) => c.state === 'review')
const cardById = (id: string | null | undefined) => (id ? useJamQueue.getState().cards?.find((c) => c.id === id) : undefined)

// ---- deciding a draft: one path for the buttons and the keys ---------------------------------------

/** Per card: the last save in flight, the words you meant until they saved, and which save is the
 *  latest (an earlier save finishing late never clears a newer edit). */
const saving = new Map<string, Promise<boolean>>()
const unsaved = new Map<string, string>()
const latest = new Map<string, number>()
let gen = 0
/** The words written for a card that have not saved yet - the read-back keeps showing them. */
export const pendingEdit = (id: string): string | undefined => unsaved.get(id)
/** Save the read-back's edit (the text stays where it is if the save fails - see `decideDraft`): answers whether it saved. */
export function saveEdit(c: JamCard, text: string): Promise<boolean> {
  const g = ++gen
  latest.set(c.id, g)
  unsaved.set(c.id, text)
  workChanged()
  const before = saving.get(c.id) ?? Promise.resolve(true)
  // saves of one card run in order, each at the card's rev as the one before left it
  const p = before.then(() => {
    const fresh = useJamQueue.getState().cards?.find((x) => x.id === c.id) ?? c
    return useJamQueue.getState().act(fresh, 'edit', text)
  }).then((ok) => { if (ok && latest.get(c.id) === g) { unsaved.delete(c.id); workChanged() } return ok })
  saving.set(c.id, p)
  return p
}
/** Notes added in a read-back not saved yet, per card: each with its own id - one on its way, or one that failed
 *  and waits to be sent again. Sent again (from the field, or before a decision) it keeps its id: the server
 *  keeps a note once, whatever answer was lost; a different note never takes a failed one's place. */
type PendingNote = { id: string; text: string; failed: boolean; order: number
  /** 0.42 (plan D5): its chips' files, stored under the card's board - sent with it, and again with every retry */
  files: FileRef[]
  /** a refusal's answer for its field (409 `missing`: those chips say "Upload again") - while the field is there */
  onRefused?(r: { status: number; error: string; missing?: string[] }): void }
const unsavedNotes = new Map<string, PendingNote[]>()
// spec 28 A1.11: a page whose canvas came back reloads only once every edit and note of a read-back has saved -
// one that failed while the canvas was away waits for the read-back's own retry (a decision saves it first)
holdsReload(() => unsaved.size > 0 || unsavedNotes.size > 0)
// and leaving the page asks first (spec 28 A2.9): a read-back's edit or note not saved yet is words not sent
unsavedWhen('typing', () => unsaved.size > 0 || unsavedNotes.size > 0)
const sendNote = (c: JamCard, n: PendingNote): Promise<boolean> => {
  n.failed = false
  const before = saving.get(c.id) ?? Promise.resolve(true)
  const p = before.then(() => {
    const fresh = useJamQueue.getState().cards?.find((x) => x.id === c.id) ?? c
    // its files always, an empty list included: sent again after a lost answer with every chip removed, it clears them
    return useJamQueue.getState().act(fresh, 'note', JSON.stringify({ id: n.id, text: n.text, order: n.order }), { files: n.files, ...(n.onRefused ? { onRefused: n.onRefused } : {}) })
  }).then((ok) => {
    const list = unsavedNotes.get(c.id) ?? []
    if (ok) { const left = list.filter((x) => x !== n); if (left.length) unsavedNotes.set(c.id, left); else unsavedNotes.delete(c.id); workChanged() } else n.failed = true
    return ok
  }, () => { n.failed = true; return false })
  saving.set(c.id, p.then(() => true))
  return p
}
/** Add a note to a draft from its read-back: in line with its edits (a decision or a Resume waits for it). The
 *  same `id` again is that note's retry (its words and its files as the field holds them now). `files` (0.42): the
 *  field's stored chips; `onRefused`: a refusal for the field's chips (409 `missing`: "Upload again"). */
export function addNote(c: JamCard, text: string, id: string, files: FileRef[] = [], onRefused?: PendingNote['onRefused']): Promise<boolean> {
  // written when it was first sent: a retry keeps its place among the notes
  const was = (unsavedNotes.get(c.id) ?? []).find((x) => x.id === id)
  const n: PendingNote = { id, text, failed: false, order: was?.order ?? Date.now(), files, ...(onRefused ? { onRefused } : {}) }
  unsavedNotes.set(c.id, [...(unsavedNotes.get(c.id) ?? []).filter((x) => x.id !== id), n])
  workChanged()
  return sendNote(c, n)
}
/** Every note added to a draft saved (a failed one sent again, once): before it is sent, kept or resumed. */
async function notesSaved(id: string): Promise<boolean> {
  await saving.get(id)
  const c = useJamQueue.getState().cards?.find((x) => x.id === id)
  for (const n of [...(unsavedNotes.get(id) ?? [])]) if (n.failed && c) await sendNote(c, n)
  await saving.get(id)
  return !(unsavedNotes.get(id) ?? []).length
}

/** Confirm or keep a draft AFTER its edit has saved - an edit that failed is saved again first, and
 *  nothing is sent while it still fails; at the card's new rev; the panel closes once the decision
 *  took, and a refusal says why. Answers whether it took. */
export async function decideDraft(id: string, action: 'confirm' | 'keep' | 'drop'): Promise<boolean> {
  await saving.get(id)
  if (action !== 'drop' && unsaved.has(id)) {
    const c = useJamQueue.getState().cards?.find((x) => x.id === id)
    if (c) saveEdit(c, unsaved.get(id)!)
    await saving.get(id)
    if (unsaved.has(id)) { useStore.getState().toast('your edit could not be saved - look at it again before you send it'); return false }
  }
  // a note added in its read-back goes with it: one that did not save is sent again, and nothing is sent without it
  if (action !== 'drop' && unsavedNotes.has(id) && !(await notesSaved(id))) { useStore.getState().toast('your note could not be added - try again before you send it'); return false }
  if (action === 'drop') { unsaved.delete(id); unsavedNotes.delete(id); workChanged() }
  const fresh = useJamQueue.getState().cards?.find((c) => c.id === id)
  if (!fresh) return false
  if (await useJamQueue.getState().act(fresh, action)) { useJamUi.getState().close(); return true }
  useStore.getState().toast(`the capture could not be ${action === 'confirm' ? 'queued' : action === 'keep' ? 'kept' : 'dropped'} - look again`)
  return false
}

/** Leave a field in the open panel (its words save on blur) - before anything takes the panel away. */
const leavePanelField = () => { const a = document.activeElement; if (a instanceof HTMLElement && a.closest('.jm-focus')) a.blur() }

/** Resume a draft that ended too soon: its edit saves first (the resumed capture carries it on), the
 *  read-back closes, and recording goes on where it stopped. Answers whether it did. */
export async function resumeDraft(id: string): Promise<boolean> {
  const cap = useJamCapture.getState()
  if (cap.current) { useStore.getState().toast('a capture is recording - press E to end it first'); return false }
  if (cap.settling || cardById(id)?.state !== 'draft') return false
  // first, at once: leave the editor (its words start saving) and lock the words - from here on nothing
  // typed can race the start; the lock holds through every wait and is let go at the end
  if (useJamUi.getState().panel?.id === id) leavePanelField()
  useJamCapture.setState({ settling: id })
  try {
    // every edit of the draft saved - before the record loads and again after - and it is still a draft
    const settled = async (): Promise<boolean> => {
      for (let i = 0; i < 3 && saving.get(id); i++) { const p = saving.get(id); await p; if (saving.get(id) === p) break }
      if (unsaved.has(id)) { useStore.getState().toast('your edit could not be saved - look at it again before you resume'); return false }
      // its notes added after too: the resumed capture carries them on
      if (unsavedNotes.has(id) && !(await notesSaved(id))) { useStore.getState().toast('your note could not be added - try again before you resume'); return false }
      return cardById(id)?.state === 'draft'
    }
    if (!(await settled())) return false
    if (!(await useJamCapture.getState().resume(id, settled))) return false
    // as the UI is NOW (another panel may have opened meanwhile): only what points at it
    const ui = useJamUi.getState()
    if (ui.panel?.id === id) ui.close()
    // its tile has stepped aside: nothing points at it, and the lane gives its keys back
    if (ui.selected === id) { ui.select(null); ui.setLaneKeys(false) }
    return true
  } finally { useJamCapture.setState({ settling: null }) }
}

/** A request's life (spec 28 A4.6 #30): read before every step that moves the UI. A click passes none - always true. */
export type Alive = () => boolean
const always: Alive = () => true
/** How long a click waits for a board, a thread or a panel to draw; a notice's request has its own deadline in `alive`. */
const waitMs = (o: { alive?: Alive }, away = false) => (o.alive ? 10_000 : away ? 6_000 : 3_000)
/** Wait until `ok`, while `alive` holds and `ms` lasts: false once `alive` fails first, or the time is up. */
async function waitFor(ok: () => boolean, alive: Alive, ms: number): Promise<boolean> {
  const until = performance.now() + ms
  for (;;) {
    if (!alive()) return false
    if (ok()) return true
    if (performance.now() > until) return false
    await new Promise((r) => setTimeout(r, 30))
  }
}
const drawn = (sel: string) => () => !!document.querySelector(sel)
/** A card's status popover, open (jam-ui.tsx TagStatus): its run's controls on the page. */
const statusOpen = (card: string) => `.cm-tstat.on[data-jam-card="${CSS.escape(card)}"]`

/** Another board (A4.6 #30). A request's switch commits only while its `alive` holds, read just before the board commits
 *  (store.ts switchBoard): words typed while the board loads, a hidden tab, the deadline or a later click leave the board,
 *  its draft and its open thread as they were - a hash set and left to the router would land whatever came after. A
 *  click (no request) follows the board's link, as before. True once the board is shown. */
export async function toBoard(board: string, alive?: Alive): Promise<boolean> {
  if (!alive) {
    location.hash = `#/b/${encodeURIComponent(board)}`
    return waitFor(() => useStore.getState().board === board, always, waitMs({}, true))
  }
  if (!alive()) return false
  // a stale overlay never survives into another board (App.tsx's router does the same)
  if (useStore.getState().play) {
    const { playCtl } = await import('./Play.tsx')   // its own way out, which shows a hidden UI again
    if (!alive()) return false
    if (!playCtl.leave()) useStore.getState().setPlay(null)
  }
  // the wait is the request's too, however long the board's save or read takes (code review r2 P2) - and the switch,
  // should it finish later, cannot commit: its predicate is alive, which never holds again once it failed (open-item.ts)
  return (await whileAlive(switchFor(board, navigated(), alive), alive)) && alive()
}

/** `p`, or false as soon as `alive` fails, read every 30 ms: a request never waits past its own life - its deadline, or
 *  its end - whatever it waits on (a board's save or read, a hidden view's frames). The look stops once either settles. */
async function whileAlive<T>(p: Promise<T>, alive: Alive): Promise<T | false> {
  // a click has no request to outlive: it waits on `p` alone, leaving no look behind in a hidden view (code review r4 P3)
  if (alive === always) return p
  let done = false
  const ended = new Promise<false>((r) => { const look = () => { if (done) return; if (!alive()) { r(false); return } setTimeout(look, 30) }; look() })
  try { return await Promise.race([p, ended]) } finally { done = true }
}

/** Play is left, then a frame passes for the layout (A4.6 r4 #1): what opens on the canvas - a thread card, a tile and
 *  its menu - is never drawn under the Play overlay, and the lane is folded there. Left with no way back to its frame
 *  (playCtl.leave, not Esc's exit): Esc's return - a fit, or a switch to the board a frame of another board lives on -
 *  would run outside the request, and land on another board over a reply typed after the thread opened (code review r2
 *  P1). False when `alive` failed, or when Play could not be left - a board locked to its mode has no way out (Play.tsx
 *  `noDoor`); the caller tells them apart by `alive()` and opens over Play instead. */
async function leavePlay(alive: Alive, frame?: string): Promise<boolean> {
  // drawing play (spec 39 A3): a thread on the played drawing opens in play; one elsewhere leaves it, its save first
  const { useDrawPlay, leaveDrawing } = await import('./draw/play-state.ts')
  const dp = useDrawPlay.getState()
  if (dp.at && dp.at !== frame) { leaveDrawing(); await waitFor(() => !useDrawPlay.getState().at, alive, 3500) }
  if (!useStore.getState().play) return true
  const { playCtl } = await import('./Play.tsx')
  if (!alive()) return false
  if (!playCtl.leave() || useStore.getState().play) return false
  // two frames for the layout, under the request: a hidden view can hold its frames for good (code review r3 P2), and
  // the frame asked for is cancelled once the request has ended
  let raf = 0
  const laid = await whileAlive(new Promise<true>((r) => { raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => r(true)) }) }), alive)
  if (!laid) cancelAnimationFrame(raf)
  return laid && alive()
}

/** What clicking a tile (or ⏎ on it) does: a review opens the review detail, a card that asks opens
 *  its thread, any other capture its detail - the read-back for a draft. True once its surface is drawn. */
export async function openTile(id: string, o: { alive?: Alive } = {}): Promise<boolean> {
  const alive = o.alive ?? always
  const c = cardById(id)
  if (!c || !alive()) return false
  const ui = useJamUi.getState()
  if (c.state === 'asks' && c.thread) {
    ui.select(id)
    return openThreadAt(c.board, c.thread, { card: c, alive })
  }
  // a request's card on another board: that board first, under the request (a click's reveal follows the link)
  if (o.alive && c.board !== useStore.getState().board && !(await toBoard(c.board, o.alive))) return false
  ui.open({ kind: c.state === 'review' ? 'review' : c.kind === 'wrapup' ? 'wrapup' : 'capture', id })
  reveal(c, o.alive)
  return waitFor(() => useJamUi.getState().panel?.id === id && !!document.querySelector('[data-jam-focus]'), alive, waitMs(o))
}

/**
 * Open a thread where you can see it (spec 28 A4.6 #30, r1 #3, r2 #2, r3 #1) - one helper for notices and every path
 * that opens a thread. On another board, that board opens first (toBoard) - the legacy all-scenes log is no board a link
 * lands on (App.tsx sends it elsewhere), so its threads open on the board shown. An open thread whose frame a node of
 * the board hosts shows in its thread card: Play left first, comments hidden by Shift+C turned on (a hidden layer draws
 * nothing), then revealed; Play that cannot be left (a board locked to its mode) keeps the canvas under it, so the
 * thread opens over Play as an unhosted one does. A capture's thread with no host opens the capture's own panel - with
 * its question and a field when it asks - as in 0.28. Every other thread - frameless, its frame gone, resolved - opens
 * in the thread panel, a resolved one read-only. `status` (a card id) asks that card's status icon to open its popover once, in its thread
 * card or the thread panel: the run's controls in view. True only once a surface for the thread is drawn - its card
 * mounted, or a panel open on it, and with `status` that popover open; false when `alive` failed first.
 */
export async function openThreadAt(board: string, thread: string, o: { card?: JamCard; status?: string; alive?: Alive } = {}): Promise<boolean> {
  const alive = o.alive ?? always
  const away = board !== ALL_SCENES && board !== useStore.getState().board
  const ms = waitMs(o, away)
  if (away && !(await toBoard(board, o.alive))) return false
  const [{ revealThread, fitBoardPoint }, { useComments }, { threadHostKey }, { validBoardAnchor }] = await Promise.all([import('./Comments.tsx'), import('./comments-store.ts'), import('./keys.ts'), import('../../shared/anchor.ts')])
  const find = () => useComments.getState().threads.find((t) => t.id === thread && (!t.board || t.board === board))
  // the board's comments may still be loading: known, or the time is up
  await waitFor(() => !!find(), alive, ms)
  if (!alive()) return false
  const t = find()
  const ok = (sel: string) => waitFor(() => drawn(sel)() && (!o.status || drawn(statusOpen(o.status))()), alive, ms)
  // an open comment on the board itself (spec 48 C), on the board shown now: Play left, pins on, one awaited fit around
  // its point, then its card
  if (t && !t.resolved && validBoardAnchor(t.anchor) && t.board === useStore.getState().board) {
    if (!(await leavePlay(alive)) || !alive()) return false
    if (!useComments.getState().show) useComments.getState().setShow(true)
    useStore.getState().select(null)
    // a cold link: the boot settles first (at once on an empty board - show.ts); a board with frames has its first camera
    // applied first too - a boot on an empty board applies it on the first board with frames (Canvas.tsx), then this fit
    await (await import('./show.ts')).booted
    if (useStore.getState().nodes.length) await Promise.race([(await import('./canvas/ctl.ts')).bootLanded, new Promise((r) => setTimeout(r, 2000))])
    if (!alive() || !(await fitBoardPoint(t.anchor.at)) || !alive()) return false
    if (o.status) useJamUi.getState().askStatus(o.status)
    useComments.getState().setActive(thread)
    // drawn and seen: on the page with a box (never one a hidden layer keeps)
    const card = `.cm-board .cm-card[data-thread="${CSS.escape(thread)}"]`
    return waitFor(() => !!document.querySelector(card)?.getClientRects().length && (!o.status || drawn(statusOpen(o.status))()), alive, ms)
  }
  // only an open thread has a card (the layer keeps open threads); Play kept, a card would draw under it
  let host = t && !t.resolved ? threadHostKey(t, useStore.getState().nodes) : null
  if (host && !(await leavePlay(alive, t?.frame))) {
    if (!alive()) return false
    host = null
  }
  if (host) {
    if (!useComments.getState().show) { if (!alive()) return false; useComments.getState().setShow(true) }
    if (!alive()) return false
    if (o.status) useJamUi.getState().askStatus(o.status)
    if (!revealThread(thread, alive)) return false
    return ok(`.cm-card[data-thread="${CSS.escape(thread)}"]`)
  }
  const c = o.card
  if (c?.kind === 'capture' && !t?.resolved) {
    if (!alive()) return false
    useJamUi.getState().select(c.id)
    useJamUi.getState().open({ kind: 'capture', id: c.id })
    reveal(c, o.alive)
    return ok('[data-jam-readback]')
  }
  if (!t || !alive()) return false
  if (o.status) useJamUi.getState().askStatus(o.status)
  useJamUi.getState().open({ kind: 'thread', id: thread, board })
  return ok(`[data-jam-thread-panel="${CSS.escape(thread)}"]`)
}

/** Open a card's thread where you can see it, as a notification does (openThreadAt): a click is never a no-op. */
export function openThread(c: JamCard): Promise<boolean> {
  return c.thread ? openThreadAt(c.board, c.thread, { card: c }) : Promise.resolve(false)
}

/**
 * A failed or stalled run's controls in view (spec 28 A4.6 #30, r3 #1), true only once they are on the page. A comment
 * card has no tile: its thread opens with its status popover open on Retry or the three choices - in its thread card,
 * or the thread panel. A capture or a record (the cards with a tile): failed, its panel with Retry and Drop in its
 * footer; stalled, its tile selected and the tile's menu opened at it (Play left first: Play folds the lane - Play that
 * cannot be left opens its lane over the stage, as Q does there).
 */
export async function openRunControls(c: JamCard, o: { alive?: Alive } = {}): Promise<boolean> {
  const alive = o.alive ?? always
  if (c.kind === 'comment') return c.thread ? openThreadAt(c.board, c.thread, { card: c, status: c.id, alive }) : false
  if (c.state === 'failed') return (await openTile(c.id, o)) && waitFor(drawn('[data-jam-focus] [data-jam-run-act="retry"]'), alive, waitMs(o))
  if (!(await leavePlay(alive))) {
    if (!alive()) return false
    useJamUi.getState().setLaneKeys(true)
  }
  if (!(await waitFor(drawn(`.jm-lane [data-tile="${CSS.escape(c.id)}"]`), alive, waitMs(o)))) return false
  if (!alive()) return false
  useJamUi.getState().select(c.id)
  if (!jamSurface.tileMenu(c.id)) return false
  return waitFor(drawn(`.sh-ctxmenu[data-menu="tile:${CSS.escape(c.id)}"]`), alive, waitMs(o))
}

/** Bring a card's frames into view beside the panel - on its own board (a frame link lands there). A request's `alive`
 *  (A4.6 #30) is read again when the camera moves: one that ended meanwhile - a later click, a hidden tab, the deadline,
 *  words typed - moves nothing, and its board is switched under it (toBoard), never by a link. */
export function reveal(c: JamCard, alive?: Alive) {
  const s = useStore.getState()
  if (!c.frames.length) return
  if (c.board !== s.board) {
    if (!alive) location.hash = `#/b/${encodeURIComponent(c.board)}?f=${c.frames.map(encodeURIComponent).join(',')}`
    else void toBoard(c.board, alive).then((ok) => { if (ok) reveal(c, alive) })
    return
  }
  const keys = s.nodes.filter((n) => c.frames.includes(n.frame)).map((n) => n.key)
  // after the panel has drawn, so the fit measures it and lands the frames in the space right of it
  if (keys.length) void import('./canvas/ctl.ts').then(({ canvasCtl }) => requestAnimationFrame(() => requestAnimationFrame(() => { if (!alive || alive()) canvasCtl.fitNodes(keys) })))
}

const act = (c: JamCard | undefined, action: Parameters<ReturnType<typeof useJamQueue.getState>['act']>[1], body?: string) =>
  c ? useJamQueue.getState().act(c, action, body) : Promise.resolve(false)

/** A state, and what each of its keys does: given how the key arrived, each names its command (spec 30). */
export interface Row { on(): boolean; keys: Record<string, (o: CmdOpts) => void> }

/** A key's effect that is state set in this turn: its `h` ends on the Jam state's transition, two frames on. */
export const sync = (h: CmdHandle, change: () => void) => { change(); endAfterFrames(h) }

/** The run on screen, when a review is open: a capture started now binds it. */
function reviewNow(): { card: string; batch: string; rev: number } | undefined {
  const ui = useJamUi.getState()
  const c = cardById(ui.panel?.id)
  // a capture's review only: a session record is improved through its own More work, never by a capture
  return ui.panel?.kind === 'review' && c?.kind === 'capture' && c.batch ? { card: c.id, batch: c.batch, rev: c.rev } : undefined
}

// ---- spec 41: the review's moves, shared by the card (jam-panel.tsx) and focus review (jam-focus.tsx) -------------

/** A decision the round records (Give feedback records itself once its capture records). */
export type Decision = 'good' | 'later' | 'more'
const DECIDE_CMD = { good: 'jam-good', later: 'jam-later', more: 'jam-more-send' } as const

/** `list` with `c` in its lane place: a card that just left review still marks where "next" starts. */
const withCard = (list: JamCard[], c: JamCard): JamCard[] => (list.some((x) => x.id === c.id) ? list : [...list, c].sort((a, b) => a.made - b.made))

/** The review `step` away from `from` in the round (spec 41 section 3): undecided ones only, in lane order; null at the end. */
export function walkReview(from: string | null, step: 1 | -1): JamCard | null {
  const list = toReview()
  const c = cardById(from)
  return nextInRound(c ? withCard(list, c) : list, useJamUi.getState().round, from, step)
}

/** After a decision, a fold or a step: the keys stay in the panel (spec 41: "focus stays in the panel") - on the same
 *  verdict's button of the review now open, else the panel itself. Focus review keeps its own (package C). */
function keepFocusIn(verdict?: string) {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    if (useJamUi.getState().focus) return
    const el = (verdict && document.querySelector<HTMLElement>(`[data-jam-verdicts] [data-verdict="${verdict}"]:not(:disabled)`))
      || document.querySelector<HTMLElement>('[data-jam-review]')
    el?.focus({ preventScroll: true })
  }))
}

/**
 * Decide a review - Approve all changes (`good`), Keep for later (`later`) or a Quick fix (`more`, its words and frames
 * in `more`) - then open the next one. The ONE path for clicks and keys, on the card and in focus review (spec 41,
 * "Decisions wait for success"): one at a time (`deciding`; another press is a no-op); it awaits the server - refused, the
 * review stays, nothing is recorded, the queue reloads and a toast says so; taken, the round records it and the next
 * undecided review opens, only if that review is still the one on screen. After the last, the panel closes (in focus
 * review that leaves focus open with no panel: All reviewed). True when the decision went through.
 */
export async function decideAndNext(card: string, verdict: Decision, from: CmdOpts, more?: { text: string; frames?: string[]
  /** 0.42: the Quick fix's stored files (the card's board) and its refusal for the composer's chips (409 `missing`) */
  files?: FileRef[]; onRefused?(r: { status: number; error: string; missing?: string[] }): void
  /** the composer's own jam-more-send (it records its send itself): this decision ends it */
  handle?: CmdHandle }): Promise<boolean> {
  const busy = reviewBusy()
  // a Quick fix's Send is disabled while busy: no command of its own to no-op (the composer's, when it gave one)
  if (busy && verdict === 'more') { more?.handle?.noop('busy'); return false }
  const h = more?.handle ?? cmd(DECIDE_CMD[verdict], from)
  if (busy) { h.noop('busy'); return false }
  const c = cardById(card)
  if (!c || c.state !== 'review') { h.fail('refused'); return false }
  const batch = c.batch ?? ''
  // the round it is decided in: ended meanwhile (closed, perhaps opened again - a new round), the answer records nothing
  // and moves nothing; the same round changing its items (a feedback capture dropped) is still that round
  const roundAt = roundsBegun
  useJamUi.getState().setDeciding(card)
  try {
    const q = useJamQueue.getState()
    const extra = { ...(more?.frames?.length ? { frames: more.frames } : {}), ...(more?.files?.length ? { files: more.files } : {}), ...(more?.onRefused ? { onRefused: more.onRefused } : {}) }
    const ok = await endOnOk(h, q.act(c, verdict, more?.text, Object.keys(extra).length ? extra : undefined))
    if (!ok) {
      useStore.getState().toast(verdict === 'more' ? 'your quick fix was not sent - try again' : 'that did not go through - look again')
      void useJamQueue.getState().load()
      return false
    }
    if (verdict === 'more') clearMoreDraft(card)
    const ui = useJamUi.getState()
    if (!ui.round || roundsBegun !== roundAt) return true
    const round = { items: [...(ui.round?.items ?? []).filter((i) => !(i.card === card && i.batch === batch)), { card, batch, verdict }] }
    ui.setRound(round)
    // moved meanwhile (another review, the panel closed, the same card on a newer run): nothing moves
    if (ui.panel?.kind !== 'review' || ui.panel.id !== card) return true
    const now = cardById(card)
    if (now?.state === 'review' && (now.batch ?? '') !== batch) return true
    const n = nextInRound(withCard(toReview(), c), round, card, 1)
    if (n) { ui.open({ kind: 'review', id: n.id }); reveal(n); ui.follow(); keepFocusIn(verdict === 'more' ? 'quick' : verdict) }
    else ui.close()
    return true
  } finally { useJamUi.getState().setDeciding(null) }
}

/** The canvas fits the whole round's frames (the run's frames and its changed shots', those still on the canvas), after
 *  two frames for the layout, with nothing selected - or `select` alone selected. Play is left first. */
async function fitRound(c: JamCard, select?: string | null): Promise<void> {
  if (c.board !== useStore.getState().board && !(await toBoard(c.board))) return
  await leavePlay(always)
  const frames = roundFrames(c)
  const nodes = useStore.getState().nodes
  const keys = nodes.filter((n) => frames.includes(n.frame)).map((n) => n.key)
  const sel = select ? nodes.find((n) => n.frame === select)?.key : undefined
  const { canvasCtl } = await import('./canvas/ctl.ts')
  await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
  if (sel) useStore.getState().select(sel); else useStore.getState().selectMany([])
  if (keys.length) canvasCtl.fitNodes(keys)
}

/** The review folded to its head (spec 41 section 5): from the card or focus review, remembered for Back to review. */
function foldToHead(c: JamCard) {
  const ui = useJamUi.getState()
  const from = ui.focus ? 'focus' as const : 'card' as const
  if (ui.panel?.kind !== 'review' || ui.panel.id !== c.id) ui.open({ kind: 'review', id: c.id })
  useJamUi.setState({ focus: false, menu: false, pop: false, moreOpen: false, fold: 'head', foldFrom: from })
}

/** Give feedback in flight: a second call is a no-op until it settles (spec 41 section 5, step 2). */
let feedbackBusy = false
/** One verdict at a time, whichever its entry (a key, a click, the card, focus review, the folded head): a decision
 *  awaiting the server or a Give feedback starting its capture - every other verdict is a no-op until it settles. */
export const reviewBusy = (): boolean => !!useJamUi.getState().deciding || feedbackBusy
/** The capture recording now is feedback on `card`. */
export const feedbackRecording = (card: string): boolean => {
  const cap = useJamCapture.getState()
  return !!cap.current && cap.caps[cap.current]?.reviewing?.card === card
}

/**
 * Give feedback on a run (spec 41 section 5), in five steps that fail cleanly: (1) the link `{ card, batch, rev }` is
 * snapshotted from `card` before anything moves - none (a session record, no batch): nothing happens; (2) a second call
 * while one is in flight is a no-op; (3) the review folds to its head and the canvas fits the round; (4) no session: one
 * starts with this link for its first capture; a session: a capture starts with it; (5) the head reads "Recording
 * feedback on …" only once the capture exists (it reads `feedbackRecording`). Refused - a capture recording, the session
 * ending, the canvas stopped - the folded head stays as it was, with the refusal's toast. True once the capture records.
 */
export async function giveFeedback(card: string, from: CmdOpts): Promise<boolean> {
  const h = cmd('jam-give-feedback', from)
  if (reviewBusy()) { h.noop('busy'); return false }
  const c = cardById(card)
  const link = c?.kind === 'capture' && c.batch ? { card: c.id, batch: c.batch, rev: c.rev } : undefined
  if (!c || !link) { h.fail('refused'); return false }
  feedbackBusy = true
  useJamUi.setState({ feedback: card })
  try {
    foldToHead(c)
    await fitRound(c)
    const cap = useJamCapture.getState()
    if (cap.current) { useStore.getState().toast('a capture is recording - press E to end it first'); h.fail('refused'); return false }
    if (!useJamQueue.getState().session) await startSession({ reviewing: link })
    // (a session's capture records once the server has it open - spec 45 r4-2: waited for, never assumed)
    else await useJamCapture.getState().start(link)
    if (!feedbackRecording(card)) { h.fail('refused'); return false }
    const ui = useJamUi.getState()
    ui.setRound({ items: [...(ui.round?.items ?? []).filter((i) => !(i.card === card && i.batch === link.batch)), { card, batch: link.batch, verdict: 'feedback' }] })
    endAfterFrames(h)
    return true
  } finally { feedbackBusy = false; useJamUi.setState({ feedback: null }) }
}

/** View on canvas (V in focus review): focus review closes, the review folds to its head, and the canvas fits the whole
 *  round with `frame` selected (a frame no longer on the canvas is skipped). */
export function viewOnCanvas(card: string, frame: string | null, from: CmdOpts): void {
  const h = cmd('jam-view', from)
  const c = cardById(card)
  if (!c) { h.fail('refused'); return }
  foldToHead(c)
  void fitRound(c, frame).then(() => endAfterFrames(h), () => h.fail('refused'))
}

/** Back to review from the folded head: the card or focus review, as it was left, on the same page. */
export function foldBack(from: CmdOpts): void {
  const ui = useJamUi.getState()
  sync(cmd('jam-unfold', from), () => { if (ui.foldFrom === 'focus') ui.setFocus(true); ui.setFold(null) })
  if (ui.foldFrom !== 'focus') keepFocusIn()
}

/** The folded head's ×: while its feedback records, the capture drops and the head stays; else the review closes. */
export function closeHead(card: string, from: CmdOpts): void {
  if (feedbackRecording(card)) {
    sync(cmd('jam-drop', from), () => useJamCapture.getState().drop())
    return
  }
  sync(cmd('jam-close', from), () => useJamUi.getState().close())
}

/** Open thread from the review's ⋯: the review folds to its head and the run's thread opens on the canvas. */
export function threadFromReview(card: string, from: CmdOpts): void {
  const h = cmd('jam-thread', from)
  const c = cardById(card)
  if (!c?.thread) { h.fail('refused'); return }
  foldToHead(c)
  void endOnOk(h, openThread(c))
}

/** Focus review opened from the card (F, expand, ⋯ Focus review) - on the same page. */
export function openFocus(from: CmdOpts): void {
  sync(cmd('jam-focus', from), () => useJamUi.getState().setFocus(true))
}

/** Step to the previous or next review of the round (the head's ‹ ›, ←): true when one opened. */
export function stepReview(step: 1 | -1, h: CmdHandle): boolean {
  const ui = useJamUi.getState()
  const n = walkReview(ui.panel?.kind === 'review' ? ui.panel.id : null, step)
  if (!n) { h.noop('end'); return false }
  sync(h, () => { ui.open({ kind: 'review', id: n.id }); reveal(n) })
  keepFocusIn()
  return true
}

/** A review page (page 0 the answer, then a page per changed frame): at the ends nothing moves. */
export function toPage(i: number, count: number, from: CmdOpts, name: 'jam-page' | 'jam-frame-tab' = 'jam-page'): void {
  const h = cmd(name, from)
  const ui = useJamUi.getState()
  const to = Math.min(Math.max(1, count) - 1, Math.max(0, i))
  if (to === ui.page) h.noop('end'); else sync(h, () => ui.setPage(to))
}

/** The review's ⋯ menu opened or closed. */
export function reviewMenu(on: boolean, from: CmdOpts): void {
  sync(cmd('jam-menu', from), () => useJamUi.getState().setMenu(on))
}

/** A Target pick taken into the Quick fix composer: its command, started (package B adds the chip). */
export function pickForFix(from: CmdOpts): CmdHandle {
  return cmd('jam-pick', from)
}

/** The pages of the review open now: page 0 when 2 or more frames changed, then a page per changed frame. */
const pagesNow = (c: JamCard | undefined) => (c ? pagesOf(c).length : 0)

/** Esc while a laser (pointer or inspect) is on turns it off, and that is all it does: the shell's `escape`. */
const laserOff = (o: CmdOpts): boolean => {
  const st = useStore.getState()
  if (!st.laser) return false
  const h = cmd('escape', o)
  h.step('laser-off')
  sync(h, () => st.setLaser(false))
  return true
}

/** Start a capture, as S does: one made while a capture's review is open follows that review (its run).
 *  `session`: the session it belongs to when the queue may not show it yet (a session's Start). */
export const startCapture = (session?: string) => useJamCapture.getState().start(reviewNow(), session)

/** `jam-capture`, once it asked for one: a capture recording now, or refused - the canvas stopped, a wrap-up, no board. */
export const endOnRecording = (h: CmdHandle) => { if (useJamCapture.getState().current) endAfterFrames(h); else h.fail('refused') }

/** The Target on (spec 40: today's "laser", renamed - `laser` stays its plumbing name; pointer or inspect): its keys
 *  come first - Esc turns it off before it closes, drops or leaves anything - and are owned, so they work from inside a
 *  frame too (a Target click puts the focus there). T the Target, ⌥T inspect. The one row a published canvas has (where
 *  its source is revealed - the only place a Target exists there). */
const laserRow: Row = {
  on: () => useStore.getState().laser,
  keys: {
    t: (o) => { cmd('laser', o); useStore.getState().toggleLaser(false) },
    'Alt+t': (o) => { cmd('inspect', o); useStore.getState().toggleLaser(true) },
    // an open comment card or draft closes first (spec 40 10.3), then the Target turns off
    Escape: (o) => { const h = cmd('escape', o); if (commentsEscape(h)) { endAfterFrames(h); return } h.step('laser-off'); sync(h, () => useStore.getState().setLaser(false)) },
  },
}
/** The key the row's handler runs for - its repeat and menu flags (jamKey sets it). */
let keyNow: KeyIn | null = null
/** The laser on (spec 40 sections 4 and 6): L and Esc are owned, so they work from inside a frame, the stage and a
 *  drawing being edited (`on` gives them up there) - L turns it off, or ends the hold that turned it on (its keyup);
 *  Esc closes an open comment card or draft first, then turns it off. Ungated by the source: a published canvas has
 *  this row with or without it (10.2). */
const penRow: Row = {
  on: laserOn,
  keys: {
    l: (o) => laserKeyDown({ menu: keyNow?.menu }, o),
    Escape: (o) => { const h = cmd('escape', o); if (!commentsEscape(h)) laserOffBy(h); endAfterFrames(h) },
  },
}
const rowsNow = (): Row[] => (PUBLISHED ? (SOURCE_REVEALED ? [penRow, laserRow] : [penRow]) : rows())

const rows = (): Row[] => {
  const cap = useJamCapture.getState()
  const ui = useJamUi.getState()
  const panelCard = cardById(ui.panel?.id)
  return [
    // focus review (spec 41): its own row, first - the review row below is off while it is open
    focusRow(ui),
    penRow,
    laserRow,
    { // a session sheet open: the start sheet's ⏎ starts; Esc closes either (the wrap-up's field keeps its own keys)
      on: () => ui.sheet === 'start' || ui.sheet === 'wrap',
      keys: {
        Enter: (o) => {
          if (ui.sheet === 'start') { void endOnOk(cmd('jam-start', o), startSession()); return }
          const h = cmd('jam-wrap-send', o)
          if (wrapWrite.current) wrapWrite.current(h); else h.fail('refused')
        },
        Escape: (o) => { cmd('jam-sheet-close', o); ui.setSheet(null) },
        // over the wrap-up, no new capture starts (it would miss the record): close the sheet first
        ...(ui.sheet === 'wrap' ? { s: (o: CmdOpts) => { cmd('jam-capture', o).fail('refused'); useStore.getState().toast('the session is wrapping up - close the sheet (Esc) to capture again') } } : {}),
      },
    },
    { // a read-back open
      on: () => ui.panel?.kind === 'capture' && panelCard?.state === 'draft',
      keys: {
        Enter: (o) => void endOnOk(cmd('jam-confirm', o), decideDraft(panelCard!.id, 'confirm')),
        k: (o) => void endOnOk(cmd('jam-keep', o), decideDraft(panelCard!.id, 'keep')),
        r: (o) => void endOnOk(cmd('jam-resume', o), resumeDraft(panelCard!.id)),
        // a laser on: Esc turns it off first - never a drop by the way
        Escape: (o) => { if (laserOff(o)) return; void endOnOk(cmd('jam-drop', o), decideDraft(panelCard!.id, 'drop')) },
      },
    },
    { // the notes card open (in its field, the field handles its own keys)
      on: () => cap.noteOpen,
      keys: {
        Escape: (o) => { cmd('jam-notes-close', o); cap.setNoteOpen(false) },
        n: (o) => sync(cmd('jam-notes', o), () => window.dispatchEvent(new CustomEvent('mv-jam-note-focus'))),
      },
    },
    { // a capture open
      on: () => !!cap.current,
      keys: {
        e: (o) => sync(cmd('jam-end', o), () => cap.end()),                  // straight to the queue
        'Shift+e': (o) => sync(cmd('jam-end-review', o), () => cap.end(true)),      // stop to review: its read-back opens
        s: (o) => { const h = cmd('jam-capture', o); cap.start(); h.fail('refused') },   // one at a time: it says to end this one first
        // T: the Target; ⌥T: inspect - a Target click inside a capture is its pick either way (frames forward it while
        // interacting). Neither exists where the source is not revealed (spec 40 10.2: every Target entry keeps that check)
        t: (o) => { const h = cmd('laser', o); if (!SOURCE_REVEALED) { h.noop('stripped'); return } void import('./comments-store.ts').then(({ useComments }) => useComments.getState().setMode(false)); useStore.getState().toggleLaser(false) },
        'Alt+t': (o) => { const h = cmd('inspect', o); if (!SOURCE_REVEALED) { h.noop('stripped'); return } void import('./comments-store.ts').then(({ useComments }) => useComments.getState().setMode(false)); useStore.getState().toggleLaser(true) },
        // L: the laser (spec 40 10.2) - owned here so a capture turns it on from inside a frame too; a stroke drawn
        // while a capture records is the capture's (section 5)
        l: (o) => laserKeyDown({ menu: keyNow?.menu }, o),
        n: (o) => sync(cmd('jam-notes', o), () => { cap.setNoteOpen(true); window.dispatchEvent(new CustomEvent('mv-jam-note-focus')) }),
        // no frame to picture, or at its limit: nothing was asked for (a picture asked for moves the capture's tick)
        i: (o) => { const h = cmd('jam-picture', o); const was = useJamCapture.getState().tick; cap.picture(); if (useJamCapture.getState().tick === was) h.fail('refused'); else endAfterFrames(h) },
        // a laser on: Esc turns it off first - the recording goes on
        Escape: (o) => { if (laserOff(o)) return; sync(cmd('jam-drop', o), () => cap.drop()) },
      },
    },
    { // a review open - the card (focus review has its own row, first; the folded head the next one)
      on: () => ui.panel?.kind === 'review' && !!panelCard && !ui.focus && !ui.fold,
      keys: {
        Enter: (o) => {
          if (ui.moreOpen) { cmd('jam-good', o).noop('more-open'); return }
          void decideAndNext(panelCard!.id, 'good', o)
        },
        'Shift+Enter': (o) => { const h = cmd('jam-more', o); if (reviewBusy()) { h.noop('busy'); return } sync(h, () => ui.setMoreOpen(true)) },
        ArrowRight: (o) => void decideAndNext(panelCard!.id, 'later', o),
        ArrowLeft: (o) => { stepReview(-1, cmd('jam-back', o)) },
        // B flips on a frame page; page 0 (the overview) has no Both / Before / After - nothing to switch
        b: (o) => { const h = cmd('jam-before-after', o); if (pagesOf(panelCard!)[ui.page] === 'answer') { h.noop('overview'); return } sync(h, () => ui.flip()) },
        'Alt+ArrowLeft': (o) => toPage(ui.page - 1, pagesNow(panelCard), o),
        'Alt+ArrowRight': (o) => toPage(ui.page + 1, pagesNow(panelCard), o),
        f: (o) => openFocus(o),
        // Give feedback: a capture's run only - a session record is improved through its own Quick fix
        ...(panelCard?.kind === 'capture' ? { s: (o: CmdOpts) => void giveFeedback(panelCard!.id, o) } : {}),
        Escape: (o) => {
          // the menu or the name popover first; then the composer - closed, its draft kept (spec 41); then the card
          if (ui.menu) { sync(cmd('jam-menu', o), () => ui.setMenu(false)); return }
          if (ui.pop) { sync(cmd('jam-frames', o), () => ui.setPop(false)); return }
          if (ui.moreOpen) { sync(cmd('jam-field-discard', { ...o, arg: 'more' }), () => ui.setMoreOpen(false)); return }
          cmd('jam-close', o); ui.close()
        },
      },
    },
    { // the review folded to its head (spec 41 section 5): S records feedback on the run, F goes back to the review
      on: () => ui.panel?.kind === 'review' && !!panelCard && ui.fold === 'head' && !ui.focus,
      keys: {
        ...(panelCard?.kind === 'capture' ? { s: (o: CmdOpts) => void giveFeedback(panelCard!.id, o) } : {}),
        f: (o) => foldBack(o),
      },
    },
    { // the thread panel open (a notice's thread no card can show): Esc closes it
      on: () => ui.panel?.kind === 'thread',
      keys: { Escape: (o) => { if (laserOff(o)) return; cmd('jam-close', o); ui.close() } },
    },
    { // the lane has the keyboard
      on: () => ui.laneKeys,
      keys: (() => {
        const list = lane()
        // the stops as the lane shows them: done tiles folded into one group (two or more), or led by the collapse tile -
        // a refused capture's tile among them, in its place
        const { stops, done } = doneFold(laneStops(), ui.doneOpen)
        // acting keys act only on the tile you can see selected - never on a fallback
        const i = ui.selected ? stops.indexOf(ui.selected) : -1
        const sel = i >= 0 ? list.find((c) => c.id === stops[i]) : undefined
        // a refused capture's tile selected: no card - its menu (Save the record, Discard) is what it does
        const kept = i >= 0 && !sel && useJamCapture.getState().refused.includes(stops[i]) ? stops[i] : undefined
        const move = (h: CmdHandle, d: number) => {
          const n = i < 0 ? stops[stops.length - 1] : stops[Math.min(stops.length - 1, Math.max(0, i + d))]
          if (!n || n === ui.selected) h.noop('end'); else sync(h, () => ui.select(n))
        }
        return {
          ArrowLeft: (o: CmdOpts) => move(cmd('jam-lane-move', o), -1), ArrowRight: (o: CmdOpts) => move(cmd('jam-lane-move', o), 1),
          Enter: (o: CmdOpts) => {
            if (stops[i] === DONE_GROUP) { cmd('jam-done-fold', { ...o, arg: 'open' }); ui.setDoneOpen(true, done.map((c) => c.id)) }
            else if (stops[i] === DONE_CLOSE) { cmd('jam-done-fold', { ...o, arg: 'fold' }); ui.setDoneOpen(false, done.map((c) => c.id)) }
            else if (kept) { const h = cmd('jam-open', o); if (jamSurface.tileMenu(kept)) endAfterFrames(h); else h.fail('refused') }
            else { const h = cmd('jam-open', o); if (sel) void endOnOk(h, openTile(sel.id)); else h.noop('no-selection') }
          },
          'Meta+Enter': (o: CmdOpts) => { const h = cmd('jam-do-next', o); if (sel?.state === 'queued') void endOnOk(h, act(sel, 'first')); else h.noop('not-queued') },
          k: (o: CmdOpts) => {
            const h = cmd('jam-keep', o)
            if (sel?.state === 'draft') void endOnOk(h, decideDraft(sel.id, 'keep'))
            else if (sel?.state === 'queued') void endOnOk(h, act(sel, 'keep'))
            else h.noop('not-keepable')
          },
          Backspace: (o: CmdOpts) => {
            const h = cmd('jam-drop', o)
            if (kept) { if (discardRefused(kept)) endAfterFrames(h); else h.fail('refused') }
            else if (sel) void endOnOk(h, act(sel, 'drop'))
            else h.noop('no-selection')
          },
          Escape: (o: CmdOpts) => { cmd('jam-close', o); ui.setLaneKeys(false) },
        }
      })(),
    },
    { // always (no field focused) - only where Jam runs: with `jam: false` or no agent the server takes no
      // capture, and the toolbar shows no Jam button either
      on: () => !PUBLISHED && !!CONFIG.jam,
      keys: {
        s: (o) => { const h = cmd('jam-capture', o); void startCapture().then(() => endOnRecording(h)) },
        j: (o) => pressJ(cmd('jam-session', o)),
        q: (o) => {
          const h = cmd('jam-lane', o)
          // a refused capture's tile is on the lane too: Q reaches it, in play as well (code review r3 #1)
          const list = laneStops()
          if (!list.length) { h.noop('empty'); return }
          sync(h, () => { ui.setLaneKeys(!ui.laneKeys); if (!ui.selected) ui.select(list[list.length - 1].id) })
        },
        v: (o) => {
          const h = cmd('jam-next-review', o)
          const n = walkReview(null, 1)
          if (n) sync(h, () => { ui.open({ kind: 'review', id: n.id }); reveal(n); ui.follow() })
          else { h.noop('nothing-to-review'); useStore.getState().toast('nothing to review') }
        },
      },
    },
  ]
}

/** Apply Jam's key if a state takes it. True when it did - the caller stops there, and its row recorded the command;
 *  false records nothing. `from`: where the key arrived (#50): the shell, a frame's `sh:key`, the stage's. */
export function jamKey(k: KeyIn, from: CmdIn = 'shell'): boolean {
  const d = descriptor(k)
  // L, T and ⌥T never act on an auto-repeat (spec 40 10.1): taken, and nothing happens
  if (k.repeat && (d === 'l' || d === 't' || d === 'Alt+t')) return rowsNow().some((r) => r.on() && !!r.keys[d])
  for (const row of rowsNow()) {
    if (!row.on()) continue
    const f = row.keys[d] ?? (d.length === 1 ? row.keys[d] : undefined)
    if (f) { keyNow = k; try { f({ via: 'key', in: from, keys: d }) } finally { keyNow = null } syncOwned(); return true }
  }
  return false
}

/** A key's auto-repeat, which the window's handlers never give `jamKey`: while focus review is open it is taken and
 *  does nothing (a held U or G never reaches Tidy or next-new behind it, held arrows never step play's screens; the
 *  first press already did what the key does). Tab and ⌘ / Ctrl keys pass, as in its row. */
export function jamRepeat(k: KeyIn): boolean {
  if (PUBLISHED || !useJamUi.getState().focus) return false
  return !!focusRow(useJamUi.getState()).keys[descriptor(k)]
}

/** Mirror the keys owned right now into the frames. Called whenever a state may have changed. */
export function syncOwned() {
  const owned = new Set<string>()
  for (const row of rowsNow()) if (row.on()) for (const k of Object.keys(row.keys)) owned.add(k)
  // Space: the laser's pan, or focus review's hold (spec 41 section 4 - its row takes it, from a frame too)
  if (spacePans() || (!PUBLISHED && useJamUi.getState().focus)) owned.add(' ')
  setOwnedKeys([...owned], modeLetters())
}

/** Space while the laser owns the canvas's pointer (spec 40 10.3, "holding Space pans"): the keyboard may still be in a
 *  frame - the laser turned on from inside a recording frame, or with K in a drawing - where Space would never reach
 *  the shell, so `body.sh-space` would never come on. The frames forward it then (down as `sh:key`, up as `sh:keyup`,
 *  latched), and the canvas's space-pan takes it (Canvas.tsx). Never in play or a drawing in play: no camera there, and
 *  Space is a slide's. A row it is not: the shell's own Space is the canvas's handler, never a command of its own. */
const spacePans = () => laserOn() && !useStore.getState().play && !useDrawPlay.getState().at

/** The letters of the shell modes on right now (spec 40 10.2): a drawing being edited gives up only these of its own
 *  letters - T while the Target is on, so T turns it off from inside the drawing; and while a capture records, the
 *  capture row's own (E send, N note, I picture, T the Target, L the laser - the build note of 27 Nov: sending a capture
 *  from inside a drawing you are editing must work; Excalidraw's E and I wait until it ends). Every other owned plain
 *  letter (the always-on S J Q V...) stays Excalidraw's while it edits. */
export const CAPTURE_LETTERS = ['e', 'n', 'i', 't', 'l']
export function modeLetters(): string[] {
  const s = useStore.getState()
  const capturing = !PUBLISHED && !!useJamCapture.getState().current
  return [...new Set([...(s.laser ? ['t'] : []), ...(laserOn() ? ['l'] : []), ...(capturing ? CAPTURE_LETTERS : [])])]
}

if (typeof window !== 'undefined' && (import.meta as any).env?.DEV) void import('./canvas/ctl.ts').then(({ canvasCtl }) => { (window as any).__mvJamCanvas = canvasCtl })

if (typeof window !== 'undefined') {
  if (!PUBLISHED) {
    // a feedback capture dropped - the head's ×, Esc, any other way: its run is undecided again (the round's `feedback`
    // item for that card + batch goes). A drop is the capture gone with its record; an end keeps the record to send it
    useJamCapture.subscribe((st, p) => {
      if (!p.current || st.current || st.caps[p.current]) return
      const r = p.caps[p.current]?.reviewing
      const ui = useJamUi.getState()
      if (r && ui.round?.items.some((i) => i.card === r.card && i.batch === r.batch && i.verdict === 'feedback')) {
        ui.setRound({ items: ui.round.items.filter((i) => !(i.card === r.card && i.batch === r.batch && i.verdict === 'feedback')) })
      }
    })
    // the states live in three stores: any change may change what is owned
    useJamCapture.subscribe(syncOwned)
    useJamUi.subscribe(syncOwned)
    useJamQueue.subscribe(syncOwned)
  }
  // and the laser (its keys are owned while it is on - on a published canvas too)
  useStore.subscribe((s, p) => { if (s.laser !== p.laser || s.laserInspect !== p.laserInspect || !s.play !== !p.play) syncOwned() })
  useDrawPlay.subscribe((s, p) => { if (s.at !== p.at) syncOwned() })
  // and the laser's (spec 40: L and Esc owned while it is on - everywhere, a published canvas too)
  useLaser.subscribe((s, p) => { if (s.on !== p.on) syncOwned() })
}
