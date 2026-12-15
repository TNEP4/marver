/**
 * The geometry loader (spec 45 L13): reads a board and what its geometry depends on - the board file, the manifest,
 * the committed Doc heights (as GET sizes hands the page), the config's viewports and the measured note heights - and
 * hands back the pure `GeoInput` (shared/board-geometry.ts) with the lint's context (shared/board-lint.ts). Used by
 * `boards check`, `boards tidy` (the daemon), `jam done`'s own-frame checks and the spawn-mode Layout check note.
 */
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { boardRev, composedBoard, frameSize, hostsSceneNote, layoutBoard, nodeSize, parkNode, parksPlaceless, type GeoFrame, type GeoInput, type GeoNode, type Viewports } from '../shared/board-geometry.ts'
import { placeNewcomers } from '../shared/auto-place.ts'
import { relationTo, type NodeBox, type XY } from '../shared/where.ts'
import type { LintContext } from '../shared/board-lint.ts'
import { jamLayoutOn, readArranged, readTidied, type Tidied } from '../shared/layout-fields.ts'
import { ALL_SCENES, isBoardName } from '../shared/board-tree.ts'
import { resolveType } from '../shared/board-types.ts'
import { boardFields, boardsInOrder, checkBoardsDir, geoInputOf, isRegularFile, parseBoard, readRegistry } from './boards.ts'
import { hash } from './hash.ts'
import { readNoteHeights } from './layout-state.ts'
import { autoWidthOf, keptSizes, measuringFrames, readSizes } from './sizes.ts'

/** A manifest frame as the loader reads it: the geometry's fields and the title the lint reads. */
export type GeoManifestFrame = GeoFrame & { title?: string; file?: string }
export interface GeoManifest { frames: GeoManifestFrame[]; scenes: { name: string; note?: string }[] }

/** What every board of a repo shares: the manifest, viewports, committed Doc heights and measured note heights. */
export interface GeoCtx {
  root: string
  frames: GeoManifestFrame[]
  scenes: { name: string; note?: string }[]
  viewports: Viewports
  /** committed Doc heights, filtered as GET sizes filters them (sizes.ts keptSizes) */
  heights: Record<string, number>
  /** design/.local/note-heights.json, by noteColumnKey */
  noteHeights: Record<string, number>
  /** Live Jam's layout rules (layout-state.ts layoutOn), when the config was read: how a load places a node with no place */
  layoutOn?: boolean
}

/** The manifest as design/manifest.json has it; null when it is absent or broken (the caller scans then). */
export function readManifestFile(root: string): GeoManifest | null {
  try {
    const raw = JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')) as { frames?: unknown; scenes?: unknown }
    if (!Array.isArray(raw?.frames) || !Array.isArray(raw?.scenes)) return null
    const frames = raw.frames.filter((f): f is GeoManifestFrame => !!f && typeof (f as GeoFrame).id === 'string' && typeof (f as GeoFrame).scene === 'string')
    const scenes = raw.scenes.filter((s): s is { name: string; note?: string } => !!s && typeof (s as { name?: unknown }).name === 'string')
      .map((s) => ({ name: s.name, ...(typeof s.note === 'string' && s.note ? { note: s.note } : {}) }))
    return { frames, scenes }
  } catch { return null }
}

/** The shared context, from what the caller already holds (the daemon's manifest and config) or from disk. */
export function geoContext(root: string, manifest: GeoManifest, viewports: Viewports): GeoCtx {
  const frames = manifest.frames
  const heights = keptSizes(readSizes(root), autoWidthOf(frames, viewports), measuringFrames(root, frames))
  return { root, frames, scenes: manifest.scenes.map((s) => ({ name: s.name, ...(s.note ? { note: s.note } : {}) })), viewports, heights, noteHeights: readNoteHeights(root) }
}

/** The shared context read from disk: design/manifest.json (scanned afresh when it is absent) and design/config.ts. */
export async function loadGeoContext(root: string): Promise<GeoCtx> {
  const { loadConfig } = await import('./config.ts')
  const config = await loadConfig(root).catch(() => null)
  const viewports = config?.viewports ?? {}
  let manifest = readManifestFile(root)
  if (!manifest) {
    const { scanFrames } = await import('./manifest.ts')
    const m = scanFrames(root)
    manifest = { frames: m.frames, scenes: m.scenes }
  }
  return { ...geoContext(root, manifest, viewports), ...(config ? { layoutOn: jamLayoutOn(config.jam) } : {}) }
}

/** One board, read for its geometry. */
export interface GeoBoard {
  board: string
  file: string
  /** the file's text as read, its full sha256 (the page's baseHash) and its rev (`boards check`, `--base`) */
  content: string
  sha256: string
  rev: string
  json: Record<string, unknown>
  /** the pure input; `nodes[i]` is `json.nodes[index[i]]` */
  input: GeoInput
  index: number[]
  /** the board's state, as tidy and check read it */
  arranged: boolean
  tidied?: Tidied
  deviceView?: string
  composed: boolean
  type: string
  archive: boolean
  /** what board-lint.ts needs beside the input */
  lint: LintContext
}

/** Read `board` for its geometry. `recipe`: lay it out with this `layout` in place of the file's (`boards tidy
 *  --recipe`'s dry run). Throws a sentence a person can act on when the board is not there or not a board. */
export function readGeoBoard(ctx: GeoCtx, board: string, opts: { recipe?: unknown } = {}): GeoBoard {
  const { root } = ctx
  if (!isBoardName(board) || board === ALL_SCENES) throw new Error(`"${board}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${board}.json`)
  if (!isRegularFile(file)) throw new Error(`no board "${board}" in design/boards/`)
  const content = readFileSync(file, 'utf8')
  const { json, error } = parseBoard(content)
  if (error || !json || typeof json !== 'object' || Array.isArray(json)) throw new Error(`design/boards/${board}.json is not a board object - fix the file${error ? ` (${error})` : ''}`)
  const b = json as Record<string, unknown>
  const layout = 'recipe' in opts ? opts.recipe : b.layout
  const { input, index } = geoInputOf(ctx, board, b, layout)
  const { files, isArchive } = boardsInOrder(root)
  const archive = isArchive(board)
  const type = archive ? 'archive' : boardTypeOf(root, b)
  const tidied = readTidied(b.tidied)
  const arranged = readArranged(b.arranged)
  // a live scene -> the archive boards holding its versions (A3: all versions of one scene on one archive board)
  const versionHomes: Record<string, string[]> = {}
  for (const f of files) {
    if (!isArchive(f.name)) continue
    const ns = (f.json as { nodes?: unknown } | null)?.nodes
    if (!Array.isArray(ns)) continue
    for (const n of ns) {
      const fr = (n as { frame?: unknown } | null)?.frame
      const m = typeof fr === 'string' ? /^(.+)-v\d+\//.exec(fr) : null
      if (m && !(versionHomes[m[1]] ??= []).includes(f.name)) versionHomes[m[1]].push(f.name)
    }
  }
  const titles: Record<string, string> = {}
  for (const f of ctx.frames) if (typeof f.title === 'string') titles[f.id] = f.title
  return {
    board, file, content, sha256: hash(content), rev: boardRev(content), json: b, input, index,
    arranged, ...(tidied ? { tidied } : {}), ...(typeof b.deviceView === 'string' ? { deviceView: b.deviceView } : {}),
    composed: composedBoard({ layout, sceneRows: b.sceneRows, auto: b.auto }), type, archive,
    lint: { board, titles, type, archive, arranged, versionHomes },
  }
}

/** The frames of a board where the page draws them, world px (spec 48 C), as store.ts materializes them at load, in its
 *  order: each where its file puts it; on the auto board the frames it does not list yet placed as the page places
 *  newcomers (parked, with the layout rules on), its frames gone left out; then the nodes the file gives no place parked
 *  alone or the whole board laid out, as the page decides (parksPlaceless). `listed`: the frame is on the file's nodes
 *  once - what `boards place --after` takes (a newcomer never is). */
export function boardBoxes(ctx: GeoCtx, g: GeoBoard, layoutOn = ctx.layoutOn ?? true): (NodeBox & { listed: boolean })[] {
  const byId = new Map(ctx.frames.map((f) => [f.id, f]))
  const auto = g.json.auto === true
  const fileNodes = auto ? g.input.nodes.filter((n) => byId.has(n.frame)) : g.input.nodes
  const has = (n: GeoNode) => typeof n.x === 'number' && typeof n.y === 'number'
  const once = (frame: string) => g.input.nodes.filter((n) => n.frame === frame).length === 1
  type N = GeoNode & { x: number; y: number; w: number; h: number; listed: boolean }
  const nodes: N[] = fileNodes.map((n) => ({ ...n, x: has(n) ? n.x! : 0, y: has(n) ? n.y! : 0, ...nodeSize(n, byId.get(n.frame), ctx.viewports, ctx.heights), listed: once(n.frame) }))
  const placeless = new Set(nodes.filter((_, i) => !has(fileNodes[i])))
  // store.ts parkNodes: each among the others placed and those parked before it - `fresh`, from nowhere, else from its spot
  const park = (added: ReadonlySet<N>, fresh: boolean) => {
    const done = new Set<N>()
    for (const n of nodes) {
      if (!added.has(n)) continue
      const others = nodes.filter((o) => o !== n && (!added.has(o) || done.has(o)))
      const f = byId.get(n.frame) ?? { id: n.frame, scene: '' }
      Object.assign(n, parkNode(others, f, n, (id) => byId.get(id)?.variantGroup, fresh ? undefined : { x: n.x, y: n.y }, hostsSceneNote(others, f, ctx.scenes, (id) => byId.get(id)?.scene)))
      done.add(n)
    }
  }
  if (auto) {
    const before = nodes.length
    // at the board's device view's size when it has one, as the page sizes them
    const vp = g.deviceView ? ctx.viewports[g.deviceView] : undefined
    placeNewcomers(nodes, ctx.frames, (f) => (vp ? { w: vp.width, h: vp.height } : frameSize(f, ctx.viewports, ctx.heights)), (f, x, y, w, h) => ({ key: `new:${f.id}`, frame: f.id, x, y, w, h, listed: false }))
    if (layoutOn && nodes.length > before) park(new Set(nodes.slice(before)), false)
  }
  if (placeless.size) {
    const input = { ...g.input, nodes }
    if (parksPlaceless({ layoutOn, placed: nodes.length - placeless.size, arranged: g.arranged, composed: g.composed,
      heldOverlap: () => nodes.some((n) => n.placed) && layoutBoard(input).heldOverlaps.length > 0 })) park(placeless, true)
    else for (const [k, p] of layoutBoard(input).positions) Object.assign(nodes.find((n) => n.key === k) ?? {}, p)
  }
  return nodes.filter((n) => byId.has(n.frame)).map(({ frame, x, y, w, h, listed }) => ({ id: frame, x, y, w, h, listed }))
}

/** What the dev server read of the config, per repo (dev.ts): the viewports a frame's size needs, and whether Live Jam's
 *  layout rules are on (how a board's placeless nodes are placed). */
const canvasOf = new Map<string, { viewports: Viewports; layoutOn: boolean }>()
export const rememberCanvas = (root: string, c: { viewports: Viewports; layoutOn: boolean }): void => { canvasOf.set(root, c) }

/** Where a point on a board is (spec 48 C), from the board as it is now - never from a reader's copy of it: the frames
 *  around it in where.ts's words, the nearest frame `boards place --after` takes, and how a run puts new frames there -
 *  `after` that frame on a board the canvas lays out (`pin` when it lists none), `at` the point on one laid out by hand,
 *  `pin` on an empty board. Null when the board's geometry cannot be read (no manifest yet, no such board): then
 *  nothing is said about it. */
export interface BoardPoint { near: string | null; nearest: string | null; place: 'after' | 'at' | 'pin' }
export function boardPoint(root: string, board: string, at: XY): BoardPoint | null {
  try {
    const manifest = readManifestFile(root)
    if (!manifest) return null
    const c = canvasOf.get(root)
    const ctx = { ...geoContext(root, manifest, c?.viewports ?? {}), layoutOn: c?.layoutOn ?? true }
    const g = readGeoBoard(ctx, board)
    const boxes = boardBoxes(ctx, g)
    if (!boxes.length) return { near: null, nearest: null, place: 'pin' }
    const away = (b: NodeBox) => Math.hypot(Math.max(b.x - at.x, 0, at.x - (b.x + b.w)), Math.max(b.y - at.y, 0, at.y - (b.y + b.h)))
    const listed = boxes.filter((b) => b.listed)
    const nearest = listed.length ? listed.reduce((a, b) => (away(b) < away(a) ? b : a)).id : null
    // a board the canvas lays out takes no run's --at: `after` a frame it lists, else `pin` (its layout places it)
    return { near: relationTo(at, boxes), nearest, place: g.composed && !g.arranged ? (nearest ? 'after' : 'pin') : 'at' }
  } catch { return null }
}

/** The board's type as the sidebar resolves it (spec 20): its own, else its folder's, else that folder's parent's. */
function boardTypeOf(root: string, json: unknown): string {
  const own = boardFields(json, isBoardName)
  const reg = readRegistry(join(root, 'design', 'boards'))
  const folders = reg.state === 'ok' ? reg.folders : []
  const folder = own.folder ? folders.find((f) => f.name === own.folder) : undefined
  const parent = folder?.parent ? folders.find((f) => f.name === folder.parent) : undefined
  return resolveType((json as { type?: unknown } | null)?.type, folder?.type, parent?.type)
}
