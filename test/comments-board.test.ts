import { describe, expect, it } from 'vitest'
import { anchorProblems, boardAnchor, isBoardAnchor, validBoardAnchor } from '../src/shared/anchor.ts'
import type { CommentEvent, Thread } from '../src/shared/events.ts'
import { boardQuestions, questions } from '../src/shared/marks.ts'
import { placeMarkers } from '../src/client/shell/pin-layout.ts'
import { validateEvents } from '../src/server/collab.ts'
import { unauthorized } from '../src/server/sync.ts'

/** Spec 48 C: a comment anywhere on the board - its anchor, and the one check every writer runs. */

const owner = { email: 'nic@test.dev', name: 'Nic', role: 'owner' as const, createdAt: 0 }
const now = Date.now()
const onBoard: CommentEvent = { id: 'event-board1', type: 'create', ts: now - 1000, commentId: 'thread-board', board: 'main', anchor: { at: { x: 2800, y: 120 }, near: 'between app/a and app/b' }, author: owner, body: 'Room for a summary here?' }
const onFrame: CommentEvent = { id: 'event-frame1', type: 'create', ts: now - 900, commentId: 'thread-frame', board: 'main', frame: 'app/a', nodeKey: 'n-a', anchor: { el: { semantics: { quote: 'Pay' }, cssPath: 'button' } }, author: owner, body: 'Bigger' }
const repin = (commentId: string, anchor: unknown, extra: Partial<CommentEvent> = {}): CommentEvent => ({ id: `event-rp-${commentId}`, type: 'reanchor', ts: now - 100, commentId, board: 'main', anchor, author: owner, ...extra })

describe('board anchors', () => {
  it('takes a point, its relation words and a hue - nothing else', () => {
    expect(validBoardAnchor({ at: { x: 0, y: 0 } })).toBe(true)
    expect(validBoardAnchor({ at: { x: -1e7, y: 1e7 }, near: 'x'.repeat(200), hue: 210 })).toBe(true)
    expect(isBoardAnchor(onBoard.anchor)).toBe(true)
    expect(isBoardAnchor(onFrame.anchor)).toBe(false)
    expect(isBoardAnchor({ at: { x: 1, y: 2 }, el: {} })).toBe(false)
    for (const a of [
      { at: { x: 1e7 + 1, y: 0 } }, { at: { x: NaN, y: 0 } }, { at: { x: Infinity, y: 0 } }, { at: { x: '1', y: 0 } }, { at: { x: 1 } },
      { at: { x: 1, y: 2, z: 3 } }, { at: null }, { at: { x: 1, y: 2 }, frame: 'app/a' }, { at: { x: 1, y: 2 }, near: 'x'.repeat(201) },
      { at: { x: 1, y: 2 }, near: 'a\nb' }, { at: { x: 1, y: 2 }, near: 3 }, { at: { x: 1, y: 2 }, hue: '210' }, { at: { x: 1, y: 2 }, hue: NaN },
    ]) expect(validBoardAnchor(a), JSON.stringify(a)).toBe(false)
  })

  it('is written in whole board units, its words made to pass', () => {
    expect(boardAnchor({ x: 10.6, y: -3.2 }, 'on app/a')).toEqual({ at: { x: 11, y: -3 }, near: 'on app/a' })
    expect(boardAnchor({ x: 1, y: 2 }, null)).toEqual({ at: { x: 1, y: 2 } })
    const long = boardAnchor({ x: 1, y: 2 }, `between a\tb ${'x'.repeat(300)}`)
    expect(validBoardAnchor(long)).toBe(true)
    expect(long.near).toHaveLength(200)
  })
})

describe('one check for every writer', () => {
  it('a board comment names no frame and no node; a malformed one is refused', () => {
    expect(anchorProblems([onBoard], [])).toEqual([null])
    expect(anchorProblems([{ ...onBoard, frame: 'app/a' }], [])).toEqual(['a comment on the board names no frame'])
    expect(anchorProblems([{ ...onBoard, nodeKey: 'n-a' }], [])).toEqual(['a comment on the board names no frame'])
    expect(anchorProblems([{ ...onBoard, anchor: { at: { x: 1e8, y: 0 } } }], [])).toEqual(['invalid board anchor'])
    expect(anchorProblems([null, 'x', { type: 'reply' }], [])).toEqual([null, null, null])
  })

  it('a thread stays on the board or in its frame: a re-pin across is refused both ways, within one batch too', () => {
    const toFrame = repin('thread-board', onFrame.anchor)
    const toFrameMove = repin('thread-board', null, { frame: 'app/b', nodeKey: 'n-b' })
    const toBoard = repin('thread-frame', { at: { x: 5, y: 5 } })
    const why = 'a comment stays on the board or in its frame - it cannot move between them'
    expect(anchorProblems([toFrame, toFrameMove, toBoard], [onBoard, onFrame])).toEqual([why, why, why])
    expect(anchorProblems([onBoard, toFrame], [])).toEqual([null, why])
    // on the board, moved on the board: fine
    expect(anchorProblems([repin('thread-board', { at: { x: 9, y: 9 } })], [onBoard])).toEqual([null])
  })

  it('serve refuses what the check refuses, and takes a board comment', () => {
    expect(validateEvents([onBoard], [], owner, 'main')).toBeNull()
    expect(validateEvents([{ ...onBoard, frame: 'app/a' }], [], owner, 'main')).toBe('a comment on the board names no frame')
    expect(validateEvents([{ ...onBoard, anchor: { at: { x: 1, y: 2 }, near: 'a\u0000b' } }], [], owner, 'main')).toBe('invalid board anchor')
    expect(validateEvents([repin('thread-board', onFrame.anchor)], [onBoard], owner, 'main')).toMatch(/cannot move between them/)
    expect(validateEvents([repin('thread-frame', { at: { x: 5, y: 5 } })], [onFrame], owner, 'main')).toMatch(/cannot move between them/)
  })

  it('sync keeps on this machine what the canvas would refuse, and sends a board comment', () => {
    const caps = { operator: true, agentEvents: true, drawAnchors: true }
    expect(unauthorized([onBoard], [onBoard], owner, caps)).toEqual([])
    expect(unauthorized([{ ...onBoard, frame: 'app/a' }], [], owner, caps)).toMatchObject([{ why: 'anchor-refused' }])
    const across = repin('thread-board', onFrame.anchor)
    expect(unauthorized([across], [onBoard, across], owner, caps)).toMatchObject([{ why: 'anchor-refused' }])
  })
})

describe('pins and marks on the board', () => {
  it('placeMarkers at width 0: each pin at its own point, a touching one moved down with a lead, no column', () => {
    const placed = placeMarkers([{ id: 'a', point: { x: 2800, y: 120 } }, { id: 'b', point: { x: 2810, y: 125 } }, { id: 'c', point: { x: -5000, y: 9000 } }], 0, 2)
    expect(placed.get('a')).toEqual({ x: 2800, y: 120, column: false })
    expect(placed.get('b')).toMatchObject({ x: 2810, column: false, lead: { x: 2810, y: 125 } })
    expect(placed.get('b')!.y).toBeGreaterThan(125)
    expect(placed.get('c')).toEqual({ x: -5000, y: 9000, column: false })
  })

  it('an open Marver question on no frame counts on its board', () => {
    const t = (id: string, board: string, extra: Partial<Thread> = {}): Thread => ({ id, board, ts: 1, resolved: false, replies: [], reactions: {}, agent: true, body: 'Which one?', ...extra })
    const q = boardQuestions([t('1', 'main', { anchor: { at: { x: 1, y: 2 } } }), t('2', 'main'), t('3', 'other'), t('4', 'main', { frame: 'app/a' }), t('5', 'main', { resolved: true })])
    expect(q.get('main')).toMatchObject({ ask: 2 })
    expect(q.get('other')).toMatchObject({ ask: 1 })
    expect(questions([t('4', 'main', { frame: 'app/a' })]).get('app/a')).toMatchObject({ ask: 1 })
  })
})
