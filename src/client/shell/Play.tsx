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
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { useStore, BOARD_POLICY, BRANDING, CONFIG, PUBLISHED, SOURCE_REVEALED, boardLabel, boardLocked, cap, fetchBoardNames, modeAllowed, playsAsSlides, SLIDE_INTRINSIC, stoppedFor, type Node } from './store.ts'
import { deckOrder } from './play-order.ts'
import { boardOrder, presentDevice } from '../../shared/export-plan.ts'
import { exportPdf } from './pdf-export.tsx'
import { NO_COMMENTS_HERE, useComments } from './comments-store.ts'
import { UNPLACED } from './hash.ts'
import { toggleLaserComment } from './comment-keys.ts'
import { isNoteAnchor } from './notes.ts'
import { ROUTE, slideSize } from '../const.ts'
import { stranded, withWs } from './api.ts'
import { poweredByUrl } from '../../shared/utm.ts'
import { canvasCtl } from './canvas/ctl.ts'
import { recorder } from './recorder.ts'
import { perfSeams } from './recorder-seams.ts'
import { cmd, endAfterFrames, endOnStage, keysOf, type CmdHandle, type CmdOpts, type CmdName } from './commands.ts'
import { navigatedByHand, revealFrame, switchFor } from './goto.ts'
import { Tip } from './Tip.tsx'
import { keyAllowed } from '../frame-host/keys.js'
import { CommentButton, DevicePicker, HideUIButton, isHideUI, LaserButton, LaserPenButton, Popover, ThemePicker, toggleHideUI, usePopover } from './Toolbar.tsx'
import { laserKeyDown, laserOffBy, laserOn } from './laser.ts'
import { mountLaserLayer } from './laser-layer.ts'
import { frameHost } from './laser-hosts.ts'
import { cardSelectAll, DraftComposer, Pins, placePins, ThreadCard } from './Comments.tsx'
import { ArrowLeftIcon, ArrowRightIcon, BrowsersIcon, CaretIcon, CheckIcon, ExportIcon, GridIcon, PanelFilledIcon, MarverMark, PanelHollowIcon, ReloadIcon, SpecDocIcon } from './icons.tsx'
import { deviceLabel } from './devices.tsx'
import { frameAddress } from '../../shared/where.ts'

const commentsStore = () => useComments.getState()

/** Board-order frame ids playable on the stage (tsx only - html frames are their own
 *  documents and cannot mount into the persistent chain), deduped. */
function playList(): string[] {
  const s = useStore.getState()
  // the export plan's board order (spec 31 #2): the PDF prints the same list, html frames included
  return boardOrder(s.nodes, (n) => s.frameFor(n), { html: false }).map((n) => n.frame)
}

/** Slides mode (v1.5): the deck's play order is the BOARD's reading order -
 *  (y, then x) over slide frames - frozen at entry, so what you see arranged
 *  is what plays, and a mid-show board edit never yanks the presenter. */
let frozenDeck: string[] | null = null
function currentDeck(): string[] {
  if (frozenDeck) return frozenDeck
  const s = useStore.getState()
  const frames = new Map((s.manifest?.frames ?? []).map((f) => [f.id, f]))
  frozenDeck = deckOrder(s.nodes, frames).deck
  return frozenDeck
}

type PlayState = NonNullable<ReturnType<typeof useStore.getState>['play']>

/** Where play is in the deck: the slide's own place, its variant group's, else that of the slide it was left from
 *  (`from`: a slide may link to a design frame, which has no place of its own). -1: none known. */
function deckPlace(p: { at: string; from?: string }): number {
  const deck = currentDeck()
  const own = deck.indexOf(p.at)
  if (own !== -1) return own
  const frames = useStore.getState().manifest?.frames ?? []
  const g = frames.find((f) => f.id === p.at)?.variantGroup
  const twin = g ? deck.findIndex((id) => frames.find((f) => f.id === id)?.variantGroup === g) : -1
  return twin !== -1 || !p.from ? twin : deck.indexOf(p.from)
}
/** Play, moved on to another frame: off the deck it keeps the slide it was left from - in the address too, so Back, a
 *  refresh and a link know it. `from`: the one an address brings back. */
function walked(p: PlayState, at: string, from?: string): PlayState {
  const { from: _, ...rest } = p
  if (!p.slides || deckPlace({ at }) !== -1) return { ...rest, at }
  const left = from ?? currentDeck()[deckPlace(p)]
  return { ...rest, at, ...(left ? { from: left } : {}) }
}
/** On a design frame a click and Space are the visitor's (the stage's own rule, stage/main.tsx): only a slide advances. */
const onSlide = (at: string): boolean => !!useStore.getState().manifest?.frames.find((f) => f.id === at)?.slide

export function enterSlides(over?: { at?: string; from?: string; device?: string; theme?: string }) {
  const s = useStore.getState()
  if (!modeAllowed(s.board, 'slides')) return
  const frames = new Map((s.manifest?.frames ?? []).map((f) => [f.id, f]))
  const { deck, excluded } = deckOrder(s.nodes, frames)
  if (!deck.length) {
    // 0.13.0 let a slides board play its ordinary frames as a prototype - keep
    // that as the fallback so an upgraded (or locked) board never dead-ends
    s.toast('no slide: true frames on this board - playing it as a prototype')
    enterPlay(over, { legacyDeck: true })   // enterPlay never calls back into enterSlides: no recursion
    return
  }
  if (excluded.length) s.toast(`${excluded.length} non-slide frame${excluded.length === 1 ? '' : 's'} on this board won't play in slides mode`)
  frozenDeck = deck
  // a design frame a slide led to (a refresh, a link): opened again with the slide it was left from
  const from = over?.at && over.from && !deck.includes(over.at) && deck.includes(over.from)
    && s.manifest?.frames.some((f) => f.id === over.at && f.kind === 'tsx') ? over.from : undefined
  const at = over?.at && (from || deck.includes(over.at)) ? over.at : deck[0]
  const frame = s.manifest?.frames.find((f) => f.id === at)
  const theme = (over?.theme && CONFIG.themes.includes(over.theme) ? over.theme : undefined) ?? frame?.theme ?? s.viewTheme
  // a slide is a fixed stage: the deck shows it fit to the window ('slide') or edge to edge
  // ('fill'); a viewport a restored link carries is not a slide view, so it lands on the stage
  const device = over?.device === 'fill' ? 'fill' : 'slide'
  s.setPlay({ at, device, theme, slides: true, ...(from ? { from } : {}) })
}

/** Enter play on the current board: first selected node starts, else the first node.
 *  `over` (deep links) can pin the start frame, device, and theme - the start may be any
 *  playable manifest frame, not just a board node: the stage itself allows data-goto to
 *  off-board frames, so a link captured mid-flow must restore to the same screen. */
export function enterPlay(over?: { at?: string; device?: string; theme?: string }, opts?: { legacyDeck?: boolean }) {
  const s = useStore.getState()
  // the lock freezes what open pinned: a board locked to another mode never
  // plays - except the legacy-deck fallback, where the lock pinned `slides`
  // and the prototype IS what 0.13.0 showed for that board
  if (!opts?.legacyDeck && !modeAllowed(s.board, 'present')) return
  const list = playList()
  if (!list.length) { s.toast('nothing to play on this board'); return }
  const overAt = over?.at && s.manifest?.frames.some((f) => f.id === over.at && f.kind === 'tsx') ? over.at : undefined
  const selNode = s.selection.map((k) => s.nodes.find((n) => n.key === k)).find((n): n is Node => !!n && list.includes(n.frame))
  // node is undefined only for an off-board overAt - frame meta then carries the defaults
  const node = (overAt ? s.nodes.find((n) => n.frame === overAt) : undefined)
    ?? (overAt ? undefined : selNode ?? s.nodes.find((n) => list.includes(n.frame)))
  const at = overAt ?? node!.frame
  const frame = s.manifest?.frames.find((f) => f.id === at)
  // device: the link's; else the export plan's rule (spec 31 #2) - the node's width names it, else the frame's
  // declared viewport, else the first
  const device = (over?.device && (CONFIG.viewports[over.device] || over.device === 'fill') ? over.device : undefined)
    ?? presentDevice(node, frame, CONFIG.viewports)!
  const theme = (over?.theme && CONFIG.themes.includes(over.theme) ? over.theme : undefined)
    ?? node?.theme ?? frame?.theme ?? s.viewTheme
  s.setPlay({ at, device, theme })
}

/**
 * Enter Focus - the fourth view mode (01-sharing §6.1): one frame, full screen.
 * Landing on a doc board opens its first frame at the doc preset; a frame deep
 * link (`deep`) may target any playable manifest frame and carries the
 * single-frame chrome - no board name, no canvas door. Presentation, not
 * access: every published board stays reachable by URL (04-solution §2.35).
 */
export function enterFocus(at?: string, over?: { device?: string; theme?: string; deep?: boolean }) {
  const s = useStore.getState()
  // a frame deep link may focus anywhere EXCEPT a board locked away from focus
  // is still allowed - the lock caps THIS board's disclosure, and a deep link
  // into a locked board stays in focus on that frame (01-sharing §6.1 rule 4);
  // a non-deep focus entry respects the lock like any other mode change
  if (!over?.deep && !modeAllowed(s.board, 'focus')) return
  const list = playList()
  const target = at && s.manifest?.frames.some((f) => f.id === at && f.kind === 'tsx') ? at : list[0]
  if (!target) { s.toast('nothing to focus here'); return }
  const frame = s.manifest?.frames.find((f) => f.id === target)
  const node = s.nodes.find((n) => n.frame === target && !n.missing)
  const device = (over?.device && (CONFIG.viewports[over.device] || over.device === 'fill') ? over.device : undefined)
    ?? presentDevice(node, frame, CONFIG.viewports)!
  const theme = (over?.theme && CONFIG.themes.includes(over.theme) ? over.theme : undefined)
    ?? node?.theme ?? frame?.theme ?? s.viewTheme
  s.setPlay({ at: target, device, theme, focus: true, ...(over?.deep ? { deep: true } : {}) })
}

/** Switch boards WITHOUT leaving play: the overlay stays up over the canvas churn, then
 *  a fresh stage mounts at the new board's start (PlayInner is keyed by board). */
async function switchPlayBoard(name: string, h: CmdHandle) {
  const s = useStore.getState()
  if (name === s.board) { h.cancel('same-board'); return }
  const device = s.play?.device               // the device is the viewer's choice - it survives the switch
  // a navigation like any other: a link still reading its board gives way to it, and it to a newer one - which then
  // has the board, the stage and the camera
  if (!await switchFor(name)) { h.cancel('superseded'); return }
  const dev = device && device !== 'slide' ? { device } : undefined   // the deck's own size does not follow to a prototype
  if (playsAsSlides(name)) enterSlides(device ? { device } : undefined)
  else enterPlay(dev)
}

/** Control channel for history restores: the popstate handler steers the mounted stage
 *  without a remount. Assigned by PlayInner; a no-op while play is closed. */
export const playCtl = {
  setAt: (_at: string, _from?: string) => {},
  /** Apply a parsed play hash to the OPEN session - at, device, and theme alike. */
  sync: (_p: { at?: string; from?: string; device?: string; theme?: string }) => {},
  /** Leave play as its own Esc does: then back on the canvas at the frame you ended on */
  exit: () => {},
  /** Leave play and nothing more - no way back to its frame (no fit, no board switch): a notice's click opening something
   *  on the canvas owns what moves next (spec 28 A4.6 r4 #1; code review r2 P1). False on a board with no way out. */
  leave: (): boolean => false,
}

export function PlayOverlay() {
  const play = useStore((s) => s.play)
  const board = useStore((s) => s.board)
  if (!play) return null
  // slides is part of the key: the stage src is frozen at mount (slides=1 rides
  // it), so crossing present↔slides MUST remount - a synced present stage would
  // otherwise keep playing while the URL and store say slides. Focus↔present
  // share a src shape and deliberately keep the live mount.
  return <PlayInner key={play.slides ? `${board}:slides` : board} />
}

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
function PlayComments({ iframe, frameId, vp, dw, dh, ready }: {
  iframe: React.RefObject<HTMLIFrameElement | null>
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
    const win = iframe.current?.contentWindow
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
  }, [frameId, anchored.map((t) => `${t.id}:${JSON.stringify(t.anchor)}`).join(','), iframe, ready])

  // #4/#5: drive the persistent element highlight into the frame - the composing draft, or
  // the open thread's anchor. null clears it. The frame guards against a stage-swap race;
  // `ready` re-drives it after a stage reload wiped the frame's lock.
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!win) return
    // only while the thread is active (or composing) AND pins are shown AND element focus is
    // on (⇧T) - closing, ⇧C, or dimming focus clears it
    const at = !show || !showAnchor ? null : (draft?.frame === frameId && !isNoteAnchor(draft.anchor) ? draft.anchor
      : (active ? (threads.find((t) => t.id === active && (t.anchor as any)?.el)?.anchor ?? null) : null))
    win.postMessage({ type: 'sh:highlight-anchor', frame: frameId, anchor: at ?? null }, location.origin)
  }, [active, draft, show, showAnchor, frameId, iframe, points, ready, JSON.stringify(threads.find((t) => t.id === active)?.anchor ?? null)])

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

function PlayInner() {
  const play = useStore((s) => s.play)
  const board = useStore((s) => s.board)
  // A6/A7: a controlled frame edit while play is open never auto-reloads the live stage
  // (that would destroy the user's session mid-prototype). It records playUpdateRevision;
  // we surface an "Update ready" affordance, and applyPlayUpdate bumps playNav to reload
  // the stage at its current position on an explicit click.
  const playUpdateRevision = useStore((s) => s.playUpdateRevision)
  const playNav = useStore((s) => s.playNav)
  const laser = useStore((s) => s.laser)
  const commentMode = useComments((s) => s.commentMode)
  const playShowAnchor = useComments((s) => s.showAnchor)
  const iframeRef = useRef<HTMLIFrameElement>(null)
  // the src is frozen at mount - navigation happens INSIDE the stage; device and theme
  // changes must never reload it (a phone does not remount when you flip dark mode)
  const slParams = (p: { slides?: boolean }) => p.slides
    ? `&slides=1${BOARD_POLICY[useStore.getState().board]?.transition === 'none' ? '&tr=none' : ''}`
    : ''
  // the stage runs the project's frames: its URL names the workspace like a frame's (A1.11)
  const src = useRef(play ? withWs(`${ROUTE}/stage/?at=${encodeURIComponent(play.at)}&theme=${encodeURIComponent(play.theme)}${slParams(play)}`) : '')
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
  const [pillOpen, setPillOpen] = useState(true)          // collapse (pill -> re-open fab), like the canvas
  const [stageReady, setStageReady] = useState(0)         // bumps on each sh:stage-ready (reload) - re-drives the highlight
  const [away, setAway] = useState(false)                 // the stage shows another project's "another canvas" page (A1.11)
  const fill = play?.device === 'fill'
  // the mode's shape: focus is single-frame; the doc preset (reading width,
  // page ground) applies when the board's declared type is doc; lock and deep
  // links both drop the canvas door (lock as policy, deep as the link's chrome)
  const focus = !!play?.focus
  const slides = !!play?.slides
  const rawChrome = BOARD_POLICY[board]?.chrome
  const deckChrome = rawChrome === 'none' || rawChrome === 'minimal' ? rawChrome : 'full'
  const trimmed = slides && deckChrome !== 'full'   // minimal|none: strip the present tools
  const docPreset = focus && BOARD_POLICY[board]?.type === 'doc'
  const locked = boardLocked(board)
  // a frame deep link is presentation, not access (01-sharing §3.5) - on a PUBLISHED canvas. In dev
  // the visitor is the owner, who followed an agent's link: the way back to the canvas stays.
  const noDoor = locked || (!!play?.deep && PUBLISHED)
  // read by the key handler, which is bound once (spec 32 C7)
  const noDoorRef = useRef(noDoor)
  noDoorRef.current = noDoor

  // the stage is same-origin (/__mv/stage/); a fixed target origin keeps anchor bundles
  // from leaking if a link ever navigates the iframe cross-origin
  const postStage = (msg: Record<string, unknown>) => iframeRef.current?.contentWindow?.postMessage(msg, location.origin)

  // apply a deferred update: reload the stage iframe at its CURRENT frame + theme on a fresh
  // rev-stamped URL. sh:stage-ready replays position; device size is shell-owned.
  useEffect(() => {
    if (!playNav || !iframeRef.current) return
    const p = useStore.getState().play
    if (!p) return
    iframeRef.current.src = withWs(`${ROUTE}/stage/?at=${encodeURIComponent(p.at)}&theme=${encodeURIComponent(p.theme)}${slParams(p)}&r=${playNav}`)
  }, [playNav])
  const applyUpdate = () => { cmd('play-update', { via: 'click', in: 'pill' }); useStore.getState().applyPlayUpdate() }

  // the laser's layer (spec 40 10.3): the stage's last child, over the frame and under play's comments - the stage
  // itself never sees the pointer while the laser is on, so a stroke never clicks it or advances a slide
  const playing = !!play
  useEffect(() => {
    const el = stageRef.current
    if (!el) return
    return mountLaserLayer(el, frameHost('play', () => iframeRef.current, () => useStore.getState().play?.at))
  }, [playing])

  // laser / comment ride the same rail as canvas frames, broadcast to the stage iframe.
  // Re-sent on stage-ready (below) so a stage reload restores the mode.
  const laserInspect = useStore((s) => s.laserInspect)
  useEffect(() => { postStage({ type: 'sh:laser', on: laser, inspect: laserInspect, pointer: laserOn(), t: perfSeams.transition('mode') }) }, [laser, laserInspect])
  useEffect(() => { postStage({ type: 'sh:pick', on: commentMode, quiet: !useComments.getState().showAnchor, t: perfSeams.transition('mode') }) }, [commentMode, playShowAnchor])

  /** Play torn down, nothing more: false where there is no way out */
  const leave = (): boolean => {
    // the lock caps disclosure: a locked board has no way out into other modes,
    // and a deep-link visit carries no door on the surface (URL still works)
    if (noDoor) return false
    frozenDeck = null
    if (isHideUI()) toggleHideUI()             // never strand the canvas with its chrome hidden
    useStore.getState().setPlay(null)
    return true
  }
  /** Open in canvas, or an Esc with nothing live (spec 30 `play-exit`): a board with no way out stays. */
  const exitFrom = (how: CmdOpts) => { const h = cmd('play-exit', how); if (noDoor) h.noop('no-door'); exit() }
  const exit = () => {
    const { at } = useStore.getState().play ?? {}
    if (!leave()) return
    // land back on the canvas at the frame you ended on
    const n = useStore.getState().nodes.find((x) => x.frame === at && !x.missing)
    if (n) { useStore.getState().select(n.key); setTimeout(() => canvasCtl.fitNode(n.key), 30) }
    else if (at) void revealFrame(at)          // a deep link's frame need not be on the board that booted
  }

  const setDevice = (name: string) => {
    const p = useStore.getState().play
    if (!p) return
    // slides: the stage fit to the window or edge to edge - a viewport preset has no meaning
    // for a fixed stage, so it lands on the slide view
    if (p.slides) { useStore.getState().setPlay({ ...p, device: name === 'fill' ? 'fill' : 'slide' }); return }
    if (CONFIG.viewports[name] || name === 'fill') useStore.getState().setPlay({ ...p, device: name })
  }
  const setTheme = (t: string, how?: CmdOpts) => {
    const p = useStore.getState().play
    if (!p) return
    if (how) cmd('theme', how)
    useStore.getState().setPlay({ ...p, theme: t })
    postStage({ type: 'sh:set-theme', theme: t, t: perfSeams.transition('theme') })
  }
  /** Walk to a frame: the stage swaps silently; state + URL follow via the projection. */
  const goTo = (at: string) => playCtl.setAt(at)
  const step = (dir: 1 | -1, how: CmdOpts) => {
    const h = cmd(dir === 1 ? 'play-next' : 'play-prev', how)
    const p = useStore.getState().play
    if (!p || p.focus) { h.noop('end'); return }   // focus is one frame - no walking
    if (p.slides) {
      // a deck never wraps: past the last slide is the end, before the first is
      // the start. From a frame off the deck, ← is the slide it was reached from and → the one after
      const deck = currentDeck()
      const i = deckPlace(p)
      const next = i === -1 ? deck[0] : deck[dir === -1 && p.from === deck[i] ? i : i + dir]
      if (next && next !== p.at) { endOnStage(h, next); goTo(next) } else h.noop('end')
      return
    }
    const list = playList()
    if (!list.length) { h.noop('end'); return }
    const i = list.indexOf(p.at)
    // an off-board frame has no position: → restarts, ← goes to the last board frame
    const to = i === -1 ? (dir === 1 ? list[0] : list[list.length - 1]) : list[(i + dir + list.length) % list.length]
    if (to === p.at) { h.noop('end'); return }   // a board of one frame
    endOnStage(h, to)
    goTo(to)
  }
  const restart = (how: CmdOpts) => {
    const h = cmd('play-restart', how)
    const p = useStore.getState().play
    if (p?.focus) { h.noop('no-frames'); return }
    const list = p?.slides ? currentDeck() : playList()
    if (!list.length) { h.noop('no-frames'); return }
    // already on the first: nothing to swap, nothing for the stage to say
    if (list[0] === p?.at) endAfterFrames(h); else endOnStage(h, list[0])
    goTo(list[0])
  }

  /** Variant siblings of the CURRENT frame present on this board: the
   *  review question is "which direction is better on THIS screen" - switch in place,
   *  device and theme preserved, each variant's own data-goto links drive after. */
  const variantList = () => {
    const s = useStore.getState()
    const cur = s.manifest?.frames.find((f) => f.id === s.play?.at)
    if (!cur?.variantGroup) return []
    const onBoard = new Set(s.nodes.filter((n) => !n.missing).map((n) => n.frame))
    if (!onBoard.has(cur.id)) return []              // off-board frame: no coherent control
    return (s.manifest?.frames ?? [])
      .filter((f) => f.variantGroup === cur.variantGroup && f.kind === 'tsx' && onBoard.has(f.id))
      .sort((a, b) => (a.variant ?? '').localeCompare(b.variant ?? ''))
  }
  const switchVariant = (dir: 1 | -1, how: CmdOpts) => {
    const h = cmd('play-variant', how)
    const p = useStore.getState().play
    if (!p) { h.noop('no-variants'); return }
    const vs = variantList()
    if (vs.length < 2) { h.noop('no-variants'); return }
    const i = vs.findIndex((f) => f.id === p.at)
    const to = vs[(i + dir + vs.length) % vs.length].id
    endOnStage(h, to)
    goTo(to)
  }

  // history restores + walk: swap the stage silently (no sh:stage-at back) and track here
  useEffect(() => {
    playCtl.setAt = (at: string, from?: string) => {
      postStage({ type: 'sh:stage-set', at })
      const p = useStore.getState().play
      if (p && p.at !== at) useStore.getState().setPlay(walked(p, at, from))
    }
    playCtl.sync = (p) => {
      const cur = useStore.getState().play
      if (!cur) return
      if (p.device && p.device !== cur.device) setDevice(p.device)
      if (p.theme && p.theme !== cur.theme) setTheme(p.theme)
      if (p.at && p.at !== cur.at) playCtl.setAt(p.at, p.from)
    }
    playCtl.exit = exit
    playCtl.leave = leave
    return () => { playCtl.setAt = () => {}; playCtl.sync = () => {}; playCtl.exit = () => {}; playCtl.leave = () => false }
  }, [])

  // messages from the stage; source-validated against our one iframe
  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (e.source !== iframeRef.current?.contentWindow || (e.origin && e.origin !== location.origin)) return
      const data = e.data
      if (!data || typeof data.type !== 'string') return
      const s = useStore.getState()
      // the recorder's (spec 30): every stage message, before the shell acts on it - never consumed here
      perfSeams.stageMessage.emit(data)
      // Jam (spec 27): the stage records like a frame; a key the shell owns comes back as sh:key
      if (onFrameMessage('stage', data)) return
      // a key the stage forwards: the person's, so a show or link still loading gives way (spec 31 D3)
      if (data.type === 'sh:key') { if (typeof data.key === 'string') { navigatedByHand(); jamKey({ key: data.key, shift: !!data.shift, alt: !!data.alt, meta: !!data.meta, ctrl: !!data.ctrl, repeat: !!data.repeat }, 'stage') } return }
      if (data.type === 'sh:stage-ready') {
        frameReady('stage')
        // an iframe reload (registry HMR invalidation) boots at the frozen initial src -
        // resync it to the shell's current truth: navigation, theme, AND review modes
        const p = s.play
        if (p) {
          if (typeof data.at === 'string' && data.at !== p.at) postStage({ type: 'sh:stage-set', at: p.at })
          postStage({ type: 'sh:set-theme', theme: p.theme })
        }
        postStage({ type: 'sh:laser', on: s.laser, inspect: s.laserInspect, pointer: laserOn() })
        postStage({ type: 'sh:pick', on: commentsStore().commentMode, quiet: !commentsStore().showAnchor })
        setStageReady((n) => n + 1)            // a reload wiped the frame's lock; let PlayComments re-drive it
      } else if (data.type === 'sh:stage-shown') {
        // spec 26: the stage committed this frame at this revision - a look on it counts up to there.
        // Only from the stage document now up: one an Update replaced may still be talking
        if (typeof data.at === 'string' && String(data.nav ?? '') === (s.playNav ? String(s.playNav) : ''))
          useStore.setState({ stageShown: { at: data.at, shown: `${String(data.epoch ?? '')}:${Number(data.doc) || 0}` } })
      } else if (data.type === 'sh:stage-at') {
        const p = s.play
        // a data-goto in the stage, handled there in place (stage/main.tsx:277)
        if (p && typeof data.at === 'string') { endOnStage(cmd('goto', { via: 'click', in: 'stage', frame: data.at }), data.at); stageNavigated(data.at, () => s.setPlay(walked(p, data.at))) }
      } else if (data.type === 'sh:stage-exit') {
        exit()
      } else if (data.type === 'sh:stage-error') {
        // a frame added after this stage was served is not in its registry: that is an update to take
        // (Update serves a fresh stage), not an error
        if (/^unknown frame id/.test(String(data.message ?? ''))) useStore.setState({ playUpdateRevision: 'new frame' })
        else {
          useStore.setState({ stageShown: null })   // an error card holds the stage now: nothing on it counts as seen
          s.toast(`play: ${String(data.message ?? 'frame error')}`)
          recorder.error({ source: 'stage', message: data.message })
          if (s.playNav && !s.stageShown) useStore.setState({ playUpdateRevision: 'retry' })   // an Update that failed: offer it again
        }
      } else if (data.type === 'sh:stage-key') {
        navigatedByHand()   // the person's key or click on the stage (spec 31 D3)
        if (data.meta && data.key === '/') { cmd('toolbar', { via: 'key', in: 'stage', keys: 'Meta+/' }); toggleCollapse() }
        // the stage's background click, posted as Space, says so (#50)
        else handleKey(String(data.key), String(data.code), !!data.alt, data.origin === 'click' ? { via: 'click', in: 'stage' } : { via: 'key', in: 'stage', keys: keysOf({ key: String(data.key), alt: !!data.alt }) }, { repeat: !!data.repeat })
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
        c.setDraft({ nodeKey: n?.key ?? '', frame: at, anchor: data.anchor })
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
    window.addEventListener('message', onMsg)
    return () => window.removeEventListener('message', onMsg)
  }, [])

  // shared handler: keys arrive directly (focus in shell) or forwarded by the stage
  const handleKey = (key: string, code: string, alt: boolean, how: CmdOpts, k: { repeat?: boolean; menu?: boolean } = {}) => {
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
      else if (noDoorRef.current && isHideUI()) { cmd('hide-ui', how); toggleHideUI() }
      else exitFrom(how)
      return
    }
    if (key === 'ArrowRight') { step(1, how); return }
    if (key === 'ArrowLeft') { step(-1, how); return }
    const p = useStore.getState().play
    if (key === ' ' && p?.slides) { if (onSlide(p.at)) step(1, how); return }
    if (key === '[') { switchVariant(-1, how); return }
    if (key === ']') { switchVariant(1, how); return }
    if (key === 'r') { restart(how); return }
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
      if (idx <= names.length) setDevice(names[idx - 1])
      else if (idx === names.length + 1) setDevice('fill')
      else h.noop('unknown-device')
    }
    if (key === 'd') {
      if (CONFIG.themes.length > 1) {
        const p = useStore.getState().play!
        setTheme(CONFIG.themes[(CONFIG.themes.indexOf(p.theme) + 1) % CONFIG.themes.length], how)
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
      handleKey(key, e.code, e.altKey, { via: 'key', in: 'shell', keys: keysOf(e, key) }, { repeat: e.repeat, menu })
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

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

  if (!play) return null                       // parent gates on play; belt to its braces

  // doc preset: reading width, natural document scrolling - the iframe takes the
  // window's height at min(width, 860) CSS pixels, unscaled, and scrolls itself
  const frameEntry = useStore.getState().manifest?.frames.find((f) => f.id === play.at)
  // a slide - in slides mode, or a slide frame met in present or focus - is a fixed stage:
  // the iframe is always its own stage (its declared viewport, else 1280×720), scaled to the
  // window UP as well as down, so a projector shows it at full size and the frame never scales
  // itself. 'fill' fits it edge to edge; otherwise it leaves room for the chrome. A slide never
  // reflows - a device preset has nothing to change on a fixed stage.
  const stage = (frameEntry && slideSize(frameEntry, CONFIG.viewports)) ?? (slides ? SLIDE_INTRINSIC : null)
  const vp = stage ? { width: stage.width, height: stage.height }
    : docPreset ? { width: Math.min(win.w, 860), height: win.h }
    : fill ? { width: win.w, height: win.h }
    : CONFIG.viewports[play.device] ?? Object.values(CONFIG.viewports)[0]
  // (a capture reads what the stage is: the size a frame seen here is pictured at - published after this layout)
  // (no hook here - this is past the early return: a microtask, right after this layout)
  const stageAt = play.at, stageW = Math.round(vp.width), stageH = Math.round(vp.height)
  queueMicrotask(() => setStageSize(stageAt, stageW, stageH))
  // spec 32 C4: shown, today's margins; Hide UI on (`tight`), 24 px in both axes in every host - fill and the doc preset
  // have none either way, and grow with `win`
  const scale = stage ? Math.max(0.05, fill ? Math.min(win.w / vp.width, win.h / vp.height)
      : tight ? Math.min((win.w - 24) / vp.width, (win.h - 24) / vp.height)
      : slides ? Math.min((win.w - 48) / vp.width, (win.h - (deckChrome === 'none' ? 48 : 88)) / vp.height)
      : Math.min((win.w - 96) / vp.width, (win.h - 128) / vp.height))
    : docPreset || fill ? 1
    : tight ? Math.min(1, (win.w - 24) / vp.width, (win.h - 24) / vp.height)
    : Math.min(1, (win.w - 96) / vp.width, (win.h - 128) / vp.height)
  // the stages whose width and height scale together get the FLIP (C5.2): a slide stage (under fill too) and a device;
  // responsive fill and the doc preset only grow in height while the iframe reflows - a FLIP would squash the live frame
  fixedRef.current = !!stage || !(docPreset || fill)
  const names = Object.keys(CONFIG.viewports)
  const list = focus ? [play.at] : slides ? currentDeck() : playList()
  const pos = slides ? deckPlace(play) : list.indexOf(play.at)
  const variants = variantList()
  const title = focus ? (frameEntry?.title ?? (play.at.split('/').pop() ?? play.at).replace(/-/g, ' ')) : boardLabel(board)

  // whole-pixel wrapper + per-axis scale so the iframe lands exactly on its edges -
  // fractional sizes left subpixel seams glowing at the corners on dark frames
  const dw = Math.round(vp.width * scale)
  const dh = Math.round(vp.height * scale)
  sizeRef.current = { w: dw, h: dh }
  const deviceHint = stage ? `${vp.width} × ${vp.height} stage · ${fill ? 'edge to edge' : 'fit to the window'}`
    : fill ? 'Fill window' : `${CONFIG.viewports[play.device] ? `${deviceLabel(play.device)} · ` : ''}${vp.width} × ${vp.height} · keys 1-${names.length + 1}`

  return (
    <div ref={rootRef} className={`sh-play${fill || docPreset ? ' fill' : ''}${docPreset ? ` doc t-${play.theme}` : ''}`}>
      {/* device + comment overlay share ONE flex-centered box; the overlay is inset:0 over
          it (a sibling of the clipping .dev, so a thread card is never eaten by overflow) */}
      <div ref={stageRef} className="sh-play-stage" style={{ width: dw, height: dh }}
        onClick={slides ? (e) => {
          // background advance: never from a design frame, nor on controls, links, media, comments, or goto targets
          if (!onSlide(play.at)) return
          const t = e.target as Element
          if (t.closest('a, button, input, textarea, select, video, [contenteditable], [data-goto], .cm-card, .cm-pin, .cm-stack, .sh-pill')) return
          step(1, { via: 'click', in: 'stage' })
        } : undefined}>
        <div className="dev" data-theme={play.theme} style={{ width: dw, height: dh }}>
          <iframe
            ref={iframeRef}
            src={src.current}
            onLoad={() => { setAway(stranded(iframeRef.current)); frameLoaded('stage', iframeRef.current) }}
            title="play"
            style={{ width: vp.width, height: vp.height, transform: `scale(${dw / vp.width}, ${dh / vp.height})` }}
          />
          {/* its canvas is away from this address: one calm line, the banner says the rest */}
          {away && <div className="sh-stranded"><span>Waiting for this canvas</span></div>}
        </div>
        <PlayComments iframe={iframeRef} frameId={play.at} vp={vp} dw={dw} dh={dh} ready={stageReady} />
        {/* the laser's layer is the stage's last child (laser-layer.ts, mounted below): inside .sh-play-stage, so a
            live picture of the stage stays eligible (spec 40 10.14) */}
      </div>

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
          {!docPreset && <DevicePicker value={fill ? 'fill' : play.device} onSelect={(n) => { if (!n) return; cmd('device', { via: 'click', in: 'pill', arg: n }); setDevice(n) }} includeFill includeSlide={slides} stageOnly={slides} hint={deviceHint} dark />}
          <ThemePicker value={play.theme} onSelect={(t) => setTheme(t, { via: 'click', in: 'pill' })} hint="D" dark />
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
        {!noDoor && (
          <Tip side="bottom" label={<><b>Open in canvas</b><span>Esc</span></>}>
            <button className="sh-pill-btn" data-play-exit="" onClick={() => exitFrom({ via: 'click', in: 'pill' })}><GridIcon size={16} /></button>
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
          <button onClick={() => restart({ via: 'click', in: 'pill' })}><ReloadIcon size={14} /></button>
        </Tip>
        <i className="sep" />
        <Tip inv label={<><b>Previous frame</b><span className="k">←</span></>}>
          <button onClick={() => step(-1, { via: 'click', in: 'pill' })}><ArrowLeftIcon size={14} /></button>
        </Tip>
        <span className="pos">{pos === -1 ? '·' : pos + 1}<em>/</em>{list.length}</span>
        <Tip inv label={<><b>Next frame</b><span className="k">→</span></>}>
          <button onClick={() => step(1, { via: 'click', in: 'pill' })}><ArrowRightIcon size={14} /></button>
        </Tip>
        {variants.length > 1 && <>
          <i className="sep" />
          {variants.map((v) => (
            <Tip inv key={v.id} label={<><b>{v.title ?? v.id}</b><span className="k">[ ]</span></>}>
              <button className={`vchip${v.id === play.at ? ' on' : ''}`} onClick={() => { if (v.id === play.at) cmd('play-variant', { via: 'click', in: 'pill' }).noop('no-variants'); else { endOnStage(cmd('play-variant', { via: 'click', in: 'pill' }), v.id); goTo(v.id) } }}>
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
    </div>
  )
}
