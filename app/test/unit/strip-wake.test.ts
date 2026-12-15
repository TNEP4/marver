/** Waking the tab strip (spec 48 part D2): strip-wake.ts with a fake clock - the zone, the rest, the leave, the holds. */
import { describe, expect, it } from 'vitest'
import { ASLEEP, HELD, stepWake, WAKE, type WakeInput, type WakeMode, type WakeState } from '../../src/main/strip-wake.ts'

/** a run of readings every `pollMs`, from `t0`, each at the point `at(t)` gives: the state after each */
function run(mode: WakeMode, at: (t: number) => { x: number; y: number; held?: boolean }, ms: number, from: WakeState = ASLEEP, t0 = 1000): WakeState[] {
  const out: WakeState[] = []
  let s = from
  for (let t = t0; t <= t0 + ms; t += WAKE.pollMs) {
    const p = at(t)
    const i: WakeInput = { now: t, mode, x: p.x, y: p.y, w: 1280, held: !!p.held }
    s = stepWake(s, i)
    out.push(s)
  }
  return out
}
const firstShown = (xs: WakeState[]) => xs.findIndex((x) => x.shown !== null)

describe('the zone and the rest', () => {
  it('hover: the pointer resting within 8 px of the top reveals the strip after 120 ms, not before', () => {
    const xs = run('hover', () => ({ x: 600, y: 3 }), 400)
    expect(firstShown(xs) * WAKE.pollMs).toBeGreaterThanOrEqual(WAKE.restMs)
    expect(firstShown(xs) * WAKE.pollMs).toBeLessThan(WAKE.restMs + WAKE.pollMs)
    expect(xs.at(-1)!.shown).toBe('strip')
  })

  it('passing through the edge does not: leaving the zone before 120 ms starts the rest again', () => {
    const xs = run('hover', (t) => ({ x: 600, y: (t - 1000) % 200 < 100 ? 2 : 30 }), 1000)
    expect(firstShown(xs)).toBe(-1)
    expect(run('hover', () => ({ x: 600, y: WAKE.edge }), 500).every((x) => x.shown === null)).toBe(true)   // 8 px down is out
    expect(run('hover', () => ({ x: 600, y: -1 }), 500).every((x) => x.shown === null)).toBe(true)         // above the window
    expect(run('hover', () => ({ x: 1280, y: 2 }), 500).every((x) => x.shown === null)).toBe(true)        // right of it
  })

  it('never: only the top-left corner wakes, and it reveals the lights alone', () => {
    expect(run('never', () => ({ x: 600, y: 2 }), 500).every((x) => x.shown === null)).toBe(true)
    expect(run('never', () => ({ x: 30, y: 2 }), 500).at(-1)!.shown).toBe('lights')
  })

  it('off (hideUi with the UI hidden): nothing at the edge wakes it', () => {
    expect(run('off', () => ({ x: 30, y: 2 }), 1000).every((x) => x.shown === null)).toBe(true)
  })
})

describe('staying and leaving', () => {
  const awake = run('hover', () => ({ x: 600, y: 2 }), 300).at(-1)!

  it('stays while the pointer is within the strip and 8 px under it; goes 500 ms after it left, not before', () => {
    expect(run('hover', () => ({ x: 900, y: 44 + WAKE.edge - 1 }), 3000, awake).every((x) => x.shown === 'strip')).toBe(true)
    const xs = run('hover', () => ({ x: 900, y: 300 }), 1000, awake)
    const gone = xs.findIndex((x) => x.shown === null)
    expect(gone * WAKE.pollMs).toBeGreaterThanOrEqual(WAKE.linger)
    expect(gone * WAKE.pollMs).toBeLessThan(WAKE.linger + WAKE.pollMs)
  })

  it('coming back before 500 ms keeps it, and the next leave counts from then', () => {
    const xs = run('hover', (t) => ({ x: 900, y: t - 1000 < 300 ? 300 : t - 1000 < 400 ? 20 : 300 }), 1100, awake)
    const gone = xs.findIndex((x) => x.shown === null)
    expect(gone * WAKE.pollMs).toBeGreaterThanOrEqual(400 + WAKE.linger)
  })

  it("the corner's lights stay while the pointer is near them and go after it leaves", () => {
    const lights = run('never', () => ({ x: 20, y: 2 }), 300).at(-1)!
    expect(run('never', () => ({ x: 70, y: 40 }), 2000, lights).every((x) => x.shown === 'lights')).toBe(true)
    expect(run('never', () => ({ x: 400, y: 10 }), 1000, lights).at(-1)!.shown).toBe(null)
  })
})

describe('the holds: its menu open, or the keyboard in it (F6)', () => {
  it('held reveals the strip in every mode at once, and keeps it wherever the pointer is', () => {
    for (const mode of ['hover', 'never', 'off'] as const) {
      const xs = run(mode, () => ({ x: 900, y: 600, held: true }), 2000)
      expect(xs.every((x) => x.shown === 'strip')).toBe(true)
    }
  })

  it('let go, it goes 500 ms later unless the pointer is in it', () => {
    const xs = run('off', () => ({ x: 900, y: 600 }), 1000, HELD)
    const gone = xs.findIndex((x) => x.shown === null)
    expect(gone * WAKE.pollMs).toBeGreaterThanOrEqual(WAKE.linger)
    expect(run('never', () => ({ x: 900, y: 20 }), 2000, HELD).every((x) => x.shown === 'strip')).toBe(true)
  })
})
