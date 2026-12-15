/**
 * Comment surfaces on the canvas. Canvas-first: pins live ON the frame
 * at their anchored elements; an inactive frame collapses its open threads into a
 * top-right stack; the thread card opens beside its pin. Pins keep a screen-space
 * size via --sh-inv (the vbadge pattern) so zoom never shrinks them away, and never
 * overlap (pin-layout.ts places them).
 */
import { leaveDrawing, useDrawPlay } from './draw/play-state.ts'
import { underChrome } from './draw/chrome.ts'
import { TOP } from './inset.ts'
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { avatarFallback, newDraftKey, replyDraftKey, useComments, type Pending } from './comments-store.ts'
import { OWNER_READ_ONLY } from './comment-keys.ts'
import { useDraft, useDraftFiles } from './drafts.ts'
import { useAccount } from './account.ts'
import { api } from './api.ts'
import { CONFIG, PUBLISHED, useStore, type Node } from './store.ts'
import { threadHostKey } from './keys.ts'
import { isNoteAnchor, resolveNoteAnchor, useNotes } from './notes.ts'
import { bootCancelled, canvasCtl } from './canvas/ctl.ts'
import { validBoardAnchor } from '../../shared/anchor.ts'
import { isLatest, navigatedByHand } from './goto.ts'
import { MARKER, placeMarkers, type Placed } from './pin-layout.ts'
import { bootHash, buildHash, parseHash, writeHash } from './hash.ts'
import { isLegacyLink } from './legacy-links.ts'
import { CheckIcon, CheckSquareOffsetIcon, LinkIcon, MarverMark, PencilSimpleIcon, PlusIcon, XIcon } from './icons.tsx'
import { Tip } from './Tip.tsx'
import { TagStatus } from './jam-ui.tsx'
import { CaptureBlock } from './jam-panel.tsx'
import { useJamQueue } from './jam-queue.ts'
import { mentionAlerts, mentionPeople, parseBody, type MentionPerson } from './mentions.ts'
import { slideSize, stageFit } from '../const.ts'
import { cmd, keysOf, type CmdHandle, type CmdOpts } from './commands.ts'
import type { AgentMeta, Thread } from '../../shared/events.ts'
import { sameFiles, type FileRef } from '../../shared/files.ts'
import { ALL_SCENES } from '../../shared/board-tree.ts'
import { chipsOf, Composer, forgetSent, markMissing, storedRefs, type ComposerFile } from './composer.tsx'
import { SentFiles } from './file-chips.tsx'

/** Tint the pin / composer / thread card EDGES (border, outline, focus ring) in the anchored
 *  element's own laser hue (captured at pick as anchor.el.hue) via --cm-line/--cm-line-ring.
 *  Deliberately NOT the button fills (--comment stays green: white text on a saturated hue
 *  fails at yellow/green/cyan) and NOT the avatar (keeps its per-user colour). No hue -> the
 *  CSS falls back to the green token. */
export function hueVars(hue?: number): React.CSSProperties {
  // guard NaN / Infinity from a bad persisted anchor - an invalid custom property would
  // suppress the CSS fallback and leave the edge uncoloured
  if (!Number.isFinite(hue)) return {}
  const h = hue as number
  // --cm-solid is the FILLED-button colour (send / sign-in): a hue-aware lightness so the
  // white glyph keeps contrast - yellow/green/cyan read light, so they go darker.
  const l = (h >= 40 && h < 75) ? 34 : (h >= 75 && h < 165) ? 36 : (h >= 165 && h < 200) ? 38 : 45
  return {
    '--cm-line': `hsl(${h} 95% 45%)`,
    '--cm-line-ring': `hsl(${h} 95% 50% / .30)`,
    '--cm-solid': `hsl(${h} 85% ${l}%)`,
  } as React.CSSProperties
}
const anchorHue = (a: unknown): number | undefined => (a as any)?.el?.hue ?? (a as any)?.hue

const rel = (ts: number) => {
  const m = Math.round((Date.now() - ts) / 60_000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  if (m < 24 * 60) return `${Math.round(m / 60)}h`
  return `${Math.round(m / 1440)}d`
}

/** The Marver mark avatar: accent-blue disc + Marver's mark in white (front ring solid, rear piece
 *  at 45%). One place, reused by the thread header, the pin/stack marker, and the notification pill. */
export function MarverAvatar({ size = 24 }: { size?: number }) {
  // the mark's height at .42 of the disc (its width ~.48, near what the old parallelogram spanned) keeps clear
  // blue padding around it even in the marker, where a 2px white border shrinks the visible disc (a
  // bigger mark looked nearly cut there).
  return (
    <span className="cm-avatar cm-marver" style={{ width: size, height: size }} aria-label="Marver">
      <MarverMark size={Math.round(size * 0.42)} />
    </span>
  )
}

/** The face a marker uses for Marver - built here from a message's own `agent: true`, so no author data can claim it */
export const MARVER_FACE = Object.freeze({ agent: true as const })

export function Avatar({ author, size = 22 }: { author?: { email?: string; name?: string; avatar?: string; agent?: boolean }; size?: number }) {
  const me = useComments((s) => s.me)
  const local = useComments((s) => s.local)
  if (author === MARVER_FACE) return <MarverAvatar size={size} />   // Marver shows as its own participant
  // dev: an account-less author IS the person at this keyboard - render the CURRENT identity,
  // not the snapshot the event happened to store (old "Designer" events become you, live)
  const a = local && me && !author?.email ? { ...author, ...me } : author
  if (a?.avatar) return <img className="cm-avatar" src={a.avatar} width={size} height={size} alt="" />
  const { initials, hue } = avatarFallback(a)
  return (
    <span className="cm-avatar" style={{ width: size, height: size, fontSize: size * 0.42, background: `hsl(${hue} 55% 45%)` }}>
      {initials}
    </span>
  )
}

type Face = { email?: string; id?: string; name?: string; avatar?: string; agent?: boolean }

/** The signal a marker (pin or stack) carries: WHO took part and HOW MANY comments
 *  in total - root + every reply, across all the given threads. Unique participants
 *  in first-seen order; a single reply-less comment counts as 1. */
function markerDigest(threads: Thread[]): { faces: Face[]; count: number } {
  const seen = new Map<string, Face>()
  let count = 0
  // namespace the identity key so an email can never collide with someone's name, and normalize
  // email case. An AGENT message is its own participant ("Marver"), NOT the owner who authored
  // it - so the marker shows N + Marver. Every email-less human face collapses to ONE key: in
  // dev those snapshots ("Designer", "You", nothing) are all the person at this keyboard, and
  // Avatar renders them all as the live identity - two keys would show identical twin faces.
  const add = (a: Face | undefined, agent?: boolean) => {
    // the message's own flag decides (spec 39 B7) - never an author object that says it is an agent
    const face: Face | undefined = agent ? MARVER_FACE : a
    // published transport carries the opaque id instead of an email - same
    // namespacing rule, different stable key
    const k = agent ? 'marver' : a?.email ? `e:${a.email.toLowerCase()}` : a?.id ? `i:${a.id}` : 'local'
    if (face && !seen.has(k)) seen.set(k, face)
  }
  for (const t of threads) {
    count += 1 + t.replies.length
    add(t.author, t.agent)
    for (const r of t.replies) add(r.author, r.agent)
  }
  return { faces: [...seen.values()], count }
}

/** The face of a marker: up to `max` overlapping avatars + the total count when >1.
 *  One shape for pins (one thread, anchored) and stacks (all threads on a frame). */
export function MarkerFace({ threads, max = 3 }: { threads: Thread[]; max?: number }) {
  const { faces, count } = markerDigest(threads)
  return (
    <>
      {faces.slice(0, max).map((a, i) => <Avatar key={i} author={a} size={24} />)}
      {count > 1 && <b>{count}</b>}
    </>
  )
}

type Point = { x: number; y: number }
/** spec 39: a comment on a drawing's element or paper (el.draw) */
export const isDrawAnchorish = (a: unknown): boolean => !!(a as any)?.el?.draw

/** Open threads in creation order - the order markers are placed in, so a newer one moves, never
 *  an older one. */
export const byCreation = (threads: Thread[]): Thread[] => [...threads].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))

/** Place one surface's markers - a canvas frame (node px) or the stage (screen px, inv 1): fixed
 *  points, a fixed marker size, the column for threads with no point. It reads nothing a selection
 *  or an open card changes, so neither ever moves a marker. */
export const placePins = (threads: Thread[], points: Map<string, Point | null>, frameW: number, inv: number) =>
  placeMarkers(byCreation(threads).map((t) => ({ id: t.id, point: points.get(t.id) ?? null })), frameW, inv)

/** The placed markers, with a thin line from each one that had to move to its point. */
export function Pins({ threads, placed, orphans, inv, active, alertIds, offs, published }: {
  threads: Thread[]; placed: Map<string, Placed>; orphans: Set<string>
  inv: number; active: string | null; alertIds?: Set<string>
  /** spec 39: a drawing's pins whose element is outside the drawing's own view - parked in the column, a click brings it */
  offs?: Set<string>
  /** a published canvas: a gone element there is one changed since it was published */
  published?: boolean
}) {
  const { setActive } = useComments.getState()
  // a pin wears the thin Marver-blue working ring while the agent works on its thread (spec 27)
  const working = useJamQueue((s) => s.cards)?.filter((c) => c.state === 'working').map((c) => c.thread) ?? []
  return (
    <>
      {threads.map((t) => {
        const p = placed.get(t.id)!
        const orphan = orphans.has(t.id)
        const off = !orphan && !!offs?.has(t.id)
        return [
          p.lead && <i key={`${t.id}-lead`} data-lead={t.id} className="cm-lead" aria-hidden style={{ left: p.lead.x, top: p.lead.y, height: p.y - MARKER.h * inv - p.lead.y }} />,
          <div key={t.id} data-thread={t.id} className={`cm-pin sh-no-pan${t.id === active ? ' on' : ''}${orphan ? ' orphan' : ''}${off ? ' off' : ''}${alertIds?.has(t.id) ? ' mention' : ''}${working.includes(t.id) ? ' working' : ''}`}
            style={{ left: p.x, top: p.y, ...hueVars(anchorHue(t.anchor)) }}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => { e.stopPropagation(); cmd(t.id === active ? 'thread-close' : 'thread-open', { via: 'click', in: 'shell', frame: t.frame }); setActive(t.id === active ? null : t.id) }}
            title={off ? "out of the drawing's view - click to bring it in" : orphan ? (isDrawAnchorish(t.anchor) && published ? 'changed since this was published - comment parked' : 'the anchored element is gone - comment parked') : undefined}>
            <MarkerFace threads={[t]} max={2} />
          </div>,
        ]
      })}
    </>
  )
}

/** Lives inside FrameNode's body, over the iframe. Owns anchor resolution for its frame. */
export function CommentLayer({ node, frameId, iframe }: { node: Node; frameId: string; iframe: React.RefObject<HTMLIFrameElement | null> }) {
  const show = useComments((s) => s.show)
  const showAnchor = useComments((s) => s.showAnchor)
  const active = useComments((s) => s.active)
  const draft = useComments((s) => s.draft)
  // select the stable array, filter in render - a selector returning a fresh
  // .filter() array re-renders forever (Object.is never matches)
  const allThreads = useComments((s) => s.threads)
  const allNodes = useStore((s) => s.nodes)
  // one owner per thread (keys.ts): the stored anchor when it still holds, else the
  // first node showing the frame - a stale key (pre-0.8.1 random keys, board rewrites,
  // deleted copies) degrades to the frame, never to invisible, and never to two pins
  const threads = allThreads.filter((t) => t.frame === frameId && threadHostKey(t, allNodes) === node.key)
  const selected = useStore((s) => s.selection.includes(node.key))
  const { setActive } = useComments.getState()
  // each in-frame thread's attach point, in the frame's px - null when its element is gone
  const [framePoints, setFramePoints] = useState<Record<string, Point | null>>({})
  // the zoom markers are placed at: the store commits it once a zoom settles, never mid-gesture,
  // so markers hold still while you zoom and land once
  const scale = useStore((s) => s.scale)
  // a slide renders at its stage and the node scales it (FrameNode): rects the frame reports are
  // in stage px, so they map through the same fit into the node's coordinates
  const frameEntry = useStore((s) => s.frameFor(node))
  // spec 39: a drawing answers for its own elements - pins follow them (pushed), park when out of its view
  const isDraw = frameEntry?.kind === 'draw'
  const [offKeys, setOffKeys] = useState<Set<string>>(() => new Set())
  const placedAt = useRef<Record<string, Point>>({})
  const stage = frameEntry ? slideSize(frameEntry, CONFIG.viewports) : null
  const fit = stage ? stageFit(stage, { w: node.w, h: node.h }) : null
  const inNode = <R extends { x: number; y: number; w: number; h: number }>(r: R): R =>
    fit ? { ...r, x: fit.ox + r.x * fit.k, y: fit.oy + r.y * fit.k, w: r.w * fit.k, h: r.h * fit.k } : r
  const pointInNode = (p: Point): Point => (fit ? { x: fit.ox + p.x * fit.k, y: fit.oy + p.y * fit.k } : p)

  const open = threads.filter((t) => !t.resolved)
  const anchored = open.filter((t) => (t.anchor as any)?.el)
  // whether the ACTIVE thread is still open on this frame - a dep for the highlight effect so
  // a remote resolve (thread leaves `open` while `active` is unchanged) still clears the lock
  const activeShown = !!active && open.some((t) => t.id === active)

  // anchors split by where they live: in the frame document (inspect.js resolves them over
  // postMessage) or on a sticky note (spec 18: shell DOM, resolved right here)
  const inFrame = anchored.filter((t) => !isNoteAnchor(t.anchor))
  const onNote = anchored.filter((t) => isNoteAnchor(t.anchor))
  // resolve anchors against the live frame whenever threads, their anchors (a re-pin) or the
  // document change
  // a drawing's composing draft is followed too (key 'draft'): the composer moves with its element (spec 39 B2)
  const draftOnDraw = isDraw && draft?.nodeKey === node.key && isDrawAnchorish(draft.anchor) ? draft.anchor : null
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!win || node.status !== 'ready' || (!inFrame.length && !draftOnDraw)) {
      // nothing to follow: a drawing stops pushing (an explicit unsubscribe, spec 39 B2)
      if (win && isDraw) win.postMessage({ type: 'sh:resolve-anchors', anchors: [] }, location.origin)
      return
    }
    const list = inFrame.map((t) => ({ key: t.id, anchor: t.anchor }))
    if (draftOnDraw) list.push({ key: 'draft', anchor: draftOnDraw })
    const ask = () => win.postMessage({ type: 'sh:resolve-anchors', anchors: list }, location.origin)
    const layer = () => document.querySelector(`[data-node="${CSS.escape(node.key)}"] .cm-layer`) as HTMLElement | null
    const onMsg = (e: MessageEvent) => {
      if (e.source !== win || e.origin !== location.origin || e.data?.type !== 'sh:anchor-rects' || e.data.channel) return
      const rects: any[] = e.data.rects ?? []
      // a drawing mid-gesture (a pan, a zoom, a drag, edits arriving): pins move by translation only, written straight to
      // their style - no render; leads hide; the overlap pass runs once it stops (spec 39 B2, "land once")
      if (isDraw && e.data.moving) {
        const L = layer()
        L?.classList.add('cm-moving')
        for (const r of rects) {
          if (r.orphan || !r.point) continue
          const was = placedAt.current[r.key]
          // the composing draft moves with its element too (review r1 #9)
          const pin = (r.key === 'draft' ? L?.querySelector('.cm-draft') : L?.querySelector(`[data-thread="${CSS.escape(r.key)}"]`)) as HTMLElement | null
          if (pin && was) pin.style.translate = `${r.point.x - was.x}px ${r.point.y - was.y}px`
        }
        return
      }
      const L = layer()
      if (L) { L.classList.remove('cm-moving'); for (const pin of L.querySelectorAll<HTMLElement>('.cm-pin, .cm-draft')) pin.style.translate = '' }
      const next: typeof framePoints = {}
      const off = new Set<string>()
      const origin = isDraw ? L?.getBoundingClientRect() : undefined
      const k = origin && L?.offsetWidth ? origin.width / L.offsetWidth : 1
      for (const r of rects) {
        if (r.orphan) { next[r.key] = null; continue }
        // under the drawing's chrome (its view controls, its bar) is out of view too (review r2 #6)
        const covered = !!origin && !!r.point && underChrome(origin.left + r.point.x * k, origin.top + r.point.y * k)
        if ((r.off || covered) && r.key !== 'draft') { off.add(r.key); next[r.key] = null; continue }
        next[r.key] = r.point
        placedAt.current[r.key] = r.point
      }
      setFramePoints((cur) => (JSON.stringify(cur) === JSON.stringify(next) ? cur : next))
      setOffKeys((cur) => (cur.size === off.size && [...off].every((k) => cur.has(k)) ? cur : off))
    }
    window.addEventListener('message', onMsg)
    ask()
    const iv = setInterval(ask, isDraw ? 8000 : 4000)   // re-renders, scroll, hot reloads - cheap to re-ask (a drawing pushes)
    return () => { clearInterval(iv); window.removeEventListener('message', onMsg) }
  }, [node.status, inFrame.map((t) => `${t.id}:${JSON.stringify(t.anchor)}`).join(','), JSON.stringify(draftOnDraw), iframe, isDraw])

  // spec 39 A2/B2: a drawing thread opened on purpose brings its element into the drawing's view, once; at rest the
  // drawing goes back to its frame view when the thread closes (spec 38 keeps the at-rest view the frame's)
  const revealed = useRef<string | null>(null)
  // a reloaded drawing has forgotten what it was shown: reveal again (review r1 #7)
  useEffect(() => { if (node.status !== 'ready') revealed.current = null }, [node.status])
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!win || !isDraw || node.status !== 'ready') return
    const t = active ? open.find((x) => x.id === active && isDrawAnchorish(x.anchor)) : undefined
    if (t && revealed.current !== t.id) {
      revealed.current = t.id
      win.postMessage({ type: 'sh:draw-cmd', op: 'reveal', anchor: t.anchor }, location.origin)
    } else if (!t && revealed.current) {
      revealed.current = null
      if (useStore.getState().interact !== node.key) win.postMessage({ type: 'sh:draw-cmd', op: 'view', v: 'frame' }, location.origin)
    }
  }, [active, isDraw, node.status, node.key])

  // spec 39 B4: in drawing mode, a comment sent or closed gives the keyboard back to the drawing (the next R draws) - a
  // sent draft opens its new thread, so the draft's end counts on its own (review r1 #6)
  const hadDraft = useRef(false)
  const hadThread = useRef(false)
  useEffect(() => {
    const draftHere = !!draft && draft.nodeKey === node.key
    const threadHere = !!active && open.some((t) => t.id === active)
    const ended = (hadDraft.current && !draftHere) || (hadThread.current && !threadHere && !draftHere)
    if (ended && isDraw && useStore.getState().interact === node.key) {
      const ae = document.activeElement as HTMLElement | null
      if (!ae || ae === document.body || !ae.closest('input, textarea, [contenteditable]')) iframe.current?.contentWindow?.postMessage({ type: 'sh:draw-cmd', op: 'focus' }, location.origin)
    }
    hadDraft.current = draftHere
    hadThread.current = threadHere
    // activeShown: the card itself (a thread resolved by someone else closes it with `active` unchanged - review r4)
  }, [draft, active, activeShown, isDraw, node.key])
  // note anchors: their own map, measured in the shell, in node-body coordinates (negative x -
  // the note is left of the frame). The composing draft is measured too (key 'draft'), so it
  // follows a fold like a saved pin. A folded column parks pins on the fold; a note whose file
  // is gone, or whose element the markdown no longer has, parks like an orphan. Re-measured on
  // every fold/unfold (twice: at once and past the transition) and on the same 4 s beat.
  const [noteRects, setNoteRects] = useState<Record<string, { x: number; y: number; w: number; h: number } | null>>({})
  const notesState = useNotes()
  const draftOnNote = draft?.nodeKey === node.key && isNoteAnchor(draft.anchor) ? draft.anchor : null
  useEffect(() => {
    if (!onNote.length && !draftOnNote) { setNoteRects((r) => (Object.keys(r).length ? {} : r)); return }
    const measure = () => {
      const host = document.querySelector(`[data-node="${CSS.escape(node.key)}"]`) as HTMLElement | null
      const origin = host?.querySelector('.cm-layer')?.getBoundingClientRect()
      if (!host || !origin) return
      const s = origin.width ? origin.width / host.offsetWidth : 1
      const toBody = (r: DOMRect) => ({ x: (r.left - origin.left) / s, y: (r.top - origin.top) / s, w: r.width / s, h: r.height / s })
      const column = host.querySelector('.sh-notes')
      const fold = column?.querySelector('.sh-notes-fold')
      const place = (a: any) => {
        const body = column?.querySelector(`[data-sticky="${a.el.note}"] .sh-sticky-body`)
        if (!body) return null
        if (column!.classList.contains('off')) return fold ? toBody(fold.getBoundingClientRect()) : null
        const el = resolveNoteAnchor(a, body)
        return el ? toBody(el.getBoundingClientRect()) : null
      }
      const next: typeof noteRects = {}
      for (const t of onNote) next[t.id] = place(t.anchor)
      if (draftOnNote) next.draft = place(draftOnNote)
      setNoteRects(next)
    }
    measure()
    const late = setTimeout(measure, 260)
    const iv = setInterval(measure, 4000)
    return () => { clearTimeout(late); clearInterval(iv) }
  }, [onNote.map((t) => t.id).join(','), draftOnNote, notesState.all, notesState.hidden.join(','), node.key, node.w, node.h])
  /** This node's sticky column when it is showing: the docked card must clear it (world px). */
  const noteColumn = (): HTMLElement | null => document.querySelector(`[data-node-notes="${CSS.escape(node.key)}"]:not(.off)`)

  // #4/#5: drive the persistent element highlight into this frame - the composing draft on
  // this node (lock on pick), or the open thread anchored here (highlight on open). null
  // clears it, so the shell owns the release; on a failed/late resolve the frame re-applies
  // on its next anchor-resolve tick. The self-lock on pick handles the instant case.
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!win || node.status !== 'ready') return
    // ONLY light an element while its thread is the active one (or a draft is composing on
    // it) AND pins are shown AND element focus is on (⇧T) - closing the thread, hiding
    // comments (⇧C), or dimming focus clears it, so a stray outline never lingers.
    const draftHere = draft?.nodeKey === node.key ? (draft.anchor as any) : null
    const activeHere = active ? open.find((t) => t.id === active && (t.anchor as any)?.el) : undefined
    const anchor = show && showAnchor ? (draftHere ?? (activeHere ? (activeHere.anchor as any) : null)) : null
    win.postMessage({ type: 'sh:highlight-anchor', frame: frameId, anchor: isNoteAnchor(anchor) ? null : anchor ?? null }, location.origin)
    // a note anchor lights its element in the shell the way the frame lights its own
    const host = document.querySelector(`[data-node="${CSS.escape(node.key)}"]`)
    for (const el of host?.querySelectorAll('[data-sh-lock]') ?? []) el.removeAttribute('data-sh-lock')
    if (isNoteAnchor(anchor)) {
      const body = host?.querySelector(`[data-sticky="${anchor.el.note}"] .sh-sticky-body`)
      const el = body && resolveNoteAnchor(anchor, body)
      if (el) el.setAttribute('data-sh-lock', '')
    }
    // active/draft/show/showAnchor/activeShown and the active anchor (a re-pin) are the triggers;
    // `open` is read fresh from the closure
  }, [active, draft, show, showAnchor, activeShown, JSON.stringify(open.find((t) => t.id === active)?.anchor ?? null), node.status, node.key, frameId, iframe])

  // the open card's frozen side (D3) - a HOOK, so it must live above the early returns; and the
  // reset must too: a card can close via the inactive-frame early return (clicking another frame),
  // which never reaches the render tail - reopen must still RE-PICK the side
  const sideRef = useRef<{ id: string; side: 'l' | 'r' } | null>(null)
  if (sideRef.current && sideRef.current.id !== active) sideRef.current = null
  // what occupies this frame's LEFT flank (drives the docked card's left gutter): a variant
  // badge is widest, the working shimmer next. Reactive, so a job starting mid-read adjusts.
  const flankBadge = useStore((s) => !!s.frameFor(node)?.variantGroup)
  const flankShim = useStore((s) => s.working.includes(frameId))
  // (a sticky column is read from the DOM at render: it is per viewer and per host node)
  const drafting = draft?.nodeKey === node.key
  const alertIds = useMentionAlerts()
  // the drawing is in play (spec 39 B5): its pins, card and composer are play's - never a second set under it
  const inPlay = useDrawPlay((s) => s.at) === frameId
  if (!show || inPlay || (!open.length && !drafting)) return null

  // inactive frame: the stack - count + avatars, top-right
  const engaged = selected || open.some((t) => t.id === active) || drafting
  if (!engaged && open.length) {
    return (
      <button className={`cm-stack sh-no-pan${open.some((t) => alertIds.has(t.id)) ? ' mention' : ''}`}
        onClick={(e) => { e.stopPropagation(); cmd('thread-open', { via: 'click', in: 'shell', frame: frameId }); navigatedByHand(); useStore.getState().select(node.key); const hit = open.find((t) => alertIds.has(t.id)) ?? open[0]; if (hit) setActive(hit.id) }}>
        <MarkerFace threads={open} />
      </button>
    )
  }

  // each open thread's attach point in node px: a note's where it was clicked on the note, a
  // frame's where the frame says; none (the column) for a legacy frame-level pin, an orphan, or
  // an anchor not resolved yet
  const points = new Map<string, Point | null>()
  const orphans = new Set<string>()
  for (const t of open) {
    const a = t.anchor as any
    if (!a?.el) continue
    const r = isNoteAnchor(a) ? noteRects[t.id] : undefined
    const p = isNoteAnchor(a) ? (r ? { x: r.x + (a.pos?.fx ?? 0.5) * r.w, y: r.y + (a.pos?.fy ?? 0.5) * r.h } : r) : framePoints[t.id] && pointInNode(framePoints[t.id]!)
    if (p === null && !offKeys.has(t.id)) orphans.add(t.id)
    points.set(t.id, p ?? null)
  }
  const inv = 1 / Math.max(0.01, scale)
  const placed = placePins(open, points, node.w, inv)
  const pinAt = (t: Thread): Placed => placed.get(t.id)!

  // The card's SIDE, chosen ONCE per open and frozen (D3 - never switches mid-read): the pin's
  // side of the frame first, skipping a side another frame's screen rect occupies, then wherever
  // the viewport has room. The active pin's teardrop tail flips toward this side.
  const activeThread2 = active ? open.find((t) => t.id === active) : undefined
  if (activeThread2 && sideRef.current?.id !== activeThread2.id) {
    const compute = (): 'l' | 'r' => {
      const W = 320, GAP = 30
      const rect = document.querySelector(`[data-node="${CSS.escape(node.key)}"]`)?.getBoundingClientRect()
      if (!rect) return 'r'
      // a showing sticky column sits in the left gutter in WORLD px (its width + 36, the CSS
      // margin): the card lands beyond it, so both room and collision use that screen offset
      const scale = rect.width / Math.max(1, node.w)
      const col = noteColumn()
      const gutter = col ? col.getBoundingClientRect().width + 36 * scale : 0
      const occupied = (s: 'l' | 'r') => {
        const rx = s === 'r' ? rect.right + 10 : rect.left - gutter - 10 - W
        return [...document.querySelectorAll('.sh-node, .sh-notes:not(.off)')].some((n) => {
          if (n.getAttribute('data-node') === node.key || n.getAttribute('data-node-notes') === node.key) return false
          const r = n.getBoundingClientRect()
          return r.left < rx + W && r.right > rx && r.top < rect.bottom && r.bottom > rect.top
        })
      }
      // the left room starts at the sidebar's edge, not the window's: a card parked under the
      // panel is a card nobody can read (a note's gutter makes that reach likelier)
      const panelRight = document.querySelector('.sh-panel:not(.closed)')?.getBoundingClientRect().right ?? 0
      const room = (s: 'l' | 'r') => (s === 'r' ? window.innerWidth - rect.right : rect.left - gutter - panelRight) >= W + GAP
      const prefer: ('l' | 'r')[] = pinAt(activeThread2).x < node.w / 2 ? ['l', 'r'] : ['r', 'l']
      // a drawing in drawing mode: its properties panel holds the left flank (spec 39 A3) - the card takes the right
      const panelLeft = isDraw && useStore.getState().interact === node.key && !!document.querySelector('.dk-props')
      if (panelLeft) return room('r') ? 'r' : 'l'
      return prefer.find((s) => room(s) && !occupied(s)) ?? prefer.find(room) ?? prefer[0]
    }
    sideRef.current = { id: activeThread2.id, side: compute() }
  }
  const cardSide: 'l' | 'r' = sideRef.current?.side ?? 'r'

  return (
    <>
      <Pins threads={open} placed={placed} orphans={orphans} inv={inv} active={active} alertIds={alertIds} offs={offKeys} published={PUBLISHED} />
      {activeThread2 && (
        <ThreadCard key={active} thread={activeThread2} at={pinAt(activeThread2)} bounds={{ w: node.w, h: node.h }} nodeKey={node.key} side={cardSide}
          flank={cardSide === 'l' ? (noteColumn() ? 'note' : flankBadge ? 'badge' : flankShim ? 'shim' : null) : null} />
      )}
      {draft?.nodeKey === node.key && (() => {
        const a = draft.anchor as any
        // a drawing's draft: its pushed point (it follows its element), else where it was clicked
        const dp = draftOnDraw ? (framePoints.draft ?? a?.point ?? null) : null
        if (dp) return <DraftComposer at={dp} bounds={{ w: node.w, h: node.h }} hue={anchorHue(draft.anchor)} />
        const r = (draftOnNote && noteRects.draft) || (a?.rect && inNode(a.rect))
        return <DraftComposer at={{ x: (r?.x ?? 0) + (a?.pos?.fx ?? 0.5) * (r?.w ?? 0), y: (r?.y ?? 0) + (a?.pos?.fy ?? 0.5) * (r?.h ?? 0) }} bounds={{ w: node.w, h: node.h }} hue={anchorHue(draft.anchor)} />
      })()}
    </>
  )
}

/** The camera on a point of the board: one fit around it, awaited (spec 48 C). */
export const fitBoardPoint = (at: { x: number; y: number }): Promise<boolean> =>
  canvasCtl.fitRect({ left: at.x - 400, top: at.y - 300, right: at.x + 400, bottom: at.y + 300 })

/** The open thread card - shared by canvas (bounds = node size, `at` in frame coords) and
 *  prototype (bounds = the on-screen stage size, `at` in screen coords). Geometry only. */
// ---- Live Jam: @marver rendering + Marver identity ----------------------

const AT_TIP = "Read like any other comment. Marver won't act on this unless the owner promotes it."

/** Everyone, self included - the RENDERING set: a mention of you must light up
 *  hardest of all, not disappear (the bug that shipped: the excluded self made
 *  your own mentions render as plain text exactly for the person they were for). */
function useRenderPeople(): { people: MentionPerson[]; isMe: (p: MentionPerson) => boolean } {
  const events = useComments((s) => s.events)
  const me = useComments((s) => s.me)
  const people = useMemo(() => mentionPeople(events), [events])
  const isMe = (p: MentionPerson) =>
    (!!p.id && p.id === me?.id) || (!!p.email && !!me?.email && p.email.toLowerCase() === me.email.toLowerCase())
  return { people, isMe }
}

/** Threads holding an unseen mention of me - drives the pin/stack pulse. */
export function useMentionAlerts(): Set<string> {
  const events = useComments((s) => s.events)
  const me = useComments((s) => s.me)
  const seen = useComments((s) => s.mentionSeen)
  return useMemo(() => new Set(mentionAlerts(events, me, seen)), [events, me, seen])
}

/** A comment body with mentions styled. `@marver`: owner-authored → bold accent (a live
 *  trigger); anyone else's → plain + a teaching tooltip (context, not a command).
 *  `@Person` (v1.1) → the person chip; the same segmentation that derived the
 *  event's mentions, so what lit up is what notified. */
function CommentBody({ body, owner }: { body?: string; owner: boolean }) {
  const { people, isMe } = useRenderPeople()
  if (!body) return null
  return (
    <p className="cm-body">
      {parseBody(body, people).map((s, i) => s.person
        ? <span key={i} className={isMe(s.person) ? 'cm-at person me' : 'cm-at person'}>{s.text}</span>
        : !s.marver
          ? <span key={i}>{s.text}</span>
          : owner
            ? <span key={i} className="cm-at owner">{s.text}</span>
            : <Tip key={i} side="top" label={<span className="cm-at-tip">{AT_TIP}</span>}><span className="cm-at">{s.text}</span></Tip>)}
    </p>
  )
}

export const HARNESS: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', cursor: 'Cursor', opencode: 'opencode', droid: 'Factory Droid', grok: 'Grok', pi: 'pi' }
/** claude-opus-5 → Opus 5; gpt-5.1-codex → Gpt 5.1 Codex; unknown → as-is. */
function prettyModel(m: string): string {
  const cleaned = m.replace(/^claude-/, '').replace(/-/g, ' ')
  return cleaned.replace(/\b\w/g, (c) => c.toUpperCase())
}

/** The provenance tooltip on the Marver avatar: who orchestrated the change.
 *  One row per fact, left-aligned, bold label + regular value - the house tooltip treatment. */
function AgentMetaTip({ meta }: { meta?: AgentMeta }) {
  const rows = [
    meta?.devUser && ['Dev user', meta.devUser],
    meta?.harness && ['Harness', HARNESS[meta.harness] ?? meta.harness],
    meta?.model && ['Model', prettyModel(meta.model)],
    meta?.effort && ['Effort', meta.effort],
  ].filter(Boolean) as [string, string][]
  if (!rows.length) return <b>Marver</b>
  // Toolbar-tooltip treatment: the VALUE is bold + bright (what you scan), the label is a muted
  // qualifier after it - like "Hide all UI  press H to reveal".
  return (
    <span className="cm-meta-tip">
      {rows.map(([label, value]) => <span key={label} className="cm-meta-row"><b>{value}</b><span className="k">{label}</span></span>)}
    </span>
  )
}

/** A message header. Agent messages render as "Marver" with the mark + provenance tooltip;
 *  human messages keep their avatar + name. While the dev profile is still UNSET, every own
 *  message avatar invites editing on hover (discoverability); once set, only the composer's
 *  avatar is the door. */
function MessageHead({ author, agent, agentMeta, ts, board, eventId, edited, tools }: { author?: Thread['author']; agent?: boolean; agentMeta?: AgentMeta; ts: number; board?: string; eventId?: string; edited?: number; tools?: ReactNode }) {
  const me = useComments((s) => s.me)
  const local = useComments((s) => s.local)
  const connected = useComments((s) => s.connected)
  if (agent) return (
    <header>
      <Tip side="top" label={<AgentMetaTip meta={agentMeta} />}>
        <span className="cm-marver-wrap"><MarverAvatar size={24} /></span>
      </Tip>
      <b className="cm-marver-name">Marver</b>
      <span className="dim">{rel(ts)}</span>
    </header>
  )
  // own = born on this machine without an account (no email); unset = identity still the default.
  // Own messages render the CURRENT identity, not the stored snapshot - same rule as Avatar.
  const unset = local && !connected && (!me?.name || me.name === 'You')
  const own = local && !author?.email
  const shown = own && me ? { ...author, ...me } : author
  return (
    <header>
      {unset && own ? <EditableAvatar author={author} size={24} /> : <Avatar author={author} size={24} />}
      <b>{shown?.name ?? 'Someone'}</b>
      <span className="dim">{rel(ts)}</span>
      {edited ? <span className="dim cm-edited" title={new Date(edited).toLocaleString()}>edited</span> : null}
      <TagStatus board={board} eventId={eventId} harness={HARNESS} />
      {tools}
    </header>
  )
}

/** The dev identity: a full-screen modal (the IdentityDialog treatment - same classes, same
 *  weight) with display name + photo, saved to design/.local/profile.json (this machine only).
 *  When a connect account provides name/email (the published server validates authors), the name
 *  is read-only here and only the photo is editable. Portaled to body: the thread card is
 *  transformed + overflow-hidden, so anything anchored inside it clips. */
function ProfileDialog({ onClose }: { onClose: () => void }) {
  const me = useComments((s) => s.me)
  const connected = useComments((s) => s.connected)
  const unset = !connected && (!me?.name || me.name === 'You')
  const [name, setName] = useState(unset ? '' : me?.name ?? '')
  const [avatar, setAvatar] = useState(me?.avatar ?? '')
  const [busy, setBusy] = useState(false)
  const [err, setErr] = useState<string | null>(null)
  const ready = connected || !!name.trim()
  const save = async (how: CmdOpts) => {
    if (busy || !ready) return
    const h = cmd('profile-save', how)
    setBusy(true)
    try {
      const e = await useComments.getState().saveProfile({ ...(connected ? {} : { name: name.trim() }), avatar }, h)
      if (e) return setErr(e)                  // a failed save must not close as if it worked
      onClose()
    } finally { setBusy(false) }
  }
  // its own command, whatever a save still in flight later answers (spec 30): that save keeps its own end
  const dismiss = (how: CmdOpts) => { cmd('profile-dismiss', how); onClose() }
  return createPortal(
    <div className="cm-modal-wrap" onClick={() => dismiss({ via: 'click', in: 'shell' })} onPointerDown={(e) => e.stopPropagation()}>
      <div className="cm-modal" onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') dismiss({ via: 'key', in: 'shell', keys: keysOf(e) }) }}>
        <h2>{unset ? 'Set up your profile' : 'Edit your profile'}</h2>
        <p className="dim">
          {connected
            ? <>Your name comes from your connect account. The photo stays on this machine.</>
            : <>Comments carry your name and photo. Saved to design/.local on this machine - yours, nowhere else.</>}
        </p>
        <div className="cm-fields">
          <div className="cm-idrow">
            <AvatarPick value={avatar} onPick={setAvatar} />
            {connected
              ? <div className="cm-chip" style={{ flex: 1 }}><b>{me?.name}</b><span>CONNECT</span></div>
              : <input placeholder="Set a display name" style={{ flex: 1 }} value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => e.key === 'Enter' && void save({ via: 'key', in: 'shell', keys: keysOf(e) })} />}
          </div>
        </div>
        {err && <span className="cm-err">{err}</span>}
        <div className="cm-row">
          <button className="cm-primary" disabled={busy || !ready} onClick={() => void save({ via: 'click', in: 'shell' })}>Save</button>
          <button onClick={() => dismiss({ via: 'click', in: 'shell' })}>Not now</button>
        </div>
      </div>
    </div>,
    // into .sh-app, NOT body: every theme token (--cm-modal-bg, inks) lives on .sh-app,
    // and a body-portaled modal renders transparent outside that scope
    document.querySelector('.sh-app') ?? document.body)
}

/** An avatar that IS the door to your profile: hover morphs it into a pen on gray, click opens
 *  the modal. The composer's own avatar is always this door (dev only); while the profile is
 *  still unset, every own message avatar is too - discoverability until identity is real. */
function EditableAvatar({ author, size = 24 }: { author?: Thread['author']; size?: number }) {
  const [open, setOpen] = useState(false)
  return (
    <span className="cm-me">
      <Tip side="top" label={<b>Edit your profile</b>}>
        <button className="cm-mebtn" aria-label="Edit your profile" onClick={() => { cmd('profile-open', { via: 'click', in: 'shell' }); setOpen(true) }}>
          <Avatar author={author} size={size} />
          <span className="cm-pen-face"><PencilSimpleIcon size={Math.round(size * 0.55)} /></span>
        </button>
      </Tip>
      {open && <ProfileDialog onClose={() => setOpen(false)} />}
    </span>
  )
}

/** The composer's own avatar (dev only - published viewers already have accounts). */
function ComposeAvatar() {
  const me = useComments((s) => s.me)
  const local = useComments((s) => s.local)
  if (!local) return <Avatar author={me ?? undefined} size={24} />
  return <EditableAvatar author={me ?? undefined} size={24} />
}

/** No frame around it (a comment on the board itself, spec 48 C): nothing to clamp to or flip from. */
const NO_BOUNDS = { w: Infinity, h: Infinity }

export function ThreadCard({ thread, at, bounds = NO_BOUNDS, nodeKey, side = 'r', flank, stage }: { thread: Thread; at: { x: number; y: number }; bounds?: { w: number; h: number }; nodeKey?: string; side?: 'l' | 'r'; flank?: 'badge' | 'shim' | 'note' | null; stage?: boolean }) {
  const { resolve, setActive } = useComments.getState()
  const me = useComments((s) => s.me)
  const local = useComments((s) => s.local)
  const canComment = local || !!me      // dev is always "me"; published needs a session
  // Owner-authored @marver is a live trigger (bold accent); anyone else's is context (plain + tooltip).
  // Match by opaque id on the projected transport, by email locally; in dev
  // without a profile, local writes are the owner.
  const isOwner = (a?: { email?: string; id?: string }) =>
    me?.id && a?.id ? a.id === me.id : me?.email ? a?.email === me.email : local
  // the event behind each message - a tag's card names its events, the status icon finds it by them
  const events = useComments((s) => s.events)
  const eventOf = (msg: string) => events.find((e) => (e.type === 'create' || e.type === 'reply') && e.commentId === msg && (!e.board || !thread.board || e.board === thread.board))?.id
  const [text, setText] = useDraft(replyDraftKey(thread.id))
  // files (0.42): kept beside the words; sent only to a server that stores them (no `files`: no +, and a message's
  // files are chips "Not on this canvas", nothing requested). A thread on the legacy all-scenes log takes none (plan
  // specs/43 D12): no +, no paste, no drop - its files read "Not on this canvas"
  const serverFiles = useComments((s) => s.caps.files)
  const filesCap = thread.board === ALL_SCENES ? undefined : serverFiles
  const [files, setFiles] = useDraftFiles(replyDraftKey(thread.id), thread.board)
  const myBoards = useComments((s) => s.myBoards)
  // a published reader without comment rights on this board: the quiet View only row, not a composer (spec 41 frame 38)
  const viewOnly = !local && !!me && !!thread.board && myBoards?.[thread.board] === 'view'
  const owner = useComments((s) => s.owner)
  const asked = useRef(0)
  // what the server has not stored yet says so (spec 36), under the message it touches: its words, an edit, a delete -
  // and under the first message, a resolve or reopen of the thread
  const pending = useComments((s) => s.pending)
  const signedOut = useComments((s) => s.signedOut)
  const unsent = (msg: string) => pending.flatMap((p) => {
    const e = p.events.find((e) => e.commentId === msg && (['create', 'reply', 'edit', 'delete'].includes(e.type) || (msg === thread.id && (e.type === 'resolve' || e.type === 'reopen'))))
    return e ? [<Unsent key={p.key} p={p} what={e.type} signedOut={signedOut} />] : []
  })
  const [copied, setCopied] = useState(false)
  const copyTimer = useRef<ReturnType<typeof setTimeout>>(undefined)
  // your own messages (spec 31 C.3-C.4): the one being edited, with its words; the one asking "delete?" - each the
  // account's that opened it (Codex code r1 #3): another account signed in (or none) never sees them, and they close.
  // An edit keeps no draft, so its unsaved words go with it
  const account = useAccount()
  const [editRaw, setEditing] = useState<{ id: string; text: string; files: ComposerFile[]; as: string | null } | null>(null)
  const [askRaw, setAskRaw] = useState<{ id: string; as: string | null } | null>(null)
  const editing = editRaw && editRaw.as === account ? editRaw : null
  const asking = askRaw && askRaw.as === account ? askRaw.id : null
  const setAsking = (id: string | null) => setAskRaw(id === null ? null : { id, as: account })
  useEffect(() => {
    setEditing((cur) => (cur && cur.as !== account ? null : cur))
    setAskRaw((cur) => (cur && cur.as !== account ? null : cur))
  }, [account])
  useComments((s) => s.ownership)                         // a read of who owns what redraws the tools
  const canDelete = useComments((s) => s.local || s.caps.delete)   // an older published server takes no delete
  const mine = (m: { id: string; author?: { id?: string }; agent?: boolean }) => canComment && useComments.getState().isMine(thread.board, m)
  const how = (): CmdOpts => ({ via: 'click', in: 'shell', frame: thread.frame })
  const tools = (m: { id: string; author?: { id?: string }; agent?: boolean; body?: string; files?: FileRef[] }) => !mine(m) || editing?.id === m.id ? null : (
    <span className="cm-tools">
      {!(m.id === thread.id && thread.capture) && <button className="cm-tool" data-edit={m.id} onClick={() => { cmd('comment-edit', how()); setAsking(null); setEditing({ id: m.id, text: m.body ?? '', files: chipsOf(m.files), as: account }) }}>Edit</button>}
      {canDelete && <button className="cm-tool" data-delete={m.id} onClick={() => { cmd('comment-delete-ask', how()); setEditing(null); setAsking(m.id) }}>Delete</button>}
    </span>
  )
  /** A message's words: as they are, in their editor (its files as chips), or under the "delete?" question. */
  const words = (m: { id: string; body?: string; author?: Thread['author']; files?: FileRef[] }, root: boolean, shown: ReactNode) => {
    if (editing?.id === m.id) return (
      <div className="cm-editing">
        <Composer place="edit" value={editing.text} onChange={(v) => setEditing((cur) => (cur?.id === m.id ? { ...cur, text: v } : cur))} placeholder="Edit your comment…" autoFocus sendLabel="Save" save owner={local} sendCmd="comment-edit-save" frame={thread.frame}
          files={filesCap ? editing.files : undefined} onFiles={(next) => setEditing((cur) => (cur?.id === m.id ? { ...cur, files: next } : cur))} board={thread.board ?? null}
          onSubmit={async (h, as) => {
            const sent = editing.text
            const refs = storedRefs(editing.files)
            const filesChanged = !!filesCap && !sameFiles(refs, m.files ?? [])
            if (sent.trim() === (m.body ?? '').trim() && !filesChanged) { h.done(); setEditing(null); return }
            const ok = await useComments.getState().edit(thread.id, m.id, sent, h, filesChanged ? refs : undefined, {
              onRefused: (r) => setEditing((cur) => (cur?.id === m.id ? { ...cur, files: markMissing(cur.files, r.missing) } : cur)),
              as,
            })
            if (ok) { forgetSent(editing.files); setEditing((cur) => (cur?.id === m.id ? null : cur)) }
          }}
          onCancel={() => setEditing(null)} />
        {!filesCap && m.files?.length ? <SentFiles files={m.files} board={thread.board ?? ''} width={sentW} absent /> : null}
      </div>
    )
    if (asking !== m.id) return shown
    return (
      <>
        {shown}
        <div className="cm-confirm" data-confirm-delete={m.id}>
          <span>Delete this {root ? 'comment' : 'reply'}?{root && thread.replies.length ? ' Its replies stay.' : ''}</span>
          <button className="cm-tool danger" onClick={() => { const h = cmd('comment-delete', how()); setAsking(null); void useComments.getState().remove(thread.id, m.id, h) }}>Delete</button>
          <button className="cm-tool" onClick={() => { cmd('comment-delete-cancel', how()); setAsking(null) }}>Cancel</button>
        </div>
      </>
    )
  }
  useEffect(() => () => clearTimeout(copyTimer.current), [])
  // a message's files under its words: the card's inner width (320 less its padding and the 33 px indent)
  const sentW = (nodeKey || stage ? 320 : 300) - 32 - 33
  const sent = (m: { files?: FileRef[]; author?: Thread['author']; ts: number; agent?: boolean }) => !m.files?.length ? null : (
    <div className="cm-files"><SentFiles files={m.files} board={thread.board ?? ''} width={sentW} absent={!filesCap} who={m.agent ? { name: 'Marver' } : { name: m.author?.name, avatar: m.author?.avatar }} ts={m.ts} /></div>
  )
  // Canvas: the card is a WORLD OBJECT parked beside its frame - it stays put (panning moves
  // frame + card together, never following the viewport). Zoom scales it with a CLAMP
  // (0.9..1.35 of screen-constant), so it reads steady at working zooms yet never dwarfs the
  // frame far out or shrinks away deep in. Height rules: capped at the frame's height; grows
  // DOWNWARD from the pin until it reaches the frame's bottom, then grows UP; past the cap the
  // messages scroll inside. The SIDE is chosen once at open (D3). Play keeps in-stage placement.
  const scrollRef = useRef<HTMLDivElement>(null)
  const cardRef = useRef<HTMLDivElement>(null)
  const float = !!nodeKey
  const [cardH, setCardH] = useState(320)   // measured layout px (pre-transform)
  useEffect(() => {
    if (float && cardRef.current) {
      const h = cardRef.current.offsetHeight
      setCardH((c) => (Math.abs(c - h) > 2 ? h : c))
    }
  })
  // scroll shadows: "there is more" above/below - recomputed on scroll + content growth
  const [shadows, setShadows] = useState({ top: false, bot: false, can: false })
  const syncShadows = () => {
    const el = scrollRef.current
    if (!el) return
    // gate on MEANINGFUL overflow - a thread that overflows by a few px must not smear a
    // 30px fade over its last line ("looks scrollable" when it isn't, really)
    const can = el.scrollHeight - el.clientHeight > 12
    const top = can && el.scrollTop > 4
    const bot = can && el.scrollTop + el.clientHeight < el.scrollHeight - 4
    setShadows((s) => (s.top === top && s.bot === bot && s.can === can ? s : { top, bot, can }))
  }
  // open at the LATEST message (what you came to read); follow new replies while open
  useEffect(() => {
    const el = scrollRef.current
    if (el) el.scrollTop = el.scrollHeight
    syncShadows()
  }, [thread.replies.length])
  // ...and when the scroller RESIZES without a scroll event (zoom changing the height cap, the
  // composer growing) - a stale fade would otherwise claim "more below" at the bottom of a
  // thread that no longer overflows
  useEffect(() => {
    const el = scrollRef.current
    if (!el) return
    const ro = new ResizeObserver(syncShadows)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  // ...and after EVERY render: an edited message changes scrollHeight without resizing the
  // height-capped box or the reply count. setShadows dedups, so this is free.
  useEffect(syncShadows)
  // PLAY: one static centered device, no zoom - the card docks FIXED beside it on the pin's side
  // (falling back to the roomier side), fully viewport-clamped so the composer is ALWAYS reachable
  // whatever the device layout or theme. Recomputed when the stage moves under it:
  // a device/theme switch resizes .sh-play-stage and a window resize shifts it.
  const computeStagePos = (): React.CSSProperties | null => {
    if (!stage) return null
    // the view below the Mac app's strip when the shell took the inset (TOP 44)
    const W = 320, M = 12, maxH = Math.min(660, window.innerHeight - TOP - 2 * M)
    // drawing play (spec 39 A3, review r1 #11): the drawing fills the window - the card sits beside its pin, in the room
    // right of the drawing's panel, over the drawing's chrome
    const playhost = document.querySelector('.dk-playhost')
    if (playhost) {
      const layerRect = playhost.querySelector('.sh-play-comments')?.getBoundingClientRect()
      const panelRight = (playhost.querySelector('.dk-props') ?? playhost.querySelector('.dk-anchor'))?.getBoundingClientRect().right ?? 0
      const px = (layerRect?.left ?? 0) + at.x, py = (layerRect?.top ?? 0) + at.y
      // both sides clear of the panel (review r2 #4)
      const right = Math.max(px + 24, panelRight + M) + W <= window.innerWidth - M
      const x = right ? Math.max(px + 24, panelRight + M) : Math.max(panelRight + M, px - 24 - W)
      const y = Math.min(Math.max(py - 36, TOP + M), Math.max(TOP + M, window.innerHeight - maxH - M))
      return { position: 'fixed', left: Math.min(x, window.innerWidth - W - M), top: y, maxHeight: maxH, zIndex: 55 }
    }
    const rect = document.querySelector('.sh-play-stage')?.getBoundingClientRect()
    if (!rect) return { position: 'fixed', left: M, top: TOP + 72, maxHeight: maxH }
    const roomR = window.innerWidth - rect.right >= W + 30
    const roomL = rect.left >= W + 30
    const s: 'l' | 'r' = at.x < bounds.w / 2 ? (roomL ? 'l' : 'r') : (roomR ? 'r' : 'l')
    const x = Math.min(Math.max(s === 'r' ? rect.right + 18 : rect.left - 18 - W, M), window.innerWidth - W - M)
    // worst-case clamp (content = maxH): even a full-height thread keeps its composer on screen
    const y = Math.min(Math.max(rect.top + at.y - 36, TOP + M), Math.max(TOP + M, window.innerHeight - maxH - M))
    return { position: 'fixed', left: x, top: y, maxHeight: maxH }
  }
  const [stagePos, setStagePos] = useState<React.CSSProperties | null>(computeStagePos)
  useEffect(() => {
    if (!stage) return
    const re = () => setStagePos(computeStagePos())
    re()                                       // bounds changed (device/theme switch) -> re-dock
    window.addEventListener('resize', re)
    const el = document.querySelector('.sh-play-stage')
    const ro = el ? new ResizeObserver(re) : null
    if (el && ro) ro.observe(el)
    // drawing play: its panel expanding, collapsing or hiding re-docks the card (review r3 #5)
    const host = document.querySelector('.dk-playhost')
    const mo = host ? new MutationObserver(re) : null
    if (host && mo) mo.observe(host, { childList: true, subtree: false, attributes: true, attributeFilter: ['class'] })
    const panel = host?.querySelector('.dk-props')
    const pro = panel ? new ResizeObserver(re) : null
    if (panel && pro) pro.observe(panel)
    return () => { window.removeEventListener('resize', re); ro?.disconnect(); mo?.disconnect(); pro?.disconnect() }
  }, [stage, bounds.w, bounds.h])
  const flip = !float && !stage && at.x > bounds.w * 0.55
  // The card scales EXACTLY like the pins - screen-constant via --sh-inv, pure
  // CSS, smooth per zoom tick with zero re-renders. Geometry in CSS math over the live vars:
  //   top: grows DOWN from the pin, then UP once its bottom reaches the frame's bottom; floor
  //        at -28 (the layer starts below the header - -28 = the frame's TOP border).
  //   maxHeight: the visual height never exceeds the WHOLE frame (body + 28px header).
  // Gutters live in CSS (dock margins, screen-constant; wider on the left for the shimmer).
  const pos: React.CSSProperties = stage && stagePos
    ? stagePos
    : float
      ? {
          left: side === 'r' ? bounds.w : 0,
          top: `max(-28px, min(${Math.round(at.y)}px - 36px * var(--sh-inv, 1), ${bounds.h}px - ${cardH}px * var(--sh-inv, 1)))`,
          // capped at the whole frame's on-screen height, with a REAL readability floor: zoomed way
          // out the card still shows a meaningful slice of conversation (~3 messages), even if that
          // makes it taller than the tiny frame
          maxHeight: `max(320px, calc(${bounds.h + 28}px * var(--sh-s, 1)))`,
        }
      : { left: at.x, top: Math.min(at.y + 14, bounds.h - 40) }
  // clear only after the server took it - a failed send must not eat the words,
  // and text typed WHILE the request was in flight must survive the clear
  const submit = async (h: CmdHandle, as: string | null) => {
    const words = text
    const took = filesCap ? files : []
    const refs = storedRefs(took)
    const ok = await useComments.getState().replyOk(thread.id, words, h, refs.length ? refs : undefined, {
      onRefused: (r) => { if (r.missing?.length) setFiles((cur) => markMissing(cur, r.missing)) },
      as,
    })
    if (ok) {
      setText((cur) => (cur === words ? '' : cur))
      setFiles((cur) => (sameFiles(storedRefs(cur), refs) && !cur.some((f) => f.state !== 'stored') ? [] : cur))
      forgetSent(took)
    }
  }
  const closeCard = () => setActive(null)
  const card = (
    <div ref={cardRef} data-sh-wheel-local data-thread={thread.id} className={`cm-card sh-no-pan${flip ? ' flip' : ''}${float ? ` parked dock-${side}` : ''}${float && flank ? ` flank-${flank}` : ''}${stage ? ' stage-dock' : ''}`} style={{ ...pos, ...hueVars(anchorHue(thread.anchor)) }}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()} onWheel={(e) => e.stopPropagation()}>
      {/* thread-level actions pin to the card corner, out of the header's flow -
          the name row never has to share its line with them */}
      <div className="cm-actions">
        <Tip side="bottom" label={<b>{copied ? 'Copied' : 'Copy link'}</b>}>
          <button className={`cm-icon cm-copy${copied ? ' ok' : ''}`} onClick={() => {
            const url = `${location.origin}${location.pathname}${buildHash({ board: useStore.getState().board, c: thread.id })}`
            const h = cmd('thread-copy-link', { via: 'click', in: 'shell', frame: thread.frame })
            // the check means "it's on your clipboard" - only show it when that's true
            navigator.clipboard.writeText(url).then(() => {
              h.done()
              setCopied(true)
              clearTimeout(copyTimer.current)
              copyTimer.current = setTimeout(() => setCopied(false), 1600)
            }, () => { h.fail('clipboard-blocked'); useStore.getState().toast('copy blocked - try again') })
          }}>
            <span className="a"><LinkIcon size={15} /></span>
            <span className="b"><CheckIcon size={16} /></span>
          </button>
        </Tip>
        <Tip side="bottom" label={<b>Resolve</b>}>
          <button className="cm-icon" onClick={() => { const h = cmd('comment-resolve', { via: 'click', in: 'shell', frame: thread.frame }); void resolve(thread.id, false, h); setActive(null) }}><CheckSquareOffsetIcon size={16} /></button>
        </Tip>
        <Tip side="bottom" label={<b>Close</b>}>
          <button className="cm-icon" onClick={() => { cmd('thread-close', { via: 'click', in: 'shell', frame: thread.frame }); setActive(null) }}><XIcon size={15} /></button>
        </Tip>
      </div>
      {/* "there is more": the scroller MASKS its own content at the overflowing edge - a soft fade
          of the text itself, not a paint layer over the glass */}
      <div className={`cm-scroll${shadows.top ? ' fade-top' : ''}${shadows.bot ? ' fade-bot' : ''}`} ref={scrollRef} onScroll={syncShadows}>
        {/* a deleted first comment keeps its replies under a placeholder: nothing of what was said, nor who said it */}
        {thread.deleted
          ? <p className="cm-body cm-deleted" data-deleted>Comment deleted</p>
          : <>
            <MessageHead author={thread.author} agent={thread.agent} agentMeta={thread.agentMeta} ts={thread.ts} board={thread.board} eventId={eventOf(thread.id)}
              edited={thread.edited} tools={tools(thread)} />
            {/* a capture's comment reads as a capture: a labelled block, never a typed comment (spec 27) - yours to edit or
                delete like any message (deleting it withdraws a capture not sent yet) */}
            {words(thread, true, thread.capture
              ? <CaptureBlock id={thread.capture} facts={thread.facts} words={thread.body ?? ''} />
              : <CommentBody body={thread.body} owner={isOwner(thread.author)} />)}
            {editing?.id !== thread.id && sent(thread)}
          </>}
        {/* the thread's own pending writes (its first message, a resolve, a reopen) - shown whatever its first message
            became, a deleted one included, so their reason, Retry and Discard are always reachable */}
        {unsent(thread.id)}
        {/* replies repeat the root's exact message shape (Figma's pattern) - only the icons differ */}
        {thread.replies.map((r) => (
          <div key={r.id} className="cm-msg" data-msg={r.id}>
            <MessageHead author={r.author} agent={r.agent} agentMeta={r.agentMeta} ts={r.ts} board={thread.board} eventId={eventOf(r.id)} edited={r.edited} tools={tools(r)} />
            {words(r, false, <CommentBody body={r.body} owner={isOwner(r.author)} />)}
            {editing?.id !== r.id && sent(r)}
            {unsent(r.id)}
            {/* a jam job changed a shared file it was not given: one line, so the reply says it (spec 27) */}
            {r.agent && r.alsoChanged?.length ? <div className="cm-also">Also changed {r.alsoChanged.map((f) => f.split('/').pop()).join(', ')}</div> : null}
            {/* the version Marver kept before a run (`kept`) is not said here: it is on the archive board, and asking puts it back */}
            {r.agent && r.keptFailed ? <div className="cm-also" data-kept-failed="">Could not keep a version first: {r.keptFailed}.</div> : null}
          </div>
        ))}
      </div>
      {viewOnly ? (
        <div className="cm-ro" data-view-only="">View only<span className="sp" />
          {/* the owner asks no one: publish.json decides (0.43 RC) */}
          {owner ? <span className="cm-ro-why" title={OWNER_READ_ONLY}>set in publish.json</span> : <button type="button" onClick={() => {
            const h = cmd('ask-to-comment', { via: 'click', in: 'shell' })
            if (Date.now() - asked.current < 8000) { h.noop('too-soon'); return }
            asked.current = Date.now()
            void useComments.getState().askToComment().then((ok) => {
              if (ok) h.done(); else h.fail('api')
              useStore.getState().toast(ok ? 'asked the owner for comment access - they decide' : 'could not send the request - try again')
            }, (e: unknown) => { h.fail('api'); throw e })
          }}>Ask to comment</button>}
        </div>
      ) : canComment ? (
        <div className="cm-compose">
          <ComposeAvatar />
          <Composer place="reply" value={text} onChange={setText} onSubmit={submit} onCancel={closeCard} placeholder="Reply…" sendLabel="Send" owner={local} sendCmd="comment-reply" frame={thread.frame}
            files={filesCap ? files : undefined} onFiles={setFiles} board={thread.board ?? null} draftKey={replyDraftKey(thread.id)} />
        </div>
      ) : (
        <button className="cm-signin-cta" onClick={() => { cmd('identity-open', { via: 'click', in: 'shell' }); useComments.getState().signInAgain() }}>
          Sign in to comment
        </button>
      )}
    </div>
  )
  return card
}

/** The draft composer - shared by canvas and prototype, geometry via `bounds`, tinted with
 *  the picked element's hue. */
export function DraftComposer({ at, bounds = NO_BOUNDS, hue }: { at: { x: number; y: number }; bounds?: { w: number; h: number }; hue?: number }) {
  const { create, setDraft } = useComments.getState()
  const local = useComments((s) => s.local)
  const frame = useComments((s) => s.draft?.frame)
  const draft = useComments((s) => s.draft)
  // kept per element picked (spec 36): picked again after a board switch or a reload, its words are still there.
  // Taken, they leave the drafts in the same step as they enter the outbox (the store does it) - never in neither.
  const [text, setText] = useDraft(draft ? newDraftKey(draft) : 'n:')
  const filesCap = useComments((s) => s.caps.files)
  const [files, setFiles] = useDraftFiles(draft ? newDraftKey(draft) : 'n:', draft?.board)
  const flip = at.x > bounds.w * 0.55
  const send = async (h: CmdHandle, as: string | null) => {
    const took = filesCap ? files : []
    const refs = storedRefs(took)
    await create(text, h, refs.length ? refs : undefined, { onRefused: (r) => { if (r.missing?.length) setFiles((cur) => markMissing(cur, r.missing)) }, as })
    if (!useComments.getState().draft) forgetSent(took)
  }
  // Escape in an empty field: the composer goes (words or files in it stay kept, spec 41 section 6 Keys)
  const discard = () => { setText(''); setFiles([]); setDraft(null) }
  return (
    <div data-sh-wheel-local className={`cm-card cm-draft sh-no-pan${flip ? ' flip' : ''}`} style={{ left: at.x, top: Math.min(at.y + 14, bounds.h - 40), ...hueVars(hue) }}
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      {/* the draft is JUST the tight pill - no avatar chrome on a first comment */}
      <div className="cm-compose">
        <Composer place="comment" value={text} onChange={setText} onSubmit={send} onCancel={discard} placeholder={draft?.kind === 'board' || (draft?.anchor as any)?.el?.draw?.at ? 'Comment here…' : 'Comment on this element…'} autoFocus sendLabel="Comment" owner={local} sendCmd="comment-send" frame={frame}
          files={filesCap ? files : undefined} onFiles={setFiles} board={draft?.board ?? null} draftKey={draft ? newDraftKey(draft) : undefined} />
      </div>
    </div>
  )
}

/** Under a message the server has not stored (spec 36): on its way, waiting for a sign-in, or refused - with the
 *  reason, a Retry and a Discard. The words are never let go by the code; only the person can. */
function Unsent({ p, what, signedOut }: { p: Pending; what: string; signedOut: boolean }) {
  const { retry, discard, signInAgain } = useComments.getState()
  const me = useComments((s) => s.me)
  const thing = what === 'edit' ? 'Edit' : what === 'delete' ? 'Delete' : what === 'resolve' ? 'Resolve' : what === 'reopen' ? 'Reopen' : ''
  const Not = thing ? `${thing} not sent` : 'Not sent'
  if (p.refused) return (
    <div className="cm-unsent refused" data-unsent="refused">
      {Not} - {p.refused}
      <span className="cm-unsent-acts">
        <button onClick={() => { cmd('comment-retry', { via: 'click', in: 'shell' }); retry(p.key) }}>Retry</button>
        <button onClick={() => { cmd('comment-discard', { via: 'click', in: 'shell' }); discard(p.key) }}>Discard</button>
      </span>
    </div>
  )
  // written as another account than the one signed in now: it waits for that account
  if (me && p.account && p.account.toLowerCase() !== me.email.toLowerCase()) return (
    <div className="cm-unsent" data-unsent="other-account">{Not} yet - waiting for {p.account} to sign in</div>
  )
  if (signedOut || !me) return (
    <div className="cm-unsent" data-unsent="signed-out">
      {Not} yet - kept here until you <button onClick={() => { cmd('identity-open', { via: 'click', in: 'shell' }); signInAgain() }}>sign in again</button>
    </div>
  )
  return <div className="cm-unsent" data-unsent="sending">{thing ? `${thing} sending…` : 'Sending…'}</div>
}

/** Avatar picker: dashed circle → file input → client-side 128px downscale →
 *  data-URI preview. Optional everywhere it appears; never gates a CTA. */
function AvatarPick({ value, onPick }: { value: string; onPick: (dataUri: string) => void }) {
  const fileRef = useRef<HTMLInputElement>(null)
  const pick = (file: File | undefined) => {
    if (!file) return
    const h = cmd('avatar-pick', { via: 'click', in: 'shell' })   // never the file's name
    const img = new Image()
    img.onload = () => {
      try {
        const s = Math.min(img.width, img.height)
        const c = document.createElement('canvas')
        c.width = c.height = 128
        c.getContext('2d')!.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, 128, 128)
        onPick(c.toDataURL('image/jpeg', 0.85))
        h.done()
      } catch { h.fail('unreadable') }
      URL.revokeObjectURL(img.src)
    }
    img.onerror = () => { h.fail('unreadable'); URL.revokeObjectURL(img.src) }
    img.src = URL.createObjectURL(file)
  }
  return (
    <>
      <Tip side="top" label={<b>{value ? 'Change your photo' : 'Select or upload a profile picture'}</b>}>
        <button className={`cm-pfp${value ? ' set' : ''}`} aria-label="Select or upload a profile picture"
          onClick={() => fileRef.current?.click()}>
          {value ? <img src={value} alt="" /> : <PlusIcon size={16} />}
        </button>
      </Tip>
      <input ref={fileRef} type="file" accept="image/*" hidden onChange={(e) => pick(e.target.files?.[0])} />
    </>
  )
}

/** Signed-out published viewer tried to comment (or arrived on an invite link).
 *  Invite link: a focused claim - the token in hand, email shown as a chip.
 *  Fallback: sign in (returning device), with a quiet switch to pasting a token.
 *  Primary CTAs stay disabled until their mandatory fields are filled; hovering
 *  the disabled button says what's missing (avatar never gates). */
export function IdentityDialog() {
  const needs = useComments((s) => s.needsIdentity)
  const invite = useComments((s) => s.inviteToken)
  const { signIn, claim, dismissIdentity } = useComments.getState()
  const [mode, setMode] = useState<'signin' | 'claim'>('signin')
  const [email, setEmail] = useState(''); const [password, setPassword] = useState('')
  const [token, setToken] = useState(''); const [name, setName] = useState('')
  const [avatar, setAvatar] = useState('')
  const [invitedAs, setInvitedAs] = useState('')
  const [err, setErr] = useState<string | null>(null)
  // an invite link knows WHO it's for - show it (the token is the proof of holding)
  useEffect(() => {
    if (!needs || !invite) return setInvitedAs('')
    api(`invite-info?token=${encodeURIComponent(invite)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => d?.email && setInvitedAs(d.email))
      .catch(() => { /* chip just stays hidden */ })
  }, [needs, invite])
  if (!needs) return null
  const claiming = !!invite || mode === 'claim'
  const ready = claiming
    ? !!(password.trim() && name.trim() && (invite || token.trim()))
    : !!(email.trim() && password.trim())
  const missing = claiming
    ? (invite ? 'Password and display name still needed' : 'Token, password, and display name still needed')
    : 'Fill in email and password'
  const go = async (how: CmdOpts) => {
    if (!ready) return
    const h = cmd(claiming ? 'claim' : 'sign-in', how)
    setErr(null)
    const e = claiming ? await claim(invite ?? token, password, name, avatar || undefined, h) : await signIn(email, password, h)
    if (e) return setErr(e)
    // a consumed invite link leaves the URL - the hash becomes the plain board view
    if (invite) writeHash({ board: useStore.getState().board })
  }
  const onEnter = (e: React.KeyboardEvent) => e.key === 'Enter' && void go({ via: 'key', in: 'shell', keys: keysOf(e) })
  // its own command, whatever a sign-in still in flight later answers (spec 30): that one keeps its own end
  const dismiss = () => { cmd('identity-dismiss', { via: 'click', in: 'shell' }); dismissIdentity() }
  return (
    <div className="cm-modal-wrap" onClick={dismiss}>
      <div className="cm-modal" onClick={(e) => e.stopPropagation()}>
        <h2>{invite ? 'You’re invited to comment' : claiming ? 'Sign up to comment' : 'Sign in to comment'}</h2>
        <p className="dim">
          {invite
            ? <>Pick how you’ll appear - comments carry your name.</>
            : claiming
              ? <>Create your account with the invite token your admin sent you.</>
              : <>You’re in read-only. Sign in to your account to comment on this canvas.</>}
        </p>
        <div className="cm-fields">
          {claiming ? (
            <>
              {invite
                ? invitedAs && <div className="cm-chip"><b>{invitedAs}</b><span>INVITED</span></div>
                : <input placeholder="Invite token" value={token} onChange={(e) => setToken(e.target.value)} />}
              <input placeholder="Choose a password" type="password" autoComplete="new-password"
                value={password} onChange={(e) => setPassword(e.target.value)} />
              <hr className="cm-div" />
              <div className="cm-idrow">
                <AvatarPick value={avatar} onPick={setAvatar} />
                <input placeholder="Set a display name" style={{ flex: 1 }}
                  value={name} onChange={(e) => setName(e.target.value)} onKeyDown={onEnter} />
              </div>
            </>
          ) : (
            <>
              <input placeholder="Email" type="email" autoComplete="email"
                value={email} onChange={(e) => setEmail(e.target.value)} />
              <input placeholder="Password" type="password" autoComplete="current-password"
                value={password} onChange={(e) => setPassword(e.target.value)} onKeyDown={onEnter} />
            </>
          )}
        </div>
        {err && <span className="cm-err">{err}</span>}
        <div className="cm-row">
          {ready ? (
            <button className="cm-primary" onClick={() => void go({ via: 'click', in: 'shell' })}>
              {claiming ? (invite ? 'Join the canvas' : 'Create account') : 'Sign in'}
            </button>
          ) : (
            <Tip side="top" label={<b>{missing}</b>}>
              <button className="cm-primary" disabled>
                {claiming ? (invite ? 'Join the canvas' : 'Create account') : 'Sign in'}
              </button>
            </Tip>
          )}
          <button onClick={dismiss}>Not now</button>
        </div>
        {!invite && (
          <button className="cm-switch" onClick={() => { cmd('identity-switch', { via: 'click', in: 'shell' }); setErr(null); setMode(mode === 'signin' ? 'claim' : 'signin') }}>
            {mode === 'signin' ? 'Have an invite token instead?' : 'Already have an account? Sign in'}
          </button>
        )}
      </div>
    </div>
  )
}

/** Open a thread by id: activate, select its node, fit the camera. True on success. `alive` (a notice's request, A4.6
 *  #30) is read again when the camera moves: a request that ended meanwhile moves nothing. */
export function revealThread(c: string, alive: () => boolean = () => true): boolean {
  const t = useComments.getState().threads.find((t) => t.id === c)
  if (!t) return false
  // a comment on the board itself (spec 48 C) opens on its own board only - the board switch that can show it comes
  // first - through the one board-thread path (jam-keys.ts openThreadAt): play left, pins on, one fit, then the card
  if (validBoardAnchor(t.anchor)) {
    if (!t.board || t.board !== useStore.getState().board) return false
    const board = t.board
    void import('./jam-keys.ts').then((m) => m.openThreadAt(board, c, { alive }))
    return true
  }
  // resolve the host BEFORE activating: a thread whose frame is not on this board
  // must not consume the deep link (the board switch that CAN show it comes later)
  const key = threadHostKey(t, useStore.getState().nodes)
  if (!key) return false
  // drawing play up on another drawing: it leaves first, its last save kept (spec 39 A3); on this one the thread opens in play
  const dp = useDrawPlay.getState()
  if (dp.at && dp.at !== t.frame) leaveDrawing()
  useComments.getState().setActive(c)
  useStore.getState().select(key)
  setTimeout(() => { if (alive()) canvasCtl.fitNode(key) }, 80)
  return true
}

/** Does opening this thread move the camera on the board shown now (revealThread's fit, or the board-thread path)? A
 *  link's router leaves the camera to it then. */
export function threadFitsHere(c: string): boolean {
  const t = useComments.getState().threads.find((x) => x.id === c)
  if (!t) return false
  const s = useStore.getState()
  return validBoardAnchor(t.anchor) ? t.board === s.board : !!threadHostKey(t, s.nodes)
}

/** Board-level comment wiring: load + liveness + mode broadcast, one instance in App. */
let bootThreadConsumed = false
/** A link's thread awaiting its board's comments: the board it is for, and - from the router - the navigation it belongs
 *  to; a newer navigation drops it, and no other board's load takes it. */
let pendingThread: { id: string; board?: string; nav?: number } | null = null
/** Open this thread once the board just switched to has loaded its comments (an old link, App.tsx). */
export const parkThread = (id: string, board?: string, nav?: number) => { pendingThread = { id, board, nav } }
export function CommentsController() {
  const ctlShowAnchor = useComments((s) => s.showAnchor)
  const board = useStore((s) => s.board)
  const commentMode = useComments((s) => s.commentMode)
  const active = useComments((s) => s.active)

  // modal-style dismiss: any press outside the card (and outside the surfaces that
  // legitimately manage it - pins, stacks, the identity dialog) closes the thread
  useEffect(() => {
    if (!active) return
    const onDown = (e: PointerEvent) => {
      const t = e.target instanceof Element ? e.target : null
      // the show notice (spec 31 D3) too: it is up because words wait unsent here - its Go and × never close them
      // and a sent file's ⋯ menu and the lightbox: both drawn in .sh-app (file-chips.tsx, lightbox.tsx), outside their
      // card - a press on the lightbox's Download, Copy, arrows or strip closed the thread, and the lightbox with it,
      // before the click could act (found by the 0.43 published browser test)
      if (t?.closest('.cm-card, .cm-pin, .cm-stack, .cm-modal, .sh-show-notice, [data-file-menu], [data-lightbox]')) return
      if (useComments.getState().active) cmd('thread-close', { via: 'click', in: 'shell' })   // silent when none is open
      useComments.getState().setActive(null)
    }
    document.addEventListener('pointerdown', onDown, true)
    return () => document.removeEventListener('pointerdown', onDown, true)
  }, [active])

  useEffect(() => {
    const { load, live } = useComments.getState()
    void load(board).then(() => {
      // invite link (#/i/<token>): open the claim dialog with the token in hand -
      // unless this browser is already someone (their invite is not for this session)
      const s = useComments.getState()
      if (bootHash.invite && !s.local && !s.me && !s.inviteToken)
        useComments.setState({ inviteToken: bootHash.invite, needsIdentity: true })
      // a cross-board deep link parks its thread id here until the target board's
      // comments have actually loaded - a timer can't know how long that takes
      const p = pendingThread
      if (p && p.nav !== undefined && !isLatest(p.nav)) pendingThread = null
      else if (p && (!p.board || p.board === board) && revealThread(p.id)) { pendingThread = null; return }
      // deep link ?c=<thread>: open the thread, select its node, fit it.
      // Consumed only on a successful find: the controller's first effect fires with
      // the pre-boot board (child effects run before the parent's boot effect), and
      // burning the flag on that empty pass would eat the link.
      // ...unless a show applied meanwhile (spec 31 D3): the camera is the show's, the boot link's thread gives way
      if (bootThreadConsumed || !bootHash.c || bootCancelled()) return
      if (revealThread(bootHash.c, () => !bootCancelled())) bootThreadConsumed = true
    })
    return live(board)
  }, [board])

  // a comment link pasted into an ALREADY-OPEN canvas is a hash-only navigation -
  // no reload, no boot path. Same board: the threads are in memory, reveal now.
  // Different board: park the id; the load effect above consumes it once the
  // board switch has fetched that board's comments.
  useEffect(() => {
    const onHash = (e: HashChangeEvent) => {
      // read the URL the EVENT carries, not location.hash: the shell's own
      // hashchange handler resets selection, whose projection synchronously
      // rewrites the hash - listener order decides which URL survives, and
      // e.newURL is immune to that race
      const h = parseHash(e.newURL ? new URL(e.newURL).hash : location.hash)
      if (h.invite) {
        const s = useComments.getState()
        if (!s.local && !s.me) useComments.setState({ inviteToken: h.invite, needsIdentity: true })
        return
      }
      if (!h.c || isLegacyLink(h)) return   // an old All Scenes link: App.tsx finds its board first
      // another board's link is the router's (App.tsx): it parks the thread for that board under its own navigation
      if (h.board && h.board !== useStore.getState().board) return
      if (!revealThread(h.c)) pendingThread = { id: h.c, board: useStore.getState().board }
    }
    window.addEventListener('hashchange', onHash)
    return () => window.removeEventListener('hashchange', onHash)
  }, [])

  // broadcast pick mode to every frame (laser rides along inside the bridge); a sleeping frame
  // is the live document itself, so it is messaged like any other
  useEffect(() => {
    for (const f of document.querySelectorAll('iframe.sh-live'))
      (f as HTMLIFrameElement).contentWindow?.postMessage({ type: 'sh:pick', on: commentMode, quiet: !ctlShowAnchor }, location.origin)
  }, [commentMode, ctlShowAnchor])

  return <SignIn />
}

/** The way back in, for the canvas shell and the locked stage alike (spec 36): a Marver ID canvas has no password to
 *  type - whatever asks for a sign-in goes through Marver ID's own pages; a password canvas opens the dialog. */
export function SignIn() {
  const needs = useComments((s) => s.needsIdentity)
  const mode = useComments((s) => s.signInMode)
  useEffect(() => {
    if (needs && mode === 'marver-id') { useComments.setState({ needsIdentity: false }); useComments.getState().signInAgain() }
  }, [needs, mode])
  return mode === 'marver-id' ? null : <IdentityDialog />
}

/** ⌘A inside a comment card (spec 31 C.1): its messages' text, never every frame - when the selection or the focus is
 *  in a card (not in its composer, which keeps the field's own ⌘A). True when it took the key. */
export function cardSelectAll(): boolean {
  const sel = window.getSelection()
  const at = (n: globalThis.Node | null | undefined) => (n instanceof Element ? n : n?.parentElement)?.closest('.cm-card') ?? null
  const card = at(document.activeElement !== document.body ? document.activeElement : null) ?? at(sel?.anchorNode)
  const text = card?.querySelector('.cm-scroll')
  if (!card || !text || !sel) return false
  const range = document.createRange()
  range.selectNodeContents(text)
  sel.removeAllRanges()
  sel.addRange(range)
  return true
}

/** spec 39 A4: the elements Marver works on in a drawing shimmer in Marver blue - drawn here, over the frame, never on
 *  Excalidraw's canvas (a sleeping frame never renders for it). Placed from the drawing's own answer (the pins' path),
 *  each gone when its lease ends. */
export const DrawWorkLayer = memo(function DrawWorkLayer({ frameId, iframe, ready }: { frameId: string; iframe: React.RefObject<HTMLIFrameElement | null>; ready: boolean }) {
  const entry = useStore((s) => s.workingDrawings[frameId])
  const since = useStore((s) => s.workingSince[frameId])
  const [rects, setRects] = useState<{ key: string; rect: { x: number; y: number; w: number; h: number } }[]>([])
  const [now, setNow] = useState(() => Date.now())
  const placedAt = useRef<Record<string, { x: number; y: number }>>({})
  const layerRef = useRef<HTMLDivElement>(null)
  const live = entry && entry.lease > now ? entry.ids : []
  // the lease is honoured here too: a run that died never leaves elements shimmering
  useEffect(() => {
    if (!entry) return
    const t = setTimeout(() => setNow(Date.now()), Math.max(0, entry.lease - Date.now()) + 50)
    return () => clearTimeout(t)
  }, [entry?.lease])
  useEffect(() => {
    const win = iframe.current?.contentWindow
    if (!win || !ready || !live.length) { setRects([]); return }
    // its own window message channel, keyed apart from the pins' (the drawing answers each list it is asked)
    const list = live.map((id) => ({ key: `work:${id}`, anchor: { el: { draw: { id } } } }))
    const ask = () => win.postMessage({ type: 'sh:resolve-anchors', anchors: list, work: true }, location.origin)
    const onMsg = (e: MessageEvent) => {
      if (e.source !== win || e.origin !== location.origin || e.data?.type !== 'sh:anchor-rects' || e.data.channel !== 'work') return
      // mid-gesture the shimmer moves by translation, written to its style - no render per frame (review r2 #7)
      if (e.data.moving) {
        for (const r of e.data.rects ?? []) {
          const was = placedAt.current[r.key]
          const el = layerRef.current?.querySelector(`[data-work="${CSS.escape(String(r.key))}"]`) as HTMLElement | null
          if (el && was && r.rect) { el.style.translate = `${r.rect.x - was.x}px ${r.rect.y - was.y}px`; el.style.width = `${r.rect.w + 8}px`; el.style.height = `${r.rect.h + 8}px` }
        }
        return
      }
      for (const el of layerRef.current?.querySelectorAll<HTMLElement>('[data-work]') ?? []) el.style.translate = ''
      const got = (e.data.rects ?? []).filter((r: any) => typeof r.key === 'string' && r.key.startsWith('work:') && r.rect && !r.off)
      for (const r of got) placedAt.current[r.key] = { x: r.rect.x, y: r.rect.y }
      setRects((cur) => (JSON.stringify(cur) === JSON.stringify(got.map((r: any) => ({ key: r.key, rect: r.rect }))) ? cur : got.map((r: any) => ({ key: r.key, rect: r.rect }))))
    }
    addEventListener('message', onMsg)
    ask()
    const iv = setInterval(ask, 1500)
    return () => { clearInterval(iv); removeEventListener('message', onMsg) }
  }, [ready, live.join(','), iframe])
  if (!rects.length) return null
  const w0 = since ? `${since - Date.now()}ms` : '0s'
  return (
    <div ref={layerRef} className="dk-work-layer" aria-hidden="true" style={{ ['--mv-w0' as string]: w0 } as React.CSSProperties}>
      {rects.map((r) => <i key={r.key} data-work={r.key} className="dk-work" style={{ left: r.rect.x - 4, top: r.rect.y - 4, width: r.rect.w + 8, height: r.rect.h + 8 }} />)}
    </div>
  )
})
