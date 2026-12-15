/**
 * Comments on the board itself (spec 48 C): canvas code, so the locked shell (no canvas) never ships it - Comments.tsx
 * keeps the parts every surface shares.
 */
import { useEffect } from 'react'
import { DraftComposer, Pins, ThreadCard, placePins, useMentionAlerts } from '../Comments.tsx'
import { boardDraftPrefix, newDraftKey, useComments } from '../comments-store.ts'
import { useDraftKeys } from '../drafts.ts'
import { PencilSimpleIcon } from '../icons.tsx'
import { useStore } from '../store.ts'
import { cmd } from '../commands.ts'
import { laserOn } from '../laser.ts'
import { boxes, onEmptyClick, worldUnder } from './target-card.ts'
import { boardAnchor, validBoardAnchor, type BoardAnchor } from '../../../shared/anchor.ts'
import { relationTo } from '../../../shared/where.ts'

/** Comments on the board itself (spec 48 C), in #sh-world at their world point: a frame moved, tidied or deleted never
 *  moves a pin (Figma's rule for canvas comments). Pins, card and composer are the frame's own, unclamped; zoom-steady as
 *  frame pins; hidden with ⇧C, with Hide UI (CSS), and under play or focus. In comment mode a click on the empty board opens the composer
 *  there - the Target's 4 px rule, never while the Target or the laser has the pointer. A malformed anchor shows no pin. */
export function BoardCommentLayer() {
  const board = useStore((s) => s.board)
  const scale = useStore((s) => s.scale)
  const playing = useStore((s) => !!s.play)   // play and focus draw over the board: none of its comments under them
  const show = useComments((s) => s.show)
  const active = useComments((s) => s.active)
  const draft = useComments((s) => s.draft)
  const allThreads = useComments((s) => s.threads)
  const commentMode = useComments((s) => s.commentMode)
  const alertIds = useMentionAlerts()
  useEffect(() => {
    const canvas = commentMode ? document.querySelector('.sh-canvas') as HTMLElement | null : null
    return canvas ? onEmptyClick(canvas, (e) => {
      const c = useComments.getState(), s = useStore.getState()
      const w = worldUnder({ x: e.clientX, y: e.clientY })
      if (!c.commentMode || s.laser || laserOn() || !w) return
      cmd('comment-pick', { via: 'click', in: 'shell' })
      if (c.active) c.setActive(null)
      c.setDraft({ kind: 'board', board: s.board, anchor: boardAnchor(w, relationTo(w, boxes())) })
    }) : undefined
  }, [commentMode])
  const open = allThreads.filter((t) => t.board === board && !t.resolved && validBoardAnchor(t.anchor))
  const drafting = draft?.kind === 'board' && draft.board === board ? draft : null
  // a first comment written on the board and not sent - words, files or both, kept by their point (drafts.ts): a dashed
  // pin there opens it again
  const kept = useDraftKeys(boardDraftPrefix(board), board).flatMap((rest) => {
    const [x, y] = rest.split(',').map(Number)
    return [x, y].every(Number.isFinite) && (!drafting || newDraftKey(drafting) !== `${boardDraftPrefix(board)}${rest}`) ? [{ x, y }] : []
  })
  if (!show || playing || (!open.length && !drafting && !kept.length)) return null
  const inv = 1 / Math.max(0.01, scale)
  const placed = placePins(open, new Map(open.map((t) => [t.id, (t.anchor as BoardAnchor).at])), 0, inv)
  const card = active ? open.find((t) => t.id === active) : undefined
  return (
    <div className="cm-board">
      <Pins threads={open} placed={placed} orphans={new Set()} inv={inv} active={active} alertIds={alertIds} />
      {card && <ThreadCard key={card.id} thread={card} at={(card.anchor as BoardAnchor).at} />}
      {kept.map((at) => (
        <button key={`${at.x},${at.y}`} type="button" className="cm-pin sh-no-pan kept" data-kept-draft={`${at.x},${at.y}`} style={{ left: at.x, top: at.y }} title="not sent yet - click to finish it"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); cmd('comment-pick', { via: 'click', in: 'shell' }); useComments.getState().setDraft({ kind: 'board', board, anchor: boardAnchor(at, relationTo(at, boxes())) }) }}>
          <PencilSimpleIcon size={16} />
        </button>
      ))}
      {/* keyed by its point: another point is another composer, focused */}
      {drafting && <DraftComposer key={newDraftKey(drafting)} at={drafting.anchor.at} hue={drafting.anchor.hue} />}
    </div>
  )
}
