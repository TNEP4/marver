/**
 * The bridge's half of spec 41 section 2 (src/main/bridge.ts, app 1.3.1), with Electron, the proof and the navigation
 * adapter mocked, as bridge-immersive.test.ts does: `corners` is main's one sender of `mv:corners { doc, tl, tr, br, bl }`,
 * only to the document named while it is the tab's admitted, trusted one - never another document, an untrusted one, a
 * later one, or a tab with none - and only with corners the shell accepts (corners.ts `checkCorners`).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { CANVAS_CHANNELS } from '../../../src/shared/app-api.ts'

const m = vi.hoisted(() => ({
  on: new Map<string, (e: unknown, msg: unknown) => void>(),
  sent: [] as { ch: string; p: unknown }[],
  navFns: new Map<number, (e: unknown) => void>(),
  commits: 1,
  trusted: true,
}))
const frame = { processId: 1, routingId: 1, isDestroyed: () => false, detached: false, parent: null, origin: 'http://[::1]:5301', url: 'http://[::1]:5301/', send: (ch: string, p: unknown) => { m.sent.push({ ch, p }) } }
vi.mock('electron', () => ({
  ipcMain: { on: (ch: string, fn: (e: unknown, msg: unknown) => void) => { m.on.set(ch, fn) }, handle: () => {} },
  webFrameMain: { fromId: () => frame },
  app: { getName: () => 'Marver Dev', getVersion: () => '1.3.1', getPath: () => '/nowhere', commandLine: { hasSwitch: () => false }, isReady: () => true },
}))
vi.mock('../../src/main/nav.ts', () => ({
  attachNav: (wc: { id: number }) => ({ on: (fn: (e: unknown) => void) => { m.navFns.set(wc.id, fn) } }),
  adapterFor: () => ({ commits: () => m.commits, frame: () => ({ processId: 1, routingId: 1 }) }),
}))
vi.mock('../../src/main/proof.ts', () => ({
  isTrusted: () => m.trusted,
  targetOf: () => ({ entry: { origin: 'http://[::1]:5301', features: ['bridge', 'inset', 'live', 'open', 'capture', 'show'] } }),
  unsafePrefs: () => null,
}))
vi.mock('../../src/main/registry.ts', () => ({ appRegistry: () => null }))

const wc = { id: 7, isDestroyed: () => false, once: () => {}, on: () => {}, mainFrame: frame }

type Bridge = ReturnType<typeof import('../../src/main/bridge.ts')['installBridge']>
let bridge: Bridge
let journal: () => Promise<{ topic: string; data: Record<string, unknown> }[]>

beforeEach(async () => {
  vi.resetModules()
  process.env.MARVER_APP_TEST = '1'   // the journal (testing/index.ts) - a dev build's test mode
  m.on.clear(); m.sent.length = 0; m.navFns.clear(); m.commits = 1; m.trusted = true
  const t = await import('../../src/main/testing/index.ts')
  t.startTesting()
  journal = async () => (await t.callHook('log', {})) as { topic: string; data: Record<string, unknown> }[]
  bridge = (await import('../../src/main/bridge.ts')).installBridge()
  bridge.register(wc as never, 'canvas', 't1')
  m.navFns.get(7)!({ kind: 'commit', attributed: true })   // the trusted commit: admitted
})
afterEach(() => { delete process.env.MARVER_APP_TEST })

const docOf = () => (m.sent.find((s) => s.ch === CANVAS_CHANNELS.admit)!.p as { doc: string }).doc
const sentCorners = () => m.sent.filter((s) => s.ch === CANVAS_CHANNELS.corners).map((s) => s.p)
const C26 = { tl: 16, tr: 16, br: 16, bl: 16 }

describe('the channel (spec 41 section 2)', () => {
  it('is mv:corners, main to canvas: no handler in main takes it from a page', () => {
    expect(CANVAS_CHANNELS.corners).toBe('mv:corners')
    expect(m.on.has(CANVAS_CHANNELS.corners)).toBe(false)
  })
})

describe('corners, the sender (spec 41 section 2)', () => {
  it('to the document named while it is the admitted, trusted one: { doc, tl, tr, br, bl }, nothing else', () => {
    expect(bridge.corners('t1', docOf(), C26)).toBe(true)
    expect(bridge.corners('t1', docOf(), { tl: 0, tr: 0, br: 16, bl: 16, extra: 1 } as never)).toBe(true)
    expect(bridge.corners('t1', docOf(), { tl: 0, tr: 0, br: 0, bl: 0 })).toBe(true)
    expect(sentCorners()).toEqual([{ doc: docOf(), ...C26 }, { doc: docOf(), tl: 0, tr: 0, br: 16, bl: 16 }, { doc: docOf(), tl: 0, tr: 0, br: 0, bl: 0 }])
  })
  it('nothing to another document, a tab with no document, an untrusted document, or a later document than the one named', () => {
    const was = docOf()
    expect(bridge.corners('t1', 'B'.repeat(22), C26)).toBe(false)
    expect(bridge.corners('t2', was, C26)).toBe(false)
    m.trusted = false
    expect(bridge.corners('t1', was, C26)).toBe(false)
    m.trusted = true
    m.commits = 2
    m.navFns.get(7)!({ kind: 'commit', attributed: true })   // a new document: the old doc's corners go nowhere
    expect(bridge.corners('t1', was, C26)).toBe(false)
    expect(sentCorners()).toEqual([])
  })
  it('nothing the shell would refuse: a missing key, a value past 64, below 0 or not finite', () => {
    for (const bad of [{ tl: 16, tr: 16, br: 16 }, { ...C26, bl: 65 }, { ...C26, tl: -1 }, { ...C26, tr: Number.NaN }, { ...C26, br: Infinity }, { ...C26, tl: '16' }]) {
      expect(bridge.corners('t1', docOf(), bad as never), JSON.stringify(bad)).toBe(false)
    }
    expect(sentCorners()).toEqual([])
  })
  it('journals each send and each refusal', async () => {
    bridge.corners('t1', docOf(), C26)
    bridge.corners('t1', 'B'.repeat(22), C26)
    bridge.corners('t1', docOf(), { ...C26, tl: 99 })
    const lines = (await journal()).filter((l) => l.topic === 'bridge' && l.data.event === 'corners').map((l) => [l.data.sent, l.data.why ?? null])
    expect(lines).toEqual([[true, null], [false, 'not admitted'], [false, 'payload']])
  })
})

describe('strip, the sender (spec 48 part D, app 1.5.0) - the same gate', () => {
  const sentStrip = () => m.sent.filter((s) => s.ch === CANVAS_CHANNELS.strip).map((s) => s.p)
  it('is mv:strip, main to canvas: { doc, shown } to the admitted, trusted document named, nothing else', () => {
    expect(CANVAS_CHANNELS.strip).toBe('mv:strip')
    expect(m.on.has(CANVAS_CHANNELS.strip)).toBe(false)
    expect(bridge.strip('t1', docOf(), false)).toBe(true)
    expect(bridge.strip('t1', docOf(), true)).toBe(true)
    expect(bridge.strip('t1', docOf(), 'no' as never)).toBe(false)
    const was = docOf()
    expect(bridge.strip('t1', 'B'.repeat(22), false)).toBe(false)
    expect(bridge.strip('t2', was, false)).toBe(false)
    m.trusted = false
    expect(bridge.strip('t1', was, false)).toBe(false)
    m.trusted = true
    m.commits = 2
    m.navFns.get(7)!({ kind: 'commit', attributed: true })
    expect(bridge.strip('t1', was, false)).toBe(false)
    expect(sentStrip()).toEqual([{ doc: was, shown: false }, { doc: was, shown: true }])
  })
})
