// Types for trail.js (plain JS: it serves into frames like bridge.js).
export function createRecorder(opts: {
  post: (msg: Record<string, unknown>) => void
  getFrame: () => string
  mode: 'interact' | 'play'
  trusted: (e: MessageEvent) => boolean
  /** the stage's showing sequence, echoed in a path probe's reply (spec 40 10.18) */
  showing?: () => number
}): { pick: (el: Element, e: MouseEvent, draw?: { id?: string; type: string; label?: string; x?: number; y?: number }) => boolean; screen: (to: string) => void; dispose: () => void }
