/**
 * The lane (spec 27 Part 1): the run's captures along the bottom of the canvas, in the order they
 * were made - oldest at the left, the capture recording now always the last tile, at the right end,
 * never cut. No bar behind it: every item is its own floating frosted tile, two lines, 44 px. Full,
 * it scrolls sideways and keeps the newest in view; earlier tiles scroll away under the left fade.
 * A tile never moves: a state change rewrites its status line in place. Colour lives only in the
 * glyph; the selected tile alone wears the accent ring. Every tile is one width - selecting one never
 * resizes it; a title cut short shows whole in a tooltip, and a right-click opens the tile's menu.
 *
 * Presentational only - the shell decides what is on it (jam-capture.ts and App mount it). A tile's button names its
 * command here (spec 30); what the shell does with it ends it, from the handle it is handed.
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { JamStateIcon, type JamGlyph } from './jam-ui.tsx'
import { Tip } from './Tip.tsx'
import { DONE_CLOSE, DONE_GROUP, doneFold, doneLine } from './jam-state.ts'
import { cmd, endAfterFrames, type CmdHandle, type CmdOpts } from './commands.ts'
import { PICTURES } from '../../shared/stroke.ts'
import { ArrowUpIcon, ArrowsInLineHorizontalIcon, CommentIcon, CursorClickIcon, ExLaserIcon, ImagesSquareIcon, LaserIcon, MicrophoneSlashIcon, PencilSimpleIcon } from './icons.tsx'

/** The lane's height with its air: the 44 px tile + 12 px. While the lane shows, the sidebar stops
 *  above it and everything else on the bottom edge (the Update pill, toasts, notices) rises this much. */
export const LANE_H = 56

const CLICK: CmdOpts = { via: 'click', in: 'shell' }

export interface LaneTile {
  id: string
  state: JamGlyph
  /** the capture's first words (the whole title is the tooltip) */
  title: string
  /** the status line - jam-lines.ts `laneLine` */
  line: string
  /** a working tile's status line on hover: whose run it is (jam-lines.ts `laneTip`) */
  tip?: string
  /** an exclusive card (it runs alone): kept in the model; no glyph shows it - its status line says why it waits (spec 41) */
  exclusive?: boolean
  /** a done tile: the frames it changed (not the ones it left as they were) - the Done group counts each frame once */
  frames?: string[]
  /** a session record's tile (the Done group counts records apart from captures) */
  record?: boolean
}

export interface LaneRecording {
  /** the capture's timer, "0:14" */
  time: string
  /** what it holds so far (spec 40 5c), each shown only from its first: laser strokes, Target picks, clicks,
   *  comments written during it, pictures (`picturesMax`: "9 · max" once picks and I take no more - 3 are kept for the
   *  end pictures - then "12 · max"). Stroke pictures are not counted here. UI steps are recorded, not counted. */
  laser?: number
  target?: number
  clicks?: number
  comments?: number
  pictures?: number
  picturesMax?: boolean
  /** notes added so far (the count on the Note button) */
  notes: number
  /** the notes card is open */
  noteOn: boolean
  /** after E, waiting for the last words and the frames' flush */
  finishing?: boolean
  /** the microphone: hearing you (`on`: nothing shows, the words caption says it), or not (`off` - a crossed mic, a
   *  click asks again); none when never asked */
  mic?: 'on' | 'off'
  /** a click asks again, once you were asked: it ends the handle when the voice state changed */
  onMic?(h: CmdHandle): void
  onNote(): void
  /** Send (E): stop and send it to the agent */
  onStop(): void
  /** Review (⇧E): stop and look it over first */
  onStopReview(): void
  /** in play: the stage's dark glass (40 px, as the navigator) */
  stage?: boolean
  /** spec 41: a feedback capture - the title of the run it is feedback on (two short rows after the clock) */
  feedbackOn?: string
}

/**
 * `tiles` in time order (the order made); `recording` renders the capture recording now as the LAST
 * tile; `selected` = the tile whose detail is open (the accent ring); `keyboard` = Q has the lane
 * (the selected tile is Q's focus); `onOpen(id)` = a tile was clicked; `followEnd` = any value that
 * changes when a new capture or draft arrives - the lane scrolls back to its right end then (a manual
 * scroll back stays put until the next change).
 */
/** The session's length: seconds in its first minute ("42s"), then minutes ("3m"). */
export const sessionClock = (since: number, t = Date.now()): string => {
  const sec = Math.max(0, Math.floor((t - since) / 1000))
  return sec < 60 ? `${sec}s` : `${Math.floor(sec / 60)}m`
}
/** The session's clock, ticking - every second in its first minute, then often enough for the minutes. */
export function useSessionClock(since: number | undefined): string {
  const [, tick] = useState(0)
  useEffect(() => {
    if (since === undefined) return
    let t: ReturnType<typeof setTimeout>
    const next = () => { t = setTimeout(() => { tick((n) => n + 1); next() }, Date.now() - since < 60_000 ? 1000 : 5000) }
    next()
    return () => clearTimeout(t)
  }, [since])
  return since === undefined ? '' : sessionClock(since)
}

/** A session between captures: still on - its talk heard - and S starts the next capture. */
export interface LaneBetween {
  /** when the session began (its clock) */
  since: number
  /** the microphone hears the session's talk */
  mic: boolean
  /** ends the handle: a capture recording, or refused */
  onCapture(h: CmdHandle): void
  /** the microphone off: a click asks again (ends the handle when the voice state changed) */
  onMic?(h: CmdHandle): void
}

export function Lane({ tiles, recording, between, selected, keyboard, onOpen, onMenu, followEnd, doneOpen = false, onDoneOpen }: {
  tiles: LaneTile[]
  /** two or more done tiles fold into one Done tile (0.26.1): shown open, or folded */
  doneOpen?: boolean
  onDoneOpen?(open: boolean, doneIds: string[]): void
  recording?: LaneRecording
  /** no capture recording in a session: its own tile, last */
  between?: LaneBetween
  selected?: string
  keyboard?: boolean
  /** ends the handle once the tile's surface is drawn, or it could not be */
  onOpen(id: string, h: CmdHandle): void
  /** a right-click on a tile: its menu */
  onMenu?(e: React.MouseEvent, id: string): void
  followEnd?: unknown
}) {
  const ref = useRef<HTMLDivElement>(null)
  const [fade, setFade] = useState<'' | 'l' | 'r' | 'lr'>('')
  // done tiles: folded into one (two or more), or shown first behind the collapse tile
  const { fold, done, rest } = doneFold(tiles, doneOpen)
  const shown = fold ? (doneOpen ? [...done, ...rest] : rest) : tiles
  const doneFrames = new Set(done.flatMap((t) => t.frames ?? [])).size
  // opening shows the done tiles where they are (the lane's start); folding goes back to the newest end
  const firstOpen = useRef(true)
  useLayoutEffect(() => {
    if (firstOpen.current) { firstOpen.current = false; return }
    const el = ref.current
    // (folding with the group selected: the selection's own scroll shows the group)
    if (el && (doneOpen || selected !== DONE_GROUP)) el.scrollLeft = doneOpen ? 0 : el.scrollWidth
    measure()
  }, [doneOpen])
  const measure = () => {
    const el = ref.current
    if (!el) return
    const left = el.scrollLeft > 1
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1
    setFade(left && right ? 'lr' : left ? 'l' : right ? 'r' : '')
  }
  // a new capture or draft brings the lane back to its right end
  useLayoutEffect(() => {
    const el = ref.current
    if (el) el.scrollLeft = el.scrollWidth
    measure()
  }, [followEnd, tiles.length, !!recording, !!between])
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // Q's arrows and Review all move the selection: keep the selected tile in view - only when it
  // MOVES, so a lane that opens with a tile selected still starts at its newest end
  const was = useRef(selected)
  useEffect(() => {
    if (selected === was.current) return
    was.current = selected
    if (!selected) return
    const el = ref.current?.querySelector<HTMLElement>(`[data-tile="${CSS.escape(selected)}"]`)
    const box = ref.current
    if (!el || !box) return
    // nearest, by hand: scrollIntoView would also scroll the page's ancestors
    const l = el.offsetLeft - box.offsetLeft, r = l + el.offsetWidth
    if (l < box.scrollLeft + 56) box.scrollLeft = Math.max(0, l - 56)
    else if (r > box.scrollLeft + box.clientWidth - 56) box.scrollLeft = r - box.clientWidth + 56
  }, [selected])
  return (
    <div className={`jm-lane${keyboard ? ' keyboard' : ''}`} data-jam-lane="">
      {fade.includes('l') && <span className="jm-lane-edge l" aria-hidden="true" />}
      {fade.includes('r') && <span className="jm-lane-edge r" aria-hidden="true" />}
      <div ref={ref} className="jm-lane-in"
        onScroll={measure}
        onWheel={(e) => { const el = ref.current; if (el && Math.abs(e.deltaY) > Math.abs(e.deltaX)) el.scrollLeft += e.deltaY }}>
        {fold && !doneOpen && (
          <button key={DONE_GROUP} data-tile={DONE_GROUP} data-state="done" data-jam-done="folded"
            className={`jm-card done group${selected === DONE_GROUP ? ' focus' : ''}`}
            onClick={() => { cmd('jam-done-fold', { ...CLICK, arg: 'open' }); onDoneOpen?.(true, done.map((t) => t.id)) }}>
            <JamStateIcon state="done" />
            <span className="tx">
              <span className="t">Done</span>
              <span className="m">{doneLine(done, doneFrames)}</span>
            </span>
          </button>
        )}
        {/* opened: a 44 px circle leads the done tiles - the fold glyph alone, its words in the tooltip (spec 41) */}
        {fold && doneOpen && (
          <Tip key={DONE_CLOSE} label={<b>Fold done</b>}>
            <button data-tile={DONE_CLOSE} data-jam-done="open" aria-label="Fold the done captures"
              className={`jm-card close${selected === DONE_CLOSE ? ' focus' : ''}`}
              onClick={() => { cmd('jam-done-fold', { ...CLICK, arg: 'fold' }); onDoneOpen?.(false, done.map((t) => t.id)) }}>
              <ArrowsInLineHorizontalIcon size={16} />
            </button>
          </Tip>
        )}
        {shown.map((t) => (
          <button key={t.id} data-tile={t.id} data-state={t.state}
            className={`jm-card ${t.state}${selected === t.id ? ' focus' : ''}${fold && t.state === 'done' ? ' unfold' : ''}`}
            onClick={() => onOpen(t.id, cmd('jam-open', CLICK))} onContextMenu={onMenu ? (e) => onMenu(e, t.id) : undefined}>
            <JamStateIcon state={t.state} />
            <span className="tx">
              {/* the whole title, in the shell's own tooltip - only when the tile cuts it short */}
              <Tip label={<span className="jm-tip-title">{t.title}</span>} only={(el) => el.scrollWidth > el.clientWidth + 1}><span className="t">{t.title}</span></Tip>
              {t.tip ? <Tip label={<div className="sh-tip-lines">{t.tip}</div>}><span className="m">{t.line}</span></Tip> : <span className="m">{t.line}</span>}
            </span>
          </button>
        ))}
        {recording ? <CaptureTile {...recording} /> : between ? <BetweenTile {...between} /> : null}
      </div>
    </div>
  )
}

/** The session between captures: the same pulsing dot, "Jam on" and its clock - then Capture (S). One line, like the
 *  recording tile it turns into (spec 40 5c): 44 px, fully round, the same glass, a short divider before Capture. The
 *  pulsing dot already says it listens (spec 41): no words for it; a microphone that is off is a crossed mic alone
 *  after the clock, its tooltip saying so. */
export function BetweenTile({ since, mic, onCapture, onMic }: LaneBetween) {
  const time = useSessionClock(since)
  return (
    <div className="jm-chip between" data-tile="between">
      <span className="live">
        <i className="jm-live-dot" />
        <span className="lead">Jam on</span>
        <span className="time">{time}</span>
        {!mic && (
          <Tip label={<b>Microphone off - click to use it</b>}>
            <button className="mic off" data-jam-mic="off" aria-label="Microphone off - click to use it" onClick={() => { const h = cmd('jam-mic', CLICK); if (onMic) onMic(h); else h.noop('on') }}>
              <MicrophoneSlashIcon size={12} />
            </button>
          </Tip>
        )}
      </span>
      <i className="sep" />
      <button className="go" onClick={() => onCapture(cmd('jam-capture', CLICK))}>Capture<kbd>S</kbd></button>
    </div>
  )
}

/** Excalidraw's laser-pointer tool icon (laserPointerToolIcon, 0.18.1), path for path: a wand with sparks - what
 *  a laser stroke is counted with on the capture tile. */

type CountKey = 'laser' | 'target' | 'clicks' | 'comments' | 'pictures'
/** The tile's counts, in their fixed order: laser first (spec 40 5c). */
export const COUNT_ORDER: { k: CountKey; icon: ReactNode; one: string; many: string }[] = [
  { k: 'laser', icon: <ExLaserIcon size={12} />, one: 'laser stroke', many: 'laser strokes' },
  { k: 'target', icon: <LaserIcon size={12} />, one: 'Target pick', many: 'Target picks' },
  { k: 'clicks', icon: <CursorClickIcon size={11} />, one: 'click', many: 'clicks' },
  { k: 'comments', icon: <CommentIcon size={12} />, one: 'comment', many: 'comments' },
  { k: 'pictures', icon: <ImagesSquareIcon size={12} />, one: 'picture', many: 'pictures' },
]
/** Under this lane width the counts show the first three and "+n" (spec 40 10.15). */
export const NARROW_LANE = 560
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const tipOf = (label: string, k: string) => <><b>{label}</b><span className="k">{k}</span></>

/** One count: its icon and number. A count that moves rolls its digit in (the old one slides up and out, 140 ms) and
 *  wears the tick wash (600 ms); a count that just appeared fades and rises in (CSS). */
function Count({ k, icon, text, label, warn, inv }: { k: CountKey; icon: ReactNode; text: string; label: string; warn?: boolean; inv?: boolean }) {
  const was = useRef(text)
  const [moved, setMoved] = useState<{ from: string; at: number } | null>(null)
  useLayoutEffect(() => {
    if (was.current === text) return
    const from = was.current
    was.current = text
    setMoved({ from, at: performance.now() })
    const t = window.setTimeout(() => setMoved(null), 600)
    return () => window.clearTimeout(t)
  }, [text])
  return (
    <Tip label={<b>{label}</b>} inv={inv}>
      <span className={`stat${warn ? ' warn' : ''}${moved ? ' tick' : ''}`} data-count={k} aria-label={label}>
        {icon}
        <span className="num">
          {moved && <span key={`w${moved.at}`} className="was" aria-hidden="true">{moved.from}</span>}
          <span key={`n${moved?.at ?? 0}`} className={moved ? 'is roll' : 'is'}>{text}</span>
        </span>
      </span>
    </Tip>
  )
}

/** The capture recording now (spec 40 5c, frames 05, 05b, 05c "Picked", 05d): one line, 44 px, fully round, in four
 *  groups split by short dividers - live (the pulsing dot and the time beside it; a crossed mic only when it is off,
 *  a button that asks again) | what you did (the counts that are not zero: laser, target, clicks, comments,
 *  pictures) | Note and its count | Review (the stop square: stop, look it over - ⇧E) and Send, the primary (stop
 *  and send it to the agent - E). No keys on the tile: each button's tooltip says what it does and its key.
 *  The tile only grows: its width eases open as a count appears. After E it reads "Finishing", Review and Send off. */
export function CaptureTile({ time, laser = 0, target = 0, clicks = 0, comments = 0, pictures = 0, picturesMax, notes, noteOn, finishing, mic, onMic, onNote, onStop, onStopReview, stage, feedbackOn }: LaneRecording) {
  const ref = useRef<HTMLDivElement>(null)
  const values: Record<CountKey, number> = { laser, target, clicks, comments, pictures }
  const all = COUNT_ORDER.filter((c) => values[c.k] > 0 || (c.k === 'pictures' && picturesMax))
  // the lane's width: under NARROW_LANE the first three counts and "+n"
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = ref.current
    const lane = el?.closest('.jm-lane') as HTMLElement | null
    if (!el) return
    const check = () => setNarrow((lane?.clientWidth ?? window.innerWidth) < NARROW_LANE)
    check()
    const ro = new ResizeObserver((entries) => {
      check()
      // the tile grew: its end (Send) stays in view - the lane keeps its right end, where the tile is
      if (!entries.some((e) => e.target === el)) return
      const lin = el.closest('.jm-lane-in') as HTMLElement | null
      if (lin) lin.scrollLeft = lin.scrollWidth
    })
    ro.observe(el)
    if (lane) ro.observe(lane)
    return () => ro.disconnect()
  }, [])
  const shown = narrow && all.length > 3 ? all.slice(0, 3) : all
  const hidden = all.slice(shown.length)
  // the tile only grows: a new count eases its width open (200 ms; the counts group gives way, so Note, Review and
  // Send slide right with the edge) - never under reduced motion
  const width = useRef(0)
  const growing = useRef<Animation | null>(null)
  const kinds = `${shown.map((c) => c.k).join(' ')}|${hidden.length}`
  const lastKinds = useRef(kinds)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el || growing.current) return
    const w = el.getBoundingClientRect().width
    const from = width.current
    width.current = w
    const added = kinds !== lastKinds.current
    lastKinds.current = kinds
    if (!added || !from || w <= from + 0.5 || reduced() || typeof el.animate !== 'function') return
    el.classList.add('growing')
    const a = el.animate([{ width: `${from}px` }, { width: `${w}px` }], { duration: 200, easing: 'cubic-bezier(.2, .8, .2, 1)' })
    growing.current = a
    a.onfinish = a.oncancel = () => { growing.current = null; el.classList.remove('growing') }
  })
  const label = (c: (typeof COUNT_ORDER)[number]) => {
    const n = values[c.k]
    if (c.k !== 'pictures' || !picturesMax) return `${n} ${n === 1 ? c.one : c.many}`
    // the 9/3 rule (spec 40 10.18): at 9, picks and I take no more - the rest is kept for the end pictures
    const left = PICTURES.ordinary - n
    return left > 0 ? `${n} pictures - no more from picks or I; ${left} kept for the end` : `${n} pictures - the most a capture takes`
  }
  return (
    <div ref={ref} className={`jm-chip rec${finishing ? ' finishing' : ''}${stage ? ' jm-stage' : ''}`} data-tile="capturing" data-jam-recording="">
      <span className="live" {...(mic === 'on' && !finishing ? { 'data-jam-mic': 'on', 'aria-label': 'Hearing you - words on this Mac' } : {})}>
        {finishing ? <JamStateIcon state="confirming" /> : <i className="jm-live-dot" />}
        <span className="clock">{finishing ? 'Finishing' : time}</span>
        {mic === 'off' && !finishing && (
          <Tip label={<b>Microphone off - click to use it</b>} inv={stage}>
            <button className="mic off" data-jam-mic="off" aria-label="Microphone off - click to use it" onClick={() => { const h = cmd('jam-mic', CLICK); if (onMic) onMic(h); else h.noop('on') }}>
              <MicrophoneSlashIcon size={12} />
            </button>
          </Tip>
        )}
      </span>
      {/* a feedback capture: "Feedback on" over the run's title, 0 px apart, cut at 140 px (spec 41 section 1) */}
      {feedbackOn && <>
        <i className="sep" data-sep="feedback" />
        <Tip label={<span className="jm-tip-title">Feedback on {feedbackOn}</span>} inv={stage} only={(el) => { const b = el.querySelector('b'); return !!b && b.scrollWidth > b.clientWidth + 1 }}>
          <span className="fbon" data-jam-feedback-on=""><small>Feedback on</small><b>{feedbackOn}</b></span>
        </Tip>
      </>}
      {shown.length > 0 && <>
        <i className="sep" data-sep="counts" />
        <span className="counts" data-jam-counts="">
          {shown.map((c) => <Count key={c.k} k={c.k} icon={c.icon} inv={stage} label={label(c)}
            text={c.k === 'pictures' && picturesMax ? `${values.pictures} · max` : String(values[c.k])} warn={c.k === 'pictures' && picturesMax} />)}
          {hidden.length > 0 && (
            <Tip label={<b>{hidden.map(label).join(' · ')}</b>} inv={stage}>
              <span className="stat more" data-count="more">+{hidden.length}</span>
            </Tip>
          )}
        </span>
      </>}
      <i className="sep" />
      <Tip label={tipOf('Add a note', 'N')} inv={stage}>
        <button className={`notebtn${noteOn ? ' on' : ''}`} onClick={() => { const h = cmd('jam-notes', CLICK); onNote(); endAfterFrames(h) }} disabled={finishing} aria-pressed={noteOn}>
          <PencilSimpleIcon size={13} />Note{notes ? <b>{notes}</b> : null}
        </button>
      </Tip>
      <i className="sep" />
      <span className="ends">
        <Tip label={tipOf('Stop and look it over first', '⇧E')} inv={stage}>
          <button className="stop review" data-jam-end="review" onClick={() => { const h = cmd('jam-end-review', CLICK); onStopReview(); endAfterFrames(h) }} disabled={finishing}><i className="sq" />Review</button>
        </Tip>
        <Tip label={tipOf('Stop and send it - the agent starts on it', 'E')} inv={stage}>
          <button className="send" data-jam-end="send" onClick={() => { const h = cmd('jam-end', CLICK); onStop(); endAfterFrames(h) }} disabled={finishing}><ArrowUpIcon size={13} />Send</button>
        </Tip>
      </span>
    </div>
  )
}
