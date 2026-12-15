/**
 * Play mode: full-window near-black backdrop, ONE device shell centered at
 * the chosen viewport's exact CSS pixels, scaled to fit - or `fill`, where the frame IS
 * the window. The device hosts a single stage iframe that swaps frames in place.
 *
 * The prototype is a first-class review surface (prototype-review): the top-right pill is
 * the SAME glass toolbar as the canvas (board · comment · laser · device · theme · hide ·
 * collapse · exit), the stage runs the SAME laser/comment/anchor controller as canvas
 * frames, and comments anchor to the walked frame. Chrome is shown unless Hide-UI (H) is
 * on - no auto-fade, no hover magic. The bottom-left navigator (restart · prev · i/N ·
 * next) stays prototype-only.
 */
import { setStageSize } from './stage-size.ts'
import { onTopChange, usable } from './inset.ts'
import { onImmersiveChange, tight as tightNow } from './immersive.ts'
import { MOTION } from '../../shared/immersive.ts'
import { frameLoaded, frameReady, onFrameMessage, stageNavigated } from './jam-capture.ts'
import { jamKey, jamRepeat } from './jam-keys.ts'
import { letGoOfTile } from './jam-state.ts'
import { JamButton } from './jam-session.tsx'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { useStore, BOARD_POLICY, BRANDING, CONFIG, PUBLISHED, SOURCE_REVEALED, boardLabel, boardLocked, cap, fetchBoardNames, SLIDE_INTRINSIC, stoppedFor, type FrameEntry, type Play, type Stage } from './store.ts'
import { exportPdf } from './pdf-export.tsx'
import { NO_COMMENTS_HERE, useComments } from './comments-store.ts'
import { UNPLACED } from './hash.ts'
import { toggleLaserComment } from './comment-keys.ts'
import { isNoteAnchor } from './notes.ts'
import { slideSize } from '../const.ts'
import { stranded } from './api.ts'
import { poweredByUrl } from '../../shared/utm.ts'
import { recorder } from './recorder.ts'
import { perfSeams } from './recorder-seams.ts'
import { cmd, endAfterFrames, endOnStage, keysOf, type CmdOpts } from './commands.ts'
import { navigatedByHand } from './goto.ts'
import { cancelPlayEntry, exitPlay, onSlide, playNeighbours, noWayOut, pickPlayVariant, playCtl, playFrames, playPlace, restartPlay, pickPlayDevice, setPlayDevice, setPlayTheme, stepPlay, switchPlayBoard, switchPlayVariant, playVariants } from './play-ops.ts'
import { dismissFailed, holdIframe, iframeLoaded, liveIframe, postStage, recordOf, sayFailed, SLOW_MS, stageSaid, takeSaid } from './play-stage.ts'
import { Tip } from './Tip.tsx'
import { useBar } from './folded.ts'
import { keyAllowed } from '../frame-host/keys.js'
import { CommentButton, DevicePicker, HideUIButton, isHideUI, LaserButton, LaserPenButton, Popover, ThemePicker, toggleHideUI, usePopover } from './Toolbar.tsx'
import { laserKeyDown, laserOffBy, laserOn } from './laser.ts'
import { mountLaserLayer } from './laser-layer.ts'
import { frameHost } from './laser-hosts.ts'
import { cardSelectAll, DraftComposer, Pins, placePins, ThreadCard } from './Comments.tsx'
import { ArrowLeftIcon, ArrowRightIcon, BrowsersIcon, CaretIcon, CheckIcon, ExportIcon, GridIcon, PanelFilledIcon, MarverMark, PanelHollowIcon, ReloadIcon, SpecDocIcon, XIcon } from './icons.tsx'
import { deviceLabel } from './devices.tsx'
import { frameAddress } from '../../shared/where.ts'

export { enterFocus, enterLink, enterPlay, enterSlides, playAcross, playCtl, playEntering, playLink, playOps } from './play-ops.ts'

const commentsStore = () => useComments.getState()

/** Board switcher dropdown in the play pill - the shared glass popover. */
function BoardMenu({ current }: { current: string }) {
  const pop = usePopover()
  const [names, setNames] = useState<string[]>([current])
  useStore((s) => s.boardTitles)   // labels follow titles (the fetch below refreshes them)
  // refreshed on every open - agents create boards while you present
  useEffect(() => { if (pop.open) fetchBoardNames().then(setNames).catch(() => {}) }, [pop.open])
  return (
    <div className="sh-theme" ref={pop.boxRef}>
      <Tip side="bottom" label={<b>Switch board</b>}>
        <button className="sh-pill-btn bd" onClick={pop.toggle}>
          {boardLabel(current)}
          <CaretIcon size={11} style={{ transform: pop.open ? 'rotate(180deg)' : undefined }} />
        </button>
      </Tip>
      <Popover pop={pop} dark>
        {names.map((n) => (
          <button key={n} onClick={() => { pop.setOpen(false); switchPlayBoard(n, cmd('play-board', { via: 'click', in: 'pill', board: n })) }}>
            <span>{boardLabel(n)}</span>
            {n === current && <CheckIcon size={13} className="chk" />}
          </button>
        ))}
      </Popover>
    </div>
  )
}

/** The comment overlay over the single stage frame (prototype-review Phase 2). Per-frame:
 *  it shows only threads on the walked frame (play.at) and follows the walk. It sits inset:0
 *  inside the device wrapper (no JS coordinates - it tracks the centered stage for free);
 *  pins/cards are placed in the scaled stage space, #4/#5 highlight is driven into the frame. */
function PlayComments({ stage, frameId, vp, dw, dh, ready }: {
  stage: number
  frameId: string
  vp: { width: number; height: number }
  dw: number; dh: number; ready: number
}) {
  const show = useComments((s) => s.show)
  const showAnchor = useComments((s) => s.showAnchor)
  const active = useComments((s) => s.active)
  const draft = useComments((s) => s.draft)
  const allThreads = useComments((s) => s.threads)
  // a thread on a sticky note (spec 18) belongs to the canvas: the stage has no notes, and its
  // anchor must never be handed to inspect.js (a same-named frame element would match)
  const threads = allThreads.filter((t) => t.frame === frameId && !t.resolved && !isNoteAnchor(t.anchor))
  const anchored = threads.filter((t) => (t.anchor as any)?.el)
  // each thread's attach point in the frame's px - null when its element is gone
  const [points, setPoints] = useState<Record<string, { x: number; y: number } | null>>({})
  const sx = vp.width ? dw / vp.width : 1
  const sy = vp.height ? dh / vp.height : 1

  // resolve anchors against the stage's current frame; re-ask on a slow interval (the
  // stage swaps in place, so the DOM under an anchor can change without a remount)
  useEffect(() => {
    const win = liveIframe()?.contentWindow
    if (!win || !anchored.length) { setPoints({}); return }
    const ask = () => win.postMessage({ type: 'sh:resolve-anchors', anchors: anchored.map((t) => ({ key: t.id, anchor: t.anchor })) }, location.origin)
    const onMsg = (e: MessageEvent) => {
      // reject a reply from a frame we already walked off (data.id is the frame that resolved)
      if (e.source !== win || e.origin !== location.origin || e.data?.type !== 'sh:anchor-rects' || e.data.id !== frameId) return
      const next: typeof points = {}
      for (const r of e.data.rects ?? []) next[r.key] = r.orphan ? null : r.point
      setPoints((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
    }
    window.addEventListener('message', onMsg)
    ask()
    // a silent walk swaps the stage a frame or two AFTER frameId changes; ask again quickly
    // so pins/highlight land within ~1s instead of waiting on the 3s poll (the frame drops
    // stale replies by id, so an early ask against the old DOM is harmless)
    const t1 = setTimeout(ask, 250)
    const t2 = setTimeout(ask, 700)
    const iv = setInterval(ask, 3000)
    return () => { clearTimeout(t1); clearTimeout(t2); clearInterval(iv); window.removeEventListener('message', onMsg) }
  }, [frameId, anchored.map((t) => `${t.id}:${JSON.stringify(t.anchor)}`).join(','), stage, ready])

  // #4/#5: drive the persistent element highlight into the frame - the composing draft, or
  // the open thread's anchor. null clears it. The frame guards against a stage-swap race;
  // `ready` re-drives it after a stage reload wiped the frame's lock.
  useEffect(() => {
    const win = liveIframe()?.contentWindow
    if (!win) return
    // only while the thread is active (or composing) AND pins are shown AND element focus is
    // on (⇧T) - closing, ⇧C, or dimming focus clears it
    const at = !show || !showAnchor ? null : (draft?.frame === frameId && !isNoteAnchor(draft.anchor) ? draft.anchor
      : (active ? (threads.find((t) => t.id === active && (t.anchor as any)?.el)?.anchor ?? null) : null))
    win.postMessage({ type: 'sh:highlight-anchor', frame: frameId, anchor: at ?? null }, location.origin)
  }, [active, draft, show, showAnchor, frameId, stage, points, ready, JSON.stringify(threads.find((t) => t.id === active)?.anchor ?? null)])

  if (!show) return null

  // the canvas's placement, in the stage's screen px: the same points, the same column
  const stagePoints = new Map<string, { x: number; y: number } | null>()
  const orphans = new Set<string>()
  for (const t of anchored) {
    const p = points[t.id]
    if (p === null) orphans.add(t.id)
    stagePoints.set(t.id, p ? { x: p.x * sx, y: p.y * sy } : null)
  }
  const placed = placePins(threads, stagePoints, dw, 1)
  const activeThread = threads.find((t) => t.id === active)
  const draftAt = draft?.frame === frameId && !isNoteAnchor(draft.anchor) ? (() => {
    const a = draft.anchor as any
    return { x: ((a?.rect?.x ?? 0) + (a?.pos?.fx ?? .5) * (a?.rect?.w ?? 0)) * sx, y: ((a?.rect?.y ?? 0) + (a?.pos?.fy ?? .5) * (a?.rect?.h ?? 0)) * sy }
  })() : null

  return (
    <div className="sh-play-comments">
      <Pins threads={threads} placed={placed} orphans={orphans} inv={1} active={active} />
      {activeThread && <ThreadCard key={active!} thread={activeThread} at={placed.get(activeThread.id)!} bounds={{ w: dw, h: dh }} stage />}
      {draftAt && <DraftComposer at={draftAt} bounds={{ w: dw, h: dh }} hue={(draft?.anchor as any)?.el?.hue} />}
    </div>
  )
}

/** How a frame sits in the window: the stage's own pixels (`vp`), and the whole-pixel box it is drawn in. */
function layoutOf(play: Play, board: string, entry: FrameEntry | undefined, win: { w: number; h: number }, tight: boolean) {
  const fill = play.device === 'fill', slides = !!play.slides
  // the mode's shape: focus is single-frame; the doc preset (reading width,
  // page ground) applies when the board's declared type is doc
  const docPreset = !!play.focus && BOARD_POLICY[board]?.type === 'doc'
  // doc preset: reading width, natural document scrolling - the iframe takes the
  // window's height at min(width, 860) CSS pixels, unscaled, and scrolls itself
  // a slide - in slides mode, or a slide frame met in present or focus - is a fixed stage:
  // the iframe is always its own stage (its declared viewport, else 1280×720), scaled to the
  // window UP as well as down, so a projector shows it at full size and the frame never scales
  // itself. 'fill' fits it edge to edge; otherwise it leaves room for the chrome. A slide never
  // reflows - a device preset has nothing to change on a fixed stage.
  const stage = (entry && slideSize(entry, CONFIG.viewports)) ?? (slides ? SLIDE_INTRINSIC : null)
  const vp = stage ? { width: stage.width, height: stage.height }
    : docPreset ? { width: Math.min(win.w, 860), height: win.h }
    : fill ? { width: win.w, height: win.h }
    : CONFIG.viewports[play.device] ?? Object.values(CONFIG.viewports)[0]
  // spec 32 C4: shown, today's margins; Hide UI on (`tight`), 24 px in both axes in every host - fill and the doc preset
  // have none either way, and grow with `win`
  const scale = stage ? Math.max(0.05, fill ? Math.min(win.w / vp.width, win.h / vp.height)
      : tight ? Math.min((win.w - 24) / vp.width, (win.h - 24) / vp.height)
      : slides ? Math.min((win.w - 48) / vp.width, (win.h - (chromeOf(board) === 'none' ? 48 : 88)) / vp.height)
      : Math.min((win.w - 96) / vp.width, (win.h - 128) / vp.height))
    : docPreset || fill ? 1
    : tight ? Math.min(1, (win.w - 24) / vp.width, (win.h - 24) / vp.height)
    : Math.min(1, (win.w - 96) / vp.width, (win.h - 128) / vp.height)
  // whole-pixel wrapper + per-axis scale so the iframe lands exactly on its edges -
  // fractional sizes left subpixel seams glowing at the corners on dark frames
  // `fixed`: the stages whose width and height scale together get the FLIP (C5.2): a slide stage (under fill too) and a
  // device; responsive fill and the doc preset only grow in height while the iframe reflows - a FLIP would squash the
  // live frame
  return { vp, dw: Math.round(vp.width * scale), dh: Math.round(vp.height * scale), stage: !!stage, fill, docPreset, fixed: !!stage || !(docPreset || fill) }
}
type Layout = ReturnType<typeof layoutOf>
const chromeOf = (board: string): 'full' | 'minimal' | 'none' => { const c = BOARD_POLICY[board]?.chrome; return c === 'none' || c === 'minimal' ? c : 'full' }

/** Play on screen, and whatever loads behind it (play-stage.ts). Entering, only the candidate is here, hidden: the canvas
 *  stays in view and in hand until it is the stage. */
export function PlayOverlay() {
  const play = useStore((s) => s.play)
  const { live, next, failed } = useStore((s) => s.playStage)
  // Esc while the entry loads takes it back; the canvas hears the key too, as it always does
  const asking = useStore((s) => !!s.playStage.asking)
  const entering = (!!next && !next.parked && !live) || (asking && !live)
  useEffect(() => {
    if (!entering) return
    const back = (e: KeyboardEvent) => { if (e.key === 'Escape' && keyAllowed(e)) cancelPlayEntry({ via: 'key', in: 'shell', keys: 'Escape' }) }
    window.addEventListener('keydown', back)
    return () => window.removeEventListener('keydown', back)
  }, [entering])
  return (
    <>
      {(live || next) && <PlayView play={live ? play : null} live={live} next={next} />}
      {failed && (
        <div className="sh-play-failed" role="status">
          <span>{failed.message}</span>
          <button onClick={() => { cmd('play-update', { via: 'click', in: 'pill' }); failed.retry() }}>Try again</button>
          <button aria-label="Dismiss" onClick={() => { cmd('notice-dismiss', { via: 'click', in: 'pill' }); dismissFailed() }}><XIcon size={13} /></button>
        </div>
      )}
    </>
  )
}

/** One stage document in its device. The iframe's address is frozen: navigation happens INSIDE the stage; device and
 *  theme changes must never reload it (a phone does not remount when you flip dark mode). */
function StageDoc({ stage, play, next, at, away, setAway }: { stage: Stage; play: Play; next: boolean; at: Layout; away: boolean; setAway: (a: boolean) => void }) {
  const { vp, dw, dh } = at
  return (
    // the one behind is laid out at its final size and place, with no pointer and no focus; a stage with nothing to show
    // yet (a page opening straight into play) leaves play's ground alone, never an empty device
    <div className={`dev${next ? ' next' : ''}`} data-theme={play.theme} inert={next} data-up={stage.up || away ? '' : undefined} style={{ width: dw, height: dh }}>
      <iframe
        ref={(el) => holdIframe(stage.id, el)}
        src={stage.src}
        onLoad={(e) => {
          const f = e.currentTarget
          iframeLoaded(stage, f)
          if (liveIframe() === f) { setAway(stranded(f)); frameLoaded('stage', f) }
        }}
        title="play"
        style={{ width: vp.width, height: vp.height, transform: `scale(${dw / vp.width}, ${dh / vp.height})` }}
      />
      {/* its canvas is away from this address: one calm line, the banner says the rest */}
      {away && <div className="sh-stranded"><span>Waiting for this canvas</span></div>}
    </div>
  )
}

function PlayView({ play, live, next }: { play: Play | null; live: Stage | null; next: Stage | null }) {
  // the view below the Mac app's strip when the shell took the inset (inset.ts): fill, the doc preset and every fit
  const [win, setWin] = useState(() => { const u = usable(); return { w: u.width, h: u.height } })
  // spec 32 C4: play's 24 px margins - Hide UI on in play (immersive.ts `tight`: in the app, at main's answer)
  const [tight, setTight] = useState(tightNow)
  // spec 32 C5.2: the stage's FLIP on a re-fit C4 causes - its rect before the re-fit, read as it changes
  const rootRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement>(null)
  const flipFrom = useRef<{ width: number; height: number } | null>(null)
  const flipping = useRef<{ end: () => void } | null>(null)
  const fixedRef = useRef(false)
  const sizeRef = useRef({ w: 0, h: 0 })
  const [stageReady, setStageReady] = useState(0)         // bumps on each sh:stage-ready (a new document, a reload) - re-drives the highlight
  const [away, setAway] = useState(false)                 // the stage shows another project's "another canvas" page (A1.11)

  // the laser's layer (spec 40 10.3): the stage's last child, over the frame and under play's comments - the stage
  // itself never sees the pointer while the laser is on, so a stroke never clicks it or advances a slide
  const playing = !!play
  useEffect(() => {
    const el = stageRef.current
    if (!el || !playing) return
    return mountLaserLayer(el, frameHost('play', liveIframe, () => useStore.getState().play?.at))
  }, [playing])

  useEffect(() => {
    const onResize = () => { const u = usable(); setWin({ w: u.width, h: u.height }) }
    window.addEventListener('resize', onResize)
    // spec 32 C4: `win` follows the play inset (onTopChange) and the margins `tight` - one refit for main's one answer
    // (the two land in one turn and render once). A fixed stage's rect is read first, for its FLIP (C5.2): mid-FLIP it
    // is the size it shows now, so a reversal starts from there
    const refit = () => {
      if (fixedRef.current && stageRef.current) { const r = stageRef.current.getBoundingClientRect(); flipFrom.current = { width: r.width, height: r.height } }
      onResize()
      setTight(tightNow())
    }
    const offTop = onTopChange(refit)
    const offTight = onImmersiveChange(refit)
    return () => { window.removeEventListener('resize', onResize); offTop(); offTight(); flipping.current?.end() }
  }, [])

  // spec 32 C5.2: a fixed stage re-fit by C4 (the play inset, the margins) animates as a FLIP - it starts at
  // scale(prev/next) at its new whole-pixel size and runs to none over the stage's time; `.flip` holds the inner .dev's
  // own size transition off, so one animation resizes it. Ended by the transform's transitionend, or the time + 50 ms;
  // a newer re-fit mid-FLIP starts again from the rect it shows (read before the re-fit); leaving play drops it at once;
  // a stage that is no longer fixed (responsive fill, the doc preset - picked mid-FLIP) drops it at once too: it never FLIPs
  useLayoutEffect(() => {
    if (!fixedRef.current) flipping.current?.end()
    const from = flipFrom.current
    flipFrom.current = null
    const el = stageRef.current, root = rootRef.current
    const { w, h } = sizeRef.current
    if (!from || !el || !root || !w || !h || (Math.abs(from.width - w) < 0.5 && Math.abs(from.height - h) < 0.5)) return
    flipping.current?.end()
    if (matchMedia('(prefers-reduced-motion: reduce)').matches) return   // C5.4: instant
    const m = tightNow() ? MOTION.out : MOTION.back
    root.classList.add('flip')
    el.style.transition = 'none'
    el.style.transform = `scale(${from.width / w}, ${from.height / h})`
    void el.getBoundingClientRect()
    el.style.transition = `transform ${m.stage}ms ${m.stageEase}`
    el.style.transform = 'none'
    let timer: ReturnType<typeof setTimeout> | undefined
    const onEnd = (e: TransitionEvent) => { if (e.target === el && e.propertyName === 'transform') f.end() }
    const f = {
      end: () => {
        clearTimeout(timer)
        el.removeEventListener('transitionend', onEnd)
        root.classList.remove('flip')
        // cancelled, not only cleared: under the default `all 0s` a running transform transition whose end is unchanged
        // runs on, so `none` is flushed first - an end mid-FLIP (fill picked, play left) leaves no scale behind
        el.style.transition = 'none'; el.style.transform = 'none'
        void el.getBoundingClientRect()
        el.style.transition = ''; el.style.transform = ''
        if (flipping.current === f) { flipping.current = null; setStageReady((n) => n + 1) }   // the comments overlay re-measures
      },
    }
    el.addEventListener('transitionend', onEnd)
    timer = setTimeout(f.end, m.stage + 50)
    flipping.current = f
  })

  const frames = useStore.getState().manifest?.frames
  const entry = (at: string, st: Stage) => frames?.find((f) => f.id === at) ?? st.frame
  // the stage on screen follows `play`; the one behind has what it was asked for
  const here = play && live ? layoutOf(play, live.board, entry(play.at, live), win, tight) : null
  const coming = next ? layoutOf(next.play, next.board, entry(next.play.at, next), win, tight) : null
  const at = (here ?? coming)!
  fixedRef.current = !!here?.fixed
  sizeRef.current = { w: at.dw, h: at.dh }
  // (a capture reads what the stage is: the size a frame seen here is pictured at - published after this layout)
  if (play && here) {
    const w = Math.round(here.vp.width), h = Math.round(here.vp.height), shown = play.at
    queueMicrotask(() => { if (useStore.getState().play?.at === shown) setStageSize(shown, w, h) })
  }
  const slides = !!play?.slides
  const ground = here ? `sh-play${live!.cut ? ' cut' : ''}${here.fill || here.docPreset ? ' fill' : ''}${here.docPreset ? ` doc t-${play!.theme}` : ''}` : 'sh-play-ahead'

  return (
    <div ref={rootRef} className={ground}>
      {/* device + comment overlay share ONE flex-centered box; the overlay is inset:0 over
          it (a sibling of the clipping .dev, so a thread card is never eaten by overflow) */}
      <div ref={stageRef} className="sh-play-stage" style={{ width: at.dw, height: at.dh }}
        onClick={slides ? (e) => {
          // background advance: never from a design frame, nor on controls, links, media, comments, or goto targets
          if (!onSlide(play.at)) return
          const t = e.target as Element
          if (t.closest('a, button, input, textarea, select, video, [contenteditable], [data-goto], .cm-card, .cm-pin, .cm-stack, .sh-pill')) return
          stepPlay(1, { via: 'click', in: 'stage' })
        } : undefined}>
        {/* the live one first, always: what reads the stage by its place (a live picture, the recorder) finds it */}
        {live && play && <StageDoc key={live.id} stage={live} play={play} next={false} at={here!} away={away} setAway={setAway} />}
        {next && <StageDoc key={next.id} stage={next} play={next.play} next at={coming!} away={false} setAway={setAway} />}
        {live && play && <PlayComments key={live.board} stage={live.id} frameId={play.at} vp={here!.vp} dw={here!.dw} dh={here!.dh} ready={stageReady} />}
        {/* the laser's layer is the stage's last child (laser-layer.ts, mounted above): inside .sh-play-stage, so a
            live picture of the stage stays eligible (spec 40 10.14) */}
      </div>
      {live && play && <PlayChrome play={play} live={live} at={here!} bump={() => setStageReady((n) => n + 1)} setAway={setAway} />}
    </div>
  )
}

/** What speaks and acts for the stage on screen: its messages, the keys, the pills. One for the whole session - a stage
 *  that takes another's place is heard from here on, what it said while it loaded first. */
function PlayChrome({ play, live, at, bump, setAway }: { play: Play; live: Stage; at: Layout; bump: () => void; setAway: (a: boolean) => void }) {
  // A6/A7: a controlled frame edit while play is open never auto-reloads the live stage
  // (that would destroy the user's session mid-prototype). It records playUpdateRevision;
  // we surface an "Update ready" affordance, and applyPlayUpdate opens a fresh stage at its
  // current position, behind this one, on an explicit click.
  const playUpdateRevision = useStore((s) => s.playUpdateRevision)
  const shown = useStore((s) => s.stageShown)
  useStore((s) => s.nodes)                                // the prototype's list is the board's, as it is
  const laser = useStore((s) => s.laser)
  const commentMode = useComments((s) => s.commentMode)
  const playShowAnchor = useComments((s) => s.showAnchor)
  const [pillOpen, setPillOpen] = useBar('play')          // collapse (pill -> re-open fab), like the canvas
  const board = live.board
  const focus = !!play.focus
  const slides = !!play.slides
  const { fill, docPreset, vp } = at
  const deckChrome = chromeOf(board)
  const trimmed = slides && deckChrome !== 'full'   // minimal|none: strip the present tools
  const locked = boardLocked(board)
  const shut = noWayOut()
  const applyUpdate = () => { cmd('play-update', { via: 'click', in: 'pill' }); useStore.getState().applyPlayUpdate() }

  // laser / comment ride the same rail as canvas frames, broadcast to the stage iframe.
  // Re-sent on stage-ready (below) so a stage reload restores the mode.
  const laserInspect = useStore((s) => s.laserInspect)
  useEffect(() => { postStage({ type: 'sh:laser', on: laser, inspect: laserInspect, pointer: laserOn(), t: perfSeams.transition('mode') }) }, [laser, laserInspect])
  useEffect(() => { postStage({ type: 'sh:pick', on: commentMode, quiet: !useComments.getState().showAnchor, t: perfSeams.transition('mode') }) }, [commentMode, playShowAnchor])

  // a step away, imported ahead: the next frame lands in a frame or two
  const near = slides && shown?.at === play.at ? playNeighbours() : []   // a deck's: a prototype's next is the person's choice
  useEffect(() => { if (near.length) recordOf(liveIframe())?.near(near) }, [near.join('|'), live.id])

  // messages from the stage on screen - never from one loading behind it, or one let go of
  const hear = (data: Record<string, any>) => {
    if (!data || typeof data.type !== 'string') return
    const s = useStore.getState()
    // the recorder's (spec 30): every stage message, before the shell acts on it - never consumed here
    perfSeams.stageMessage.emit(data)
    // Jam (spec 27): the stage records like a frame; a key the shell owns comes back as sh:key
    if (onFrameMessage('stage', data)) return
    stageSaid(data)                          // a swap waited for has landed, or not (play-stage.ts)
    // a key the stage forwards: the person's, so a show or link still loading gives way (spec 31 D3) - one a frame's script
    // made up is nobody's (spec 47)
    if (data.type === 'sh:key') { if (data.trusted && typeof data.key === 'string') { navigatedByHand(); jamKey({ key: data.key, shift: !!data.shift, alt: !!data.alt, meta: !!data.meta, ctrl: !!data.ctrl, repeat: !!data.repeat }, 'stage') } return }
    if (data.type === 'sh:stage-ready') {
      frameReady('stage')
      recordOf(liveIframe())?.live()          // seen: entrances may start
      // an iframe reload (registry HMR invalidation) boots at the frozen initial src -
      // resync it to the shell's current truth: navigation, theme, AND review modes
      const p = s.play
      if (p) {
        const on = recordOf(liveIframe())?.at ?? data.at   // (a frame that moved on by itself as it opened is past where it was ready)
        if (typeof on === 'string' && on !== p.at) postStage({ type: 'sh:stage-set', at: p.at })
        postStage({ type: 'sh:set-theme', theme: p.theme })
      }
      postStage({ type: 'sh:laser', on: s.laser, inspect: s.laserInspect, pointer: laserOn() })
      postStage({ type: 'sh:pick', on: commentsStore().commentMode, quiet: !commentsStore().showAnchor })
      bump()                              // a reload wiped the frame's lock; let PlayComments re-drive it
    } else if (data.type === 'sh:stage-shown') {
      // spec 26: the stage committed this frame at this revision - a look on it counts up to there
      if (typeof data.at === 'string')
        useStore.setState({ stageShown: { at: data.at, shown: `${String(data.epoch ?? '')}:${Number(data.doc) || 0}` } })
    } else if (data.type === 'sh:stage-at') {
      const p = s.play
      // a data-goto in the stage, handled there in place (stage/main.tsx:277)
      if (p && typeof data.at === 'string') { endOnStage(cmd('goto', { via: 'click', in: 'stage', frame: data.at }), data.at); stageNavigated(data.at, () => s.setPlay({ ...p, at: data.at })) }
    } else if (data.type === 'sh:stage-exit') {
      playCtl.exit()
    } else if (data.type === 'sh:stage-error') {
      // a frame added after this stage was served is not in its registry: that is an update to take
      // (Update serves a fresh stage), not an error
      if (/^unknown frame id/.test(String(data.message ?? ''))) useStore.setState({ playUpdateRevision: 'new frame' })
      else {
        if (!data.kept) useStore.setState({ stageShown: null })   // an error card holds the stage now: nothing on it counts as seen
        if (!s.playStage.failed) s.toast(`play: ${String(data.message ?? 'frame error')}`)   // else said already, with a way to try again
        recorder.error({ source: 'stage', message: data.message })
      }
    } else if (data.type === 'sh:stage-key') {
      if (!data.trusted) return
      navigatedByHand()   // the person's key or click on the stage (spec 31 D3)
      if (data.meta && data.key === '/') { cmd('toolbar', { via: 'key', in: 'stage', keys: 'Meta+/' }); toggleCollapse() }
      // the stage's background click, posted as Space, says so (#50)
      else handleKey(String(data.key), String(data.code), !!data.alt, data.origin === 'click' ? { via: 'click', in: 'stage' } : { via: 'key', in: 'stage', keys: keysOf({ key: String(data.key), alt: !!data.alt }) }, { repeat: !!data.repeat, trusted: true })
    } else if (data.type === 'sh:picked') {
      // comment pick from the stage: stage the draft on the walked frame (its canvas
      // node when one is on this board, so the thread also lands on the canvas). Stamp
      // it with the frame the pick actually came FROM (data.id) and drop it if that no
      // longer matches the shell frame - a click that landed mid-swap on stale DOM.
      const c = commentsStore()
      if (c.active) c.setActive(null)
      if (!c.commentMode) return
      const at = String(data.id ?? '')
      if (!at || at !== s.play?.at) return
      const n = s.nodes.find((x) => x.frame === at && !x.missing)
      cmd('comment-pick', { via: 'click', in: 'stage', frame: at })
      c.setDraft({ kind: 'frame', nodeKey: n?.key ?? '', frame: at, anchor: data.anchor })
    } else if (data.type === 'sh:frame-down') {
      const c = commentsStore()
      if (c.active) { cmd('thread-close', { via: 'click', in: 'stage' }); c.setActive(null) }
      letGoOfTile({ via: 'click', in: 'stage' })   // a click in the prototype closes the review open over it, as on the canvas
    } else if (data.type === 'sh:laser-copy') {
      // a Target click in the prototype (`sh:laser-copy`, its plumbing name): copy the element's address ([board ▸
      // scene] + frame file + css path) and confirm in the frame's own hover label and a toast, like the canvas
      const at = s.play?.at
      const f = at ? s.manifest?.frames.find((x) => x.id === at) : undefined
      // drop a stale post that outran a stage swap (the sender echoes its frame id)
      if (f && String(data.id ?? '') === at) {
        const addr = frameAddress(s.board, f, data)
        const h = cmd('laser-copy', { via: 'click', in: 'stage', frame: at })
        navigator.clipboard.writeText(addr).then(
          () => { h.done(); postStage({ type: 'sh:copy-ok', seq: data.seq }); s.toast('address copied') },
          () => { h.fail('clipboard-blocked'); s.toast("couldn't copy - click once more") })
      }
    }
  }

  useEffect(() => {
    const onMsg = (e: MessageEvent) => { if (e.source === liveIframe()?.contentWindow && (!e.origin || e.origin === location.origin)) hear(e.data) }
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])
  // a stage that came in from behind: its document is the capture's and the shell's from now on, and what it said while it
  // loaded - ready, shown, an error - is heard now, in order
  useLayoutEffect(() => {
    if (!live.up) return
    setAway(false)
    frameLoaded('stage', liveIframe())
    for (const d of takeSaid(live.id)) hear(d)
  }, [live.id])
  // one the page opened straight into has no view behind it to keep: said when it takes too long
  useEffect(() => {
    if (live.up) return
    const t = setTimeout(() => sayFailed('This is taking a while to load'), SLOW_MS)
    return () => clearTimeout(t)
  }, [live.id, live.up])

  // shared handler: keys arrive directly (focus in shell) or forwarded by the stage
  /** `trusted`: the person's own key (or the app menu's replay of their choice) - a script's changes what it changes, and
   *  is never told as theirs */
  const handleKey = (key: string, code: string, alt: boolean, how: CmdOpts, k: { repeat?: boolean; menu?: boolean; trusted?: boolean } = {}) => {
    if (key === 'Escape') {
      // a live review mode swallows Escape first (cancel), so it never ejects you from
      // the prototype mid-comment; a second Escape (nothing live) exits
      const c = commentsStore()
      const s = useStore.getState()
      // the laser (spec 40 10.3): an open comment card or draft closes first (below), then the laser turns off
      if (laserOn() && !(c.commentMode || c.active || c.draft)) { const h = cmd('escape', how); laserOffBy(h); endAfterFrames(h); return }
      if (c.commentMode || s.laser || c.active || c.draft) {
        const h = cmd('escape', how)
        if (c.commentMode || c.active || c.draft) h.step('comments-off')
        if (s.laser) h.step('laser-off')
        c.setMode(false); c.setActive(null); c.setDraft(null); s.setLaser(false)
        endAfterFrames(h)
      }
      // spec 32 C7: a board with no way out (locked, a published deep link) - Escape with nothing live shows the UI again
      else if (noWayOut() && isHideUI()) { cmd('hide-ui', how); toggleHideUI() }
      else exitPlay(how)
      return
    }
    if (key === 'ArrowRight') { stepPlay(1, how); return }
    if (key === 'ArrowLeft') { stepPlay(-1, how); return }
    const p = useStore.getState().play
    if (key === ' ' && p?.slides) { if (onSlide(p.at)) stepPlay(1, how); return }
    if (key === '[') { switchPlayVariant(-1, how); return }
    if (key === ']') { switchPlayVariant(1, how); return }
    if (key === 'r') { restartPlay(how); return }
    if (key === 'h') { cmd('hide-ui', how); toggleHideUI(); return }
    // T: the Target (spec 40: today's "laser" renamed - `laser` is its plumbing name); ⌥T: inspect. L is the laser's
    // L: the laser (spec 40 section 6) - in play, slides and presentations, published too: a tap toggles, a hold draws
    if (key === 'l' && !alt) { laserKeyDown(k, how); return }
    if (key === 't' && !k.repeat) {
      const h = cmd(alt ? 'inspect' : 'laser', how)
      if (!SOURCE_REVEALED) h.noop('stripped')
      else { commentsStore().setMode(false); useStore.getState().toggleLaser(alt); return }
    }
    if (key === 'c') { const c = commentsStore(); const h = cmd('comments', how); if (!c.commentMode && useStore.getState().board === UNPLACED) { h.noop('unplaced'); return useStore.getState().toast(NO_COMMENTS_HERE) } if (!c.commentMode && stoppedFor('Comments need the canvas running')) { h.noop('stopped'); return } if (!c.commentMode) useStore.getState().setLaser(false); c.setMode(!c.commentMode); return }
    if (key === 'C') { const c = commentsStore(); cmd('pins', how); c.setShow(!c.show); return }   // ⇧C hides/shows pins
    if (key === 'T' && !alt) { toggleLaserComment(how); return }   // ⇧T comment outlines (was ⇧L), the shell's one implementation

    if (/^Digit[1-9]$/.test(code)) {
      const names = Object.keys(CONFIG.viewports)
      const idx = Number(code.slice(5))
      const h = cmd('device', how)
      const pick = k.trusted ? pickPlayDevice : setPlayDevice
      if (idx <= names.length) pick(names[idx - 1])
      else if (idx === names.length + 1) pick('fill')
      else h.noop('unknown-device')
    }
    if (key === 'd') {
      if (CONFIG.themes.length > 1) {
        const p = useStore.getState().play!
        setPlayTheme(CONFIG.themes[(CONFIG.themes.indexOf(p.theme) + 1) % CONFIG.themes.length], how)
      } else cmd('theme', how).noop('one-theme')
    }
  }
  /** ⌘/ collapses the toolbar to a re-open fab - same shortcut + ladder as design mode. */
  const toggleCollapse = () => setPillOpen((o) => !o)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!keyAllowed(e)) return   // the one key guard (frame-host/keys.js): never from a field, an editable, an IME composition
      // Jam's keys first - a review open takes the arrows before they step screens
      // with Option a Mac types a symbol (⌥T is "†"): an Alt shortcut is named by the key pressed
      const key = e.altKey && /^Key[A-Z]$/.test(e.code) ? e.code.slice(3).toLowerCase() : e.key
      const menu = !!(e as KeyboardEvent & { menu?: boolean }).menu   // a Mac app menu item's replay (spec 40 10.1)
      const jk = { key, shift: e.shiftKey, alt: e.altKey, meta: e.metaKey, ctrl: e.ctrlKey, menu }
      if (e.repeat ? jamRepeat(jk) : jamKey(jk)) { e.preventDefault(); return }
      if ((e.metaKey || e.ctrlKey) && e.key === '/') { e.preventDefault(); cmd('toolbar', { via: 'key', in: 'shell', keys: keysOf(e) }); toggleCollapse(); return }
      // ⌘A in the open thread's card selects its words, never the whole page (spec 31 C.1)
      if ((e.metaKey || e.ctrlKey) && e.key === 'a' && cardSelectAll()) { e.preventDefault(); cmd('thread-select-all', { via: 'key', in: 'shell', keys: keysOf(e) }); return }
      if (e.metaKey || e.ctrlKey) return
      handleKey(key, e.code, e.altKey, { via: 'key', in: 'shell', keys: keysOf(e, key) }, { repeat: e.repeat, menu, trusted: e.isTrusted || menu })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const names = Object.keys(CONFIG.viewports)
  const list = playFrames()
  const pos = playPlace(play.at)
  const variants = playVariants()
  const title = focus ? (useStore.getState().manifest?.frames.find((f) => f.id === play.at)?.title ?? (play.at.split('/').pop() ?? play.at).replace(/-/g, ' ')) : boardLabel(board)
  const deviceHint = at.stage ? `${vp.width} × ${vp.height} stage · ${fill ? 'edge to edge' : 'fit to the window'}`
    : fill ? 'Fill window' : `${CONFIG.viewports[play.device] ? `${deviceLabel(play.device)} · ` : ''}${vp.width} × ${vp.height} · keys 1-${names.length + 1}`

  return (
    <>
      {/* the slim progress strip: the MINIMAL trim's one affordance - full
          chrome already carries progress in the walker, so no duplicate */}
      {slides && deckChrome === 'minimal' && (
        <div className="sh-slides-strip" aria-label={`slide ${pos + 1} of ${list.length}`}>
          <span className="n">{pos === -1 ? '·' : pos + 1} / {list.length}</span>
          <span className="bar"><i style={{ width: `${list.length > 1 ? Math.max(2, ((pos + 1) / list.length) * 100) : 100}%` }} /></span>
        </div>
      )}

      {/* top-left: brand + place (the present chrome's identity pill). A deep-link
          focus visit names only the frame - single-frame chrome, no board (04 §2.35);
          branding: false strips the mark (invariant 21). */}
      {/* the brand/place pill: in slides it belongs ONLY to a locked deck share
          (the link people open just to view and comment - no canvas door, so
          the pill is what names the deck). Everywhere else the toolbars are
          enough - a prototype session knows what it is playing */}
      {(!slides || (locked && deckChrome !== 'none')) && (
      <nav className={`sh-pill sh-play-pill sh-play-brand${pillOpen ? '' : ' closed'}`} aria-hidden={!pillOpen}>
        {BRANDING && <>
          <a
            className="sh-play-mark"
            href={poweredByUrl(CONFIG.projectName, PUBLISHED ? 'published-canvas' : 'dev-canvas', 'play-brand')}
            target="_blank" rel="noreferrer" aria-label="marver.design"
          >
            <MarverMark size={14} /><span className="wd">Marver</span>
          </a>
          <i className="sep" />
        </>}
        {focus && <SpecDocIcon size={15} style={{ flex: 'none', opacity: .7, marginRight: -2 }} />}
        {!focus && !locked && !PUBLISHED ? <BoardMenu current={board} /> : (
          <Tip side="bottom" label={<b>{CONFIG.projectName ?? title}</b>}>
            <span className="sh-play-title">{title}</span>
          </Tip>
        )}
      </nav>
      )}

      {/* the toolbar. Slides trims it to the doctrine's chrome: comment
          affordance + the canvas door (+ a pending update) - laser, theme,
          device, position, and collapse are present-mode tools. chrome: none
          renders NO pill at all (and no FAB below) - not hidden, absent. */}
      {!(slides && deckChrome === 'none') && (
      <nav className={`sh-pill sh-play-pill${pillOpen ? '' : ' closed'}`} aria-hidden={!pillOpen}>
        {!focus && !slides && list.length > 1 && <>
          <span className="sh-play-pos">{pos === -1 ? '·' : pos + 1} / {list.length}</span>
          <i className="sep" />
        </>}
        <CommentButton />
        {!trimmed && <>
          <LaserButton />
          <LaserPenButton />
          {!PUBLISHED && CONFIG.jam && <JamButton inPlay />}
          <i className="sep" />
          {!docPreset && <DevicePicker value={fill ? 'fill' : play.device} onSelect={(n) => { if (!n) return; cmd('device', { via: 'click', in: 'pill', arg: n }); pickPlayDevice(n) }} includeFill includeSlide={slides} stageOnly={slides} hint={deviceHint} dark />}
          <ThemePicker value={play.theme} onSelect={(t) => setPlayTheme(t, { via: 'click', in: 'pill' })} hint="D" dark />
        </>}
        {playUpdateRevision && <>
          <i className="sep" />
          <Tip side="bottom" label={<><b>Update ready</b><span>an edit landed - reload this prototype</span></>}>
            <button className="sh-pill-btn sh-play-update" onClick={applyUpdate}><ReloadIcon size={13} /><span>Update</span></button>
          </Tip>
        </>}
        {!trimmed && <>
        <i className="sep" />
        <HideUIButton />
        <Tip side="bottom" label={<><b>Collapse toolbar</b><span>H hides everything · ⌘/</span></>}>
          <button className="sh-pill-btn" onClick={() => { cmd('toolbar', { via: 'click', in: 'pill' }); setPillOpen(false) }} tabIndex={pillOpen ? 0 : -1}>
            <PanelFilledIcon size={17} style={{ transform: 'rotate(90deg)' }} />
          </button>
        </Tip>
        </>}
        {/* spec 31: the deck (or the present board) as a PDF, in the theme the stage shows - a dev canvas only */}
        {!focus && !PUBLISHED && (
          <Tip side="bottom" label={<><b>Export PDF</b><span>this board, one page per {slides ? 'slide' : 'frame'}</span></>}>
            <button className="sh-pill-btn" aria-label="Export PDF" onClick={() => void exportPdf(board, { theme: play.theme }, { via: 'click', in: 'pill' })}><ExportIcon size={15} /></button>
          </Tip>
        )}
        {/* the canvas door: absent on a locked board (policy) and on a frame
            deep link (the link's chrome) - not hidden, not rendered */}
        {!shut && (
          <Tip side="bottom" label={<><b>Open in canvas</b><span>Esc</span></>}>
            <button className="sh-pill-btn" data-play-exit="" onClick={() => exitPlay({ via: 'click', in: 'pill' })}><GridIcon size={16} /></button>
          </Tip>
        )}
        {BRANDING && PUBLISHED && !trimmed && (
          <Tip side="bottom" label={<b>Open in app</b>}>
            <a className="sh-pill-btn" href="https://app.marver.design" target="_blank" rel="noopener" aria-label="Open in app">
              <BrowsersIcon size={16} />
            </a>
          </Tip>
        )}
      </nav>
      )}
      {!(slides && deckChrome === 'none') && (
      <Tip side="bottom" label={<><b>Open toolbar</b><span>⌘/</span></>}>
        <button className={`sh-pill-fab${pillOpen ? ' hidden' : ''}`} onClick={() => { cmd('toolbar', { via: 'click', in: 'pill' }); setPillOpen(true) }}
          aria-hidden={pillOpen} tabIndex={pillOpen ? -1 : 0}><PanelHollowIcon size={18} style={{ transform: 'rotate(90deg)' }} /></button>
      </Tip>
      )}

      {!focus && !trimmed && <div className="sh-play-nav">
        <Tip inv label={<><b>Restart</b><span className="k">R</span></>}>
          <button onClick={() => restartPlay({ via: 'click', in: 'pill' })}><ReloadIcon size={14} /></button>
        </Tip>
        <i className="sep" />
        <Tip inv label={<><b>Previous frame</b><span className="k">←</span></>}>
          <button onClick={() => stepPlay(-1, { via: 'click', in: 'pill' })}><ArrowLeftIcon size={14} /></button>
        </Tip>
        <span className="pos">{pos === -1 ? '·' : pos + 1}<em>/</em>{list.length}</span>
        <Tip inv label={<><b>Next frame</b><span className="k">→</span></>}>
          <button onClick={() => stepPlay(1, { via: 'click', in: 'pill' })}><ArrowRightIcon size={14} /></button>
        </Tip>
        {variants.length > 1 && <>
          <i className="sep" />
          {variants.map((v) => (
            <Tip inv key={v.id} label={<><b>{v.title ?? v.id}</b><span className="k">[ ]</span></>}>
              <button className={`vchip${v.id === play.at ? ' on' : ''}`} onClick={() => pickPlayVariant(v.id, { via: 'click', in: 'pill' })}>
                {(v.variant ?? '?').toUpperCase()}
              </button>
            </Tip>
          ))}
          {(() => {
            // chips lead as the stable anchor; the name trails at natural width, so
            // a length change grows the pill rightward instead of shifting the chips
            const c = variants.find((v) => v.id === play.at)
            const full = c ? (c.title ?? (c.id.split('/').pop() ?? '').replace(/^[a-z]-/, '').replace(/-/g, ' ')) : ''
            return <Tip inv label={<b>{full}</b>}><span className="vname">{full}</span></Tip>
          })()}
        </>}
      </div>}
    </>
  )
}
