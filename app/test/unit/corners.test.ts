/**
 * The window's exact corners, pure (src/main/corners.ts; spec 41 section 2, app 1.3.1): the table by macOS major, full
 * screen square, a view placed below the strip square at the top, immersive play a window like any other, an unknown
 * major nothing at all; the shape the shell's `applyCorners` accepts; the macOS major read from
 * `process.getSystemVersion()` through its seam.
 */
import { afterEach, describe, expect, it } from 'vitest'
import { CORNER_RADIUS, checkCorners, cornersFor, cornersKey, macosMajor, radiusFor, setSystemVersion } from '../../src/main/corners.ts'

afterEach(() => { setSystemVersion(null) })

describe('the table (spec 41 section 2)', () => {
  it('16 on macOS 26, 10 on macOS 12-15, nothing else', () => {
    expect(CORNER_RADIUS).toEqual({ 12: 10, 13: 10, 14: 10, 15: 10, 26: 16 })
    expect([26, 12, 13, 14, 15].map(radiusFor)).toEqual([16, 10, 10, 10, 10])
    for (const m of [null, 11, 16, 25, 27, 0, -1, 26.5, Number.NaN]) expect(radiusFor(m), String(m)).toBeNull()
    expect(Object.isFrozen(CORNER_RADIUS)).toBe(true)
    // every value is one the shell draws (0..64)
    expect(Object.values(CORNER_RADIUS).every((r) => r >= 0 && r <= 64)).toBe(true)
  })
})

describe('cornersFor', () => {
  it('a window: all four from the table', () => {
    expect(cornersFor({ macosMajor: 26, fullScreen: false, placed: false })).toEqual({ tl: 16, tr: 16, br: 16, bl: 16 })
    expect(cornersFor({ macosMajor: 15, fullScreen: false, placed: false })).toEqual({ tl: 10, tr: 10, br: 10, bl: 10 })
  })
  it('full screen: four square corners, placed or not', () => {
    for (const placed of [false, true]) {
      expect(cornersFor({ macosMajor: 26, fullScreen: true, placed })).toEqual({ tl: 0, tr: 0, br: 0, bl: 0 })
      expect(cornersFor({ macosMajor: 14, fullScreen: true, placed })).toEqual({ tl: 0, tr: 0, br: 0, bl: 0 })
    }
  })
  it('the view placed below the strip: square at the top, the table at the bottom', () => {
    expect(cornersFor({ macosMajor: 26, fullScreen: false, placed: true })).toEqual({ tl: 0, tr: 0, br: 16, bl: 16 })
    expect(cornersFor({ macosMajor: 12, fullScreen: false, placed: true })).toEqual({ tl: 0, tr: 0, br: 10, bl: 10 })
  })
  it('immersive play (Hide UI, the strip folded) is a window: the view is full height, its four corners the table\'s', () => {
    // no immersive input exists: the facts are the same as a full-height window's
    expect(cornersFor({ macosMajor: 26, fullScreen: false, placed: false })).toEqual({ tl: 16, tr: 16, br: 16, bl: 16 })
  })
  it('an unknown major: null in every state (nothing is sent; the ring stays faded)', () => {
    for (const macosMajor of [null, 11, 16, 27]) {
      for (const fullScreen of [false, true]) for (const placed of [false, true]) expect(cornersFor({ macosMajor, fullScreen, placed })).toBeNull()
    }
  })
  it('every value it gives passes checkCorners unchanged', () => {
    for (const macosMajor of [12, 13, 14, 15, 26]) for (const fullScreen of [false, true]) for (const placed of [false, true]) {
      const c = cornersFor({ macosMajor, fullScreen, placed })!
      expect(checkCorners(c)).toEqual(c)
    }
  })
})

describe('checkCorners and cornersKey', () => {
  it('the four keys, each a finite number 0..64; unknown fields stripped; anything else null', () => {
    expect(checkCorners({ tl: 0, tr: 64, br: 16.5, bl: 10, doc: 'x' })).toEqual({ tl: 0, tr: 64, br: 16.5, bl: 10 })
    for (const bad of [null, undefined, 16, 'x', [], {}, { tl: 1, tr: 1, br: 1 }, { tl: 65, tr: 1, br: 1, bl: 1 }, { tl: -1, tr: 1, br: 1, bl: 1 },
      { tl: '1', tr: 1, br: 1, bl: 1 }, { tl: Infinity, tr: 1, br: 1, bl: 1 }, { tl: Number.NaN, tr: 1, br: 1, bl: 1 }, { tl: null, tr: 1, br: 1, bl: 1 }]) {
      expect(checkCorners(bad), JSON.stringify(bad)).toBeNull()
    }
  })
  it('the key tells the four apart in order', () => {
    expect(cornersKey({ tl: 0, tr: 0, br: 16, bl: 16 })).toBe('0,0,16,16')
    expect(cornersKey({ tl: 16, tr: 16, br: 0, bl: 0 })).not.toBe(cornersKey({ tl: 0, tr: 0, br: 16, bl: 16 }))
  })
})

describe('macosMajor', () => {
  it('reads the major from the system version ("26.6.2" -> 26), null when it cannot', () => {
    const cases: [string, number | null][] = [['26.6.2', 26], ['15.7', 15], ['12', 12], [' 14.1 ', 14], ['', null], ['abc', null], ['v26.1', null]]
    for (const [v, want] of cases) { setSystemVersion(() => v); expect(macosMajor(), v).toBe(want) }
    setSystemVersion(() => { throw new Error('none') })
    expect(macosMajor()).toBeNull()
  })
  it('without a seam: Electron\'s process.getSystemVersion on macOS, nothing in plain Node', () => {
    const p = process as unknown as { getSystemVersion?: () => string }
    const had = p.getSystemVersion
    try {
      delete p.getSystemVersion
      setSystemVersion(null)
      expect(macosMajor()).toBeNull()
      p.getSystemVersion = () => '26.6.2'
      expect(macosMajor()).toBe(process.platform === 'darwin' ? 26 : null)
    } finally { if (had) p.getSystemVersion = had; else delete p.getSystemVersion }
  })
})
