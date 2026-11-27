/**
 * Comments this page wrote, once the server stored them (spec 40 10.13) - for a capture recording now, which keeps each
 * thread or reply the owner writes meanwhile as a `comment` step. Its own module so the comment store and the capture
 * never import each other. Only a write this page sent and the server accepted is told: never an edit, a failed send or
 * someone else's echo.
 */
export interface StoredComment {
  id: string; type: string; commentId?: string; parentId?: string; frame?: string; nodeKey?: string; anchor?: unknown; body?: string; agent?: boolean
}
type Fn = (events: readonly StoredComment[], board: string) => void
const fns = new Set<Fn>()
export function onCommentsStored(fn: Fn): () => void { fns.add(fn); return () => { fns.delete(fn) } }
export function commentsStored(events: readonly StoredComment[], board: string): void {
  for (const f of [...fns]) { try { f(events, board) } catch (err) { console.error(err) } }
}
