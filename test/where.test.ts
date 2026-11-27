/**
 * Spec 40 10.5 - where a pointer is: world px from the live camera, the words for the frames around a point, and the
 * addresses a Target click copies (the empty canvas, a frame's element with its frame-local point, a drawing's element).
 */
import { describe, expect, it } from 'vitest'
import { canvasAddress, canvasCard, drawWords, frameAddress, relationTo, worldAt } from '../src/shared/where.ts'

// lane 1 of the checkout board: 02-cart ends at x 2720, 03-pay starts at 2880 (the board's frames 03 and 03b)
const LANE = [
  { id: 'checkout/01-plans', x: 0, y: 0, w: 1280, h: 800 },
  { id: 'checkout/02-cart', x: 1440, y: 0, w: 1280, h: 800 },
  { id: 'checkout/03-pay', x: 2880, y: 0, w: 1280, h: 800 },
  { id: 'checkout/04-done', x: 0, y: 1200, w: 1280, h: 800 },
]

describe('where.ts (spec 40 10.5)', () => {
  it('world px from a client point: the canvas element\'s offset, then the camera; nothing without a camera', () => {
    expect(worldAt({ x: 300 + 2800 * 0.3, y: 150 + 120 * 0.3 }, { x: 300, y: 150, s: 0.3 })).toEqual({ x: expect.closeTo(2800, 6), y: expect.closeTo(120, 6) })
    expect(worldAt({ x: 110, y: 60 }, { x: 0, y: 0, s: 2 }, { left: 10, top: 20 })).toEqual({ x: 50, y: 20 })
    expect(worldAt({ x: 1, y: 1 }, null)).toBeNull()
    expect(worldAt({ x: 1, y: 1 }, { x: 0, y: 0, s: 0 })).toBeNull()
  })

  it('the frames around a point: between two in a lane\'s gap, beside the nearest otherwise, on one inside it', () => {
    expect(relationTo({ x: 2800, y: 120 }, LANE)).toBe('between checkout/02-cart and checkout/03-pay')
    // a column's gap reads the same, top to bottom
    expect(relationTo({ x: 600, y: 1000 }, LANE)).toBe('between checkout/01-plans and checkout/04-done')
    // beside the lane's last frame: along the axis it is furthest out on, from that frame's edge
    expect(relationTo({ x: 4280, y: 300 }, LANE)).toBe('120 right of checkout/03-pay')
    expect(relationTo({ x: -200, y: 300 }, LANE)).toBe('200 left of checkout/01-plans')
    expect(relationTo({ x: 3000, y: 1100 }, LANE)).toBe('300 below checkout/03-pay')
    expect(relationTo({ x: 1500, y: -90 }, LANE)).toBe('90 above checkout/02-cart')
    expect(relationTo({ x: 100, y: 100 }, LANE)).toBe('on checkout/01-plans')
    expect(relationTo({ x: 0, y: 0 }, [])).toBeNull()
  })

  it('the empty canvas: the card reads only the coordinates; the copy carries the neighbours for the agent', () => {
    expect(canvasCard({ x: 2800.4, y: 119.6 })).toBe('x 2800 · y 120')
    expect(canvasAddress('checkout', { x: 2800.4, y: 119.6 }, 'between checkout/02-cart and checkout/03-pay'))
      .toBe('[checkout] canvas (2800, 120) · between checkout/02-cart and checkout/03-pay')
    expect(canvasAddress('empty', { x: -3, y: 0 }, null)).toBe('[empty] canvas (-3, 0)')
  })

  it('a frame\'s element: [board ▸ scene], the file, the css path and source line, then the frame-local point (document px)', () => {
    const f = { scene: 'checkout', file: 'checkout/03-pay.tsx' }
    expect(frameAddress('checkout', f, { path: 'main > button', source: 'checkout/03-pay.tsx:42:7', at: { vx: 412, vy: 258, dx: 412, dy: 658 } }))
      .toBe('[checkout ▸ checkout]  checkout/03-pay.tsx · main > button (checkout/03-pay.tsx:42:7) · 412, 658')
    // a frame built before spec 40 sends no point: the address it always had
    expect(frameAddress('checkout', { file: 'x.tsx' }, { path: 'div', source: null })).toBe('[checkout ▸ (root)]  x.tsx · div')
  })

  it('a drawing\'s element: its type, label and id (straight into npx marver draw set|move|rm), then its scene point; the paper by its point', () => {
    const f = { scene: 'sketches', file: 'checkout-flow.excalidraw' }
    expect(frameAddress('checkout', f, { draw: { id: 'rect-login', type: 'rectangle', label: 'Login', x: 430.2, y: 330 } }))
      .toBe('[checkout ▸ sketches]  checkout-flow.excalidraw · rectangle "Login" (el rect-login) · 430, 330')
    expect(frameAddress('checkout', f, { draw: { type: 'paper', x: 640, y: 300 } })).toBe('[checkout ▸ sketches]  checkout-flow.excalidraw · paper · 640, 300')
    expect(drawWords({ id: 'a1', type: 'arrow' })).toBe('arrow (el a1)')
    // what the frame posts is never trusted to be text: newlines flattened, long words capped
    expect(drawWords({ id: 'r', type: 'text', label: 'two\nlines' })).toBe('text "two lines" (el r)')
  })
})
