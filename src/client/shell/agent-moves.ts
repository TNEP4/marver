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

/** An agent's move is under way, or what one started is landing in this very turn. */
export const agentMoving = (): boolean => landing || [...moves].some((alive) => alive())

// What an agent's move started that lands later - a drawing closing once its last save is in, however late: that landing,
// and the restores it causes in its own turn, are the agent's. Nothing else is meanwhile, and once the person does
// anything themselves, what lands is theirs.
const later = new Set<string>()
let landing = false
/** `key` was asked for during an agent's move: its landing will be the agent's. */
export function agentLater(key: string): void { if (agentMoving()) later.add(key) }
/** `key` lands now: the agent's, for what it brings back in this turn, if an agent asked for it and the person did nothing since. */
export function agentLanded(key: string): void {
  if (!later.delete(key)) return
  landing = true
  queueMicrotask(() => { landing = false })
}
/** The person's own input: whatever lands from now on is theirs. */
export function personActed(): void { later.clear() }
