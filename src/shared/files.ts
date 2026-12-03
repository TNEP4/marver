/**
 * Files in comments and notes (spec 41 section 6, plan specs/42-files-build-plan.md) - the PURE half, shared by the dev
 * server, the CLI and the shell. No node imports here, ever (test/package-boundary.test.ts).
 *
 * A file is stored once per board under its content hash and named in events by a `FileRef` the server made: its `type`
 * is sniffed from the bytes (never the browser's `File.type`, never the name alone), its `name` cleaned on the way in.
 * The client sends back exactly the object the server answered; servers check a `FileRef`, never rewrite it.
 */

export type FileType =
  | 'image/png' | 'image/jpeg' | 'image/gif' | 'image/webp'
  | 'application/pdf' | 'application/zip' | 'video/mp4' | 'video/quicktime' | 'text/plain'

export interface FileRef {
  /** `'f-' + sha256` of the bytes, 64 lowercase hex */
  id: string
  /** at most 200 characters, no control characters, slashes or direction overrides; its extension kept */
  name: string
  /** set by the server from the bytes */
  type: FileType
  /** in bytes */
  size: number
  /** images: always, from a header parse - an image whose size its header does not give is refused (plan D11) */
  w?: number
  h?: number
}

/** What a server says it takes (`GET /__mv/api/capabilities` → `files`); no `files` means no +.
 *  0.43 (plan specs/43 section 2): `uploads` - how many may stream at once for one person (3 when absent); `gen` - the
 *  store's generation (a new volume is a new one; sync's presence cache keys on it); `mineFull` - this person's own
 *  allocation is used up (published, never the owner), as `full` is the canvas's. */
export interface FilesCap { max: number; perMessage: number; full?: boolean; uploads?: number; gen?: string; mineFull?: boolean }
/** The query a caller adds to `GET /__mv/api/capabilities` to be offered `files` (0.43, Codex code r1 #7): both servers
 *  announce `files` only to a request that asks with it - `/__mv/api/capabilities?files=2`. A 0.42 shell, whose
 *  published uploader names no account (`AS_HEADER`) and would see every upload refused 409 `account`, never asks, so it
 *  is never offered the +. The 0.43 shell and 0.43 sync ask. `2` is the file protocol's version: account-bound writes,
 *  touches, uploader records. */
export const FILES_CAP_QUERY = 'files=2'
/** Does this capabilities request ask for `files` (`FILES_CAP_QUERY`)? */
export const asksFiles = (url: URL): boolean => url.searchParams.getAll('files').includes('2')

/** The one parser of a server's `files` capability, for the shell and for sync: only an object whose `max` and
 *  `perMessage` are positive safe integers counts; `uploads` only a positive safe integer, `gen` only a short token,
 *  `full` and `mineFull` only `true`. Anything else is a server without files. */
export function parseFilesCap(f: unknown): FilesCap | undefined {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return undefined
  const o = f as Record<string, unknown>
  const n = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  if (!n(o.max) || !n(o.perMessage)) return undefined
  return {
    max: o.max, perMessage: o.perMessage,
    ...(o.full === true ? { full: true } : {}),
    ...(n(o.uploads) ? { uploads: o.uploads } : {}),
    ...(typeof o.gen === 'string' && /^[\w-]{1,64}$/.test(o.gen) ? { gen: o.gen } : {}),
    ...(o.mineFull === true ? { mineFull: true } : {}),
  }
}

/** The headers of a published file write (plan specs/43): a touch is a body-less PUT that only refreshes a stored blob's
 *  clock (`TOUCH_HEADER: 1`, `content-length: 0`); every published PUT names the account the page wrote it as
 *  (`AS_HEADER`, the opaque id), refused 409 `{ code: 'account' }` under another session. */
export const TOUCH_HEADER = 'x-mv-touch'
export const AS_HEADER = 'x-mv-as'
/** The 507 refusals' words and codes (plan specs/43 section 2). */
export const FULL_CANVAS = "This canvas's storage is full"
export const FULL_MINE = 'You have used your space on this canvas'

/** The Mac app's marker for a shared canvas that can save its files (app 1.4.0, plan specs/43 D4): appended to the
 *  remote session's user agent. */
export const APP_FILES_MARKER = 'MarverFiles/1'
/** How a page on a published canvas saves a file, from its user agent (D4): `direct` - an app that lets a link to the
 *  files route download; `hidden` - an older Marver app, which cancels every download on a shared canvas; `fetch` - a
 *  browser (fetch the bytes, save a `blob:`). */
export function downloadMode(ua: string): 'direct' | 'hidden' | 'fetch' {
  if (/(?:^|\s)MarverFiles\/1(?:\s|$)/.test(ua)) return 'direct'
  if (/\b(?:Marver|MarverDev)\/\d+\.\d+\.\d+\b.*\bElectron\//.test(ua)) return 'hidden'
  return 'fetch'
}

/** What a stored blob's sidecar (`<id>.json`) holds: the ref without its name (one blob, many names). */
export interface Stored { type: FileType; size: number; w?: number; h?: number }

export const FILE_ID = /^f-[0-9a-f]{64}$/
export const FILE_TYPES: readonly FileType[] = ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf', 'application/zip', 'video/mp4', 'video/quicktime', 'text/plain']
/** The two stores' limits (spec 41 section 6, plan specs/43 section 2). `uploads` stream at once per person (one key
 *  locally), `perCanvas` across people, `queue` wait, then 429; `bodyMs` is the whole body's deadline (D8). Published
 *  only: `perPerson` bytes and `perPersonFiles` per person (never the owner or operator), `files` a canvas, and every
 *  blob charged at least `minCharge` (D9). */
export const FILE_LIMITS = {
  local: { max: 25 * 2 ** 20, perMessage: 10, canvas: 2 * 2 ** 30, uploads: 3, perCanvas: 3, queue: 20, bodyMs: 30_000 },
  published: {
    max: 10 * 2 ** 20, perMessage: 10, canvas: 2 ** 30, uploads: 2, perCanvas: 8, queue: 20, bodyMs: 120_000,
    perPerson: 250 * 2 ** 20, perPersonFiles: 500, files: 5000, minCharge: 16 * 2 ** 10,
  },
} as const
export type FileLimits = typeof FILE_LIMITS.local | typeof FILE_LIMITS.published
/** a small file must never decode into a huge picture */
export const MAX_SIDE = 12_000
export const MAX_PIXELS = 50_000_000
export const NAME_MAX = 200

/** Text kinds: decided by the extension, then valid UTF-8 with no NUL - stored as text/plain, never shown inline. */
export const TEXT_EXTS: readonly string[] = ['md', 'txt', 'csv', 'json', 'ts', 'tsx', 'js', 'jsx', 'css', 'html', 'svg']
/** ZIP magic is taken only under one of these names (plan D2): a .jar, .apk or .xpi is a ZIP too, and is refused. */
export const ZIP_EXTS: readonly string[] = ['zip', 'docx', 'xlsx', 'pptx', 'key', 'sketch']

const EXT_OF: Record<FileType, string> = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp', 'application/pdf': 'pdf',
  'application/zip': 'zip', 'video/mp4': 'mp4', 'video/quicktime': 'mov', 'text/plain': 'txt',
}
/** The stored file's extension - from the sniffed type only (plan D3), never from the name. */
export const extOfType = (type: FileType): string => EXT_OF[type]
/** The four types a page may show as a picture (chip preview, sent image, lightbox). Everything else downloads. */
export const previewable = (type: unknown): boolean => type === 'image/png' || type === 'image/jpeg' || type === 'image/gif' || type === 'image/webp'

/** The name's extension, lower case, without the dot ('' when none). */
export const nameExt = (name: string): string => { const m = /\.([A-Za-z0-9]{1,16})$/.exec(name); return m ? m[1].toLowerCase() : '' }
/** A chip's glyph label (700 6px): the extension upper-cased, at most 4 letters, else FILE. */
export const glyphOf = (name: string): string => { const e = nameExt(name); return e && e.length <= 4 ? e.toUpperCase() : 'FILE' }

const at = (b: Uint8Array, i: number, s: string) => { for (let k = 0; k < s.length; k++) if (b[i + k] !== s.charCodeAt(k)) return false; return true }

/** The type of these bytes (section 6's MIME table with plan D2), or null - refused "Can't attach". Magic first, so a
 *  PNG named `x.md` is a PNG; text only under a listed extension, valid UTF-8, no NUL. */
export function sniffType(bytes: Uint8Array, name: string): FileType | null {
  if (!bytes.length) return null
  const b = bytes
  if (b.length >= 8 && b[0] === 0x89 && at(b, 1, 'PNG\r\n\x1a\n')) return 'image/png'
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg'
  if (b.length >= 6 && (at(b, 0, 'GIF87a') || at(b, 0, 'GIF89a'))) return 'image/gif'
  if (b.length >= 12 && at(b, 0, 'RIFF') && at(b, 8, 'WEBP')) return 'image/webp'
  if (b.length >= 5 && at(b, 0, '%PDF-')) return 'application/pdf'
  if (b.length >= 12 && at(b, 4, 'ftyp')) return at(b, 8, 'qt  ') ? 'video/quicktime' : 'video/mp4'
  if (b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && ((b[2] === 3 && b[3] === 4) || (b[2] === 5 && b[3] === 6))) return ZIP_EXTS.includes(nameExt(name)) ? 'application/zip' : null
  if (!TEXT_EXTS.includes(nameExt(name))) return null
  if (b.includes(0)) return null
  try { new TextDecoder('utf-8', { fatal: true }).decode(b); return 'text/plain' } catch { return null }
}

const u16be = (b: Uint8Array, i: number) => (b[i] << 8) | b[i + 1]
const u16le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8)
const u24le = (b: Uint8Array, i: number) => b[i] | (b[i + 1] << 8) | (b[i + 2] << 16)
const u32be = (b: Uint8Array, i: number) => ((b[i] << 24) >>> 0) + ((b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3])
const size = (w: number, h: number) => (w > 0 && h > 0 && Number.isSafeInteger(w) && Number.isSafeInteger(h) ? { w, h } : null)

/** An image's width and height from its header alone (PNG, GIF, WebP, JPEG) - no decode. Null when the parse fails. */
export function imageSize(b: Uint8Array, type: FileType): { w: number; h: number } | null {
  if (type === 'image/png') return b.length >= 24 && at(b, 12, 'IHDR') ? size(u32be(b, 16), u32be(b, 20)) : null
  if (type === 'image/gif') return b.length >= 10 ? size(u16le(b, 6), u16le(b, 8)) : null
  if (type === 'image/webp') {
    if (b.length >= 30 && at(b, 12, 'VP8 ') && b[23] === 0x9d && b[24] === 0x01 && b[25] === 0x2a) return size(u16le(b, 26) & 0x3fff, u16le(b, 28) & 0x3fff)
    if (b.length >= 25 && at(b, 12, 'VP8L') && b[20] === 0x2f) return size(1 + (((b[22] & 0x3f) << 8) | b[21]), 1 + (((b[24] & 0x0f) << 10) | (b[23] << 2) | ((b[22] & 0xc0) >> 6)))
    if (b.length >= 30 && at(b, 12, 'VP8X')) return size(1 + u24le(b, 24), 1 + u24le(b, 27))
    return null
  }
  if (type === 'image/jpeg') {
    // a bounded walk over the segments: every length checked, at most 10 000 segments (each step skips a whole segment,
    // so the walk is cheap on the largest file the store takes)
    const end = b.length
    let i = 2
    for (let n = 0; n < 10_000 && i + 4 <= end; n++) {
      if (b[i] !== 0xff) return null
      while (i < end && b[i] === 0xff) i++                     // fill bytes
      if (i >= end) return null
      const m = b[i++]
      if (m === 0xd8 || m === 0x01 || (m >= 0xd0 && m <= 0xd7)) continue   // no length
      if (m === 0xd9 || m === 0xda) return null                // end of image, or the scan before any frame header
      if (i + 2 > end) return null
      const len = u16be(b, i)
      if (len < 2) return null
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return i + 7 <= end ? size(u16be(b, i + 5), u16be(b, i + 3)) : null
      i += len
    }
    return null
  }
  return null
}

/** Over the pixel limit: refused "Can't attach". */
export const tooLarge = (s: { w: number; h: number }): boolean => s.w > MAX_SIDE || s.h > MAX_SIDE || s.w * s.h > MAX_PIXELS

// control characters, slashes, and the direction overrides that make `gnp.exe` read as `exe.png`
const BAD_NAME = /[\u0000-\u001f\u007f-\u009f/\\‪-‮⁦-⁩‎‏]/
const BAD_NAME_G = new RegExp(BAD_NAME.source, 'g')

/** A name a FileRef may carry: 1-200 characters (UTF-16 units), none of the refused ones, not `.` or `..`. */
export const validName = (name: unknown): name is string =>
  typeof name === 'string' && name.length >= 1 && name.length <= NAME_MAX && !BAD_NAME.test(name) && name.trim() === name && name !== '.' && name !== '..' && name.trim().length > 0

/** The server's name for an upload (plan D6): `x-mv-name` decoded once by the caller, every refused character made
 *  `_`, cut to 200 keeping the extension; an empty one becomes `file.<ext>` of the sniffed type. Always `validName`. */
/** The extensions a saved file of each type may wear (0.43 security review F1). A PDF's magic is 5 bytes and an
 *  MP4/MOV's 4 at offset 4: a script can start with either, so the name a file is SAVED under must follow its type -
 *  never `Brief.command` for a "video", never `x.html` for a picture. */
const EXTS_OF: Record<FileType, readonly string[]> = {
  'image/png': ['png'], 'image/jpeg': ['jpg', 'jpeg'], 'image/gif': ['gif'], 'image/webp': ['webp'],
  'application/pdf': ['pdf'], 'application/zip': ZIP_EXTS, 'video/mp4': ['mp4', 'm4v'], 'video/quicktime': ['mov'],
  'text/plain': TEXT_EXTS,
}
/** Does this name's extension belong to its type? */
export const nameFitsType = (name: string, type: FileType): boolean => EXTS_OF[type].includes(nameExt(name))
/** The name a file is saved under: its own when its extension fits its type, else that name plus the type's extension
 *  (`Brief.command` stored as a video saves as `Brief.command.mp4`). Used by the server's names, its `?name=`, and
 *  every download in the shell - a name a 0.42 log carries included. */
export const savedName = (name: string, type: FileType): string => (nameFitsType(name, type) ? name : `${name}.${extOfType(type)}`)

export function cleanName(raw: string, type: FileType): string {
  let n = String(raw ?? '').replace(BAD_NAME_G, '_').trim()
  if (!n || n === '.' || n === '..' || /^\.+$/.test(n)) n = `file.${extOfType(type)}`
  // the extension follows the type before the cut, which keeps the last extension (F1)
  n = savedName(n, type)
  if (n.length > NAME_MAX) {
    const e = nameExt(n)
    const tail = e ? `.${e}` : ''
    // cut by code points, so a pair is never split
    const chars = Array.from(n.slice(0, n.length - tail.length))
    let base = ''
    for (const c of chars) { if (base.length + c.length + tail.length > NAME_MAX) break; base += c }
    n = (base.trim() || 'file') + tail
  }
  return validName(n) ? n : `file.${extOfType(type)}`
}

const REF_KEYS = new Set(['id', 'name', 'type', 'size', 'w', 'h'])
const posInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0

/** A FileRef as an event may carry it: exactly its keys, each by its grammar. */
export function validFileRef(x: unknown): x is FileRef {
  if (!x || typeof x !== 'object' || Array.isArray(x)) return false
  const o = x as Record<string, unknown>
  for (const k of Object.keys(o)) if (!REF_KEYS.has(k)) return false
  if (typeof o.id !== 'string' || !FILE_ID.test(o.id)) return false
  if (!validName(o.name)) return false
  if (typeof o.type !== 'string' || !FILE_TYPES.includes(o.type as FileType)) return false
  if (!posInt(o.size)) return false
  // an image always carries its size (plan D11: one whose header gives none is never stored); nothing else does
  const hasW = 'w' in o, hasH = 'h' in o
  if (previewable(o.type) ? !hasW || !hasH || !posInt(o.w) || !posInt(o.h) || tooLarge({ w: o.w, h: o.h }) : hasW || hasH) return false
  return true
}

/** A message's files: an array of at most `max` valid refs, no id twice. */
export function validFileRefs(x: unknown, max: number): x is FileRef[] {
  if (!Array.isArray(x) || x.length > max) return false
  const ids = new Set<string>()
  for (const r of x) { if (!validFileRef(r) || ids.has(r.id)) return false; ids.add(r.id) }
  return true
}

/** Does this ref describe that stored blob? Type, size and the image's size equal (absent equals absent). */
export const sameStored = (ref: FileRef, s: Stored): boolean =>
  ref.type === s.type && ref.size === s.size && ref.w === s.w && ref.h === s.h

/** A message's content (plan D7): words, or at least one file. */
export const hasContent = (m: { body?: unknown; files?: unknown }): boolean =>
  (typeof m.body === 'string' && m.body.trim().length > 0) || (Array.isArray(m.files) && m.files.length > 0)

/** The blob's path in the repo, `/`-separated: what agents and `marver comments list --json` are given. */
export const filesPath = (board: string, ref: Pick<FileRef, 'id' | 'type'>): string => `design/.local/files/${board}/${ref.id}.${extOfType(ref.type)}`

/** Two lists name the same files in the same order. */
export const sameFiles = (a: readonly FileRef[] | undefined, b: readonly FileRef[] | undefined): boolean => {
  const x = a ?? [], y = b ?? []
  return x.length === y.length && x.every((r, i) => r.id === y[i].id && r.name === y[i].name)
}
