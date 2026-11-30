/**
 * The adapters between Jam's stores (JamSurface.tsx) and its presentational pieces (jam-lane.tsx,
 * jam-panel.tsx): the lane row with the notes card floating over the capture tile, and the focus
 * panel showing a capture's detail (a draft's read-back) or a review.
 */
import { useEffect, useState } from 'react'
import { Lane, type LaneBetween, type LaneRecording, type LaneTile } from './jam-lane.tsx'
import { Caption, FocusPanel, NotesCard, ReadBack, ReviewDetail, VoiceAsk } from './jam-panel.tsx'
import type { TimelineLine } from './jam-lines.ts'
import type { JamCard } from './jam-queue.ts'
import { cmd, type CmdHandle, type CmdOpts } from './commands.ts'
import { useJamCapture } from './jam-capture.ts'
import { useJamQueue } from './jam-queue.ts'

export function CaptureLaneRow({ tiles, recording, between, selected, keyboard, followEnd, onOpen, onMenu, notes, ask, caption, doneOpen, onDoneOpen }: {
  tiles: LaneTile[]; recording?: LaneRecording; between?: LaneBetween; selected?: string; keyboard?: boolean; followEnd?: number; onOpen(id: string, h: CmdHandle): void
  doneOpen?: boolean; onDoneOpen?(open: boolean, doneIds: string[]): void
  onMenu?(e: React.MouseEvent, id: string): void
  notes?: { notes: { t: string; text: string }[]; draft: string; onDraft(t: string): void; onAdd(): void; onClose(): void }
  /** the microphone question (and the model's download), over the capture tile */
  ask?: Parameters<typeof VoiceAsk>[0]
  /** the words heard so far: the earlier ones and the newest phrase */
  caption?: { old: string; live: string }
}) {
  // spec 41: a feedback capture's tile names the run it follows - from the capture recording now, by its card's title
  const reviewing = useJamCapture((s) => (s.current ? s.caps[s.current]?.reviewing?.card : undefined))
  const runTitle = useJamQueue((s) => (reviewing ? s.cards?.find((c) => c.id === reviewing)?.title ?? 'Capture' : undefined))
  const rec = recording && runTitle !== undefined ? { ...recording, feedbackOn: runTitle } : recording
  // the notes card floats one lane up over the capture tile, left edges aligned, clamped on screen - and moves with
  // the tile (spec 40 10.15): as it grows, or as the lane scrolls to keep its end in view. The words sit in a box exactly
  // as wide as the tile (spec 41): they grow with it, never past it
  const [at, setAt] = useState<{ left: number; width: number } | null>(null)
  useEffect(() => {
    if (!notes && !ask && !caption) return
    const tile = document.querySelector('.jm-lane .jm-chip, .jm-lane [data-jam-recording]') as HTMLElement | null
    const place = () => {
      const r = tile?.isConnected ? tile.getBoundingClientRect() : (document.querySelector('.jm-lane .jm-chip') as HTMLElement | null)?.getBoundingClientRect()
      const left = r ? Math.max(10, Math.min(r.left, window.innerWidth - 340)) : 10
      const width = r ? r.width : 340
      setAt((p) => (p && Math.abs(p.left - left) < 0.5 && Math.abs(p.width - width) < 0.5 ? p : { left, width }))
    }
    place()
    window.addEventListener('resize', place)
    const lane = tile?.closest('.jm-lane-in')
    lane?.addEventListener('scroll', place, { passive: true })
    const ro = tile ? new ResizeObserver(place) : null
    if (tile) ro!.observe(tile)
    return () => { window.removeEventListener('resize', place); lane?.removeEventListener('scroll', place); ro?.disconnect() }
  }, [!!notes, !!ask, !!caption, tiles.length, !!recording, !!between])
  const words = !!caption && !!(caption.old || caption.live)
  // the words' box: the tile's width, its left edge on the tile's
  const box = { width: at?.width ?? 340, maxWidth: `calc(100vw - ${(at?.left ?? 10) + 10}px)` }
  return (
    <>
      <Lane tiles={tiles} recording={rec} between={between} selected={selected} keyboard={keyboard} followEnd={followEnd} onOpen={onOpen} onMenu={onMenu} doneOpen={doneOpen} onDoneOpen={onDoneOpen} />
      {/* one lane up, over the capture tile: the question, then the notes card above it, then the words on top of them,
          8 px apart, left edges on the tile's (frame 32) */}
      {(notes || ask) && (
        <div className="jm-over" style={{ position: 'absolute', left: at?.left ?? 10, bottom: 'calc(var(--edge) + 56px + 8px)', zIndex: 41, display: 'flex', flexDirection: 'column-reverse', gap: 8, alignItems: 'flex-start' }}>
          {ask && <VoiceAsk {...ask} />}
          {notes && <NotesCard {...notes} />}
          {words && <div className="jm-capbox" style={box}><Caption old={caption!.old} live={caption!.live} /></div>}
        </div>
      )}
      {/* alone: 12 px over the tile */}
      {words && !(notes || ask) && (
        <div className="jm-capbox" style={{ position: 'absolute', left: at?.left ?? 10, bottom: 'calc(var(--edge) + var(--jm-lane))', zIndex: 41, ...box }}>
          <Caption old={caption!.old} live={caption!.live} />
        </div>
      )}
    </>
  )
}

export function FocusPanelView(p: {
  left: number; kind: 'capture' | 'review' | 'wrapup'; card: JamCard; of: [number, number] | undefined; agent: string; reviewedTitle?: string
  lines: TimelineLine[]; pictures: { id: string; url: string; caption: string }[]
  shots: { frame: string; before?: string; after?: string; new?: boolean }[]; reply: string
  view: 'both' | 'before' | 'after'; tab: number; moreOpen: boolean
  onTab(i: number): void; onFlip(view: 'both' | 'before' | 'after'): void; onMoreOpen(on: boolean): void; onClose(): void
  /** each ends the command its button started (spec 30), from the handle it is handed */
  onEdit(text: string, h: CmdHandle): void; onConfirm(h: CmdHandle): void; onKeep(h: CmdHandle): void; onDrop(h: CmdHandle): void; onResume?: (h: CmdHandle) => void
  onGood(h: CmdHandle): void; onMore(text: string, h: CmdHandle): void; onLater(h: CmdHandle): void; onOpenThread(h: CmdHandle): void
  onPrev?: () => void; onNext?: () => void; pending?: string; onRetry?: (h: CmdHandle) => void; locked?: boolean
  /** spec 41: a verdict, through `decideAndNext`; `busy` while one is in flight */
  onDecide?(verdict: 'good' | 'later' | 'more', o: CmdOpts, more?: { text: string }): void; busy?: boolean
  /** a note added in the read-back (a draft) */
  onAddNote?(text: string, id: string): Promise<boolean>
  /** a card that asks, opened here (its thread cannot show on this board): its question and your answer */
  asks?: { question: string; onAnswer(text: string): Promise<boolean> }
}) {
  const c = p.card
  const title = c.title ?? 'Capture'
  // a capture under review: its review, or the capture itself as it was read back (its pictures, its timeline)
  const [pane, setPane] = useState<'review' | 'capture'>('review')
  useEffect(() => { setPane('review') }, [c.id])
  // the review asks for the width its pictures need (both at once, as big as the panel's height allows) - each card's
  // review (keyed by it) asks as it mounts, before it paints: a reset here after that would undo a width its preloaded
  // pictures gave it, and the panel would open narrow, then grow
  const [fit, setFit] = useState<number | undefined>(undefined)
  const head = p.kind === 'review' ? (
    <div className="jm-ftabs jm-panes" role="tablist" data-jam-panes="">
      {(['review', 'capture'] as const).map((v) => <button key={v} role="tab" aria-selected={v === pane} className={v === pane ? 'on' : undefined} onClick={() => { cmd('jam-pane', { via: 'click', in: 'shell', arg: v }); setPane(v) }}>{v === 'review' ? 'Review' : 'Capture'}</button>)}
    </div>
  ) : undefined
  // points are picks and clicks (a picture line carries its own number, not a point)
  const points = p.lines.filter((l) => l.point != null && (l.kind === 'pick' || l.kind === 'click')).length
  const notes = p.lines.filter((l) => l.kind === 'note').length
  const meta = [p.lines.length ? p.lines[p.lines.length - 1].t : '0:00', `${c.frames.length} frame${c.frames.length === 1 ? '' : 's'}`,
    points ? `${points} point${points === 1 ? '' : 's'}` : '', p.pictures.length ? `${p.pictures.length} picture${p.pictures.length === 1 ? '' : 's'}` : '',
    notes ? `${notes} note${notes === 1 ? '' : 's'}` : ''].filter(Boolean)
  return (
    <FocusPanel left={p.left} onClose={p.onClose} width={p.kind === 'review' && pane === 'review' ? fit : undefined}>
      {p.kind === 'review' && pane === 'review' ? (
        <ReviewDetail key={c.id} title={title} head={head} of={p.of} onPrev={p.onPrev} onNext={p.onNext} frames={p.shots.map((s) => s.frame)} active={p.tab} onTab={p.onTab}
          view={p.view} onFlip={p.onFlip} onFit={setFit} reply={p.reply} shots={p.shots} agent={p.agent}
          more={p.moreOpen} draftKey={c.id} onMore={p.onMore} onMoreOpen={p.onMoreOpen} onGood={p.onGood} onLater={p.onLater} onOpenThread={p.onOpenThread} onDecide={p.onDecide} busy={p.busy} />
      ) : (
        <ReadBack key={c.id} title={title} head={head} of={p.of} onPrev={p.onPrev} onNext={p.onNext} meta={meta} lines={p.lines} pictures={p.pictures} edited={c.edited} pending={p.pending}
          added={c.added} onAddNote={c.state === 'draft' ? p.onAddNote : undefined} autoNamed={!!c.name && !c.named && title === c.name}
          readOnly={c.state !== 'draft'} locked={p.locked} agent={p.agent}
          follows={c.reviewing ? p.reviewedTitle ?? 'the review on screen' : undefined}
          onEdit={p.onEdit} onConfirm={p.onConfirm} onKeep={p.onKeep} onDrop={p.onDrop} onResume={c.state === 'draft' ? p.onResume : undefined} onOpenThread={c.thread ? p.onOpenThread : undefined}
          onRetry={c.state === 'failed' ? p.onRetry : undefined} asks={c.state === 'asks' ? p.asks : undefined} />
      )}
    </FocusPanel>
  )
}
