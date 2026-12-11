import type { AgentMeta, CommentEvent } from './events.ts'
import { ALL_SCENES, isBoardName } from './board-tree.ts'

const MOVE_KEYS = new Set(['id', 'ts', 'type', 'commentId', 'board', 'frame', 'nodeKey', 'author', 'agent', 'agentMeta'])
const plain = (v: unknown, max: number): v is string => typeof v === 'string' && !!v.trim() && v.length <= max && !/[\u0000-\u001f\u007f-\u009f\\]/.test(v)
/** Marver's move of a request to another frame of its own board (0.46: `boards unpin|archive` took its frame off): that
 *  frame and its node there, and nothing else - no anchor, no words. The one move to another frame that leaves this
 *  machine: a capture hosted on the frame its run made (daemon.ts hostOnNew) names no node, and stays here. */
export const isThreadMove = (e: CommentEvent): boolean => e.type === 'reanchor' && e.agent === true
  && Object.entries(e).every(([k, v]) => v === undefined || MOVE_KEYS.has(k)) && /^[\w-]{8,64}$/.test(e.id)
  && typeof e.board === 'string' && isBoardName(e.board) && e.board !== ALL_SCENES && plain(e.nodeKey, 128)
  && plain(e.frame, 200) && e.frame.includes('/') && e.frame.split('/').every((s) => !!s && s !== '.' && s !== '..')

/** One eligibility rule for published intake, sync and build seeds. The caller supplies only
 *  the log the canvas holds (or is about to hold); authentication remains at the transport. */
export function publishableAgentEvent(e: CommentEvent, log: readonly CommentEvent[]): boolean {
  if (e.agent !== true || e.capture) return false
  const message = (id?: string) => id ? log.find((m) => m && (m.type === 'create' || m.type === 'reply') && m.commentId === id) : undefined
  const target = message(e.type === 'reply' ? e.parentId : e.commentId)
  const root = target?.type === 'reply' ? message(target.parentId) : target
  if (!root || root.type !== 'create' || root.agent || root.capture) return false
  if (e.type === 'reply') return target === root
  if (e.type === 'edit' || e.type === 'delete') return target?.type === 'reply' && target.agent === true
  return e.type === 'reanchor' && target === root && (isThreadMove(e) || (e.frame === undefined && e.anchor != null))
}

/** Only these provenance fields may leave the machine, including historical build seeds. */
export function publicAgentMeta(meta: unknown): AgentMeta | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const raw = meta as Record<string, unknown>, out: AgentMeta = {}
  for (const k of ['harness', 'model', 'effort'] as const) if (typeof raw[k] === 'string') out[k] = raw[k].slice(0, 80)
  if (raw.runner === 'session' || raw.runner === 'fork' || raw.runner === 'fresh') out.runner = raw.runner
  return Object.keys(out).length ? out : undefined
}

export function publicCommentEvent(e: CommentEvent): CommentEvent {
  const { agentMeta, alsoChanged, kept, keptFailed, ...rest } = e
  // Historical logs may carry a client-supplied author.agent. Provenance belongs to the event.
  if (rest.author && 'agent' in rest.author) {
    const { agent: _agent, ...author } = rest.author as NonNullable<CommentEvent['author']> & { agent?: unknown }
    rest.author = author
  }
  const meta = e.agent === true ? publicAgentMeta(agentMeta) : undefined
  return { ...rest, ...(meta ? { agentMeta: meta } : {}) }
}

export const reservedMarverName = (name: unknown): boolean => typeof name === 'string' && /^@?marver\b/i.test(name.trim())
export const operatorId = (id: unknown): boolean => typeof id === 'string' && id.startsWith('jam-')
