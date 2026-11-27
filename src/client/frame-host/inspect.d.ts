// Types for inspect.js (kept as plain JS so it serves into frames like bridge.js).
export function createInspect(opts: {
  post: (msg: Record<string, unknown>) => void
  getId: () => string
  getBoot?: () => string | undefined
  onModeChange?: (laser: boolean, pick: boolean) => void
  /** a Target click; true: a capture took it as its pick. On a drawing `draw` is the element it named (spec 40) */
  onLaserPick?: (el: Element, e: MouseEvent, draw?: { id?: string; type: string; label?: string; x: number; y: number }) => boolean
}): { modeActive: () => boolean; isLaser: () => boolean; isPick: () => boolean; dispose: () => void }
export function safeBundle(el: Element, point?: { x: number; y: number }): Record<string, unknown>
export function fieldValue(f: Element): string
export function sensitiveField(f: Element): boolean
