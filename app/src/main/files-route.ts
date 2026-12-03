/**
 * The files route's grammar, as a shared canvas's download is held to it (plan specs/43 section 6, r1 #18): the app
 * lets a download through `persist:remote` only when every URL of its chain is a file of `GET /__mv/api/files/<board>/
 * <id>` on the view's own origin - a page on someone else's server can make the app save nothing else.
 *
 * `filesTarget` is the package's `parseFilesTarget` (src/server/files.ts) copied, not imported: that module is the
 * store, with node:fs and the server's locks behind it, and main's bundle takes the pure half alone. The constants it
 * reads are the package's own (`ROUTE`, `FILE_ID`), so only the shape can drift - test/unit/remote-download.test.ts
 * holds the two to one verdict on a table of targets. Pure: no Electron.
 */
import { ROUTE } from '../../../src/client/const.ts'
import { FILE_ID } from '../../../src/shared/files.ts'

/** The comments route's board grammar (the package's `validBoard`), at most 64 characters. */
const validBoard = (b: string): boolean => b.length <= 64 && /^[a-z0-9][a-z0-9-]*$/.test(b)
const escRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const RAW_TARGET = new RegExp(`^${escRe(ROUTE)}/api/files/([^/?#]+)/([^/?#]+)(\\?[^#]*)?$`)

/** A raw request target's board and id, or null - exactly the package's verdict: the shape; no `\` anywhere; no
 *  `%2e`, `%2f`, `%5c` (any case) or `..` in the path (the query is the download name's, not a path); each segment
 *  decoded once, then its grammar. */
export function filesTarget(raw: string): { board: string; id: string } | null {
  const m = RAW_TARGET.exec(raw)
  if (!m) return null
  const pathPart = m[3] ? raw.slice(0, raw.length - m[3].length) : raw
  if (raw.includes('\\') || /%2e|%2f|%5c|\.\./i.test(pathPart)) return null
  let board: string, id: string
  try { board = decodeURIComponent(m[1]); id = decodeURIComponent(m[2]) } catch { return null }
  return validBoard(board) && FILE_ID.test(id) ? { board, id } : null
}

/**
 * Whether `url` - one entry of a download's `getURLChain()`, as Chromium canonicalised it - is a file of the files route
 * on `origin` (the view's committed https origin). The target is the URL's own text after the origin, never one
 * `new URL()` rebuilt: WHATWG folds `%2e%2e` into `..` and resolves it, which would hide what the server refuses.
 * So the URL must begin with exactly `<origin>/` (credentials, an explicit port, another host all fail that), and
 * never be `blob:` or `data:` (neither is ever https on the origin, checked here first all the same).
 */
export function filesUrlOn(url: unknown, origin: string): boolean {
  if (typeof url !== 'string' || /^(blob|data):/i.test(url)) return false
  if (!origin.startsWith('https://') || !url.startsWith(origin + '/')) return false
  let u: URL
  try { u = new URL(url) } catch { return false }
  if (u.protocol !== 'https:' || u.origin !== origin || u.username || u.password) return false
  return filesTarget(url.slice(origin.length)) !== null
}
