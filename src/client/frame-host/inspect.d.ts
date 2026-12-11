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
/** What the shell reads a same-origin frame with (shell/drive/elements.ts): any realm's elements. */
export const norm: (text: string | null | undefined) => string
export const shown: (el: Element) => boolean
export const rendered: (el: Element) => boolean
export const tiny: (el: Element) => boolean
export const matching: (find: () => Element[]) => Element[]
export const byWords: (words: string, body?: HTMLElement, skip?: string) => Element[]
export const FIELD: string
export const EDITABLE: string
export const SKIP: string
export const MASK: string
export const sensitive: (el: Element) => boolean
export const ofSecret: (el: Element) => boolean
export const safeText: (el: Element) => string
