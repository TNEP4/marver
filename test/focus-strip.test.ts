import { describe, expect, it } from 'vitest'
import { bottomFit, longStrip, shownTiles, STRIP, stripScroll, stripTiles, stripView, tileCentre, tileOf } from '../src/client/shell/focus-strip.ts'

/** Spec 41's focus review filmstrip (package C): the window maths - which tiles show, the masks, the active one centred,
 *  and what gives way in a narrow window. */
describe('the focus review filmstrip (spec 41)', () => {
  const desk = (n: number) => Array.from({ length: n }, () => tileOf(1.6))

  it('a desktop frame is a 64 x 40 tile, a phone 26 x 56; beside phones the answer tile is 40 x 56', () => {
    expect(tileOf(1280 / 800)).toEqual({ w: 64, h: 40 })
    expect(tileOf(390 / 844)).toEqual({ w: 26, h: 56 })
    expect(tileOf(undefined)).toEqual({ w: 64, h: 40 })
    expect(stripTiles([tileOf(0.46), tileOf(0.46)], true).tiles[0]).toEqual({ w: 40, h: 56 })
    expect(stripTiles(desk(2), true).tiles[0]).toEqual({ w: 64, h: 40 })
  })

  it('the strip is its tiles, 6 px apart, plus the raised tile\'s 5 px each side; no answer tile without page 0', () => {
    expect(stripTiles(desk(7), true)).toEqual({ tiles: desk(8), width: 8 * 64 + 7 * 6 + 10 })
    expect(stripTiles(desk(1), false).width).toBe(64 + 10)
    expect(stripTiles([], false).width).toBe(0)
  })

  it('more than nine frames is a long strip: its view is nine tiles wide', () => {
    expect(longStrip(9)).toBe(false)
    expect(longStrip(10)).toBe(true)
    expect(stripView()).toBe(9 * 64 + 8 * 6 + 10)
  })

  it('a long strip scrolls the active tile to the middle of its view, never past either end', () => {
    const { tiles, width } = stripTiles(desk(15), true)
    const view = stripView()
    // the first tiles: no scroll (the start stops it)
    expect(stripScroll(tileCentre(tiles, 0), view, width)).toBe(0)
    expect(stripScroll(tileCentre(tiles, 3), view, width)).toBe(0)
    // the middle: the active tile's centre at the view's centre
    for (const a of [7, 8, 9, 10]) {
      const sc = stripScroll(tileCentre(tiles, a), view, width)
      expect(tileCentre(tiles, a) - sc).toBeCloseTo(view / 2, 5)
    }
    // the last: the end stops it, the last tile whole
    const end = stripScroll(tileCentre(tiles, 15), view, width)
    expect(end).toBe(width - view)
  })

  it('about nine tiles show whole at any scroll; the active one always among them', () => {
    const { tiles, width } = stripTiles(desk(15), true)
    const view = stripView()
    for (let a = 0; a < tiles.length; a++) {
      const sc = stripScroll(tileCentre(tiles, a), view, width)
      const [first, last] = shownTiles(tiles, a, sc, view)
      expect(last - first + 1, `active ${a}`).toBeGreaterThanOrEqual(8)
      expect(last - first + 1, `active ${a}`).toBeLessThanOrEqual(9)
      expect(a).toBeGreaterThanOrEqual(first)
      expect(a).toBeLessThanOrEqual(last)
    }
  })

  it('a short strip shows whole and never scrolls', () => {
    const { tiles, width } = stripTiles(desk(5), true)
    expect(stripScroll(tileCentre(tiles, 5), width, width)).toBe(0)
    expect(shownTiles(tiles, 5, 0, width)).toEqual([0, 5])
  })

  it('the bottom row: everything at 1280; the ghosts drop their labels first; under 720 px the count button alone; one page, no strip', () => {
    const strip = stripTiles(desk(7), true).width   // 568
    const pill = 560
    expect(bottomFit({ width: 1280, pages: 8, frames: 7, strip, pill })).toEqual({ strip: 'film', count: false, glyphs: false })
    // 568 + 560 + 48 = 1176 > 1000 - 48
    expect(bottomFit({ width: 1000, pages: 8, frames: 7, strip, pill })).toEqual({ strip: 'film', count: false, glyphs: true })
    expect(bottomFit({ width: 719, pages: 8, frames: 7, strip, pill })).toEqual({ strip: 'count', count: true, glyphs: true })
    expect(bottomFit({ width: 719, pages: 8, frames: 7, strip, pill: 300 })).toEqual({ strip: 'count', count: true, glyphs: false })
    expect(bottomFit({ width: 1280, pages: 1, frames: 1, strip: 74, pill })).toEqual({ strip: 'none', count: false, glyphs: false })
    // a long strip: nine tiles' view and the count after it
    const long = bottomFit({ width: 1728, pages: 16, frames: 15, strip: 9999, pill })
    expect(long).toEqual({ strip: 'film', count: true, glyphs: false })
    expect(bottomFit({ width: 1280, pages: 16, frames: 15, strip: 9999, pill }).glyphs).toBe(stripView() + STRIP.gap + STRIP.count + pill + 48 > 1280 - 48)
  })

  it('between 720 and 1100 px, a strip that leaves the compact pill no room gives way to the count button (Codex P2)', () => {
    const pill = 560, compact = 300
    // fifteen frames at 800: the long strip's view and count (718) + the compact pill + 48 > 752 - the count alone
    // (78 + 560 + 48 = 686 fits: the count keeps the labels)
    expect(bottomFit({ width: 800, pages: 16, frames: 15, strip: 9999, pill, compact })).toEqual({ strip: 'count', count: true, glyphs: false })
    for (let w = 720; w <= 1100; w += 20) {
      const f = bottomFit({ width: w, pages: 16, frames: 15, strip: 9999, pill, compact })
      const used = (f.strip === 'film' ? stripView() + STRIP.gap + STRIP.count : STRIP.count) + (f.glyphs ? compact : pill) + (f.strip === 'film' ? STRIP.between : 0)
      if (f.strip === 'film') expect(used, `width ${w}`).toBeLessThanOrEqual(w - 2 * STRIP.edge)
    }
    // seven frames at 1000: labels go, the strip stays (568 + 300 + 48 = 916 <= 952)
    const strip = stripTiles(desk(7), true).width
    expect(bottomFit({ width: 1000, pages: 8, frames: 7, strip, pill, compact })).toEqual({ strip: 'film', count: false, glyphs: true })
    // and at 900 even the compact pill leaves no room (916 > 852): the count
    expect(bottomFit({ width: 900, pages: 8, frames: 7, strip, pill, compact }).strip).toBe('count')
  })
})
