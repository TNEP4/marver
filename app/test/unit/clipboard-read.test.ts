/**
 * Paste in the Mac app (spec 40 8, 10.17), in node with Electron, the bridge and the proof mocked: `clipboard-read`
 * is granted, by both the permission request and check handlers of a local session, only to a trusted local canvas
 * - a registered canvas with current proof, on a loopback origin (localhost, 127.0.0.1, [::1]) - for requests from
 * that canvas's own origin; refused once trust is lost, for any other origin, for a canvas bound elsewhere, and
 * always for a shared canvas (`allowRemote` unchanged).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Fn = (...a: any[]) => any
const m = vi.hoisted(() => ({
  kind: 'canvas' as string | undefined,
  trusted: true,
  origin: 'http://localhost:5301' as string | null,
  sessions: new Map<string, any>(),
}))

vi.mock('electron', () => {
  const fakeSession = (name: string) => {
    const s = {
      name, handlers: {} as Record<string, Fn>,
      setPermissionRequestHandler(f: Fn) { s.handlers.request = f },
      setPermissionCheckHandler(f: Fn) { s.handlers.check = f },
      setDevicePermissionHandler(f: Fn) { s.handlers.device = f },
      on() {},
      clearStorageData: async () => {},
    }
    return s
  }
  return {
    app: { on: () => {}, commandLine: { appendSwitch: () => {} } },
    session: { fromPartition: (p: string) => { if (!m.sessions.has(p)) m.sessions.set(p, fakeSession(p)); return m.sessions.get(p) } },
    shell: { openExternal: async () => {} },
    ipcMain: { on: () => {}, handle: () => {} },
    webFrameMain: { fromId: () => undefined },
  }
})
vi.mock('../../src/main/bridge.ts', () => ({ kindOf: () => m.kind }))
vi.mock('../../src/main/proof.ts', () => ({
  isTrusted: () => m.trusted,
  targetOf: () => (m.origin === null ? undefined : { entry: { origin: m.origin, port: 5301 } }),
  installDispatcher: () => ({}),
  canvasAddress: () => undefined,
  shellDocUrl: () => null,
  SHELL_DOC: '/',
}))

type S = typeof import('../../src/main/sessions.ts')
let s: S
const wc = { id: 41, isDestroyed: () => false }
const WS = '0123456789abcdef'

beforeEach(async () => {
  vi.resetModules()
  m.kind = 'canvas'; m.trusted = true; m.origin = 'http://localhost:5301'; m.sessions.clear()
  s = await import('../../src/main/sessions.ts')
})

const request = (url: string, isMainFrame = true) => ({ requestingUrl: url, isMainFrame }) as never
const check = (url?: string, isMainFrame = true) => ({ requestingUrl: url, isMainFrame }) as never

describe('clipboard-read (spec 40 10.17)', () => {
  it('a trusted canvas on localhost may read the clipboard from its own origin - the shell and its draw-host frames', () => {
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5301/#/b/main'))).toBe(true)
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/#/b/main'))).toBe(true)
    // a drawing's frame shares the canvas's origin
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5301/__marver/draw-host.html?f=x', false))).toBe(true)
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/__marver/draw-host.html', false))).toBe(true)
  })

  it('on each loopback host a canvas is bound to: localhost, 127.0.0.1 and [::1]', () => {
    for (const origin of ['http://localhost:5301', 'http://127.0.0.1:5301', 'http://[::1]:5301']) {
      m.origin = origin
      expect(s.allowRequest(wc as never, 'clipboard-read', request(`${origin}/`)), origin).toBe(true)
      expect(s.allowCheck(wc as never, 'clipboard-read', origin, check(`${origin}/`)), origin).toBe(true)
    }
  })

  it('refused for a request from any other origin, even a frame inside the canvas or another canvas on this Mac', () => {
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5302/', false))).toBe(false)
    expect(s.allowRequest(wc as never, 'clipboard-read', request('https://example.com/', false))).toBe(false)
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://127.0.0.1:5301/'))).toBe(false)
    expect(s.allowRequest(wc as never, 'clipboard-read', request(''))).toBe(false)
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5302', check('http://localhost:5302/'))).toBe(false)
    // every origin the check names must be the canvas's
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5301', check('https://example.com/', false))).toBe(false)
    expect(s.allowCheck(wc as never, 'clipboard-read', '', check(undefined))).toBe(false)
  })

  it('refused once trust is lost, for a view that is not a canvas, and for a canvas with no bound origin', () => {
    m.trusted = false
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5301/'))).toBe(false)
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/'))).toBe(false)
    m.trusted = true
    m.kind = 'app'
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5301/'))).toBe(false)
    m.kind = 'canvas'
    m.origin = null
    expect(s.allowCheck(wc as never, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/'))).toBe(false)
    expect(s.allowRequest(null, 'clipboard-read', request('http://localhost:5301/'))).toBe(false)
  })

  it('a canvas bound to a host that is not one of the three is refused (the registry only binds those)', () => {
    for (const origin of ['http://0.0.0.0:5301', 'http://foo.localhost:5301', 'http://192.168.1.4:5301', 'https://pilot.example.com']) {
      m.origin = origin
      expect(s.allowRequest(wc as never, 'clipboard-read', request(`${origin}/`)), origin).toBe(false)
      expect(s.allowCheck(wc as never, 'clipboard-read', origin, check(`${origin}/`)), origin).toBe(false)
    }
  })

  it('the rest of the grant is unchanged: write and full screen yes, other reads and permissions no', () => {
    expect(s.allowRequest(wc as never, 'clipboard-sanitized-write', request('http://localhost:5301/'))).toBe(true)
    expect(s.allowCheck(wc as never, 'fullscreen', 'http://localhost:5301', check('http://localhost:5301/'))).toBe(true)
    for (const p of ['notifications', 'geolocation', 'storage-access', 'display-capture', 'pointerLock', 'openExternal']) {
      expect(s.allowRequest(wc as never, p, request('http://localhost:5301/')), p).toBe(false)
      expect(s.allowCheck(wc as never, p, 'http://localhost:5301', check('http://localhost:5301/')), p).toBe(false)
    }
  })

  it('a shared canvas never reads the clipboard (allowRemote unchanged)', () => {
    m.kind = 'remote'
    expect(s.allowRemote(wc as never, 'clipboard-read', 'https://pilot.example.com/')).toBe(false)
    expect(s.allowRemote(wc as never, 'clipboard-sanitized-write', 'https://pilot.example.com/')).toBe(true)
    // nor through a local session's handlers: the canvas checks refuse a remote view
    expect(s.allowRequest(wc as never, 'clipboard-read', request('http://localhost:5301/'))).toBe(false)
  })

  it('both handlers of a local session answer it: the request at once, the check as the canvas asks', async () => {
    await s.localSession(WS)
    const ses = m.sessions.get(s.localPartition(WS))
    let answer: boolean | undefined
    ses.handlers.request(wc, 'clipboard-read', (ok: boolean) => { answer = ok }, request('http://localhost:5301/'))
    expect(answer).toBe(true)
    expect(ses.handlers.check(wc, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/'))).toBe(true)
    m.trusted = false
    ses.handlers.request(wc, 'clipboard-read', (ok: boolean) => { answer = ok }, request('http://localhost:5301/'))
    expect(answer).toBe(false)
    expect(ses.handlers.check(wc, 'clipboard-read', 'http://localhost:5301', check('http://localhost:5301/'))).toBe(false)
  })
})
