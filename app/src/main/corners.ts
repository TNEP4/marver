/**
 * The window's exact corners (spec 41 section 2, app 1.3.1): what `mv:corners` carries to a canvas document, so the
 * Live Jam ring (0.41.0's `S/app-bridge.ts` and `S/corners.ts` `applyCorners`) draws the window's own radius instead of
 * its faded corners. Pure: no Electron import, so scripts/release.mjs reads the same table for its probe check.
 *
 * - `CORNER_RADIUS`: a window's radius in points (= CSS px at zoom 1) by macOS major - 16 on macOS 26 (measured 2 Dec on
 *   26.6.2: `NSView.edgeInsets(for: .safeArea(cornerAdaptation:))` and the private `_effectiveCornerRadius` agree,
 *   test/native/corners.swift), 10 on macOS 12-15 (the spec's table). A major not in the table sends nothing: the
 *   shell keeps its faded ring rather than draw a corner nobody measured.
 * - `cornersFor`: full screen is square (Nic's window on the XDR, captured with alpha: four opaque corners); a view
 *   placed below the strip has its top corners square (the strip owns the window's top) and the bottom ones from the
 *   table; otherwise all four from the table. Immersive play (Hide UI, the strip folded to its band) is a window like
 *   any other: the view is already full height, so nothing changes.
 * - `macosMajor`: from `process.getSystemVersion()` ("26.6.2"), read through `setSystemVersion`'s source so tests
 *   inject it; null off macOS or when it cannot be read.
 */
import type { Corners } from '../../../src/shared/app-api.ts'

/** spec 41 section 2: the window's corner radius by macOS major, points (CSS px). Every value within 0..64. */
export const CORNER_RADIUS: Readonly<Record<number, number>> = Object.freeze({ 12: 10, 13: 10, 14: 10, 15: 10, 26: 16 })

/** The table's radius for a macOS major, or null when the major is not in it (nothing is sent). */
export const radiusFor = (major: number | null): number | null =>
  major !== null && Number.isInteger(major) && Object.hasOwn(CORNER_RADIUS, major) ? CORNER_RADIUS[major]! : null

export interface CornerFacts {
  /** `macosMajor()`, null when unknown */
  macosMajor: number | null
  /** the window is in macOS full screen (`win.isFullScreen()`) */
  fullScreen: boolean
  /** the canvas's view sits below the strip (layout.ts `placed(t) === 'below'`) */
  placed: boolean
}

/** The four corners for these facts, or null when the macOS major is not in the table (send nothing). */
export function cornersFor({ macosMajor: major, fullScreen, placed }: CornerFacts): Corners | null {
  const r = radiusFor(major)
  if (r === null) return null
  if (fullScreen) return { tl: 0, tr: 0, br: 0, bl: 0 }
  if (placed) return { tl: 0, tr: 0, br: r, bl: r }
  return { tl: r, tr: r, br: r, bl: r }
}

/** A value the shell accepts (`applyCorners`): each of the four keys a finite number 0..64, nothing else kept. */
export function checkCorners(c: unknown): Corners | null {
  const v = c && typeof c === 'object' && !Array.isArray(c) ? (c as Record<string, unknown>) : null
  const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x) && x >= 0 && x <= 64
  if (!v || !ok(v.tl) || !ok(v.tr) || !ok(v.br) || !ok(v.bl)) return null
  return { tl: v.tl, tr: v.tr, br: v.br, bl: v.bl }
}

/** The same corners (what was sent last per document is compared by this key). */
export const cornersKey = (c: Corners): string => `${c.tl},${c.tr},${c.br},${c.bl}`

/** Electron's `process.getSystemVersion()` on macOS ("26.6.2"); '' elsewhere (plain Node has none) */
const electronVersion = (): string => {
  const p = process as NodeJS.Process & { getSystemVersion?: () => string }
  return process.platform === 'darwin' && typeof p.getSystemVersion === 'function' ? p.getSystemVersion() : ''
}
let systemVersion: () => string = electronVersion
/** Test seam: where `macosMajor` reads the system version (null restores Electron's `process.getSystemVersion`). */
export function setSystemVersion(fn: (() => string) | null): void { systemVersion = fn ?? electronVersion }

/** The macOS major ("26.6.2" -> 26), or null. */
export function macosMajor(): number | null {
  let v = ''
  try { v = String(systemVersion()) } catch { return null }
  const m = /^(\d+)(?:\.|$)/.exec(v.trim())
  return m ? Number(m[1]) : null
}
