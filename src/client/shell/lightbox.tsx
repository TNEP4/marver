/**
 * The lightbox (spec 41 section 6, frame live-jam-v2/37): a message's pictures as large as the window allows, from
 * `--mv-top` (the app's strip stays), with ‹ › and ← →, a strip of thumbnails, Download, Copy and Close (esc). Images only -
 * a PDF downloads. Over the canvas, never a new tab: `rgba(10,10,12,.96)` with a 10 px blur.
 */
import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FileRef } from '../../shared/files.ts'
import { avatarFallback } from './comments-store.ts'
import { CaretIcon, CopyIcon, XIcon } from './icons.tsx'
import { Tip } from './Tip.tsx'
import { mvFetch } from './api.ts'
import { useStore } from './store.ts'
import { fileUrl, previewUrl } from './file-upload.ts'
import { copyFile, DownloadSimpleIcon, fileCmd, fmtSize } from './file-chips.tsx'

const rel = (ts: number) => {
  const m = Math.round((Date.now() - ts) / 60_000)
  if (m < 1) return 'now'
  if (m < 60) return `${m}m`
  if (m < 24 * 60) return `${Math.round(m / 60)}h`
  return `${Math.round(m / 1440)}d`
}

export function Lightbox({ files, board, at, who, ts, onClose }: { files: FileRef[]; board: string; at: number; who?: { name?: string; avatar?: string }; ts?: number; onClose(): void }) {
  const [i, setI] = useState(at)
  const iRef = useRef(i)
  iRef.current = i
  const n = files.length
  const f = files[Math.min(i, n - 1)]
  /** one picture on (or back); at either end it does nothing (`end`) */
  const move = (d: -1 | 1, h: { noop(why: string): void }) => {
    const next = iRef.current + d
    if (next < 0 || next >= n) { h.noop('end'); return }
    setI(next)
  }
  const step = (d: -1 | 1) => move(d, fileCmd('lightbox-step', { via: 'click', in: 'shell' }))
  const close = () => { fileCmd('lightbox-close', { via: 'click', in: 'shell' }); onClose() }
  const live = useRef({ move, onClose })
  live.current = { move, onClose }
  useEffect(() => {
    // the lightbox has the keyboard while it is up: nothing under it hears ← → or esc
    const onKey = (e: KeyboardEvent) => {
      e.stopImmediatePropagation()
      if (e.key === 'Escape') { e.preventDefault(); fileCmd('lightbox-close', { via: 'key', in: 'shell', keys: 'Escape' }); live.current.onClose(); return }
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault()
        const h = fileCmd('lightbox-step', { via: 'key', in: 'shell', keys: e.key === 'ArrowLeft' ? '←' : '→' })
        live.current.move(e.key === 'ArrowLeft' ? -1 : 1, h)
      }
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [])
  if (!f) return null
  const download = async () => {
    const h = fileCmd('file-download', { via: 'click', in: 'shell' })
    try {
      const r = await mvFetch(fileUrl(board, f))
      if (!r.ok) { h.done(); useStore.getState().toast('could not download - try again'); return }
      const url = URL.createObjectURL(await r.blob())
      const a = document.createElement('a')
      a.href = url; a.download = f.name; a.rel = 'noopener'
      document.body.appendChild(a); a.click(); a.remove()
      setTimeout(() => URL.revokeObjectURL(url), 30_000)
      h.done()
    } catch { h.done(); useStore.getState().toast('could not download - try again') }
  }
  const { initials, hue } = avatarFallback(who)
  const meta = [fmtSize(f.size), who?.name, ts ? rel(ts) : undefined].filter(Boolean).join(' · ')
  const box = (
    <div className="cm-lightbox" role="dialog" aria-label={f.name} data-lightbox=""
      onPointerDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); if (e.target === e.currentTarget) close() }} onWheel={(e) => e.stopPropagation()}>
      <div className="bar">
        {who?.avatar
          ? <img className="cm-avatar" src={who.avatar} width={24} height={24} alt="" />
          : <span className="cm-avatar" style={{ width: 24, height: 24, fontSize: 24 * 0.42, background: `hsl(${hue} 55% 45%)` }}>{initials}</span>}
        <b>{f.name}</b><span className="dim">{meta}</span>
        {n > 1 && <span className="mid" data-lightbox-at="">{i + 1} / {n}</span>}
        <span className="sp" />
        <Tip side="bottom" label={<b>Download</b>}>
          <button type="button" className="ib" aria-label="Download" onClick={() => void download()}><DownloadSimpleIcon size={17} /></button>
        </Tip>
        {/* the picture onto the clipboard as PNG - a sent picture's only Copy (it has no chip, so no ⋯) */}
        <Tip side="bottom" label={<b>Copy</b>}>
          <button type="button" className="ib" aria-label="Copy" data-lightbox-copy="" onClick={() => void copyFile(board, f, fileCmd('file-copy', { via: 'click', in: 'shell' }))}><CopyIcon size={16} /></button>
        </Tip>
        <Tip side="bottom" label={<b>Close</b>} keys="esc">
          <button type="button" className="ib" aria-label="Close" data-lightbox-close="" onClick={() => close()}><XIcon size={15} /></button>
        </Tip>
      </div>
      <div className="stage" onClick={(e) => { if (e.target === e.currentTarget) close() }}>
        <img className="pic" src={previewUrl(board, f)} alt={f.name} draggable={false} style={f.w && f.h ? { aspectRatio: `${f.w} / ${f.h}` } : undefined} />
        {n > 1 && <button type="button" className="nav l" aria-label="Previous" disabled={i === 0} onClick={() => step(-1)}><CaretIcon size={18} style={{ transform: 'rotate(90deg)' }} /></button>}
        {n > 1 && <button type="button" className="nav r" aria-label="Next" disabled={i === n - 1} onClick={() => step(1)}><CaretIcon size={18} style={{ transform: 'rotate(-90deg)' }} /></button>}
      </div>
      <div className="film">
        {files.map((x, k) => (
          <button type="button" key={x.id + k} className={k === i ? 'on' : undefined} aria-label={x.name} onClick={() => { fileCmd('lightbox-step', { via: 'click', in: 'shell' }); setI(k) }}>
            <img src={previewUrl(board, x)} alt="" draggable={false} />
          </button>
        ))}
      </div>
    </div>
  )
  // into .sh-app: every theme token lives there (a body portal renders outside them)
  return createPortal(box, document.querySelector('.sh-app') ?? document.body)
}
