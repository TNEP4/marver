/**
 * Jam's surfaces in the shell (spec 27): the lane along the bottom (captures only, in the order made,
 * the one recording last), the one focus panel (a capture's detail - a draft's read-back - or a
 * review), the notes card over the capture tile, the teal edge ring and the numbered points while a
 * capture records. The pieces are presentational (jam-lane.tsx, jam-panel.tsx); this file feeds
 * them from the three stores and turns their clicks into queue actions.
 */
import { boardPlace, validBoardAnchor } from '../../shared/anchor.ts'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { captureCounts, discardRefused, endedToReview, saveRefused, useJamCapture } from './jam-capture.ts'
import { useJamVoice, voiceSession, voiceSessionEnd, voiceSessionId, type Heard } from './jam-voice.ts'
import { holdsSessionMic, PlayCounter, RecordDetail, StartSheet, WrapSheet } from './jam-session.tsx'
import { AsksAnswer, FocusPanel, FoldedHead, Marver, VoiceAsk, type OnRefused } from './jam-panel.tsx'
import type { FileRef } from '../../shared/files.ts'
import { addNote, closeHead, decideAndNext, decideDraft, endOnRecording, feedbackRecording, foldBack, giveFeedback, openFocus, reviewMenu, threadFromReview, toPage, walkReview, laneCards, openThread, openTile, pendingEdit, refusedTiles, resumeDraft, reveal, saveEdit, shownLane, startCapture } from './jam-keys.ts'
import { ContextMenu, useContextMenu, type MenuItem } from './ContextMenu.tsx'
import { ArrowBendUpLeftIcon, ArrowLineUpIcon, ArrowUpIcon, CheckSquareOffsetIcon, CommentIcon, ExportIcon, EyeIcon, NotebookIcon, PencilSimpleIcon, PlayIcon, ReloadIcon, XIcon } from './icons.tsx'
import { feedbackLinks, laneLine, laneTip, pictureCaption, timelineLines, type LaneCard } from './jam-lines.ts'
import { changedShots, useJamQueue, type JamAction, type JamCard } from './jam-queue.ts'
import { DONE_GROUP, doneFold, endOnOk, jamSurface, letGoOfTile, useJamUi } from './jam-state.ts'
import { cmd, COMMANDS, endAfterFrames, keysOf, type CmdHandle, type CmdName, type CmdOpts } from './commands.ts'
import { CaptureLaneRow, FocusPanelView } from './jam-surface-parts.tsx'
import { clearMoreDraft, dropMoreDrafts, EdgeRing, preloadShots } from './jam-panel.tsx'
import { useComments } from './comments-store.ts'
import { Avatar, HARNESS } from './Comments.tsx'
import { TagStatus } from './jam-ui.tsx'
import { PUBLISHED, useStore } from './store.ts'
import { api } from './api.ts'
import type { CaptureRecord } from '../../server/jam/types.ts'
import { csrf, picture } from './jam-pictures.ts'
import { JamFocus } from './jam-focus.tsx'
import { framePages, pagesOf, roundFrames } from './review-sequence.ts'


/** A lane tile clicked: its command (spec 30) ends once its surface is drawn, or could not be. */
const openFromLane = (id: string, h: CmdHandle) => void endOnOk(h, openTile(id))

/** What a capture's panel does with what was chosen: its button named the command, each move ends it (spec 30). */
function panelMoves(c: JamCard) {
  const ui = useJamUi.getState()
  const act = (card: JamCard | undefined, action: JamAction, body?: string) => (card ? useJamQueue.getState().act(card, action, body) : Promise.resolve(false))
  return {
    onEdit: (text: string, h: CmdHandle) => void endOnOk(h, saveEdit(c, text)),
    onConfirm: (h: CmdHandle) => void endOnOk(h, decideDraft(c.id, 'confirm')),
    onKeep: (h: CmdHandle) => void endOnOk(h, decideDraft(c.id, 'keep')),
    onDrop: (h: CmdHandle) => void endOnOk(h, decideDraft(c.id, 'drop')),
    onResume: (h: CmdHandle) => void endOnOk(h, resumeDraft(c.id)),
    // (0.42: its stored files go with it; a refusal's `missing` marks the field's chips)
    onAddNote: async (text: string, id: string, files: FileRef[] = [], onRefused?: OnRefused) => { const ok = await addNote(c, text, id, files, onRefused); if (!ok) useStore.getState().toast('the note was not added - try again'); return ok },
    onGood: (h: CmdHandle) => { void endOnOk(h, act(c, 'good')); ui.close() },
    onMore: (text: string, h: CmdHandle) => void (async () => {
      // the composer and its words stay until the follow-up is really queued
      if (await endOnOk(h, act(c, 'more', text))) { clearMoreDraft(c.id); ui.setMoreOpen(false); ui.close() }
      else useStore.getState().toast('your follow-up was not sent - try again')
    })(),
    onLater: (h: CmdHandle) => { void endOnOk(h, act(c, 'later')); ui.close() },
    onOpenThread: (h: CmdHandle) => void endOnOk(h, openThread(c)),
    // the answer goes through the comment store (0.42: with its files, stored under the thread's board - the card's)
    asks: c.thread ? { question: replyText(c), onAnswer: async (text: string, files: FileRef[] = [], onRefused?: OnRefused) => {
      const ok = await useComments.getState().replyOk(c.thread!, /@marver\b/i.test(text) ? text : `@marver ${text}`.trim(), undefined, files.length ? files : undefined, onRefused ? { onRefused } : undefined)
      if (!ok) useStore.getState().toast('your answer was not sent - try again')
      else ui.close()
      return ok
    } } : undefined,
    onRetry: (h: CmdHandle) => void (async () => { if (await endOnOk(h, act(useJamQueue.getState().cards?.find((x) => x.id === c.id), 'retry'))) ui.close(); else useStore.getState().toast('the capture could not be retried - look again') })(),
  }
}

/** The same for a session record's panel: its decisions go the review's one way (spec 41, `decideAndNext`: they wait for
 *  the server, a refusal keeps the review, and the round records them and moves on) - Retry and Drop of a failed record
 *  job close it, as before. */
function recordMoves(c: JamCard) {
  const ui = useJamUi.getState()
  const act = (action: JamAction, body?: string) => useJamQueue.getState().act(c, action, body)
  const andClose = (action: JamAction) => (h: CmdHandle) => { void endOnOk(h, act(action)); ui.close() }
  return {
    onGood: (o: CmdOpts) => void decideAndNext(c.id, 'good', o),
    onLater: (o: CmdOpts) => void decideAndNext(c.id, 'later', o),
    onMore: (text: string, o: CmdOpts) => void decideAndNext(c.id, 'more', o, { text }),
    onRetry: andClose('retry'), onDrop: andClose('drop'),
  }
}

/** Is the lane showing? While a run lasts with a capture in it, or a capture records. */
export function useLaneShown(): boolean {
  const cards = useJamQueue((s) => s.cards)
  const run = useJamQueue((s) => s.run)
  // a capture recording, sealing or waiting to send keeps the lane up until its server card arrives - and one refused for
  // its size, kept here, keeps it up while its tile is there to save or discard it (code review r3 #1)
  const busy = useJamCapture((s) => !!s.current || Object.keys(s.caps).length > 0 || s.unsent.length > 0 || s.refused.length > 0)
  // a session keeps it up from start to end: between captures its own tile says it is still on
  const session = useJamQueue((s) => !!s.session)
  return !PUBLISHED && (busy || session || laneCards(cards, run).length > 0)
}

/** A capture's record, loaded once per id for its detail. */
function useRecord(id: string | undefined) {
  const [rec, setRec] = useState<{ id: string; record: CaptureRecord; edited?: string } | null>(null)
  useEffect(() => {
    if (!id || rec?.id === id) return
    let live = true
    api(`jam/capture?id=${encodeURIComponent(id)}`, { headers: { 'x-mv-c': csrf() } })
      .then((r) => (r.ok ? r.json() : null)).then((r) => { if (live && r?.record) setRec({ id, record: r.record, edited: r.edited }) }, () => {})
    return () => { live = false }
  }, [id])
  return rec?.id === id ? rec : null
}

export function JamSurface({ sidebarRight }: { sidebarRight: number }) {
  const cards = useJamQueue((s) => s.cards)
  const run = useJamQueue((s) => s.run)
  const agent = useJamQueue((s) => s.agent)
  const ui = useJamUi()
  const cap = useJamCapture()
  const voice = useJamVoice()
  const shown = useLaneShown()
  const session = useJamQueue((s) => s.session)
  const playing = useStore((s) => !!s.play)
  const [, setTick] = useState(0)
  // the capture tile's timer and a working card's clock move
  useEffect(() => { const t = setInterval(() => setTick((n) => n + 1), 1000); return () => clearInterval(t) }, [])
  // a new capture or a new draft brings the lane back to its right end
  useEffect(() => { ui.follow() }, [cap.current, cards?.filter((c) => c.kind === 'capture').length])
  const made = (id: string) => Number(/^cap-(\d+)-/.exec(id)?.[1] ?? 0)
  // the read-back of the capture stopped TO REVIEW last (⇧E, or J's wrap-up) opens when capturing stops - over a
  // review too (a capture made during a review is confirmed in its read-back; the review it follows stays bound in
  // its record). It waits for that capture's own card: a resumed one replaces its draft, which must not open instead.
  // The one ENDED last among them, not the one that sealed last (pictures can keep an earlier one sealing longer) -
  // one capture records at a time, so that is the one started last. A capture stopped with E after it, before it
  // had finished, never takes its place; and one stopped with E never opens, selects or moves anything - not even
  // when the queue left it a draft (Nic, 27 Oct: "only when the user says Stop and Review should we have the To
  // confirm state and open the capture card")
  const [shownFor, setShownFor] = useState<string | null>(null)
  useEffect(() => {
    if (cap.current) return
    const toReview = cap.sealed.filter((x) => x.review).reduce<(typeof cap.sealed)[number] | undefined>((a, x) => (!a || made(x.id) > made(a.id) ? x : a), undefined)
    // one stopped to review after it that is still finishing is the one to open: wait for it, never open the older
    if (Object.values(cap.caps).some((c) => c.review && c.id !== toReview?.id && made(c.id) > (toReview ? made(toReview.id) : 0))) return
    if (!toReview?.card || toReview.id === shownFor) return
    const draft = cards?.find((c) => c.id === toReview.card!.id && c.state === 'draft')
    if (!draft) return
    setShownFor(toReview.id)
    if (ui.panel?.kind === 'capture' && ui.panel.id === draft.id) return
    ui.open({ kind: 'capture', id: draft.id })
    reveal(draft)
  }, [cap.current, cap.sealed, cards])

  // a review whose card left review under it - a capture made over it and stopped with E took it as More work, or
  // another tab decided it: its panel closes (its verdicts would only fail now); nothing else opens or moves
  const reviewing = ui.panel?.kind === 'review' ? cards?.find((c) => c.id === ui.panel!.id)?.state : undefined
  const wasReviewing = useRef(reviewing)
  useEffect(() => {
    // a decision of this page in flight moves on by itself (decideAndNext): never closed under it - that would end the round
    const st = useJamUi.getState()
    if (wasReviewing.current === 'review' && reviewing && reviewing !== 'review' && st.panel?.kind === 'review' && st.deciding !== st.panel.id) ui.close()
    wasReviewing.current = reviewing
  }, [reviewing, ui.panel?.id])

  // the session as the server holds it: a page opened (or reloaded) during one hears its talk again; one
  // ended elsewhere (another tab) stops the talk here
  useEffect(() => {
    // only the tab that holds the session's microphone hears its talk - another tab never takes it over
    const heard = voiceSessionId()
    if (session && heard !== session.id && holdsSessionMic(session.id)) void voiceSession(session.id, performance.timeOrigin + performance.now())
    // the talk of a session that is not the server's (ended, or another one) stops here
    else if (heard && heard !== session?.id) void voiceSessionEnd()
  }, [session?.id])

  // J pressed while a capture recorded: the wrap-up waits for that capture's read-back to have opened and
  // closed (or for it to have no draft at all - dropped, or kept at once)
  useEffect(() => {
    if (ui.sheet !== 'wrap-pending' || cap.current || Object.keys(cap.caps).length || cap.unsent.length) return
    const id = cap.lastEnded
    const card = id ? cards?.find((c) => c.id === id) : undefined
    // sealed but its card not here yet: wait for it (a dropped capture never sealed - nothing to wait for)
    if (id && !card && cap.sealed.some((x) => x.id === id)) return
    // a draft: its read-back first - opened, then closed (confirmed, kept, dropped, or set aside)
    if (card && card.state === 'draft' && (shownFor !== id || ui.panel?.id === id)) return
    ui.setSheet('wrap')
  }, [ui.sheet, ui.panel, cap.current, cap.caps, cap.unsent, cap.lastEnded, cards, shownFor])

  // a draft being resumed is the capture recording (or sealing) now: its own tile steps aside
  const list = shownLane(cards, run, cap.resuming)
  const cm = useContextMenu()
  // a tile's menu opened at the tile, for the helper that opens a stalled run's controls (jam-keys.ts openRunControls)
  useEffect(() => {
    jamSurface.tileMenu = (id) => {
      const c = useJamQueue.getState().cards?.find((x) => x.id === id)
      const el = document.querySelector(`.jm-lane [data-tile="${CSS.escape(id)}"]`)
      // a refused capture's tile has no card: its own menu
      const items = c ? tileMenu(c) : useJamCapture.getState().refused.includes(id) ? refusedMenu(id) : null
      if (!items || !el) return false
      const r = el.getBoundingClientRect()
      cm.open({ preventDefault() {}, clientX: r.left + 8, clientY: r.top - 8 }, items, `tile:${id}`)
      return true
    }
    return () => { jamSurface.tileMenu = () => false }
  }, [])
  // a comment opening (a pin, a thread, Open thread) takes the place of the read-back or review: the panel
  // closes; the tile lets go too, unless the thread is that tile's own (a capture that asks opens its thread)
  useEffect(() => useComments.subscribe((s, p) => {
    if (!s.active || s.active === p.active) return
    const st = useJamUi.getState()
    // a review folded to its head stays open with the thread (spec 41 section 5, the guard)
    if (st.fold === 'head' && st.panel?.kind === 'review') { letGoOfTile(); return }
    const sel = useJamQueue.getState().cards?.find((c) => c.id === st.selected)
    if (sel?.thread === s.active) { if (st.panel) st.close() } else letGoOfTile()
  }), [])
  const tool = (a: string): string | undefined => HARNESS[a]
  // over every card, so a capture still reads "Feedback on" once its run left the lane shown
  const links = feedbackLinks(cards ?? list)
  const withMade = list.map((c0) => { const l = links[c0.id]; const c: LaneCard = { ...c0, ...(l?.in ? { feedbackIn: l.in } : {}), ...(l?.on ? { feedbackOn: l.on } : {}) }; const tip = laneTip(c, tool); return { made: c.made, tile: { id: c.id, state: c.state, title: c.title ?? 'Capture', line: laneLine(c, Date.now(), tool), ...(tip ? { tip } : {}), ...(c.exclusive ? { exclusive: true } : {}), ...(c.state === 'done' && c.shots?.some((x) => !x.same) ? { frames: c.shots.filter((x) => !x.same).map((x) => x.frame) } : {}), ...(c.kind === 'wrapup' ? { record: true } : {}) } as { id: string; state: JamCard['state']; title: string; line: string; tip?: string; exclusive?: boolean; frames?: string[]; record?: boolean } } })
  // captures the server does not hold yet: sealing (pictures and flushes still out) or waiting to send -
  // each in its place by when it started, so one sealing late never swaps with a newer one. Stopped with E it is
  // being sent to the queue ("Sending", the spinning glyph of work under way - never To confirm); stopped to review
  // (⇧E) it is finishing for its read-back
  const known = new Set(list.map((c) => c.id))
  for (const c of Object.values(cap.caps)) if (c.state === 'draining' && !known.has(c.id)) withMade.push({ made: made(c.id), tile: { id: c.id, state: 'confirming', title: 'Capture', line: c.review ? 'Finishing' : 'Sending' } })
  for (const id of cap.unsent) if (!known.has(id) && !cap.caps[id]) withMade.push({ made: made(id), tile: { id, state: 'confirming', title: 'Capture', line: cap.away ? 'Waiting to send' : endedToReview(id) ? 'Finishing' : 'Sending' } })
  // refused for its size (spec 40 10.18, code review r2 #2): kept in this browser - its tile says so, and its menu saves it
  // as a file or discards it
  const kept = refusedTiles(cards, cap.caps, cap.unsent, cap.refused).filter((t) => !known.has(t.id))
  for (const t of kept) withMade.push({ made: t.made, tile: { id: t.id, state: 'failed', title: 'Capture', line: 'Too large to send · kept here' } })
  const tiles = withMade.sort((a, b) => a.made - b.made).map((x) => x.tile)
  // a selected tile that became done while the Done group is folded: the group holds the selection now
  const doneNow = doneFold(tiles, ui.doneOpen)
  useEffect(() => {
    if (doneNow.fold && !ui.doneOpen && ui.selected && doneNow.done.some((t) => t.id === ui.selected)) ui.select(DONE_GROUP)
  }, [doneNow.fold, ui.doneOpen, ui.selected, doneNow.done.length])
  const recording = cap.current ? (() => {
    const c = cap.caps[cap.current!]
    const counts = captureCounts(c)
    return { time: counts.time, laser: counts.laser, target: counts.target, clicks: counts.clicks, comments: counts.comments, pictures: counts.pictures,
      picturesMax: counts.picturesMax, stage: playing,
      notes: counts.notes, noteOn: cap.noteOpen, onNote: () => cap.setNoteOpen(!cap.noteOpen), onStop: () => cap.end(), onStopReview: () => cap.end(true),
      // the microphone: on while it hears this capture; off once you were asked (a click asks again)
      ...(voice.hearing === cap.current ? { mic: 'on' as const } : voice.choice !== null || voice.denied ? { mic: 'off' as const, onMic: (h: CmdHandle) => { useJamVoice.setState({ asking: true, choice: null }); endAfterFrames(h) } } : {}) }
  })() : undefined

  // a session between captures (none recording, none still sealing here): its own tile
  const between = session && !cap.current ? {
    since: session.since, mic: voice.live,
    onCapture: (h: CmdHandle) => { void startCapture().then(() => endOnRecording(h)) },   // as S: one started over an open review follows it
    // the crossed mic asks again, as the recording tile's does
    onMic: (h: CmdHandle) => { useJamVoice.setState({ asking: true, choice: null }); endAfterFrames(h) },
  } : undefined

  const panelCard = ui.panel && ui.panel.kind !== 'thread' ? cards?.find((c) => c.id === ui.panel!.id) : undefined
  const nodes = useStore((s) => s.nodes)
  const onCanvas = useMemo(() => new Set(nodes.map((n) => n.frame)), [nodes])
  // a Quick fix draft goes once its card leaves review (spec 41)
  useEffect(() => { if (cards) dropMoreDrafts((id) => cards.some((c) => c.id === id && c.state === 'review')) }, [cards])
  const pageFrame = panelCard && ui.panel?.kind === 'review' ? pagesOf(panelCard, panelCard.shots, (f) => onCanvas.has(f))[ui.page] : undefined
  // Quick fix (spec 41): the canvas fits the frame on screen in the room right of the panel, and follows as you step
  const fixFrame = ui.moreOpen && pageFrame && pageFrame !== 'answer' && !pageFrame.gone ? pageFrame.frame : null
  useEffect(() => {
    if (!fixFrame) return
    const k = useStore.getState().nodes.find((n) => n.frame === fixFrame)?.key
    if (!k) return
    let raf = 0
    void import('./canvas/ctl.ts').then(({ canvasCtl }) => { raf = requestAnimationFrame(() => { raf = requestAnimationFrame(() => canvasCtl.fitNodes([k])) }) })
    return () => cancelAnimationFrame(raf)
  }, [fixFrame])
  // the frame pages shown, per card: the name popover's ticks (and focus review's)
  useEffect(() => {
    if (!panelCard || !pageFrame || pageFrame === 'answer') return
    const was = useJamUi.getState().seen[panelCard.id] ?? []
    if (!was.includes(pageFrame.frame)) useJamUi.getState().setSeen(panelCard.id, [...was, pageFrame.frame])
  }, [panelCard?.id, pageFrame && pageFrame !== 'answer' ? pageFrame.frame : null])
  // a card ready to review, and the one whose review is open: its pictures load now, every frame's - its review opens
  // at their size and moves between frames without waiting (each URL once; never a card that is not in review)
  useEffect(() => {
    for (const c of cards ?? []) if (c.state === 'review' || (ui.panel?.kind === 'review' && c.id === ui.panel.id)) preloadShots(framePages(c).flatMap((x) => [picture(x.before), picture(x.after)]))
  }, [cards, ui.panel])
  const rec = useRecord(ui.panel?.kind === 'capture' || ui.panel?.kind === 'review' ? ui.panel.id : undefined)
  const agentName = agent ? HARNESS[agent] ?? agent : 'your agent'
  /** The panel's arrows: the previous or next card of the same kind on the lane (reviews among reviews). */
  const step = (d: 1 | -1) => {
    if (!ui.panel || !panelCard) return undefined
    // a review steps through the round (spec 41): the undecided reviews, in lane order
    if (ui.panel.kind === 'review') { const n = walkReview(panelCard.id, d); return n ? () => openTile(n.id) : undefined }
    const of = list.filter(() => true)
    const n = of[of.findIndex((c) => c.id === panelCard.id) + d]
    return n ? () => openTile(n.id) : undefined
  }
  const detail = useMemo(() => {
    if (!ui.panel || !panelCard) return null
    const of = list.filter((c) => (ui.panel!.kind === 'review' ? c.state === 'review' : true))
    const idx = of.findIndex((c) => c.id === panelCard.id)
    return { of: [idx + 1, of.length] as [number, number] }
  }, [ui.panel, panelCard, list])

  // a right-click on a tile: its menu (each item a command of its own)
  const menuAt = (e: React.MouseEvent, id: string) => {
    const c = cards?.find((x) => x.id === id)
    if (c) { ui.select(id); cm.open(e, tileMenu(c), `tile:${id}`) }
    else if (cap.refused.includes(id)) cm.open(e, refusedMenu(id), `tile:${id}`)
    else e.preventDefault()
  }

  const sheetOpen = ui.sheet === 'start' || ui.sheet === 'wrap'
  // the microphone question in a session with no capture recording: under the Jam button
  const askAlone = voice.asking && !cap.current && !!session
  // focus review stays mounted after its last decision closes the panel: All reviewed shows even with the lane hidden
  if (!shown && !ui.panel && !ui.focus && !sheetOpen && !askAlone) return null
  const panel = ui.panel
  // in play the lane folds to a counter beside the navigator (Q opens it); the capture recording stays
  const folded = playing && !ui.laneKeys
  return (
    <>
      {/* the edges glow while a capture records - and for the whole session, between captures too */}
      {(cap.current || session) && <EdgeRing />}
      {ui.sheet === 'start' && <div className="jm-sheet-at"><StartSheet /></div>}
      {ui.sheet === 'wrap' && <div className="jm-sheet-at"><WrapSheet /></div>}
      {askAlone && !sheetOpen && <div className="jm-sheet-at"><VoiceAsk {...voiceAsk(voice)} /></div>}
      {folded && shown && <PlayCounter cards={[...list, ...kept]} style={{ left: playNavRight(), bottom: 'var(--edge)' }} />}
      {shown && (
        <CaptureLaneRow
          tiles={folded ? [] : tiles} recording={recording} between={between} selected={ui.selected ?? undefined} keyboard={ui.laneKeys} followEnd={ui.followEnd}
          doneOpen={ui.doneOpen} onDoneOpen={ui.setDoneOpen}
          onOpen={openFromLane}
          onMenu={menuAt}
          ask={voice.asking && cap.current ? voiceAsk(voice) : undefined}
          caption={cap.current ? captionOf(voice.heard[cap.current]) : undefined}
          notes={cap.noteOpen ? {
            notes: (cap.current ? cap.caps[cap.current]?.steps ?? [] : []).filter((x) => x.event === 'note').map((x) => ({ t: captureCounts({ ...cap.caps[cap.current!]!, t0: cap.caps[cap.current!]!.t0 }, x.at).time, text: (x as { text: string }).text, files: (x as { files?: FileRef[] }).files })),
            draft: cap.noteDraft, onDraft: cap.setNoteDraft, onAdd: () => cap.note(cap.noteDraft, cap.noteFiles), onClose: () => cap.setNoteOpen(false),
            // (0.42, frame 32: its chips live with its words; stored under the capture's board - plan D8)
            files: cap.noteFiles, onFiles: cap.setNoteFiles, board: cap.current ? cap.caps[cap.current]?.board ?? null : null,
          } : undefined}
        />
      )}
      {panel?.kind === 'thread' && (
        <FocusPanel left={sidebarRight} onClose={ui.close}>
          <ThreadPanel key={`${panel.board}/${panel.id}`} board={panel.board} id={panel.id} />
        </FocusPanel>
      )}
      {ui.panel && panelCard && panelCard.kind === 'wrapup' && (
        <FocusPanel left={sidebarRight} onClose={ui.close}>
          <RecordDetail key={panelCard.id} card={panelCard} agent={agentName} more={ui.moreOpen} busy={ui.deciding === panelCard.id} of={detail?.of} onPrev={step(-1)} onNext={step(1)}
            onMoreOpen={ui.setMoreOpen} {...recordMoves(panelCard)} />
        </FocusPanel>
      )}
      {panel?.kind === 'review' && ui.fold === 'head' && panelCard && (
        <FocusPanel left={sidebarRight} className="folded">
          <FoldedHead title={panelCard.title ?? 'Capture'} sub={changedLine(panelCard)}
            recording={feedbackRecording(panelCard.id)} pending={ui.feedback === panelCard.id}
            onCapture={panelCard.kind === 'capture' ? (o) => void giveFeedback(panelCard.id, o) : undefined}
            onBack={foldBack} onClose={(o) => closeHead(panelCard.id, o)} />
        </FocusPanel>
      )}
      {panel && panel.kind !== 'thread' && panelCard && panelCard.kind !== 'wrapup' && !(panel.kind === 'review' && ui.fold === 'head') && (
        <FocusPanelView
          left={sidebarRight}
          kind={panel.kind}
          card={panelCard}
          of={detail?.of}
          agent={agentName}
          reviewedTitle={panelCard.reviewing ? cards?.find((c) => c.id === panelCard.reviewing!.card)?.title : undefined}
          lines={rec ? timelineLines(rec.record, panelCard.edited ?? rec.edited) : []}
          pictures={(rec?.record.pictures ?? []).map((id, i) => ({ id, url: picture(id)!, caption: pictureCaption(rec!.record, id, i + 1) }))}
          shots={(panelCard.shots ?? []).map((x) => ({ frame: x.frame, before: picture(x.before), after: picture(x.after), ...(x.new ? { new: true } : {}), ...(x.same ? { same: true } : {}) }))}
          reply={panelCard.reply ? replyText(panelCard) : ''}
          view={ui.view} tab={ui.tab} moreOpen={ui.moreOpen}
          onTab={ui.setTab} onFlip={ui.setView} onMoreOpen={ui.setMoreOpen}
          onClose={ui.close}
          {...panelMoves(panelCard)}
          onPrev={step(-1)} onNext={step(1)} pending={pendingEdit(panelCard.id)} locked={cap.settling === panelCard.id}
          onDecide={(v, o, more) => void decideAndNext(panelCard.id, v, o, more)} busy={ui.deciding === panelCard.id}
          review={panel.kind === 'review' ? {
            page: ui.page, onPage: (i, o, thumb) => toPage(i, pagesOf(panelCard).length, o, thumb ? 'jam-frame-tab' : 'jam-page'), seen: ui.seen[panelCard.id] ?? [],
            pane: ui.pane, onPane: (pane, o) => { const h = cmd('jam-pane', { ...o, arg: pane }); ui.setPane(pane); endAfterFrames(h) },
            menu: ui.menu, onMenu: (on, o) => reviewMenu(on, o), pop: ui.pop, onPop: (on, o) => { const h = cmd('jam-frames', o); ui.setPop(on); endAfterFrames(h) },
            ...(panelCard.kind === 'capture' ? { onFeedback: (o: CmdOpts) => void giveFeedback(panelCard.id, o) } : {}),
            onFocus: openFocus, ...(panelCard.thread ? { onThread: (o: CmdOpts) => threadFromReview(panelCard.id, o) } : {}),
            onClose: (o) => { cmd('jam-close', o); ui.close() },
            by: ranLine(panelCard), runFrames: roundFrames(panelCard), onCanvas: (f) => onCanvas.has(f),
          } : undefined}
        />
      )}
      <JamFocus />
      <ContextMenu menu={cm.menu} close={cm.close} />
    </>
  )
}

/**
 * A thread no card on the canvas can show (spec 28 A4.6 #30, r1 #3, r2 #2, r3 #1): a question with no frame, one whose
 * frame left its board, an early question while its card still works, a resolved thread. Its root line, its last
 * message, the status of each Jam comment card on it - the thread card's own icon, tooltip and popover, so its Retry or
 * its three choices act as there - and a field that answers in the thread: with @marver when a Jam card is on the
 * thread (the answer carries the work on, as the capture panel's does), as typed otherwise (a tag would start a run
 * nobody asked for). Resolved, it reads only - "Resolved", no field: a reply would land in a closed thread and reopen
 * nothing - and its cards' status stays, since a resolve keeps a working card running.
 */
function ThreadPanel({ board, id }: { board: string; id: string }) {
  const t = useComments((s) => s.threads.find((x) => x.id === id && (!x.board || x.board === board)))
  const cards = useJamQueue((s) => s.cards)
  const frame = useStore((s) => (t?.frame ? s.manifest?.frames.find((f) => f.id === t.frame)?.title ?? t.frame : null))
  const onThread = (cards ?? []).filter((c) => c.board === board && c.thread === id)
  const line = (b?: string) => (b ?? '').replace(/\s+/g, ' ').trim()
  const last = t && t.replies.length ? t.replies[t.replies.length - 1] : t
  const answer = async (text: string, files: FileRef[] = [], onRefused?: OnRefused) => {
    const body = onThread.length && !/@marver\b/i.test(text) ? `@marver ${text}`.trim() : text
    const ok = await useComments.getState().replyOk(id, body, undefined, files.length ? files : undefined, onRefused ? { onRefused } : undefined)
    if (!ok) useStore.getState().toast('your answer was not sent - try again')
    return ok
  }
  return (
    <div className="jm-panel jm-thread" data-jam-thread-panel={id} {...(t?.resolved ? { 'data-resolved': '' } : {})}>
      <div className="top">
        <h3>{frame ?? (t && validBoardAnchor(t.anchor) ? boardPlace(t.anchor) : 'Thread')}</h3>
        {t?.resolved && <span className="dim" data-jam-thread-resolved="">Resolved</span>}
      </div>
      <div className="jm-body">
        {!t ? <p>This thread is gone.</p> : <>
          <div className="jm-reply" data-jam-thread-root="">
            {t.agent ? <Marver size={20} /> : <Avatar author={t.author} size={20} />}
            <p>{line(t.body)}</p>
          </div>
          {last && last !== t && (
            <div className="jm-reply" data-jam-thread-last="">
              {last.agent ? <Marver size={20} /> : <Avatar author={last.author} size={20} />}
              <p>{last.body}</p>
            </div>
          )}
          {/* each Jam comment card's status, by its tag's time in the thread card: here the same icon and popover */}
          {onThread.filter((c) => c.kind === 'comment').map((c) => (
            <div key={c.id} className="jm-thread-status"><TagStatus board={board} eventId={c.events[c.events.length - 1]} harness={HARNESS} /></div>
          ))}
          {!t.resolved && (
            <AsksAnswer tag={onThread.length > 0} onAnswer={answer} board={board} />
          )}
        </>}
      </div>
    </div>
  )
}

/** In play: just right of the stage's navigator (its restart and frame arrows), where the counter sits. */
function playNavRight(): number {
  const r = document.querySelector('.sh-play-nav')?.getBoundingClientRect()
  return r ? Math.round(r.right + 8) : 176
}

/** What the microphone question shows now: the question, the download, its progress. */
function voiceAsk(v: ReturnType<typeof useJamVoice.getState>) {
  const d = v.download
  const step = v.choice === null ? 'ask' as const
    // the engine could not start: why, and a way to try again - never a download that would not help
    : v.server === 'unavailable' ? 'unavailable' as const
    : d?.state === 'downloading' ? 'downloading' as const : d?.state === 'checking' ? 'checking' as const
    : d?.state === 'failed' ? 'failed' as const : 'download' as const
  return {
    step, mb: v.mb, progress: d && d.total ? d.received / d.total : 0, error: v.server === 'unavailable' ? v.reason : d?.error,
    // `jam-voice` ends when the consent or the download state changed; "Not now" backed out, "Typed notes only" chose
    onYes: (h: CmdHandle) => void v.setChoice('yes').then(() => h.done(), () => h.done()),
    onNo: (h: CmdHandle) => { void v.setChoice('no'); if (step === 'unavailable') h.done(); else h.cancel() },
    onDownload: (h: CmdHandle) => void v.startDownload().then(() => endOnDownload(h)),
  }
}

/** `jam-voice`'s Download or Try again: ends with the download, as the poll sees it after the request was answered - each
 *  answer's `download` is a new object, so a failure from before it never counts. The listener goes once nothing more can
 *  be written: the command's deadline, and as long again for a late end. */
function endOnDownload(h: CmdHandle) {
  const stop = useJamVoice.subscribe((s, p) => {
    if (s.download === p.download && s.server === p.server) return
    const d = s.download?.state
    if (d === 'failed' || s.server === 'unavailable') { stop(); h.fail('download-failed') }
    else if (d === 'done' || s.server === 'ready' || s.server === 'loading') { stop(); h.done() }
  })
  setTimeout(stop, 2 * COMMANDS['jam-voice'].deadlineMs)
}

/** The caption's words: the newest phrase in ink, a little of what came before it dim. */
function captionOf(heard: Heard[] | undefined): { old: string; live: string } | undefined {
  if (!heard?.length) return undefined
  const text = heard.map((w) => w.w)
  const live = text.slice(-12)
  const old = text.slice(Math.max(0, text.length - 24), Math.max(0, text.length - 12))
  return { old: old.join(' '), live: live.join(' ') }
}

/** Open a card's thread with the caret in its reply field - to add to the conversation. `h` ends once the thread is drawn. */
function replyIn(c: JamCard, h: CmdHandle) {
  if (!c.thread) { h.fail('refused'); return }
  void endOnOk(h, openThread(c))
  // once the thread's card has drawn (on another board, once that board has loaded)
  const until = performance.now() + 3_000
  const focus = () => {
    const el = useComments.getState().active === c.thread ? document.querySelector<HTMLTextAreaElement>('.cm-card textarea')
      : useJamUi.getState().panel?.id === c.id ? document.querySelector<HTMLTextAreaElement>('.jm-asks textarea') : null
    if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length) } else if (performance.now() < until) requestAnimationFrame(focus)
  }
  requestAnimationFrame(focus)
}

/** A tile's right-click menu: what can be done with this capture now. */
/** A capture refused for its size (code review r2 #2): kept in this browser - saved as a file to keep or hand on, or
 *  discarded for good. */
function refusedMenu(id: string): MenuItem[] {
  return [
    { label: 'Save the record', icon: <ExportIcon size={14} />, onClick: () => { const h = cmd('jam-save-record', { via: 'context', in: 'shell' }); if (saveRefused(id)) h.done(); else h.fail('refused') } },
    { label: 'Discard', icon: <XIcon size={14} />, onClick: () => { const h = cmd('jam-drop', { via: 'context', in: 'shell' }); if (discardRefused(id)) h.done(); else h.fail('refused') } },
  ]
}

function tileMenu(c: JamCard): MenuItem[] {
  const fresh = () => useJamQueue.getState().cards?.find((x) => x.id === c.id)
  const act = (a: JamAction) => (h: CmdHandle) => { const card = fresh(); if (card) void endOnOk(h, useJamQueue.getState().act(card, a)); else h.fail('refused') }
  // each item is its command: named at its click, ended by what it runs
  const item = (label: string, icon: ReactNode, name: CmdName, run: (h: CmdHandle) => void): MenuItem => ({ label, icon, onClick: () => run(cmd(name, { via: 'context', in: 'shell' })) })
  // one icon per action, never two alike in a menu: open (eye), review (checklist), resume (play), rename
  // (pencil), add to queue (send arrow), keep (notebook), do next (to the top), retry, reply, thread, drop
  const open = item(c.state === 'review' ? 'Review' : c.state === 'draft' ? 'Open read-back' : 'Open', c.state === 'review' ? <CheckSquareOffsetIcon size={14} /> : <EyeIcon size={14} />, 'jam-open', (h) => void endOnOk(h, openTile(c.id)))
  const rename: MenuItem = { label: 'Rename', icon: <PencilSimpleIcon size={14} />, panel: (close) => <RenameField card={c} close={close} /> }
  const reply = c.thread ? [item('Reply in thread', <ArrowBendUpLeftIcon size={14} />, 'jam-reply', (h) => replyIn(c, h))] : []
  const thread = c.thread ? [item('Open thread', <CommentIcon size={14} />, 'jam-thread', (h) => void endOnOk(h, openThread(c)))] : []
  switch (c.state) {
    case 'draft': return [open, item('Resume capture', <PlayIcon size={14} />, 'jam-resume', (h) => void endOnOk(h, resumeDraft(c.id))), rename,
      item('Add to queue', <ArrowUpIcon size={14} />, 'jam-confirm', (h) => void endOnOk(h, decideDraft(c.id, 'confirm'))), item('Keep, do not send', <NotebookIcon size={14} />, 'jam-keep', (h) => void endOnOk(h, decideDraft(c.id, 'keep'))),
      item('Drop', <XIcon size={14} />, 'jam-drop', (h) => void endOnOk(h, decideDraft(c.id, 'drop')))]
    case 'queued': return c.kind === 'capture'
      ? [open, rename, item('Do next', <ArrowLineUpIcon size={14} />, 'jam-do-next', act('first')), item('Keep, do not send', <NotebookIcon size={14} />, 'jam-keep', act('keep')), item('Drop', <XIcon size={14} />, 'jam-drop', act('drop'))]
      : [open, item('Drop', <XIcon size={14} />, 'jam-drop', act('drop'))]   // a queued record: open or drop it
    case 'review': return [open, ...reply, ...thread, rename]
    case 'asks': return [...reply, open, rename]
    case 'failed': return [item('Retry', <ReloadIcon size={14} />, 'jam-retry', act('retry')), open, ...thread, item('Drop', <XIcon size={14} />, 'jam-drop', act('drop'))]
    case 'working': {
      // a run your session went quiet on (spec 29b): give it back, run it in the background, or drop it
      if (c.runner?.kind !== 'session' || c.runner.state !== 'stalled') return [open, ...reply, ...thread, rename]
      const run = (a: 'again' | 'background' | 'drop') => (h: CmdHandle) => { const card = fresh(); if (card) void endOnOk(h, useJamQueue.getState().runAct(card, a)); else h.fail('refused') }
      return [item('Give it back to your session', <ReloadIcon size={14} />, 'jam-again', run('again')), item('Run it in the background', <ArrowUpIcon size={14} />, 'jam-background', run('background')), open, ...thread, item('Drop it', <XIcon size={14} />, 'jam-drop', run('drop'))]
    }
    default: return [open, ...reply, ...thread, rename]
  }
}

/** Rename, in place of the menu: the title as it is, ⏎ saves, Esc leaves; empty gives back its first words. */
function RenameField({ card, close }: { card: JamCard; close: () => void }) {
  const [text, setText] = useState(card.named ? card.title ?? '' : card.title === 'Capture' ? '' : card.title ?? '')
  const ref = useRef<HTMLInputElement>(null)
  useEffect(() => { requestAnimationFrame(() => ref.current?.select()) }, [])
  const save = async (h: CmdHandle) => {
    const fresh = useJamQueue.getState().cards?.find((x) => x.id === card.id)
    if (!fresh) h.fail('refused')
    else if (!(await endOnOk(h, useJamQueue.getState().act(fresh, 'rename', text)))) useStore.getState().toast('the capture could not be renamed - look again')
    close()
  }
  return (
    <div className="jm-rename">
      <input ref={ref} value={text} maxLength={80} placeholder="Name this capture" aria-label="Capture name"
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          e.stopPropagation()
          const how: CmdOpts = { via: 'key', in: 'shell', keys: keysOf(e) }
          if (e.key === 'Enter') void save(cmd('jam-rename', how))
          if (e.key === 'Escape') { cmd('jam-rename', how).cancel(); close() }
        }} />
    </div>
  )
}

/** Page 0's "by Claude Code · 0:47": the run's own agent and working time (card.ran, spec 41); none on an older journal. */
function ranLine(c: JamCard): string | undefined {
  if (!c.ran?.agent) return undefined
  const who = HARNESS[c.ran.agent] ?? c.ran.agent
  if (c.ran.ms === undefined || !Number.isFinite(c.ran.ms) || c.ran.ms < 0) return `by ${who}`
  const sec = Math.round(c.ran.ms / 1000)
  return `by ${who} · ${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`
}

/** The folded head's count: "7 changed frames" - the run's changed frames (spec 41 section 5). */
function changedLine(c: JamCard): string | undefined {
  const n = framePages(c).length
  return n ? `${n} changed frame${n === 1 ? '' : 's'}` : undefined
}

/** The agent's reply to a card, as the thread shows it. */
function replyText(c: JamCard): string {
  const threads = useComments.getState().threads
  const t = threads.find((x) => x.id === c.thread)
  return t?.replies.find((r) => r.id === c.reply)?.body ?? ''
}

/** Lift the bottom edge while the lane shows: the sidebar stops above it, the Update pill, toasts and
 *  notices rise one lane. Returns the class for `.sh-app` - in its className, so a re-render of the app
 *  (interact on or off, the theme) never drops it. */
export function useLaneLift(): string {
  return useLaneShown() ? ' jm-lane-on' : ''
}
