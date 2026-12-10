/**
 * Live Jam 0.45 board layout state (spec 45): the board-file fields it adds, how each is read, and the switch. Pure, so
 * the page, the CLI, the daemon and the dev server read them the same way.
 *
 * - `arranged: true` - the owner moved a frame by hand (L8). The page sets it on a drag, saves it, and only Tidy (U)
 *   clears it. It is the page's: not in boards.ts AUTHOR_FIELDS, so a page save without it clears it. `boards tidy`
 *   refuses an arranged board, and the page's automatic tidies only place nodes that have no position there.
 * - `tidied: { at, why, by? }` - the last tidy (L5): the orchestrator's `boards tidy`, or (`by: 'marver'`, spec 46 D1)
 *   the daemon's own after a Live Jam run with no session. In AUTHOR_FIELDS, so page saves keep it. A page that loads a
 *   newer `at` than it has seen says so once.
 * - `laidOut` - the Doc sizes a composed board's positions were laid out around (store.ts sizeRecord), which
 *   `boards tidy` now writes with its positions (Codex r4-6).
 */

/** The board-file fields spec 45 reads and writes. */
export interface BoardLayoutFields {
  arranged?: true
  tidied?: Tidied
  laidOut?: Record<string, string>
}
/** `by: 'marver'`: the daemon tidied after a spawned run (spec 46 D1); absent: a session's `boards tidy`. */
export interface Tidied { at: string; why: string; by?: 'marver' }

/** The longest `why` a tidy keeps (one line, said in the toast and the check's state line). */
export const TIDY_WHY_MAX = 200

/** `arranged`, read strictly: only `true` counts. */
export const readArranged = (v: unknown): boolean => v === true

/** `tidied`, read leniently: an `at` that parses as a time and a one-line `why`; anything else reads as absent. */
export function readTidied(v: unknown): Tidied | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined
  const o = v as { at?: unknown; why?: unknown; by?: unknown }
  if (typeof o.at !== 'string' || !Number.isFinite(Date.parse(o.at))) return undefined
  const why = typeof o.why === 'string' ? o.why.replace(/\s+/g, ' ').trim().slice(0, TIDY_WHY_MAX) : ''
  return { at: o.at, why, ...(o.by === 'marver' ? { by: 'marver' as const } : {}) }
}

/** `laidOut`, read as the page reads it (store.ts readLaidOut): key -> "WxH", anything else dropped. */
export function readLaidOutField(v: unknown): Record<string, string> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null
  const out: Record<string, string> = {}
  for (const [k, wh] of Object.entries(v)) if (typeof wh === 'string' && /^\d+x\d+$/.test(wh)) out[k] = wh
  return out
}

/** The switch (L12), one rule for every reader: on unless Live Jam is off, `jam.layout` is false, or the canvas is a
 *  published one. The server's form is layout-state.ts `layoutOn(config)`; the page passes `CONFIG.jam` and
 *  `PUBLISHED`. */
export const jamLayoutOn = (jam: { layout?: boolean } | null | undefined, published = false): boolean =>
  !published && !!jam && jam.layout !== false
