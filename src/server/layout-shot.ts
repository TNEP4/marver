/**
 * `boards check --shot` (spec 45, Part 2): two pictures of a board for the orchestrating session to judge - the whole
 * board at fit, and its first three bands at about 25%. Rendered headless through the page a `perf run` loads
 * (`?mvperfrun=<id>&warm=1`), which is read-only twice over - the page refuses every write before sending it, and the
 * server refuses any that gets through (perf-run.ts) - so a shot never saves, tidies or comments.
 *
 * Once per check, one browser, one page, 1440 x 900 at scale 1 for the fit; the band shot's viewport is sized so the
 * bands fit at about a quarter of their size (capped at 8000 px a side: heavy boards are GPU-eviction territory).
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { Browser } from './cdp.ts'
import { RUN_PARAM, WARM_PARAM, type PerfRunStatus } from '../shared/perf-run.ts'
import { layoutDir } from './layout-state.ts'
import type { GeoBoard } from './board-geometry.ts'
import { effectiveFlow, layoutBoard, nodeSize, NODE_HEADER } from '../shared/board-geometry.ts'

/** The zoom the band shot aims at. */
export const BAND_ZOOM = 0.25
/** The bands it shows. */
export const BAND_COUNT = 3
/** The largest side a shot's viewport takes. */
export const SHOT_SIDE_MAX = 8000
/** The canvas's smallest zoom (Canvas.tsx `minScale`): the fit shot's viewport is grown so the whole board fits at it. */
export const FIT_ZOOM_MIN = 0.05
/** What the canvas's chrome takes from a fit, across and down (sidebar + side margins; toolbar + margins), with slack. */
export const FIT_CHROME_W = 380
export const FIT_CHROME_H = 200

export const shotsDir = (root: string) => join(layoutDir(root), 'shots')

/** The first bands of a board, as scene names: the recipe's first lanes (rows or columns), else its scene rows, else the
 *  scenes from the top of the board down. */
export function firstBands(g: Pick<GeoBoard, 'input'>, n = BAND_COUNT): string[] {
  const byId = new Map(g.input.frames.map((f) => [f.id, f]))
  const sceneOf = (id: string) => byId.get(id)?.scene ?? id.split('/')[0]
  const here = new Set(g.input.nodes.map((x) => sceneOf(x.frame)))
  const flow = effectiveFlow(g.input.layout, g.input.sceneRows) as { rows?: unknown[]; columns?: unknown[] } | undefined
  const lanes = (flow?.rows ?? flow?.columns ?? []).filter((e): e is unknown[] => Array.isArray(e))
    .map((e) => e.filter((s): s is string => typeof s === 'string' && here.has(s))).filter((e) => e.length)
  if (lanes.length) return [...new Set(lanes.slice(0, n).flat())]
  const laid = layoutBoard(g.input)
  const top = new Map<string, number>()
  for (const x of g.input.nodes) {
    const y = typeof x.y === 'number' ? x.y : laid.positions.get(x.key)?.y ?? 0
    const s = sceneOf(x.frame)
    top.set(s, Math.min(top.get(s) ?? Infinity, y))
  }
  return [...top].sort((a, b) => a[1] - b[1]).slice(0, n).map(([s]) => s)
}

/** The world box those scenes' nodes cover, where they are (else where the layout puts them). */
export function bandsBox(g: Pick<GeoBoard, 'input'>, scenes: readonly string[]): { w: number; h: number } | null {
  const byId = new Map(g.input.frames.map((f) => [f.id, f]))
  const want = new Set(scenes)
  const laid = layoutBoard(g.input)
  let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity
  for (const n of g.input.nodes) {
    const f = byId.get(n.frame)
    if (!want.has(f?.scene ?? n.frame.split('/')[0])) continue
    const p = typeof n.x === 'number' && typeof n.y === 'number' ? { x: n.x, y: n.y } : laid.positions.get(n.key)
    if (!p) continue
    const s = nodeSize(n, f, g.input.viewports, g.input.heights)
    x0 = Math.min(x0, p.x); y0 = Math.min(y0, p.y); x1 = Math.max(x1, p.x + s.w); y1 = Math.max(y1, p.y + s.h + NODE_HEADER)
  }
  return Number.isFinite(x0) ? { w: x1 - x0, h: y1 - y0 } : null
}

/** The fit shot's viewport for a board covering `whole` (world px): null when 1440 x 900 holds it at the canvas's
 *  smallest zoom, else a viewport grown to hold it there (with a margin), capped at SHOT_SIDE_MAX a side. */
export function fitViewport(whole: { w: number; h: number } | null): { w: number; h: number } | null {
  // the canvas's chrome takes room a fit leaves free: the sidebar and the fit's side margins (326 px across, Codex),
  // the toolbar and margins down - counted with some slack on both axes
  const fits = (box: { w: number; h: number }, w: number, h: number) => box.w * FIT_ZOOM_MIN <= w - FIT_CHROME_W && box.h * FIT_ZOOM_MIN <= h - FIT_CHROME_H
  if (!whole || fits(whole, 1440, 900)) return null
  const side = (v: number, chrome: number, min: number) => Math.max(min, Math.min(SHOT_SIDE_MAX, Math.round(v * FIT_ZOOM_MIN * 1.1 + chrome)))
  return { w: side(whole.w, FIT_CHROME_W, 1440), h: side(whole.h, FIT_CHROME_H, 900) }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, Math.round(v)))

/** Take both shots. `origin`: the dev server's (`http://localhost:<port>/`). Returns the PNG paths, or why not. */
export async function boardShots(root: string, board: string, origin: string, g: Pick<GeoBoard, 'input'>): Promise<{ paths: string[] } | { error: string }> {
  let b: Browser | null = null
  try {
    b = await Browser.launch('mv-shot-')
    const br = b
    const { browserContextId } = await br.send('Target.createBrowserContext', { disposeOnDetach: true })
    const { targetId } = await br.send('Target.createTarget', { url: 'about:blank', browserContextId, width: 1440, height: 900 })
    const { sessionId } = await br.send('Target.attachToTarget', { targetId, flatten: true })
    const send = (m: string, p: Record<string, unknown> = {}) => br.send(m, p, sessionId)
    const evalue = async <T>(expression: string, awaitPromise = false): Promise<T | undefined> => {
      const r = await send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise })
      return r?.exceptionDetails ? undefined : r?.result?.value as T
    }
    await send('Page.enable'); await send('Runtime.enable')
    const metrics = (width: number, height: number) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false })
    await metrics(1440, 900)
    const id = randomBytes(8).toString('hex')
    const url = `${origin.replace(/\/+$/, '')}/?${RUN_PARAM}=${id}&${WARM_PARAM}=1#/b/${encodeURIComponent(board)}`
    await send('Page.navigate', { url })
    const status = () => evalue<PerfRunStatus>('window.__mvPerfRun ? window.__mvPerfRun.status() : null')
    // the board loaded (settled, or cut), 45 s at most
    for (const by = Date.now() + 45_000; Date.now() < by; await sleep(250)) {
      const s = await status()
      if (s?.load && (s.load.state === 'settled' || s.load.state === 'cut')) break
    }
    /** the camera still and the pictures baked, `ms` at most */
    const rest = async (ms: number) => {
      let still = 0
      for (const by = Date.now() + ms; Date.now() < by; await sleep(150)) {
        const s = await status()
        if (s && !s.moving && s.bakeIdle) { if (++still >= 3) return } else still = 0
      }
    }
    const shoot = async (name: string) => {
      const r = await send('Page.captureScreenshot', { format: 'png' })
      const file = join(shotsDir(root), `${board}-${name}.png`)
      mkdirSync(shotsDir(root), { recursive: true })
      writeFileSync(file, Buffer.from(String(r.data), 'base64'))
      return file
    }
    const paths: string[] = []
    // the whole board must fit: the canvas zooms out to 5% at most (Canvas.tsx minScale), so a board taller or wider
    // than 1440 x 900 at 5% (a deck of four bands, the Calepin RC 6 Dec) is cut at fit - the viewport grows to hold it
    const byId = new Map(g.input.frames.map((f) => [f.id, f]))
    const all = [...new Set(g.input.nodes.map((n) => byId.get(n.frame)?.scene ?? n.frame.split('/')[0]))]
    const whole = all.length ? bandsBox(g, all) : null
    const vp = fitViewport(whole)
    if (vp) { await metrics(vp.w, vp.h); await sleep(200) }
    await evalue('window.__mvPerfRun ? window.__mvPerfRun.fit() : false', true)
    await rest(15_000)
    paths.push(await shoot('fit'))
    // the first bands at about 25%: a viewport that holds them at that zoom, the camera fitted to their scenes
    const scenes = firstBands(g)
    const box = scenes.length ? bandsBox(g, scenes) : null
    if (box) {
      await metrics(clamp(box.w * BAND_ZOOM * 1.1 + 120, 640, SHOT_SIDE_MAX), clamp(box.h * BAND_ZOOM * 1.1 + 120, 400, SHOT_SIDE_MAX))
      await sleep(200)
      await evalue(`window.__mvShow ? window.__mvShow.showTarget(${JSON.stringify({ board, s: scenes })}, 'app') : null`, true)
      await rest(15_000)
      // the show selects what it frames: Escape clears the selection (and its device bar), the camera stays
      for (const type of ['keyDown', 'keyUp']) await send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
      await rest(3_000)
      paths.push(await shoot('bands'))
    }
    return { paths }
  } catch (e) {
    return { error: (e as Error).message }
  } finally {
    await b?.close().catch(() => {})
  }
}
