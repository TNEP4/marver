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
import { PICTURES } from '../../shared/stroke.ts'
import type { Brief, Bundle, CaptureRecord, PacketPicture, Step, View } from './types.ts'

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

function bundleOf(v: unknown): Bundle {
  const b = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const out: Bundle = {}
  for (const k of ['tag', 'quote', 'testId', 'ariaLabel', 'role', 'cssPath', 'source'] as const) { const s = str(b[k], 600); if (s) out[k] = s }
  return out
}
function viewOf(v: unknown): View {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>
  const out: View = {}
  for (const k of ['board', 'theme', 'viewport', 'variant', 'mode'] as const) { const s = str(o[k], 200); if (s) out[k] = s }
  for (const k of ['width', 'height', 'zoom'] as const) { const n = num(o[k]); if (n !== undefined) out[k] = n }
  const frames = strs(o.frames); if (frames.length) out.frames = frames
  return out
}

/** One step as the record keeps it - every field typed and capped; an unknown event is dropped. */
function stepOf(v: unknown): Step | null {
  const o = (v && typeof v === 'object' ? v : null) as Record<string, any> | null
  const at = num(o?.at)
  if (!o || at === undefined) return null
  const base = { at, ...(str(o.frame, 300) ? { frame: str(o.frame, 300) } : {}) }
  switch (o.event) {
    case 'words': return { ...base, event: 'words', text: str(o.text, 20_000) ?? '', ...(Array.isArray(o.words) ? { words: o.words.slice(0, 10_000).flatMap((w: any) => (typeof w?.w === 'string' && num(w.at) !== undefined ? [{ w: sanitize(w.w, 100), at: w.at }] : [])) } : {}) }
    case 'note': return { ...base, event: 'note', text: str(o.text, 20_000) ?? '' }
    case 'pick': case 'click': case 'hover': {
      const mode = ['canvas', 'interact', 'play'].includes(o.mode) ? o.mode : 'canvas'
      return { ...base, event: o.event, bundle: bundleOf(o.bundle), mode, ...(num(o.point) !== undefined ? { point: o.point } : {}), ...(o.selects === true ? { selects: true } : {}) }
    }
    case 'field': return { ...base, event: 'field', bundle: bundleOf(o.bundle), value: str(o.value, 2000) ?? '' }
    case 'screen': return { ...base, event: 'screen', to: str(o.to, 300) ?? '' }
    case 'scroll': return num(o.y) !== undefined ? { ...base, event: 'scroll', y: o.y } : null
    case 'view': return { ...base, event: 'view', view: viewOf(o.view) }
    case 'select': return { ...base, event: 'select', frames: strs(o.frames) }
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
 *  `kind` (a category) anywhere is refused - a capture has none. Returns the record or why not. */
export function checkRecord(raw: unknown): CaptureRecord | string {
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
  const timeline = r.timeline.map(stepOf).filter((s: Step | null): s is Step => !!s)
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
  const bare = (x: Step): string => { const { at: _a, ...r } = x as Step & { words?: unknown }; return JSON.stringify('words' in r && Array.isArray(r.words) ? { ...r, words: (r.words as { w: string }[]).map((w) => w.w) } : r) }
  const wordsMoved = (x: Step, y: Step): boolean => {
    const wx = (x as { words?: { at: number }[] }).words, wy = (y as { words?: { at: number }[] }).words
    if (!wx || !wy) return !wx && !wy
    // each word moved by d, and still before the resume
    return wx.length === wy.length && wx.every((w, i) => near(wy[i].at - w.at, d) && wy[i].at < at)
  }
  for (let i = 0; i < a.length; i++) if (!near(b[i].at - a[i].at, d) || b[i].at >= at || bare(a[i]) !== bare(b[i]) || !wordsMoved(a[i], b[i])) return false
  return b.slice(a.length).every((x) => x.at > at)
}

/** The first pick or click: where the capture's comment is pinned. */
export function firstPoint(r: CaptureRecord): { frame?: string; bundle: Bundle } | undefined {
  const s = r.timeline.find((x) => x.event === 'pick' || x.event === 'click') as (Step & { bundle: Bundle }) | undefined
  return s ? { frame: s.frame, bundle: s.bundle } : undefined
}

/** "0:19 · 2 points · 1 picture" - the short line a capture's comment carries. */
export function factsOf(r: CaptureRecord): string {
  const first = r.timeline[0]?.at ?? 0, last = r.timeline[r.timeline.length - 1]?.at ?? first
  const s = Math.max(0, Math.round((last - first) / 1000))
  const points = r.timeline.filter((x) => x.event === 'pick' || x.event === 'click').length
  const notes = r.timeline.filter((x) => x.event === 'note').length
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`
  return [`${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`, points ? plural(points, 'point') : '', r.pictures.length ? plural(r.pictures.length, 'picture') : '', notes ? plural(notes, 'note') : '']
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
 *  pictures - listed ahead of the rest in that order. */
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
  return readingOrder(out, own)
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
