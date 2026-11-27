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
        if (surface === 'play') { w.scrollBy(e.deltaX, e.deltaY); return }
        // a drawing pans (and with ⌘/Ctrl zooms) on its own wheel: the same wheel, given to its canvas
        const r = f.getBoundingClientRect()
        const target = w.document.querySelector('.excalidraw__canvas.interactive') ?? w.document.querySelector('.excalidraw')
        target?.dispatchEvent(new w.WheelEvent('wheel', { deltaX: e.deltaX, deltaY: e.deltaY, deltaMode: e.deltaMode, ctrlKey: e.ctrlKey, metaKey: e.metaKey, shiftKey: e.shiftKey,
          clientX: e.clientX - r.left, clientY: e.clientY - r.top, bubbles: true, cancelable: true }))
      } catch { /* gone */ }
    },
  }
}
