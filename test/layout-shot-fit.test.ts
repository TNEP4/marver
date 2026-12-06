import { describe, expect, it } from 'vitest'
import { fitViewport, FIT_ZOOM_MIN, SHOT_SIDE_MAX } from '../src/server/layout-shot.ts'

/** The fit shot shows the whole board (0.45 RC on the Calepin copy, 6 Dec: a four-band board was cut at the top -
 *  the canvas stops zooming out at 5%, so 1440 x 900 cannot hold it). */
describe('the fit shot viewport', () => {
  it('a board 1440 x 900 holds at 5% keeps 1440 x 900', () => {
    expect(fitViewport({ w: 20000, h: 12000 })).toBeNull()
    expect(fitViewport(null)).toBeNull()
  })
  it('a tall board grows the viewport so it fits at 5%, with a margin', () => {
    const vp = fitViewport({ w: 9000, h: 46000 })!
    expect(vp.w).toBe(1440)
    expect(vp.h).toBeGreaterThanOrEqual(46000 * FIT_ZOOM_MIN + 120)
  })
  it('the sidebar and margins count: a 26000 x 10000 board (1300 px at 5%) no longer fits 1440 across (Codex)', () => {
    const vp = fitViewport({ w: 26000, h: 10000 })!
    expect(vp.w).toBeGreaterThanOrEqual(26000 * FIT_ZOOM_MIN + 326)
  })
  it('never past the cap', () => {
    const vp = fitViewport({ w: 900000, h: 900000 })!
    expect([vp.w, vp.h]).toEqual([SHOT_SIDE_MAX, SHOT_SIDE_MAX])
  })
})
