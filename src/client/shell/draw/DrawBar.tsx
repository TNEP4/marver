/**
 * The drawing's tool bar (spec 38, option 2): lock, hand | the tools | ⋯ | then, on the canvas, Copy path and Copy as
 * image (as the frame selection bar ends), in play the collapse button. The ⋯ holds the tools the bar leaves out, then
 * the drawing's own actions. Glass, constant size; the bar wears the selection bar's glow in the drawing purple.
 */
import { useMenuKeys } from './DrawMenu.tsx'
import { useEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import type { DrawState, DrawTool } from '../../../shared/draw-protocol.ts'
import { ImagesSquareIcon, MoonIcon, PanelFilledIcon, SignpostIcon, SunIcon, CheckIcon } from '../icons.tsx'
import { HoverTip, MI, MAIN_TOOLS, MORE_TOOLS, Ph, TOOL, type TipSide } from './kit.tsx'
import { drawSend, type DrawLink } from './link.ts'
import { toggleLaser, useLaser } from '../laser.ts'

export function DrawBar({ link, state, tools, mode, tipSide, menuSide = 'below', style, cam, onCopyPath, onCopyImage, onExport, onCollapse, onHideUI, onBack, onTheme, dark, copied, comment }: {
  link: DrawLink
  state: DrawState | undefined
  tools: DrawTool[]
  mode: 'canvas' | 'play'
  tipSide?: TipSide
  menuSide?: 'below' | 'above'
  style?: CSSProperties
  /** placed from the camera's variables (the canvas) */
  cam?: boolean
  onCopyPath?: () => void
  onCopyImage?: () => void
  onExport: (kind: 'png' | 'pdf') => void
  onCollapse?: () => void
  onHideUI?: () => void
  /** the theme switch (⌥⇧D inside a drawing: D alone is the diamond) and whether the drawing shows dark now */
  onTheme?: () => void
  dark?: boolean
  onBack?: () => void
  /** spec 39: drawing play's comment button (the canvas has the toolbar's) */
  comment?: ReactNode
  copied?: 'path' | 'image' | null
}) {
  const [open, setOpen] = useState(false)
  // arrows walk its rows, Enter runs, Escape closes - as every drawing menu (spec 39 A6)
  const menuRef = useRef<HTMLDivElement>(null)
  useMenuKeys(menuRef, open, () => setOpen(false), link.key)
  const ref = useRef<HTMLDivElement>(null)
  // the ⋯ closes on a click elsewhere, Escape, or a pick
  useEffect(() => {
    if (!open) return
    const off = (e: PointerEvent) => { if (!ref.current?.contains(e.target as Node)) setOpen(false) }
    const key = (e: KeyboardEvent) => { if (e.key === 'Escape') setOpen(false) }
    addEventListener('pointerdown', off, true); addEventListener('keydown', key, true)
    return () => { removeEventListener('pointerdown', off, true); removeEventListener('keydown', key, true) }
  }, [open])
  const editable = !!state?.editable
  const tool = state?.tool ?? 'selection'
  const side: TipSide = tipSide ?? (mode === 'canvas' ? 'top' : 'bottom')
  const inMore = !tools.includes(tool) && tool !== 'selection' ? tool : null
  // one laser (spec 40 section 4): the Laser pointer row turns on the shell's laser, never Excalidraw's own tool
  const laser = useLaser((s) => s.on)
  const pick = (t: DrawTool) => {
    setOpen(false)
    if (t === 'laser') { toggleLaser({ via: 'click', in: mode === 'play' ? 'stage' : 'shell' }); return }
    drawSend(link, { op: 'tool', tool: t })
  }
  const isOn = (t: DrawTool) => (t === 'laser' ? laser : tool === t)
  const btn = (id: DrawTool | 'more', on: boolean, onClick: () => void, icon?: ReactNode, cls = '') => (
    <HoverTip key={id} label={TOOL[id].label} keys={TOOL[id].key} side={side}>
      <button className={`dk-b${on ? ' on' : ''}${cls}`} aria-label={TOOL[id].label} disabled={!editable && id !== 'hand' && id !== 'more'} onClick={onClick}>{icon ?? TOOL[id].icon}</button>
    </HoverTip>
  )
  const left = MAIN_TOOLS.filter((t) => !tools.includes(t))
  const more = MORE_TOOLS.filter((t) => !tools.includes(t))
  const menuPos: CSSProperties = menuSide === 'below' ? { top: 'calc(100% + 6px)', right: 0 } : { bottom: 'calc(100% + 6px)', right: 0 }
  return (
    <div ref={ref} className={`dk-anchor${cam ? ' dk-cam' : ''}`} style={{ zIndex: open ? 45 : 30, ...style }}>
      <div className={`dk-glass dk-tools h${mode === 'canvas' ? ' sh-ctx dk-ctx dk-draw' : ''}`}>
        <HoverTip label={state?.locked ? 'Keep tool active - on' : 'Keep tool active'} keys="Q" side={side}>
          <button className={`dk-b lock${state?.locked ? ' on' : ''}`} aria-label="Keep tool active" disabled={!editable} onClick={() => drawSend(link, { op: 'lock' })}>
            <Ph n={state?.locked ? 'LockSimple' : 'LockSimpleOpen'} size={16} />
          </button>
        </HoverTip>
        {tools.includes('hand') && btn('hand', tool === 'hand', () => pick('hand'))}
        <i className="dk-sep" />
        {tools.filter((t) => t !== 'hand').map((t) => btn(t, isOn(t), () => pick(t)))}
        {btn('more', !!inMore || open, () => setOpen((o) => !o), inMore ? TOOL[inMore].icon : undefined)}
        {mode === 'canvas' && <>
          <i className="dk-sep" />
          <HoverTip label="Copy path" keys="⇧P" side={side}>
            <button className="dk-b" aria-label="Copy path" onClick={onCopyPath}>{copied === 'path' ? <CheckIcon size={16} /> : <SignpostIcon size={16} />}</button>
          </HoverTip>
          <HoverTip label="Copy as image" keys="⇧I" side={side}>
            <button className="dk-b" aria-label="Copy as image" onClick={onCopyImage}>{copied === 'image' ? <CheckIcon size={16} /> : <ImagesSquareIcon size={16} />}</button>
          </HoverTip>
        </>}
        {mode === 'play' && comment && <><i className="dk-sep" />{comment}</>}
        {mode === 'play' && onCollapse && <>
          <i className="dk-sep" />
          <HoverTip label="Collapse toolbar" keys="⌘/" side={side}>
            <button className="dk-b" aria-label="Collapse toolbar" onClick={onCollapse}><PanelFilledIcon size={17} style={{ transform: 'rotate(90deg)' }} /></button>
          </HoverTip>
        </>}
      </div>
      {open && (
        <div ref={menuRef} className="sh-menu dk-menu" style={{ position: 'absolute', ...menuPos }}>
          {editable && left.map((t) => <MI key={t} icon={TOOL[t].icon} label={TOOL[t].label} k={TOOL[t].key} on={tool === t} onClick={() => pick(t)} />)}
          {editable && left.length > 0 && more.length > 0 && <div className="div" />}
          {editable && more.map((t) => <MI key={t} icon={TOOL[t].icon} label={TOOL[t].label} k={TOOL[t].key} on={isOn(t)} onClick={() => pick(t)} />)}
          {editable && <div className="div" />}
          {/* History arrives with its release; Marver is reached by @marver in a thread or the coding agent (spec 39, decision 2) */}
          <MI icon={<Ph n="ClockCounterClockwise" size={15} />} label="History" off />
          <MI icon={<Ph n="FilePng" size={15} />} label="Export as PNG" onClick={() => { setOpen(false); onExport('png') }} />
          <MI icon={<Ph n="FilePdf" size={15} />} label="Export as PDF" onClick={() => { setOpen(false); onExport('pdf') }} />
          {mode === 'play' && <MI icon={<ImagesSquareIcon size={15} />} label="Copy as image" k="⇧I" onClick={() => { setOpen(false); onCopyImage?.() }} />}
          {mode === 'canvas' && onTheme && <>
            <div className="div" />
            <MI icon={dark ? <SunIcon size={15} /> : <MoonIcon size={15} />} label={dark ? 'Light mode' : 'Dark mode'} k="⌥⇧D" onClick={() => { setOpen(false); onTheme() }} />
          </>}
          {mode === 'play' && <>
            <div className="div" />
            {onTheme && <MI icon={dark ? <SunIcon size={15} /> : <MoonIcon size={15} />} label={dark ? 'Light mode' : 'Dark mode'} k="⌥⇧D" onClick={() => { setOpen(false); onTheme() }} />}
            <MI icon={<Ph n="EyeSlash" size={15} />} label="Hide all UI" k="H" onClick={() => { setOpen(false); onHideUI?.() }} />
            <MI icon={<Ph n="ArrowLeft" size={15} />} label="Back to the canvas" k="esc" onClick={() => { setOpen(false); onBack?.() }} />
          </>}
        </div>
      )}
    </div>
  )
}
