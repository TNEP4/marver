/**
 * Waking the tab strip (spec 48 part D2), pure: window.ts polls the pointer every `pollMs` while the Tab strip setting
 * has the strip away, and feeds each reading here with the clock. The band at the window's top is a drag region, so
 * no page hears the pointer there: main reads it itself.
 *
 * - `hover`: the pointer resting `restMs` within `edge` px of the content's top reveals the strip.
 * - `never`: the same rest at the top-left corner (the traffic lights' `lightsW`) reveals the lights alone.
 * - `off` (`hideUi` with the canvas's UI hidden): nothing wakes it at the edge.
 * - `held` (the strip's menu open, or keyboard focus in the strip - F6) reveals the strip in every mode, and keeps it.
 * What shows stays while the pointer is within it plus `edge` px, and goes `linger` ms after the pointer left.
 */
import { STRIP_HEIGHT } from './plan.ts'

export const WAKE = { pollMs: 50, restMs: 120, edge: 8, linger: 500, lightsW: 80 } as const

export type WakeMode = 'hover' | 'never' | 'off'
export interface WakeState {
  /** what is revealed: the strip, the lights alone, or nothing */
  shown: 'strip' | 'lights' | null
  /** when the pointer came to rest in the waking zone (nothing shown yet) */
  restSince: number | null
  /** when the pointer left what is shown */
  leftAt: number | null
}
export const ASLEEP: WakeState = { shown: null, restSince: null, leftAt: null }
export const HELD: WakeState = { shown: 'strip', restSince: null, leftAt: null }

/** One reading: the pointer in content coordinates, the content's width. */
export interface WakeInput { now: number; mode: WakeMode; x: number; y: number; w: number; held: boolean }

export function stepWake(s: WakeState, i: WakeInput): WakeState {
  if (i.held) return HELD
  const inside = (right: number, bottom: number) => i.x >= 0 && i.x < Math.min(right, i.w) && i.y >= 0 && i.y < bottom
  if (s.shown) {
    if (inside(s.shown === 'lights' ? WAKE.lightsW + WAKE.edge : i.w, STRIP_HEIGHT + WAKE.edge)) return s.leftAt === null ? s : { ...s, leftAt: null }
    const leftAt = s.leftAt ?? i.now
    return i.now - leftAt >= WAKE.linger ? ASLEEP : { ...s, leftAt }
  }
  if (i.mode === 'off' || !inside(i.mode === 'never' ? WAKE.lightsW : i.w, WAKE.edge)) return ASLEEP
  const since = s.restSince ?? i.now
  if (i.now - since < WAKE.restMs) return { ...ASLEEP, restSince: since }
  return { shown: i.mode === 'never' ? 'lights' : 'strip', restSince: null, leftAt: null }
}
