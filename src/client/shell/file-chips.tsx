/**
 * Files as a page shows them (spec 41 section 6, frames live-jam-v2/30-38): a composer's 28 px chips and a message's
 * sent files (one image at the card's width, a grid of 2-4+, other files as chips with a ⋯ menu). Every preview is
 * decided by the server's `type` in the FileRef, never the browser's or the name's: until the server answers, a chip
 * shows its extension glyph - except a `blob:` preview of a picture the page sniffed and sized itself (file-upload.ts).
 *
 * On a server without files (a published canvas before 0.43, or the legacy all-scenes log - plan specs/43 D12) a
 * message's files are chips "Not on this canvas" and nothing is requested for them. A file the server answers 404 for
 * reads "Not on this canvas" on a published canvas and "Not on this machine" on a local one (a clone has the comments,
 * not their files).
 *
 * Download (plan specs/43 D4): a local canvas fetches the bytes and saves a `blob:` (as 0.42). A published canvas asks
 * the page's user agent (`downloadMode`): a browser does the same; the Mac app 1.4.0 (`MarverFiles/1`) is handed a link
 * to the files route, clicked inside the person's own click, and saves it itself; an older Mac app cancels every
 * download on a shared canvas, so Download is not offered there (Copy stays).
 */
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react'
import { createPortal } from 'react-dom'
import { downloadMode, glyphOf, previewable, savedName, type FileRef } from '../../shared/files.ts'
import { cmd, type CmdHandle, type CmdOpts } from './commands.ts'
import type { ComposerFile } from './composer.tsx'
import { CopyIcon, EyeIcon, WarningIcon, XIcon } from './icons.tsx'
import { Lightbox } from './lightbox.tsx'
import { directUrl, fileUrl, previewUrl, useProgress } from './file-upload.ts'
import { mvFetch, WS } from './api.ts'
import { useComments } from './comments-store.ts'
import { useStore } from './store.ts'
import { TOP } from './inset.ts'

/** The files commands (0.42, `S/commands.ts`): every composer, chip, sent file and the lightbox records through
 *  `fileCmd`, so each name has its dispatch point here (test/r30-commands-static.test.ts). */
export const FILE_CMDS = ['file-pick', 'file-attach', 'file-retry', 'file-remove', 'file-menu', 'file-download', 'file-copy', 'file-open', 'lightbox-step', 'lightbox-close'] as const
export type FileCmd = typeof FILE_CMDS[number]
export const fileCmd = (name: FileCmd, o: CmdOpts): CmdHandle => cmd(name, o)

// Phosphor (regular) paths the shell's icon set does not carry yet (MIT (c) Phosphor Icons)
const glyph = (d: string) => function G({ size = 16 }: { size?: number }) {
  return <svg width={size} height={size} viewBox="0 0 256 256" fill="currentColor" aria-hidden><path d={d} /></svg>
}
export const DotsThreeIcon = glyph('M140,128a12,12,0,1,1-12-12A12,12,0,0,1,140,128Zm56-12a12,12,0,1,0,12,12A12,12,0,0,0,196,116ZM60,116a12,12,0,1,0,12,12A12,12,0,0,0,60,116Z')
export const DownloadSimpleIcon = glyph('M224,144v64a8,8,0,0,1-8,8H40a8,8,0,0,1-8-8V144a8,8,0,0,1,16,0v56H208V144a8,8,0,0,1,16,0Zm-101.66,5.66a8,8,0,0,0,11.32,0l40-40a8,8,0,0,0-11.32-11.32L136,124.69V32a8,8,0,0,0-16,0v92.69L93.66,98.34a8,8,0,0,0-11.32,11.32Z')
export const RetryIcon = glyph('M224,128a96,96,0,0,1-94.71,96H128A95.38,95.38,0,0,1,62.1,197.8a8,8,0,0,1,11-11.63A80,80,0,1,0,71.43,71.39a3.07,3.07,0,0,1-.26.25L44.59,96H72a8,8,0,0,1,0,16H24a8,8,0,0,1-8-8V56a8,8,0,0,1,16,0V85.8L60.25,60A96,96,0,0,1,224,128Z')

/** "388 KB", "6.1 MB" */
export const fmtSize = (n: number) => n < 1024 ? `${n} B` : n < 2 ** 20 ? `${Math.round(n / 1024)} KB` : `${(n / 2 ** 20).toFixed(1)} MB`

/** A name cut at the end of its stem only past 160 px (CSS), its extension always kept. */
export function FileName({ name }: { name: string }) {
  const i = name.lastIndexOf('.')
  return i > 0 && name.length - i <= 9
    ? <span className="nm"><span className="s">{name.slice(0, i)}</span><span className="e">{name.slice(i)}</span></span>
    : <span className="nm"><span className="s">{name}</span></span>
}

const RING = 2 * Math.PI * 6.5
/** The ring on a thumbnail while a file uploads: it fills as the bytes leave once their total is known (0.43, mvXhr's
 *  progress), and spins until then. */
const Ring = ({ k }: { k: string }) => {
  const p = useProgress(k)
  const known = p !== undefined
  return (
    <svg className={`cm-ring${known ? ' det' : ''}`} width="18" height="18" viewBox="0 0 18 18" aria-hidden data-progress={known ? Math.round(p * 100) : undefined}>
      <circle cx="9" cy="9" r="6.5" fill="none" stroke="color-mix(in srgb, var(--glass-ink) 16%, transparent)" strokeWidth="2" />
      <circle cx="9" cy="9" r="6.5" fill="none" stroke="var(--glass-ink)" strokeWidth="2" strokeLinecap="round"
        strokeDasharray={known ? `${Math.max(0.5, p * RING).toFixed(2)} ${RING.toFixed(2)}` : '14 41'} transform={known ? 'rotate(-90 9 9)' : undefined} />
    </svg>
  )
}

/** A 20 px picture (an image the server typed, or a sniffed local preview) or the extension's glyph. */
function Thumb({ src, name, children, onBroken }: { src?: string; name: string; children?: ReactNode; onBroken?(): void }) {
  // a picture that does not load (its blob is not on this machine) falls back to the glyph, never a broken image
  const [broken, setBroken] = useState<string | null>(null)
  return src && broken !== src
    ? <span className="th"><img src={src} alt="" draggable={false} onError={() => { setBroken(src); onBroken?.() }} />{children}</span>
    : <span className="gl">{glyphOf(name)}{children}</span>
}

/** The 240 px preview over an image chip, on hover: the picture, then its name and size. */
function Preview({ src, name, size, w, h }: { src: string; name: string; size: number; w?: number; h?: number }) {
  const ih = w && h ? Math.round(Math.min(232 * (h / w), 232)) : 145
  return (
    <span className="cm-prev" data-chip-preview="">
      <span className="im"><img src={src} alt="" style={{ width: 232, height: ih }} draggable={false} /></span>
      <span className="cap"><b>{name}</b><span>{fmtSize(size)}</span></span>
    </span>
  )
}

/** A composer's chips, in the field above the words. `board`: where stored files are read from (their thumbnails).
 *  `hover`: a chip's preview drawn open (the gallery). */
export function FileChips({ files, board, onRemove, onRetry, hover }: {
  files: ComposerFile[]; board?: string | null
  onRemove?(key: string, how?: CmdOpts): void; onRetry?(key: string, how?: CmdOpts): void
  hover?: number
}) {
  return (
    <div className="cm-fchips" data-chips="">
      {files.map((f, i) => {
        const x = onRemove && (
          <button type="button" className="x" aria-label="Remove" data-chip-remove="" onMouseDown={(e) => e.preventDefault()}
            onClick={(e) => { e.stopPropagation(); onRemove(f.key, { via: 'click', in: 'shell' }) }}><XIcon size={10} /></button>
        )
        if (f.state === 'refused') return (
          <span key={f.key} className={`cm-fchip error${onRemove ? ' rm' : ''}`} data-chip={f.key} data-state="refused" title={`${f.name} - ${f.why}`}>
            <span className="gl"><WarningIcon size={13} /></span><FileName name={f.name} /><span className="why">{f.why}</span>{x}
          </span>
        )
        // a stored file whose touch had no answer (Codex code r1 #2): "Retry" - a click touches it again
        if (f.state === 'stored' && f.retry) return (
          <span key={f.key} className={`cm-fchip${onRemove ? ' rm' : ''} failed`} data-chip={f.key} data-state="failed" data-retry="touch"
            role="button" title={`${f.ref.name} - click to try again`}
            onClick={onRetry ? () => onRetry(f.key, { via: 'click', in: 'shell' }) : undefined}>
            <Thumb src={board ? previewUrl(board, f.ref) : undefined} name={f.ref.name}><span className="veil"><RetryIcon size={11} /></span></Thumb>
            <FileName name={f.ref.name} /><span className="why">Retry</span>{x}
          </span>
        )
        if (f.state === 'stored') {
          const src = board ? previewUrl(board, f.ref) : undefined
          return (
            <span key={f.key} className={`cm-fchip${onRemove ? ' rm' : ''}${hover === i ? ' hov open' : ''}`} data-chip={f.key} data-state="stored" data-type={f.ref.type}>
              <Thumb src={src} name={f.ref.name} /><FileName name={f.ref.name} />{x}
              {src && <Preview src={src} name={f.ref.name} size={f.ref.size} w={f.ref.w} h={f.ref.h} />}
            </span>
          )
        }
        const failed = f.state === 'failed'
        const veil = <span className="veil">{failed ? <RetryIcon size={11} /> : <Ring k={f.key} />}</span>
        return (
          <span key={f.key} className={`cm-fchip${onRemove ? ' rm' : ''}${failed ? ' failed' : ' uploading'}`} data-chip={f.key} data-state={f.state}
            role={failed ? 'button' : undefined} title={failed ? `${f.name} - click to upload again` : `${f.name} - uploading`}
            onClick={failed && onRetry ? () => onRetry(f.key, { via: 'click', in: 'shell' }) : undefined}>
            <Thumb src={f.preview} name={f.name}>{veil}</Thumb><FileName name={f.name} />
            {failed && <span className="why">{f.why ?? 'Retry'}</span>}{x}
          </span>
        )
      })}
    </div>
  )
}

// ---- a sent message's files ---------------------------------------------------------------------------------------

/** The chip's state, and what a toast says, for a file this machine does not have (a clone of the repo has the
 *  comments, not their files - plan D1). */
export const NOT_HERE = 'Not on this machine'
/** ...and for a file a published canvas does not have (or never had: a build-seeded message, the legacy log). */
export const NOT_ON_CANVAS = 'Not on this canvas'
/** Is this page a published canvas's? A dev page names its workspace from the start (and its `/me` says `local`). */
const onPublished = () => !WS && !useComments.getState().local
/** A file the server answered 404 for: where it is not. */
export const missingWord = () => (onPublished() ? NOT_ON_CANVAS : NOT_HERE)
const notThere = () => (onPublished() ? 'the file is not on this canvas' : 'the file is not on this machine')

/** How this page saves a file (D4): a local canvas always fetches; a published one by its user agent. */
export const saveMode = (): 'direct' | 'hidden' | 'fetch' => (onPublished() ? downloadMode(navigator.userAgent) : 'fetch')

/** Download: the bytes fetched by this page and saved under the file's own name (a `blob:` link carries no server
 *  name, so the name is the message's). A file not there says so, and `onMissing` turns its chip. In the Mac app 1.4.0
 *  on a shared canvas (`direct`), a link to the files route is clicked here, synchronously - still inside the person's
 *  click, which the app requires - and the app saves it. Never offered where it is `hidden`. */
export function downloadFile(board: string, ref: FileRef, h: CmdHandle, onMissing?: () => void): Promise<void> {
  if (saveMode() === 'direct') {
    const a = document.createElement('a')
    a.href = directUrl(board, ref); a.download = savedName(ref.name, ref.type); a.rel = 'noopener'
    document.body.appendChild(a); a.click(); a.remove()
    h.done()
    return Promise.resolve()
  }
  return download(board, ref, h, onMissing)
}
async function download(board: string, ref: FileRef, h: CmdHandle, onMissing?: () => void) {
  try {
    const r = await mvFetch(fileUrl(board, ref))
    if (r.status === 404) { h.done(); onMissing?.(); useStore.getState().toast(`could not download - ${notThere()}`); return }
    if (!r.ok) { h.done(); useStore.getState().toast('could not download - try again'); return }
    const url = URL.createObjectURL(await r.blob())
    const a = document.createElement('a')
    a.href = url; a.download = savedName(ref.name, ref.type); a.rel = 'noopener'
    document.body.appendChild(a); a.click(); a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 30_000)
    h.done()
  } catch { h.done(); useStore.getState().toast('could not download - try again') }
}

/** Copy: a picture onto the clipboard as PNG (the one image type every clipboard takes), text as text; anything else
 *  copies nothing and says so. Only bytes the server answered with are copied: a file not on this machine (404) copies
 *  nothing, says so and turns its chip (`onMissing`); any other refusal says try again. */
export async function copyFile(board: string, ref: FileRef, h: CmdHandle, onMissing?: () => void) {
  const toast = useStore.getState().toast
  let status = 0
  const bytes = async () => {
    const r = await mvFetch(fileUrl(board, ref))
    if (!r.ok) { status = r.status; throw new Error(`file ${r.status}`) }
    return r
  }
  try {
    if (ref.type === 'text/plain') {
      const r = await bytes()
      await navigator.clipboard.writeText(await r.text())
      h.done(); toast('copied'); return
    }
    if (!previewable(ref.type)) { h.fail('not-image'); toast('only pictures and text can be copied - download it instead'); return }
    const png = (async () => {
      const r = await bytes()
      const blob = await r.blob()
      if (ref.type === 'image/png') return new Blob([blob], { type: 'image/png' })
      const bmp = await createImageBitmap(blob)
      const c = document.createElement('canvas'); c.width = bmp.width; c.height = bmp.height
      c.getContext('2d')!.drawImage(bmp, 0, 0)
      return await new Promise<Blob>((ok, no) => c.toBlob((b) => (b ? ok(b) : no(new Error('png'))), 'image/png'))
    })()
    png.catch(() => { /* said below, once the clipboard answers */ })
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    // the clipboard may settle before the bytes say no: what it was given then was nothing
    await png
    h.done(); toast('picture copied')
  } catch {
    if (status === 404) { h.fail('missing'); onMissing?.(); toast(`could not copy - ${notThere()}`) }
    else if (status) { h.fail('api'); toast('could not copy - try again') }
    else { h.fail('clipboard-blocked'); toast('copy blocked - try again') }
  }
}

/** The tokens a menu wears, read off its chip: the portal sits in `.sh-app`, and a card or a dark stage may set its own. */
const MENU_TOKENS = ['--solid', '--glass-brd', '--glass-ink', '--glass-ink-2', '--glass-ink-3', '--glass-hover'] as const

/** The boxes between a chip and the page that clip it (a thread's `.cm-scroll`, a card, a Jam panel's list): read once
 *  when its menu opens, then measured each frame (their overflow does not change while it is open). */
const clipsOf = (chip: HTMLElement): HTMLElement[] => {
  const out: HTMLElement[] = []
  for (let p = chip.parentElement; p && p !== document.body; p = p.parentElement) {
    const c = getComputedStyle(p)
    if (c.overflowX !== 'visible' || c.overflowY !== 'visible') out.push(p)
  }
  return out
}
/** What a chip can be seen through: the window below the Mac app's strip (`TOP`, 0 in a browser), cut by its clipping
 *  boxes - the reply field under a thread is outside it. */
const visibleOf = (clips: HTMLElement[]) => {
  let top: number = TOP, left = 0, bottom = window.innerHeight, right = window.innerWidth
  for (const p of clips) {
    const r = p.getBoundingClientRect()
    top = Math.max(top, r.top); left = Math.max(left, r.left); bottom = Math.min(bottom, r.bottom); right = Math.min(right, r.right)
  }
  return { top, left, bottom, right }
}

/** The box that scrolls a chip (a wheel over its open menu scrolls it: the menu is not inside it). */
const scrollerOf = (chip: HTMLElement): HTMLElement | null => {
  for (let p = chip.parentElement; p && p !== document.body; p = p.parentElement) {
    const o = getComputedStyle(p).overflowY
    if ((o === 'auto' || o === 'scroll') && p.scrollHeight > p.clientHeight) return p
  }
  return null
}

const GAP = 6, EDGE = 8

/** A sent file's menu (radius 14, 30 px items): a picture opens, downloads or copies; anything else downloads or
 *  copies (a PDF downloads - no preview in 0.42). Drawn in `.sh-app` (a portal), fixed at its chip: never clipped by
 *  the thread's scroll, the card or the reply field, and the thread keeps scrolling under it. Below the chip when it
 *  fits in what shows of the chip's scroll, else above; it follows the chip while the thread scrolls (or the canvas
 *  moves) and closes once the chip has scrolled out of sight. A press outside the menu and its chip, or Esc, closes it.
 *  The keyboard: opened from it (`focusFirst`), its first item takes the focus; ↑ ↓ move, Tab past either end leaves it
 *  (closed, from its ⋯), Esc closes it and gives the focus back to its ⋯. While it is open it owns Esc - taken on
 *  keydown before the shell's own Esc (which would close the thread, or drop a Jam draft) - and, with the focus in it,
 *  every key: Enter on an item is that item, never a Jam confirm underneath. */
function FileMenu({ board, file: f, chip, focusFirst, onOpen, onClose, onMissing }: {
  board: string; file: FileRef; chip: RefObject<HTMLSpanElement | null>; focusFirst?: boolean; onOpen?(): void; onClose(): void; onMissing?(): void
}) {
  const menuRef = useRef<HTMLSpanElement>(null)
  /** The focus back on its ⋯, when it was in the menu (a keyboard person keeps their place). */
  const back = () => {
    if (menuRef.current?.contains(document.activeElement)) chip.current?.querySelector<HTMLElement>('[data-file-dots]')?.focus({ preventScroll: true })
  }
  useEffect(() => {
    const away = (e: PointerEvent) => {
      const t = e.target as Node
      if (!menuRef.current?.contains(t) && !chip.current?.contains(t)) onClose()
    }
    const key = (e: KeyboardEvent) => {
      const m = menuRef.current
      if (!m) return
      if (e.key === 'Escape') { e.stopPropagation(); e.preventDefault(); back(); onClose(); return }
      const items = [...m.querySelectorAll<HTMLElement>('button')]
      const at = items.indexOf(document.activeElement as HTMLElement)
      const onDots = !!chip.current?.querySelector('[data-file-dots]')?.contains(document.activeElement)
      if (at < 0 && !onDots) return
      if (e.metaKey || e.ctrlKey) return
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.stopPropagation(); e.preventDefault()
        const n = items.length, i = at < 0 ? (e.key === 'ArrowDown' ? 0 : n - 1) : (at + (e.key === 'ArrowDown' ? 1 : n - 1)) % n
        items[i]?.focus({ preventScroll: true })
        return
      }
      if (at < 0) return
      e.stopPropagation()
      // Tab past the last item goes on from its ⋯ (the browser moves the focus on from there); ⇧Tab before the first lands on it
      if (e.key === 'Tab' && (e.shiftKey ? at === 0 : at === items.length - 1)) { if (e.shiftKey) e.preventDefault(); back(); onClose() }
    }
    document.addEventListener('pointerdown', away, true)
    window.addEventListener('keydown', key, true)
    return () => { document.removeEventListener('pointerdown', away, true); window.removeEventListener('keydown', key, true) }
  }, [])
  // placed before it paints, then each frame while open: it follows its chip through a thread's scroll or a canvas pan
  useLayoutEffect(() => {
    const m = menuRef.current, c = chip.current
    if (!m || !c) return
    // the chip's colours, followed while open (a theme change, `d`, recolours the chip under it)
    const cs = getComputedStyle(c)
    let tokens = ''
    const paint = () => {
      const now = MENU_TOKENS.map((t) => cs.getPropertyValue(t)).join('|')
      if (now === tokens) return
      tokens = now
      for (const t of MENU_TOKENS) { const v = cs.getPropertyValue(t); if (v) m.style.setProperty(t, v); else m.style.removeProperty(t) }
    }
    const clips = clipsOf(c)
    let side: 'below' | 'above' = 'below', last = '', raf = 0
    const place = () => {
      paint()
      const r = c.getBoundingClientRect()
      const vis = visibleOf(clips)
      // the chip scrolled (or was moved) out of sight: nothing left to point at
      if (!r.width || r.bottom <= vis.top || r.top >= vis.bottom || r.right <= vis.left || r.left >= vis.right) { onClose(); return }
      const w = m.offsetWidth, h = m.offsetHeight
      const fits = (s: typeof side) => (s === 'below' ? r.bottom + GAP + h <= vis.bottom : r.top - GAP - h >= vis.top)
      const other = side === 'below' ? 'above' : 'below'
      if (!fits(side)) side = fits(other) ? other : (vis.bottom - r.bottom >= r.top - vis.top ? 'below' : 'above')
      let y = side === 'below' ? r.bottom + GAP : r.top - GAP - h
      y = Math.max(TOP + EDGE, Math.min(y, window.innerHeight - h - EDGE))
      // its left edge at the chip's, kept inside what shows of the chip's box, then the window
      let x = Math.max(vis.left, Math.min(r.left, vis.right - w))
      x = Math.max(EDGE, Math.min(x, window.innerWidth - w - EDGE))
      const at = `${Math.round(x)},${Math.round(y)},${side}`
      if (at !== last) {
        last = at
        m.style.left = `${Math.round(x)}px`; m.style.top = `${Math.round(y)}px`
        m.dataset.side = side
        m.classList.toggle('up', side === 'above')
      }
    }
    const loop = () => { place(); raf = requestAnimationFrame(loop) }
    place()
    raf = requestAnimationFrame(loop)
    if (focusFirst) m.querySelector<HTMLElement>('button')?.focus({ preventScroll: true })
    // a wheel over the menu scrolls the thread under it (the menu lives outside the scroll)
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.metaKey) return
      const sc = scrollerOf(c)
      if (!sc) return
      e.preventDefault()
      const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? sc.clientHeight : 1
      sc.scrollBy({ top: e.deltaY * k, left: e.deltaX * k })
    }
    m.addEventListener('wheel', wheel, { passive: false })
    return () => { cancelAnimationFrame(raf); m.removeEventListener('wheel', wheel) }
  }, [])
  const how: CmdOpts = { via: 'click', in: 'shell' }
  return createPortal(
    <span ref={menuRef} className="cm-fmenu" role="menu" data-file-menu="" data-sh-wheel-local=""
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => e.stopPropagation()}>
      {previewable(f.type) && onOpen && <button type="button" role="menuitem" onClick={() => { fileCmd('file-open', how); back(); onClose(); onOpen() }}><EyeIcon size={14} />Open</button>}
      {saveMode() !== 'hidden' && <button type="button" role="menuitem" onClick={() => { const h = fileCmd('file-download', how); back(); onClose(); void downloadFile(board, f, h, onMissing) }}><DownloadSimpleIcon size={14} />Download</button>}
      <button type="button" role="menuitem" onClick={() => { const h = fileCmd('file-copy', how); back(); onClose(); void copyFile(board, f, h, onMissing) }}><CopyIcon size={14} />Copy</button>
    </span>,
    document.querySelector('.sh-app') ?? document.body,
  )
}

/** A sent file as a chip: its ⋯ at the far right on hover opens the menu. `absent`: the file is not on this canvas
 *  (a server without files) or not on this machine (a clone without the blob) - nothing to open, nothing requested.
 *  `onMissing`: the server said it does not have the file (its picture would not load, a Download or a Copy got 404). */
function SentChip({ board, f, absent, onOpen, menu, setMenu, onMissing }: {
  board: string; f: FileRef; absent?: string; onOpen?(): void; menu: boolean; setMenu(open: boolean): void; onMissing?(): void
}) {
  const chipRef = useRef<HTMLSpanElement>(null)
  // opened from the keyboard (Enter or Space on ⋯ - a click with no pointer, `detail` 0): its first item takes the focus
  const byKey = useRef(false)
  if (absent) return (
    <span className="cm-fchip absent" data-sent-chip={f.id} data-absent="" title={`${f.name} - ${absent}`}>
      <span className="gl">{glyphOf(f.name)}</span><FileName name={f.name} /><span className="on">{absent}</span>
    </span>
  )
  return (
    <span ref={chipRef} className={`cm-fchip dm${menu ? ' hov' : ''}`} data-sent-chip={f.id} data-type={f.type}>
      <Thumb src={previewUrl(board, f)} name={f.name} onBroken={onMissing} /><FileName name={f.name} />
      <button type="button" className={`dots${menu ? ' on' : ''}`} aria-label="More" aria-haspopup="menu" aria-expanded={menu} data-file-dots=""
        // Enter or Space on ⋯ is its own click (file-menu below), never a shell key: a Jam read-back would confirm its draft
        onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') e.stopPropagation() }}
        onClick={(e) => {
          e.stopPropagation()
          fileCmd('file-menu', { via: 'click', in: 'shell' })
          byKey.current = e.detail === 0
          setMenu(!menu)
        }}><DotsThreeIcon size={14} /></button>
      {menu && <FileMenu board={board} file={f} chip={chipRef} focusFirst={byKey.current} onOpen={onOpen} onClose={() => setMenu(false)} onMissing={onMissing} />}
    </span>
  )
}

/** A sent message's files, under its words: `board` is where they are stored; `width` the card's inner width. With
 *  `absent` (a server without files) each shows as a chip "Not on this canvas" and nothing is requested. One picture
 *  at the card's width (240 px tall at most, radius 10); 2 or 4 in two 4:3 columns; 3 in three squares; "+N" on the
 *  4th; every other file a chip with ⋯. A click on a picture opens the lightbox. `compact` (a Jam note's files, frames
 *  32-33): every file a chip with ⋯ on one wrapping row - a picture's chip opens it in the lightbox from its menu. A file
 *  the server does not have (a clone without its blobs) is a chip "Not on this machine". */
export function SentFiles({ files, board, width, absent, who, ts, menuOpen, compact }: {
  files: FileRef[]; board: string; width: number; absent?: boolean; compact?: boolean
  /** the sender and the time, for the lightbox's bar */
  who?: { name?: string; avatar?: string }; ts?: number
  /** the gallery: this chip's menu drawn open */
  menuOpen?: string
}) {
  const [menu, setMenu] = useState<string | null>(menuOpen ?? null)
  const [open, setOpen] = useState<number | null>(null)
  // a picture this page could not load (a clone of the repo has the comments, not their files - plan D1)
  const [gone, setGone] = useState<Set<string>>(() => new Set())
  if (!files.length) return null
  const notHere = absent ? NOT_ON_CANVAS : undefined
  const imgs = absent ? [] : files.filter((f) => previewable(f.type) && !gone.has(f.id))
  const rest = compact ? files : files.filter((f) => !imgs.includes(f))
  const miss = (id: string) => setGone((g) => (g.has(id) ? g : new Set([...g, id])))
  const show = (i: number) => { fileCmd('file-open', { via: 'click', in: 'shell' }); setOpen(i) }
  let pics: ReactNode = null
  if (compact) pics = null
  else if (imgs.length === 1) {
    const f = imgs[0]
    const ar = f.w && f.h ? f.w / f.h : 1.6
    // the card's width, unless 240 px tall comes first
    const h = Math.min(240, Math.round(width / ar))
    const w = h < 240 ? width : Math.min(width, Math.round(240 * ar))
    pics = (
      <button type="button" className="one" style={{ width: w, height: h }} data-sent-image={f.id} aria-label={`Open ${f.name}`} onClick={() => show(0)}>
        <img src={previewUrl(board, f)} alt="" draggable={false} onError={() => miss(f.id)} />
      </button>
    )
  } else if (imgs.length > 1) {
    const shown = imgs.slice(0, 4)
    const cols = shown.length === 3 ? 3 : 2
    const tw = Math.floor((width - 4 * (cols - 1)) / cols)
    const th = Math.round(tw * (cols === 3 ? 1 : 0.75))
    pics = (
      <div className="grid" style={{ gridTemplateColumns: `repeat(${cols}, ${tw}px)` }}>
        {shown.map((f, i) => (
          <button type="button" key={f.id + i} style={{ width: tw, height: th }} data-sent-image={f.id} aria-label={`Open ${f.name}`} onClick={() => show(i)}>
            <img src={previewUrl(board, f)} alt="" draggable={false} onError={() => miss(f.id)} />
            {i === 3 && imgs.length > 4 && <span className="n">+{imgs.length - 3}</span>}
          </button>
        ))}
      </div>
    )
  }
  return (
    <div className={`cm-sent${compact ? ' compact' : ''}`} data-sent-files="">
      {pics}
      {rest.length > 0 && (
        <div className="chips">
          {rest.map((f, i) => (
            <SentChip key={f.id + i} board={board} f={f} absent={notHere ?? (gone.has(f.id) ? missingWord() : undefined)}
              menu={menu === f.id} setMenu={(o) => setMenu(o ? f.id : null)} onMissing={() => miss(f.id)}
              onOpen={imgs.includes(f) ? () => setOpen(imgs.indexOf(f)) : undefined} />
          ))}
        </div>
      )}
      {open !== null && open >= 0 && imgs.length > 0 && <Lightbox files={imgs} board={board} at={Math.min(open, imgs.length - 1)} who={who} ts={ts} onClose={() => setOpen(null)} />}
    </div>
  )
}
