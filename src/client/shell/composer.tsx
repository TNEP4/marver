/**
 * One composer for every place you write (spec 41 section 6, frames live-jam-v2/30-36): words, mentions, the IME guard,
 * ⏎ / ⇧⏎ - and files (paste, drop, the +), as 28 px chips with every state.
 *
 * Built from Comments.tsx's CommentInput (0.41): the same textarea over a mirror that paints `@marver` and `@Person` as
 * they are typed, grown into a box when chips or lines come - padding 5, radius 19, `--cm-field`, an inset 1 px
 * `--glass-brd`; focused, 1 px `--cm-line` and a 3 px ring. The chip row sits inside, above the words; the + keeps the
 * top-left (a bare glyph, its 28 px circle on hover), Send the bottom-right (the real `.cm-send`).
 *
 * Files are taken only where a place gives `files` and `onFiles`, a `board` to store them under (plan D8), and the
 * server said it stores files (`caps.files`): otherwise there is no +, and a paste or a drop does nothing here. Every
 * files command is recorded through `fileCmd` (file-chips.tsx). Send waits until every chip is stored.
 *
 * The drop: a file dragged over the window never navigates it (`DropCatcher`, mounted once by App.tsx): a transparent
 * catcher lies over the canvas only while a file is dragged, so no frame's document sees it, and gives a drop to the
 * composer whose panel or card is under the pointer - its veil shows there, never over the canvas. While a drawing is
 * open for editing the catcher is not laid (plan D9): the drawing takes its own drop.
 *
 * On a published canvas (0.43, plan specs/43 section 8): every composer belongs to the account signed in (account.ts) -
 * another account, or none, remounts it with that account's own drafts, and while none is known it takes no files. A
 * file's ring fills as its bytes leave. A send first touches every attached file (D3: a body-less PUT, two at once), and
 * goes only when every touch answered: a file the canvas does not have any more turns its chip failed "Upload again", a
 * touch that could not be answered (no network, a timeout, a busy store's 503) turns it "Retry" (its bytes kept) - and
 * the send does not start, the words and the chips stay. A send is bound to the account and the draft it began with: if
 * either changed while a touch was on its way (another account signed in, the composer went), nothing is sent and the
 * words stay in their own account's draft (Codex code r1 #1). A composer showing a kept draft whose files were last
 * touched 6 days ago or more touches them - when it opens, and when the draft's chips come later (an account known
 * after the card opened) - the canvas removes a file no message names after 7. Storage full - the canvas's, or this
 * person's own space - turns the + off with its words.
 */
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { FULL_CANVAS, FULL_MINE, sameFiles, type FileRef } from '../../shared/files.ts'
import { cmd, keysOf, type CmdHandle, type CmdName, type CmdOpts } from './commands.ts'
import { avatarFallback, useComments } from './comments-store.ts'
import { mentionPeople, mentionQueryAt, parseBody, type MentionPerson } from './mentions.ts'
import { ArrowUpIcon, CheckIcon, PlusIcon } from './icons.tsx'
import { Tip } from './Tip.tsx'
import { APP } from './marver-app.ts'
import { useStore } from './store.ts'
import { FileChips, fileCmd } from './file-chips.tsx'
import { localPreview, forget, jobOf, OVER_COUNT, overSize, retryUpload, SPACE_USED, startUpload, STORAGE_FULL, touchFiles, UPLOAD_AGAIN, type UploadResult } from './file-upload.ts'
import { patchDraftFiles } from './drafts.ts'
import { currentAccount, publishedAccount, useAccount } from './account.ts'

export type ComposerPlace = 'comment' | 'reply' | 'edit' | 'note' | 'readback' | 'quick' | 'answer'

/** A chip as the composer holds it: a stored file (its `FileRef`), or one on its way, failed or refused. A stored file
 *  whose touch could not be answered (`retry`: no network, a timeout, a busy store) shows "Retry": a click touches it
 *  again; the file is still the canvas's as far as anyone knows, so it stays stored (and kept in the draft). */
export type ComposerFile =
  | { key: string; state: 'stored'; ref: FileRef; at?: number; retry?: boolean }
  | { key: string; state: 'uploading' | 'failed'; name: string; size: number; preview?: string; why?: string }
  | { key: string; state: 'refused'; name: string; size: number; why: string }

export interface ComposerProps {
  place: ComposerPlace
  value: string
  onChange(v: string): void
  /** the chips (files already attached, or on their way); absent: this place takes no files */
  files?: ComposerFile[]
  onFiles?(next: ComposerFile[]): void
  /** ends `h` (spec 30) at ⏎ or Send - called only when every file is stored and there are words or files. `as`: the
   *  account this composer writes as (account.ts), for the write to name (comments-store `SendOpts.as`): nothing is sent
   *  if another is signed in by the time it is queued */
  onSubmit(h: CmdHandle, as: string | null): void | Promise<unknown>
  onCancel(): void
  placeholder: string
  sendLabel: string
  sendCmd: CmdName
  /** the board the files are stored under (plan D8); null: no +, paste and drop do nothing */
  board: string | null
  /** the kept draft these chips are (drafts.ts `useDraftFiles` under this key): an upload's answer lands there even
   *  when it comes after this composer closed or moved to another draft - absent, only while it is open */
  draftKey?: string
  /** `@marver` leads the field (Quick fix, an answer on a Jam thread) */
  tag?: boolean
  /** the drop veil's colour: teal only on a Jam note during a capture */
  accent?: 'blue' | 'teal'
  /** an edit: Send becomes Save (a check), off until something changes */
  save?: boolean
  owner: boolean
  frame?: string
  autoFocus?: boolean
  disabled?: boolean
}

/** The + in the Mac app (plan section 7): the file panel in a canvas view waits on spike 5 in the RC session; if it
 *  fails, this turns false and the + hides inside the app (paste and drop still attach). */
export const APP_FILE_PICKER = true

// ---- helpers the places use ----------------------------------------------------------------------------------------

/** The stored files, in order - what a message carries. */
export const storedRefs = (files: readonly ComposerFile[] | undefined): FileRef[] =>
  (files ?? []).flatMap((f) => (f.state === 'stored' ? [f.ref] : []))
/** Is any chip still on its way? */
export const uploading = (files: readonly ComposerFile[] | undefined) => (files ?? []).some((f) => f.state === 'uploading')
/** A refused write's `missing` ids (409): those chips turn failed "Upload again"; the words and the other chips stay. */
export const markMissing = (files: readonly ComposerFile[], missing: readonly string[] | undefined): ComposerFile[] =>
  !missing?.length ? [...files] : files.map((f) => (f.state === 'stored' && missing.includes(f.ref.id)
    ? { key: f.key, state: 'failed' as const, name: f.ref.name, size: f.ref.size, why: UPLOAD_AGAIN, ...(localPreview(f.key) ? { preview: localPreview(f.key) } : {}) }
    : f))
/** Stored chips for files a message already carries (an edit opens with its files as chips). */
export const chipsOf = (refs: readonly FileRef[] | undefined): ComposerFile[] =>
  (refs ?? []).map((ref, i) => ({ key: `m:${i}:${ref.id}`, state: 'stored' as const, ref }))
/** An upload's answer for chip `key` in `files`: stored, refused or failed - or, when another chip already holds the same
 *  file (identical bytes, whatever their names), this chip goes and the first one stays: one message never names a file
 *  twice (the server refuses it, and so does a kept draft). Null: the chip is not there any more. */
export function settle(files: readonly ComposerFile[], key: string, r: UploadResult): { next: ComposerFile[]; dup: boolean } | null {
  const f = files.find((x) => x.key === key)
  if (!f) return null
  const name = f.state === 'stored' ? f.ref.name : f.name
  const size = f.state === 'stored' ? f.ref.size : f.size
  if (r.ok && files.some((x) => x.key !== key && x.state === 'stored' && x.ref.id === r.ref.id)) return { next: files.filter((x) => x.key !== key), dup: true }
  const now: ComposerFile = r.ok ? { key, state: 'stored', ref: r.ref, at: Date.now() }
    : r.refused ? { key, state: 'refused', name, size, why: r.why }
    : { key, state: 'failed', name, size, why: 'Retry', ...(f.state !== 'stored' && f.state !== 'refused' && f.preview ? { preview: f.preview } : {}) }
  return { next: files.map((x) => (x.key === key ? now : x)), dup: false }
}

/** A kept draft's file last uploaded or touched this long ago is touched again when its composer opens: a published
 *  canvas removes a file no message names after 7 days (plan specs/43 D3, r1 #15). */
export const STALE_MS = 6 * 24 * 3600_000
/** A touch's answers, onto the chips: each file still there is fresh again (`at`, its "Retry" gone), each the canvas does
 *  not have turns failed "Upload again" (`markMissing`), each whose touch had no answer shows "Retry" (`retry`: stored
 *  still, its bytes kept - Codex code r1 #2). Null: nothing changed. */
export const touched = (files: readonly ComposerFile[], res: ReadonlyMap<string, string>, at: number): ComposerFile[] | null => {
  const missing = [...res].flatMap(([id, r]) => (r === 'missing' ? [id] : []))
  let changed = missing.length > 0
  const next = markMissing(files, missing).map((f): ComposerFile => {
    if (f.state !== 'stored' || !res.has(f.ref.id)) return f
    changed = true
    if (res.get(f.ref.id) === 'ok') { const { retry: _, ...rest } = f; return { ...rest, at } }
    return { ...f, retry: true }
  })
  return changed ? next : null
}
/** Did every file of a send answer its touch? (a missing one, or one with no answer, and the send does not go) */
export const allTouched = (refs: readonly FileRef[], res: ReadonlyMap<string, string>): boolean => refs.every((r) => res.get(r.id) === 'ok')

/** After a send: the chips the message took leave the page's keeping (their bytes, their previews' owners). */
export const forgetSent = (files: readonly ComposerFile[]) => { for (const f of files) forget(f.key) }

/** The sends the comment places give this composer (`sendCmd`): named here, where `cmd(sendCmd, …)` records them, for the
 *  static gate's "every name is recorded" check (test/r30-commands-static.test.ts). Other places name theirs in their own
 *  files' tables. */
export const COMMENT_SENDS: readonly CmdName[] = ['comment-send', 'comment-reply', 'comment-edit-save']

const uuid = () => (crypto.randomUUID?.() ?? Math.random().toString(36).slice(2))

// ---- the drop: zones, the veil, the catcher -----------------------------------------------------------------------

/** A composer that takes drops, by the panel or card it covers. */
interface Zone { root: HTMLElement; over(on: boolean): void; drop(files: File[]): void }
const zones = new Map<Element, Zone[]>()
const zoneAt = (x: number, y: number, skip?: Element): { el: Element; zone: Zone } | null => {
  for (const el of document.elementsFromPoint(x, y)) {
    if (el === skip) continue
    for (let p: Element | null = el; p; p = p.parentElement) {
      const list = zones.get(p)
      if (list?.length) return { el: p, zone: list.find((z) => z.root.contains(document.activeElement)) ?? list[0] }
    }
  }
  return null
}
const isFiles = (e: DragEvent) => !!e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files')
let lit: Zone | null = null
const light = (z: Zone | null) => { if (lit === z) return; lit?.over(false); lit = z; z?.over(true) }

/** The veil over a panel or card while a file is dragged over it: blue (`accent` teal only on a Jam note recording). */
export function DropVeil({ teal, label = 'Drop to attach', r }: { teal?: boolean; label?: string; r?: number }) {
  return (
    <div className={`cm-veil${teal ? ' teal' : ''}`} data-drop-veil="" style={r !== undefined ? { ['--vr' as string]: `${r}px` } : undefined} aria-hidden>
      <b><i><PlusIcon size={11} /></i>{label}</b>
    </div>
  )
}

/** Is a drawing open for editing? Its own document takes the pointer and its own drop (plan D9). */
const drawingOpen = () => {
  const s = useStore.getState()
  const n = s.interact ? s.nodes.find((x) => x.key === s.interact) : undefined
  return !!n && s.frameFor(n)?.kind === 'draw'
}

/**
 * The window's guard and the canvas's catcher (spec 41 section 6, Drop): a Files drag is `preventDefault`ed on the
 * window (only Files: a text or element drag keeps its way), so a stray drop never navigates the shell; while one is
 * over the window, a transparent catcher lies over everything so the frames' documents never see it, and a drop on it
 * goes to the composer under the pointer - anywhere else it does nothing. Not laid while a drawing is open for editing.
 * The frames' and the stage's own documents guard themselves (frame-host/bridge.js, stage/main.tsx) and say when a
 * file drag enters them (`sh:file-drag`), so the catcher comes up even when the drag came in over a frame.
 */
export function DropCatcher() {
  const [on, setOn] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let idle: ReturnType<typeof setTimeout> | undefined
    const end = () => { clearTimeout(idle); light(null); setOn(false) }
    // a drag that leaves the window, or is ended by the system, says nothing to this page: no dragover for a while ends it
    const alive = () => { clearTimeout(idle); idle = setTimeout(end, 400) }
    const guard = (e: DragEvent) => { if (!isFiles(e)) return; e.preventDefault(); alive() }
    const drop = (e: DragEvent) => { if (isFiles(e)) e.preventDefault(); end() }
    const enter = (e: DragEvent) => { if (!isFiles(e)) return; e.preventDefault(); alive(); if (!drawingOpen()) setOn(true) }
    const onMsg = (e: MessageEvent) => {
      if (e.origin !== location.origin || e.data?.type !== 'sh:file-drag') return
      alive()
      if (!drawingOpen()) setOn(true)
    }
    window.addEventListener('dragenter', enter)
    window.addEventListener('dragover', guard)
    window.addEventListener('drop', drop)
    window.addEventListener('dragend', end)
    window.addEventListener('message', onMsg)
    return () => {
      clearTimeout(idle)
      window.removeEventListener('dragenter', enter)
      window.removeEventListener('dragover', guard)
      window.removeEventListener('drop', drop)
      window.removeEventListener('dragend', end)
      window.removeEventListener('message', onMsg)
    }
  }, [])
  if (!on) return null
  return (
    <div ref={ref} className="cm-catcher" data-drop-catcher=""
      onDragOver={(e) => { e.preventDefault(); const hit = zoneAt(e.clientX, e.clientY, ref.current ?? undefined); e.dataTransfer.dropEffect = hit ? 'copy' : 'none'; light(hit?.zone ?? null) }}
      onDragLeave={(e) => { if (!e.relatedTarget) light(null) }}
      onDrop={(e) => {
        e.preventDefault()
        const hit = zoneAt(e.clientX, e.clientY, ref.current ?? undefined)
        light(null)
        setOn(false)
        if (hit) hit.zone.drop(Array.from(e.dataTransfer.files))
      }} />
  )
}

// ---- the composer --------------------------------------------------------------------------------------------------

/** The mentionable set (the composer's: you cannot mention yourself). */
function usePeople(): MentionPerson[] {
  const events = useComments((s) => s.events)
  const me = useComments((s) => s.me)
  return mentionPeople(events, me ?? undefined)
}

/** A person in the @ list: their picture, or their initials on their hue. */
function MiniAvatar({ p }: { p: MentionPerson }) {
  if (p.avatar) return <img className="cm-avatar" src={p.avatar} width={18} height={18} alt="" />
  const { initials, hue } = avatarFallback({ ...p, name: p.label })
  return <span className="cm-avatar" style={{ width: 18, height: 18, fontSize: 18 * 0.42, background: `hsl(${hue} 55% 45%)` }}>{initials}</span>
}

/** The composer of the account signed in: another account (or none) mounts a fresh one with that account's own drafts -
 *  nothing of the one before (its chips, their answers, a send on its way) carries over (plan specs/43 section 8). */
export function Composer(p: ComposerProps) {
  const account = useAccount()
  return <AccountComposer key={account ?? ''} {...p} />
}

function AccountComposer(p: ComposerProps) {
  const { value, onChange, placeholder, autoFocus, sendLabel, owner, sendCmd, frame } = p
  const ref = useRef<HTMLTextAreaElement>(null)
  const hlRef = useRef<HTMLDivElement>(null)
  const rootRef = useRef<HTMLDivElement>(null)
  const pickRef = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)
  // a send on its way locks the files (Codex r3/r4): nothing attached, removed or retried until its answer, so the answer
  // clears exactly the files it took (drafts.ts clearSentFiles) and no chip changes under it
  const busyRef = useRef(false)
  const filesCap = useComments((s) => s.caps.files)
  const inApp = !!APP
  // this composer's account (it is mounted per account): files and drafts are that account's alone; none known, no files
  const account = currentAccount()
  const published = publishedAccount(account)
  // files here: the place takes them, it has a board, the server stores them, and the page knows who it writes as
  const takes = !!p.files && !!p.onFiles && !!p.board && !!filesCap && !p.disabled && !!account
  // storage full (plan specs/43 section 8): the canvas's, or this person's own space on it - either turns the + off
  const fullWhy = filesCap?.full ? 'full' as const : filesCap?.mineFull ? 'mine' as const : null
  const full = !!fullWhy
  const showPlus = takes && (!inApp || APP_FILE_PICKER)
  const files = p.files ?? []

  // the latest chips, kept here too: two answers in one tick must both land, and an answer for a chip no longer held
  // (removed, sent, another thread's draft opened here) is dropped
  const latest = useRef<ComposerFile[]>(files)
  latest.current = files
  const mounted = useRef(true)
  useEffect(() => { mounted.current = true; return () => { mounted.current = false } }, [])
  const draftNow = useRef(p.draftKey)
  draftNow.current = p.draftKey
  const setFiles = (next: ComposerFile[]) => { latest.current = next; p.onFiles?.(next) }
  /** Where a later answer for chips attached now goes: their kept draft (`draftKey`, taken now - the draft they were
   *  attached to, whatever this composer shows or whether it is still open), else this composer's chips while it is
   *  open. `fn` answers null when its chip is gone; the sink answers whether anything changed. */
  type Sink = (fn: (cur: ComposerFile[]) => ComposerFile[] | null) => boolean
  const sink = (): Sink => {
    const dk = p.draftKey, board = p.board, acct = account
    if (dk) return (fn) => {
      const next = patchDraftFiles(dk, board, fn, acct)
      if (next && mounted.current && draftNow.current === dk) latest.current = next
      return !!next
    }
    return (fn) => {
      if (!mounted.current) return false
      const next = fn(latest.current)
      if (!next) return false
      setFiles(next)
      return true
    }
  }
  const preview = (put: Sink, key: string) => (url: string) => {
    put((cur) => (cur.some((f) => f.key === key && f.state === 'uploading') ? cur.map((f) => (f.key === key && f.state === 'uploading' ? { ...f, preview: url } : f)) : null))
  }
  const answer = (put: Sink, key: string, h?: CmdHandle) => (r: UploadResult) => {
    let dup = false
    const held = put((cur) => { const s = settle(cur, key, r); dup = !!s?.dup; return s?.next ?? null })
    // a file already attached: this chip went, its bytes with it (the first chip keeps its own)
    if (dup) forget(key)
    if (!h) return
    if (!held) h.cancel('gone')
    else if (r.ok) h.done()
    else h.fail(r.refused ? 'refused' : 'upload-failed')
  }
  // a chip on its way that this composer has not heard of yet (it opened again while the file uploaded): take its answer
  const watched = useRef(new Set<string>())
  useEffect(() => {
    for (const f of files) {
      if (f.state !== 'uploading' || watched.current.has(f.key)) continue
      const job = jobOf(f.key)
      if (!job) continue
      watched.current.add(f.key)
      const put = sink()
      void job.then((r) => { watched.current.delete(f.key); answer(put, f.key)(r) })
    }
  })

  // a kept draft showing files last touched 6 days ago or more (or never: a 0.42 record): touched, so the canvas keeps
  // them; one it does not have any more turns "Upload again", one with no answer "Retry" (published only: a dev store
  // removes nothing). Whenever the draft's chips change - they come after the composer when the account is known later
  // (Codex code r1 #4) - each chip once at each clock (`key|at`): a touch with no answer leaves its clock, so it is not
  // asked again by itself (its "Retry" or a send is)
  const staleSeen = useRef(new Set<string>())
  useEffect(() => {
    if (!published || !p.draftKey || !p.board || !account) return
    const now = Date.now()
    const old = files.flatMap((f) => {
      if (f.state !== 'stored' || now - (f.at ?? 0) < STALE_MS) return []
      const k = `${f.key}|${f.at ?? 0}`
      if (staleSeen.current.has(k)) return []
      staleSeen.current.add(k)
      return [f.ref]
    })
    if (!old.length) return
    const put = sink()
    void touchFiles(p.board, old, account).then((res) => {
      // another account in by now: its answers are not that account's chips' (and the old one's left this page)
      if (currentAccount() !== account) return
      put((cur) => touched(cur, res, Date.now()))
    })
  }, [files, p.draftKey, p.board])

  /** Files pasted, dropped or picked: a chip each at once, each its own `file-attach`, ended by the store's answer. */
  const attach = (list: File[], how: CmdOpts) => {
    if (!list.length) return
    if (busyRef.current) { fileCmd('file-attach', how).noop('sending'); return }
    if (!takes || !filesCap || !p.board) { fileCmd('file-attach', how).noop('no-files'); return }
    const board = p.board
    const put = sink()
    let next = [...latest.current]
    const starts: (() => void)[] = []
    for (const file of list) {
      const h = fileCmd('file-attach', how)
      const key = uuid()
      const name = file.name || 'file'
      const count = next.filter((f) => f.state !== 'refused').length
      if (full) { next.push({ key, state: 'refused', name, size: file.size, why: fullWhy === 'mine' ? SPACE_USED : STORAGE_FULL }); h.fail('refused'); continue }
      if (count >= filesCap.perMessage) { next.push({ key, state: 'refused', name, size: file.size, why: OVER_COUNT(filesCap.perMessage) }); h.fail('refused'); continue }
      if (file.size > filesCap.max) { next.push({ key, state: 'refused', name, size: file.size, why: overSize(filesCap.max) }); h.fail('refused'); continue }
      next.push({ key, state: 'uploading', name, size: file.size })
      starts.push(() => {
        watched.current.add(key)
        void startUpload(key, board, file, name, filesCap, preview(put, key))
          .then((r) => { watched.current.delete(key); answer(put, key, h)(r) })
      })
    }
    setFiles(next)
    for (const s of starts) s()
    requestAnimationFrame(() => ref.current?.focus())
  }
  const pick = (how: CmdOpts) => {
    const h = fileCmd('file-pick', how)
    if (busyRef.current) { h.noop('sending'); return }
    if (!takes || full || !showPlus) { h.noop('no-files'); return }
    pickRef.current?.click()
  }
  const removeChip = (key: string, how: CmdOpts) => {
    if (busyRef.current) { fileCmd('file-remove', how).noop('sending'); return }
    fileCmd('file-remove', how)
    forget(key)
    setFiles(latest.current.filter((f) => f.key !== key))
  }
  const retryChip = (key: string, how: CmdOpts) => {
    // a stored file whose touch had no answer: touched again (its bytes are on the canvas, as far as anyone knows)
    const chip = latest.current.find((f) => f.key === key)
    if (chip?.state === 'stored' && !chip.retry) return   // nothing to retry (its chip offers none)
    const h = fileCmd('file-retry', how)
    const put = sink()
    if (chip?.state === 'stored') {
      if (busyRef.current || !p.board || !account) { h.fail('upload-failed'); return }
      const board = p.board, ref = chip.ref, as = account
      void touchFiles(board, [ref], as).then((res) => {
        if (currentAccount() !== as) { h.cancel('account'); return }
        const held = put((cur) => touched(cur, res, Date.now()))
        if (!held) h.cancel('gone')
        else if (res.get(ref.id) === 'ok') h.done()
        else h.fail('upload-failed')
      })
      return
    }
    const job = retryUpload(key, preview(put, key))
    if (!job) {
      // its bytes are not in this page any more (a reload since): choose it again
      h.fail('upload-failed')
      removeChip(key, how)
      pick(how)
      return
    }
    put((cur) => (cur.some((f) => f.key === key) ? cur.map((f) => (f.key === key && f.state === 'failed' ? { key, state: 'uploading' as const, name: f.name, size: f.size, ...(f.preview ? { preview: f.preview } : {}) } : f)) : null))
    watched.current.add(key)
    void job.then((r) => { watched.current.delete(key); answer(put, key, h)(r) })
  }

  // ---- the drop on this composer's panel or card -------------------------------------------------------------------
  const [over, setOver] = useState(false)
  const [zoneEl, setZoneEl] = useState<HTMLElement | null>(null)
  const attachRef = useRef(attach)
  attachRef.current = attach
  useLayoutEffect(() => {
    const root = rootRef.current
    if (!root || !takes) { setZoneEl(null); return }
    const el = (root.closest('[data-mv-drop], .cm-card') as HTMLElement | null) ?? root
    setZoneEl(el)
    const zone: Zone = { root, over: (on) => setOver(on), drop: (fs) => attachRef.current(fs, { via: 'drag', in: 'shell', frame }) }
    zones.set(el, [...(zones.get(el) ?? []), zone])
    // the same zone, when no catcher is laid (a drawing open for editing, or a panel above the canvas)
    let depth = 0
    const enter = (e: DragEvent) => { if (!isFiles(e)) return; e.preventDefault(); depth++; light(pickOf(el) ?? zone) }
    const overEv = (e: DragEvent) => { if (!isFiles(e)) return; e.preventDefault(); if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy' }
    const leave = (e: DragEvent) => { if (!isFiles(e)) return; depth = Math.max(0, depth - 1); if (!depth && lit && zones.get(el)?.includes(lit)) light(null) }
    const drop = (e: DragEvent) => {
      if (!isFiles(e)) return
      e.preventDefault(); e.stopPropagation()
      depth = 0
      const z = pickOf(el) ?? zone
      light(null)
      if (z === zone) attachRef.current(Array.from(e.dataTransfer?.files ?? []), { via: 'drag', in: 'shell', frame })
      else z.drop(Array.from(e.dataTransfer?.files ?? []))
    }
    el.addEventListener('dragenter', enter)
    el.addEventListener('dragover', overEv)
    el.addEventListener('dragleave', leave)
    el.addEventListener('drop', drop)
    return () => {
      el.removeEventListener('dragenter', enter)
      el.removeEventListener('dragover', overEv)
      el.removeEventListener('dragleave', leave)
      el.removeEventListener('drop', drop)
      const left = (zones.get(el) ?? []).filter((z) => z !== zone)
      if (left.length) zones.set(el, left); else zones.delete(el)
      if (lit === zone) light(null)
    }
  }, [takes, frame])
  const radius = zoneEl ? parseFloat(getComputedStyle(zoneEl).borderTopLeftRadius) || 0 : 0

  // ---- words: mentions, keys, autosize ------------------------------------------------------------------------------
  // @-mention typeahead (v1.1): the token under the caret filters the people the client has seen; picking completes
  // `@Label ` in place. Escape dismisses THIS token only.
  const people = usePeople()
  const [caret, setCaret] = useState(0)
  const [pickAt, setPickAt] = useState(0)
  const [dismissed, setDismissed] = useState<number | null>(null)
  const q = mentionQueryAt(value, caret)
  const matches = q && dismissed !== q.start
    ? people.filter((x) => x.label.toLowerCase().startsWith(q.query.toLowerCase())).slice(0, 5)
    : []
  const listOpen = matches.length > 0
  useEffect(() => { setPickAt(0) }, [q?.start, q?.query])
  const track = () => setCaret(ref.current?.selectionStart ?? 0)
  const choose = (who: MentionPerson, how: CmdOpts) => {
    if (!q) return
    cmd('mention-pick', how).done()
    const pos = q.start + who.label.length + 2                        // '@' + label + ' '
    onChange(value.slice(0, q.start) + '@' + who.label + ' ' + value.slice(caret))
    setCaret(pos)
    requestAnimationFrame(() => { const el = ref.current; if (el) { el.focus(); el.setSelectionRange(pos, pos) } })
  }
  const grow = () => { const el = ref.current; if (el) { el.style.height = 'auto'; el.style.height = Math.min(el.scrollHeight, 120) + 'px' } }
  const syncScroll = () => { if (hlRef.current && ref.current) hlRef.current.scrollTop = ref.current.scrollTop }
  useEffect(() => { if (autoFocus) ref.current?.focus() }, [autoFocus])
  useLayoutEffect(grow, [value])

  /** A send that stopped because what it began with changed: said, so nobody thinks it went. */
  const notSent = () => useStore.getState().toast('not sent - the account or the comment changed while it was on its way; the words are kept')

  // an edit (save): off until something changes - its words or its files
  const initial = useRef({ value, files: storedRefs(files) })
  const changed = !p.save || value.trim() !== initial.current.value.trim() || !sameFiles(storedRefs(files), initial.current.files)
  const stored = storedRefs(files)
  const blocked = files.some((f) => f.state === 'uploading' || f.state === 'failed')
  const canSend = !busy && !p.disabled && changed && !blocked && (!!value.trim() || stored.length > 0)
  const submit = async (how: CmdOpts) => {
    if (!canSend) return
    const h = cmd(sendCmd, { ...how, frame })
    // the send is bound to what it began with (Codex code r1 #1): this composer's account and draft - another account
    // signed in, or this composer gone or showing another draft, and after any wait nothing is sent: the words stay in
    // their own account's draft, never posted as whoever is in now
    const as = account, dk = p.draftKey, onSubmit = p.onSubmit
    const still = () => mounted.current && currentAccount() === as && draftNow.current === dk
    setBusy(true); busyRef.current = true
    try {
      // a published canvas: every attached file touched first (D3), and every touch must answer - one the canvas does
      // not have any more turns "Upload again", one with no answer (no network, a timeout, a busy store's 503) "Retry";
      // either way nothing is sent, and the words, the chips and their bytes stay here (Codex code r1 #2)
      if (published && p.board && stored.length && as) {
        const res = await touchFiles(p.board, stored, as)
        if (!still()) { h.cancel('account'); notSent(); return }
        sink()((cur) => touched(cur, res, Date.now()))
        if (!allTouched(stored, res)) { h.fail('send-failed'); return }
      }
      if (!still()) { h.cancel('account'); notSent(); return }
      await onSubmit(h, as)
    } finally { busyRef.current = false; if (mounted.current) setBusy(false) }
  }

  const tip = fullWhy === 'full' ? <b>{FULL_CANVAS}</b> : fullWhy === 'mine' ? <b>{FULL_MINE}</b> : <b>Add files</b>
  return (
    <div ref={rootRef} className={`cm-comp${files.length ? ' has-chips' : ''}${p.disabled ? ' off' : ''}`} data-composer={p.place}>
      {files.length > 0 && (
        <FileChips files={files} board={p.board} onRemove={busy ? undefined : (key, how) => removeChip(key, how ?? { via: 'click', in: 'shell', frame })}
          onRetry={busy ? undefined : (key, how) => retryChip(key, how ?? { via: 'click', in: 'shell', frame })} />
      )}
      <div className="cm-frow">
        {showPlus && (
          <Tip side="top" label={tip} keys={full ? undefined : '⌘⇧A'}>
            <button type="button" className={`cm-plus${full || busy ? ' off' : ''}`} aria-label="Add files" aria-disabled={full || busy || undefined} data-file-plus=""
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => pick({ via: 'click', in: 'shell', frame })}>
              <PlusIcon size={15} />
            </button>
          </Tip>
        )}
        {takes && <input ref={pickRef} type="file" multiple hidden data-file-input="" onChange={(e) => { const fs = Array.from(e.target.files ?? []); e.target.value = ''; attach(fs, { via: 'click', in: 'shell', frame }) }} />}
        <div className={`cm-inputwrap${showPlus ? '' : ' np'}`}>
          {/* Live mention highlight: a mirror layer behind the transparent-text textarea, so @marver shows its trigger
              colour AS YOU TYPE (owner = accent-blue "this will run"; else muted) and a completed @Person wears its chip */}
          <div className="cm-hl" ref={hlRef} aria-hidden>
            {p.tag && <span className="cm-at owner cm-tag">@marver</span>}
            {parseBody(value, people).map((s, i) => s.person
              ? <span key={i} className="cm-at person">{s.text}</span>
              : s.marver
                ? <span key={i} className={owner ? 'cm-at owner' : 'cm-at'}>{s.text}</span>
                : <span key={i}>{s.text}</span>)}
            {value.endsWith('\n') ? '​' : ''}
          </div>
          {listOpen && (
            <div className="cm-mentionlist" role="listbox">
              {matches.map((who, i) => (
                <button key={who.id ?? who.email} type="button" className={i === pickAt ? 'on' : ''} role="option" aria-selected={i === pickAt}
                  onMouseDown={(e) => { e.preventDefault(); choose(who, { via: 'click', in: 'shell' }) }} onMouseEnter={() => setPickAt(i)}>
                  <MiniAvatar p={who} /><span>{who.label}</span>
                </button>
              ))}
            </div>
          )}
          <textarea ref={ref} rows={1} value={value} placeholder={p.tag ? '' : placeholder} disabled={busy || p.disabled} spellCheck={false}
            style={p.tag ? { textIndent: 'var(--cm-tag-w)' } : undefined}
            onChange={(e) => { p.onChange(e.target.value); setDismissed(null); setCaret(e.target.selectionStart ?? 0) }}
            onInput={grow} onScroll={syncScroll} onClick={track} onKeyUp={track}
            onPaste={(e) => {
              // files on the clipboard attach (a screenshot, a file copied in Finder); words stay words, however long
              const fs = Array.from(e.clipboardData?.files ?? [])
              if (!fs.length || !takes) return
              e.preventDefault()
              attach(fs, { via: 'key', in: 'shell', keys: '⌘V', frame })
            }}
            onKeyDown={(e) => {
              e.stopPropagation()
              if (listOpen) {
                if (e.key === 'ArrowDown') { e.preventDefault(); setPickAt((v) => (v + 1) % matches.length); return }
                if (e.key === 'ArrowUp') { e.preventDefault(); setPickAt((v) => (v + matches.length - 1) % matches.length); return }
                if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); choose(matches[pickAt] ?? matches[0], { via: 'key', in: 'shell', keys: keysOf(e) }); return }
                if (e.key === 'Escape') { cmd('mention-dismiss', { via: 'key', in: 'shell', keys: keysOf(e) }).done(); setDismissed(q!.start); return }
              }
              // ⌘⇧A: only here, in a focused composer, by the key's place (D10) - Chrome takes it first in a browser tab
              if (e.code === 'KeyA' && e.shiftKey && (e.metaKey || e.ctrlKey) && !e.altKey) { e.preventDefault(); if (showPlus) pick({ via: 'key', in: 'shell', keys: keysOf(e), frame }); return }
              if (e.key === 'Escape') {
                // an edit restores; an empty field closes; words or chips stay where they are (kept in the draft)
                if (p.save || (!value.trim() && !files.length)) { cmd('draft-discard', { via: 'key', in: 'shell', keys: keysOf(e), frame }); p.onCancel(); return }
                ref.current?.blur()
                return
              }
              if (e.key === 'Backspace' && !value && files.length && !e.metaKey && !e.altKey) {
                e.preventDefault()
                removeChip(files[files.length - 1].key, { via: 'key', in: 'shell', keys: 'Backspace', frame })
                return
              }
              if (e.key === 'Enter') {
                if ((e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return   // IME: mid-composition Enter must not send
                if (e.shiftKey) return                                                            // newline
                e.preventDefault(); void submit({ via: 'key', in: 'shell', keys: keysOf(e) })     // Enter / Cmd·Ctrl+Enter send
              }
            }} />
        </div>
        <Tip side="top" label={<b>{p.save ? '⏎ save · esc cancel' : '⏎ send · ⇧⏎ new line'}</b>}>
          <button className="cm-send" disabled={!canSend} aria-label={sendLabel} onClick={() => void submit({ via: 'click', in: 'shell' })}>
            {p.save ? <CheckIcon size={15} /> : <ArrowUpIcon size={15} />}
          </button>
        </Tip>
      </div>
      {over && zoneEl && createPortal(<DropVeil teal={p.accent === 'teal'} r={radius} />, zoneEl)}
    </div>
  )
}

/** Two composers in one card (a reply and an edit): the drop goes to the one with the keyboard, else the first. */
function pickOf(el: Element): Zone | undefined {
  const list = zones.get(el)
  return list?.find((z) => z.root.contains(document.activeElement)) ?? list?.[0]
}
