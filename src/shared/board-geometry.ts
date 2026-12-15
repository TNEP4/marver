/**
 * Board geometry (spec 45 L13): the one pure rule set for where frames go on a board, shared by the page (store.ts),
 * `boards pin` / `place` (boards.ts), `boards tidy` (the daemon), the layout lint (board-lint.ts) and the deck PDF's
 * plan (pdf.ts). Pure: no fs, no React, no zustand - every input is handed in (src/server/board-geometry.ts reads the
 * files and builds a `GeoInput`).
 *
 * It holds the pure half of the sticky notes (spec 18) that the layout needs - note widths, which node hosts a scene's
 * note, `notesCramped`, `tidyNodes` - so the server never imports the page's notes.ts (which holds zustand state).
 * notes.ts re-exports them with the page's measured column heights as the default.
 */
import { slideSize } from '../client/const.ts'
import { parseLayout, tidy, type BoardLayout } from '../client/shell/tidy.ts'
import { stableNodeKey } from '../client/shell/keys.ts'
import { sha256 } from './sha256.ts'

// ---- notes (spec 18), the pure half -------------------------------------------------------------------------------

/** World px. A frame note is a column beside one frame; a scene note is wider, an intro. */
export const NOTE_W = 260
export const SCENE_NOTE_W = 380
/** The gutter between a note and its frame (the variant badge lives in the same gutter). */
export const NOTE_GAP = 24
/** The node header the canvas draws above a frame body (FrameNode's HEADER) - a node's card is
 *  `h + NODE_HEADER` tall, and that is the height a note beside it has to clear. */
export const NODE_HEADER = 28

/** The width tidy reserves in front of a node: its own note, and the scene note when this node
 *  hosts it - one column, so the wider of the two, never the sum. */
export function noteReserve(frameNote: boolean, sceneNote: boolean): number {
  const w = Math.max(frameNote ? NOTE_W : 0, sceneNote ? SCENE_NOTE_W : 0)
  return w ? w + NOTE_GAP : 0
}

/** The node that shows a scene's note: the scene's first node on the board in reading order -
 *  smallest y, then x, then original index (the deck rule), missing nodes skipped. Null when the
 *  scene has no node here. */
export function sceneNoteHost(
  nodes: readonly { key: string; frame: string; x: number; y: number; missing?: boolean }[],
  sceneOf: (frame: string) => string | undefined,
  scene: string,
): string | null {
  let best: { key: string; x: number; y: number; i: number } | null = null
  nodes.forEach((n, i) => {
    if (n.missing || sceneOf(n.frame) !== scene) return
    if (!best || n.y < best.y || (n.y === best.y && (n.x < best.x || (n.x === best.x && i < best.i)))) best = { key: n.key, x: n.x, y: n.y, i }
  })
  return best ? (best as { key: string }).key : null
}

/** A manifest as the note rules read it. */
export interface NoteManifest { frames: { id: string; scene: string; note?: string; variantGroup?: string; variant?: string }[]; scenes: { name: string; note?: string }[] }

/** True when a note has no room: another node stands inside the space in front of a noted node
 *  (its own note, or the scene's note it hosts) - beside its card, or below it where a note taller
 *  than its frame runs on. An obstacle is another node's card, or its own note column - the two rectangles, never
 *  their bounding box. Missing nodes block room but never host a note. `noteH` is the measured column extent (0 =
 *  not known), asked once per node, when its room is first needed. (notes.ts wraps it with the page's heights.) */
export function notesCramped(
  nodes: readonly { key: string; frame: string; x: number; y: number; w: number; h: number; missing?: boolean }[],
  manifest: { frames: { id: string; scene: string; note?: string }[]; scenes: { name: string; note?: string }[] } | null,
  noteH: (key: string) => number,
): boolean {
  if (!manifest) return false
  const byId = new Map<string, (typeof manifest.frames)[number]>()
  for (const f of manifest.frames) if (!byId.has(f.id)) byId.set(f.id, f)
  const entry = (id: string) => byId.get(id)
  const live = nodes.filter((n) => !n.missing)
  const hosts = new Set<string>()
  for (const s of manifest.scenes) {
    if (!s.note) continue
    const h = sceneNoteHost(live, (id) => entry(id)?.scene, s.name)
    if (h) hosts.add(h)
  }
  type N = (typeof nodes)[number]
  const card = (n: N): Rect => ({ x0: n.x, x1: n.x + n.w, y0: n.y, y1: n.y + n.h + NODE_HEADER })
  const room = (n: N): Rect | null => {
    const r = n.missing ? 0 : noteReserve(!!entry(n.frame)?.note, hosts.has(n.key))
    return r ? { x0: n.x - r, x1: n.x, y0: n.y, y1: n.y + Math.max(n.h + NODE_HEADER, noteH(n.key)) } : null
  }
  const rooms = new Map<N, Rect | null>()
  const roomOf = (n: N): Rect | null => { let r = rooms.get(n); if (r === undefined) rooms.set(n, r = room(n)); return r }
  return live.some((n) => {
    const mine = roomOf(n)
    if (!mine) return false
    return nodes.some((o) => {
      if (o === n) return false
      const theirs = roomOf(o)
      return hit(mine, card(o)) || (!!theirs && hit(mine, theirs))
    })
  })
}

/** What tidy sees of a board's nodes (spec 18): each with its scene, variant run, header-inclusive height, the note
 *  width to reserve in front (the frame's note, and the scene's on every member - tidy keeps the scene reserve on the
 *  first node it places) and its column's measured height. One rule for the canvas (store.ts tidyInput), the deck
 *  PDF's plan (pdf.ts) and `layoutBoard`. */
export function tidyNodes(
  nodes: readonly { key: string; frame: string; w: number; h: number }[],
  manifest: NoteManifest | null,
  noteH: (key: string) => number,
): { key: string; frame: string; scene: string; group?: string; variant?: string; w: number; h: number; noteW: number; sceneNoteW: number; noteH: number }[] {
  const entryOf = (id: string) => manifest?.frames.find((f) => f.id === id)
  const sceneNote = (scene: string) => !!manifest?.scenes.find((s) => s.name === scene)?.note
  return nodes.map((n) => {
    const f = entryOf(n.frame)
    const scene = f?.scene ?? ''
    return {
      key: n.key, frame: n.frame, scene, group: f?.variantGroup, variant: f?.variant, w: n.w, h: n.h + NODE_HEADER,
      noteW: noteReserve(!!f?.note, false), sceneNoteW: noteReserve(false, sceneNote(scene)), noteH: noteH(n.key),
    }
  })
}

// ---- the geometry input -------------------------------------------------------------------------------------------

/** A frame as the manifest lists it (design/manifest.json entries as they are). */
export interface GeoFrame {
  id: string; scene: string; slide?: boolean; viewport?: string; contentWidth?: number
  kind?: string; size?: { w: number; h: number }; variantGroup?: string; variant?: string; note?: string
}
/** One board node as its file holds it, keyed as the page keys it (`boardNodeKeys`). */
export interface GeoNode { key: string; frame: string; x?: number; y?: number; w?: number; h?: number; sizeMode?: string; placed?: boolean }
export type Viewports = Record<string, { width: number; height: number }>
/** Everything the geometry reads, handed in (src/server/board-geometry.ts builds it from the files). */
export interface GeoInput {
  nodes: GeoNode[]
  frames: GeoFrame[]
  /** every scene of the project (empty phase scenes too), with its note */
  scenes: { name: string; note?: string }[]
  viewports: Viewports
  /** committed Doc heights, `scene/frame@width`, as GET sizes hands the page (sizes.ts keptSizes). The page, whose
   *  nodes already carry their measured w/h, passes {} so each node keeps its own size. */
  heights: Record<string, number>
  /** a node's measured note column height (world px from its top); 0 = unknown, and the column counts as its card's height */
  noteH: (key: string, frame: string) => number
  /** the board file's raw `layout`, `sceneRows` and `auto` */
  layout: unknown; sceneRows?: unknown; auto?: boolean
}

/** Committed heights as a record (`scene/frame@width`), or the page's own lookup (measured, then committed). */
export type HeightsIn = Readonly<Record<string, number>> | ((frame: string, w: number) => number | undefined)
const heightOf = (heights: HeightsIn, frame: string, w: number): number | undefined =>
  typeof heights === 'function' ? heights(frame, w) : heights[`${frame}@${w}`]

/** A frame's size when its node does not say - the one rule for the canvas (store.ts defaultSize), `boards place`/`pin`
 *  and the deck PDF: a slide its stage (its declared viewport, else 1280x720), a drawing the size its file's header
 *  gives it (else 960x640), a content (Doc) frame its width (the declared viewport's, else its content width) and its
 *  committed height (else the viewport's height, else 3:4), anything else its viewport, else mobile, else 390x844; an
 *  unknown frame a phone. `auto`: a content frame - its height is measured, so its node saves no size. */
export function frameSize(f: GeoFrame | { id: string; slide?: boolean; viewport?: string; contentWidth?: number; kind?: string; size?: { w: number; h: number } } | undefined,
  viewports: Viewports, heights: HeightsIn): { w: number; h: number; auto: boolean } {
  if (!f) return { w: 390, h: 844, auto: false }
  const sl = slideSize(f, viewports)
  if (sl) return { w: sl.width, h: sl.height, auto: false }
  if (f.kind === 'draw') {
    const w = Number(f.size?.w), h = Number(f.size?.h)
    return { w: Number.isFinite(w) && w > 0 ? w : 960, h: Number.isFinite(h) && h > 0 ? h : 640, auto: false }
  }
  if (f.contentWidth) {
    const vp = viewports[f.viewport ?? '']
    const w = vp?.width ?? f.contentWidth
    return { w, h: heightOf(heights, f.id, w) ?? vp?.height ?? Math.round(w * 0.75), auto: true }
  }
  const vp = viewports[f.viewport ?? ''] ?? viewports.mobile ?? { width: 390, height: 844 }
  return { w: vp.width, h: vp.height, auto: false }
}

const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)

/** A node's size as the page hydrates it (store.ts boot, pdf.ts): its saved one, except an auto-sized content node
 *  whose height is known at its default width - it opens at its default size (a saved w/h there is a guess). */
export function nodeSize(n: { w?: unknown; h?: unknown; sizeMode?: unknown }, f: GeoFrame | undefined, viewports: Viewports, heights: HeightsIn): { w: number; h: number } {
  const d = frameSize(f, viewports, heights)
  const own = !!f?.contentWidth && n.sizeMode !== 'manual' && n.sizeMode !== 'device' && heightOf(heights, f.id, d.w) !== undefined
  return { w: !own && num(n.w) ? n.w : d.w, h: !own && num(n.h) ? n.h : d.h }
}

/** The keys the page gives a board file's nodes (store.ts boot): the file's own key, else - blank or a duplicate - one
 *  minted from board, frame and occurrence (keys.ts), so every reader names the same node the same way. One key per
 *  entry of `nodes` that has a frame; entries without one are skipped, as the page skips them. */
export function boardNodeKeys(board: string, nodes: readonly unknown[]): string[] {
  const seen = new Set<string>()
  const ordinals = new Map<string, number>()
  const out: string[] = []
  for (const raw of nodes) {
    const n = raw as { frame?: unknown; key?: unknown } | null
    if (!n || typeof n.frame !== 'string') continue
    let key = typeof n.key === 'string' && n.key ? n.key : ''
    if (!key || seen.has(key)) {
      let salt = ordinals.get(n.frame) ?? 0
      do { key = stableNodeKey(board, n.frame, salt++) } while (seen.has(key))
      ordinals.set(n.frame, salt)
    }
    seen.add(key)
    out.push(key)
  }
  return out
}

/** The legacy scene rows, read as the page reads them: lanes of scene names, empty lanes dropped. */
export function readSceneRows(v: unknown): string[][] | null {
  if (!Array.isArray(v)) return null
  const rows = v.map((r) => (Array.isArray(r) ? r.filter((x): x is string => typeof x === 'string') : [])).filter((r) => r.length)
  return rows.length ? rows : null
}

/** The recipe the page runs (store.ts effectiveLayout): the board's `layout`, else its scene rows as plain rows. */
export function effectiveFlow(layout: unknown, sceneRows: unknown, warn: (m: string) => void = () => {}): BoardLayout | undefined {
  const parsed = parseLayout(layout, warn)
  const rows = readSceneRows(sceneRows)
  return parsed ?? (rows ? { rows: rows.map((r) => [...r]) } : undefined)
}

/** A board the page lays out itself (store.ts composed): a recipe, scene rows, or the auto board. */
export const composedBoard = (b: { layout?: unknown; sceneRows?: unknown; auto?: unknown }): boolean =>
  !!effectiveFlow(b.layout, b.sceneRows) || b.auto === true

// ---- layoutBoard --------------------------------------------------------------------------------------------------

interface Rect { x0: number; x1: number; y0: number; y1: number }
const hit = (a: Rect, b: Rect) => a.x0 < b.x1 && a.x1 > b.x0 && a.y0 < b.y1 && a.y1 > b.y0

export interface BoardLayoutResult {
  /** where the layout puts every node it lays out (all but the held ones, which keep theirs) */
  positions: Map<string, { x: number; y: number }>
  /** how many of those are not where the file has them (or have no position there) */
  moved: number
  /** laid-out nodes whose card or note room would overlap a held node's (the held check, spec 45 Part 4) */
  heldOverlaps: { node: string; held: string }[]
  /** the recipe's problems, as tidy words them */
  warnings: string[]
}

/** The board laid out as the page lays it out when it tidies (store.ts tidyInput + tidy over effectiveLayout): held
 *  (`placed`) nodes stay where they are and the layout runs without them; an auto board first sheds the nodes whose
 *  frame is gone, as the page does at load. */
export function layoutBoard(g: GeoInput): BoardLayoutResult {
  const warnings: string[] = []
  const warn = (m: string) => { warnings.push(m) }
  const byId = new Map<string, GeoFrame>()
  for (const f of g.frames) if (!byId.has(f.id)) byId.set(f.id, f)
  const nodes = g.auto ? g.nodes.filter((n) => byId.has(n.frame)) : g.nodes
  const sized = nodes.map((n) => ({ n, ...nodeSize(n, byId.get(n.frame), g.viewports, g.heights) }))
  const laid = sized.filter((s) => s.n.placed !== true)
  const held = sized.filter((s) => s.n.placed === true)
  const frameOf = new Map(nodes.map((n) => [n.key, n.frame]))
  const input = tidyNodes(laid.map((s) => ({ key: s.n.key, frame: s.n.frame, w: s.w, h: s.h })), { frames: g.frames, scenes: g.scenes }, (k) => g.noteH(k, frameOf.get(k) ?? ''))
  const placed = laid.length ? tidy(input, effectiveFlow(g.layout, g.sceneRows, warn), warn, new Set(g.scenes.map((s) => s.name))) : []
  const positions = new Map(placed.map((p) => [p.key, { x: p.x, y: p.y }]))
  let moved = 0
  for (const s of laid) {
    const p = positions.get(s.n.key)
    if (p && (!num(s.n.x) || !num(s.n.y) || Math.abs(s.n.x - p.x) > 0.5 || Math.abs(s.n.y - p.y) > 0.5)) moved++
  }
  // the held check: every node at its place after the layout, its card and the note room in front of it
  const heldOverlaps: { node: string; held: string }[] = []
  if (held.length && laid.length) {
    const at = sized.map((s) => {
      const p = positions.get(s.n.key)
      return { key: s.n.key, frame: s.n.frame, x: p?.x ?? (num(s.n.x) ? s.n.x : 0), y: p?.y ?? (num(s.n.y) ? s.n.y : 0), w: s.w, h: s.h, missing: !byId.has(s.n.frame) }
    })
    const hosts = new Set<string>()
    for (const sc of g.scenes) {
      if (!sc.note) continue
      const h = sceneNoteHost(at, (id) => byId.get(id)?.scene, sc.name)
      if (h) hosts.add(h)
    }
    const rects = (a: (typeof at)[number]): Rect[] => {
      const card = { x0: a.x, x1: a.x + a.w, y0: a.y, y1: a.y + a.h + NODE_HEADER }
      const r = a.missing ? 0 : noteReserve(!!byId.get(a.frame)?.note, hosts.has(a.key))
      if (!r) return [card]
      return [card, { x0: a.x - r, x1: a.x, y0: a.y, y1: a.y + Math.max(a.h + NODE_HEADER, g.noteH(a.key, a.frame)) }]
    }
    const heldKeys = new Set(held.map((s) => s.n.key))
    const heldRects = at.filter((a) => heldKeys.has(a.key)).map((a) => ({ key: a.key, rs: rects(a) }))
    for (const a of at) {
      if (heldKeys.has(a.key)) continue
      const mine = rects(a)
      for (const h of heldRects) if (mine.some((m) => h.rs.some((r) => hit(m, r)))) heldOverlaps.push({ node: a.key, held: h.key })
    }
  }
  return { positions, moved, heldOverlaps, warnings }
}

/** The Doc sizes a layout was computed around (store.ts sizeRecord, the board file's `laidOut`): each auto content node
 *  whose height is known, by key, as "WxH". `boards tidy` writes it with the positions (Codex r4-6), so a page that
 *  opens the board does not reflow it again. */
export function laidOutOf(g: Pick<GeoInput, 'nodes' | 'frames' | 'viewports' | 'heights'>): Record<string, string> {
  const byId = new Map(g.frames.map((f) => [f.id, f]))
  const out: Record<string, string> = {}
  for (const n of g.nodes) {
    const f = byId.get(n.frame)
    if (!f?.contentWidth || n.sizeMode === 'manual' || n.sizeMode === 'device') continue
    const s = nodeSize(n, f, g.viewports, g.heights)
    if (g.heights[`${f.id}@${Math.round(s.w)}`] === undefined) continue
    out[n.key] = `${Math.round(s.w)}x${Math.round(s.h)}`
  }
  return out
}

// ---- write-time placement -----------------------------------------------------------------------------------------

/** The canvas tidy's in-lane gap from `a`'s right edge to `b`'s left edge (tidy.ts runBox + layoutFlow): the frame
 *  gutter of the wider card, plus the room for `b`'s own note in front of it. What `boards place --after a b` leaves,
 *  so the page's layout and the placement agree. */
export function laneGap(a: GeoFrame, b: GeoFrame, g: Pick<GeoInput, 'viewports' | 'heights'>): number {
  const wa = frameSize(a, g.viewports, g.heights).w, wb = frameSize(b, g.viewports, g.heights).w
  return Math.max(140, Math.max(wa, wb) * 0.12) + noteReserve(!!b.note, false)
}

const isSpace = (x: unknown): x is { space: number } => !!x && typeof x === 'object' && !Array.isArray(x)

/** A band for a scene new to the board, on the board's own axis (spec 45 L2, Part 1): `rows` - a lane at the end,
 *  after a copy of the break the recipe already uses between its bands; `columns` - a column at the end, the same;
 *  scene rows only - `[scene]` appended. Nothing on a board with no board-level recipe (an auto board, or a recipe of
 *  scene recipes alone - the page gives an unlisted scene its own trailing lane), nothing for a scene the recipe already
 *  names, and nothing plus a `finding` for a recipe with rows AND columns (tidy ignores it). Returns only what changed,
 *  as new values; the inputs are never edited. */
export function insertBand(layout: unknown, sceneRows: unknown, scene: string): { layout?: unknown; sceneRows?: unknown; finding?: string } {
  const lo = layout && typeof layout === 'object' && !Array.isArray(layout) ? layout as Record<string, unknown> : null
  const rows = lo && Array.isArray(lo.rows) ? lo.rows as unknown[] : null
  const cols = lo && Array.isArray(lo.columns) ? lo.columns as unknown[] : null
  if (rows && cols) return { finding: `the board's recipe has rows and columns together, so the canvas ignores it - ${scene} got no band of its own. Keep one of the two.` }
  const lanes = rows ?? cols
  if (lanes) {
    if (lanes.some((e) => Array.isArray(e) && e.includes(scene))) return {}
    // the break between bands: the last spacer the recipe puts between two lanes
    let brk: unknown = null
    for (let i = 1; i < lanes.length - 1; i++) if (isSpace(lanes[i]) && Array.isArray(lanes[i - 1]) && Array.isArray(lanes[i + 1])) brk = lanes[i]
    const next = [...lanes.map((e) => structuredClone(e))]
    if (brk && next.some((e) => Array.isArray(e))) next.push(structuredClone(brk))
    next.push([scene])
    return { layout: { ...structuredClone(lo!), [rows ? 'rows' : 'columns']: next } }
  }
  if (parseLayout(layout, () => {})) return {}   // a recipe of scene recipes alone: the scene trails on its own
  const sr = readSceneRows(sceneRows)
  if (sr) {
    if (sr.some((r) => r.includes(scene))) return {}
    return { sceneRows: [...(sceneRows as unknown[]).map((r) => structuredClone(r)), [scene]] }
  }
  return {}
}

/** What a board's load does with the nodes its file gives no place (spec 45 Part 1 load time, Part 4): with the layout
 *  rules on, a board the owner arranged, a board laid out by hand, or one whose layout would run over a held card, parks
 *  them alone - nothing else moves; otherwise the whole board is laid out (a board with no place at all, always). The
 *  page's load (store.ts) and the server's reading of a board (board-geometry.ts boardBoxes) decide it here alike. */
export const parksPlaceless = (o: { layoutOn: boolean; placed: number; arranged: boolean; composed: boolean; heldOverlap: () => boolean }): boolean =>
  o.layoutOn && o.placed > 0 && (o.arranged || !o.composed || o.heldOverlap())

/** The margin a parked node keeps from every card (the newcomer spacing of auto-place.ts). */
export const PARK_MARGIN = 96

/** Whether a node of `frame` parked among `nodes` at `at` shows its scene's note in front of it: the scene has a note
 *  and the node reads before every node of the scene already there - smallest y, then x, as sceneNoteHost picks the
 *  host on the page (Codex code r2 #1: hosting follows reading order, so a newcomer above or left of the scene's
 *  first node takes the note over). A node parked at the very spot of another reads after it (it comes later in the
 *  list), so a tie never hosts. Asked for each spot parkNode tries. */
export function hostsSceneNote(nodes: readonly { frame: string; x: number; y: number }[], frame: GeoFrame, scenes: readonly { name: string; note?: string }[] | undefined,
  sceneOf: (frame: string) => string | undefined): (at: { x: number; y: number }) => boolean {
  if (!scenes?.find((s) => s.name === frame.scene)?.note) return () => false
  const members = nodes.filter((n) => sceneOf(n.frame) === frame.scene)
  return (at) => members.every((n) => n.y > at.y || (n.y === at.y && n.x > at.x))
}

/** Where a new node goes when no band slot holds it (spec 45 Part 1, Codex r2 #4, r4-4, r4-5): from `placeNewcomers`'
 *  spot (shared/auto-place.ts: right of its variant group's rightmost node, on its row; else past the board's right
 *  edge on the top row) - or from `from`, a slot that turned out to overlap - it jumps right past every card it would
 *  overlap (with PARK_MARGIN around each, and room for its own note in front - its frame note, or its scene's note when
 *  it hosts one, `sceneNote`: hostsSceneNote, Codex code r1 #5 - asked again at every spot tried, since whether it
 *  hosts follows where it reads, Codex code r2 #1), until it overlaps none. It always ends: every jump
 *  passes a card's right edge, and past the rightmost card the board is free. `h` is the body height; cards count the
 *  node header. */
export function parkNode(nodes: readonly { frame: string; x: number; y: number; w: number; h: number }[], frame: GeoFrame,
  size: { w: number; h: number }, groupOf: (f: string) => string | undefined, from?: { x: number; y: number },
  sceneNote: boolean | ((at: { x: number; y: number }) => boolean) = false): { x: number; y: number } {
  let x: number, y: number
  if (from) ({ x, y } = from)
  else {
    const group = frame.variantGroup
    const sibling = group ? nodes.filter((n) => groupOf(n.frame) === group).reduce<(typeof nodes)[number] | null>((a, n) => (!a || n.x + n.w > a.x + a.w ? n : a), null) : null
    const maxX = nodes.reduce((a, n) => Math.max(a, n.x + n.w), 0)
    x = sibling ? sibling.x + sibling.w + Math.max(140, sibling.w * 0.12) : nodes.length ? maxX + PARK_MARGIN : 0
    y = sibling ? sibling.y : 0
  }
  const hosts = typeof sceneNote === 'function' ? sceneNote : () => sceneNote
  const H = size.h + NODE_HEADER
  for (let guard = 0; guard <= nodes.length; guard++) {
    // the room in front of the card at this spot: a jump right only ever makes it read later, so it can only lose the
    // scene note, never gain it - the loop still ends
    const reserve = noteReserve(!!frame.note, hosts({ x: Math.round(x), y: Math.round(y) }))
    const blocker = nodes
      .filter((n) => x - reserve < n.x + n.w + PARK_MARGIN && x + size.w + PARK_MARGIN > n.x && y < n.y + n.h + NODE_HEADER + PARK_MARGIN && y + H + PARK_MARGIN > n.y)
      .reduce<(typeof nodes)[number] | null>((a, n) => (!a || n.x + n.w > a.x + a.w ? n : a), null)
    if (!blocker) break
    x = blocker.x + blocker.w + Math.max(140, Math.max(blocker.w, size.w) * 0.12) + reserve
  }
  return { x: Math.round(x), y: Math.round(y) }
}

/** Codex r4-5: nodes just placed by `placeNewcomers` (or any spot-picking rule), repaired in order so none overlaps a
 *  card: each goes through `parkNode` from the spot it was given, against every other node (the ones already
 *  repaired included). Edits the `added` nodes' x and y in place; returns how many moved. */
export function parkAdded<N extends { frame: string; x: number; y: number; w: number; h: number }>(nodes: readonly N[], added: ReadonlySet<N>,
  frameOf: (id: string) => GeoFrame | undefined, groupOf: (f: string) => string | undefined, scenes?: readonly { name: string; note?: string }[]): number {
  let moved = 0
  for (const n of nodes) {
    if (!added.has(n)) continue
    const others = nodes.filter((o) => o !== n && (!added.has(o) || nodes.indexOf(o) < nodes.indexOf(n)))
    const f = frameOf(n.frame) ?? { id: n.frame, scene: '' }
    const p = parkNode(others, f, { w: n.w, h: n.h }, groupOf, { x: n.x, y: n.y }, hostsSceneNote(others, f, scenes, (id) => frameOf(id)?.scene))
    if (p.x !== Math.round(n.x) || p.y !== Math.round(n.y)) { n.x = p.x; n.y = p.y; moved++ }
  }
  return moved
}

// ---- identities ---------------------------------------------------------------------------------------------------

/** A board file's revision: the first 8 hex of the sha256 of its text, as read. `boards check` prints it, `boards tidy
 *  --base` takes it back. */
export const boardRev = (content: string): string => sha256(content).slice(0, 8)

/** The key a note column's measured height is kept under (design/.local/note-heights.json): the frame and what its
 *  column holds - its own note and the scene note it hosts - so an edited note is a new column, measured afresh. */
export const noteColumnKey = (frame: string, frameNote?: string, hostedSceneNote?: string): string =>
  `${frame}#${sha256(`${frameNote ?? ''}\u0000${hostedSceneNote ?? ''}`).slice(0, 8)}`
