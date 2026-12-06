/**
 * Sessions, permissions, navigation (spec 28 A2.5, A2.14 #4, #11, #13, #14). Owner: the trust stream.
 *
 * - `persist:app` serves `marver-app://` - only the files `pages/manifest.json` lists for each page, by exact path
 *   (no join on request input, no `..`, no listing), GET only, with A2.5's CSP, `nosniff` and `no-store` - and
 *   grants nothing.
 * - `persist:local:<record.ws>`, one per canvas workspace (A2.14 #10), prepared once before its first navigation:
 *   deny-by-default permissions, the proof dispatcher (proof.ts), then `clearStorageData({ storages:
 *   ['serviceworkers'] })` awaited, so a worker planted earlier never serves a page (A2.3).
 * - Permissions: a local canvas with current trust may have `media` with audio alone from its main frame on its own
 *   origin, `clipboard-sanitized-write`, `fullscreen`, and `clipboard-read` from its own loopback origin (spec 40
 *   10.17: the drawing menu's Paste); everything else, and everything for an untrusted document
 *   or an app page, is refused. Each request is answered at once, so none is left waiting when trust goes (A2.14 #13).
 * - The one `web-contents-created` hook (`installNavigationPolicy`), the webContents' kind read at event time from
 *   the bridge: a canvas's main frame stays on its bound origin and the shell's own document; a same-origin
 *   `window.open` of that document goes to the window stream's handler (`onSameCanvasOpen`: that canvas's tab focused
 *   and taken there through the guard - one tab per canvas, A2.14 #4); a same-origin path the policy refuses opens
 *   the canvas's people link outside; anything else is refused and goes to `openOutside` (https, http, mailto; no
 *   credentials; under 2 KB; one a second). Only a canvas whose committed document is trusted sends anything on: a
 *   refused navigation or a window from any other document - a page that lost its trust, one committed unattributed
 *   beneath its tab page - opens nothing and asks for nothing. A canvas's own shell document never leaves the app,
 *   on whatever loopback host it is written; another running canvas leaves as its people link. Subframes navigate
 *   freely; `devtools://` is exempt. App pages are pinned: every navigation, redirect and window refused. No
 *   `<webview>` attaches.
 * - Every view is made with `disableDialogs: true` (A2.14 #14): `canvasWebPreferences` and `appWebPreferences` are
 *   the one place their preferences are written. `disableDialogs` covers `alert`, `confirm` and `prompt` (which
 *   Electron 45 does not implement: it throws). A download is the other sheet a page can raise: a local session
 *   cancels every download but one from a canvas whose committed document is trusted, whose view has focus (the
 *   shown tab the person is using: a hidden view, or one beneath its tab page, never has it) and whose URL is not
 *   the canvas's own document - only a listener on its port could answer the app's document request so;
 *   `persist:app` cancels every download. `print()` is not covered: Electron 45 has no hook for it, Marver's shell
 *   never calls it, and a frame's own `print()` shows the print panel as it would in a browser (a narrowing of
 *   A2.14 #14, for the spec).
 * - **`persist:remote`** (A4, A4.6 #40, #41, #50), a shared canvas's - someone else's page: no preload, no proof
 *   dispatcher, its own service workers as in a browser. A webContents the bridge registered `remote` may write the
 *   clipboard and go full screen from an https page, nothing else (media, notifications, geolocation, the local
 *   network, display capture, storage access all denied; the device handler false); every download is cancelled but
 *   a file of the canvas's own files route saved on purpose from the view in use (`refuseRemoteDownload`, app 1.4.0,
 *   plan specs/43 section 6), and its user agent carries ` MarverFiles/1` so the page knows (D4). Its main frame goes to any https origin with no credentials and a host that is not
 *   loopback - sign-in hops through other hosts, so no allowlist - and never to http, `about:`, `blob:`,
 *   `javascript:`, `marver-app:` or loopback; a refused navigation to http or mailto goes to `openOutside`.
 *   `window.open` always denies, then an https URL on an open shared canvas's origin, or one the front door opened
 *   (`frontDoor()`, https://app.marver.design), goes to that origin's tab (`onRemoteOpen`); anything else to
 *   `openOutside`. Process-wide, a client certificate is never offered (Electron's default sends the keychain's first);
 *   `login` and `certificate-error` keep Electron's refusal, so a bad certificate is never bypassed. Test builds only:
 *   `MARVER_APP_TEST_HOSTS` (host resolver rules for `*.test` hosts), `MARVER_APP_TEST_REMOTE_CERT` (exactly that
 *   certificate accepted, any other Chromium's own verdict) and `MARVER_APP_TEST_FRONT_DOOR`.
 */
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, renameSync, rmSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { basename, dirname, extname, join } from 'node:path'
import { app, BaseWindow, dialog, session, shell, type DownloadItem, type MediaAccessPermissionRequest, type PermissionCheckHandlerHandlerDetails, type PermissionRequest, type Session, type WebContents, type WebFrameMain, type WebPreferences } from 'electron'
import { APP_FILES_MARKER } from '../../../src/shared/files.ts'
import { loopbackHost } from '../shared/links.ts'
import { kindOf } from './bridge.ts'
import { filesUrlOn } from './files-route.ts'
import { canvasAddress, installDispatcher, isTrusted, SHELL_DOC, shellDocUrl, targetOf } from './proof.ts'
import type { RegistryEntry } from './registry.ts'
import { note, provide, testMode } from './testing/index.ts'

export const APP_PARTITION = 'persist:app'
export const localPartition = (ws: string): string => `persist:local:${ws}`
/** Every shared canvas's partition (A4.6 #40): one, apart from the app's and every repo's. */
export const REMOTE_PARTITION = 'persist:remote'
export const APP_SCHEME = 'marver-app'
export type AppPage = 'strip' | 'home' | 'settings' | 'tabpage'
/** A2.5's policy for every app page. */
export const APP_CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; object-src 'none'"
/** The one URL each app page loads. */
export const pinnedUrl = (page: AppPage): string => `${APP_SCHEME}://${page}/`
/** The cover's one URL (S15's variant 3, cover.ts): an app page of the scheme, pinned like the others, never a bridge page. */
export const COVER_URL = `${APP_SCHEME}://cover/`
const WS = /^[0-9a-f]{16}$/

/** The bundles' folder: dist/, beside main.cjs (in the packaged app, inside app.asar). */
const dist = (): string => __dirname
export const preloadPath = (which: 'canvas' | 'app'): string => join(dist(), `preload-${which}.cjs`)

/** A canvas view's preferences: its workspace's partition, the canvas preload, sandboxed, no dialogs. */
export function canvasWebPreferences(ws: string): WebPreferences {
  if (!WS.test(ws)) throw new Error('not a workspace')
  return {
    partition: localPartition(ws), preload: preloadPath('canvas'), sandbox: true, contextIsolation: true,
    nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
    disableDialogs: true, disableHtmlFullscreenWindowResize: true, focusOnNavigation: false, navigateOnDragDrop: false,
    safeDialogs: true, webSecurity: true, allowRunningInsecureContent: false,
  }
}
/** An app page's preferences (the strip, Home, Settings, a tab page): `persist:app`, the app preload, no dialogs. */
export function appWebPreferences(): WebPreferences {
  return {
    partition: APP_PARTITION, preload: preloadPath('app'), sandbox: true, contextIsolation: true,
    nodeIntegration: false, nodeIntegrationInSubFrames: false, nodeIntegrationInWorker: false, webviewTag: false,
    disableDialogs: true, navigateOnDragDrop: false, safeDialogs: true, webSecurity: true,
  }
}

/**
 * A shared canvas's view (A4.6 #40): `persist:remote`, **no preload** - nothing of the app reaches someone else's
 * page - sandboxed, isolated, no dialogs, HTML full screen kept in its view, no navigation on a drop, web security on.
 */
export function remoteWebPreferences(): WebPreferences {
  return {
    partition: REMOTE_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false, webviewTag: false, disableDialogs: true, disableHtmlFullscreenWindowResize: true,
    focusOnNavigation: false, navigateOnDragDrop: false, spellcheck: false, safeDialogs: true, webSecurity: true, allowRunningInsecureContent: false,
  }
}

/**
 * The cover's preferences (S15's variant 3, A3.8 #3): `persist:app` like the app pages, but no preload - its page
 * draws the still dots and nothing else, and hears nothing (cover.ts sets its look). Never throttled, as on S15's
 * bench: it is ready only once its renderer has made a frame, which a hidden or occluded window must not withhold.
 */
export function coverWebPreferences(): WebPreferences {
  return {
    partition: APP_PARTITION, sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
    nodeIntegrationInWorker: false, webviewTag: false, disableDialogs: true, navigateOnDragDrop: false, safeDialogs: true,
    webSecurity: true, spellcheck: false, backgroundThrottling: false,
  }
}

// ---- permissions ---------------------------------------------------------------------------------------------

const originOf = (raw: string | undefined): string | null => {
  if (!raw) return null
  try { const o = new URL(raw).origin; return o === 'null' ? null : o } catch { return null }
}
/** The trusted canvas a webContents shows, or null. */
function trustedCanvas(wc: WebContents | null | undefined): RegistryEntry | null {
  if (!wc || wc.isDestroyed() || kindOf(wc.id) !== 'canvas' || !isTrusted(wc.id)) return null
  const e = targetOf(wc.id)?.entry
  return e?.origin ? e : null
}
/** The hosts a canvas on this Mac is served from: a clipboard read is granted on these alone (spec 40 10.17). */
const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]'])
/**
 * Clipboard read (spec 40 8, 10.17: the drawing menu's Paste): only for a trusted canvas - registered, with current
 * proof (`trustedCanvas`) - bound to a loopback origin, and only for a request from that canvas's own origin (its
 * draw-host frames share it; any other frame's origin is refused). Trust lost, `trustedCanvas` is null and it is
 * refused again. A shared canvas never gets it (`allowRemote`).
 */
function clipboardReadOk(e: RegistryEntry, ...requesting: (string | undefined)[]): boolean {
  let host: string
  try { host = new URL(e.origin!).hostname } catch { return false }
  const named = requesting.filter((r): r is string => !!r)
  return LOCAL_HOSTS.has(host) && named.length > 0 && named.every((r) => originOf(r) === e.origin)
}
export function allowRequest(wc: WebContents | null, permission: string, details: PermissionRequest): boolean {
  const e = trustedCanvas(wc)
  if (!e) return false
  if (permission === 'media') {
    const m = (details as MediaAccessPermissionRequest).mediaTypes ?? []
    return details.isMainFrame && m.length > 0 && m.every((t) => t === 'audio') && originOf(details.requestingUrl) === e.origin
  }
  if (permission === 'clipboard-read') return clipboardReadOk(e, details.requestingUrl)
  return permission === 'clipboard-sanitized-write' || permission === 'fullscreen'
}
export function allowCheck(wc: WebContents | null, permission: string, requestingOrigin: string, details: PermissionCheckHandlerHandlerDetails): boolean {
  const e = trustedCanvas(wc)
  if (!e) return false
  if (permission === 'media') return details.isMainFrame && details.mediaType === 'audio' && originOf(details.securityOrigin ?? requestingOrigin) === e.origin
  if (permission === 'clipboard-read') return clipboardReadOk(e, requestingOrigin, details.requestingUrl, details.securityOrigin)
  return permission === 'clipboard-sanitized-write' || permission === 'fullscreen'
}

/**
 * A shared canvas's one grant (A4.6 #40): `clipboard-sanitized-write` and `fullscreen`, only for a webContents the
 * bridge registered `remote` (bridge.ts `register` records it first: unrecorded, it is refused even the clipboard),
 * only from an https page. Everything else is denied.
 */
export function allowRemote(wc: WebContents | null | undefined, permission: string, requesting: string | undefined): boolean {
  if (!wc || wc.isDestroyed() || kindOf(wc.id) !== 'remote') return false
  if (permission !== 'clipboard-sanitized-write' && permission !== 'fullscreen') return false
  try { return new URL(requesting ?? '').protocol === 'https:' } catch { return false }
}

function harden(ses: Session, kind: 'app' | 'local' | 'remote'): void {
  ses.setPermissionRequestHandler((wc, permission, cb, details) => {
    const ok = kind === 'local' ? allowRequest(wc, permission, details) : kind === 'remote' && allowRemote(wc, permission, details.requestingUrl)
    if (__MV_TEST__) note('permission', { wc: wc?.id, permission, ok, how: 'request', media: (details as MediaAccessPermissionRequest).mediaTypes, main: details.isMainFrame })
    cb(ok)
  })
  ses.setPermissionCheckHandler((wc, permission, origin, details) => {
    const ok = kind === 'local' ? allowCheck(wc, permission, origin, details) : kind === 'remote' && allowRemote(wc, permission, details.requestingUrl ?? origin)
    if (__MV_TEST__) note('permission', { wc: wc?.id, permission, ok, how: 'check' })
    return ok
  })
  ses.setDevicePermissionHandler(() => false)
}

// ---- marver-app:// ------------------------------------------------------------------------------------------

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2', '.woff': 'font/woff', '.json': 'application/json', '.ico': 'image/x-icon',
}
let manifest: Record<string, Record<string, string>> | null = null
function pages(): Record<string, Record<string, string>> {
  if (manifest) return manifest
  try { manifest = JSON.parse(readFileSync(join(dist(), 'pages', 'manifest.json'), 'utf8')) as Record<string, Record<string, string>> } catch { manifest = {} }
  return manifest
}
/** The file the manifest lists for a marver-app:// URL, or null (pure but for the manifest it reads). */
export function pageFile(raw: string, method = 'GET'): string | null {
  if (method !== 'GET') return null
  let u: URL
  try { u = new URL(raw) } catch { return null }
  if (u.protocol !== `${APP_SCHEME}:` || u.username || u.password) return null
  const m = pages()
  const page = Object.hasOwn(m, u.host) ? m[u.host] : undefined
  const file = page && Object.hasOwn(page, u.pathname) ? page[u.pathname] : undefined
  return typeof file === 'string' && !file.includes('..') ? file : null
}
async function serveApp(req: Request): Promise<Response> {
  const file = pageFile(req.url, req.method)
  if (!file) return new Response('', { status: 404, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } })
  try {
    const body = await readFile(join(dist(), 'pages', file))
    return new Response(body, { status: 200, headers: {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream', 'content-security-policy': APP_CSP,
      'x-content-type-options': 'nosniff', 'cache-control': 'no-store',
    } })
  } catch { return new Response('', { status: 404 }) }
}

/** `persist:app`, its `marver-app://` protocol and its deny-by-default handlers. Called once, at ready. */
export function setupAppSession(): Session {
  const ses = session.fromPartition(APP_PARTITION)
  harden(ses, 'app')
  ses.on('will-download', (e) => e.preventDefault())   // an app page downloads nothing: no save sheet
  if (!ses.protocol.isProtocolHandled(APP_SCHEME)) ses.protocol.handle(APP_SCHEME, serveApp)
  if (__MV_TEST__) provideTrustHooks()
  return ses
}

// ---- local sessions -----------------------------------------------------------------------------------------

/**
 * Why a download from this webContents is cancelled, or null when Electron may ask where to save it: only a trusted
 * canvas whose view has focus - the tab shown and in use, never a hidden one or a page beneath its tab page - and
 * never the canvas's own document (only a listener on its port could answer the app's document request so).
 */
export function refuseDownload(wc: WebContents | null | undefined, url: string): string | null {
  if (!wc || wc.isDestroyed() || kindOf(wc.id) !== 'canvas') return 'not a canvas'
  const t = targetOf(wc.id)
  if (t && shellDocUrl(url, t.entry)) return 'the canvas\'s own document'
  if (!isTrusted(wc.id)) return 'untrusted'
  if (!wc.isFocused()) return 'not in use'
  return null
}

const locals = new Map<string, Promise<Session>>()

/** A local canvas's partition, prepared once before its first navigation (A2.3). */
export function localSession(ws: string): Promise<Session> {
  if (!WS.test(ws)) return Promise.reject(new Error('not a workspace'))
  let p = locals.get(ws)
  if (!p) {
    p = (async () => {
      const ses = session.fromPartition(localPartition(ws))
      // test builds only: a run that plants a service worker in this workspace's storage, for the next launch's sweep
      const plant = __MV_TEST__ && testMode() && process.env.MARVER_APP_TEST_ALLOW_SW === ws
      harden(ses, 'local')
      installDispatcher(ses, { allowServiceWorkers: plant })
      ses.on('will-download', (e, item, wc) => {
        const why = refuseDownload(wc, item.getURL())
        if (__MV_TEST__ && testMode()) note('download', { url: item.getURL(), wc: wc?.id, saved: why === null, why })
        // a test build records the decision and never shows the save sheet
        if (why !== null || (__MV_TEST__ && testMode())) e.preventDefault()
      })
      if (!plant) {
        await ses.clearStorageData({ storages: ['serviceworkers'] }).catch((err: Error) => {
          process.stderr.write(`marver-app: the service-worker sweep of a canvas's storage failed: ${err.message}\n`)
        })
      }
      if (__MV_TEST__) note('session', { ws, swept: !plant })
      return ses
    })()
    locals.set(ws, p)
  }
  return p
}

// ---- persist:remote (A4.6 #40, #50) ------------------------------------------------------------------------------

let remote: Session | null = null

/** The remote session's user agent with app 1.4.0's marker (D4) after one space, once: a page reads it with the
 *  package's `downloadMode` (src/shared/files.ts), which wants it a whole token. */
export function withFilesMarker(ua: string): string {
  return ua.split(/\s+/).includes(APP_FILES_MARKER) ? ua : `${ua} ${APP_FILES_MARKER}`
}

/**
 * Why a shared canvas's download is cancelled, or null when Electron may ask where to save it (plan specs/43 section 6,
 * r1 #18). Only a file of the canvas's own files route, saved on purpose from the view in use:
 * - a webContents the bridge registered `remote`, focused (the shown tab the person is using);
 * - started by its main frame - `will-download`'s initiating frame, still attached, with no parent, the view's own
 *   main frame. This keeps a cross-origin frame from saving anything; a same-origin frame can still reach its parent's
 *   document and click a link there (F4), which is bounded by the rest: only a files-route URL of this very canvas;
 * - with a user gesture (`hasUserGesture`: the shell clicks its `<a download>` inside the person's click), and by
 *   web content of the view's committed origin (`getInitiatorOrigin`, which Electron names the way to tell whose
 *   download it is; `''` when not started by a page);
 * - every URL of `getURLChain()` - each redirect too - https on that origin and of the files route's grammar
 *   (`filesUrlOn`): never `blob:` or `data:`, another host, or a route that is not a file.
 * Anything missing or throwing (a webContents gone mid-check) is a refusal.
 */
/** The shared canvas a remote view's tab was opened for (tabs.ts `TabRemote.origin`, fixed for the tab's life), set by
 *  main.ts - sessions.ts never imports tabs.ts. Unset: nothing is a shared canvas's file. */
let tabOriginOf: (webContentsId: number) => string | undefined = () => undefined
export function setRemoteTabOrigin(fn: (webContentsId: number) => string | undefined): void { tabOriginOf = fn }
/** One save a second per view (0.43 security review F5): one click can fire many links, and Electron has no "this site
 *  wants to download several files" prompt - a stack of save sheets is refused past the first. */
const lastSave = new Map<number, number>()
const SAVE_GAP_MS = 1000

export function refuseRemoteDownload(wc: WebContents | null | undefined, item: DownloadItem, frame: WebFrameMain | null | undefined, now: number = Date.now()): string | null {
  try {
    if (!wc || wc.isDestroyed() || kindOf(wc.id) !== 'remote') return 'not a shared canvas'
    if (!wc.isFocused()) return 'not in use'
    const main = wc.mainFrame
    if (!frame || frame.detached || frame.parent !== null || !main || frame.frameTreeNodeId !== main.frameTreeNodeId) return 'not its main frame'
    if (item.hasUserGesture() !== true) return 'no gesture'
    const origin = shownOrigin(wc)
    if (!origin || !origin.startsWith('https://') || frame.origin !== origin) return 'not its origin'
    if (item.getInitiatorOrigin() !== origin) return 'started elsewhere'
    // the origin the tab was opened for, not merely the one it shows (F3): a remote view may navigate to any https
    // host (a sign-in hop), and a page there must never borrow the shared canvas's way to save files
    if (tabOriginOf(wc.id) !== origin) return 'not its canvas'
    const chain = item.getURLChain()
    if (!Array.isArray(chain) || chain.length === 0 || !chain.every((u) => filesUrlOn(u, origin))) return 'not a file of this canvas'
    const last = lastSave.get(wc.id)
    if (last !== undefined && now - last < SAVE_GAP_MS) return 'too many at once'
    lastSave.set(wc.id, now)
    return null
  } catch { return 'unreadable' }
}

/**
 * The shared canvases' partition, prepared once before the first remote view: its handlers, its user agent marked
 * (D4), every download but a files-route one cancelled (`refuseRemoteDownload`; journaled in test builds) and, in a
 * test build only, the one test certificate accepted. No proof dispatcher: nothing on it is ever trusted.
 */
export function remoteSession(): Session {
  if (remote) return remote
  const ses = session.fromPartition(REMOTE_PARTITION)
  harden(ses, 'remote')
  // app 1.4.0 (plan specs/43 D4): a shared canvas's page learns this app lets its files route download - it has no
  // preload to be told through - from its user agent; this partition alone, so no local canvas or app page shows it
  ses.setUserAgent(withFilesMarker(ses.getUserAgent()))
  ses.on('will-download', (e, item, wc, frame) => {
    const why = refuseRemoteDownload(wc, item, frame)
    if (__MV_TEST__ && testMode()) note('download', { url: item.getURL(), wc: wc?.id, saved: why === null, why })
    // a test build records the decision and never shows the save sheet, as a local session's does
    if (why !== null || (__MV_TEST__ && testMode())) { e.preventDefault(); return }
    // a file from a shared canvas comes from the internet: it reaches the place you chose only quarantined, as Safari
    // and Chrome leave it, so Gatekeeper checks what it holds (an app inside a zip) - Electron's downloads carry no
    // quarantine and write straight to the chosen path (0.43 security review F2; the 1.4.0 draft's clean-VM
    // acceptance, 6 Dec; Codex: stage, mark, then publish)
    if (!stageDownload(item)) e.preventDefault()
  })
  // test builds only: the harness's certificate, by its fingerprint; any other gets Chromium's own verdict (-3), so a
  // bad certificate stays a failure there too
  const cert = __MV_TEST__ && testMode() ? process.env.MARVER_APP_TEST_REMOTE_CERT : undefined
  if (cert) ses.setCertificateVerifyProc((req, cb) => cb(req.certificate.fingerprint === cert ? 0 : -3))
  return remote = ses
}

/** The `com.apple.quarantine` value a download from a shared canvas carries: Chrome's flags (0081), the time in hex
 *  seconds, the agent, a fresh event id - what LaunchServices and Gatekeeper read. */
export const quarantineValue = (nowMs: number, id: string): string => `0081;${Math.floor(nowMs / 1000).toString(16)};Marver;${id}`

/** What a shared canvas's download needs from the system - the save panel, the quarantine mark, the failure alert -
 *  so a test can stand in for each. */
export interface DownloadPorts {
  /** the save panel on `suggested` in Downloads: the path chosen, or null (macOS asks before replacing a file) */
  ask(suggested: string): string | null
  /** quarantine `path`; throws when it could not */
  mark(path: string): void
  /** say a file was not saved, and why */
  alert(name: string, why: string): void
}
export const downloadPorts: DownloadPorts = {
  ask(suggested) {
    const o = { defaultPath: join(app.getPath('downloads'), suggested), properties: ['createDirectory' as const, 'showOverwriteConfirmation' as const] }
    const w = BaseWindow.getFocusedWindow()
    // synchronous: will-download takes a save path only before it returns
    return (w ? dialog.showSaveDialogSync(w, o) : dialog.showSaveDialogSync(o)) || null
  },
  mark(path) { execFileSync('/usr/bin/xattr', ['-w', 'com.apple.quarantine', quarantineValue(Date.now(), randomUUID().toUpperCase()), path], { timeout: 10_000 }) },
  alert(name, why) {
    void dialog.showMessageBox({ type: 'warning', message: `${name} was not saved`, detail: why, buttons: ['OK'] }).catch(() => { /* dismissed */ })
  },
}

/**
 * A shared canvas's download, let through: the panel asks where, the bytes go to a hidden folder beside it
 * (`.marver-download-*`, same volume), and only once they are complete and quarantined are they renamed onto the path
 * chosen - so the file you chose exists only marked. False when the panel was cancelled (or the folder could not be
 * made): the download is cancelled.
 */
export function stageDownload(item: Pick<DownloadItem, 'getFilename' | 'setSavePath' | 'once' | 'on' | 'cancel'>, ports: DownloadPorts = downloadPorts): boolean {
  const dest = ports.ask(item.getFilename() || 'download')
  if (!dest) return false
  // two saves to one new name: the panel asked neither about replacing - the second is refused (Codex r2 #1)
  if (pendingDests.has(destKey(dest))) { ports.alert(basename(dest), 'Another download is being saved under this name - wait for it, or choose another name.'); return false }
  let stage: string
  try { stage = mkdtempSync(join(dirname(dest), '.marver-download-')) } catch (err) {
    ports.alert(basename(dest), `Marver could not prepare the folder: ${(err as Error).message}`)
    return false
  }
  const staged = join(stage, basename(dest))
  item.setSavePath(staged)
  pendingDests.add(destKey(dest))
  // a resumable interruption (a lost connection, a full disk) never reaches 'done' on its own: cancel it, so the
  // hidden folder and its partial bytes go (Codex r2 #2) - nothing here resumes a download
  item.on('updated', (_ev: unknown, state: string) => { if (state === 'interrupted') item.cancel() })
  item.once('done', (_ev: unknown, state: string) => { pendingDests.delete(destKey(dest)); finishDownload(state, staged, dest, stage, ports) })
  return true
}

/** The paths a staged download will be renamed onto, while it runs - by `destKey`. */
const pendingDests = new Set<string>()
/** A path as a Mac volume compares it: case and Unicode form ignored (APFS and HFS+ are case-insensitive by default;
 *  on a case-sensitive volume this refuses a little more than it must, never less - Codex r3) */
export const destKey = (p: string): string => p.normalize('NFC').toLowerCase()

/** The end of a staged download: complete - marked, then renamed onto `dest`; anything else, or a mark or a rename
 *  that fails - nothing at `dest` from it. The hidden folder goes either way; a failure to remove it is said, never
 *  hidden. */
export function finishDownload(state: string, staged: string, dest: string, stage: string, ports: DownloadPorts = downloadPorts): 'published' | 'dropped' {
  let published = false
  if (state === 'completed') {
    try { ports.mark(staged); renameSync(staged, dest); published = true } catch (err) {
      const why = `it could not be marked as downloaded from the internet, so it was not kept (${(err as Error).message})`
      process.stderr.write(`marver-app: ${basename(dest)} ${why}\n`)
      ports.alert(basename(dest), `Marver could not save it safely: ${why}.`)
    }
  }
  try { rmSync(stage, { recursive: true, force: true }) } catch (err) {
    process.stderr.write(`marver-app: the download's hidden folder ${stage} could not be removed: ${(err as Error).message}\n`)
  }
  return published ? 'published' : 'dropped'
}

/** What Electron 45's `ses.fetch` rejects with when `redirect: 'manual'` meets a redirect (net-client-request.ts). */
const REDIRECT_NOT_FOLLOWED = 'Redirect was cancelled'

/**
 * A shared canvas's probe (A4.6 #44): `HEAD <origin>/` through `persist:remote`, no redirect followed, `ms` at most.
 * Any HTTP answer is `answers` (nothing proves a shared canvas) - a redirect too, which Electron's fetch with
 * `redirect: 'manual'` rejects rather than answers, so an origin whose `/` redirects (a sign-in, a front door) is not
 * left unreachable until Try Now. A refused certificate, a refused connection or the deadline is `silent`, so nothing
 * is offered past a bad certificate.
 */
export async function probeRemote(origin: string, ms: number): Promise<'silent' | 'answers'> {
  try {
    const r = await remoteSession().fetch(`${origin}/`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(ms) })
    void r.body?.cancel().catch(() => {})
    return 'answers'
  } catch (e) { return (e as Error | null)?.message === REDIRECT_NOT_FOLLOWED ? 'answers' : 'silent' }
}

/**
 * Before ready, test builds only (A4.6 #50): `MARVER_APP_TEST_HOSTS`, host resolver rules that may only map `.test`
 * hosts to 127.0.0.1 (`MAP *.canvas.test 127.0.0.1`), so the harness's https hosts resolve to it.
 */
export function remoteTestSwitches(): void {
  const rules = __MV_TEST__ && testMode() ? process.env.MARVER_APP_TEST_HOSTS : undefined
  if (rules && /^MAP [*a-z0-9.-]+\.test 127\.0\.0\.1(\s*,\s*MAP [*a-z0-9.-]+\.test 127\.0\.0\.1)*$/.test(rules)) app.commandLine.appendSwitch('host-resolver-rules', rules)
}

/** The front door (A4.6 #41): its `window.open` of a canvas opens that canvas's shared tab. A test build may name its own. */
export function frontDoor(): string {
  const t = __MV_TEST__ && testMode() ? process.env.MARVER_APP_TEST_FRONT_DOOR : undefined
  if (t) { try { const u = new URL(t); if (u.protocol === 'https:' && u.origin === t) return t } catch { /* the real one */ } }
  return 'https://app.marver.design'
}

/** Where a shared canvas's main frame may go (A4.6 #41): https, a hostname that is not loopback, no credentials. */
export function remoteNavAllowed(raw: string): boolean {
  let u: URL
  try { u = new URL(raw) } catch { return false }
  return u.protocol === 'https:' && !!u.hostname && !u.username && !u.password && !loopbackHost(u.hostname)
}

let remoteOpen: ((url: string, fromFrontDoor: boolean) => boolean) | null = null
/**
 * The window stream's handler for a shared canvas's `window.open` of an https URL (A4.6 #41): true when it took it -
 * a shared tab on that origin is open, or the front door opened it - else the browser gets it.
 */
export function onRemoteOpen(fn: (url: string, fromFrontDoor: boolean) => boolean): void { remoteOpen = fn }

/** The origin a webContents' main frame shows now, or null. */
const shownOrigin = (wc: WebContents): string | null => { try { return new URL(wc.getURL()).origin } catch { return null } }

/** A shared canvas's `window.open` (A4.6 #41): denied, then its origin's tab when one is open or the front door asked; else the browser. */
function remoteWindow(wc: WebContents, url: string): void {
  if (remoteNavAllowed(url) && remoteOpen?.(new URL(url).href, shownOrigin(wc) === frontDoor())) return
  if (__MV_TEST__) note('policy', { wc: wc.id, event: 'remote-window-outside', url })
  openOutside(url)
}

// ---- navigation -----------------------------------------------------------------------------------------------

let last = 0
const opened: string[] = []

/** The one way a URL leaves the app: https, http or mailto, no credentials, under 2 KB, one a second. */
export function openOutside(raw: string): boolean {
  if (typeof raw !== 'string' || raw.length > 2048) return false
  let u: URL
  try { u = new URL(raw) } catch { return false }
  if (!['https:', 'http:', 'mailto:'].includes(u.protocol) || u.username || u.password) return false
  const now = Date.now()
  if (now - last < 1000) return false
  last = now
  if (__MV_TEST__ && testMode()) { opened.push(u.href); note('open-outside', { url: u.href }); return true }   // tests never open a browser
  void shell.openExternal(u.href).catch(() => {})
  return true
}

let sameCanvas: ((webContentsId: number, url: string) => void) | null = null
/**
 * The window stream's handler for a canvas's same-origin `window.open` of its own shell document: focus that tab
 * and go there through the guard, `{ kind: 'load', url }` (A2.14 #4, v1.14 r3 #2). `url` is already rebuilt on the
 * tab's bound origin and checked.
 */
export function onSameCanvasOpen(fn: (webContentsId: number, url: string) => void): void { sameCanvas = fn }

/** The canvas's link for people - `http://localhost:<port>/` and the path - for a same-origin path refused here. */
export const peopleLink = (e: Pick<RegistryEntry, 'url'>, u: URL): string => e.url + u.pathname.slice(1) + u.search + u.hash

/** Whether a webContents may navigate a frame to `url` (renderer-started navigations and redirects). */
export function allowNav(wc: WebContents, url: string, isMainFrame: boolean): boolean {
  if (url.startsWith('devtools://')) return true
  const kind = kindOf(wc.id)
  // a shared canvas navigates like a browser over https; its subframes freely (A4.6 #41)
  if (kind === 'remote') return !isMainFrame || remoteNavAllowed(url)
  if (kind !== 'canvas') return false   // app pages are pinned; a webContents main never made navigates nowhere
  if (!isMainFrame) return true
  const t = targetOf(wc.id)
  return !!t && shellDocUrl(url, t.entry) !== null
}

/**
 * Where a refused navigation or a window of a canvas goes: nowhere unless its committed document is trusted; its
 * own shell document on its bound origin to the canvas's tab (a window only), and nowhere on another loopback host;
 * a running canvas's address - a loopback host on a port the registry or the tab names - as that canvas's people
 * link; anything else through openOutside's checks.
 */
function sendOn(wc: WebContents, url: string, how: 'navigation' | 'window'): void {
  const quiet = (why: string) => { if (__MV_TEST__) note('policy', { wc: wc.id, event: 'not-sent', how, why, url }) }
  if (kindOf(wc.id) !== 'canvas') return quiet('not a canvas')
  if (!isTrusted(wc.id)) return quiet('untrusted')
  const t = targetOf(wc.id)
  let u: URL
  try { u = new URL(url) } catch { return quiet('not a URL') }
  if (u.username || u.password) return quiet('credentials')
  if (how === 'window' && t?.entry.origin && u.origin === t.entry.origin && SHELL_DOC.test(u.pathname)) {
    const target = t.entry.origin + u.pathname + u.search + u.hash
    if (__MV_TEST__) note('policy', { wc: wc.id, event: 'same-canvas-open', url: target })
    if (target.length <= 2048) sameCanvas?.(wc.id, target)
    return
  }
  const canvas = canvasAddress(u, t)
  if (canvas) {
    if (canvas.port === t?.entry.port && SHELL_DOC.test(u.pathname)) return quiet('the canvas\'s own document')
    openOutside(peopleLink(canvas, u))
    return
  }
  openOutside(u.href)
}

function policy(wc: WebContents): void {
  wc.setWindowOpenHandler(({ url }) => {
    const kind = kindOf(wc.id)
    if (kind === 'canvas') sendOn(wc, url, 'window')
    else if (kind === 'remote') remoteWindow(wc, url)
    else if (__MV_TEST__) note('policy', { wc: wc.id, event: 'window-refused', url })
    return { action: 'deny' }   // never an Electron child window
  })
  wc.on('will-frame-navigate', (e) => {
    if (allowNav(wc, e.url, e.isMainFrame)) return
    e.preventDefault()
    if (__MV_TEST__) note('policy', { wc: wc.id, event: 'navigation-refused', url: e.url, main: e.isMainFrame })
    const kind = kindOf(wc.id)
    if (e.isMainFrame && kind === 'canvas') sendOn(wc, e.url, 'navigation')
    // a shared canvas's refused link to http or mailto: the browser, through openOutside's checks (A4.6 #41)
    else if (e.isMainFrame && kind === 'remote' && /^(http|mailto):/i.test(e.url)) openOutside(e.url)
  })
  wc.on('will-navigate', (e) => { if (!allowNav(wc, e.url, true)) e.preventDefault() })
  wc.on('will-redirect', (e) => {
    if (allowNav(wc, e.url, e.isMainFrame)) return
    e.preventDefault()
    if (__MV_TEST__) note('policy', { wc: wc.id, event: 'redirect-refused', url: e.url, main: e.isMainFrame })
  })
  wc.on('will-attach-webview', (e) => e.preventDefault())
}

let hooked = false
/**
 * The one `web-contents-created` hook, installed at ready before any view exists - and, process-wide, no client
 * certificate offered to any site that asks (A4.6 #40: Electron's default sends the keychain's first).
 */
export function installNavigationPolicy(): void {
  if (hooked) return
  hooked = true
  app.on('web-contents-created', (_e, wc) => policy(wc))
  app.on('select-client-certificate', (e, _wc, _url, _list, cb) => {
    e.preventDefault()
    if (__MV_TEST__) note('policy', { event: 'client-certificate', offered: false })
    cb()
  })
}

/** Test builds: what left the app through `openOutside`. */
function provideTrustHooks(): void {
  provide('trust:opened', () => [...opened])
}
