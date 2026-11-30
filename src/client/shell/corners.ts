/**
 * The window's exact corners from the Mac app (spec 41 section 2; sent on `mv:corners` from app 1.3.1): the Jam ring
 * draws them. Kept apart from app-bridge.ts (which subscribes it to `onCorners`) so the ring's gallery can drive it.
 */
const CORNERS = ['tl', 'tr', 'br', 'bl'] as const
/** The window's corners from the app (spec 41 section 2, `mv:corners` from app 1.3.1): `--mv-corner-tl|tr|br|bl` on
 *  `:root`, each drawn `r === 0 ? 0 : r + 1` (a full screen's square corner stays square), and the `mv-corners` class
 *  that turns the ring's faded spans into its one round line. A value that is not a finite number from 0 to 64, a
 *  missing key, or `null` clears all four and the class: the faded ring comes back and no stale corner stays. */
export function applyCorners(c: unknown): boolean {
  const root = document.documentElement
  const v = c && typeof c === 'object' ? (c as Record<string, unknown>) : null
  const ok = !!v && CORNERS.every((k) => typeof v[k] === 'number' && Number.isFinite(v[k]) && (v[k] as number) >= 0 && (v[k] as number) <= 64)
  for (const k of CORNERS) {
    if (ok) { const r = v![k] as number; root.style.setProperty(`--mv-corner-${k}`, `${r === 0 ? 0 : r + 1}px`) }
    else root.style.removeProperty(`--mv-corner-${k}`)
  }
  root.classList.toggle('mv-corners', ok)
  return ok
}
