import { describe, expect, it, vi } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { keepVersion } from '../src/server/versions.ts'

/**
 * Versions kept by Marver (0.44) as the page sees them: an archive board written before the manifest has the version's
 * frames (R11), and a capture begun in a drawing's play (Codex r1 #2) - the shell's own store and recorder, in node.
 */

vi.mock('virtual:sh-config', () => ({ default: { viewports: { desktop: { width: 1440, height: 900 } }, themes: ['light', 'dark'], noTheme: false } }))
vi.mock('virtual:sh-data', () => ({ default: null }))
const g = globalThis as Record<string, unknown>
g.addEventListener ??= () => {}
g.removeEventListener ??= () => {}
g.window ??= globalThis
g.document ??= { cookie: '', querySelector: () => null, addEventListener: () => {}, visibilityState: 'visible' }
g.location ??= { origin: 'http://localhost', hash: '', pathname: '/', search: '' }
g.CSS ??= { escape: (x: string) => x }

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, headers: new Map(), json: async () => body, text: async () => JSON.stringify(body) })

describe('versions in the page', () => {
  it('R11: the archive board updated before the manifest has the new frames - it loads without an error, its nodes wait, and show once the manifest has them', async () => {
    // the band as Marver writes it
    const root = mkdtempSync(join(tmpdir(), 'mv-versions-page-'))
    const put = (rel: string, body: string) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), body) }
    put('design/scenes/demo/a.tsx', `export const meta = { title: 'Cart' }\nexport default () => <main>Cart</main>\n`)
    put('design/scenes/demo/b.tsx', `export const meta = { title: 'Pay' }\nexport default () => <main>Pay</main>\n`)
    expect(await keepVersion(root, 'demo')).toMatchObject({ n: 1, how: 'took' })
    const board = JSON.parse(readFileSync(join(root, 'design/boards/archive.json'), 'utf8'))
    rmSync(root, { recursive: true, force: true })
    expect(board.nodes).toEqual([{ frame: 'demo-v1/a' }, { frame: 'demo-v1/b' }])

    vi.useFakeTimers()   // the board's autosave and the reflow never run
    try {
      const frame = (id: string) => ({ id, file: `design/scenes/${id}.tsx`, kind: 'tsx' as const, scene: id.split('/')[0] })
      // the manifest as the watcher has it still: the live scene only
      const stale = { frames: [frame('demo/a'), frame('demo/b')], scenes: [{ name: 'demo', frames: 2 }] }
      g.fetch = async (url: string) => {
        if (url.includes('manifest.json')) return json(stale)
        if (url.includes('/api/boards/archive')) return json({ board, sha256: 'h1' })
        return json({}, 404)
      }
      const { useStore } = await import('../src/client/shell/store.ts')
      useStore.setState({ board: 'archive', boardAuto: false, viewTheme: 'light', toasts: [] })
      const loading = useStore.getState().boot()
      await vi.runAllTimersAsync()
      expect(await loading).toBe(true)
      const s = useStore.getState()
      expect(s.toasts.map((t: { text?: string } | string) => (typeof t === 'string' ? t : t.text))).not.toContainEqual(expect.stringMatching(/failed to load/))
      expect(s.nodes.map((n) => [n.frame, !!n.missing])).toEqual([['demo-v1/a', true], ['demo-v1/b', true]])
      // the watcher catches up: the version's frames arrive
      s.applyManifest({ frames: [...stale.frames, frame('demo-v1/a'), frame('demo-v1/b')], scenes: [{ name: 'demo', frames: 2 }, { name: 'demo-v1', frames: 2 }] })
      const after = useStore.getState().nodes
      expect(after.map((n) => [n.frame, !!n.missing])).toEqual([['demo-v1/a', false], ['demo-v1/b', false]])
      expect(after.every((n) => n.status === 'loading')).toBe(true)   // mounted fresh: they show as they load
      expect(new Set(after.map((n) => `${n.x},${n.y}`)).size).toBe(2)   // side by side, never one on the other
    } finally { vi.useRealTimers() }
  })

  it('r1 #2: S in a drawing\'s play with two other drawings selected on the canvas - no start selection; the capture is about the drawing playing', async () => {
    vi.useFakeTimers()
    try {
      g.fetch = async () => json({})
      const { useStore } = await import('../src/client/shell/store.ts')
      const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
      const { useDrawPlay } = await import('../src/client/shell/draw/play-state.ts')
      const { touchedFrames } = await import('../src/shared/capture-frames.ts')
      const drawing = (id: string) => ({ id, file: `design/scenes/${id}.excalidraw`, kind: 'excalidraw' as const, scene: 'sk' })
      useStore.setState({ board: 'home', boardAuto: false, viewTheme: 'light', play: null, manifest: { frames: [drawing('sk/a'), drawing('sk/b'), drawing('sk/c')], scenes: [{ name: 'sk', frames: 3 }] },
        nodes: ['a', 'b', 'c'].map((k, i) => ({ key: k, frame: `sk/${k}`, x: i * 500, y: 0, w: 400, h: 300, theme: 'light', status: 'ready' as const })),
        selection: ['b', 'c'] })
      useDrawPlay.getState().open('sk/a', 'a')
      useJamCapture.getState().start()
      const id = useJamCapture.getState().current!
      const steps = useJamCapture.getState().caps[id].steps
      expect(steps.filter((x) => x.event === 'select')).toEqual([])
      expect(steps.find((x) => x.event === 'view')).toMatchObject({ start: true, view: { frames: ['sk/a'], mode: 'play' } })
      // words only: the drawing playing is what it is about
      expect(touchedFrames([...steps, { at: steps[0].at + 1, event: 'words', text: 'make this box bigger' }] as never, undefined, true)).toEqual(['sk/a'])
      useJamCapture.getState().drop()
      useDrawPlay.getState().close()
    } finally { vi.useRealTimers() }
  })
})
