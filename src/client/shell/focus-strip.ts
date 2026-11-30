/**
 * Focus review's bottom row (spec 41 section 4), pure: the filmstrip's tiles and how many show, where a long strip
 * scrolls so the active tile sits in the middle, and what gives way in a narrow window (the ghosts' labels first, then
 * the filmstrip to its count button - under 720 px, or wherever the strip and the compact pill do not fit). jam-focus.tsx draws it; test/focus-strip.test.ts checks the maths.
 */

/** The strip's sizes, from the frames (frame 24, 25, 26). */
export const STRIP = {
  /** a desktop frame's tile; the answer tile is the same */
  tile: { w: 64, h: 40 },
  /** a phone frame's tile (taller than wide); the answer tile beside phones is 40 x 56 */
  phone: { w: 26, h: 56 },
  phoneAnswer: { w: 40, h: 56 },
  gap: 6,
  /** the raised tile's margin each side (`margin: 0 5px`): it grows 1.12 without covering its neighbours */
  raised: 5,
  /** more frames than this: the strip masks its ends and scrolls, the count button follows it */
  max: 9,
  /** the mask at each end of a long strip */
  mask: 40,
  /** the count button after a long strip (30 px tall; its width is its words', about this) */
  count: 78,
  /** the bottom row's sides (on the stage's 24 px edges) and the least room between the strip and the verdicts */
  edge: 24,
  between: 48,
  /** under this window width the filmstrip gives way to the count button alone */
  narrow: 720,
} as const

export interface Tile { w: number; h: number }

/** A frame's tile: a phone's (taller than wide) or a desktop's, from its picture's shape (`w / h`; unknown: desktop). */
export const tileOf = (aspect?: number): Tile => (aspect && aspect < 1 ? STRIP.phone : STRIP.tile)

/** The strip's tiles in order - the answer first when page 0 exists - and its whole width (gaps and the raised tile's
 *  margins included). `phone`: the answer tile takes the phones' height. */
export function stripTiles(frames: Tile[], answer: boolean): { tiles: Tile[]; width: number } {
  const phone = frames.some((t) => t.h > t.w)
  const tiles = [...(answer ? [phone ? STRIP.phoneAnswer : STRIP.tile] : []), ...frames]
  const width = tiles.reduce((a, t) => a + t.w, 0) + STRIP.gap * Math.max(0, tiles.length - 1) + (tiles.length ? 2 * STRIP.raised : 0)
  return { tiles, width }
}

/** A long strip (more than nine frames) shows about nine: its view is nine desktop tiles wide. */
export const longStrip = (frames: number): boolean => frames > STRIP.max
export const stripView = (): number => STRIP.max * STRIP.tile.w + (STRIP.max - 1) * STRIP.gap + 2 * STRIP.raised

/** Where a long strip scrolls: the active tile's centre in the middle of the view, never past either end. `centre`: the
 *  active tile's centre from the strip's start; `view`: the view's width; `content`: the strip's whole width. */
export function stripScroll(centre: number, view: number, content: number): number {
  const max = Math.max(0, content - view)
  return Math.min(max, Math.max(0, centre - view / 2))
}

/** The active tile's centre from the strip's start, for `stripScroll`. */
export function tileCentre(tiles: Tile[], active: number): number {
  let x = 0
  for (let i = 0; i < tiles.length; i++) {
    // the raised tile takes its margins: the tiles before it stay where they were
    if (i === active) return x + STRIP.raised + tiles[i].w / 2
    x += tiles[i].w + STRIP.gap
  }
  return x
}

/** Which tiles a long strip shows whole at `scroll` (indices, first and last): what "about nine" means. */
export function shownTiles(tiles: Tile[], active: number, scroll: number, view: number): [number, number] {
  let x = 0, first = -1, last = -1
  for (let i = 0; i < tiles.length; i++) {
    const w = tiles[i].w + (i === active ? 2 * STRIP.raised : 0)
    const l = x - scroll, r = l + w
    if (l >= -0.5 && r <= view + 0.5) { if (first < 0) first = i; last = i }
    x += w + STRIP.gap
  }
  return [first, last]
}

export interface BottomFit {
  /** the strip of tiles, the count button alone (a narrow window), or nothing (a one-page review) */
  strip: 'film' | 'count' | 'none'
  /** the count button after the strip (a long strip) */
  count: boolean
  /** the ghosts show their glyph only, their labels in the tooltips */
  glyphs: boolean
}

/** What the bottom row shows in a window `width` wide: the filmstrip `strip` px wide (its view, for a long one), the
 *  verdict pill `pill` px wide with its labels and `compact` px with its glyphs only (unmeasured: taken to fit). Under 720 px
 *  the strip gives way to the count button; when the strip (or the count) plus the pill plus 48 px do not fit between
 *  the row's 24 px edges, the ghosts drop their labels first - and when even the compact pill leaves the strip no room,
 *  the strip gives way to the count button, so the verdicts never leave the window. A one-page review has no strip. */
export function bottomFit(o: { width: number; pages: number; frames: number; strip: number; pill: number; compact?: number }): BottomFit {
  if (o.pages <= 1) return { strip: 'none', count: false, glyphs: o.pill + 2 * STRIP.edge > o.width }
  const room = o.width - 2 * STRIP.edge
  const counted = { strip: 'count', count: true, glyphs: STRIP.count + o.pill + STRIP.between > room } as const
  if (o.width < STRIP.narrow) return counted
  const long = longStrip(o.frames)
  const strip = long ? stripView() + STRIP.gap + STRIP.count : o.strip
  if (strip + o.pill + STRIP.between <= room) return { strip: 'film', count: long, glyphs: false }
  if (o.compact === undefined || strip + o.compact + STRIP.between <= room) return { strip: 'film', count: long, glyphs: true }
  return counted
}
