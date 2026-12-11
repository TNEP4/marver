/**
 * The locked-shell entry (01-sharing §5.1's all-boards rule) - what a bundle
 * whose every published board is locked to a stage mode boots into INSTEAD of
 * the canvas shell. The build swaps this module in for App.tsx, so the canvas
 * surface (sidebar, board grid, toolbar) is not hidden - its code never enters
 * the bundle. Publish-to-web, as an artifact rather than a flag.
 *
 * What remains is exactly the locked surface: boot, the landing rule, the play
 * or focus overlay (whose lock already refuses every exit), and deep links
 * within what the lock allows.
 */
import { Component, useEffect, useRef, type ReactNode } from 'react'
import { useStore, landingBoard, landingMode, tabTitle } from './store.ts'
import { enterFocus, enterPlay, enterSlides, playAcross, playCtl, playEntering, playLink, PlayOverlay } from './Play.tsx'
import { UNPLACED, bootHash, parseHash, retargetBoot, routedHash, writeHash } from './hash.ts'
import { isLegacyLink, landLegacy } from './legacy-links.ts'
import { useComments } from './comments-store.ts'
import { OutboxBanner } from './banner.tsx'
import { SignIn } from './Comments.tsx'
import { isLatest, navigated, switchFor } from './goto.ts'
import { cmd, endAfterFrames, endOnLoad, endOnStage, shellReload, type CmdHandle } from './commands.ts'

/** App.tsx's headless-run probe (perf-run-probe.ts): a run's page is always a dev canvas, never a locked bundle. */
export function startPerfRunProbe(): void {}

export class ShellBoundary extends Component<{ children: ReactNode }, { err: Error | null }> {
  state = { err: null as Error | null }
  static getDerivedStateFromError(err: Error) { return { err } }
  render() {
    if (!this.state.err) return this.props.children
    return (
      <div style={{ fontFamily: 'ui-monospace, monospace', padding: 32 }}>
        <b style={{ color: '#a81f16' }}>shell crashed</b>
        <pre style={{ whiteSpace: 'pre-wrap', fontSize: 12 }}>{this.state.err.message}</pre>
        <button onClick={() => { shellReload(cmd('shell-reload', { via: 'click', in: 'shell' })); location.reload() }}>reload</button>
      </div>
    )
  }
}

let booted = false
/** A thread a link names: opened on the stage once the comments are on its board (a board's load
 *  closes the open thread, so never before - the effect below opens it after). */
let pendingThread: string | null = null
const openPending = () => {
  const c = useComments.getState()
  if (!pendingThread || c.board !== useStore.getState().board || !c.threads.some((t) => t.id === pendingThread)) return
  c.setActive(pendingThread)
  pendingThread = null
}

export function App() {
  const toasts = useStore((s) => s.toasts)
  const board = useStore((s) => s.board)

  /** The landing rule, enforced: the mode the lock pinned, entered on boot and
   *  re-entered if anything ever drops the overlay - there is no other surface. */
  const land = (at?: string) => {
    const s = useStore.getState()
    if (s.play) return
    const mode = landingMode(s.board)
    if (mode === 'focus') enterFocus(at)
    else if (mode === 'slides') enterSlides(at ? { at } : undefined)
    else enterPlay(at ? { at } : undefined)
  }

  useEffect(() => {
    if (booted) return
    booted = true
    const start = async () => {
      // an old All Scenes link: a real board, at the frame it names, with what to say about it
      let notice: string | null = null
      if (isLegacyLink(bootHash)) { const r = await landLegacy(bootHash); retargetBoot(r.hash); notice = r.notice }
      // the Not on a board view is dev's: a published canvas opens its default board instead
      if (bootHash.board === UNPLACED) retargetBoot({})
      if (bootHash.board && bootHash.board !== useStore.getState().board)
        useStore.setState({ board: bootHash.board, boardAuto: false })
      const ok = await boot()
      urlReady.current = true
      if (!ok) return
      if (bootHash.focus) enterFocus(bootHash.focus.at, { ...bootHash.focus, deep: true })
      else if (bootHash.play?.slides) enterSlides(bootHash.play)
      else if (bootHash.play) enterPlay(bootHash.play)
      else land(bootHash.f?.[0])
      if (notice) useStore.getState().toast(notice)
      if (bootHash.c) { pendingThread = bootHash.c; openPending() }
    }
    const boot = useStore.getState().boot
    void start()
  }, [])

  // the overlay IS the surface: if it ever closes, land again
  const play = useStore((s) => s.play)
  useEffect(() => { if (!play) setTimeout(land, 30) }, [play])

  // the URL projection, minimal: stage state only (there is no selection here)
  const urlReady = useRef(false)
  const was = useRef<{ board: string; at: string } | null>(null)
  useEffect(() => {
    if (!urlReady.current || !play || playEntering()) return   // a stage on its way: the address is written for the view it ends on
    // every step is an entry, as on the canvas: browser back walks the deck. Another board's deck came by a link or Back,
    // whose entry is there already: written over it
    const board = useStore.getState().board
    const push = !!was.current && was.current.board === board && was.current.at !== play.at
    was.current = { board, at: play.at }
    if (play.focus && play.deep) writeHash({ focus: { at: play.at, device: play.device, theme: play.theme } })
    else if (!play.focus) writeHash({ board: useStore.getState().board, play }, push)
  })

  // back/forward + pasted links, within what the lock allows
  useEffect(() => {
    let recorded: { hash: string; at: number; h: CmdHandle | null; run: number } = { hash: '', at: -1_000, h: null, run: 0 }
    const onPop = async (e: Event) => {
      // back/forward and a pasted link fire popstate AND hashchange: the second is the same navigation, already routed
      const hash = routedHash(e)
      if (hash === null) return
      // a lookup newer navigation overtook - a link, a goto, a step on the stage - is dropped
      const nav = navigated(), was = useStore.getState()
      const again = hash === recorded.hash && performance.now() - recorded.at < 250
      const run = recorded.run + 1
      const nav_ = again ? recorded.h : cmd('history-nav', { via: 'click', in: 'shell' })
      recorded = { hash, at: performance.now(), h: nav_, run }
      const giveUp = () => { if (recorded.run === run) nav_?.cancel('superseded') }
      const parsed = parseHash(hash)
      const raw = parsed.board === UNPLACED ? {} : parsed   // dev's view, and what it names: not here
      // an old All Scenes link lands on a real board; it, and the bare #/, with no board: the landing one
      const r = isLegacyLink(raw) ? await landLegacy(raw) : { hash: raw, notice: null }
      const h = r.hash
      const board = h.board ?? (h.focus ? undefined : await landingBoard())
      const s = useStore.getState()
      if (!isLatest(nav) || s.board !== was.board || s.play?.at !== was.play?.at) return giveUp()
      if (r.notice) s.toast(r.notice)
      if (h.c) pendingThread = h.c
      if (board && board !== s.board) {
        if (nav_) endOnLoad(nav_, board)                 // another board: its load's way ends it (#49)
        const to = playLink(h, board)
        if (s.play && to) {
          // the stage on screen stays until the other board's first frame is there
          const r = await playAcross(board, to, nav)
          if (r.ok || r.code === 'failed') return openPending()
          if (r.code === 'superseded' || !isLatest(nav)) return giveUp()
        }
        if (!await switchFor(board, nav)) return giveUp()   // failed, or a newer navigation's board and stage by now
        useStore.getState().setPlay(null)                // the stage restarts on the board the link names, at its frame
        if (h.play?.slides) enterSlides(h.play)
        else if (h.play) enterPlay(h.play)
        else land(h.f?.[0])
        return
      }
      // the same board: the stage's next screen when it moves, else the change once drawn (#49)
      const toStage = (at?: string) => { if (nav_) { if (s.play && (!at || at === s.play.at)) endAfterFrames(nav_); else endOnStage(nav_, at) } }
      if (h.f?.length && s.play) toStage(h.f[0])
      else if (h.focus) toStage(h.focus.at)
      else if (h.play) toStage(h.play.at)
      else if (nav_) endAfterFrames(nav_)                // a thread link, or the board itself: nothing else moves
      openPending()                                      // same board: its comments are here already
      if (h.f?.length && s.play) return playCtl.setAt(h.f[0])   // the stage on screen steps to the frame named
      if (h.focus) enterFocus(h.focus.at, { ...h.focus, deep: true })
      // sync only holds WITHIN a mode: same-mode restores drive the MOUNTED
      // stage (sh:stage-set); crossing present↔slides re-enters and remounts
      else if (h.play && s.play && !!h.play.slides === !!s.play.slides) playCtl.sync(h.play)
      else if (h.play?.slides) enterSlides(h.play)
      else if (h.play) enterPlay(h.play)
    }
    window.addEventListener('popstate', onPop)
    window.addEventListener('hashchange', onPop)
    return () => { window.removeEventListener('popstate', onPop); window.removeEventListener('hashchange', onPop) }
  }, [])

  // comment liveness for the stage overlay - same wiring the canvas shell does
  useEffect(() => {
    if (!board) return
    const c = useComments.getState()
    void c.load(board).then(openPending)
    return c.live(board)
  }, [board])

  const signedOut = useComments((s) => s.signedOut)
  const refusedCount = useComments((s) => s.pending.filter((p) => p.refused).length)
  const titles = useStore((s) => s.boardTitles)
  useEffect(() => { document.title = tabTitle(board) }, [board, titles])

  return (
    <div tabIndex={-1} className="sh-app dark">
      <PlayOverlay />
      {/* spec 36: signed out, or a comment refused - said on the stage too, with the way back in */}
      {(signedOut || refusedCount > 0) && <OutboxBanner stage />}
      <SignIn />
      <div className="sh-toasts">{toasts.map((t) => <div className="sh-toast" key={t.id}>{t.text}</div>)}</div>
    </div>
  )
}
