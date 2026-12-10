/**
 * The isolated render's one boundary (spec 46 Part 5, D6): a shot's browser launched behind this loopback proxy, with
 * loopback not bypassed, sends every request of every target through it - the page, frames in other processes,
 * workers, popups, sockets. Its rule table is the whole policy: an allow list with no catch-all.
 *
 * A request passes when it is a GET to the dev origin (exact host and port) and either
 *   1. it is one of the shot pages' own documents, or one of the few `/__mv/` reads those pages need (`READS`), or
 *   2. its path does not start with `/__` and the browser fetched it as a render resource (`Sec-Fetch-Dest` script,
 *      style, image, font or worker - never document, iframe, embed, object or empty).
 * Everything else is refused and recorded: other hosts and ports, every other method, every CONNECT (so every
 * socket - the dev server's HMR one included: a still picture needs none). The picture is still taken; the refusals
 * are said beside it.
 */
import { createServer, request, type IncomingMessage } from 'node:http'
import type { Socket } from 'node:net'
import { ROUTE } from '../cli/name.ts'

/** What one isolated operation may load: the dev origin, its pages' documents (path + query, exact) and the drawings
 *  it shows. `refused` is filled as the browser asks - the caller reads it after the operation. */
export interface Isolation { origin: string; pages: string[]; drawings: string[]; refused: string[] }

/** The kinds of subresource a picture is made of. */
export const RENDER_DESTS = new Set(['script', 'style', 'image', 'font', 'worker'])

/** The `/__mv/` routes a shot page needs besides its own document - each a read, each said why:
 *  - `GET /__mv/api/draw/<id>` (exact; no query, or `?since=<rev>`, the revisions after one): a drawing's host reads
 *    the drawing it shows with fetch() (dest `empty`) - only the drawings this operation shoots;
 *  - `GET /__mv/draw-assets/fonts/...` as a font: Excalidraw's own fonts, which the draw host self-hosts. */
const READS: { name: string; admits(path: string, search: string, dest: string, iso: Isolation): boolean }[] = [
  { name: 'a drawing it shows', admits: (path, search, dest, iso) => dest === 'empty' && /^(\?since=\d+)?$/.test(search) && iso.drawings.some((d) => path === `${ROUTE}/api/draw/${encodeURIComponent(d)}`) },
  { name: 'the drawing fonts', admits: (path, _s, dest) => dest === 'font' && path.startsWith(`${ROUTE}/draw-assets/fonts/`) && !path.includes('..') },
]

const MAX_REFUSED = 50
/** Chrome's own traffic (updates, network time) kept home: refused anyway, it would only crowd what a frame asked for in
 *  the list a run reads. (Its start still preconnects to www.google.com, www.gstatic.com and accounts.google.com, which
 *  no flag turned off - refused and recorded like the rest.) */
export const CHROME_OWN = ['CONNECT www.google.com:443', 'CONNECT www.gstatic.com:443', 'CONNECT accounts.google.com:443']
const QUIET = ['--disable-background-networking', '--disable-component-update', '--disable-features=NetworkTimeServiceQuerying']

/** The rule table, pure: does this request pass? `url` as the browser sent it to a proxy (absolute form). */
export function admits(iso: Isolation, req: { method?: string; url?: string; dest?: string }): boolean {
  if (req.method !== 'GET' || !req.url) return false
  let u: URL, o: URL
  try { u = new URL(req.url); o = new URL(iso.origin) } catch { return false }
  // absolute form only, the dev origin exactly: `localhost` and `127.0.0.1` are different hosts here
  if (!/^https?:\/\//i.test(req.url) || u.protocol !== o.protocol || u.hostname !== o.hostname || u.port !== o.port || u.username || u.password) return false
  const dest = req.dest ?? ''
  if (dest === 'document' && iso.pages.some((p) => p === u.pathname + u.search)) return true
  let path: string
  try { path = decodeURIComponent(u.pathname) } catch { return false }
  // a path a server could read another way is never a render resource: refused whole
  if (path.includes('//') || path.includes('\\')) return false
  if (READS.some((r) => r.admits(u.pathname, u.search, dest, iso))) return true
  return !path.startsWith('/__') && RENDER_DESTS.has(dest)
}

const HOP = new Set(['connection', 'proxy-connection', 'keep-alive', 'proxy-authorization', 'proxy-authenticate', 'te', 'trailer', 'transfer-encoding', 'upgrade'])

/** Start the proxy on a loopback port; `flags` are the browser's launch flags for it. Close it after the browser. */
export async function startProxy(iso: Isolation): Promise<{ flags: string[]; close(): Promise<void> }> {
  const o = new URL(iso.origin)
  const refuse = (what: string) => {
    if (!iso.refused.includes(what) && iso.refused.length < MAX_REFUSED) iso.refused.push(what)
  }
  const named = (req: IncomingMessage) => {
    try { const u = new URL(req.url ?? ''); return `${req.method} ${u.host}${u.pathname}` } catch { return `${req.method} ${String(req.url).slice(0, 200)}` }
  }
  const server = createServer((req, res) => {
    const dest = String(req.headers['sec-fetch-dest'] ?? '')
    if (!admits(iso, { method: req.method, url: req.url, dest })) {
      refuse(named(req))
      res.writeHead(403, { 'content-type': 'text/plain' })
      return res.end('refused by the isolated render')
    }
    const u = new URL(req.url!)
    const headers: Record<string, string | string[]> = {}
    for (const [k, v] of Object.entries(req.headers)) if (v !== undefined && !HOP.has(k)) headers[k] = v
    const up = request({ host: o.hostname.replace(/^\[|\]$/g, ''), port: o.port, method: 'GET', path: u.pathname + u.search, headers }, (r) => {
      const out: Record<string, string | string[]> = {}
      for (const [k, v] of Object.entries(r.headers)) if (v !== undefined && !HOP.has(k)) out[k] = v
      res.writeHead(r.statusCode ?? 502, out)
      r.pipe(res)
    })
    up.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end() })
    // the browser gone before the answer (a shot that ended): its upstream request goes too
    res.on('close', () => { if (!res.writableFinished) up.destroy() })
    up.end()
  })
  // every socket and tunnel, whoever it is to
  server.on('connect', (req: IncomingMessage, sock: Socket) => {
    refuse(`CONNECT ${req.url}`)
    sock.on('error', () => {})
    sock.end('HTTP/1.1 403 Forbidden\r\n\r\n')
  })
  server.on('upgrade', (req: IncomingMessage, sock: Socket) => { refuse(`UPGRADE ${named(req).slice(4)}`); sock.on('error', () => {}); sock.destroy() })
  server.on('clientError', (_e, sock: Socket) => sock.destroy())
  const port = await new Promise<number>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port))
  })
  return {
    flags: [`--proxy-server=127.0.0.1:${port}`, '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', ...QUIET],
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()) }),
  }
}
