/**
 * A shared canvas's download (app 1.4.0, plan specs/43 section 6 and D4), in node with Electron mocked: `persist:remote`
 * lets one through only from a registered remote view in use, started by its main frame with a gesture, by its own
 * origin, every URL of the chain a file of the files route on that https origin - and cancels every other (blob:,
 * data:, another origin, a redirect off the route, a subframe, no gesture, a hidden view, an unregistered or local
 * one), journaling each verdict in a test build, which never shows the save sheet. The app's copy of the route's
 * grammar agrees with the package's `parseFilesTarget` on a table of targets; the remote session's user agent carries
 * ` MarverFiles/1` once, which the package's `downloadMode` reads as `direct`, and no other session's does.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { APP_FILES_MARKER, downloadMode } from '../../../src/shared/files.ts'
import { parseFilesTarget } from '../../../src/server/files.ts'
import { filesTarget, filesUrlOn } from '../../src/main/files-route.ts'

type Fn = (...a: any[]) => any
const BASE_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Marver/1.4.0 Chrome/140.0.7339.41 Electron/45.0.0 Safari/537.36'
const fx = vi.hoisted(() => ({ sessions: new Map<string, any>(), dest: null as string | null, n: 0 }))

vi.mock('electron', () => {
  const fakeSession = (name: string) => {
    const s = {
      name, listeners: new Map<string, Fn>(), ua: BASE_UA, uaSets: 0,
      setPermissionRequestHandler() {}, setPermissionCheckHandler() {}, setDevicePermissionHandler() {}, setCertificateVerifyProc() {},
      getUserAgent() { return s.ua },
      setUserAgent(ua: string) { s.ua = ua; s.uaSets++ },
      on(ev: string, f: Fn) { s.listeners.set(ev, f) },
      webRequest: { onBeforeSendHeaders() {}, onHeadersReceived() {} },
      protocol: { isProtocolHandled: () => true, handle() {} },
      clearStorageData: async () => {},
    }
    return s
  }
  return {
    app: { on: () => {}, commandLine: { appendSwitch: () => {} }, getPath: () => '/tmp' },
    // the save panel answers fx.dest (a let-through download is staged beside it); no window in a unit test
    dialog: { showSaveDialogSync: () => (fx.dest ? fx.dest.replace(/(\.\w+)$/, `-${++fx.n}$1`) : undefined), showMessageBox: async () => ({ response: 0 }) },
    BaseWindow: { getFocusedWindow: () => null },
    session: { fromPartition: (p: string) => { if (!fx.sessions.has(p)) fx.sessions.set(p, fakeSession(p)); return fx.sessions.get(p) } },
    shell: { openExternal: async () => {} },
    ipcMain: { on: () => {}, handle: () => {} },
    webFrameMain: { fromId: () => undefined },
  }
})

const ORIGIN = 'https://pilot.example.com'
const ID = 'f-' + 'a'.repeat(64)
const FILE = `${ORIGIN}/__mv/api/files/main/${ID}?name=brief.pdf`
const REMOTE_PREFS = {
  partition: 'persist:remote', sandbox: true, contextIsolation: true, nodeIntegration: false, nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false, webviewTag: false, disableDialogs: true, disableHtmlFullscreenWindowResize: true,
  focusOnNavigation: false, navigateOnDragDrop: false, spellcheck: false, safeDialogs: true, webSecurity: true, allowRunningInsecureContent: false,
}

let nextId = 700
/** A WebFrameMain as `will-download` passes it: the main frame unless it has a parent. */
class FakeFrame {
  frameTreeNodeId = nextId++
  detached = false
  constructor(public origin = ORIGIN, public parent: FakeFrame | null = null) {}
}
class FakeWc {
  id = nextId++
  url = `${ORIGIN}/#/b/main`
  destroyed = false
  focused = true
  mainFrame = new FakeFrame()
  listeners = new Map<string, Fn[]>()
  constructor(private prefs: Record<string, unknown> = REMOTE_PREFS) {}
  getLastWebPreferences() { return this.prefs }
  isDestroyed() { return this.destroyed }
  isFocused() { return this.focused }
  getURL() { return this.url }
  on(ev: string, f: Fn) { this.listeners.set(ev, [...(this.listeners.get(ev) ?? []), f]); return this }
  once(ev: string, f: Fn) { return this.on(ev, f) }
  setWindowOpenHandler() {}
}
interface Item { chain?: string[]; gesture?: boolean; initiator?: string }
const item = ({ chain = [FILE], gesture = true, initiator = ORIGIN }: Item = {}) => {
  const once = new Map<string, Fn>()
  return {
    getURL: () => chain[chain.length - 1], getURLChain: () => chain, hasUserGesture: () => gesture, getInitiatorOrigin: () => initiator,
    // Electron's DownloadItem: 'done' once the save ends, and where it went
    once(ev: string, f: Fn) { once.set(ev, f) }, savePath: '', getSavePath() { return this.savePath }, onceHandlers: once,
    getFilename: () => 'Screenshot.png', setSavePath(p: string) { this.savePath = p },
    on(ev: string, f: Fn) { once.set(`on:${ev}`, f) }, cancelled: 0, cancel() { this.cancelled++; once.get('done')?.({}, 'cancelled') },
  }
}

type S = typeof import('../../src/main/sessions.ts')
type B = typeof import('../../src/main/bridge.ts')
type T = typeof import('../../src/main/testing/index.ts')
let s: S
let b: B
let t: T

async function load(testRun: boolean): Promise<void> {
  vi.resetModules()
  fx.sessions.clear()
  if (testRun) process.env.MARVER_APP_TEST = '1'
  else delete process.env.MARVER_APP_TEST
  s = await import('../../src/main/sessions.ts')
  b = await import('../../src/main/bridge.ts')
  t = await import('../../src/main/testing/index.ts')
  b.installBridge()
  // the tab's own canvas (main.ts wires tabs.ts's TabRemote.origin; security review F3)
  s.setRemoteTabOrigin(() => tabOrigin)
}
/** the origin the tab was opened for - the view's own unless a case says otherwise */
let tabOrigin = ORIGIN
beforeEach(async () => {
  tabOrigin = ORIGIN; vi.useFakeTimers({ toFake: ['Date'] })
  // the save panel's answer for a let-through download: a fresh folder, so its staging folder lands there
  const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
  fx.dest = join(mkdtempSync(join(tmpdir(), 'mv-dl-')), 'Screenshot.png')
  return load(false)
})
afterEach(() => { vi.useRealTimers() })

/** A shared canvas's view as views.ts makes it: registered remote with the bridge. */
function remoteView(): FakeWc {
  const wc = new FakeWc()
  b.bridgeNow()!.register(wc as never, 'remote', 't9')
  return wc
}
/** `persist:remote`'s `will-download` for this item; true when it let the download through to the save sheet. */
function download(wc: unknown, it: ReturnType<typeof item>, frame: unknown = (wc as FakeWc | null)?.mainFrame ?? null): boolean {
  vi.advanceTimersByTime(2000)   // past the one-save-a-second gap (F5): each case is one click
  let cancelled = false
  ;(s.remoteSession() as unknown as { listeners: Map<string, Fn> }).listeners.get('will-download')!({ preventDefault: () => { cancelled = true } }, it, wc, frame)
  return !cancelled
}

/** The refusal's reason for this item, so each case is refused for the reason it tests. */
const why = (wc: unknown, it: ReturnType<typeof item>, frame: unknown = (wc as FakeWc | null)?.mainFrame ?? null) =>
  (vi.advanceTimersByTime(2000), s.refuseRemoteDownload(wc as never, it as never, frame as never))
const OFF = 'not a file of this canvas'

describe('a shared canvas\'s download (plan specs/43 section 6, r1 #18)', () => {
  it('a file of the canvas\'s own files route, clicked in the view in use, goes to the save sheet - a redirect within the route too', () => {
    const wc = remoteView()
    expect(why(wc, item())).toBeNull()
    expect(download(wc, item())).toBe(true)
    expect(download(wc, item({ chain: [`${ORIGIN}/__mv/api/files/main/${ID}`] }))).toBe(true)
    expect(download(wc, item({ chain: [FILE, `${ORIGIN}/__mv/api/files/other-board/f-${'b'.repeat(64)}?name=x.png`] }))).toBe(true)
    // a port of its own is part of the origin, and kept
    wc.url = 'https://pilot.example.com:8443/#/b/main'
    wc.mainFrame.origin = 'https://pilot.example.com:8443'
    tabOrigin = 'https://pilot.example.com:8443'
    expect(download(wc, item({ chain: [`https://pilot.example.com:8443/__mv/api/files/main/${ID}`], initiator: 'https://pilot.example.com:8443' }))).toBe(true)
  })

  it('never blob: or data:, even from the view in use with a gesture', () => {
    const wc = remoteView()
    for (const u of [`blob:${ORIGIN}/0b4b2a6e-9b1c-4c55-8f0e-1d2c3b4a5f60`, 'data:application/pdf;base64,JVBERi0=', `data:text/html,<a href="${FILE}">`]) {
      expect(s.refuseRemoteDownload(wc as never, item({ chain: [u] }) as never, wc.mainFrame as never), u).toBe('not a file of this canvas')
      expect(download(wc, item({ chain: [u] })), u).toBe(false)
    }
  })

  it('another origin, http, credentials, a written default port or another host refused', () => {
    const wc = remoteView()
    for (const u of [
      `https://other.example.com/__mv/api/files/main/${ID}`, `http://pilot.example.com/__mv/api/files/main/${ID}`,
      `https://user:pw@pilot.example.com/__mv/api/files/main/${ID}`, `https://pilot.example.com:443/__mv/api/files/main/${ID}`,
      `https://pilot.example.com.evil.test/__mv/api/files/main/${ID}`, `https://pilot.example.co/__mv/api/files/main/${ID}`,
    ]) { expect(why(wc, item({ chain: [u] })), u).toBe(OFF); expect(download(wc, item({ chain: [u] })), u).toBe(false) }
  })

  it('a redirect chain that leaves the route or the origin at any step refused; an empty chain refused', () => {
    const wc = remoteView()
    for (const chain of [[FILE, `${ORIGIN}/report.pdf`], [`${ORIGIN}/dl?f=1`, FILE], [FILE, `https://cdn.example.net/__mv/api/files/main/${ID}`], [FILE, 'data:text/plain,x']]) {
      expect(why(wc, item({ chain })), chain.join(' > ')).toBe(OFF)
      expect(download(wc, item({ chain })), chain.join(' > ')).toBe(false)
    }
    expect(s.refuseRemoteDownload(wc as never, item({ chain: [] }) as never, wc.mainFrame as never)).toBe('not a file of this canvas')
  })

  it('off the route\'s grammar on the right origin refused: the shell, another API, a traversal, a bad board or id', () => {
    const wc = remoteView()
    for (const p of [
      '/', '/index.html', '/__mv/api/comments/main', `/__mv/api/files/main/${ID}/x`, `/__mv/api/files/main/%2e%2e/${ID}`,
      `/__mv/api/files/Main/${ID}`, '/__mv/api/files/main/f-abc', `/__mv/api/files/main/${ID}#x`, `/__mv/api/files/../main/${ID}`,
    ]) { expect(why(wc, item({ chain: [ORIGIN + p] })), p).toBe(OFF); expect(download(wc, item({ chain: [ORIGIN + p] })), p).toBe(false) }
  })

  it('a subframe, a detached frame, another view\'s main frame or no frame refused', () => {
    const wc = remoteView()
    const sub = new FakeFrame(ORIGIN, wc.mainFrame)
    expect(s.refuseRemoteDownload(wc as never, item() as never, sub as never)).toBe('not its main frame')
    expect(download(wc, item(), sub)).toBe(false)
    // (called directly: the helpers' default frame is the view's own)
    for (const f of [null, undefined, new FakeFrame()]) expect(s.refuseRemoteDownload(wc as never, item() as never, f as never)).toBe('not its main frame')
    for (const f of [null, new FakeFrame()]) expect(download(wc, item(), f)).toBe(false)
    const gone = wc.mainFrame
    gone.detached = true
    expect(why(wc, item(), gone)).toBe('not its main frame')
    expect(download(wc, item(), gone)).toBe(false)
  })

  it('no user gesture refused', () => {
    const wc = remoteView()
    expect(s.refuseRemoteDownload(wc as never, item({ gesture: false }) as never, wc.mainFrame as never)).toBe('no gesture')
    expect(download(wc, item({ gesture: false }))).toBe(false)
  })

  it('a download its page did not start, or one started by another origin, refused', () => {
    const wc = remoteView()
    expect(s.refuseRemoteDownload(wc as never, item({ initiator: '' }) as never, wc.mainFrame as never)).toBe('started elsewhere')
    for (const initiator of ['https://other.example.com', 'null', 'http://pilot.example.com']) {
      expect(why(wc, item({ initiator })), initiator).toBe('started elsewhere')
      expect(download(wc, item({ initiator })), initiator).toBe(false)
    }
  })

  it('a committed page off https or on another origin than its frame refused', () => {
    const wc = remoteView()
    wc.mainFrame.origin = 'https://other.example.com'
    expect(s.refuseRemoteDownload(wc as never, item() as never, wc.mainFrame as never)).toBe('not its origin')
    wc.mainFrame.origin = ORIGIN
    for (const url of ['about:blank', 'http://pilot.example.com/#/b/main']) {
      wc.url = url
      expect(why(wc, item()), url).toBe('not its origin')
      expect(download(wc, item()), url).toBe(false)
    }
  })

  it('a hidden view (not focused), an unregistered, destroyed or local view, or none, refused', () => {
    const wc = remoteView()
    wc.focused = false
    expect(s.refuseRemoteDownload(wc as never, item() as never, wc.mainFrame as never)).toBe('not in use')
    expect(download(wc, item())).toBe(false)
    const stranger = new FakeWc()
    expect(s.refuseRemoteDownload(stranger as never, item() as never, stranger.mainFrame as never)).toBe('not a shared canvas')
    expect(download(stranger, item())).toBe(false)
    const canvas = new FakeWc({ ...REMOTE_PREFS, partition: 'persist:local:0123456789abcdef' })
    b.bridgeNow()!.register(canvas as never, 'canvas', 't1')
    const dead = remoteView()
    dead.destroyed = true
    for (const v of [canvas, dead, null]) {
      expect(why(v, item())).toBe('not a shared canvas')
      expect(download(v, item())).toBe(false)
    }
  })

  it('an item or view that throws while read is refused, never let through', () => {
    const wc = remoteView()
    const bad = { ...item(), getURLChain: () => { throw new Error('gone') } }
    expect(s.refuseRemoteDownload(wc as never, bad as never, wc.mainFrame as never)).toBe('unreadable')
    // an item from before 1.4.0's checks - no chain, no gesture - as remote-policy.test.ts's case sends it
    let cancelled = false
    ;(s.remoteSession() as unknown as { listeners: Map<string, Fn> }).listeners.get('will-download')!({ preventDefault: () => { cancelled = true } }, { getURL: () => FILE }, wc)
    expect(cancelled).toBe(true)
  })

  it('a test build journals each verdict and never shows the save sheet, the allowed one included', async () => {
    await load(true)
    t.startTesting()
    const wc = remoteView()
    expect(download(wc, item())).toBe(false)
    expect(download(wc, item({ gesture: false }))).toBe(false)
    const lines = (await t.callHook('log', {}) as { topic: string; data: Record<string, unknown> }[]).filter((l) => l.topic === 'download').map((l) => l.data)
    expect(lines).toEqual([
      { url: FILE, wc: wc.id, saved: true, why: null },
      { url: FILE, wc: wc.id, saved: false, why: 'no gesture' },
    ])
    delete process.env.MARVER_APP_TEST
  })
})

describe('the files route\'s grammar: the app\'s copy agrees with the package\'s parseFilesTarget', () => {
  const P = `/__mv/api/files`
  const cases = [
    `${P}/main/${ID}`, `${P}/main/${ID}?name=brief.pdf`, `${P}/main/${ID}?name=v1..2.md`, `${P}/main/${ID}?`,
    `${P}/a-b-9/${ID}`, `${P}/${'a'.repeat(64)}/${ID}`, `${P}/${'a'.repeat(65)}/${ID}`, `${P}/-main/${ID}`, `${P}/Main/${ID}`,
    `${P}/%6dain/${ID}`, `${P}/main/%66-${'a'.repeat(64)}`, `${P}/%256dain/${ID}`, `${P}/ma%E0%A4%A/${ID}`,
    `${P}/main/f-${'A'.repeat(64)}`, `${P}/main/f-${'a'.repeat(63)}`, `${P}/main/f-${'a'.repeat(65)}`, `${P}/main/${ID}/`,
    `${P}/main/${ID}#frag`, `${P}/main/${ID}?name=x#frag`, `${P}//${ID}`, `${P}/main`, `${P}/main/`, `${P}/main/x/${ID}`,
    `${P}/%2e%2e/${ID}`, `${P}/%2E%2E/${ID}`, `${P}/main%2f..%2fx/${ID}`, `${P}/main%2F/${ID}`, `${P}/main%5c/${ID}`, `${P}/../${ID}`,
    `${P}/main/..${ID}`, `${P}/main/${ID}?name=a\\b`, `${P}\\main/${ID}`, `/__mv/api/file/main/${ID}`, `/__MV/api/files/main/${ID}`,
    `/x/__mv/api/files/main/${ID}`, `__mv/api/files/main/${ID}`, `${P}/main/${ID}?name=%2e%2e%2fx`, '', '/',
  ]

  it('one verdict on every target of the table', () => {
    for (const c of cases) expect(filesTarget(c), c).toEqual(parseFilesTarget(c))
    // the table holds both verdicts, so agreement is not two parsers that refuse everything
    expect(cases.filter((c) => parseFilesTarget(c) !== null).length).toBeGreaterThan(4)
    expect(cases.filter((c) => parseFilesTarget(c) === null).length).toBeGreaterThan(20)
  })

  it('a URL is held to the target after its origin, as written - never as new URL() would fold it', () => {
    expect(filesUrlOn(FILE, ORIGIN)).toBe(true)
    // WHATWG resolves %2e%2e as .. and would hand back a clean path; the raw target keeps it, and refuses it
    expect(filesUrlOn(`${ORIGIN}/__mv/api/files/x/%2e%2e/main/${ID}`, ORIGIN)).toBe(false)
    expect(filesUrlOn(FILE, 'http://pilot.example.com')).toBe(false)
    expect(filesUrlOn(FILE.replace('https:', 'http:'), 'http://pilot.example.com')).toBe(false)
    expect(filesUrlOn(undefined, ORIGIN)).toBe(false)
  })
})

describe('the user-agent marker (D4)', () => {
  it('the remote session\'s user agent gains " MarverFiles/1" once, which the package reads as direct; the plain app UA reads as hidden', () => {
    expect(downloadMode(BASE_UA)).toBe('hidden')
    s.remoteSession()
    const r = fx.sessions.get('persist:remote')
    expect(r.ua).toBe(`${BASE_UA} ${APP_FILES_MARKER}`)
    expect(r.uaSets).toBe(1)
    expect(downloadMode(r.ua)).toBe('direct')
    s.remoteSession()
    expect(r.uaSets).toBe(1)
    expect(s.withFilesMarker(r.ua)).toBe(r.ua)
    expect(APP_FILES_MARKER).toBe('MarverFiles/1')
    // a dev build's product name, and extra tokens after the marker, still read as direct
    const dev = BASE_UA.replace('Marver/1.4.0', 'MarverDev/1.4.0')
    expect(downloadMode(s.withFilesMarker(dev))).toBe('direct')
    expect(downloadMode(`${s.withFilesMarker(dev)} Extra/2`)).toBe('direct')
  })

  it('no other session is marked: a local canvas\'s and the app pages\' keep Electron\'s', async () => {
    await s.localSession('0123456789abcdef')
    s.setupAppSession()
    for (const p of ['persist:local:0123456789abcdef', 'persist:app']) {
      expect(fx.sessions.get(p).ua, p).toBe(BASE_UA)
      expect(fx.sessions.get(p).uaSets, p).toBe(0)
    }
  })
})

describe('app 1.4.0 security review (F3, F5)', () => {
  it('F3: a view that went to another https host saves nothing of that host, even a files-route URL there', () => {
    const wc = remoteView()
    const other = 'https://elsewhere.example.org'
    wc.url = `${other}/x`
    wc.mainFrame.origin = other
    expect(why(wc, item({ chain: [`${other}/__mv/api/files/main/${ID}`], initiator: other }))).toBe('not its canvas')
    // and nothing is a shared canvas's file before main.ts says which canvas the tab is
    s.setRemoteTabOrigin(() => undefined)
    wc.url = `${ORIGIN}/#/b/main`
    wc.mainFrame.origin = ORIGIN
    expect(why(wc, item())).toBe('not its canvas')
  })
  it('F5: one save a second per view - a click that fires several links gets one save sheet', () => {
    const wc = remoteView()
    expect(why(wc, item())).toBeNull()
    expect(s.refuseRemoteDownload(wc as never, item() as never, wc.mainFrame as never)).toBe('too many at once')
    vi.advanceTimersByTime(999)
    expect(s.refuseRemoteDownload(wc as never, item() as never, wc.mainFrame as never)).toBe('too many at once')
    vi.advanceTimersByTime(2)
    expect(s.refuseRemoteDownload(wc as never, item() as never, wc.mainFrame as never)).toBeNull()
    // another view has its own second
    const wc2 = remoteView()
    expect(s.refuseRemoteDownload(wc2 as never, item() as never, wc2.mainFrame as never)).toBeNull()
  })
})

describe('a saved file from a shared canvas reaches the chosen path only quarantined (0.43 security review F2; app 1.4.0 clean-VM acceptance, 6 Dec; Codex: stage, mark, publish)', () => {
  const tmp = async () => {
    const { mkdtempSync } = await import('node:fs'); const { tmpdir } = await import('node:os'); const { join } = await import('node:path')
    return mkdtempSync(join(tmpdir(), 'mv-dl-'))
  }
  const ports = (o: Partial<import('../../src/main/sessions.ts').DownloadPorts> & { dest?: string | null } = {}) => {
    const alerts: string[] = []
    return { alerts, p: { ask: () => o.dest ?? null, mark: o.mark ?? (() => {}), alert: (n: string, w: string) => { alerts.push(`${n}: ${w}`) } } }
  }
  it('the value: Chrome\'s flags, the time in hex seconds, Marver, the event id', () => {
    expect(s.quarantineValue(Date.UTC(2026, 11, 6, 13, 0, 0), 'ABC')).toBe(`0081;${Math.floor(Date.UTC(2026, 11, 6, 13, 0, 0) / 1000).toString(16)};Marver;ABC`)
  })
  it('the bytes go to a hidden folder beside the chosen path; complete, they are marked, then renamed onto it - the real xattr', async () => {
    vi.useRealTimers()
    const { writeFileSync, existsSync, readdirSync } = await import('node:fs'); const { join, dirname, basename } = await import('node:path')
    const dir = await tmp(), dest = join(dir, 'Screenshot.png')
    const it1 = item()
    expect(s.stageDownload(it1 as never, ports({ dest, mark: s.downloadPorts.mark }).p)).toBe(true)
    // where Electron writes: inside .marver-download-*, beside the destination, under the chosen name
    expect(basename(dirname(it1.savePath))).toMatch(/^\.marver-download-/)
    expect(dirname(dirname(it1.savePath))).toBe(dir)
    expect(existsSync(dest)).toBe(false)
    writeFileSync(it1.savePath, 'bytes')
    it1.onceHandlers.get('done')!({}, 'completed')
    expect(existsSync(dest)).toBe(true)
    expect(readdirSync(dir)).toEqual(['Screenshot.png'])        // the hidden folder is gone
    if (process.platform === 'darwin') {
      const { execFileSync } = await import('node:child_process')
      expect(execFileSync('/usr/bin/xattr', ['-p', 'com.apple.quarantine', dest], { encoding: 'utf8' })).toMatch(/^0081;[0-9a-f]+;Marver;[0-9A-F-]+\n$/)
    }
  })
  it('a mark that fails leaves nothing at the chosen path, says so, and removes the hidden folder', async () => {
    const { writeFileSync, existsSync, readdirSync } = await import('node:fs'); const { join } = await import('node:path')
    const dir = await tmp(), dest = join(dir, 'archive.zip')
    const { p, alerts } = ports({ dest, mark: () => { throw new Error('xattr failed') } })
    const err = vi.spyOn(process.stderr, 'write').mockImplementation(() => true)
    const it1 = item()
    s.stageDownload(it1 as never, p)
    writeFileSync(it1.savePath, 'zip bytes')
    expect(s.finishDownload('completed', it1.savePath, dest, join(it1.savePath, '..'), p)).toBe('dropped')
    expect(existsSync(dest)).toBe(false)
    expect(readdirSync(dir)).toEqual([])
    expect(alerts[0]).toMatch(/^archive\.zip: Marver could not save it safely/)
    err.mockRestore()
  })
  it('a download cancelled or interrupted leaves nothing behind', async () => {
    const { writeFileSync, existsSync, readdirSync } = await import('node:fs'); const { join } = await import('node:path')
    const dir = await tmp(), dest = join(dir, 'Brief.pdf')
    const marks: string[] = []
    const it1 = item()
    s.stageDownload(it1 as never, ports({ dest, mark: (x) => { marks.push(x) } }).p)
    writeFileSync(it1.savePath, 'half')
    it1.onceHandlers.get('done')!({}, 'interrupted')
    expect([existsSync(dest), readdirSync(dir), marks]).toEqual([false, [], []])
  })
  it('the panel cancelled: the download is cancelled, nothing made', async () => {
    const it1 = item()
    expect(s.stageDownload(it1 as never, ports({ dest: null }).p)).toBe(false)
    expect(it1.savePath).toBe('')
  })
  it('persist:remote stages the download it lets through; a refused one is cancelled with nothing staged', async () => {
    const { join } = await import('node:path')
    fx.dest = join(await tmp(), 'Screenshot.png')
    const wc = remoteView()
    const it1 = item()
    expect(download(wc, it1)).toBe(true)
    expect(it1.savePath).toMatch(/\.marver-download-[^/]+\/Screenshot(-\d+)?\.png$/)
    expect(it1.onceHandlers.get('done')).toBeTypeOf('function')
    const it2 = item({ gesture: false })
    expect(download(wc, it2)).toBe(false)
    expect(it2.savePath).toBe('')
  })
  it('two saves to one new name: the second is refused and says so; once the first ends, the name is free again (Codex r2 #1)', async () => {
    const { join } = await import('node:path')
    const dest = join(await tmp(), 'Brief.pdf')
    const a = item(), b = item(), c = item()
    const { p, alerts } = ports({ dest })
    expect(s.stageDownload(a as never, p)).toBe(true)
    expect(s.stageDownload(b as never, p)).toBe(false)
    expect(alerts[0]).toMatch(/^Brief\.pdf: Another download is being saved under this name/)
    a.onceHandlers.get('done')!({}, 'cancelled')
    expect(s.stageDownload(c as never, p)).toBe(true)
    c.onceHandlers.get('done')!({}, 'cancelled')
  })
  it('a resumable interruption is cancelled at once, so nothing is left behind (Codex r2 #2)', async () => {
    const { writeFileSync, readdirSync } = await import('node:fs'); const { join } = await import('node:path')
    const dir = await tmp(), dest = join(dir, 'big.zip')
    const it1 = item()
    s.stageDownload(it1 as never, ports({ dest }).p)
    writeFileSync(it1.savePath, 'part')
    it1.onceHandlers.get('on:updated')!({}, 'interrupted')
    expect(it1.cancelled).toBe(1)
    expect(readdirSync(dir)).toEqual([])
  })
  it('names that differ only by case or Unicode form are one name on a Mac volume: the second save is refused (Codex r3)', async () => {
    const { join } = await import('node:path')
    const dir = await tmp()
    const a = item(), b = item(), c = item()
    expect(s.stageDownload(a as never, ports({ dest: join(dir, 'Brief.pdf') }).p)).toBe(true)
    expect(s.stageDownload(b as never, ports({ dest: join(dir, 'brief.PDF') }).p)).toBe(false)
    // é as one code point, then as e + combining accent
    expect(s.stageDownload(c as never, ports({ dest: join(dir, 'R\u00e9sum\u00e9.pdf') }).p)).toBe(true)
    expect(s.stageDownload(item() as never, ports({ dest: join(dir, 'Re\u0301sume\u0301.pdf') }).p)).toBe(false)
    a.onceHandlers.get('done')!({}, 'cancelled'); c.onceHandlers.get('done')!({}, 'cancelled')
  })
})
