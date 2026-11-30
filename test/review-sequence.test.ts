import { describe, expect, it } from 'vitest'
import { bestLayout, focusLayout, framePages, GAP, nextInRound, nextView, pagesOf, roundFrames, summaryLine, tally, VERDICTS, type Round } from '../src/client/shell/review-sequence.ts'
import type { JamCard } from '../src/client/shell/jam-queue.ts'

// spec 41 sections 3 and 4: the review's pure model - which pages a run's review has, the verdicts, B's cycle, how two
// pictures share a stage, the All reviewed line, the run's frames and the review round's walk

type Shot = NonNullable<JamCard['shots']>[number]
const card = (o: Partial<JamCard> = {}): JamCard => ({ id: 'cap-1', kind: 'capture', board: 'home', frames: [], events: [], state: 'review', rev: 1, made: 0, order: 0, at: 0, batch: 'b1', ...o })
const shot = (frame: string, o: Partial<Shot> = {}): Shot => ({ frame, before: `${frame}-b`, after: `${frame}-a`, ...o })

describe('which frames get pages (framePages)', () => {
  it('a page per shot the run changed, in the shots\' order - unchanged shots never get one', () => {
    const c = card({ shots: [shot('s/a'), shot('s/b', { same: true }), shot('s/c')] })
    expect(framePages(c).map((p) => p.frame)).toEqual(['s/a', 's/c'])
  })

  it('only unchanged shots: no frame pages at all (never changedShots()\'s fall-back to every shot)', () => {
    expect(framePages(card({ shots: [shot('s/a', { same: true }), shot('s/b', { same: true })] }))).toEqual([])
    expect(framePages(card({}))).toEqual([])
  })

  it('New only from shot.new, never from a missing Before; a missing Before on a frame that is not new says so', () => {
    const [made, lost] = framePages(card({ shots: [shot('s/new', { before: undefined, new: true }), shot('s/old', { before: undefined })] }))
    expect(made).toEqual({ frame: 's/new', after: 's/new-a', new: true })
    expect(lost).toEqual({ frame: 's/old', after: 's/old-a', noBefore: true })
  })

  it('a missing After reads "No picture"; a frame no longer on the canvas is marked gone', () => {
    const pages = framePages(card({ shots: [shot('s/a', { after: undefined }), shot('s/b')] }), (f) => f !== 's/b')
    expect(pages[0]).toEqual({ frame: 's/a', before: 's/a-b', noAfter: true })
    expect(pages[1].gone).toBe(true)
  })
})

describe('the review\'s pages (pagesOf)', () => {
  it('2 or more changed frames: the answer first, then a page per frame', () => {
    expect(pagesOf(card({ shots: [shot('s/a'), shot('s/b')] })).map((p) => (p === 'answer' ? p : p.frame))).toEqual(['answer', 's/a', 's/b'])
  })
  it('one changed frame: its page alone, no page 0', () => {
    expect(pagesOf(card({ shots: [shot('s/a'), shot('s/b', { same: true })] })).map((p) => (p === 'answer' ? p : p.frame))).toEqual(['s/a'])
  })
  it('none: no pages - the reply only', () => {
    expect(pagesOf(card({ shots: [shot('s/a', { same: true })] }))).toEqual([])
  })
  it('`shots` stands in for the card\'s', () => {
    expect(pagesOf(card({ shots: [] }), [shot('s/a'), shot('s/b')])).toHaveLength(3)
  })
})

describe('the run\'s frames (roundFrames)', () => {
  it('the card\'s frames, then its changed shots\' frames (a frame the run made among them), each once', () => {
    const c = card({ frames: ['s/a', 's/b'], shots: [shot('s/b'), shot('s/new', { new: true }), shot('s/same', { same: true })] })
    expect(roundFrames(c)).toEqual(['s/a', 's/b', 's/new'])
  })
})

describe('the verdicts', () => {
  it('left to right: Give feedback S, Quick fix ⇧⏎, Keep for later →, Approve all changes ⏎ - each with its command and what the round records', () => {
    expect(VERDICTS.map((v) => [v.label, v.key, v.cmd, v.verdict])).toEqual([
      ['Give feedback', 'S', 'jam-give-feedback', 'feedback'],
      ['Quick fix', '⇧⏎', 'jam-more', 'more'],
      ['Keep for later', '→', 'jam-later', 'later'],
      ['Approve all changes', '⏎', 'jam-good', 'good'],
    ])
    expect(VERDICTS.map((v) => v.keys)).toEqual(['s', 'Shift+Enter', 'ArrowRight', 'Enter'])
  })
  it('B cycles Both -> Before -> After -> Both', () => {
    expect([nextView('both'), nextView('before'), nextView('after')]).toEqual(['before', 'after', 'both'])
  })
})

describe('how pictures share a stage (bestLayout)', () => {
  const desktop = { w: 1280, h: 800 }, phone = { w: 390, h: 844 }
  it('two desktop frames in the card\'s well: stacked - each larger than side by side', () => {
    const l = bestLayout({ w: 520, h: 600 }, [desktop, desktop], GAP.well)
    expect(l.dir).toBe('column')
    expect(Math.round(l.boxes[0].w)).toBe(472)   // each 295 tall: (600 - 10) / 2
  })
  it('two phone frames: side by side', () => {
    const l = bestLayout({ w: 520, h: 600 }, [phone, phone], GAP.well)
    expect(l.dir).toBe('row')
    expect(Math.round(l.boxes[0].h)).toBe(552)
  })
  it('one picture: as large as the stage allows', () => {
    const l = bestLayout({ w: 520, h: 300 }, [desktop], GAP.well)
    expect(l.boxes[0]).toEqual({ w: 480, h: 300 })
  })
  it('nothing to lay out, or no room: empty or zero boxes, never NaN', () => {
    expect(bestLayout({ w: 100, h: 100 }, [], 10).boxes).toEqual([])
    expect(bestLayout({ w: 0, h: 0 }, [desktop, desktop], 10).boxes).toEqual([{ w: 0, h: 0 }, { w: 0, h: 0 }])
  })
  it('focus review: two desktop frames side by side edge to edge, 24 / 24 / 24; phones 32 apart', () => {
    const wide = focusLayout({ w: 1280, h: 640 }, [desktop, desktop])
    expect(wide).toMatchObject({ dir: 'row', gap: 24, edge: 24 })
    expect(Math.round(wide.boxes[0].w)).toBe((1280 - 72) / 2)
    const ph = focusLayout({ w: 1280, h: 640 }, [phone, phone])
    expect(ph).toMatchObject({ dir: 'row', gap: 32, edge: 0 })
  })
})

describe('All reviewed (summaryLine)', () => {
  it('counts by verdict, zeros left out, plurals right', () => {
    const t = tally([
      { card: 'a', batch: '1', verdict: 'good' }, { card: 'b', batch: '1', verdict: 'good' }, { card: 'c', batch: '1', verdict: 'good' },
      { card: 'd', batch: '1', verdict: 'later' }, { card: 'e', batch: '1', verdict: 'more' },
    ])
    expect(summaryLine(t)).toBe('5 reviews · 3 approved · 1 kept for later · 1 quick fix sent to Claude Code')
    expect(summaryLine(tally([{ card: 'a', batch: '1', verdict: 'more' }, { card: 'b', batch: '1', verdict: 'more' }, { card: 'c', batch: '1', verdict: 'feedback' }]), 'Codex'))
      .toBe('3 reviews · 2 quick fixes sent to Codex · 1 with feedback')
    expect(summaryLine(tally([{ card: 'a', batch: '1', verdict: 'good' }]))).toBe('1 review · 1 approved')
    expect(summaryLine(tally([]))).toBe('')
  })
})

describe('the review round (nextInRound)', () => {
  const list = [card({ id: 'a', batch: '1' }), card({ id: 'b', batch: '1' }), card({ id: 'c', batch: '1' })]
  const ids = (c: JamCard | null) => c?.id ?? null
  it('no round: the next and previous in lane order, null at the ends - no clamping on the last', () => {
    expect(ids(nextInRound(list, null, 'a', 1))).toBe('b')
    expect(ids(nextInRound(list, null, 'c', 1))).toBe(null)
    expect(ids(nextInRound(list, null, 'a', -1))).toBe(null)
    expect(ids(nextInRound(list, null, null, 1))).toBe('a')
  })
  it('a card decided in the round is skipped, both ways', () => {
    const round: Round = { items: [{ card: 'b', batch: '1', verdict: 'later' }] }
    expect(ids(nextInRound(list, round, 'a', 1))).toBe('c')
    expect(ids(nextInRound(list, round, 'c', -1))).toBe('a')
  })
  it('a card that ran again (a new batch) comes back', () => {
    const round: Round = { items: [{ card: 'b', batch: '0', verdict: 'more' }] }
    expect(ids(nextInRound(list, round, 'a', 1))).toBe('b')
  })
  it('the last undecided: nothing after it, even with undecided ones before', () => {
    const round: Round = { items: [{ card: 'c', batch: '1', verdict: 'good' }] }
    expect(ids(nextInRound(list, round, 'b', 1))).toBe(null)
  })
  it('`from` gone from the list: the walk starts at the end behind it', () => {
    expect(ids(nextInRound(list, null, 'zz', 1))).toBe('a')
    expect(ids(nextInRound(list, null, 'zz', -1))).toBe('c')
  })
})
