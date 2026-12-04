/**
 * Captures on the server (spec 27, Part 3): the sealed record the shell posts at `E`, checked and
 * stored once under design/.local/jam/captures/<id>.json; what a capture names (its frames, its
 * words, its first point, its facts); and the jam picture index - capture pictures and a batch's
 * before and after shots, each an immutable file behind an opaque id.
 *
 * A capture has no category: nothing here sorts what was said and done. The record never changes
 * after it is sealed; the read-back's edit is stored on the card (queue.ts), and at confirm both are
 * frozen and their hashes ledgered, so a record or an edit changed afterwards stops the job.
 */
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { promisify } from 'node:util'
import { crc32, inflate } from 'node:zlib'
import { sanitize } from './packet.ts'
import { speechLines } from '../../shared/speech.ts'
import { touchedFrames } from '../../shared/capture-frames.ts'
import { BOUNDS } from '../../shared/app-api.ts'
import type { Box, Brief, Bundle, CaptureRecord, DrawRef, LaserDwell, LaserFrame, LaserOver, LaserPoint, LaserStyle, PacketPicture, Step, View } from './types.ts'
import { LASER_STYLE } from './types.ts'
import { LASER_RELS, LASER_SHAPES } from '../../shared/laser-path.ts'
import { PICTURES } from '../../shared/stroke.ts'
import { FILE_LIMITS, filesPath, validFileRef, type FileRef } from '../../shared/files.ts'
import { localStore, verifyRef } from '../files.ts'
import type { PacketFile } from './packet.ts'

export const CAPTURE_ID = /^cap-\d{10,16}-[a-z0-9]{4,12}$/
export const PICTURE_ID = /^p-[0-9a-f]{16}$/
const BOARD = /^[a-z0-9][a-z0-9-]*$/
/** At most this many pictures in one capture - the 12 of spec 27 and up to 6 stroke pictures (spec 40 10.14) - and this
 *  many steps. */
export const MAX_PICTURES = PICTURES.total
const MAX_STEPS = 5000
const MAX_RECORD = 2_000_000

const jamDir = (root: string) => join(root, 'design', '.local', 'jam')
const capturesDir = (root: string) => join(jamDir(root), 'captures')
const picturesDir = (root: string) => join(jamDir(root), 'pictures')
const indexFile = (root: string) => join(jamDir(root), 'pictures.json')

// ---- the record ------------------------------------------------------------------------------------

const str = (v: unknown, cap = 4096): string | undefined => (typeof v === 'string' ? sanitize(v, cap) : undefined)
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const strs = (v: unknown, cap = 200): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string').slice(0, cap).map((x) => sanitize(x, 400)) : [])

// ---- bounds (spec 40 10.8): finite numbers clamped, strings capped, enums, lists cut -------------------------------

/** A finite number clamped to +-`lim` (to a tenth), else undefined. */
const coord = (v: unknown, lim = 1e6): number | undefined => { const n = num(v); return n === undefined ? undefined : Math.round(Math.max(-lim, Math.min(lim, n)) * 10) / 10 }
const clampN = (v: unknown, lo: number, hi: number): number | undefined => { const n = num(v); return n === undefined ? undefined : Math.max(lo, Math.min(hi, n)) }
const obj = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null)
/** A stroke lasts 10 minutes at most: every relative time is within it. */
const MAX_DUR = 600_000
function boxOfV(v: unknown): Box | undefined {
  const o = obj(v)
  if (!o) return undefined
  const x = coord(o.x), y = coord(o.y), w = coord(o.w), h = coord(o.h)
  return x !== undefined && y !== undefined && w !== undefined && h !== undefined ? { x, y, w: Math.max(0, w), h: Math.max(0, h) } : undefined
}
/** A run of `[x, y, t]`: 32 points at most, finite, `t` within the stroke. */
function runOf(v: unknown, max = 32): LaserPoint[] {
  if (!Array.isArray(v)) return []
  return v.slice(0, max).flatMap((p): LaserPoint[] => {
    if (!Array.isArray(p)) return []
    const x = coord(p[0]), y = coord(p[1]), t = clampN(p[2], 0, MAX_DUR)
    return x !== undefined && y !== undefined && t !== undefined ? [[x, y, Math.round(t)]] : []
  })
}
const runsOf = (v: unknown): LaserPoint[][] => (Array.isArray(v) ? v.slice(0, 4).map((r) => runOf(r)).filter((r) => r.length) : [])
/** A drawing's element (spec 40 section 7): id, type, label, its bound text element's id (a shape's words), revision -
 *  or the paper's scene point. */
function drawOf(v: unknown): DrawRef | undefined {
  const o = obj(v)
  const type = str(o?.type, 40)
  if (!o || !type) return undefined
  const id = str(o.id, 256), label = str(o.label, 200), labelId = id ? str(o.labelId, 256) : undefined, rev = num(o.rev), x = coord(o.x), y = coord(o.y)
  return { ...(id ? { id } : {}), type, ...(label ? { label } : {}), ...(labelId ? { labelId } : {}), ...(rev !== undefined && Number.isInteger(rev) && rev >= 0 ? { rev } : {}), ...(x !== undefined && y !== undefined ? { x, y } : {}) }
}

function bundleOf(v: unknown): Bundle {
  const b = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const out: Bundle = {}
  for (const k of ['tag', 'quote', 'testId', 'ariaLabel', 'role', 'cssPath', 'source'] as const) { const s = str(b[k], 600); if (s) out[k] = s }
  // its box and where in it (spec 40 5b: clicks and Target picks keep the element's box), a drawing's element
  const rect = boxOfV(b.rect); if (rect) out.rect = rect
  const pos = obj(b.pos), fx = clampN(pos?.fx, 0, 1), fy = clampN(pos?.fy, 0, 1)
  if (fx !== undefined && fy !== undefined) out.pos = { fx: Math.round(fx * 1000) / 1000, fy: Math.round(fy * 1000) / 1000 }
  const draw = drawOf(b.draw); if (draw) out.draw = draw
  return out
}

/** A laser step (spec 40 10.8): every field bounded - 8 frames of 4 runs of 32 points, 8 dwells, 4 marks, 6 style
 *  properties, 2,000 characters said. */
function laserOf(o: Record<string, any>, base: { at: number; frame?: string }): Step | null {
  const n = num(o.n)
  if (n === undefined || !Number.isInteger(n) || n < 1 || n > 100_000) return null
  const dur = Math.round(clampN(o.dur, 0, MAX_DUR) ?? 0)
  const frames: LaserFrame[] = (Array.isArray(o.frames) ? o.frames : []).slice(0, 8).flatMap((f: unknown): LaserFrame[] => {
    const x = obj(f)
    const frame = str(x?.frame, 300)
    if (!x || !frame) return []
    const runs = runsOf(x.runs), scene = runsOf(x.scene), box = boxOfV(x.box)
    return [{ frame, ...(runs.length ? { runs } : {}), ...(scene.length ? { scene } : {}), ...(box ? { box } : {}) }]
  })
  const world = runOf(o.world)
  const box = boxOfV(o.box)
  const sh = obj(o.shape)
  const shape = { kind: LASER_SHAPES.includes(sh?.kind) ? sh!.kind : 'scribble', conf: Math.round((clampN(sh?.conf, 0, 1) ?? 0) * 100) / 100 }
  const dwell: LaserDwell[] = (Array.isArray(o.dwell) ? o.dwell : []).slice(0, 8).flatMap((d: unknown): LaserDwell[] => {
    const x = obj(d), px = coord(x?.x), py = coord(x?.y), ms = clampN(x?.ms, 0, MAX_DUR), frame = str(x?.frame, 300)
    return px !== undefined && py !== undefined && ms !== undefined ? [{ x: px, y: py, ms: Math.round(ms), ...(frame ? { frame } : {}) }] : []
  })
  const over: LaserOver[] = (Array.isArray(o.over) ? o.over : []).slice(0, 4).flatMap((v: unknown, i: number): LaserOver[] => {
    const x = obj(v)
    if (!x || !LASER_RELS.includes(x.rel)) return []
    const mark = num(x.mark), frame = str(x.frame, 300)
    const draw = drawOf(x.draw)
    const bundle = x.bundle !== undefined ? bundleOf(x.bundle) : undefined
    // where the stroke met a crossed one (its frame's runs' space)
    const p = x.rel === 'crossed' ? obj(x.pos) : undefined, px = coord(p?.x), py = coord(p?.y)
    return [{ mark: mark !== undefined && Number.isInteger(mark) && mark >= 1 && mark <= 4 ? mark : i + 1, ...(frame ? { frame } : {}), rel: x.rel,
      cover: Math.round((clampN(x.cover, 0, 1) ?? 0) * 1000) / 1000, ms: Math.round(clampN(x.ms, 0, MAX_DUR) ?? 0),
      ...(draw ? { draw } : bundle && Object.keys(bundle).length ? { bundle } : {}), ...(px !== undefined && py !== undefined ? { pos: { x: px, y: py } } : {}) }]
  })
  const st = obj(o.style)
  const style: LaserStyle = {}
  if (st) for (const k of LASER_STYLE) { const v = str(st[k], 100); if (v) style[k] = v }
  const said = str(o.said, 2000)
  return { ...base, event: 'laser', n, dur, ...(world.length ? { world } : {}), ...(box ? { box } : {}), frames, shape, ...(dwell.length ? { dwell } : {}), over,
    ...(Object.keys(style).length ? { style } : {}), ...(said ? { said } : {}), ...(typeof o.picture === 'string' && PICTURE_ID.test(o.picture) ? { picture: o.picture } : {}) }
}
function viewOf(v: unknown): View {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const out: View = {}
  for (const k of ['board', 'theme', 'viewport', 'variant', 'mode'] as const) { const s = str(o[k], 200); if (s) out[k] = s }
  for (const k of ['width', 'height', 'zoom'] as const) { const n = num(o[k]); if (n !== undefined) out[k] = n }
  const frames = strs(o.frames); if (frames.length) out.frames = frames
  return out
}

/** Is this file a stored blob on the capture's board? (plan D5, D8: the daemon's check, `verifyRef`; absent, none is) */
export type KeepFile = (board: string, ref: FileRef) => boolean

/** A note's files as intake keeps them (plan D5): each a valid ref, at most 10, no id twice, and a stored blob on the
 *  capture's board - the rest are dropped and counted (`filesDropped`, the read-back's "1 file could not be kept"),
 *  never the note and never the capture. A count the page already made (files it could not store before Stop) adds. */
function noteFiles(o: Record<string, any>, board: string, keep?: KeepFile): { files?: FileRef[]; filesDropped?: number } {
  const raw: unknown[] = Array.isArray(o.files) ? o.files : []
  const before = Number.isInteger(o.filesDropped) && o.filesDropped > 0 ? Math.min(o.filesDropped, 1000) : 0
  const files: FileRef[] = []
  const ids = new Set<string>()
  let dropped = before
  for (const r of raw.slice(0, 1000)) {
    if (files.length < FILE_LIMITS.local.perMessage && validFileRef(r) && !ids.has(r.id) && !!keep && keep(board, r)) {
      ids.add(r.id)
      files.push({ id: r.id, name: r.name, type: r.type, size: r.size, ...(r.w !== undefined ? { w: r.w, h: r.h } : {}) })
    } else dropped += 1
  }
  return { ...(files.length ? { files } : {}), ...(dropped ? { filesDropped: dropped } : {}) }
}

/** One step as the record keeps it - every field typed and capped; an unknown event is dropped. `board` and `keep`: a
 *  note's files (0.42) are kept only when stored on that board. */
function stepOf(v: unknown, board = '', keep?: KeepFile): Step | null {
  const o = (v && typeof v === 'object' ? v : null) as Record<string, any> | null
  const at = num(o?.at)
  if (!o || at === undefined) return null
  const base = { at, ...(str(o.frame, 300) ? { frame: str(o.frame, 300) } : {}) }
  switch (o.event) {
    case 'words': return { ...base, event: 'words', text: str(o.text, 20_000) ?? '', ...(Array.isArray(o.words) ? { words: o.words.slice(0, 10_000).flatMap((w: any) => (typeof w?.w === 'string' && num(w.at) !== undefined ? [{ w: sanitize(w.w, 100), at: w.at }] : [])) } : {}) }
    case 'note': return { ...base, event: 'note', text: str(o.text, 20_000) ?? '', ...noteFiles(o, board, keep) }
    case 'pick': case 'click': case 'hover': {
      const mode = ['canvas', 'interact', 'play'].includes(o.mode) ? o.mode : 'canvas'
      const pos = obj(o.pos), px = coord(pos?.x), py = coord(pos?.y)
      return { ...base, event: o.event, bundle: bundleOf(o.bundle), mode, ...(num(o.point) !== undefined ? { point: o.point } : {}), ...(px !== undefined && py !== undefined ? { pos: { x: px, y: py } } : {}), ...(o.selects === true ? { selects: true } : {}) }
    }
    case 'laser': return laserOf(o, base)
    case 'comment': {
      const threadId = str(o.threadId, 200), eventId = str(o.eventId, 200)
      if (!threadId || !eventId) return null
      return { ...base, event: 'comment', threadId, eventId, ...(o.reply === true ? { reply: true as const } : {}), ...(o.anchor !== undefined ? { anchor: bundleOf(o.anchor) } : {}),
        excerpt: str(o.excerpt, 280) ?? '', ...(o.queued === true ? { queued: true as const } : {}) }
    }
    case 'place': {
      const w = obj(obj(o.where)?.world), x = coord(w?.x), y = coord(w?.y)
      if (x === undefined || y === undefined) return null
      const near = str(o.near, 300)
      return { ...base, event: 'place', where: { world: { x, y } }, ...(near ? { near } : {}) }
    }
    case 'field': return { ...base, event: 'field', bundle: bundleOf(o.bundle), value: str(o.value, 2000) ?? '' }
    case 'screen': return { ...base, event: 'screen', to: str(o.to, 300) ?? '' }
    case 'scroll': return num(o.y) !== undefined ? { ...base, event: 'scroll', y: o.y } : null
    // `start`: the step the page wrote as the capture began - kept on these two events only
    case 'view': return { ...base, event: 'view', view: viewOf(o.view), ...(o.start === true ? { start: true as const } : {}) }
    case 'select': return { ...base, event: 'select', frames: strs(o.frames), ...(o.start === true ? { start: true as const } : {}) }
    case 'device': return { ...base, event: 'device', frame: str(o.frame, 300) ?? '', viewport: str(o.viewport, 100) ?? '', width: num(o.width) ?? 0, height: num(o.height) ?? 0 }
    case 'theme': return o.theme === 'light' || o.theme === 'dark' ? { ...base, event: 'theme', theme: o.theme } : null
    case 'copied': return o.what === 'path' || o.what === 'image' ? { ...base, event: 'copied', what: o.what, frame: str(o.frame, 300) ?? '' } : null
    case 'interact': return { ...base, event: 'interact', on: o.on === true }
    // `stroke`: a laser stroke's own picture (spec 40 10.14), `n` the stroke's number; `source`: how it was made - the
    // Mac app's picture of the stage (`live`), a drawing's own export with the stroke on it (`drawing-export`), else a render
    case 'picture': return typeof o.id === 'string' && PICTURE_ID.test(o.id) ? { ...base, event: 'picture', id: o.id, why: ['key', 'pick', 'end', 'stroke'].includes(o.why) ? o.why : 'key',
      ...(o.source === 'live' || o.source === 'drawing-export' ? { source: o.source as 'live' | 'drawing-export' } : {}),
      ...(Number.isInteger(o.n) && o.n >= 1 && o.n <= 100_000 ? { n: o.n as number } : {}),
      ...(o.strokes === true ? { strokes: true as const } : {}) } : null
    case 'missing': return { ...base, event: 'missing', what: str(o.what, 300) ?? '' }
    default: return null
  }
}

/** Check a record the page posted: its shape, its id, its board; every step typed and capped. A
 *  `kind` (a category) anywhere is refused - a capture has none. Returns the record or why not.
 *  `keep` (0.42, plan D5): which of a note's files are stored blobs on the capture's board - the others are dropped from
 *  the note and counted, never refusing the capture; without it every note file is dropped (as before 0.42). */
export function checkRecord(raw: unknown, keep?: KeepFile): CaptureRecord | string {
  if (!raw || typeof raw !== 'object') return 'expected a record'
  const r = raw as Record<string, any>
  if (r.format !== 'marver.jam.capture' || r.v !== 1) return 'not a marver.jam.capture v1 record'
  if (typeof r.id !== 'string' || !CAPTURE_ID.test(r.id)) return 'bad capture id'
  if ('kind' in r || (r.context && typeof r.context === 'object' && 'kind' in r.context)) return 'a capture has no category'
  const c = (r.context && typeof r.context === 'object' ? r.context : {}) as Record<string, any>
  if (typeof c.board !== 'string' || !BOARD.test(c.board)) return 'bad board'
  if (!Array.isArray(r.timeline) || r.timeline.length > MAX_STEPS) return 'bad timeline'
  if (JSON.stringify(raw).length > MAX_RECORD) return 'record too large'
  const rv = c.reviewing && typeof c.reviewing === 'object' ? c.reviewing : null
  const reviewing = rv && typeof rv.card === 'string' && typeof rv.batch === 'string' && Number.isInteger(rv.rev)
    ? { card: sanitize(rv.card, 200), batch: sanitize(rv.batch, 200), rev: rv.rev } : undefined
  const timeline = r.timeline.map((v: unknown) => stepOf(v, c.board, keep)).filter((s: Step | null): s is Step => !!s)
    .sort((a: Step, b: Step) => a.at - b.at)
  const pictures = strs(r.pictures).filter((p) => PICTURE_ID.test(p)).slice(0, MAX_PICTURES)
  const rs = c.resumes && typeof c.resumes === 'object' ? c.resumes : null
  const resumes = rs && typeof rs.id === 'string' && CAPTURE_ID.test(rs.id) && rs.id !== r.id && num(rs.at) !== undefined ? { id: rs.id, at: rs.at as number } : undefined
  // each frame's size on screen: whole pixels within what a shot takes, a few dozen frames at most
  const px = (v: unknown) => { const n = num(v); return n !== undefined && n >= 1 && n <= 10_000 ? Math.round(n) : undefined }
  const sizes = Object.fromEntries(Object.entries(r.sizes && typeof r.sizes === 'object' && !Array.isArray(r.sizes) ? r.sizes as Record<string, any> : {}).slice(0, 50)
    .flatMap(([f, v]) => { const w = px(v?.w), h = px(v?.h); return /^[\w./-]{1,300}$/.test(f) && w && h ? [[f, { w, h, ...(v?.play === true ? { play: true as const } : {}) }]] : [] }))
  return {
    format: 'marver.jam.capture', v: 1, id: r.id,
    context: { canvas: str(c.canvas, 300) ?? '', board: c.board, ...(str(c.session, 200) ? { session: str(c.session, 200) } : {}), ...(reviewing ? { reviewing } : {}), ...(resumes ? { resumes } : {}), ...(c.interrupted === true ? { interrupted: true as const } : {}), ...(c.review === true ? { review: true as const } : {}) },
    view: viewOf(r.view), timeline, pictures, ...(Object.keys(sizes).length ? { sizes } : {}),
  }
}

export const hashOf = (v: unknown): string => createHash('sha256').update(typeof v === 'string' ? v : JSON.stringify(v)).digest('hex')

/** Store a sealed record once. A second post of the same record is a no-op; a different record under
 *  an id already stored is refused (the record never changes). */
export function storeCapture(root: string, record: CaptureRecord): { hash: string; existed: boolean } | string {
  const dir = capturesDir(root)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, `${record.id}.json`)
  const body = JSON.stringify(record)
  const hash = hashOf(body)
  if (existsSync(file)) return hashOf(readFileSync(file, 'utf8')) === hash ? { hash, existed: true } : 'a different capture is stored under this id'
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, body); fsyncSync(fd) } finally { closeSync(fd) }
  renameSync(tmp, file)
  return { hash, existed: false }
}

/** A stored record and the hash of its bytes as they are now (a file edited after the seal hashes
 *  differently, and claim refuses it). */
export function readCapture(root: string, id: string): { record: CaptureRecord; hash: string } | null {
  if (!CAPTURE_ID.test(id)) return null
  try {
    const body = readFileSync(join(capturesDir(root), `${id}.json`), 'utf8')
    return { record: JSON.parse(body) as CaptureRecord, hash: hashOf(body) }
  } catch { return null }
}

/** When the capture started: the time in its id. */
export const madeOf = (id: string): number => Number(/^cap-(\d+)-/.exec(id)?.[1] ?? 0)

/** The frames a capture is about (what its run reserves, and pictures before and after): the ones you
 *  touched, not every frame that was on screen - the rule is shared with the page (shared/capture-frames.ts). */
export function captureFrames(r: CaptureRecord): string[] {
  return touchedFrames(r.timeline, r.view, true, r.context.resumes?.at)
}

/** What you said and wrote, in time order: the words and the notes merged - or your edit. */
export function captureWords(r: CaptureRecord, edited?: string): string {
  // an edit - even an empty one, which deleted everything - stands in for the words and the notes
  if (edited !== undefined) return edited.trim()
  return speechLines(r.timeline.flatMap((s) => (s.event === 'words' || s.event === 'note' ? [{ kind: s.event, text: s.text }] : [])))
}


/** The owner's request as a capture carries it: its words and notes (or their edit), then the notes added in its
 *  read-back - what the comment, the ping's title and `jam next`'s brief all quote. */
export function requestWords(p: { record: CaptureRecord; edited?: string; added?: { text: string }[] }, sep = '\n'): string {
  return [captureWords(p.record, p.edited), ...(p.added ?? []).map((a) => a.text.trim())].filter(Boolean).join(sep)
}

/** The words and notes said or written after `since` (a resumed capture's new part - every step it
 *  carried over sits before that instant), in time order. */
export function wordsSince(r: CaptureRecord, since: number): string {
  return speechLines(r.timeline.filter((s) => s.at > since).flatMap((s) => (s.event === 'words' || s.event === 'note' ? [{ kind: s.event, text: s.text }] : [])))
}
/** The words and notes up to `until` - a resumed capture's carried part (what `wordsSince` leaves out), in time order. */
export function wordsUntil(r: CaptureRecord, until: number): string {
  return speechLines(r.timeline.filter((s) => s.at <= until).flatMap((s) => (s.event === 'words' || s.event === 'note' ? [{ kind: s.event, text: s.text }] : [])))
}

/** Does `next` continue `prev` (Resume)? Every step of `prev`, in order, moved by one offset, comes
 *  first, all before `at`; then only steps after `at`; and every picture of `prev` is kept. */
export function continues(prev: CaptureRecord, next: CaptureRecord, at: number): boolean {
  const a = prev.timeline, b = next.timeline
  if (b.length < a.length || !prev.pictures.every((p) => next.pictures.includes(p))) return false
  if (!a.length) return b.every((x) => x.at > at)
  const d = b[0].at - a[0].at
  // times on the page clock are fractional milliseconds: "moved by d" holds to a microsecond
  const near = (x: number, y: number) => Math.abs(x - y) < 1e-3
  // (a note's files are what intake could verify then - a resumed record is never refused for a file chip, plan D5)
  const bare = (x: Step): string => { const { at: _a, ...r } = x as Step & { words?: unknown; files?: unknown; filesDropped?: unknown }; if (r.event === 'note') { delete r.files; delete r.filesDropped } return JSON.stringify('words' in r && Array.isArray(r.words) ? { ...r, words: (r.words as { w: string }[]).map((w) => w.w) } : r) }
  const wordsMoved = (x: Step, y: Step): boolean => {
    const wx = (x as { words?: { at: number }[] }).words, wy = (y as { words?: { at: number }[] }).words
    if (!wx || !wy) return !wx && !wy
    // each word moved by d, and still before the resume
    return wx.length === wy.length && wx.every((w, i) => near(wy[i].at - w.at, d) && wy[i].at < at)
  }
  for (let i = 0; i < a.length; i++) if (!near(b[i].at - a[i].at, d) || b[i].at >= at || bare(a[i]) !== bare(b[i]) || !wordsMoved(a[i], b[i])) return false
  return b.slice(a.length).every((x) => x.at > at)
}

/** The first pick, click or laser stroke that went over something: where the capture's comment is pinned - its element
 *  (`bundle`), or a drawing's element (`draw`: a pick's or click's `bundle.draw`, a stroke's `over[0]` - spec 40 10.9,
 *  10.18). */
export function firstPoint(r: CaptureRecord): { frame?: string; bundle: Bundle; draw?: DrawRef } | undefined {
  for (const s of r.timeline) {
    if (s.event === 'pick' || s.event === 'click') return { frame: s.frame, bundle: s.bundle, ...(s.bundle.draw ? { draw: s.bundle.draw } : {}) }
    if (s.event === 'laser' && s.over[0]) {
      const o = s.over[0]
      const draw = o.draw ?? o.bundle?.draw
      return { frame: o.frame ?? s.frame, bundle: o.bundle ?? {}, ...(draw ? { draw } : {}) }
    }
  }
  return undefined
}

/** "0:19 · 2 points · 1 picture" - the short line a capture's comment carries. */
export function factsOf(r: CaptureRecord): string {
  const first = r.timeline[0]?.at ?? 0, last = r.timeline[r.timeline.length - 1]?.at ?? first
  const s = Math.max(0, Math.round((last - first) / 1000))
  const points = r.timeline.filter((x) => x.event === 'pick' || x.event === 'click').length
  const strokes = r.timeline.filter((x) => x.event === 'laser').length
  const notes = r.timeline.filter((x) => x.event === 'note').length
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  return [`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, strokes ? plural(strokes, 'stroke') : '', points ? plural(points, 'point') : '', r.pictures.length ? plural(r.pictures.length, 'picture') : '', notes ? plural(notes, 'note') : '']
    .filter(Boolean).join(' · ')
}

// ---- pictures ----------------------------------------------------------------------------------------

export interface PictureEntry { file: string; frame: string; when: number; capture?: string; batch?: string
  /** the stale-surface guard could not read it (0.26.1): kept, but not known to be free of Chrome's tiling */
  unchecked?: true
  /** the Mac app's picture of the play stage, as the owner saw it (A4.6 #33, #37); a drawing's own export with a stroke
   *  drawn on it (spec 40 10.14); absent, the server's render */
  source?: 'live' | 'drawing-export'
  /** a laser stroke's picture (spec 40 10.14) */
  kind?: 'stroke'
  /** its capture sealed with it in the record: the sweep never reads that record for it again */
  listed?: true }

const readIndex = (root: string): Record<string, PictureEntry> => {
  try { const v = JSON.parse(readFileSync(indexFile(root), 'utf8')); return v && typeof v === 'object' ? v : {} } catch { return {} }
}
const writeIndex = (root: string, ix: Record<string, PictureEntry>) => {
  mkdirSync(jamDir(root), { recursive: true })
  const tmp = `${indexFile(root)}.${randomBytes(6).toString('hex')}.tmp`
  writeFileSync(tmp, JSON.stringify(ix), { mode: 0o600 })
  renameSync(tmp, indexFile(root))
}

/** Keep a shot as a jam picture: copied into design/.local/jam/pictures under a new opaque id. Two
 *  shots of one frame are two files. */
export function addPicture(root: string, shotPath: string, entry: Omit<PictureEntry, 'file' | 'when'>): string {
  const id = `p-${randomBytes(8).toString('hex')}`
  mkdirSync(picturesDir(root), { recursive: true })
  const file = join('pictures', `${id}.png`)
  copyFileSync(resolve(root, shotPath), join(jamDir(root), file))
  const ix = readIndex(root)
  ix[id] = { file, when: Date.now(), ...entry }
  writeIndex(root, ix)
  return id
}

/** A picture's file by its id - looked up in the index, resolved, and it must stay inside
 *  design/.local/jam/ (an index entry that points elsewhere is refused). */
export function picturePath(root: string, id: string): { path: string; entry: PictureEntry } | null {
  if (!PICTURE_ID.test(id)) return null
  const entry = readIndex(root)[id]
  if (!entry || typeof entry.file !== 'string') return null
  try {
    const base = realpathSync(jamDir(root))
    const real = realpathSync(resolve(jamDir(root), entry.file))
    const rel = relative(base, real)
    if (!rel || rel.startsWith('..') || rel.includes(`..${sep}`)) return null
    return { path: real, entry }
  } catch { return null }
}

/** Keep a live picture's bytes (A4.6 #37) - already checked whole (`checkPng`) - as a jam picture: the same store and
 *  index as a render, the file 600, `source: 'live'` on its entry. */
export function addPictureBytes(root: string, png: Uint8Array, entry: { frame: string; capture: string; source: 'live' | 'drawing-export'; kind?: 'stroke' }): string {
  const id = `p-${randomBytes(8).toString('hex')}`
  mkdirSync(picturesDir(root), { recursive: true })
  const file = join('pictures', `${id}.png`)
  writeFileSync(join(jamDir(root), file), png, { mode: 0o600, flag: 'wx' })
  const ix = readIndex(root)
  ix[id] = { file, when: Date.now(), ...entry }
  writeIndex(root, ix)
  return id
}

/** Pictures no record keeps are removed after an hour: one whose capture never sealed, and (A4.6 #36) one its sealed
 *  capture's record does not list - a live upload or a render that landed after its shot had settled without it. One
 *  found listed is marked, so a record is read for it once; a record that cannot be read keeps everything. */
export function sweepPictures(root: string, now = Date.now()) {
  const ix = readIndex(root)
  const lists = new Map<string, string[] | null>()
  const listOf = (capture: string) => {
    if (!lists.has(capture)) lists.set(capture, readCapture(root, capture)?.record.pictures ?? null)
    return lists.get(capture)!
  }
  let changed = false
  for (const [id, e] of Object.entries(ix)) {
    if (!e.capture || e.batch || e.listed || now - e.when < 3_600_000) continue
    if (existsSync(join(capturesDir(root), `${e.capture}.json`))) {
      const listed = listOf(e.capture)
      if (!listed) continue
      if (listed.includes(id)) { e.listed = true; changed = true; continue }
    }
    try { rmSync(join(jamDir(root), e.file), { force: true }) } catch { /* gone */ }
    delete ix[id]; changed = true
  }
  if (changed) writeIndex(root, ix)
}

/** The pictures a packet member's brief names - its capture's, the capture it reviewed, a session record's captures' -
 *  each once, as files the agent can open (A4.6 #38): `file` relative to the repo, resolved through `picturePath`, so an
 *  id that no longer resolves is left out; `live` for the owner's screen in play, `drawing` for a drawing's own export.
 *  Spec 40 10.14: each says what it is (`kind`: a stroke's picture, with its number, or an end picture), and the
 *  member's own capture names at most 8 to open first (`first`) - its stroke pictures newest first, then its end
 *  pictures - listed ahead of the rest in that order. Spec 41: then the reviewed run's pictures (`reviewed.shots`), each
 *  `kind: before|after, reviewed: true`. */
export function packetPictures(root: string, brief: Brief): PacketPicture[] {
  const own = brief.capture?.record
  const records = [own, brief.capture?.reviewed?.capture?.record, ...(brief.wrapup?.content.captures ?? []).map((c) => c.record)]
  const ids = records.flatMap((r) => r?.pictures ?? [])
  const steps = new Map<string, Extract<Step, { event: 'picture' }>>()
  for (const r of records) for (const s of r?.timeline ?? []) if (s.event === 'picture' && !steps.has(s.id)) steps.set(s.id, s)
  const out: PacketPicture[] = []
  for (const id of new Set(ids)) {
    const p = picturePath(root, id)
    if (!p) continue
    const s = steps.get(id)
    const kind = s?.why === 'stroke' || p.entry.kind === 'stroke' ? 'stroke' as const : s?.why === 'end' ? 'end' as const : undefined
    out.push({ id, frame: p.entry.frame, file: ['design', '.local', 'jam', ...p.entry.file.split(/[\\/]/)].join('/'), ...(p.entry.source === 'live' ? { live: true as const } : {}),
      ...(p.entry.source === 'drawing-export' ? { drawing: true as const } : {}), ...(kind ? { kind } : {}), ...(kind === 'stroke' && s?.n !== undefined ? { stroke: s.n } : {}) })
  }
  // spec 41: the run the capture reviewed - its changed frames before and after it, after everything else and never
  // among the first to open (a picture whose file is gone is left out)
  const listed = new Set(out.map((p) => p.id))
  const reviewed: PacketPicture[] = []
  for (const s of brief.capture?.reviewed?.shots ?? []) {
    for (const kind of ['before', 'after'] as const) {
      const id = s[kind]
      if (!id || listed.has(id)) continue
      const p = picturePath(root, id)
      if (!p) continue
      listed.add(id)
      reviewed.push({ id, frame: s.frame, file: ['design', '.local', 'jam', ...p.entry.file.split(/[\\/]/)].join('/'), kind, reviewed: true })
    }
  }
  return [...readingOrder(out, own), ...reviewed]
}

/** The files a packet member's brief names (0.42, spec 41 section 6, plan section 6), as files the agent opens by their
 *  repo-relative path - a PROJECTION of the brief, recomputed every time a packet member is (re)built, never kept beside
 *  it: a message deleted, a capture withdrawn or another person's message left out takes its files with it. Each source
 *  is checked on ITS OWN board: the member's messages (asks, history, the asks it follows) on the member's board, the
 *  reviewed run's asks on that run's board, a capture's notes and its read-back notes on the capture's board (each
 *  nested capture on its own). Listed only when the store finds the blob on that board, its sidecar matching and its
 *  bytes re-hashed (a Codex run can write the store, plan D1); each path once per source. `owner`: the owner's own -
 *  their ledgered messages (`Msg.owner`, which `textOf` gave files only from owner-ledgered events) and their captures;
 *  anything else is context only. */
export function packetFiles(root: string, member: { board: string; brief: Brief }, verify: (root: string, board: string, ref: FileRef, opts: { hash?: boolean }) => boolean = (r, b, ref, o) => verifyRef(localStore(r), b, ref, o)): PacketFile[] {
  const out: PacketFile[] = []
  const seen = new Set<string>()
  const add = (board: string | undefined, refs: unknown, from: PacketFile['from'], owner: boolean, msg?: string) => {
    if (!board || !/^[a-z0-9][a-z0-9-]*$/.test(board) || !Array.isArray(refs)) return
    for (const r of refs.slice(0, FILE_LIMITS.local.perMessage)) {
      if (!validFileRef(r)) continue
      const path = filesPath(board, r)
      const key = `${from}\t${msg ?? ''}\t${path}\t${r.name}`
      if (seen.has(key)) continue
      seen.add(key)
      let ok = false
      try { ok = verify(root, board, r, { hash: true }) } catch { ok = false }
      if (!ok) continue
      out.push({ path, name: sanitize(r.name, 200), type: r.type, size: r.size, from, ...(msg ? { msg } : {}), owner })
    }
  }
  const msgs = (board: string | undefined, l: { id: string; owner?: boolean; files?: FileRef[] }[] | undefined) => { for (const m of l ?? []) add(board, m.files, 'message', !!m.owner, m.id) }
  const b = member.brief
  if (!b) return out   // (a packet from an older journal may hold a member without its brief: it lists nothing)
  msgs(member.board, b.asks)
  msgs(member.board, b.history)
  msgs(member.board, b.follows?.asks)
  const capture = (c: { record: CaptureRecord; added?: { files?: FileRef[]; id?: string }[] } | undefined) => {
    if (!c?.record?.context) return
    const board = c.record.context.board
    for (const s of c.record.timeline ?? []) if (s.event === 'note') add(board, s.files, 'note', true)
    for (const a of c.added ?? []) add(board, a.files, 'added', true, a.id)
  }
  capture(b.capture)
  const rv = b.capture?.reviewed
  if (rv?.board) msgs(rv.board, rv.asks)
  capture(rv?.capture)
  for (const c of b.wrapup?.content.captures ?? []) capture(c as { record: CaptureRecord; added?: { files?: FileRef[]; id?: string }[] })
  return out
}

/** The pictures to open first (spec 40 10.14): the member's own capture's stroke pictures, newest first, then its end
 *  pictures, at most 8 - marked `first` and put ahead of the rest, which keep their order. */
export function readingOrder(pictures: PacketPicture[], own?: CaptureRecord): PacketPicture[] {
  if (!own) return pictures
  const at = new Map(own.timeline.flatMap((s) => (s.event === 'picture' ? [[s.id, s.at] as const] : [])))
  const mine = pictures.filter((p) => at.has(p.id))
  const strokes = mine.filter((p) => p.kind === 'stroke').sort((a, b) => (at.get(b.id) ?? 0) - (at.get(a.id) ?? 0))
  const ends = mine.filter((p) => p.kind === 'end').sort((a, b) => (at.get(a.id) ?? 0) - (at.get(b.id) ?? 0))
  const first = [...strokes, ...ends].slice(0, PICTURES.openFirst)
  const chosen = new Set(first.map((p) => p.id))
  return [...first.map((p) => ({ ...p, first: true as const })), ...pictures.filter((p) => !chosen.has(p.id))]
}

// ---- a live picture's bytes, checked whole (A4.6 #37, r1 #10) -------------------------------------------------

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
/** Does it open with the PNG signature? The route's 415, before the whole check. */
export const isPng = (b: Uint8Array): boolean => b.length >= 8 && PNG_SIGNATURE.every((x, i) => b[i] === x)
/** what Chromium's `toPNG()` writes: 8-bit RGBA (6), or RGB (2) for an opaque image - and its bytes a pixel */
const CHANNELS: Record<number, number> = { 6: 4, 2: 3 }
const inflateAsync = promisify(inflate)

let checking: Promise<unknown> = Promise.resolve()
/**
 * A PNG checked whole, with no decoder added: its size, or why not. Every chunk walked from the signature, each length
 * inside the body and each CRC right; `IHDR` first, 13 bytes, 1-4096 a side, 8-bit RGBA or RGB, never interlaced; the
 * `IDAT` chunks consecutive, `IEND` last and empty, nothing after it; any other critical chunk refused, ancillary ones
 * skipped. The joined `IDAT` inflated to exactly the raw size (a filter byte a row, each 0-4), never past it. Undoing
 * the filters cannot fail on such data, so it is not done. One check at a time in the server, so at most one raw image
 * is held.
 */
export function checkPng(bytes: Uint8Array): Promise<{ width: number; height: number } | string> {
  const run = checking.then(() => checkPngNow(bytes))
  checking = run.catch(() => {})
  return run
}

async function checkPngNow(bytes: Uint8Array): Promise<{ width: number; height: number } | string> {
  if (!isPng(bytes)) return 'not a PNG'
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let head: { width: number; height: number; channels: number } | null = null
  const idat: Buffer[] = []
  let idatEnded = false, ended = false
  for (let off = 8; off < b.length;) {
    if (ended) return 'data after IEND'
    if (b.length - off < 12) return 'a chunk cut short'
    const len = b.readUInt32BE(off)
    const type = b.toString('latin1', off + 4, off + 8)
    if (!/^[A-Za-z]{4}$/.test(type)) return 'a chunk with no name'
    if (len > b.length - off - 12) return `${type} cut short`
    const data = b.subarray(off + 8, off + 8 + len)
    if (crc32(b.subarray(off + 4, off + 8 + len)) !== b.readUInt32BE(off + 8 + len)) return `${type}'s CRC is wrong`
    off += 12 + len
    if (!head) {
      if (type !== 'IHDR' || len !== 13) return 'IHDR is not first'
      const width = data.readUInt32BE(0), height = data.readUInt32BE(4)
      if (width < 1 || height < 1 || width > BOUNDS.captureLong || height > BOUNDS.captureLong) return `${width}x${height} is past ${BOUNDS.captureLong}`
      if (data[8] !== 8 || !CHANNELS[data[9]]) return `bit depth ${data[8]}, colour type ${data[9]}: not 8-bit RGBA or RGB`
      if (data[10] || data[11] || data[12]) return 'compression, filter or interlace other than 0'
      head = { width, height, channels: CHANNELS[data[9]] }
      continue
    }
    if (type === 'IDAT') {
      if (idatEnded) return 'IDAT chunks apart'
      idat.push(data)
      continue
    }
    if (idat.length) idatEnded = true
    if (type === 'IEND') { if (len) return 'IEND not empty'; ended = true; continue }
    if (type.charCodeAt(0) < 0x61) return `a critical ${type}`
  }
  if (!head) return 'no IHDR'
  if (!ended) return 'no IEND'
  if (!idat.length) return 'no IDAT'
  const row = 1 + head.width * head.channels
  const size = head.height * row
  let raw: Buffer
  try { raw = await inflateAsync(Buffer.concat(idat), { maxOutputLength: size }) } catch { return 'IDAT does not inflate to its size' }
  if (raw.length !== size) return 'IDAT inflates short'
  for (let y = 0; y < head.height; y++) if (raw[y * row] > 4) return `row ${y}'s filter is ${raw[y * row]}`
  return { width: head.width, height: head.height }
}

/** Every capture id stored (for the sweep and the tests). */
export const storedCaptures = (root: string): string[] => {
  try { return readdirSync(capturesDir(root)).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) } catch { return [] }
}
export const pictureFileSize = (p: string): number => { try { return statSync(p).size } catch { return 0 } }
