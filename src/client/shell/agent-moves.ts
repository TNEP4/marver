/**
 * The moves an agent is making now - `marver show`, a link the app hands over, an agent's drive command - each for as long
 * as its own `alive` holds. Whatever one of them brings back of the UI (leaving play or a drawing, the pins a thread needs,
 * the chrome) is nobody's own doing: agent drive tells the page that embeds the canvas only of the person's (spec 47).
 * The person's own input ends a drive command at once, so what they do then is theirs again.
 */
const moves = new Set<() => boolean>()

/** A move marked as an agent's while `alive` holds, until the returned function is called. */
export function agentMove(alive: () => boolean): () => void {
  const mine = () => alive()
  moves.add(mine)
  return () => { moves.delete(mine) }
}

/** An agent's move is under way. */
export const agentMoving = (): boolean => [...moves].some((alive) => alive())
