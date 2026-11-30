import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

// Spec 41 section 2: the voice level - the ring's voice glow and the caption's bars - from the PCM the worklet posts.
//  - each signed Int16 sample is scaled by 32768 before the RMS (full scale is 0 dBFS, never +90);
//  - dBFS mapped -50 to -18, a noise gate, about 70 ms up and 400 ms down, quantised to 0-3;
//  - the step is written on `[data-jam-edge]` and `.jm-bars` only when it changes and only while the page is visible;
//  - a reset goes back to 0 and is written.

vi.mock('virtual:sh-config', () => ({ default: { viewports: {}, themes: ['light', 'dark'], noTheme: false } }))
vi.mock('virtual:sh-data', () => ({ default: null }))

/** a fake element that counts its writes */
const el = () => {
  const a: Record<string, string> = {}
  return { writes: 0, getAttribute: (k: string) => a[k] ?? null, setAttribute(k: string, v: string) { this.writes++; a[k] = v }, get voice() { return a['data-voice'] } }
}
const ring = el(), bars = el()
const doc = { cookie: '', visibilityState: 'visible', querySelector: () => null, querySelectorAll: () => [ring, bars], addEventListener: () => {}, documentElement: { classList: { toggle() {} } } }
const g = globalThis as Record<string, unknown>
g.addEventListener ??= () => {}
g.removeEventListener ??= () => {}
g.window ??= globalThis
g.document = doc
g.location ??= { origin: 'http://localhost', hash: '', pathname: '/', search: '', host: 'localhost' }

type V = typeof import('../src/client/shell/jam-voice.ts')
let v: V
beforeAll(async () => { v = await import('../src/client/shell/jam-voice.ts') })
beforeEach(() => { doc.visibilityState = 'visible'; v.resetVoiceLevel() })

/** a 100 ms chunk (1600 samples) of a sine at `amp` (0-1 of full scale) */
const sine = (amp: number, n = 1600) => { const a = new Int16Array(n); for (let i = 0; i < n; i++) a[i] = Math.round(Math.sin(i / 7) * amp * 32767); return a }
/** a chunk at a steady dBFS: a square wave at that RMS */
const at = (db: number, n = 1600) => { const x = Math.round(10 ** (db / 20) * 32768); const a = new Int16Array(n); for (let i = 0; i < n; i++) a[i] = i % 2 ? x : -x; return a }

describe('the voice level (spec 41 section 2)', () => {
  it('scales the signed Int16 samples by 32768 before the RMS: full scale is 0 dBFS, silence -Infinity', () => {
    expect(v.dbfsOf(new Int16Array(1600).fill(-32768))).toBeCloseTo(0, 5)
    expect(v.dbfsOf(new Int16Array(1600).fill(32767))).toBeCloseTo(0, 3)
    expect(v.dbfsOf(new Int16Array(1600))).toBe(-Infinity)
    expect(v.dbfsOf(new Int16Array(0))).toBe(-Infinity)
    // a full-scale sine's RMS is 1/sqrt(2): about -3 dBFS
    expect(v.dbfsOf(sine(1))).toBeCloseTo(-3.01, 1)
    expect(v.dbfsOf(at(-30))).toBeCloseTo(-30, 1)
  })

  it('maps -50 to -18 dBFS onto 0-1 and quantises it to the four steps', () => {
    // a steady level settles where the map puts it
    const settle = (db: number) => { let l = 0; for (let i = 0; i < 40; i++) l = v.levelOf(at(db), l); return l }
    expect(settle(-18)).toBeCloseTo(1, 2)
    expect(settle(-10)).toBeCloseTo(1, 2)          // clamped
    expect(settle(-34)).toBeCloseTo(0.5, 2)
    expect(v.stepOf(settle(-18))).toBe(3)
    expect(v.stepOf(settle(-34))).toBe(2)
    expect(v.stepOf(settle(-42))).toBe(1)
    expect(v.stepOf(0)).toBe(0)
    expect([0, .1, .12, .41, .42, .71, .72, 1].map(v.stepOf)).toEqual([0, 0, 1, 1, 2, 2, 3, 3])
  })

  it('a noise gate: under gateDb a chunk is silence', () => {
    let l = 0
    for (let i = 0; i < 20; i++) l = v.levelOf(at(v.VOICE.gateDb - 1), l)
    expect(l).toBe(0)
    l = 0
    for (let i = 0; i < 20; i++) l = v.levelOf(at(v.VOICE.gateDb + 1), l)
    expect(l).toBeGreaterThan(0)
  })

  it('rises quickly (about 70 ms) and falls slowly (about 400 ms)', () => {
    // one loud 100 ms chunk from silence: most of the way up
    const up = v.levelOf(at(-18), 0)
    expect(up).toBeCloseTo(1 - Math.exp(-100 / 70), 3)
    expect(v.stepOf(up)).toBe(3)
    // one silent chunk from full: a little of the way down
    const down = v.levelOf(new Int16Array(1600), 1)
    expect(down).toBeCloseTo(Math.exp(-100 / 400), 3)
    // from full to 0 takes a few hundred ms through the steps, never one jump
    let l = 1
    const steps: number[] = []
    for (let i = 0; i < 12; i++) { l = v.levelOf(new Int16Array(1600), l); steps.push(v.stepOf(l)) }
    expect(steps[0]).toBe(3)
    expect(steps).toContain(2)
    expect(steps).toContain(1)
    expect(steps.at(-1)).toBe(0)
    // a mark's short chunk moves it less than a whole one
    expect(v.levelOf(at(-18, 400), 0)).toBeLessThan(up)
  })

  it('writes the step on the ring and the bars only when it changes, and nothing while the page is hidden', () => {
    const w0 = ring.writes
    v.setVoiceLevel(2)
    expect([ring.voice, bars.voice, v.voiceStep()]).toEqual(['2', '2', 2])
    expect(ring.writes).toBe(w0 + 1)
    v.setVoiceLevel(2)
    expect(ring.writes).toBe(w0 + 1)
    // hidden: the step moves, nothing is written; shown again, paintVoice writes what it is now
    doc.visibilityState = 'hidden'
    v.setVoiceLevel(3)
    expect([ring.voice, v.voiceStep()]).toEqual(['2', 3])
    expect(ring.writes).toBe(w0 + 1)
    doc.visibilityState = 'visible'
    v.paintVoice()
    expect([ring.voice, bars.voice]).toEqual(['3', '3'])
  })

  it('a reset goes back to 0 and is written - a last loud chunk never stays lit', () => {
    v.setVoiceLevel(3)
    expect(ring.voice).toBe('3')
    v.resetVoiceLevel()
    expect([ring.voice, bars.voice, v.voiceStep()]).toEqual(['0', '0', 0])
  })
})
