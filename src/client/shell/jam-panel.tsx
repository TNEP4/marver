/**
 * Jam V2's panels (spec 27 Parts 1-3): the focus panel the review and the capture detail open in, the
 * read-back, the review detail, the notes card, how a capture's comment reads in its thread, and the
 * capture's marks on the canvas (the teal edge ring, numbered points).
 *
 * Presentational only: every component takes what it shows and calls back what was chosen. The shell
 * (jam-capture.ts, App) owns state, keys and the API. A button names its command here (spec 30) and hands the handle to
 * the callback, whose work ends it. Never a note's, an answer's or a read-back's words in a command.
 */
import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { JamStateIcon } from './jam-ui.tsx'
import type { TimelineLine } from './jam-lines.ts'
import { speechLines } from '../../shared/speech.ts'
import {
  ArrowBendUpLeftIcon, ArrowLeftIcon, ArrowRightIcon, ArrowUpIcon, CopyIcon, CursorClickIcon, CursorIcon, EyeIcon, FileCodeIcon,
  FrameRectIcon, ImagesSquareIcon, LaserIcon, ExLaserIcon, CommentIcon, MicrophoneIcon, MoonIcon, PencilSimpleIcon, SignpostIcon, SunIcon, TextboxIcon,
  MarverMark, WarningIcon, WaveformIcon, XIcon, CaretIcon, CheckIcon, FrameCornersIcon,
} from './icons.tsx'
import { bestLayout, GAP, pagesOf, type FramePage, type Size, type View } from './review-sequence.ts'
import { LANE_H } from './jam-lane.tsx'
import { deviceIcon, deviceLabel } from './devices.tsx'
import { Tip } from './Tip.tsx'
import { useJamQueue } from './jam-queue.ts'
import { holdsReload } from './api.ts'
import { unsavedWhen, workChanged } from './unsaved.ts'
import { endOnOk, useJamUi } from './jam-state.ts'
import { useJamCapture } from './jam-capture.ts'
import { paintVoice, watchVoicePage } from './jam-voice.ts'
import { APP } from './marver-app.ts'
import { cmd, endAfterFrames, keysOf, type CmdHandle, type CmdName, type CmdOpts } from './commands.ts'
import { Composer, chipsOf, forgetSent, markMissing, storedRefs, type ComposerFile } from './composer.tsx'
import { FileChips, SentFiles } from './file-chips.tsx'
import { draftFilesWork, dropDraftFiles, readDraftFiles, useDraftFiles, writeDraftFiles } from './drafts.ts'
import type { FileRef } from '../../shared/files.ts'

const CLICK: CmdOpts = { via: 'click', in: 'shell' }

/** The sends Jam's composers give `<Composer>` (`sendCmd`, 0.42): named here, where the composer records them (the static
 *  gate's "every name is recorded" check, test/r30-commands-static.test.ts). */
export const JAM_SENDS: readonly CmdName[] = ['jam-capture-note', 'jam-note-add', 'jam-more-send', 'jam-answer']
/** A Jam composer's own keys around the shared field (Esc's paths): recorded here by name - this file's tables above */
const fieldCmd = (name: CmdName, o: CmdOpts): CmdHandle => cmd(name, o)

/** A refusal for a composer's chips (0.42): a 409's `missing` ids turn those chips "Upload again". */
export type OnRefused = (r: { status: number; error: string; missing?: string[] }) => void

/** A note's files as the read-back and the notes card show them (frames 32, 33): compact chips on one row, each with
 *  the sent files' ⋯ (a picture Open - the lightbox -, Download, Copy; anything else Download, Copy), a file not on this
 *  machine said so; `dropped` the files that could not be kept ("1 file could not be kept"). Without a board they are
 *  stored under, plain chips. */
export function NoteFiles({ files, board, dropped, menuOpen }: { files?: FileRef[]; board?: string | null; dropped?: number
  /** the gallery: this file's menu drawn open */
  menuOpen?: string }) {
  if (!files?.length && !dropped) return null
  const b = fileBoard(board)
  return (
    // a click on a file (its ⋯, its menu, the lightbox it opens - a portal's events bubble here) is the file's: never the
    // timeline's own click (the read-back's "click to edit the words")
    <span className="jm-notefiles" data-jam-note-files="" onClick={(e) => e.stopPropagation()}>
      {files?.length ? (b ? <SentFiles files={files} board={b} width={0} compact menuOpen={menuOpen} /> : <FileChips files={chipsOf(files)} board={null} />) : null}
      {dropped ? <span className="jm-filesdropped" data-jam-files-dropped={dropped}>{dropped === 1 ? '1 file could not be kept' : `${dropped} files could not be kept`}</span> : null}
    </span>
  )
}

/** A board files may be stored under (plan D8): the comments route's grammar - never UNPLACED or a stray id; else null
 *  (the composer shows no +). */
export const fileBoard = (b: string | null | undefined): string | null => (b && /^[a-z0-9][a-z0-9-]*$/.test(b) && b.length <= 64 ? b : null)

/** The field of a Jam composer, for the key paths that predate it (a test, a key that focuses the field): the marker
 *  goes on the composer's own textarea. */
function useFieldMark(root: { current: HTMLElement | null }, attr: string) {
  useLayoutEffect(() => { root.current?.querySelector('textarea')?.setAttribute(attr, '') })
}

/** A heading cut short by its ellipsis: its tooltip shows it whole (one that fits shows none). */
const cutShort = (el: HTMLElement) => el.scrollWidth > el.clientWidth + 1

/** Marver's mark, as the thread draws it (Comments.tsx MarverAvatar) - drawn here from the same classes
 *  so the panels never import the comments module (which will import these panels). */
export const Marver = ({ size = 20 }: { size?: number }) => (
  <span className="cm-avatar cm-marver" style={{ width: size, height: size }} aria-label="Marver"><MarverMark size={Math.round(size * 0.42)} /></span>
)

// ---- the focus panel ---------------------------------------------------------------------------------

/** The one place a detail opens (v9): its top level with the sidebar's and the toolbar's tops, its
 *  bottom just above the lane, its left edge at `left` (the sidebar's right edge plus an inset - the
 *  shell passes it), `width` px wide (520 at least). The panel inside fills it; its middle scrolls and
 *  its footer stays in view. `onClose` adds a quiet close button in its corner. */
export function FocusPanel({ children, left, width = 580, onClose, className, fixed }: { children: ReactNode; left: number; width?: number; onClose?: () => void; className?: string
  /** spec 41: always this wide (the review and the read-back: 560), never past the window, never under 360 */
  fixed?: number }) {
  // the window's width is the last word: follow it as it changes
  const [, setTick] = useState(0)
  useEffect(() => { const on = () => setTick((n) => n + 1); window.addEventListener('resize', on); return () => window.removeEventListener('resize', on) }, [])
  // 580: the footer's "For Claude Code" and its four actions on one line; never wider than the window allows
  // the window is the last word: a narrow one gets a narrower panel, never one past its edge
  const room = (typeof window !== 'undefined' ? window.innerWidth : 1400) - left - 12
  const w = fixed ? Math.max(360, Math.min(fixed, room)) : Math.min(room, Math.max(360, Math.max(580, width)))
  return (
    <div className={`jm-focus${className ? ` ${className}` : ''}`} data-jam-focus="" style={{ left, width: w, bottom: `calc(var(--edge) + ${LANE_H + 2}px)` }}>
      {children}
      {onClose && <button className="jm-iconbtn jm-focus-x" aria-label="Close" onClick={() => { cmd('jam-close', CLICK); onClose() }}><XIcon size={13} /></button>}
    </div>
  )
}

// ---- the timeline --------------------------------------------------------------------------------------


const unquote = (s: string) => s.replace(/^"(.*)"$/s, '$1')

/** One line: time | glyph | what happened (the read-back's merged timeline, jam-lines.ts). */
function LineRow({ l, board }: { l: TimelineLine; board?: string | null }) {
  const ui = (s: string) => <b className="ui">{s}</b>
  const code = l.source ? <code>{l.source.split('/').pop()}</code> : null
  let glyph: ReactNode = null, body: ReactNode = l.text
  switch (l.kind) {
    case 'words': glyph = <MicrophoneIcon size={13} />; body = <span className="words">“{unquote(l.text)}”</span>; break
    case 'note': glyph = <PencilSimpleIcon size={13} />; body = <>{l.text && <span className="words">{unquote(l.text)}</span>}<NoteFiles files={l.files} board={board} dropped={l.filesDropped} /></>; break
    case 'view': {
      glyph = <EyeIcon size={13} />
      // the viewport part says the device as it reads, with its icon: "iPad landscape 1180×820" (spec 31 F.3)
      const dev = l.device
      if (dev) body = <>{l.text.split(' · ').map((seg, i) => {
        const own = seg === dev || seg.startsWith(`${dev} `)
        return <span key={i}>{i ? ' · ' : ''}{own ? <span className="jm-dev">{deviceIcon(dev, 12)}{deviceLabel(dev)}{seg.slice(dev.length)}</span> : seg}</span>
      })}</>
      break
    }
    case 'pick': glyph = <LaserIcon size={13} />; body = <>{l.point != null && <span className="pt pick">{l.point}</span>}{l.text}{code}</>; break
    case 'click': glyph = <CursorClickIcon size={13} />; body = <>{l.point != null && <span className="pt click">{l.point}</span>}{l.text}{code}</>; break
    case 'hover': glyph = <CursorIcon size={13} />; body = <>{l.text}{code}</>; break
    // spec 40: a laser stroke (its number), a comment written meanwhile, a Target click on the empty canvas
    case 'laser': glyph = <ExLaserIcon size={13} />; body = <>{l.point != null && <span className="pt laser">{l.point}</span>}{l.text}{code}</>; break
    case 'comment': glyph = <CommentIcon size={13} />; body = <>{l.text}{code}</>; break
    case 'place': glyph = <LaserIcon size={13} />; body = <>pointed at {ui(l.text)}</>; break
    case 'field': glyph = <TextboxIcon size={13} />; body = <>{l.text}{code}</>; break
    case 'screen': glyph = <ArrowRightIcon size={13} />; break
    case 'scroll': glyph = <ArrowUpIcon size={13} style={{ transform: 'rotate(180deg)' }} />; break
    case 'select': glyph = <FrameRectIcon size={13} />; body = <>selected {ui(l.text)}</>; break
    case 'device': {
      // the viewport as configured: its own label and icon (spec 31 F.3) - "viewed at iPad landscape 1180"
      const name = l.device ?? (l.text.split(' · ')[1] ?? '').split(' ')[0]
      const width = /\s(\d+)$/.exec(l.text)?.[1]
      glyph = name ? deviceIcon(name, 13) : deviceIcon(null, 13)
      body = <>viewed at {ui(name ? `${deviceLabel(name)}${width ? ` ${width}` : ''}` : l.text)}</>; break
    }
    case 'theme': glyph = l.text === 'dark' ? <MoonIcon size={13} /> : <SunIcon size={13} />; body = <>switched to {ui(l.text)}</>; break
    case 'copied': {
      const [what, of] = l.text.split(' of ')
      glyph = what === 'path' ? <SignpostIcon size={13} /> : <CopyIcon size={13} />; body = <>copied the {what} of {ui(of ?? '')}</>; break
    }
    case 'interact': glyph = <CursorClickIcon size={13} />; body = <>interactive mode {ui(l.text)}</>; break
    case 'picture': glyph = <ImagesSquareIcon size={13} />; body = <>picture {l.point} · {l.text}</>; break
    case 'missing': glyph = <WarningIcon size={13} />; body = <span className="miss">{l.text}</span>; break
  }
  return <div data-kind={l.kind}><span className="ts">{l.t}</span><span className="g">{glyph}</span><span>{body}</span></div>
}

/** The merged timeline: words and notes among every step, each at its moment. */
export const Lines = ({ lines, board }: { lines: TimelineLine[]; board?: string | null }) => <div className="jm-lines">{lines.map((l, i) => <LineRow key={i} l={l} board={board} />)}</div>

const newNoteId = () => `n-${Math.random().toString(36).slice(2, 12).padEnd(8, '0')}`

/** Notes written in a read-back after the capture ended: under a divider, in the timeline's own rows (their files as
 *  chips), then the composer (frame 33: "Add a note…", words, paste, drop or +, its send the arrow) - files stored under
 *  the card's board (`board`; null takes none). What you type is never a capture key. */
function AddedNotes({ added, onAdd, board }: { added: { at: number; text: string; files?: FileRef[] }[]; board?: string | null
  onAdd?: (text: string, id: string, files: FileRef[], onRefused: OnRefused) => Promise<boolean> }) {
  const [text, setText] = useState('')
  const [files, setFiles] = useState<ComposerFile[]>([])
  // the note in the field: one id until it saves (a failed one sent again is the same note)
  const nid = useRef(newNoteId())
  const at = useRef<HTMLDivElement>(null)
  useFieldMark(at, 'data-jam-addnote')
  const add = async (h: CmdHandle) => {
    const t = text.trim()
    const refs = storedRefs(files)
    if ((!t && !refs.length) || !onAdd) { h.noop('empty'); return }
    // a 409 names the files not stored on the board: those chips say "Upload again", the words and the rest stay
    const ok = await endOnOk(h, onAdd(t, nid.current, refs, (r) => { if (r.missing?.length) setFiles((f) => markMissing(f, r.missing)) }))
    if (ok) { setText(''); setFiles([]); nid.current = newNoteId() }
    // the field keeps the keyboard (it was off while it saved): ⏎ again sends it again, never the read-back's own keys
    requestAnimationFrame(() => requestAnimationFrame(() => at.current?.querySelector('textarea')?.focus()))
  }
  return (
    <div className="jm-added" data-jam-added="">
      {added.length > 0 && <>
        <div className="jm-added-rule"><span>Added after</span></div>
        <div className="jm-lines">{added.map((a, i) => (
          <div key={i} data-jam-added-note=""><span className="ts">{new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}</span><span className="g"><PencilSimpleIcon size={12} /></span>
            <span>{a.text && <span className="words">{a.text}</span>}<NoteFiles files={a.files} board={board} /></span></div>
        ))}</div>
      </>}
      {onAdd && (
        <div ref={at} className="jm-addnote" data-mv-drop=""
          onKeyDownCapture={(e) => {
            // Esc leaves the field as it did (its words cleared, the keyboard back to the read-back)
            if (e.key !== 'Escape' || (e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return
            e.preventDefault(); e.stopPropagation()
            fieldCmd('jam-field-discard', { via: 'key', in: 'shell', keys: keysOf(e), arg: 'note' }); setText(''); setFiles([]); (e.target as HTMLElement).blur?.()
          }}>
          <Composer place="readback" value={text} onChange={setText} files={files} onFiles={setFiles} board={fileBoard(board)} owner
            placeholder="Add a note…" sendLabel="Add note" sendCmd="jam-note-add" onSubmit={add} onCancel={() => setText('')} />
        </div>
      )}
    </div>
  )
}

/** The review pictures' shapes (width / height) by URL, learned as one loads in a review or ahead of it (preloadShots):
 *  a review opens at its pictures' width and layout, never the default first (Nic, 29 Oct: it collapsed, then grew). */
const shapes = new Map<string, number>()
const preloaded = new Set<string>()
/** A card's review pictures loaded ahead, each URL once - as the card is ready to review, before its review opens. */
export function preloadShots(urls: (string | undefined)[]) {
  for (const url of urls) {
    if (!url || preloaded.has(url)) continue
    preloaded.add(url)
    const im = new Image()
    im.onload = () => { if (im.naturalWidth > 0 && im.naturalHeight > 0) shapes.set(url, im.naturalWidth / im.naturalHeight) }
    im.src = url
  }
}

/** A picture, or the dashed "No picture" where a shot failed. */
export function Shot({ url, cap, alt, onSize, none = 'No picture', top, style }: { url?: string; cap?: ReactNode; alt?: string; onSize?: (w: number, h: number) => void
  /** what stands in for a missing picture (spec 41: "No before picture" on a frame that is not new) */
  none?: string
  /** the label at the picture's top-left (a phone pair) rather than its bottom-left */
  top?: boolean
  style?: CSSProperties }) {
  // a picture that cannot load (gone, refused) is "No picture" too - never a broken image
  const [failed, setFailed] = useState<string | null>(null)
  const ok = !!url && failed !== url
  return (
    <div className={`jm-shot${top ? ' top' : ''}`} style={style}>
      {ok ? <div className="pic"><img src={url} alt={alt ?? ''} draggable={false} onError={() => setFailed(url!)}
        onLoad={onSize ? (e) => onSize(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight) : undefined} /></div>
        : <div className="pic none"><ImagesSquareIcon size={13} />{none}</div>}
      {cap && <span className="cap">{cap}</span>}
    </div>
  )
}

/** "1 of 3" with its arrows - the walk's ends disable the arrow that has nowhere to go. */
const Walk = ({ of, onPrev, onNext }: { of?: [number, number]; onPrev?: () => void; onNext?: () => void }) => of ? (
  <>
    <span className="dim">{of[0]} of {of[1]}</span>
    <button className="jm-iconbtn" disabled={of[0] <= 1 || !onPrev} onClick={() => { cmd('jam-step', { ...CLICK, arg: 'prev' }); onPrev?.() }} aria-label="Previous"><ArrowLeftIcon size={13} /></button>
    <button className="jm-iconbtn" disabled={of[0] >= of[1] || !onNext} onClick={() => { cmd('jam-step', { ...CLICK, arg: 'next' }); onNext?.() }} aria-label="Next"><ArrowRightIcon size={13} /></button>
  </>
) : null

const Meta = ({ items }: { items: ReactNode[] }) => (
  <div className="meta">{items.map((m, i) => <span key={i} style={{ display: 'contents' }}>{i > 0 && <i />}<span>{m}</span></span>)}</div>
)

// ---- the read-back --------------------------------------------------------------------------------------

/**
 * A capture's detail (the read-back of a draft; read-only once confirmed). Head: its first words and
 * "1 of N". Then a line of meta (length, frames, points, pictures, notes, steps), the pictures large
 * (two to a row), and the merged timeline. Click the timeline to edit the words (a field; saved on blur
 * through `onEdit`). A draft's footer names the agent: Drop (esc), Keep (K), Add to queue (⏎). Read-only
 * shows Open thread instead.
 *
 * `edited` = your edit so far (the field opens on it; else on the words of `lines`); `editing` opens
 * the field from outside (it is also opened by a click); `follows` = the reviewed card's title for a
 * capture made during a review; `err` = a confirm that failed closed; `warn` = degraded content
 * ("words may be incomplete").
 */
export function ReadBack({ title, head, of, onPrev, onNext, meta, lines, pictures, edited, pending, editing, onEdit, onRetry, onConfirm, onKeep, onDrop, onResume, agent, follows, readOnly, locked, onOpenThread, added, onAddNote, autoNamed, err, warn, asks, board, style }: {
  title: string
  /** beside the title: the Review | Capture switch (a capture under review) */
  head?: ReactNode
  of?: [number, number]
  onPrev?: () => void
  onNext?: () => void
  meta: ReactNode[]
  lines: TimelineLine[]
  pictures: { id: string; url: string; caption: ReactNode }[]
  edited?: string
  /** words written that have not saved yet - they win over `edited` */
  pending?: string
  /** a failed capture: its Retry (with Drop beside it) in the read-only footer */
  onRetry?: (h: CmdHandle) => void
  editing?: boolean
  onEdit?: (text: string, h: CmdHandle) => void
  onConfirm?: (h: CmdHandle) => void
  onKeep?: (h: CmdHandle) => void
  onDrop?: (h: CmdHandle) => void
  /** ended too soon: recording goes on where it stopped (R) */
  onResume?: (h: CmdHandle) => void
  agent?: string | null
  follows?: string
  readOnly?: boolean
  /** the words cannot be edited for now (its Resume is starting) - the rest stays as it is */
  locked?: boolean
  onOpenThread?: (h: CmdHandle) => void
  /** notes written here after it ended - under a divider, as the timeline shows its own (0.42: with their files) */
  added?: { at: number; text: string; files?: FileRef[] }[]
  /** the capture card's board (0.42, plan D8): its notes' files are read from it and a note added here stores its files
   *  under it; absent, no + */
  board?: string
  /** the title came from Claude Haiku (jam.names): its tooltip says so, and where the words went */
  autoNamed?: boolean
  /** a note added from here (a draft): resolves whether it saved - `files` its stored chips, `onRefused` a refusal's
   *  answer for them (0.42) */
  onAddNote?: (text: string, id: string, files: FileRef[], onRefused: OnRefused) => Promise<boolean>
  err?: ReactNode
  warn?: ReactNode
  /** a capture whose run asks you something, opened here because its thread cannot show on this board: the question,
   *  and a field whose answer goes to its thread with @marver (an answer with a tag is what carries the work on) */
  asks?: { question: string; onAnswer(text: string, files: FileRef[], onRefused: OnRefused): Promise<boolean> }
  style?: CSSProperties
}) {
  const [open, setOpen] = useState(!!editing)
  useEffect(() => { if (editing) setOpen(true) }, [editing])
  // the words and the notes, in time order - what the capture says (server captureWords)
  const words = speechLines(lines.flatMap((l) => (l.kind === 'words' || l.kind === 'note' ? [{ kind: l.kind, text: unquote(l.text) }] : [])))
  const [text, setText] = useState(pending ?? edited ?? words)
  // the field follows the saved edit only while you are not writing and nothing newer waits to save
  // (`pending`): an older save's answer never overwrites newer words, and a failed one never loses them
  useEffect(() => { if (!open) setText(pending ?? edited ?? words) }, [edited, words, pending])
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (open) { const el = field.current; if (el) { el.focus(); el.setSelectionRange(el.value.length, el.value.length) } } }, [open])
  // compared with what is meant now - a pending save included: going back to the saved words while a
  // newer save is out is a save of its own, queued after it
  const lastSent = useRef<string | undefined>(undefined)
  const save = () => {
    setOpen(false)
    // blur: its words save (`jam-edit`), whatever took the focus
    if (text !== (lastSent.current ?? pending ?? edited ?? words)) { lastSent.current = text; onEdit?.(text, cmd('jam-edit', CLICK)) }
  }
  // once the saved edit is what was last sent, the intent is settled
  useEffect(() => { if (lastSent.current !== undefined && edited === lastSent.current && pending === undefined) lastSent.current = undefined }, [edited, pending])
  return (
    <div className="jm-panel jm-readback" data-jam-readback="" style={style}>
      <div className="top">
        <span className="jm-capglyph"><WaveformIcon size={14} /></span>
        <Tip side="bottom" label={<span className="jm-tip-title">{title}{autoNamed && <><br /><small>Named by Claude Haiku from its words, sent to Anthropic through Claude Code - <code>jam.names: false</code> turns it off</small></>}</span>} only={autoNamed ? undefined : cutShort}><h3>{title || 'Capture'}</h3></Tip>
        {head}
        <Walk of={of} onPrev={onPrev} onNext={onNext} />
      </div>
      <Meta items={meta} />
      <div className="jm-body">
        {asks && <AsksAnswer question={asks.question} onAnswer={asks.onAnswer} board={board ?? null} />}
        {follows && <div className="note-line info" data-jam-feedback-on=""><ArrowBendUpLeftIcon size={14} /><span>Feedback on <b style={{ color: 'var(--glass-ink)' }}>{follows}</b> - it goes with that run's before and after</span></div>}
        {err && <div className="note-line err"><WarningIcon size={14} /><span>{err}</span></div>}
        {warn && <div className="note-line warn"><WarningIcon size={14} /><span>{warn}</span></div>}
        {pictures.length > 0 && <div className="jm-thumbs">{pictures.map((p) => <Shot key={p.id} url={p.url} cap={p.caption} />)}</div>}
        {open && !readOnly && !locked ? (
          <textarea ref={field} className="jm-edit" value={text} rows={Math.min(10, Math.max(3, Math.ceil(text.length / 60)))}
            onChange={(e) => setText(e.target.value)} onBlur={save}
            onKeyDown={(e) => { e.stopPropagation(); if (e.key === 'Escape') { cmd('jam-field-discard', { via: 'key', in: 'shell', keys: keysOf(e), arg: 'words' }); setText(edited ?? words); setOpen(false) } }} />
        ) : (
          <div className={readOnly || locked ? undefined : 'jm-editable'} title={readOnly || locked ? undefined : 'Click to edit the words'} onClick={readOnly || locked ? undefined : () => setOpen(true)}>
            {edited !== undefined && !readOnly && <div className="jm-edited"><PencilSimpleIcon size={12} />Your edit</div>}
            <Lines lines={lines} board={board} />
          </div>
        )}
        {added?.length ? <AddedNotes added={added} board={board} /> : null}
      </div>
      {/* spec 41 (frame 33): "Add a note" at the bottom, above the rule and the footer */}
      {onAddNote && !readOnly && <AddedNotes added={[]} onAdd={locked ? undefined : onAddNote} board={board ?? null} />}
      <div className="rule" />
      <div className="actions">
        {readOnly ? (
          <><span className="sp" />{onOpenThread && <button className="jm-btn" onClick={() => onOpenThread(cmd('jam-thread', CLICK))}>Open thread</button>}
            {onRetry && <><button className="jm-btn ghost" data-jam-run-act="drop" onClick={() => onDrop?.(cmd('jam-drop', CLICK))}>Drop</button><button className="jm-btn primary" data-jam-run-act="retry" onClick={() => onRetry(cmd('jam-retry', CLICK))}>Retry</button></>}</>
        ) : (
          <>
            <span className="dim">{agent ? <>For <b style={{ color: 'var(--glass-ink-2)', fontWeight: 600 }}>{agent}</b></> : 'No agent yet - it waits in the queue'}</span>
            <span className="sp" />
            {/* spec 41: keys only in the tooltips (frame 33) */}
            {onResume && <Tip label="Resume" keys="R" delay={700}><button className="jm-btn ghost" onClick={() => onResume(cmd('jam-resume', CLICK))}>Resume</button></Tip>}
            <Tip label="Drop" keys="esc" delay={700}><button className="jm-btn ghost" onClick={() => onDrop?.(cmd('jam-drop', CLICK))}>Drop</button></Tip>
            <Tip label="Keep" keys="K" delay={700}><button className="jm-btn ghost" onClick={() => onKeep?.(cmd('jam-keep', CLICK))}>Keep</button></Tip>
            <Tip label="Add to queue" keys="⏎" delay={700}><button className="jm-btn primary" onClick={() => onConfirm?.(cmd('jam-confirm', CLICK))}>Add to queue</button></Tip>
          </>
        )}
      </div>
    </div>
  )
}

/** What a capture's run asked you, and your answer - for a thread this board cannot show (its frame is on no node
 *  here). Sent with @marver in its thread: the answer goes back to the agent, as a tagged reply does. The thread panel
 *  (spec 28 A4.6 #30) draws its own messages (no `question`) and says `tag` only when a Jam card is on the thread - a
 *  tag anywhere else would start a run nobody asked for, so the answer goes as typed. */
export function AsksAnswer({ question, onAnswer, tag = true, board = null }: { question?: string; onAnswer(text: string, files: FileRef[], onRefused: OnRefused): Promise<boolean>; tag?: boolean
  /** the thread's own board (0.42, plan D8): an answer's files are stored there; null takes none */
  board?: string | null }) {
  const [text, setText] = useState('')
  const [files, setFiles] = useState<ComposerFile[]>([])
  const send = async (h: CmdHandle) => {
    const refs = storedRefs(files)
    if (!text.trim() && !refs.length) { h.noop('empty'); return }
    const ok = await endOnOk(h, onAnswer(text.trim(), refs, (r) => { if (r.missing?.length) setFiles((f) => markMissing(f, r.missing)) }), 'send-failed')
    if (ok) { setText(''); setFiles([]) }
  }
  return (
    <div className="jm-asks" data-jam-asks="" data-mv-drop="" style={{ display: 'flex', flexDirection: 'column', gap: 7 }}>
      {question !== undefined && <div className="jm-reply">
        <Marver size={20} />
        <p>{question || 'It asks you something - see its thread.'}</p>
      </div>}
      {/* frame 36: the same composer, @marver first when a Jam card is on the thread */}
      <Composer place="answer" value={text} onChange={setText} files={files} onFiles={setFiles} board={fileBoard(board)} tag={tag} owner
        placeholder="Your answer" sendLabel="Send" sendCmd="jam-answer" onSubmit={send} onCancel={() => setText('')} />
    </div>
  )
}

// ---- the review (spec 41 section 3) -----------------------------------------------------------------------------

/** The verdicts' glyphs (frames 20-22): 16 px line icons at the shell's 1.5 stroke - Quick fix a bolt, Keep for later a
 *  clock, Approve all changes a double tick. Give feedback keeps Live Jam's dot. */
const vg = (d: ReactNode) => ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>
)
export const BoltGlyph = vg(<path d="M9.2 1.5 3.5 9h4.3l-1 5.5L12.5 7H8.2z" />)
export const ClockGlyph = vg(<><circle cx="8" cy="8" r="6.25" /><path d="M8 4.6V8l2.4 1.5" /></>)
export const ChecksGlyph = vg(<><path d="m1.2 8.6 3 3 6.3-6.6" /><path d="m8.2 11.3.3.3 6.3-6.6" /></>)
const DotsGlyph = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 256 256" fill="currentColor" aria-hidden><circle cx="60" cy="128" r="14" /><circle cx="128" cy="128" r="14" /><circle cx="196" cy="128" r="14" /></svg>
)
const Caret = ({ dir, size = 12 }: { dir: 'l' | 'r' | 'd'; size?: number }) => (
  <CaretIcon size={size} style={{ transform: dir === 'l' ? 'rotate(90deg)' : dir === 'r' ? 'rotate(-90deg)' : undefined }} />
)

/** A Quick fix's draft, by card - its words, its frame chips, its Target picks. It outlives the panel (a click elsewhere
 *  closes it) and Esc (spec 41: Esc keeps the draft); it goes when it is sent, or when its card leaves review. */
export interface MoreDraft { text: string; frames: string[]; picks: { frame: string; name: string; anchor?: string }[]
  /** 0.42: its files' chips (stored under the card's board), kept with the words */
  files?: ComposerFile[] }
const moreDrafts = new Map<string, MoreDraft>()
const emptyDraft = (): MoreDraft => ({ text: '', frames: [], picks: [] })
const draftOf = (id: string): MoreDraft => moreDrafts.get(id) ?? emptyDraft()
const putDraft = (id: string, d: MoreDraft) => { if (d.text || d.frames.length || d.picks.length || d.files?.length) moreDrafts.set(id, d); else moreDrafts.delete(id); workChanged() }
/** A card's Quick fix chips are kept with the comments' drafts (drafts.ts), under the card: in this page every chip (an
 *  upload that ends after the panel closed still lands there), on disk the stored ones under the card's board - so they
 *  outlive a reload as a comment's do. */
const QUICK = 'q:'
export const quickDraftKey = (card: string) => QUICK + card
export const clearMoreDraft = (id: string) => {
  moreDrafts.delete(id)
  forgetSent(readDraftFiles(quickDraftKey(id), null))
  writeDraftFiles(quickDraftKey(id), null, [])
  workChanged()
}
/** The drafts of cards no longer in review go (`inReview`: the ids still in review) - their kept chips too. */
export const dropMoreDrafts = (inReview: (id: string) => boolean) => {
  for (const id of [...moreDrafts.keys()]) if (!inReview(id)) clearMoreDraft(id)
  dropDraftFiles(QUICK, inReview)
}
export const moreDraftOf = (id: string): string => moreDrafts.get(id)?.text ?? ''
/** A card's Quick fix words (and, given, its chips - kept under `board`, as the card's composer keeps them). */
export const setMoreDraft = (id: string, t: string, files?: ComposerFile[], board?: string | null) => {
  putDraft(id, { ...draftOf(id), text: t })
  if (files) writeDraftFiles(quickDraftKey(id), board ?? null, files)
}
/** Quick fix work only this page holds: words, or chips (a files-only draft is work too - anything but a refusal). */
const quickWork = () => [...moreDrafts.values()].some((d) => !!d.text || !!d.files?.some((f) => f.state !== 'refused')) || draftFilesWork(QUICK)
// spec 28 A1.11: a page whose canvas came back reloads only once no words or files wait (a reload would drop them)
holdsReload(quickWork)
// and leaving the page asks first (spec 28 A2.9)
unsavedWhen('typing', quickWork)

/** A frame id as the card shows it: its last part. */
const frameLabel = (f: string) => f.split('/').pop() ?? f

type ShotIn = { frame: string; before?: string; after?: string; new?: boolean; same?: boolean }

/** The well's pictures, laid out the way that shows each one larger (bestLayout): stacked or side by side, labels on the
 *  pictures; a phone pair side by side, 32 px apart. Measured from the well, so the panel never resizes for them. */
function FrameWell({ page, view, onSize }: { page: FramePage; view: View; onSize: (url: string, w: number, h: number) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<Size>({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => { const r = el.getBoundingClientRect(); setBox((b) => (Math.abs(b.w - r.width) < 0.5 && Math.abs(b.h - r.height) < 0.5 ? b : { w: r.width, h: r.height })) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const name = frameLabel(page.frame)
  // a frame the run made has nothing before it: its After alone
  const v: View = page.new ? 'after' : view
  const items = [
    ...(v !== 'after' ? [{ key: 'b', url: page.before, cap: 'Before', none: page.noBefore ? 'No before picture' : 'No picture', alt: `${name} before` }] : []),
    ...(v !== 'before' ? [{ key: 'a', url: page.after, cap: page.new ? '' : 'After', none: 'No picture', alt: `${name} ${page.new ? 'new' : 'after'}` }] : []),
  ]
  const known = items.map((i) => (i.url ? shapes.get(i.url) : undefined))
  const fallback = known.find((a) => !!a) ?? 1.6
  const pics = known.map((a) => ({ w: a ?? fallback, h: 1 }))
  const stage = { w: Math.max(0, box.w - 20), h: Math.max(0, box.h - 20) }
  let lay = bestLayout(stage, pics, GAP.well)
  if (items.length === 2 && lay.dir === 'row') { const wide = bestLayout(stage, pics, 32); if (wide.dir === 'row') lay = wide }
  const pair = items.length === 2 ? (lay.dir === 'row' ? 'side' : 'stack') : 'one'
  return (
    <div ref={ref} className={`jm-big jm-rv-well${items.length === 2 ? ` pair ${pair}` : ''}`} data-jam-pair={pair} style={{ flexDirection: lay.dir, gap: lay.gap }}>
      {box.w > 0 && items.map((it, i) => {
        const b = lay.boxes[i] ?? { w: 0, h: 0 }
        return <Shot key={`${it.key}-${it.url ?? 'none'}`} url={it.url} cap={it.cap || undefined} alt={it.alt} none={it.none} top={pair === 'side'}
          style={{ width: Math.floor(b.w), height: Math.floor(b.h) }} onSize={it.url ? (w, h) => onSize(it.url!, w, h) : undefined} />
      })}
    </div>
  )
}

/** A frame in a grid (page 0's overview, the name popover): its After, its name, New. Under 130 px New sits on the
 *  picture's corner, so the name keeps the whole width. */
function Thumb({ page, w, on, seen, onClick }: { page: FramePage; w: number; on?: boolean; seen?: boolean; onClick(): void }) {
  const small = w < 130
  const tag = page.new && <span className="jm-newtag">New</span>
  return (
    <button className={`jm-rv-thumb${on ? ' on' : ''}${small ? ' sm' : ''}`} style={{ width: w }} data-jam-thumb={page.frame} onClick={onClick}>
      <span className="pic" style={{ height: Math.round(w * 0.625) }}>
        {page.after ? <img src={page.after} alt="" draggable={false} /> : <span className="none"><ImagesSquareIcon size={12} /></span>}
        {small && tag}
        {seen && <span className="tick"><CheckIcon size={9} /></span>}
      </span>
      <span className="nm"><span>{frameLabel(page.frame)}</span>{!small && tag}</span>
    </button>
  )
}

/** The size a grid's thumbnails take: as large as `room` allows for `n` in `cols` columns (16:10 pictures, a 22 px name
 *  line under each, the gaps of the grid). */
function thumbWidth(room: Size, n: number, cols: number, gaps = { x: 12, y: 14 }): number {
  const rows = Math.max(1, Math.ceil(n / cols))
  const byW = (room.w - gaps.x * (cols - 1)) / cols
  const byH = ((room.h - gaps.y * (rows - 1)) / rows - 22) / 0.625
  // a short well never draws them tiny: past 64 px wide they scroll in it
  return Math.floor(Math.max(Math.min(64, byW), Math.min(byW, byH)))
}

/** Page 0's overview: the changed frames in the well's black, 3 across (2 in a narrow panel), as large as it allows. */
function Overview({ pages, cols, seen, onOpen }: { pages: FramePage[]; cols: number; seen: string[]; onOpen(i: number): void }) {
  const ref = useRef<HTMLDivElement>(null)
  const [box, setBox] = useState<Size>({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const measure = () => { const r = el.getBoundingClientRect(); setBox({ w: r.width - 20, h: r.height - 20 }) }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  const w = thumbWidth(box, pages.length, cols)
  return (
    <div ref={ref} className="jm-big jm-rv-well ov" data-jam-overview="">
      {box.w > 0 && <div className="jm-rv-grid" style={{ gridTemplateColumns: `repeat(${cols}, ${w}px)` }}>
        {pages.map((p, i) => <Thumb key={p.frame} page={p} w={w} seen={seen.includes(p.frame)} onClick={() => onOpen(i + 1)} />)}
      </div>}
    </div>
  )
}

/**
 * A run's review (spec 41 section 3, frames 20, 20b, 21, 22, 29c, 34): 560 px and full height on every page. The head -
 * the blue dot, the title, the review stepper ‹ 3 of 5 ›, ⋯ and ×. Then the page: page 0 (the answer and the changed
 * frames' overview) when 2 or more frames changed, else the reply over the one frame; the 32 px bar (the frame stepper with
 * its name popover, Both / Before / After, expand) and the black well. On page 0 the bar sits between the answer and the
 * overview: the stepper reads "Overview · N frames" (‹ off, › the first frame), no Both / Before / After, expand. Under a rule, the one verdict row -
 * Give feedback · Quick fix | Keep for later · Approve all changes, keys only in their tooltips - or, in Quick fix, its
 * composer: frame chips, the words, Send.
 *
 * Presentational: each choice is a callback. `onDecide` is the shell's decideAndNext (it names the command); the legacy
 * `onGood` / `onLater` / `onMore` / `active` / `onTab` props keep 0.40's gallery scene drawing.
 */
export function ReviewDetail(p: {
  title: string
  of?: [number, number]
  onPrev?: () => void
  onNext?: () => void
  reply: ReactNode
  /** `same`: a shot the run did not change (no page); `new`: a frame the run made */
  shots: ShotIn[]
  /** "by Claude Code · 0:47" - the run's agent and working time (card.ran); absent: left out */
  by?: string
  page?: number
  /** `thumb`: a frame picked from page 0's grid or the name popover (jam-frame-tab), else a step (jam-page) */
  onPage?(i: number, o: CmdOpts, thumb?: boolean): void
  view: View
  onFlip(view: View): void
  more?: boolean
  onMoreOpen(open: boolean): void
  onDecide?(verdict: 'good' | 'later' | 'more', o: CmdOpts, more?: { text: string; frames?: string[]; files?: FileRef[]; onRefused?: OnRefused; handle?: CmdHandle }): void
  /** where a Quick fix stores its files (0.42, plan D8: the card's board); null - a session record's - takes none */
  fileBoard?: string | null
  /** a decision of this review is in flight: the verdicts are off */
  busy?: boolean
  /** Give feedback (absent on a session record) */
  onFeedback?(o: CmdOpts): void
  onFocus?(o: CmdOpts): void
  onShowCapture?(o: CmdOpts): void
  onThread?(o: CmdOpts): void
  menu?: boolean
  onMenu?(on: boolean, o: CmdOpts): void
  pop?: boolean
  onPop?(on: boolean, o: CmdOpts): void
  /** frames whose page was shown (the popover's ticks) */
  seen?: string[]
  onClose?(o: CmdOpts): void
  /** whether a frame is on the canvas now */
  onCanvas?(frame: string): boolean
  /** the run's frames (the card's and its changed shots'): the only frames a Quick fix chip may name */
  runFrames?: string[]
  /** who a Quick fix goes back to: "Back to Claude Code, first in line" */
  agent?: string
  /** the card the Quick fix draft belongs to (kept across the panel closing) */
  draftKey?: string
  style?: CSSProperties
  // ---- 0.40 (the old gallery scene) -----
  head?: ReactNode; frames?: string[]; active?: number; onTab?(i: number): void; onFit?(width: number | undefined): void
  alsoChanged?: string[]; when?: string
  onMore?(text: string, h: CmdHandle): void; onGood?(h: CmdHandle): void; onLater?(h: CmdHandle): void; onOpenThread?: (h: CmdHandle) => void
}) {
  const pages = pagesOf({ shots: p.shots }, p.shots, p.onCanvas)
  const frames = pages.filter((x): x is FramePage => x !== 'answer')
  const answer = pages[0] === 'answer'
  const at = Math.min(Math.max(0, p.page ?? p.active ?? 0), Math.max(0, pages.length - 1))
  const cur = pages[at]
  const frame = cur && cur !== 'answer' ? cur : undefined
  // page 0, the overview (2 or more changed frames)
  const ov = answer && at === 0
  const fi = frame ? frames.indexOf(frame) : -1
  const seen = p.seen ?? []
  const goPage = (i: number, o: CmdOpts, thumb = false) => { if (p.onPage) p.onPage(i, o, thumb); else { const h = cmd(thumb ? 'jam-frame-tab' : 'jam-page', o); p.onTab?.(i); endAfterFrames(h) } }
  const decide = (v: 'good' | 'later', o: CmdOpts) => {
    if (p.busy) return
    if (p.onDecide) p.onDecide(v, o)
    else if (v === 'good') p.onGood?.(cmd('jam-good', o)); else p.onLater?.(cmd('jam-later', o))
  }
  // the panel's width decides the compact verdict row and the 2-column overview (under 480 px)
  const root = useRef<HTMLDivElement>(null)
  const narrow = useNarrow(root)
  // the pictures' shapes, as they load (a preloaded one is known already)
  const [, setShapeTick] = useState(0)
  const sized = (url: string, w: number, h: number) => { if (w > 0 && h > 0 && shapes.get(url) !== w / h) { shapes.set(url, w / h); setShapeTick((n) => n + 1) } }
  // one changed frame: the reply clamped to 2 lines, "more" unclamps it in place
  const [long, setLong] = useState(false)
  const bar = useRef<HTMLDivElement>(null)
  // the popover sits 6 px under the bar, as wide as it, read after layout: the bar is lower on the overview (under the
  // answer) than on a frame page, and the popover's height is the room left under it - never more, even when that is
  // little (a short window): it scrolls inside, so its last row stays reachable (Codex r1)
  const [popAt, setPopAt] = useState<{ top: number; left: number; width: number; max: number } | null>(null)
  useLayoutEffect(() => {
    if (!p.pop) { if (popAt) setPopAt(null); return }
    const b = bar.current
    const box = b?.offsetParent as HTMLElement | null
    if (!b || !box) return
    const top = b.offsetTop + 32 + 6
    const next = { top, left: b.offsetLeft, width: b.offsetWidth, max: Math.max(0, box.clientHeight - top - 16) }
    if (!popAt || popAt.top !== next.top || popAt.left !== next.left || popAt.width !== next.width || popAt.max !== next.max) setPopAt(next)
  })
  // the panel resized under an open popover (no render of its own): measure again
  const [, setPopTick] = useState(0)
  useEffect(() => {
    const box = bar.current?.offsetParent
    if (!p.pop || !box) return
    const ro = new ResizeObserver(() => setPopTick((n) => n + 1))
    ro.observe(box)
    return () => ro.disconnect()
  }, [p.pop])
  // the popover closes on a click outside it and its label
  useEffect(() => {
    if (!p.pop) return
    const down = (e: PointerEvent) => { const t = e.target as HTMLElement; if (!t.closest('.jm-rv-pop, .jm-rv-step .lb')) p.onPop?.(false, CLICK) }
    window.addEventListener('pointerdown', down, true)
    return () => window.removeEventListener('pointerdown', down, true)
  }, [p.pop])
  useEffect(() => {
    if (!p.menu) return
    const down = (e: PointerEvent) => { const t = e.target as HTMLElement; if (!t.closest('.jm-rv-menu, [data-jam-menu-btn]')) p.onMenu?.(false, CLICK) }
    window.addEventListener('pointerdown', down, true)
    return () => window.removeEventListener('pointerdown', down, true)
  }, [p.menu])

  // ---- Quick fix: the composer, its words and chips kept per card ----
  const key = p.draftKey
  const [draft, setDraftState] = useState<MoreDraft>(() => (key ? draftOf(key) : emptyDraft()))
  // every change builds on the latest draft (the map, or the last one set) - never on a render's copy: a chip added as the
  // composer opens and the first letters typed at once both stay
  const latest = useRef(draft)
  const update = (f: (d: MoreDraft) => MoreDraft) => { const d = f(key ? draftOf(key) : latest.current); latest.current = d; setDraftState(d); if (key) putDraft(key, d) }
  // its chips: a card's are kept under the card (drafts.ts, beside a comment's); a keyless panel's in its own draft
  const qBoard = fileBoard(p.fileBoard)
  const [kept, setKept] = useDraftFiles(key ? quickDraftKey(key) : '', key ? qBoard : null)
  const qFiles = key ? kept : (draft.files ?? [])
  const setQFiles = (next: ComposerFile[] | ((cur: ComposerFile[]) => ComposerFile[])) => {
    if (key) setKept(next)
    else update((d) => ({ ...d, files: typeof next === 'function' ? next(d.files ?? []) : next }))
  }
  const fixAt = useRef<HTMLDivElement>(null)
  const allowed = (f: string) => !p.runFrames || p.runFrames.includes(f)
  // open, or stepped to another frame while open: the frame on screen joins the chips
  useEffect(() => {
    if (!p.more) return
    fixAt.current?.querySelector('textarea')?.focus()
    if (frame && allowed(frame.frame)) { const f = frame.frame; update((d) => (d.frames.includes(f) ? d : { ...d, frames: [...d.frames, f] })) }
  }, [p.more, frame?.frame])
  // the composer's ⏎ or Send (it named jam-more-send): words, files or both (0.42) - a refusal's `missing` marks chips
  const send = async (h: CmdHandle) => {
    const draft = key ? draftOf(key) : latest.current
    const text = draft.text.trim()
    const files = storedRefs(key ? readDraftFiles(quickDraftKey(key), qBoard) : draft.files)
    if ((!text && !files.length) || p.busy) { h.noop(p.busy ? 'busy' : 'empty'); return }
    const frames = [...new Set([...draft.frames, ...draft.picks.map((x) => x.frame)])].filter(allowed)
    // picks go in the words as "on <frame id> · <element>" with the Target's anchor; the frames' own lines are the server's
    const words = [text, ...draft.picks.map((x) => `on ${x.frame} · ${x.name}${x.anchor ? ` (${x.anchor})` : ''}`)].filter(Boolean).join('\n')
    const onRefused: OnRefused = (r) => { if (r.missing?.length) setQFiles((cur) => markMissing(cur, r.missing)) }
    if (p.onDecide) p.onDecide('more', CLICK, { text: words, frames, ...(files.length ? { files } : {}), onRefused, handle: h })
    else p.onMore?.(words, h)
  }
  // the keys the Quick fix had before it was the composer: Esc closes it (its draft kept), ⌥← ⌥→ step frames at an edge
  const fieldKeys = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.nativeEvent as unknown as { isComposing?: boolean }).isComposing || !(e.target instanceof HTMLTextAreaElement)) return
    const o: CmdOpts = { via: 'key', in: 'shell', keys: keysOf(e) }
    if (e.key === 'Escape') {
      // the composer closes; its words and chips stay for the next Quick fix on this card (spec 41)
      e.preventDefault(); e.stopPropagation(); sync2(fieldCmd('jam-field-discard', { ...o, arg: 'more' }), () => p.onMoreOpen(false))
    } else if (e.altKey && (e.key === 'ArrowLeft' || e.key === 'ArrowRight') && frames.length > 1) {
      // ⌥← ⌥→ step frames only with the caret at the start or the end of the words; elsewhere they move by word
      const t = e.target
      const edge = t.selectionStart === t.selectionEnd && (t.selectionStart === 0 || t.selectionStart === t.value.length)
      if (!edge) return
      e.preventDefault(); e.stopPropagation()
      const to = at + (e.key === 'ArrowLeft' ? -1 : 1)
      if (to >= (answer ? 1 : 0) && to < pages.length) goPage(to, o)
    }
  }
  const view: View = p.more ? 'after' : p.view

  const stepTip = (label: string, k: string) => ({ label, keys: k, delay: 700 })
  return (
    <div ref={root} className={`jm-panel jm-review jm-rv${narrow ? ' narrow' : ''}`} data-jam-review="" tabIndex={-1} style={p.style}>
      <div className="top">
        <JamStateIcon state="review" />
        <Tip side="bottom" label={<span className="jm-tip-title">{p.title}</span>} only={cutShort}><h3>{p.title}</h3></Tip>
        {p.head}
        {p.of && (
          <span className="jm-rv-step count" data-jam-reviews="">
            <Tip {...stepTip('Previous review', '←')}><button className={`ar${p.of[0] <= 1 || !p.onPrev ? ' off' : ''}`} aria-label="Previous review" disabled={p.of[0] <= 1 || !p.onPrev}
              onClick={() => { cmd('jam-step', { ...CLICK, arg: 'prev' }); p.onPrev?.() }}><Caret dir="l" /></button></Tip>
            <span className="lb">{p.of[0]} of {p.of[1]}</span>
            <Tip {...stepTip('Next review', '→')}><button className={`ar${p.of[0] >= p.of[1] || !p.onNext ? ' off' : ''}`} aria-label="Next review" disabled={p.of[0] >= p.of[1] || !p.onNext}
              onClick={() => { cmd('jam-step', { ...CLICK, arg: 'next' }); p.onNext?.() }}><Caret dir="r" /></button></Tip>
          </span>
        )}
        <i className="jm-hdiv" />
        {p.onMenu && <button className={`jm-rib${p.menu ? ' on' : ''}`} data-jam-menu-btn="" aria-label="More" aria-expanded={!!p.menu} onClick={() => p.onMenu!(!p.menu, CLICK)}><DotsGlyph size={18} /></button>}
        {p.onClose && <Tip label="Close"><button className="jm-rib" aria-label="Close" onClick={() => p.onClose!(CLICK)}><XIcon size={13} /></button></Tip>}
      </div>
      {p.menu && (
        <div className="sh-menu jm-rv-menu" role="menu" data-jam-menu="">
          {p.onShowCapture && <button role="menuitem" onClick={() => { p.onShowCapture!(CLICK); p.onMenu?.(false, CLICK) }}><WaveformIcon size={14} /><span>Show capture</span></button>}
          {p.onThread && <button role="menuitem" onClick={() => { p.onThread!(CLICK); p.onMenu?.(false, CLICK) }}><CommentIcon size={14} /><span>Open thread</span></button>}
          {(p.onFeedback || p.onFocus) && <i className="jm-rv-menu-div" />}
          {p.onFeedback && <button role="menuitem" onClick={() => { p.onMenu?.(false, CLICK); p.onFeedback!(CLICK) }}><i className="jm-rv-rec" /><span>Feedback capture</span><kbd>S</kbd></button>}
          {p.onFocus && <button role="menuitem" onClick={() => { p.onMenu?.(false, CLICK); p.onFocus!(CLICK) }}><FrameCornersIcon size={14} /><span>Focus review</span><kbd>F</kbd></button>}
        </div>
      )}

      {/* the words: page 0's reply in full, one frame's two lines, no frame's whole reply - at most 40 % of the panel */}
      {ov || !frames.length ? (
        <div className="jm-rv-words jm-reply jm-rv-answer" data-jam-answer="">
          <Marver size={22} />
          <p>{p.reply}{p.by && <span className="who">{p.by}</span>}</p>
        </div>
      ) : frames.length === 1 ? (
        <div className={`jm-rv-words jm-reply jm-rv-short${long ? ' long' : ''}`}>
          <Marver size={22} />
          <div className="txt">
            <p>{p.reply}{long && p.by && <span className="who">{p.by}</span>}</p>
            {!long && <button className="more" onClick={() => setLong(true)}>more</button>}
          </div>
        </div>
      ) : null}

      {/* the 32 px bar: on a frame page, and on page 0 between the answer and the overview (the stepper reads Overview,
          N frames; ‹ off; no Both / Before / After there - expand opens focus review on page 0) */}
      {(frame || ov) && (
        <>
          <div ref={bar} className="jm-fbar jm-rv-bar" data-jam-bar={ov ? 'overview' : 'frame'}>
            {frames.length > 1 ? (
              <span className="jm-rv-step">
                <Tip {...stepTip('Previous frame', '⌥←')}><button className={`ar${at <= 0 ? ' off' : ''}`} aria-label="Previous frame" disabled={at <= 0} onClick={() => goPage(at - 1, CLICK)}><Caret dir="l" /></button></Tip>
                <button className={`lb${p.pop ? ' on' : ''}`} data-jam-frame-name="" aria-expanded={!!p.pop} onClick={() => p.onPop?.(!p.pop, CLICK)}>
                  {frame ? <>
                    <span className="nm">{frameLabel(frame.frame)}</span>{frame.new && <span className="jm-newtag" data-jam-new="">New</span>}
                    {frame.gone && <span className="gone">Not on the canvas now</span>}
                  </> : <span className="nm">Overview</span>}
                  <span className="of">{frame ? `${fi + 1}/${frames.length}` : `${frames.length} frames`}</span><span className="cr"><Caret dir="d" size={10} /></span>
                </button>
                <Tip {...stepTip('Next frame', '⌥→')}><button className={`ar${at >= pages.length - 1 ? ' off' : ''}`} aria-label="Next frame" disabled={at >= pages.length - 1} onClick={() => goPage(at + 1, CLICK)}><Caret dir="r" /></button></Tip>
              </span>
            ) : frame && (
              <span className="jm-rv-step one"><span className="lb"><span className="nm">{frameLabel(frame.frame)}</span>{frame.new && <span className="jm-newtag" data-jam-new="">New</span>}{frame.gone && <span className="gone">Not on the canvas now</span>}</span></span>
            )}
            <span className="sp" />
            {frame && <Tip label="Both / Before / After" keys="B" delay={700}>
              <div className={`jm-ftabs${frame.new || p.more ? ' off' : ''}`} data-jam-flip="" aria-disabled={frame.new || p.more || undefined}>{(['both', 'before', 'after'] as const).map((v) => (
                <button key={v} className={v === view ? 'on' : undefined} aria-pressed={v === view} tabIndex={frame.new || p.more ? -1 : 0}
                  onClick={() => { if (frame.new || p.more) return; const h = cmd('jam-before-after', { ...CLICK, arg: v }); p.onFlip(v); endAfterFrames(h) }}>{v === 'both' ? 'Both' : v === 'before' ? 'Before' : 'After'}</button>
              ))}</div>
            </Tip>}
            {p.onFocus && <Tip label="Focus review" keys="F" delay={700}><button className="jm-rv-expand" aria-label="Focus review" onClick={() => p.onFocus!(CLICK)}><FrameCornersIcon size={15} /></button></Tip>}
          </div>
          {p.pop && popAt && frames.length > 1 && (
            <div className="jm-rv-pop" data-jam-pop="" style={{ top: popAt.top, left: popAt.left, width: popAt.width, maxHeight: popAt.max }}>
              <div className="jm-rv-grid" style={{ gridTemplateColumns: `repeat(4, ${Math.floor((popAt.width - 40 - 36) / 4)}px)` }}>
                {frames.map((f, i) => <Thumb key={f.frame} page={f} w={Math.floor((popAt.width - 40 - 36) / 4)} on={i === fi} seen={seen.includes(f.frame)}
                  onClick={() => { goPage(answer ? i + 1 : i, CLICK, true); p.onPop?.(false, CLICK) }} />)}
              </div>
            </div>
          )}
          {ov && <Overview pages={frames} cols={narrow ? 2 : 3} seen={seen} onOpen={(i) => goPage(i, CLICK, true)} />}
          {frame && <FrameWell key={frame.frame} page={frame} view={view} onSize={sized} />}
        </>
      )}
      {!frames.length && <span className="jm-rv-fill" />}

      <div className="rule" />
      {p.more ? (
        <div className="jm-rv-fix" data-jam-quickfix="">
          <div className="jm-more">
            {(draft.frames.length > 0 || draft.picks.length > 0) && (
              <div className="chips">
                {draft.frames.map((f) => (
                  <span key={f} className="jm-rv-chip" data-jam-chip={f}><FrameRectIcon size={11} />on {frameLabel(f)}
                    <button aria-label={`Remove ${frameLabel(f)}`} onClick={() => update((d) => ({ ...d, frames: d.frames.filter((x) => x !== f) }))}><XIcon size={9} /></button></span>
                ))}
                {draft.picks.map((x, i) => (
                  <span key={`${x.frame}-${i}`} className="jm-rv-chip pick"><CursorClickIcon size={11} />{x.name}
                    <button aria-label={`Remove ${x.name}`} onClick={() => update((d) => ({ ...d, picks: d.picks.filter((_, j) => j !== i) }))}><XIcon size={9} /></button></span>
                ))}
              </div>
            )}
            {/* frame 34: the composer - @marver first, a pasted file a compact chip; where it goes is Send's name */}
            <div ref={fixAt} className="row" onKeyDownCapture={fieldKeys}>
              <Composer place="quick" value={draft.text} onChange={(text) => update((d) => ({ ...d, text }))} files={qFiles}
                onFiles={setQFiles} board={qBoard} draftKey={key ? quickDraftKey(key) : undefined} tag owner disabled={p.busy}
                placeholder="What should change?" sendLabel={`Back to ${p.agent ?? 'the agent'}, first in line`} sendCmd="jam-more-send"
                onSubmit={send} onCancel={() => p.onMoreOpen(false)} />
            </div>
          </div>
        </div>
      ) : (
        <div className="jm-rv-verdicts" data-jam-verdicts="" aria-busy={p.busy || undefined}>
          {p.onFeedback && <Tip label="Give feedback" keys="S" delay={700}>
            <button className="jm-btn jm-rv-give" data-verdict="feedback" disabled={p.busy} onClick={() => p.onFeedback!(CLICK)}><i className="jm-rv-rec" />Give feedback</button></Tip>}
          <Tip label="Quick fix" keys="⇧⏎" delay={700}>
            <button className="jm-btn ghost" data-verdict="quick" aria-label="Quick fix" disabled={p.busy} onClick={() => { const h = cmd('jam-more', CLICK); p.onMoreOpen(true); endAfterFrames(h) }}><BoltGlyph />{!narrow && 'Quick fix'}</button></Tip>
          <span className="sp" />
          <Tip label="Keep for later" keys="→" delay={700}>
            <button className="jm-btn ghost" data-verdict="later" aria-label="Keep for later" disabled={p.busy} onClick={() => decide('later', CLICK)}><ClockGlyph />{!narrow && 'Keep for later'}</button></Tip>
          <Tip label="Approve all changes" keys="⏎" delay={700}>
            <button className="jm-btn ghost" data-verdict="good" aria-label="Approve all changes" disabled={p.busy} onClick={() => decide('good', CLICK)}><ChecksGlyph />{!narrow && 'Approve all changes'}</button></Tip>
        </div>
      )}
    </div>
  )
}

/** A review panel under 480 px wide (the review card, a session record): its verdict row shows the glyphs only, each
 *  button keeping its name as its accessible label and in its tooltip. Follows the panel as it resizes. */
export function useNarrow(root: { current: HTMLElement | null }): boolean {
  const [width, setWidth] = useState(560)
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    const on = () => setWidth(el.getBoundingClientRect().width)
    on()
    const ro = new ResizeObserver(on)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return width < 480
}

/** A command whose effect is state set now: it ends two frames on. */
const sync2 = (h: CmdHandle, change: () => void) => { change(); endAfterFrames(h) }

// ---- the folded head (spec 41 section 5) ----------------------------------------------------------------------

/**
 * The review folded to its head (frames 27, 28): what you are reviewing while you look at the canvas - "Reviewing <run> ·
 * N changed frames", Capture feedback (S), Back to review (F), ×. Recording feedback it tightens to one line: the live
 * dot, "Recording feedback on <run>", × (drops the capture). `pending`: Give feedback is starting - Capture feedback is
 * off until the capture records. No Capture feedback on a session record (`onCapture` absent).
 */
export function FoldedHead({ title, sub, recording, pending, onCapture, onBack, onClose }: {
  title: string; sub?: string; recording?: boolean; pending?: boolean
  onCapture?(o: CmdOpts): void; onBack(o: CmdOpts): void; onClose(o: CmdOpts): void
}) {
  return (
    <div className={`jm-panel jm-review jm-head${recording ? ' live' : ''}`} data-jam-review="" data-jam-head={recording ? 'recording' : 'folded'} tabIndex={-1}>
      {recording ? (
        <div className="top">
          <span className="jm-fold live"><i className="jm-live-dot" />Recording feedback on <b>{title}</b></span>
          <i className="jm-hdiv" />
          <Tip label="Stop and drop" keys="esc" delay={700}><button className="jm-rib" aria-label="Stop and drop" onClick={() => onClose(CLICK)}><XIcon size={13} /></button></Tip>
        </div>
      ) : (
        <div className="top">
          <JamStateIcon state="review" />
          <span className="jm-fold">Reviewing <b>{title}</b>{sub ? <> · {sub}</> : null}</span>
          {onCapture && <Tip label="Capture feedback" keys="S" delay={700}><button className="jm-fbtn" data-jam-head-act="capture" disabled={pending} onClick={() => onCapture(CLICK)}><i className="jm-rv-rec" />Capture feedback</button></Tip>}
          <Tip label="Back to review" keys="F" delay={700}><button className="jm-fbtn" data-jam-head-act="back" onClick={() => onBack(CLICK)}>Back to review</button></Tip>
          <i className="jm-hdiv" />
          <Tip label="Close the review"><button className="jm-rib" aria-label="Close the review" onClick={() => onClose(CLICK)}><XIcon size={13} /></button></Tip>
        </div>
      )}
    </div>
  )
}

// ---- notes --------------------------------------------------------------------------------------------

/**
 * The notes card (v9): opened by the capture tile's Note button (or N), floating one lane up over the
 * tile (the shell positions it with `style`). The notes added so far, each with its time in the
 * capture, then a field for the next one. ⏎ calls `onAdd` (the shell adds the note step at that
 * moment and clears `draft`); esc calls `onClose`. The field swallows its keys so no Jam key fires
 * while you type (E, S, L and I type letters). The capture keeps recording throughout.
 */
export function NotesCard({ notes, draft, onDraft, files, onFiles, board, onAdd, onClose, style }: {
  notes: { t: string; text: string; files?: FileRef[] }[]
  draft: string
  onDraft(text: string): void
  /** 0.42 (frame 32): the note's chips - kept with its words in the capture's state - stored under the capture's board */
  files?: ComposerFile[]
  onFiles?(files: ComposerFile[]): void
  board?: string | null
  onAdd(): void
  onClose(): void
  style?: CSSProperties
}) {
  const at = useRef<HTMLDivElement>(null)
  useFieldMark(at, 'data-jam-notefield')
  return (
    <div className="jm-panel jm-notes" data-jam-notes="" data-mv-drop="" style={style}>
      <div className="top"><PencilSimpleIcon size={14} style={{ color: 'var(--glass-ink-3)' }} /><h3>Notes</h3><span className="dim">in the timeline</span></div>
      {notes.length > 0 && <div className="jm-notelist">{notes.map((n, i) => <div key={i}><span className="ts">{n.t}</span><span className="jm-note-w">{n.text && <span>{n.text}</span>}<NoteFiles files={n.files} board={board} /></span></div>)}</div>}
      {/* the keys live in the field's tooltip (spec 41: the "⏎ add · esc close" footer went) */}
      {/* on a wrapper: the hover shows it, never the field's own focus (it would sit over the words while you type) */}
      <Tip label={<b>Add the note</b>} keys="⏎ · esc closes" delay={700}>
      <div ref={at} className="jm-notefield-at" onKeyDownCapture={(e) => {
        // Esc closes the card whatever the field holds (its words and chips stay until the capture ends)
        if (e.key !== 'Escape' || (e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return
        e.preventDefault(); e.stopPropagation(); fieldCmd('jam-notes-close', { via: 'key', in: 'shell', keys: keysOf(e) }); onClose()
      }}>
        {/* frame 32: the same composer - teal while a capture records; ⏎ adds the note step in this turn */}
        <Composer place="note" value={draft} onChange={onDraft} files={files ?? []} onFiles={onFiles} board={fileBoard(board)} accent="teal" owner autoFocus
          placeholder="Write a note…" sendLabel="Add the note" sendCmd="jam-capture-note" onSubmit={(h) => { onAdd(); h.done() }} onCancel={onClose} />
      </div>
      </Tip>
    </div>
  )
}

/** The voice level's bars (spec 41 section 2): four bars whose heights follow `data-voice` (0-3), written by the voice
 *  level itself (jam-voice.ts `setVoiceLevel`) - read here when they mount and when the page shows again. */
export function VoiceBars() {
  const ref = useRef<HTMLSpanElement>(null)
  useLayoutEffect(() => {
    paintVoice(ref.current)
    watchVoicePage()
    const show = () => { if (document.visibilityState === 'visible') paintVoice(ref.current) }
    document.addEventListener('visibilitychange', show)
    return () => document.removeEventListener('visibilitychange', show)
  }, [])
  return <span ref={ref} className="jm-bars" aria-hidden="true"><i /><i /><i /><i /></span>
}

/** The words, streaming above the capture tile (spec 27 Part 4): the earlier ones dim, the newest in ink;
 *  a dropped phrase reads "[words lost]". Spec 41: as wide as its words, never wider than its box (the shell gives it the
 *  recording tile's width); one rendered line is a full pill (`one`), more lines keep 24 px ends - measured from the
 *  words' rendered height, never guessed. */
export function Caption({ old, live, style }: { old?: string; live?: string; style?: CSSProperties }) {
  const words = useRef<HTMLSpanElement>(null)
  const [one, setOne] = useState(true)
  useLayoutEffect(() => {
    const el = words.current
    if (!el) return
    const check = () => {
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 19
      const next = el.getBoundingClientRect().height < lh * 1.5
      setOne((o) => (o === next ? o : next))
    }
    check()
    const ro = new ResizeObserver(check)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return (
    <div className={`jm-caption${one ? ' one' : ''}`} data-jam-caption="" data-lines={one ? '1' : 'more'} style={style}>
      <VoiceBars />
      <span ref={words}>{old && <span className="old">{old} </span>}{live}</span>
    </div>
  )
}

/** The microphone question's choices (the fixed name, spec 30): the callback ends the command when the consent or the
 *  download state changed. */
const voiceChoice = (arg: 'use-mic' | 'download' | 'try-again' | 'not-now' | 'typed-only') => cmd('jam-voice', { ...CLICK, arg })

/** The one question words need (first `S` on a canvas), then the model's download if it is missing:
 *  a header that says what is happening, a line on why, then what the model is (trial 3: "Words on this
 *  Mac" said neither). */
export function VoiceAsk({ step, mb, progress, error, onYes, onNo, onDownload, style }: {
  step: 'ask' | 'download' | 'downloading' | 'checking' | 'failed' | 'unavailable'
  mb: number
  progress?: number
  error?: string
  onYes(h: CmdHandle): void; onNo(h: CmdHandle): void; onDownload(h: CmdHandle): void
  style?: CSSProperties
}) {
  const pct = Math.round((progress ?? 0) * 100)
  const title = {
    ask: 'Say it instead of typing?',
    download: 'Add voice to Jam',
    downloading: 'Downloading the voice model',
    checking: 'Almost ready',
    failed: 'The download stopped',
    unavailable: 'Voice is not available here',
  }[step]
  return (
    <div className="jm-panel jm-voiceask" data-jam-voiceask={step} style={style}>
      <div className="top"><MicrophoneIcon size={14} style={{ color: 'var(--jm-rec)' }} /><h3>{title}</h3></div>
      {step === 'ask' && <p className="dim">While a capture records, what you say becomes words in it - transcribed on this Mac. The audio is never kept or sent anywhere.</p>}
      {step === 'download' && <>
        <p className="lead">Jam needs a speech-to-text model to turn what you say into words in each capture.</p>
        <p className="dim">It is NVIDIA's Parakeet v3: small, fast and accurate, and it runs on this Mac, so your audio never leaves it. One {mb}{'\u00a0'}MB download, shared by every canvas.</p>
      </>}
      {step === 'downloading' && <p className="dim">{pct}% of {mb}{'\u00a0'}MB. Keep going: this capture records as usual, and your words start with the next one.</p>}
      {step === 'checking' && <p className="dim">Checking the download, then voice is on.</p>}
      {step === 'failed' && <p className="dim">{error ?? 'Unknown error'}. Try again, or keep going with typed notes.</p>}
      {step === 'unavailable' && <p className="dim">{error ?? 'The speech engine could not start. Captures keep typed notes.'}</p>}
      {step === 'downloading' && <div className="jm-progress"><i style={{ width: `${pct}%` }} /></div>}
      {step === 'checking' && <div className="jm-progress busy"><i /></div>}
      <div className="actions">
        <span className="sp" />
        {step === 'ask' && <><button className="jm-btn ghost" onClick={() => onNo(voiceChoice('not-now'))}>Not now</button><button className="jm-btn primary" onClick={() => onYes(voiceChoice('use-mic'))}>Use the microphone</button></>}
        {(step === 'download' || step === 'failed') && <><button className="jm-btn ghost" onClick={() => onNo(voiceChoice('not-now'))}>Not now</button><button className="jm-btn primary" onClick={() => onDownload(voiceChoice(step === 'failed' ? 'try-again' : 'download'))}>{step === 'failed' ? 'Try again' : `Download ${mb} MB`}</button></>}
        {step === 'unavailable' && <><button className="jm-btn ghost" onClick={() => onNo(voiceChoice('typed-only'))}>Typed notes only</button><button className="jm-btn primary" onClick={() => onYes(voiceChoice('try-again'))}>Try again</button></>}
      </div>
    </div>
  )
}

// ---- in a thread, and on the canvas ---------------------------------------------------------------

/** A capture's comment in its thread (round 3): labelled as a capture - a teal waveform, "Capture"
 *  with its short id and facts - then its words. Where its card stands is the status icon in the
 *  message header, not here. */
export const CaptureBlock = ({ id, facts, words }: { id: string; facts?: string; words: ReactNode }) => {
  // its name, once it has one (yours, or the one a small model gave it) - else "Capture" and its short id
  const name = useJamQueue((s) => s.cards?.find((c) => c.id === id)?.name)
  return (
  <span className="jm-capcm" data-capture={id}>
    <span className="hd"><WaveformIcon size={13} /><span>{name ?? `Capture ${id.replace(/^cap-\d+-/, '')}`}</span>{facts && <span className="dim">· {facts}</span>}</span>
    <span className="w">{words}</span>
  </span>
  )
}

/** The ring round the whole window while a session runs (spec 41 section 2): one element, three layers - the 2 px line
 *  that never moves, the 14 px gradient (0 between captures, breathing while one records) and the 26 px voice glow
 *  (`data-voice`) - plus four masked edge spans that stand in for the line where the corners are unknown (no
 *  `mv-corners` from the app: a browser fades the two bottom corners, the app fades all four). It reads its own state:
 *  `data-state` between or recording, and nothing at all while focus review is open. `state` and `app` pin it (the
 *  gallery). */
export function EdgeRing({ style, state, app }: { style?: CSSProperties; state?: 'between' | 'recording'; app?: boolean }) {
  const focus = useJamUi((s) => s.focus)
  const recording = useJamCapture((s) => !!s.current)
  if (focus) return null
  return <Ring style={style} state={state ?? (recording ? 'recording' : 'between')} app={app ?? !!APP} />
}
function Ring({ style, state, app }: { style?: CSSProperties; state: 'between' | 'recording'; app: boolean }) {
  const ref = useRef<HTMLDivElement>(null)
  // the voice step it may have missed: read on mount and whenever the page shows again
  useLayoutEffect(() => {
    paintVoice(ref.current)
    watchVoicePage()
    const show = () => { if (document.visibilityState === 'visible') paintVoice(ref.current) }
    document.addEventListener('visibilitychange', show)
    return () => document.removeEventListener('visibilitychange', show)
  }, [])
  return (
    <div ref={ref} className={`jm-edge${app ? ' app' : ''}`} data-jam-edge="" data-state={state} style={style} aria-hidden="true">
      <i className="grad" /><i className="voice" /><i className="line" />
      <span className="e t" /><span className="e b" /><span className="e l" /><span className="e r" />
    </div>
  )
}

/** A capture's numbered point: `pick` (filled teal), `click` (teal ring), `hover` (dashed, no
 *  number). Screen-constant inside a world (it scales by --sh-inv). */
export const CapturePoint = ({ x, y, n, type = 'pick' }: { x: number; y: number; n?: number; type?: 'pick' | 'click' | 'hover' }) => (
  <span className={`jm-pt ${type}`} style={{ left: x, top: y }}>{type === 'hover' ? null : n}</span>
)
