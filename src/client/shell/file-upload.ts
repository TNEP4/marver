/**
 * Files on their way to the canvas's store (spec 41 section 6, plan specs/42-files-build-plan.md section 8 package C):
 * every file a composer takes - pasted, dropped or picked - is read, sniffed and sized here, in the page, then PUT to
 * `/__mv/api/files/<board>/<id>` with the canvas's CSRF echo (`x-mv-c`) and its name (`x-mv-name`, URI-encoded). The
 * id is `'f-' + sha256` of the bytes, computed here; the server checks it. At most 3 go at once; the rest wait in order.
 *
 * What a page may SHOW of a file is decided by the server's `type` in the answered `FileRef` - never the browser's
 * `File.type`, never the name. Before the answer, the one exception is a `blob:` preview of a PNG, JPEG, GIF or WebP
 * this page sniffed AND sized itself (plan D11): anything else shows its extension glyph until the server says.
 *
 * A job is kept by its chip's key, so a composer that closes and opens again (a card closed while a file uploads)
 * takes the answer when it comes - and an answer for a chip no composer holds any more is dropped there.
 */
import { imageSize, previewable, sniffType, tooLarge, validFileRef, type FileRef, type FilesCap } from '../../shared/files.ts'
import { ROUTE } from '../const.ts'
import { mvFetch, withWs } from './api.ts'

/** What became of one file: stored (the server's `FileRef`, used as it is), refused for good (its why, never sent), or
 *  failed (a retry may work). */
export type UploadResult =
  | { ok: true; ref: FileRef }
  | { ok: false; refused: true; why: string }
  | { ok: false; refused: false; why: string }

/** How many upload at once (plan section 4: 3 locally). */
export const UPLOADS = 3

const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
/** "Over 25 MB": a limit in whole megabytes. */
export const overSize = (max: number) => `Over ${Math.round(max / 2 ** 20)} MB`
export const CANT = "Can't attach"
export const OVER_COUNT = (n: number) => `Over ${n} files`
export const UPLOAD_AGAIN = 'Upload again'

// ---- the queue: 3 at once, the rest in order ------------------------------------------------------------------------
let running = 0
const waiting: (() => void)[] = []
const acquire = (): Promise<void> => {
  if (running < UPLOADS) { running++; return Promise.resolve() }
  return new Promise((r) => waiting.push(r))
}
/** the slot goes straight to the next in line: nobody can step in between and make a fourth */
const release = () => { const next = waiting.shift(); if (next) next(); else running-- }
/** For the tests: how many are uploading now, and how many wait. */
export const queueState = () => ({ running, waiting: waiting.length })

// ---- in the page: the bytes' type, size and id ---------------------------------------------------------------------

/** `'f-' + sha256(bytes)`, 64 lowercase hex - the id the server checks against what it received. */
export async function fileId(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource))
  return 'f-' + Array.from(d, (b) => b.toString(16).padStart(2, '0')).join('')
}

/** What the page may know before the server answers: refused (its why), or an optional `blob:` preview - only for a
 *  PNG, JPEG, GIF or WebP sniffed and sized here (plan D11). The type is the server's to decide; this only spares an
 *  upload the server would refuse anyway, with the same rules (`src/shared/files.ts`). */
export function inspect(bytes: Uint8Array, name: string): { refused: string } | { previewType?: string } {
  const type = sniffType(bytes, name)
  if (!type) return { refused: CANT }
  if (!previewable(type)) return {}
  const size = imageSize(bytes, type)
  if (!size || tooLarge(size)) return { refused: CANT }
  return { previewType: type }
}

// ---- the jobs, by chip key ----------------------------------------------------------------------------------------
interface Source { board: string; blob: Blob; name: string; max: number }
const jobs = new Map<string, Promise<UploadResult>>()
const sources = new Map<string, Source>()
/** A chip key's `blob:` preview (made only after the page sniffed and sized the picture), and a stored id's - so a stored
 *  chip shows the bytes it already has rather than asking the server again. */
const previews = new Map<string, string>()
const byId = new Map<string, string>()

/** The answer this chip waits for, if its upload is still known to this page. */
export const jobOf = (key: string): Promise<UploadResult> | undefined => jobs.get(key)
/** Can this chip's file be sent again (its bytes are still in this page)? */
export const canRetry = (key: string): boolean => sources.has(key)
/** The `blob:` preview of a chip on its way (a sniffed, sized picture) - none for anything else. */
export const localPreview = (key: string): string | undefined => previews.get(key)

/** The URL a stored file is read from (the owner's own page: the cookie and same-origin fetch, plan section 5). */
export const fileUrl = (board: string, ref: Pick<FileRef, 'id'>) => withWs(`${ROUTE}/api/files/${encodeURIComponent(board)}/${ref.id}`)
/** What a stored picture shows: this page's own bytes when it sent them, else the server's - and only when the
 *  server's type says it is a picture. */
export const previewUrl = (board: string, ref: FileRef): string | undefined =>
  previewable(ref.type) ? byId.get(ref.id) ?? fileUrl(board, ref) : undefined

/** A chip was removed, or its message sent: its file's bytes and preview leave this page's keeping. */
export function forget(key: string) {
  sources.delete(key)
  jobs.delete(key)
  const p = previews.get(key)
  if (p && ![...byId.values()].includes(p)) URL.revokeObjectURL(p)
  previews.delete(key)
}

/** Start one file's upload under `key`. `onPreview` hears of a `blob:` preview as soon as the page has sniffed and
 *  sized the picture (before the server answers); the promise is the answer. */
export function startUpload(key: string, board: string, blob: Blob, name: string, cap: FilesCap, onPreview?: (url: string) => void): Promise<UploadResult> {
  sources.set(key, { board, blob, name, max: cap.max })
  const job = run(key, onPreview)
  jobs.set(key, job)
  return job
}

/** Send this chip's file again (a failed upload, or a file the server no longer had when the message went). */
export function retryUpload(key: string, onPreview?: (url: string) => void): Promise<UploadResult> | null {
  if (!sources.has(key)) return null
  const job = run(key, onPreview)
  jobs.set(key, job)
  return job
}

async function run(key: string, onPreview?: (url: string) => void): Promise<UploadResult> {
  const src = sources.get(key)
  if (!src) return { ok: false, refused: false, why: 'Retry' }
  const { board, blob, name, max } = src
  if (blob.size > max) return { ok: false, refused: true, why: overSize(max) }
  if (blob.size === 0) return { ok: false, refused: true, why: CANT }
  let bytes: Uint8Array
  try { bytes = new Uint8Array(await blob.arrayBuffer()) } catch { return { ok: false, refused: false, why: 'Retry' } }
  const seen = inspect(bytes, name)
  if ('refused' in seen) return { ok: false, refused: true, why: seen.refused }
  if (seen.previewType && !previews.has(key)) {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: seen.previewType }))
    previews.set(key, url)
    onPreview?.(url)
  }
  let id: string
  try { id = await fileId(bytes) } catch { return { ok: false, refused: false, why: 'Retry' } }
  await acquire()
  try {
    let res: Response
    try {
      res = await mvFetch(`${ROUTE}/api/files/${encodeURIComponent(board)}/${id}`, {
        method: 'PUT', body: bytes as BodyInit,
        headers: { 'content-type': 'application/octet-stream', 'x-mv-c': csrf(), 'x-mv-name': encodeURIComponent(name) },
      })
    } catch { return { ok: false, refused: false, why: 'Retry' } }
    const data = /json/.test(res.headers.get('content-type') ?? '') ? await res.json().catch(() => null) : null
    if (res.ok) {
      // the answer is used exactly as it came - but only a valid ref for these very bytes
      if (!validFileRef(data) || data.id !== id) return { ok: false, refused: false, why: 'Retry' }
      const p = previews.get(key)
      if (p && previewable(data.type)) byId.set(id, p)
      return { ok: true, ref: data }
    }
    if (res.status === 413) return { ok: false, refused: true, why: overSize(max) }
    if (res.status === 415 || res.status === 400) return { ok: false, refused: true, why: CANT }
    if (res.status === 507) return { ok: false, refused: true, why: 'Storage full' }
    return { ok: false, refused: false, why: 'Retry' }
  } finally { release() }
}
