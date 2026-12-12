/**
 * Which drawing is in play (spec 38) - and, since spec 39 B5, which node of the board it was played from: comments
 * support several nodes showing one frame, and a comment made in play belongs to that node on the current board (so a
 * published write goes to a board the viewer may comment on). Its own module so the comment layer can read it without
 * importing drawing play.
 */
import { create } from 'zustand'
import { agentLanded, agentLater } from '../agent-moves.ts'

export const useDrawPlay = create<{ at: string | null; node: string | null; open(id: string, node?: string | null): void; close(): void
  /** play's own way out - its last save first (set by drawing play while it is open) */
  leave: (() => void) | null }>((set) => ({
  at: null,
  node: null,
  leave: null,
  open: (id, node = null) => set({ at: id, node }),
  close: () => set({ at: null, node: null }),
}))

/** Out of the drawing that plays, its last save first. Asked during an agent's move, its close is the agent's however late
 *  the save lands (agent-moves.ts). */
export function leaveDrawing(): void {
  const { at, leave } = useDrawPlay.getState()
  if (!at || !leave) return
  agentLater(`draw:${at}`)
  leave()
}
// before anyone else hears of it: the close lands
useDrawPlay.subscribe((s, p) => { if (p.at && s.at !== p.at) agentLanded(`draw:${p.at}`) })
