/**
 * Stroke pictures (spec 40 5b, 10.14): while a capture records, the end of each laser stroke asks for a picture of the
 * frame it crossed with the stroke drawn on it - the red runs as they were drawn, a dot where the stroke started, an
 * arrowhead where it ended, and the numbered marks of what it went over (`over[].mark`), cropped to the stroke's box
 * plus 25 % (at least 480 px). The model reads still pictures, so time is drawn into this one.
 *
 * The laser step's code calls `requestStrokePicture` with what it knows about a stroke on one frame - its runs, its
 * marks - and gets the picture's id back (null: none was taken). Calling it is also how a capture learns a frame has
 * strokes: its end picture carries every one of them, numbered, even when the frame was pictured before. The capture
 * (jam-capture.ts) registers the one taker; this module holds the contract and the two ways a picture is made:
 *
 * - a code frame, a slide, a doc: the server renders the frame with the stroke injected before the shot and clips to
 *   the crop (`POST jam/picture` with `stroke`, the numeric overlay contract of shared/stroke.ts) - runs in document px
 *   of the frame at its render size;
 * - a drawing: the drawing makes it itself - its own export with the stroke as a temporary red freedraw that never joins
 *   the drawing (`sh:draw-cmd` `stroke-picture`, answered `sh:draw-stroke-picture`) - runs in drawing (scene) units; the
 *   bytes are stored like a live picture, with their provenance (`POST jam/picture/live?source=drawing-export`).
 *
 * Strokes have their own budget (6 a capture), apart from the 12 ordinary pictures (shared/stroke.ts `PICTURES`).
 */
import { api } from './api.ts'
import type { StrokeBox } from '../../shared/stroke.ts'

/** A mark on a stroke's picture: its number (the laser step's `over[].mark`) on the box of what it went over, in the
 *  runs' space; on a drawing, the element's id is enough (the drawing boxes it by its own geometry). A crossed one's
 *  `pos` is where the stroke met it (`over[].pos`, the runs' space): its number goes there. */
export interface StrokeMarkAsk { n: number; rect?: StrokeBox; id?: string; crossed?: true; pos?: { x: number; y: number } }
/** What a stroke picture is asked for - one stroke on one frame instance. */
export interface StrokeAsk {
  captureId: string
  /** the instance the stroke crossed: a canvas node's key, `stage` (play) or `draw-play` (a drawing in play) */
  frameKey: string
  /** its frame id, when the caller knows it (else the instance's) */
  frame?: string
  /** the stroke's number - the laser step's `n` (the picture step carries it, and the step gets the picture's id) */
  n?: number
  /** the stroke's runs on this frame, `[x, y]` or `[x, y, t]` points: document px of the frame at its render size (code
   *  frames, slides, docs), drawing units on a drawing */
  runs: readonly (readonly number[])[][]
  marks?: StrokeMarkAsk[]
  /** what to show; default: the runs' (and marks') box plus 25 % - the server and the drawing keep it 480 px or more */
  crop?: StrokeBox
  /** the picture's kind (one kind today) */
  kind?: 'stroke'
}

export type StrokeTaker = (ask: StrokeAsk) => Promise<string | null>
let taker: StrokeTaker | null = null
/** The capture's taker (jam-capture.ts registers it as it loads). */
export function setStrokeTaker(t: StrokeTaker | null): void { taker = t }

/** A finished stroke on one frame, during a capture: noted for that frame's end picture, and pictured on its own while
 *  the capture's 6 stroke pictures last - the picture's id, or null (no capture recording, no room, a failure: the
 *  capture then has a `missing` step). Safe to call from anywhere; never throws. */
export function requestStrokePicture(ask: StrokeAsk): Promise<string | null> {
  if (!taker || !ask || typeof ask.captureId !== 'string' || typeof ask.frameKey !== 'string' || !Array.isArray(ask.runs)) return Promise.resolve(null)
  try { return taker(ask).catch(() => null) } catch { return Promise.resolve(null) }
}

const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
const isId = (v: unknown): v is string => typeof v === 'string' && /^p-[0-9a-f]{16}$/.test(v)

/** The points of runs as the contract takes them: finite `[x, y]` pairs (a point's time is not drawn). */
export function cleanRuns(runs: readonly (readonly number[])[][]): [number, number][][] {
  return (Array.isArray(runs) ? runs : []).map((r) => (Array.isArray(r) ? r : []).flatMap((p) => (Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]) ? [[p[0], p[1]] as [number, number]] : []))).filter((r) => r.length > 0)
}

/** The server's render with the stroke on it (a code frame): the picture's id, or null. */
export async function renderStroke(body: { capture: string; frame: string; theme: string; w?: number; h?: number; stroke: { runs: [number, number][][]; marks: { n: number; rect: StrokeBox; crossed?: true; pos?: { x: number; y: number } }[]; crop?: StrokeBox; starts?: number[] } }, signal: AbortSignal): Promise<string | null> {
  try {
    const r = await api('jam/picture', { method: 'POST', signal, headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: JSON.stringify(body) })
    if (!r.ok) return null
    const id = ((await r.json()) as { id?: unknown })?.id
    return isId(id) ? id : null
  } catch { return null }
}

let ridN = 0
/** A drawing's own export with the stroke on it: the PNG it posts back, or null (no answer, an error, the deadline). */
export function drawingStroke(win: Window | null | undefined, ask: { runs: [number, number][][]; marks: StrokeMarkAsk[]; crop?: StrokeBox; starts?: number[]; dark: boolean }, signal: AbortSignal): Promise<Blob | null> {
  return new Promise((done) => {
    if (!win || signal.aborted) return done(null)
    const rid = `stroke-${Date.now().toString(36)}-${++ridN}`
    const finish = (b: Blob | null) => { removeEventListener('message', onMsg); signal.removeEventListener('abort', onAbort); done(b) }
    const onAbort = () => finish(null)
    // the answer from exactly the window asked (the drawing's iframe), to exactly this request
    const onMsg = (e: MessageEvent) => {
      if (e.source !== win || (e.origin && e.origin !== location.origin)) return
      const d = e.data
      if (d?.type !== 'sh:draw-stroke-picture' || d.rid !== rid) return
      finish(d.blob instanceof Blob && d.blob.size > 0 ? d.blob : null)
    }
    addEventListener('message', onMsg)
    signal.addEventListener('abort', onAbort, { once: true })
    try { win.postMessage({ type: 'sh:draw-cmd', op: 'stroke-picture', rid, runs: ask.runs, marks: ask.marks, ...(ask.crop ? { crop: ask.crop } : {}), ...(ask.starts ? { starts: ask.starts } : {}), dark: ask.dark }, location.origin) } catch { finish(null) }
  })
}

/** A drawing's export kept as a capture picture, with its provenance (`drawing-export`): its id, or null. */
export async function uploadExport(blob: Blob, capture: string, frame: string, kind: 'stroke' | undefined, signal: AbortSignal): Promise<string | null> {
  try {
    const q = `capture=${encodeURIComponent(capture)}&frame=${encodeURIComponent(frame)}&source=drawing-export${kind ? `&kind=${kind}` : ''}`
    const r = await api(`jam/picture/live?${q}`, { method: 'POST', signal, headers: { 'content-type': 'image/png', 'x-mv-c': csrf() }, body: new Uint8Array(await blob.arrayBuffer()) })
    if (!r.ok) return null
    const id = ((await r.json()) as { id?: unknown })?.id
    return isId(id) && !signal.aborted ? id : null
  } catch { return null }
}

// tests (and the laser step's own checks) reach it without an import
if (typeof window !== 'undefined' && (import.meta as any).env?.DEV) (window as any).__mvStrokePicture = requestStrokePicture
