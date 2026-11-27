/**
 * Where the laser's layer lives (spec 40 10.3), one host per surface: the canvas (world coordinates from the live
 * camera, `canvasCtl.transform()`, never a stored scale that lags a gesture), play's stage and a drawing opened in play
 * (the layer's own px). Each says which frame instance is under a point - the node rects on the canvas, the one iframe
 * elsewhere - so a capture knows the frame you are over while the frame itself sees nothing (10.4).
 */
import { canvasCtl } from './canvas/ctl.ts'
import { useStore } from './store.ts'
import { pointerOver } from './jam-capture.ts'
import type { LaserInstance, LayerHost } from './laser-layer.ts'
import type { LaserSurface } from './laser-strokes.ts'

const inside = (r: DOMRect, x: number, y: number) => x >= r.left && x < r.right && y >= r.top && y < r.bottom

/** The canvas: the topmost live node under the point (a raised node - a card's host, the selection - wins). */
export function canvasInstanceAt(cx: number, cy: number): LaserInstance | null {
  let best: LaserInstance | null = null, bestZ = -Infinity
  for (const n of document.querySelectorAll<HTMLElement>('#sh-world .sh-node[data-node]')) {
    const f = n.querySelector<HTMLIFrameElement>('iframe.sh-live')
    if (!f || !inside(f.getBoundingClientRect(), cx, cy)) continue
    const z = Number.parseInt(getComputedStyle(n).zIndex, 10) || 0
    if (z < bestZ) continue
    const key = n.dataset.node!
    const frame = useStore.getState().nodes.find((x) => x.key === key)?.frame
    if (!frame) continue
    best = { key, frame, iframe: f }
    bestZ = z
  }
  return best
}

export const canvasHost: LayerHost = {
  surface: 'canvas',
  toWorld(cx, cy, r) {
    const t = canvasCtl.transform() ?? { x: 0, y: 0, s: 1 }
    return [(cx - r.left - t.x) / t.s, (cy - r.top - t.y) / t.s]
  },
  toScreen(x, y) {
    const t = canvasCtl.transform() ?? { x: 0, y: 0, s: 1 }
    return [x * t.s + t.x, y * t.s + t.y]
  },
  zoom: () => canvasCtl.transform()?.s ?? 1,
  instanceAt: canvasInstanceAt,
  over: (key) => pointerOver(key),
  // the canvas's comment controls - pins, the column's stack, an open card or a draft's composer - live in the world,
  // under the layer: they keep the pointer with the laser on (play's sit above its layer already)
  through: '.cm-pin, .cm-stack, .cm-card',
}

/** Play's stage ('stage') or a drawing in play ('draw-play'): one iframe, the layer's own px. */
export function frameHost(surface: Exclude<LaserSurface, 'canvas'>, iframe: () => HTMLIFrameElement | null, frame: () => string | null | undefined): LayerHost {
  const key = surface === 'play' ? 'stage' : 'draw-play'
  return {
    surface,
    toWorld: (cx, cy, r) => [cx - r.left, cy - r.top],
    toScreen: (x, y) => [x, y],
    zoom: () => 1,
    instanceAt(cx, cy) {
      const f = iframe(), id = frame()
      return f && id && inside(f.getBoundingClientRect(), cx, cy) ? { key, frame: id, iframe: f } : null
    },
    wheel(e) {
      const f = iframe()
      const w = f?.contentWindow as (Window & typeof globalThis) | null | undefined
      if (!f || !w) return
      e.preventDefault()
      try {
        if (surface === 'play') {
          // the wheel the frame would have had: the scrollable element under the pointer first (a panel, a list), then
          // its ancestors, then the page - never the page alone (it left every nested scroller dead with the laser on)
          const r = f.getBoundingClientRect()
          const k = f.offsetWidth > 0 ? r.width / f.offsetWidth : 1
          const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? w.innerHeight : 1
          wheelScroll(w, (e.clientX - r.left) / k, (e.clientY - r.top) / k, e.deltaX * unit, e.deltaY * unit)
          return
        }
        // a drawing pans (and with ⌘/Ctrl zooms) on its own wheel: the same wheel, given to its canvas
        const r = f.getBoundingClientRect()
        const target = w.document.querySelector('.excalidraw__canvas.interactive') ?? w.document.querySelector('.excalidraw')
        target?.dispatchEvent(new w.WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
          clientX: e.clientX - r.left, clientY: e.clientY - r.top, bubbles: true, cancelable: true }))
      } catch { /* gone */ }
    },
  }
}

const SCROLLS = /^(auto|scroll|overlay)$/
/** A wheel's delta given to a document at a point (its own CSS px), as the browser chains one: the innermost scrollable
 *  element under the point takes what it can, each ancestor the rest, then the page. Instant, so what each one took is
 *  known at once (a `scroll-behavior: smooth` page would otherwise pass the whole delta on). */
export function wheelScroll(w: Window & typeof globalThis, x: number, y: number, dx: number, dy: number): void {
  const doc = w.document
  const page = doc.scrollingElement ?? doc.documentElement
  let el: Element | null = doc.elementFromPoint(x, y)
  while (el && el !== page && el !== doc.body && el !== doc.documentElement && (dx || dy)) {
    const st = w.getComputedStyle(el)
    const sx = dx && SCROLLS.test(st.overflowX) && el.scrollWidth > el.clientWidth
    const sy = dy && SCROLLS.test(st.overflowY) && el.scrollHeight > el.clientHeight
    if (sx || sy) {
      const l = el.scrollLeft, t = el.scrollTop
      el.scrollBy({ left: sx ? dx : 0, top: sy ? dy : 0, behavior: 'instant' as ScrollBehavior })
      if (sx) dx -= el.scrollLeft - l
      if (sy) dy -= el.scrollTop - t
      if (Math.abs(dx) < 0.5) dx = 0
      if (Math.abs(dy) < 0.5) dy = 0
    }
    el = el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null)
  }
  if (dx || dy) w.scrollBy({ left: dx, top: dy, behavior: 'instant' as ScrollBehavior })
}
