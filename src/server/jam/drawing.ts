/** The drawing part of a packet is rebuilt from the file, outside the frozen brief. */
import { isBoardAnchor, isDrawAnchor, validBoardAnchor } from '../../shared/anchor.ts'
import { boardPoint } from '../board-geometry.ts'
import type { Thread } from '../comments.ts'
import { ownsMessage } from '../own.ts'
import { drawingThreads, elementWords, readDrawing } from '../draw/comments.ts'
import type { DrawElement } from '../../shared/draw-protocol.ts'
import { sanitize } from './packet.ts'
import type { PacketDraw, PacketMember } from './types.ts'

export function drawingContext(root: string, board: string, thread?: Thread): Pick<PacketMember, 'anchor' | 'draw' | 'canvas'> {
  if (!thread) return {}
  const a = thread.anchor
  // a comment on the board itself (spec 48 C): its point, checked, and the frames around it as the board is now - never
  // the comment's own `near` words, which anyone who can comment writes
  if (isBoardAnchor(a)) {
    if (!validBoardAnchor(a)) return {}
    const p = boardPoint(root, board, a.at)
    return { canvas: { at: { x: a.at.x, y: a.at.y }, ...(p ? { ...(p.near ? { near: sanitize(p.near, 600) } : {}), ...(p.nearest ? { nearest: sanitize(p.nearest, 300) } : {}), place: p.place } : {}) } }
  }
  // The copied anchor of someone else's thread carries identifiers only, including for screens.
  const mine = ownsMessage(root, board, thread.id)
  const anchor = a === undefined ? {} : { anchor: mine ? a : isDrawAnchor(a) ? { el: { draw: 'id' in a.el.draw ? { id: a.el.draw.id } : {} } } : {} }
  if (!thread.frame) return anchor
  let drawing: ReturnType<typeof readDrawing>
  try { drawing = readDrawing(root, thread.frame) } catch { return anchor }
  if (!drawing) return anchor
  const { doc, file } = drawing
  const d = isDrawAnchor(a) ? a.el.draw : undefined
  const e = d && 'id' in d ? doc.elements.get(d.id) : undefined
  const n = (v: unknown) => Number.isFinite(Number(v)) ? Number(v) : 0
  const describe = (e: DrawElement) => ({ id: sanitize(e.id, 256), type: sanitize(e.type, 80), words: sanitize(elementWords(doc, e), 200), box: { x: n(e.x), y: n(e.y), w: n(e.width), h: n(e.height) } })
  const all = [...doc.elements.values()]
  const binding = (x: DrawElement, side: 'startBinding' | 'endBinding') => (x[side] as { elementId?: string } | undefined)?.elementId
  const point = e ? { x: n(e.x) + n(e.width) / 2, y: n(e.y) + n(e.height) / 2 } : d && 'at' in d ? d.at : undefined
  const near = point ? all.filter((x) => x.id !== e?.id).map((x) => ({ x, distance: Math.hypot(n(x.x) + n(x.width) / 2 - point.x, n(x.y) + n(x.height) / 2 - point.y) })).sort((a, b) => a.distance - b.distance).slice(0, 12).map(({ x }) => describe(x)) : []
  const open = drawingThreads(root, thread.frame).flatMap((t) => isDrawAnchor(t.anchor) && 'id' in t.anchor.el.draw ? [{ element: sanitize(t.anchor.el.draw.id, 256), thread: sanitize(t.id, 256), board: sanitize(t.board, 64) }] : [])
  const now = { rev: doc.header.rev, ...(doc.header.epoch ? { epoch: sanitize(doc.header.epoch, 32) } : {}) }
  const draw: PacketDraw = { frame: sanitize(thread.frame, 256), file: sanitize(file, 1024), now, near, open,
    ...(e ? { element: describe(e), neighbours: { incoming: all.filter((x) => x.type === 'arrow' && binding(x, 'endBinding') === e.id).slice(0, 24).map(describe), outgoing: all.filter((x) => x.type === 'arrow' && binding(x, 'startBinding') === e.id).slice(0, 24).map(describe), ...(typeof e.containerId === 'string' && doc.elements.has(e.containerId) ? { shape: describe(doc.elements.get(e.containerId)!) } : {}) } } : d && 'id' in d ? { gone: sanitize(d.id, 256) } : {}),
    ...(d && 'at' in d ? { paper: [d.at.x, d.at.y] as [number, number] } : {}),
    ...(d?.rev !== undefined ? { comment: { rev: d.rev, ...(d.epoch ? { epoch: sanitize(d.epoch, 32) } : {}) } } : {}),
    ...(d?.epoch && d.epoch === doc.header.epoch && d.rev !== undefined && d.rev <= doc.header.rev ? { since: d.rev } : {}),
  }
  return { ...anchor, draw }
}
/** A member on the board itself, as a brief says it (spec 48 C): where it points and how new frames go there - from the
 *  packet's checked data. `run`: a session's ` --run <handle> [--as <conn>]`, which its board commands carry. At a point,
 *  every new frame goes in ONE command from there (never one per worker: they would land on one spot); `--at=` keeps a
 *  negative point one argument. Its board's geometry unread: the point alone. */
export function canvasSubject(m: PacketMember, run = ''): string {
  const c = m.canvas!, at = `(${c.at.x}, ${c.at.y})`
  const head = `${m.id}: a comment on the board itself - the owner points at the canvas at ${at}`
  if (c.place === 'pin') return `${head}${c.near ? `, ${c.near}` : ', on an empty board'}. New frames go on it: \`npx marver boards pin ${m.board} <scene/frame ...>${run}\`.`
  if (!c.place) return `${head}. New frames go near that point.`
  if (c.place === 'after' && c.nearest) return `${head}${c.near ? `, ${c.near}` : ''}. New frames go there: \`npx marver boards place ${m.board} <scene/frame> --after ${c.nearest}${run}\`.`
  return `${head}${c.near ? `, ${c.near}` : ''}. New frames go there, all in one command from that point (the lead's, never one per worker): \`npx marver boards pin ${m.board} <scene/frame ...> --at=${c.at.x},${c.at.y}${run}\`.`
}
export function drawingSubject(d: PacketDraw): string {
  const e = d.element
  return `${e ? `element ${e.id} (${e.type}${e.words ? ` ${JSON.stringify(e.words)}` : ''})` : d.gone ? `element gone (${d.gone})` : d.paper ? `paper ${d.paper.join(',')}` : 'the elements'} of drawing ${d.frame}`
}
