import { describe, expect, it } from 'vitest'
import { canAutoReload, depsRebuilt, HEAL_MS, healAction, shouldArmReadyWatch, type ReadyNode } from '../src/client/shell/canvas/ready-watch.ts'

// The readiness watchdog turns a SILENT frame (slow dev server) into one automatic retry, never a
// failure. These cover the two invariants the store + FrameNode lean on: arm only for a present,
// still-loading, not-yet-retried frame; auto-reload at most once and only while still silent.

const n = (over: Partial<ReadyNode> = {}): ReadyNode => ({ status: 'loading', ...over })

describe('shouldArmReadyWatch - when the 10s watchdog may run', () => {
  it('arms for a present, still-loading, not-yet-retried frame', () => {
    expect(shouldArmReadyWatch(n(), true)).toBe(true)
  })
  it('does NOT arm once the frame is ready or errored (silence is over)', () => {
    expect(shouldArmReadyWatch(n({ status: 'ready' }), true)).toBe(false)
    expect(shouldArmReadyWatch(n({ status: 'error' }), true)).toBe(false)
  })
  it('does NOT re-arm after the one retry is spent (bounds it to a single retry)', () => {
    expect(shouldArmReadyWatch(n({ readyRetried: true }), true)).toBe(false)
  })
  it('does NOT arm for a MISSING frame - it must not burn its retry before the file arrives', () => {
    expect(shouldArmReadyWatch(n({ missing: true }), true)).toBe(false)
  })
  it('does NOT arm when the frame is absent from the manifest (no live iframe to watch)', () => {
    expect(shouldArmReadyWatch(n(), false)).toBe(false)
  })
})

describe('canAutoReload - whether a watchdog-driven reload still applies', () => {
  it('allows the automatic reload for a still-silent loading frame', () => {
    expect(canAutoReload(n())).toBe(true)
  })
  it('refuses a SECOND automatic reload once one was spent', () => {
    expect(canAutoReload(n({ readyRetried: true }))).toBe(false)
  })
  it('refuses once the frame has gone ready or error (a late resolution won the race)', () => {
    expect(canAutoReload(n({ status: 'ready' }))).toBe(false)
    expect(canAutoReload(n({ status: 'error' }))).toBe(false)
  })
})

// spec 48 G: a frame open across a dependency rebuild asks for pre-bundles that are gone - it reloads once, quietly
describe('healAction - a frame left behind by a dependency rebuild', () => {
  const FAMILY = [
    'Failed to fetch dynamically imported module: http://localhost:4805/node_modules/.vite-marver/deps/chunk-ABC123.js?v=1a2b3c4d',
    'unhandled rejection: TypeError: Failed to fetch dynamically imported module: http://localhost:4805/node_modules/.vite/deps/file-saver.js?v=9f',
    'error loading dynamically imported module: http://localhost:4805/node_modules/.vite-marver/deps/mermaid.js?v=1',
    "Cannot read properties of null (reading 'useContext')",
    "Cannot read properties of null (reading 'useState')",
    'Invalid hook call. Hooks can only be called inside of the body of a function component.',
    '504 (Outdated Optimize Dep)',
  ]
  const GENUINE = [
    'pricing is not defined',
    "Unexpected token '<'",
    'Failed to fetch dynamically imported module: http://localhost:4805/@fs/repo/design/scenes/app/home.tsx',   // a typo: Vite answers 500
    "Cannot read properties of undefined (reading 'map')",
    "Cannot read properties of undefined (reading 'useContext')",
  ]
  it('knows the family, and nothing else', () => {
    for (const m of FAMILY) expect(depsRebuilt(m), m).toBe(true)
    for (const m of GENUINE) expect(depsRebuilt(m), m).toBe(false)
  })
  it('each signature reloads once; the document it replaced says nothing more', () => {
    for (const m of FAMILY) {
      const healed = new Map<string, { at: number; boot: string }>()
      expect(healAction(healed, 'k', 'b1', m, 1000)).toBe('reload')
      expect(healAction(healed, 'k', 'b1', m, 1001)).toBe('drop')   // the same document's second word (boundary, then window)
    }
  })
  it('a second failure within 30 s shows the card; after 30 s it heals again; each frame on its own', () => {
    const healed = new Map<string, { at: number; boot: string }>()
    const m = FAMILY[0]
    expect(healAction(healed, 'k', 'b1', m, 1000)).toBe('reload')
    expect(healAction(healed, 'k', 'b2', m, 1000 + HEAL_MS - 1)).toBe('card')
    expect(healAction(healed, 'other', 'b9', m, 1000)).toBe('reload')
    expect(healAction(healed, 'k', 'b3', m, 1000 + HEAL_MS)).toBe('reload')
  })
  it('a genuine error shows the card at once', () => {
    const healed = new Map<string, { at: number; boot: string }>()
    for (const m of GENUINE) expect(healAction(healed, 'k', 'b1', m, 1000)).toBe('card')
    expect(healed.size).toBe(0)
  })
})
