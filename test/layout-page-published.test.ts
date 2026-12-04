import { describe, expect, it, vi } from 'vitest'

/**
 * Spec 45 P5 on a published canvas: Live Jam's layout rules are off there whatever the config says - a drag sets
 * nothing, a note reflow still makes room on a dragged recipe board, a reload does not anchor, and no note height is
 * sent. The shell's own store in node, its bundle inlined (virtual:sh-data).
 */

vi.mock('virtual:sh-config', () => ({ default: { viewports: { mobile: { width: 390, height: 844 } }, themes: ['light', 'dark'], noTheme: false, jam: { chime: true, capture: 'confirm', layout: true } } }))
vi.mock('virtual:sh-data', () => {
  const frame = (id: string, extra: Record<string, unknown> = {}) => ({ id, file: `design/scenes/${id}.tsx`, kind: 'tsx', scene: 'd', viewport: 'mobile', ...extra })
  return {
    default: {
      manifest: { frames: [frame('d/01'), frame('d/02', { note: 'why 02' })], scenes: [{ name: 'd', frames: 2 }] },
      boards: { deck: { version: 1, name: 'deck', auto: false, layout: { rows: [['d']] }, nodes: [{ key: 'a', frame: 'd/01', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'd/02', x: 3000, y: 0, w: 390, h: 844 }] } },
      names: ['deck'], default: 'deck',
    },
  }
})
const g = globalThis as Record<string, unknown>
g.addEventListener ??= () => {}
g.removeEventListener ??= () => {}
g.window ??= globalThis
g.document ??= { cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, visibilityState: 'visible' }
g.location ??= { origin: 'http://localhost', hash: '', pathname: '/', search: '' }
g.sessionStorage ??= { getItem: () => null, setItem: () => {} }
const requests: string[] = []
g.fetch = async (url: string) => { requests.push(String(url)); return new Response('{}', { status: 200 }) }

describe('P5 a published canvas', () => {
  it('layoutOn() is false: a drag sets nothing, a note reflow runs on a dragged recipe board, a reload does not anchor, no note height is sent', async () => {
    vi.useFakeTimers()
    try {
      const { useStore, layoutOn, PUBLISHED } = await import('../src/client/shell/store.ts')
      const { canvasCtl } = await import('../src/client/shell/canvas/ctl.ts')
      expect(PUBLISHED).toBe(true)
      expect(layoutOn()).toBe(false)
      let held = 0
      canvasCtl.holdView = () => { held++ }
      const st = () => useStore.getState()
      expect(await st().boot()).toBe(true)
      expect(st().nodes.map((n) => n.key)).toEqual(['a', 'b'])
      st().moveNode('a', 2800, 0)   // into 02's note room
      expect(st().arranged).toBe(false)
      expect(st().toasts.some((t) => t.text.startsWith('You moved a frame'))).toBe(false)
      st().noteMeasured('b', 2000)
      await vi.advanceTimersByTimeAsync(3000)
      expect(st().nodes.find((n) => n.key === 'a')!.x).not.toBe(2800)
      held = 0   // (the reflow itself holds the view, as it always has)
      await st().boot(undefined, 'disk')
      expect(held).toBe(0)
      expect(requests.filter((u) => u.includes('note-heights'))).toEqual([])
    } finally { vi.useRealTimers() }
  })
})
