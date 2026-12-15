/**
 * Where a pointer is (spec 40, 10.5): one shape for the Target's coordinates, its copies, and (later) the laser's and a
 * capture's `place` step.
 *
 *   world  - canvas world px, from the live camera at the event (`canvasCtl.transform()`, never a stored scale that lags
 *            a gesture)
 *   frame  - the frame instance under it: `vx, vy` its own viewport CSS px, `dx, dy` its document px (`vy + scrollY`,
 *            the scroll the frame reports)
 *   scene  - a drawing's scene coordinates (the draw host's `toScene`)
 *   el     - the element, as the Target names it: a css path and source line, or a drawing element
 *
 * Pure: no DOM, no store - the shell, the server and the tests share it.
 */

export interface XY { x: number; y: number }
export interface Where {
  world: XY
  frame?: { id: string; key: string; vx: number; vy: number; dx: number; dy: number }
  scene?: XY
  el?: { path?: string; source?: string; draw?: DrawEl }
}
/** A drawing element as the Target names it (the draw host's `describeAt`); no id on the paper. */
export interface DrawEl { id?: string; type: string; label?: string }
/** The camera as the world is drawn: screen = world * s + (x, y), inside the canvas element. */
export interface Cam { x: number; y: number; s: number }
/** A frame's node on the canvas, world px; `id` is the frame id (`scene/name`). */
export interface NodeBox { id: string; x: number; y: number; w: number; h: number }

/** World px from a client point: the canvas element's own offset (`origin`), then the camera. Null without a camera. */
export function worldAt(client: XY, cam: Cam | null, origin: { left: number; top: number } = { left: 0, top: 0 }): XY | null {
  if (!cam || !Number.isFinite(cam.s) || cam.s <= 0) return null
  return { x: (client.x - origin.left - cam.x) / cam.s, y: (client.y - origin.top - cam.y) / cam.s }
}

const r = (v: number) => Math.round(v)

/**
 * Where a point stands against the frames around it - the words an agent reads in a coordinates copy:
 * - inside a node: `on A`;
 * - in a lane's gap (a node on each side, both spanning the point's height): `between A and B` - left to right; a
 *   column's gap (a node above and below, both spanning its x) reads the same, top to bottom;
 * - otherwise beside the nearest node, along the axis it is furthest out on: `120 right of A`, `left of`, `above`,
 *   `below` (world px from that node's edge, rounded).
 * Null with no node at all.
 */
export function relationTo(p: XY, boxes: readonly NodeBox[]): string | null {
  const live = boxes.filter((b) => [b.x, b.y, b.w, b.h].every(Number.isFinite))
  if (!live.length) return null
  const inside = live.find((b) => p.x >= b.x && p.x <= b.x + b.w && p.y >= b.y && p.y <= b.y + b.h)
  if (inside) return `on ${inside.id}`
  // a lane's gap: the nearest node ending left of the point and the nearest starting right of it, at its height
  const atHeight = live.filter((b) => p.y >= b.y && p.y <= b.y + b.h)
  const left = nearest(atHeight.filter((b) => b.x + b.w <= p.x), (b) => p.x - (b.x + b.w))
  const right = nearest(atHeight.filter((b) => b.x >= p.x), (b) => b.x - p.x)
  if (left && right) return `between ${left.id} and ${right.id}`
  const atX = live.filter((b) => p.x >= b.x && p.x <= b.x + b.w)
  const above = nearest(atX.filter((b) => b.y + b.h <= p.y), (b) => p.y - (b.y + b.h))
  const below = nearest(atX.filter((b) => b.y >= p.y), (b) => b.y - p.y)
  if (above && below) return `between ${above.id} and ${below.id}`
  // beside the nearest node (distance to its box)
  const out = (b: NodeBox) => ({ dx: Math.max(b.x - p.x, 0, p.x - (b.x + b.w)), dy: Math.max(b.y - p.y, 0, p.y - (b.y + b.h)) })
  const n = nearest(live, (b) => { const o = out(b); return Math.hypot(o.dx, o.dy) })!
  const { dx, dy } = out(n)
  if (dx >= dy) return `${r(dx)} ${p.x > n.x + n.w ? 'right' : 'left'} of ${n.id}`
  return `${r(dy)} ${p.y > n.y + n.h ? 'below' : 'above'} ${n.id}`
}
function nearest<T>(list: readonly T[], d: (t: T) => number): T | null {
  let best: T | null = null, bd = Infinity
  for (const t of list) { const v = d(t); if (v < bd) { bd = v; best = t } }
  return best
}

/** The card's words on the empty canvas: only the coordinates (Nic, 27 Nov) - `x 2800 · y 120`. */
export const canvasCard = (w: XY): string => `x ${r(w.x)} · y ${r(w.y)}`

/** A coordinates copy: `[checkout] canvas (2800, 120) · between checkout/02-cart and checkout/03-pay` - the neighbours
 *  are for the agent, so they are copied, not shown. */
export function canvasAddress(board: string, w: XY, relation: string | null): string {
  return `[${board}] canvas (${r(w.x)}, ${r(w.y)})${relation ? ` · ${relation}` : ''}`
}

/** A point an agent names on the board (spec 48 C, `comments new --point`): `x,y`, or a coordinates copy as
 *  `canvasAddress` writes it - `[board] canvas (x, y)`, the words after it not read. A string is why it is not one. */
export function readPoint(raw: unknown): { board?: string; at: XY } | string {
  const t = String(raw ?? '').trim()
  const copy = /^\[([^\]\s]+)\]\s*canvas\s*\(\s*([^,()]+),([^,()]+)\)/.exec(t)
  const plain = /^([^,]+),([^,]+)$/.exec(t)
  const [x, y] = (copy ? [copy[2], copy[3]] : plain ? [plain[1], plain[2]] : []).map((v) => (v?.trim() ? Number(v) : NaN))
  if (![x, y].every((v) => Number.isFinite(v) && Math.abs(v) <= 1e7)) return '--point: use x,y in board coordinates (each within +/-10000000), or the Target\'s copied "[board] canvas (x, y)"'
  return { ...(copy ? { board: copy[1] } : {}), at: { x, y } }
}

/** What a Target click inside a frame posts (`sh:laser-copy`, its plumbing name): a DOM element's css path and source
 *  line, or a drawing's element; `at` the frame-local point (spec 40 section 2), absent from a frame built before it. */
export interface TargetCopy {
  path?: unknown; source?: unknown
  at?: { vx?: unknown; vy?: unknown; dx?: unknown; dy?: unknown } | null
  draw?: { id?: unknown; type?: unknown; label?: unknown; x?: unknown; y?: unknown } | null
}
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : null)
const str = (v: unknown, cap = 200): string => (typeof v === 'string' ? v.replace(/[\r\n\t]+/g, ' ').slice(0, cap) : '')

/** A drawing element in the drawing's own words: `rectangle "Login" (el rect-login)`, `paper`. */
export function drawWords(d: { id?: unknown; type?: unknown; label?: unknown }): string {
  const id = str(d.id, 120), type = str(d.type, 40) || 'element', label = str(d.label, 80)
  if (!id) return 'paper'
  return `${type}${label ? ` "${label}"` : ''} (el ${id})`
}

/** The address a Target click copies, for the agent: WHERE it lives on the canvas (`[board ▸ scene]`), the frame's source
 *  file, then the element - its css path (+ jsx source line) or a drawing's element (its id straight into `npx marver
 *  draw set|move|rm`) - then the frame-local point: document px in a frame, scene coordinates in a drawing.
 *    [checkout ▸ pay]  pay.tsx · main > button (pay.tsx:42:7) · 412, 658
 *    [checkout ▸ sketches]  checkout-flow.excalidraw · rectangle "Login" (el rect-login) · 430, 330 */
export function frameAddress(board: string, f: { scene?: string; file: string }, m: TargetCopy): string {
  const head = `[${board} ▸ ${f.scene || '(root)'}]  ${f.file}`
  if (m.draw && typeof m.draw === 'object') {
    const x = num(m.draw.x), y = num(m.draw.y)
    return `${head} · ${drawWords(m.draw)}${x !== null && y !== null ? ` · ${x}, ${y}` : ''}`
  }
  const source = str(m.source, 300)
  const dx = num(m.at?.dx ?? m.at?.vx), dy = num(m.at?.dy ?? m.at?.vy)
  return `${head} · ${str(m.path, 2000)}${source ? ` (${source})` : ''}${dx !== null && dy !== null ? ` · ${dx}, ${dy}` : ''}`
}
