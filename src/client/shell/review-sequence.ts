/**
 * The review's model (spec 41 sections 3 and 4), pure - no React, no stores: which pages a run's review has, the four
 * verdicts, the B view's cycle, how two pictures share a stage, the All reviewed line, the run's frames for the canvas
 * fit, and the review round's next and previous. The card (jam-panel.tsx) and focus review (jam-focus.tsx) both read it.
 */
import type { JamCard } from './jam-queue.ts'
import type { CmdName } from './commands.ts'

export type Shot = NonNullable<JamCard['shots']>[number]
export type View = 'both' | 'before' | 'after'
/** What a decision is recorded as in the round: Approve all changes, Keep for later, Quick fix, Give feedback. */
export type RoundVerdict = 'good' | 'later' | 'more' | 'feedback'
export interface RoundItem { card: string; batch: string; verdict: RoundVerdict }
export interface Round { items: RoundItem[] }

// ---- pages ---------------------------------------------------------------------------------------------------------

/** A frame's page: its pictures and what the page says about them. `noAfter`: "No picture" in the After's place;
 *  `noBefore`: "No before picture" (a frame that is not new); `gone`: "Not on the canvas now" after the name (View and
 *  the canvas fit skip it). */
export interface FramePage {
  frame: string
  before?: string
  after?: string
  new?: true
  noAfter?: true
  noBefore?: true
  gone?: true
}
export type Page = 'answer' | FramePage

/** "Which frames get pages" (spec 41 section 3): a page per shot the run changed (`!same`), in the shots' order - zero
 *  of them means no frame pages, even when unchanged shots exist (never `changedShots()`'s fall-back to every shot).
 *  New only from `shot.new`, never from a missing Before. `onCanvas`: whether a frame is on the canvas now (absent: all
 *  are). */
export function framePages(card: Pick<JamCard, 'shots'>, onCanvas?: (frame: string) => boolean): FramePage[] {
  return (card.shots ?? []).filter((s) => !s.same).map((s) => ({
    frame: s.frame,
    ...(s.before ? { before: s.before } : {}),
    ...(s.after ? { after: s.after } : {}),
    ...(s.new ? { new: true as const } : {}),
    ...(!s.after ? { noAfter: true as const } : {}),
    ...(!s.before && !s.new ? { noBefore: true as const } : {}),
    ...(onCanvas && !onCanvas(s.frame) ? { gone: true as const } : {}),
  }))
}

/** The review's pages: the answer (page 0) first when 2 or more frames changed, then a page per changed frame; one
 *  changed frame is that frame's page alone; none is `[]` - the reply only. `shots` stands in for the card's. */
export function pagesOf(card: Pick<JamCard, 'shots'>, shots: JamCard['shots'] = card.shots, onCanvas?: (frame: string) => boolean): Page[] {
  const frames = framePages({ shots }, onCanvas)
  return frames.length >= 2 ? ['answer', ...frames] : frames
}

/** The run's frames, for the canvas fit and the Quick fix chips: the card's frames, then its changed shots' frames
 *  (a frame the run made is among them), each once. */
export function roundFrames(card: Pick<JamCard, 'frames' | 'shots'>): string[] {
  return [...new Set([...card.frames, ...(card.shots ?? []).filter((s) => !s.same).map((s) => s.frame)])]
}

// ---- verdicts ------------------------------------------------------------------------------------------------------

export interface Verdict {
  id: 'feedback' | 'quick' | 'later' | 'good'
  /** the button's words */
  label: string
  /** the tooltip's words; `key` follows them at .55 (Tip's `keys`) */
  tip: string
  /** the key as the tooltip shows it */
  key: string
  /** the key as `jamKey`'s rows name it (jam-keys.ts `descriptor`) */
  keys: string
  /** the command a click or the key records */
  cmd: CmdName
  /** what the round records once it went through */
  verdict: RoundVerdict
}

/** The verdict row, left to right (spec 41 section 3): Give feedback (the one primary) · Quick fix | Keep for later ·
 *  Approve all changes. No key on any button: the keys are in the tooltips. */
export const VERDICTS: readonly Verdict[] = [
  { id: 'feedback', label: 'Give feedback', tip: 'Give feedback', key: 'S', keys: 's', cmd: 'jam-give-feedback', verdict: 'feedback' },
  { id: 'quick', label: 'Quick fix', tip: 'Quick fix', key: '⇧⏎', keys: 'Shift+Enter', cmd: 'jam-more', verdict: 'more' },
  { id: 'later', label: 'Keep for later', tip: 'Keep for later', key: '→', keys: 'ArrowRight', cmd: 'jam-later', verdict: 'later' },
  { id: 'good', label: 'Approve all changes', tip: 'Approve all changes', key: '⏎', keys: 'Enter', cmd: 'jam-good', verdict: 'good' },
]

/** B: Both -> Before -> After -> Both. */
export const nextView = (v: View): View => (v === 'both' ? 'before' : v === 'before' ? 'after' : 'both')

// ---- layout --------------------------------------------------------------------------------------------------------

export interface Size { w: number; h: number }
export interface Layout {
  dir: 'row' | 'column'
  /** each picture's size as shown, in the pictures' order */
  boxes: Size[]
  gap: number
}

/** The gaps (spec 41 sections 3 and 4): two desktop frames side by side in focus review run edge to edge with 24 px at
 *  the left, between and at the right; narrower pictures (phones) centre 32 px apart; in the card's well, 10. */
export const GAP = { focusWide: 24, focusNarrow: 32, well: 10 } as const

const fit = (p: Size, cell: Size): Size => {
  if (p.w <= 0 || p.h <= 0 || cell.w <= 0 || cell.h <= 0) return { w: 0, h: 0 }
  const s = Math.min(cell.w / p.w, cell.h / p.h)
  return { w: p.w * s, h: p.h * s }
}

/** How `pictures` share `stage`: side by side or stacked, whichever shows each picture larger (the smaller of the two
 *  layouts' smallest picture loses; a tie goes to the larger total, then to side by side). `gap` between pictures,
 *  `edge` at the stage's sides (24 in focus review for wide frames, else 0). One picture: as large as the stage allows. */
export function bestLayout(stage: Size, pictures: Size[], gap: number, edge = 0): Layout {
  const n = pictures.length
  if (!n) return { dir: 'row', boxes: [], gap }
  const inner = { w: Math.max(0, stage.w - 2 * edge), h: Math.max(0, stage.h) }
  const row = pictures.map((p) => fit(p, { w: (inner.w - gap * (n - 1)) / n, h: inner.h }))
  if (n === 1) return { dir: 'row', boxes: row, gap }
  const col = pictures.map((p) => fit(p, { w: inner.w, h: (inner.h - gap * (n - 1)) / n }))
  const least = (b: Size[]) => Math.min(...b.map((x) => x.w * x.h))
  const total = (b: Size[]) => b.reduce((a, x) => a + x.w * x.h, 0)
  const r = least(row), c = least(col)
  const pickCol = c > r + 0.5 || (Math.abs(c - r) <= 0.5 && total(col) > total(row) + 0.5)
  return pickCol ? { dir: 'column', boxes: col, gap } : { dir: 'row', boxes: row, gap }
}

/** Focus review's frame page: two wide pictures side by side edge to edge (24 / 24 / 24) when their width is what
 *  limits them; otherwise (phones) centred, 32 apart. */
export function focusLayout(stage: Size, pictures: Size[]): Layout & { edge: number } {
  const wide = bestLayout(stage, pictures, GAP.focusWide, GAP.focusWide)
  const cellW = (stage.w - 2 * GAP.focusWide - GAP.focusWide * (pictures.length - 1)) / Math.max(1, pictures.length)
  if (wide.dir === 'row' && wide.boxes.every((b) => b.w >= cellW - 0.5)) return { ...wide, edge: GAP.focusWide }
  return { ...bestLayout(stage, pictures, GAP.focusNarrow), edge: 0 }
}

// ---- All reviewed --------------------------------------------------------------------------------------------------

export type Tally = Record<RoundVerdict, number>
export const tally = (items: readonly RoundItem[]): Tally => {
  const t: Tally = { good: 0, later: 0, more: 0, feedback: 0 }
  for (const i of items) t[i.verdict]++
  return t
}

/** All reviewed's one line, zeros left out: "5 reviews · 3 approved · 1 kept for later · 1 quick fix sent to Claude
 *  Code · 1 with feedback". `agent`: who the quick fixes went to. */
export function summaryLine(t: Tally, agent = 'Claude Code'): string {
  const n = t.good + t.later + t.more + t.feedback
  if (!n) return ''
  return [
    `${n} review${n === 1 ? '' : 's'}`,
    t.good ? `${t.good} approved` : '',
    t.later ? `${t.later} kept for later` : '',
    t.more ? `${t.more} quick fix${t.more === 1 ? '' : 'es'} sent to ${agent}` : '',
    t.feedback ? `${t.feedback} with feedback` : '',
  ].filter(Boolean).join(' · ')
}

// ---- the round -----------------------------------------------------------------------------------------------------

const decided = (round: Round | null, c: Pick<JamCard, 'id' | 'batch'>) =>
  !!round && round.items.some((i) => i.card === c.id && i.batch === (c.batch ?? ''))

/** The next (`step` 1) or previous (-1) undecided review after `from`, in `list`'s (lane) order: a card whose `card +
 *  batch` is in the round's items is skipped (one that ran again has a new batch and comes back). `null` at the end.
 *  `list`: the reviews as the lane shows them; `from` missing from it (it left review), the walk starts at the end
 *  behind it - the first for 1, the last for -1. */
export function nextInRound<T extends Pick<JamCard, 'id' | 'batch'>>(list: readonly T[], round: Round | null, from: string | null, step: 1 | -1 = 1): T | null {
  const at = from ? list.findIndex((c) => c.id === from) : -1
  let i = at < 0 ? (step === 1 ? 0 : list.length - 1) : at + step
  for (; i >= 0 && i < list.length; i += step) if (!decided(round, list[i])) return list[i]
  return null
}
