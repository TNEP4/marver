/**
 * What the person folded in the shell: the toolbar, to its button - one fold on the canvas, one in play - and the
 * sidebar's folders. Stores rather than component state, so that the agent's UI steps (drive/ui-mask.ts) reach them.
 */
import { create } from 'zustand'
import { scoped } from './api.ts'

type Where = 'canvas' | 'play'
/** Is each toolbar open? Not kept: a page opens with both. */
export const useBars = create<Record<Where, boolean>>(() => ({ canvas: true, play: true }))
/** One toolbar's, as `useState` gives it. */
export function useBar(where: Where): [boolean, (open: boolean | ((was: boolean) => boolean)) => void] {
  return [useBars((s) => s[where]), (open) => useBars.setState((s) => ({ [where]: typeof open === 'function' ? open(s[where]) : open }))]
}

const CLOSED_KEY = scoped('mv-folders-closed')   // collapsed folders are a viewer preference, per canvas, never data
const readClosed = (): Record<string, true> => { try { return JSON.parse(localStorage.getItem(CLOSED_KEY) ?? '{}') } catch { return {} } }
/** `names`: every folder the sidebar shows, at both levels, as its last read of the tree has them (BoardList). */
export const useFolders = create<{ closed: Record<string, true>; names: string[] }>(() => ({ closed: readClosed(), names: [] }))
const keep = (closed: Record<string, true>): void => {
  useFolders.setState({ closed })
  try { localStorage.setItem(CLOSED_KEY, JSON.stringify(closed)) } catch { /* private mode */ }
}
/** Open or close some folders, kept for the next load. */
export function foldFolders(names: string[], open: boolean): void {
  const { closed } = useFolders.getState()
  if (names.every((n) => !closed[n] === open)) return
  const next = { ...closed }
  for (const n of names) if (open) delete next[n]; else next[n] = true
  keep(next)
}
/** Are the folders open: all of them (or there are none), none, or some. */
export function foldersOpen(): boolean | 'some' {
  const { closed, names } = useFolders.getState()
  const shut = names.filter((n) => closed[n]).length
  return !shut ? true : shut === names.length ? false : 'some'
}
