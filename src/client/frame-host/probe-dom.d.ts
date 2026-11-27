// Types for probe-dom.js (plain JS: it serves into frames like trail.js).
type P = { x: number; y: number; t: number }
export function normPoints(points: unknown): P[]
export function inPolygon(x: number, y: number, poly: readonly { x: number; y: number }[]): boolean
export function enclosedShare(r: { x: number; y: number; w: number; h: number }, poly: readonly { x: number; y: number }[]): number
export function pathFacts(pts: P[]): { len: number; closed: boolean; straight: number; flat: boolean; box: { x: number; y: number; w: number; h: number } }
export function samplePath(pts: P[]): (P & { dt: number; i: number })[]
export function styleOf(el: Element, win?: Window): Record<string, string> | undefined
export function splitRuns<T>(pts: readonly T[], lens?: readonly number[]): T[][]
export function probeDom(points: unknown, doc?: Document, win?: Window, lens?: readonly number[]): { hits: { rel: 'enclosed' | 'under' | 'pointed-at' | 'crossed'; cover: number; ms: number; bundle: unknown; along?: number }[]; style?: Record<string, string>; closed: boolean }
