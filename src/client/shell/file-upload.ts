/**
 * Files on their way to the canvas's store (spec 41 section 6, plan specs/42-files-build-plan.md section 8 package C,
 * plan specs/43-files-published-build-plan.md section 8): every file a composer takes - pasted, dropped or picked - is
 * read, sniffed and sized here, in the page, then PUT to `/__mv/api/files/<board>/<id>` with the canvas's CSRF echo
 * (`x-mv-c`) and its name (`x-mv-name`, URI-encoded). The id is `'f-' + sha256` of the bytes, computed here; the server
 * checks it. As many go at once as the server says (`caps.files.uploads`, 3 when it says nothing); the rest wait in
 * order. The PUT goes through `mvXhr` (api.ts), so its chip's ring fills as the bytes leave (0.43).
 *
 * What a page may SHOW of a file is decided by the server's `type` in the answered `FileRef` - never the browser's
 * `File.type`, never the name. Before the answer, the one exception is a `blob:` preview of a PNG, JPEG, GIF or WebP
 * this page sniffed AND sized itself (plan D11): anything else shows its extension glyph until the server says.
 *
 * A job is kept by its chip's key, so a composer that closes and opens again (a card closed while a file uploads)
 * takes the answer when it comes - and an answer for a chip no composer holds any more is dropped there.
 *
 * Accounts (0.43, plan section 8 r2 #24): every job, its bytes and its `blob:` preview belong to the account it was
 * started under (account.ts). On a published canvas each PUT and touch names that account (`x-mv-as`) - the server
 * refuses it under any other session - and an account change cancels every job of the old account still waiting for
 * its turn and lets go of its bytes and previews: nothing one person attached is sent as, or shown to, another.
 */
import { useSyncExternalStore } from 'react'
import { AS_HEADER, imageSize, previewable, sniffType, TOUCH_HEADER, tooLarge, validFileRef, type FileRef, type FilesCap } from '../../shared/files.ts'
import { ROUTE } from '../const.ts'
import { mvFetch, mvXhr, withWs } from './api.ts'
import { currentAccount, onAccount, publishedAccount } from './account.ts'

/** What became of one file: stored (the server's `FileRef`, used as it is), refused for good (its why, never sent), or
 *  failed (a retry may work). `full`: the refusal was the store's 507 - the canvas's (`full`) or this person's (`mine`). */
export type UploadResult =
  | { ok: true; ref: FileRef }
  | { ok: false; refused: true; why: string; full?: 'full' | 'mine' }
  | { ok: false; refused: false; why: string }

/** How many upload at once when the server does not say (plan specs/42 section 4: 3 locally). */
export const UPLOADS = 3

const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
/** "Over 25 MB": a limit in whole megabytes. */
export const overSize = (max: number) => `Over ${Math.round(max / 2 ** 20)} MB`
export const CANT = "Can't attach"
export const OVER_COUNT = (n: number) => `Over ${n} files`
export const UPLOAD_AGAIN = 'Upload again'
/** A chip's why when the store said 507: the canvas's storage, or this person's own space on it (the + says which in
 *  full, `FULL_CANVAS` / `FULL_MINE`). */
export const STORAGE_FULL = 'Storage full'
export const SPACE_USED = 'Space used up'
const RETRY: UploadResult = { ok: false, refused: false, why: 'Retry' }

/** Told when the store refused a file for room (507 `code: 'full'` or `'mine'`): comments-store.ts turns the + off at
 *  once (`caps.files.full` / `mineFull`), before the next capabilities read. */
let fullHeard: (code: 'full' | 'mine') => void = () => {}
export const onStorageFull = (fn: (code: 'full' | 'mine') => void) => { fullHeard = fn }
/** Told when the server refused a write as another account's (409 `code: 'account'`: another tab signed in as someone
 *  else): comments-store.ts asks `/me` who is in now, and the composers follow. */
let wrongHeard: () => void = () => {}
export const onWrongAccount = (fn: () => void) => { wrongHeard = fn }

// ---- the queue: `limit` at once, the rest in order ------------------------------------------------------------------
let running = 0
let limit = UPLOADS
interface Waiter { account: string; go(): void; cancel(): void }
const waiting: Waiter[] = []
/** a freed slot goes straight to the next in line, in the same tick: nobody can step in between and make one too many */
const pump = () => { while (running < limit && waiting.length) { running++; waiting.shift()!.go() } }
/** true: this upload's turn; false: cancelled while it waited (its account is not the one signed in any more) */
const acquire = (account: string): Promise<boolean> => {
  if (running < limit && !waiting.length) { running++; return Promise.resolve(true) }
  return new Promise((r) => waiting.push({ account, go: () => r(true), cancel: () => r(false) }))
}
const release = () => { running--; pump() }
/** The server's `uploads` (`caps.files.uploads`): how many of this person's may stream at once - 3 when it says none. */
export function setUploadLimit(n: number | undefined) {
  limit = typeof n === 'number' && Number.isSafeInteger(n) && n > 0 ? n : UPLOADS
  pump()
}
/** For the tests: how many are uploading now, how many wait, and how many may go at once. */
export const queueState = () => ({ running, waiting: waiting.length, limit })

// ---- progress: how much of each chip's file has gone ----------------------------------------------------------------
const progress = new Map<string, number>()
const progressSubs = new Set<() => void>()
const toldProgress = () => { for (const f of [...progressSubs]) f() }
/** A chip's upload has sent `p` (0..1) of its bytes; undefined - not known (not started, or ended). Whole percents only:
 *  a ring redraws at most a hundred times a file. */
export function noteProgress(key: string, p: number | undefined) {
  const v = p === undefined ? undefined : Math.max(0, Math.min(1, Math.floor(p * 100) / 100))
  if (progress.get(key) === v) return
  if (v === undefined) progress.delete(key); else progress.set(key, v)
  toldProgress()
}
/** How much of this chip's file has gone (0..1), for its ring: undefined until the total is known - the ring spins. */
export const useProgress = (key: string): number | undefined =>
  useSyncExternalStore((cb) => { progressSubs.add(cb); return () => { progressSubs.delete(cb) } }, () => progress.get(key), () => progress.get(key))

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
interface Source { board: string; blob: Blob; name: string; max: number; account: string }
const jobs = new Map<string, Promise<UploadResult>>()
const sources = new Map<string, Source>()
/** A chip key's `blob:` preview (made only after the page sniffed and sized the picture), and a stored id's under the
 *  account that sent it (`<account>|<id>`) - so a stored chip shows the bytes it already has rather than asking the
 *  server again, and only to that account. */
const previews = new Map<string, string>()
const byId = new Map<string, string>()

/** The answer this chip waits for, if its upload is still known to this page. */
export const jobOf = (key: string): Promise<UploadResult> | undefined => jobs.get(key)
/** Can this chip's file be sent again (its bytes are still in this page, for the account signed in now)? */
export const canRetry = (key: string): boolean => sources.get(key)?.account === currentAccount()
/** The `blob:` preview of a chip on its way (a sniffed, sized picture) - none for anything else. */
export const localPreview = (key: string): string | undefined => previews.get(key)

/** The URL a stored file is read from (the page's own session: the cookie and same-origin fetch, plan section 5). */
export const fileUrl = (board: string, ref: Pick<FileRef, 'id'>) => withWs(`${ROUTE}/api/files/${encodeURIComponent(board)}/${ref.id}`)
/** The URL a link saves a file from by itself (D4, the Mac app 1.4.0 on a shared canvas): the files route names it with
 *  `?name=` (the server's content-disposition); the link's own `download` says the same. */
export const directUrl = (board: string, ref: Pick<FileRef, 'id' | 'name'>) => {
  const u = fileUrl(board, ref)
  return `${u}${u.includes('?') ? '&' : '?'}name=${encodeURIComponent(ref.name)}`
}
/** What a stored picture shows: this page's own bytes when this account sent them, else the server's - and only when
 *  the server's type says it is a picture. */
export const previewUrl = (board: string, ref: FileRef): string | undefined =>
  previewable(ref.type) ? byId.get(`${currentAccount()}|${ref.id}`) ?? fileUrl(board, ref) : undefined

/** A chip was removed, or its message sent: its file's bytes and preview leave this page's keeping. */
export function forget(key: string) {
  sources.delete(key)
  jobs.delete(key)
  noteProgress(key, undefined)
  const p = previews.get(key)
  if (p && ![...byId.values()].includes(p)) URL.revokeObjectURL(p)
  previews.delete(key)
}

// another account signed in (or out): the old one's waiting jobs never go, and its bytes and previews leave this page.
// A job already streaming ends on its own - it names its account, so the server refuses it under any other session -
// and its answer finds no chip of the new account to land in.
onAccount((next) => {
  for (const w of waiting.filter((x) => x.account !== next)) { waiting.splice(waiting.indexOf(w), 1); w.cancel() }
  for (const [k, s] of [...sources]) if (s.account !== next) forget(k)
  for (const [k, url] of [...byId]) {
    if (k.startsWith(`${next}|`)) continue
    byId.delete(k)
    if (![...previews.values()].includes(url)) URL.revokeObjectURL(url)
  }
})

/** Start one file's upload under `key`, as the account signed in now (none known: it fails at once, never sent).
 *  `onPreview` hears of a `blob:` preview as soon as the page has sniffed and sized the picture (before the server
 *  answers); the promise is the answer. */
export function startUpload(key: string, board: string, blob: Blob, name: string, cap: FilesCap, onPreview?: (url: string) => void): Promise<UploadResult> {
  const account = currentAccount()
  if (!account) return Promise.resolve(RETRY)
  setUploadLimit(cap.uploads)
  sources.set(key, { board, blob, name, max: cap.max, account })
  const job = run(key, onPreview)
  jobs.set(key, job)
  return job
}

/** Send this chip's file again (a failed upload, or a file the server no longer had when the message went) - only by
 *  the account that attached it. */
export function retryUpload(key: string, onPreview?: (url: string) => void): Promise<UploadResult> | null {
  if (!canRetry(key)) return null
  const job = run(key, onPreview)
  jobs.set(key, job)
  return job
}

/** The headers every file write of this account carries: the CSRF echo, and on a published canvas its account. */
const writeHeaders = (account: string, name: string): Record<string, string> => ({
  'x-mv-c': csrf(), 'x-mv-name': encodeURIComponent(name), ...(publishedAccount(account) ? { [AS_HEADER]: account } : {}),
})

async function run(key: string, onPreview?: (url: string) => void): Promise<UploadResult> {
  const src = sources.get(key)
  if (!src) return RETRY
  const { board, blob, name, max, account } = src
  if (blob.size > max) return { ok: false, refused: true, why: overSize(max) }
  if (blob.size === 0) return { ok: false, refused: true, why: CANT }
  let bytes: Uint8Array
  try { bytes = new Uint8Array(await blob.arrayBuffer()) } catch { return RETRY }
  const seen = inspect(bytes, name)
  if ('refused' in seen) return { ok: false, refused: true, why: seen.refused }
  if (currentAccount() !== account) return RETRY
  if (seen.previewType && !previews.has(key)) {
    const url = URL.createObjectURL(new Blob([bytes as BlobPart], { type: seen.previewType }))
    previews.set(key, url)
    onPreview?.(url)
  }
  let id: string
  try { id = await fileId(bytes) } catch { return RETRY }
  if (!(await acquire(account))) return RETRY
  try {
    // signed in as someone else while this waited for its turn: never sent as them
    if (currentAccount() !== account) return RETRY
    let res: Response
    try {
      res = await mvXhr(`${ROUTE}/api/files/${encodeURIComponent(board)}/${id}`, {
        method: 'PUT', body: bytes as BodyInit,
        headers: { 'content-type': 'application/octet-stream', ...writeHeaders(account, name) },
      }, (sent, total) => { if (sources.has(key)) noteProgress(key, sent / total) })
    } catch { return RETRY }
    const data = /json/.test(res.headers.get('content-type') ?? '') ? await res.json().catch(() => null) : null
    if (res.ok) {
      // the answer is used exactly as it came - but only a valid ref for these very bytes
      if (!validFileRef(data) || data.id !== id) return RETRY
      const p = previews.get(key)
      if (p && previewable(data.type)) byId.set(`${account}|${id}`, p)
      return { ok: true, ref: data }
    }
    if (res.status === 413) return { ok: false, refused: true, why: overSize(max) }
    if (res.status === 415 || res.status === 400) return { ok: false, refused: true, why: CANT }
    if (res.status === 507) {
      const code = (data as { code?: unknown } | null)?.code === 'mine' ? 'mine' : 'full'
      fullHeard(code)
      return { ok: false, refused: true, why: code === 'mine' ? SPACE_USED : STORAGE_FULL, full: code }
    }
    // 409 `account`: another session in this browser now - who is in is asked, and this job is the old account's
    if (res.status === 409 && (data as { code?: unknown } | null)?.code === 'account') wrongHeard()
    // that, 429, 5xx, a stopped canvas: a retry may work
    return RETRY
  } finally { release(); noteProgress(key, undefined) }
}

// ---- the touch: a stored file's clock, set again (plan D3) ----------------------------------------------------------

/** What a touch learned of one file: still stored (`ok`), not there (`missing` - gone, or never this account's to
 *  attach: the server says one 404 for both, D2), or nothing known (`error`: no answer, signed out, refused). */
export type Touched = 'ok' | 'missing' | 'error'
/** Two at once (plan section 8): touches are small, and must not crowd a person's uploads. */
const TOUCHES = 2

/** Touch these stored files on a published canvas, as `account`: a body-less PUT (`x-mv-touch: 1`, `content-length: 0`)
 *  the server answers 200 when the blob is on that board and this account may attach it, setting its clock again so
 *  the orphan sweep keeps it 7 more days; 404 when not. Two at once; each id's answer. */
export async function touchFiles(board: string, refs: readonly FileRef[], account: string): Promise<Map<string, Touched>> {
  const out = new Map<string, Touched>()
  const todo = refs.filter((r, i) => refs.findIndex((x) => x.id === r.id) === i)
  let next = 0
  const one = async (ref: FileRef): Promise<Touched> => {
    if (currentAccount() !== account) return 'error'
    try {
      const r = await mvFetch(`${ROUTE}/api/files/${encodeURIComponent(board)}/${ref.id}`, {
        method: 'PUT', body: new Uint8Array(0) as BodyInit,
        headers: { [TOUCH_HEADER]: '1', ...writeHeaders(account, ref.name) },
        signal: AbortSignal.timeout(20_000),
      })
      if (r.status === 409 && (await r.json().catch(() => null))?.code === 'account') wrongHeard()
      return r.ok ? 'ok' : r.status === 404 ? 'missing' : 'error'
    } catch { return 'error' }
  }
  const worker = async () => { while (next < todo.length) { const ref = todo[next++]; out.set(ref.id, await one(ref)) } }
  await Promise.all(Array.from({ length: Math.min(TOUCHES, todo.length) }, worker))
  return out
}
