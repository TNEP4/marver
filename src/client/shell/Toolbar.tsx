/**
 * Shared top-right toolbar pieces (prototype-review Phase 1). The canvas pill and the
 * prototype pill render the SAME controls so they never drift: laser / comment buttons
 * (store-level, zero coupling), a Hide-UI toggle (one shared body class), and controlled
 * Device / Theme dropdowns whose wiring stays local to each surface (canvas mutates
 * selection/board; play mutates play.device/theme). usePopover + Popover live here too so
 * both App and Play share the popover chrome.
 */
import { toggleCommentMode, OWNER_READ_ONLY } from './comment-keys.ts'
import { createPortal } from 'react-dom'
import { useEffect, useRef, useState, type ReactNode } from 'react'
import { useStore, CONFIG, SOURCE_REVEALED, stoppedFor } from './store.ts'
import { STOPPED_TIP, useStopped } from './api.ts'
import { NO_COMMENTS_HERE, useComments } from './comments-store.ts'
import { UNPLACED } from './hash.ts'
import { Tip } from './Tip.tsx'
import { cmd } from './commands.ts'
import { CaretIcon, CheckIcon, CommentIcon, DevicesIcon, ExLaserIcon, EyeSlashIcon, FrameCornersIcon, LaserIcon, MoonIcon, SlideFrameIcon, SunIcon } from './icons.tsx'
import { toggleLaser, useLaser } from './laser.ts'
import { deviceIcon, deviceLabel } from './devices.tsx'

const commentsStore = () => useComments.getState()

/** Shared popover machinery: trigger position, outside-click close, portal to the app
 *  root (glass never nests - a nested backdrop-filter cannot sample the page). */
export function usePopover() {
  const [open, setOpen] = useState(false)
  const [pos, setPos] = useState({ left: 0, top: 0 })
  const boxRef = useRef<HTMLDivElement>(null)
  const menuRef = useRef<HTMLDivElement>(null)
  const toggle = () => {
    if (!open && boxRef.current) {
      const r = boxRef.current.getBoundingClientRect()
      setPos({ left: r.left, top: r.bottom + 10 })
    }
    setOpen(!open)
  }
  useEffect(() => {
    if (!open) return
    const close = (e: PointerEvent) => {
      const t = e.target as globalThis.Node
      if (!boxRef.current?.contains(t) && !menuRef.current?.contains(t)) setOpen(false)
    }
    window.addEventListener('pointerdown', close)
    return () => window.removeEventListener('pointerdown', close)
  }, [open])
  return { open, setOpen, pos, boxRef, menuRef, toggle }
}

export function Popover({ pop, children, dark }: { pop: ReturnType<typeof usePopover>; children: ReactNode; dark?: boolean }) {
  const app = document.querySelector('.sh-app')
  if (!pop.open || !app) return null
  return createPortal(
    <div className={`sh-menu${dark ? ' sh-menu-dark' : ''}`} ref={pop.menuRef} style={{ left: pop.pos.left, top: pop.pos.top }}>{children}</div>,
    app,
  )
}

// ---- Hide UI: one shared, binary body class (canvas + prototype) ---------------------
// The state IS the body class - one source of truth for both pills, so they can never
// desync. Not persisted, so a page refresh always restores the chrome (the safety net
// for a forgotten shortcut). setHideUI is the only writer; useHideUI subscribes.

const hideListeners = new Set<() => void>()
export const isHideUI = () => document.body.classList.contains('sh-hide-ui')
export function setHideUI(on: boolean) {
  if (on === isHideUI()) return
  document.body.classList.toggle('sh-hide-ui', on)
  hideListeners.forEach((f) => f())
}
export const toggleHideUI = () => setHideUI(!isHideUI())
/** Told at every toggle, in its own turn (the recorder's `hide-ui` mode, spec 30 #25). Returns the unsubscribe. */
export const onHideUI = (f: () => void) => { hideListeners.add(f); return () => { hideListeners.delete(f) } }
export function useHideUI() {
  const [on, setOn] = useState(isHideUI)
  useEffect(() => {
    const f = () => setOn(isHideUI())
    hideListeners.add(f)
    return () => { hideListeners.delete(f) }
  }, [])
  return on
}

// ---- shared controls ----------------------------------------------------------------

/** Two-row shortcut tooltip: one action per row, key right-aligned - the provenance
 *  tooltip's bold-value/muted-key language, shared by every two-shortcut button. */
function TipRows({ rows }: { rows: [string, string][] }) {
  return (
    <span className="sh-tip-rows">
      {rows.map(([label, key]) => <span className="r" key={key}><b>{label}</b><span>{key}</span></span>)}
    </span>
  )
}

/** The Target toggle (spec 40: today's "laser", renamed where a person reads it - `LaserButton`, `s.laser` and
 *  `sh:laser` are its plumbing names) - store-level, identical on canvas and prototype. The per-surface code
 *  broadcasts sh:laser to its frame(s); this only flips the flag (and drops comment mode,
 *  since the two are one-at-a-time). */
export function LaserButton() {
  const laser = useStore((s) => s.laser)
  const laserInspect = useStore((s) => s.laserInspect)
  // stripped build: the paths are not in the bundle, so the button that would
  // copy them has nothing honest to offer
  if (!SOURCE_REVEALED) return null
  return (
    <Tip side="bottom" label={<TipRows rows={[['Target', 'T'], ['Inspect', '⌥T'], ['Comment outlines', '⇧T']]} />}>
      <button className={`sh-pill-btn${laser ? ' on' : ''}`} data-laser={laser ? (laserInspect ? 'inspect' : 'pointer') : 'off'} onClick={(e) => {
        cmd(e.altKey ? 'inspect' : 'laser', { via: 'click', in: 'pill' })
        commentsStore().setMode(false)
        useStore.getState().toggleLaser(e.altKey)
      }}><LaserIcon size={16} /></button>
    </Tip>
  )
}

/** The laser (spec 40 section 4): the red pointer, beside the Target - on every canvas, a published one too (it needs
 *  no source). The pill is all it changes; the layer (laser-layer.ts) draws. */
export function LaserPenButton() {
  const on = useLaser((s) => s.on)
  return (
    <Tip side="bottom" label={<><b>Laser</b><span>L</span></>}>
      <button className={`sh-pill-btn${on ? ' on' : ''}`} data-laser-pen={on ? 'on' : 'off'} aria-label="Laser" aria-pressed={on}
        onClick={() => toggleLaser({ via: 'click', in: 'pill' })}><ExLaserIcon size={17} /></button>
    </Tip>
  )
}

/** Comment toggle - store-level, identical on canvas and prototype.
 *  A viewer whose role stops at view on this board sees the LOCKED capability:
 *  the honest message ("not available for you yet") and the Ask-to-comment
 *  path into the owner's request queue (04-solution §2.35). */
export function CommentButton() {
  const commentMode = useComments((s) => s.commentMode)
  const show = useComments((s) => s.show)
  const me = useComments((s) => s.me)
  const myBoards = useComments((s) => s.myBoards)
  const board = useStore((s) => s.board)
  const asked = useRef(0)
  const stopped = useStopped()
  const owner = useComments((s) => s.owner)
  const lockedOut = !!me && !!myBoards && myBoards[board] === 'view'
  // the canvas stopped (spec 28 A1.11): off, saying why - a comment could not be sent
  if (stopped && !commentMode) {
    return (
      <Tip side="bottom" label={<div className="sh-tip-lines"><b>Comments need the canvas running</b><small>{STOPPED_TIP}</small></div>}>
        <button className="sh-pill-btn off" aria-disabled="true" data-stopped="" onClick={() => { const h = cmd('comments', { via: 'click', in: 'pill' }); stoppedFor('Comments need the canvas running'); h.noop('stopped') }}><CommentIcon size={16} /></button>
      </Tip>
    )
  }
  if (lockedOut && owner) {
    // the owner asks no one: the board is published view only, and publish.json says so (0.43 RC)
    return (
      <Tip side="bottom" label={<><b>This board is published view only</b><span>publish.json decides</span></>}>
        <button className="sh-pill-btn" style={{ opacity: .55 }} data-read-only="" onClick={() => {
          cmd('comments', { via: 'click', in: 'pill' }).noop('readonly')
          useStore.getState().toast(OWNER_READ_ONLY)
        }}><CommentIcon size={16} /></button>
      </Tip>
    )
  }
  if (lockedOut) {
    return (
      <Tip side="bottom" label={<><b>Commenting is not available for you yet</b><span>click to ask the owner</span></>}>
        <button className="sh-pill-btn" style={{ opacity: .55 }} onClick={() => {
          const s = useStore.getState()
          const h = cmd('ask-to-comment', { via: 'click', in: 'pill' })
          if (Date.now() - asked.current < 8000) { h.noop('too-soon'); return }
          asked.current = Date.now()
          void commentsStore().askToComment().then((ok) => {
            if (ok) h.done(); else h.fail('api')
            s.toast(ok ? 'asked the owner for comment access - they decide' : 'could not send the request - try again')
          }, (e: unknown) => { h.fail('api'); throw e })
        }}><CommentIcon size={16} /></button>
      </Tip>
    )
  }
  return (
    <Tip side="bottom" label={<TipRows rows={[['Comment', 'C'], [show ? 'Hide pins' : 'Show pins', '⇧C']]} />}>
      <button className={`sh-pill-btn${commentMode ? ' on' : ''}`} onClick={() => { toggleCommentMode({ via: 'click', in: 'pill' }) }}><CommentIcon size={16} /></button>
    </Tip>
  )
}

/** Hide-UI toggle - the dedicated binary control (no auto-fade, no hover-reveal). Its
 *  tooltip carries the way back; H is the shortcut, wired per-surface. */
export function HideUIButton() {
  const on = useHideUI()
  return (
    <Tip side="bottom" label={<><b>Hide all UI</b><span>press H to reveal</span></>}>
      <button className={`sh-pill-btn${on ? ' on' : ''}`} onClick={() => { cmd('hide-ui', { via: 'click', in: 'pill' }); toggleHideUI() }}><EyeSlashIcon size={16} /></button>
    </Tip>
  )
}

/** Controlled device dropdown. `value` is the active device name ('fill' allowed when
 *  includeFill), null = default/mixed. The trigger + menu chrome is shared; the adapter
 *  owns what select does. */
export function DevicePicker({ value, onSelect, includeDefault, includeFill, includeSlide, stageOnly, hint, dark }: {
  value: string | null
  onSelect: (name: string | null) => void
  includeDefault?: boolean
  includeFill?: boolean
  /** slides mode: the slide's own stage, fit to the window, as a first-class device */
  includeSlide?: boolean
  /** slides mode: a slide is a fixed stage - only the stage views (slide, fill), no viewports */
  stageOnly?: boolean
  hint?: ReactNode
  dark?: boolean
}) {
  const pop = usePopover()
  const entries = stageOnly ? [] : Object.entries(CONFIG.viewports)
  const pick = (name: string | null) => { onSelect(name); pop.setOpen(false) }
  const triggerIcon = value === 'fill' ? <FrameCornersIcon size={16} /> : value === 'slide' ? <SlideFrameIcon size={16} /> : deviceIcon(value, 16)
  return (
    <div className="sh-theme" ref={pop.boxRef}>
      <Tip side="bottom" label={<><b>Device view</b>{hint && <span>{hint}</span>}</>}>
        <button className="sh-pill-btn" onClick={pop.toggle}>
          {triggerIcon}
          <CaretIcon size={11} style={{ transform: pop.open ? 'rotate(180deg)' : undefined }} />
        </button>
      </Tip>
      <Popover pop={pop} dark={dark}>
        {includeSlide && <>
          <button onClick={() => pick('slide')} title="the slide's own size, fit to the window">
            <SlideFrameIcon size={15} /><span>Slide</span>
            {value === 'slide' && <CheckIcon size={13} className="chk" />}
          </button>
          <i className="div" />
        </>}
        {includeDefault && <>
          <button onClick={() => pick(null)}>
            <DevicesIcon size={15} /><span>Default</span><kbd>0</kbd>
            {value === null && <CheckIcon size={13} className="chk" />}
          </button>
          <i className="div" />
        </>}
        {entries.map(([name, vp], i) => (
          <button key={name} onClick={() => pick(name)} title={`${vp.width} × ${vp.height}`}>
            {deviceIcon(name)}<span className="dev-label">{deviceLabel(name)}</span><kbd>{i < 9 ? i + 1 : ''}</kbd>
            {value === name && <CheckIcon size={13} className="chk" />}
          </button>
        ))}
        {includeFill && <button onClick={() => pick('fill')}>
          <FrameCornersIcon size={15} /><span>Fill window</span><kbd>{Object.keys(CONFIG.viewports).length + 1}</kbd>
          {value === 'fill' && <CheckIcon size={13} className="chk" />}
        </button>}
      </Popover>
    </div>
  )
}

/** Controlled theme dropdown. `value` drives the trigger (the level the picker acts on -
 *  the scope MAJORITY on the canvas); `checked` is the menu tick and can differ (undefined
 *  = tick `value`; null = tick nothing, e.g. a mixed selection). onSelect owns the write. */
export function ThemePicker({ value, checked, onSelect, hint, dark }: { value: string; checked?: string | null; onSelect: (t: string) => void; hint?: ReactNode; dark?: boolean }) {
  const pop = usePopover()
  const pick = (t: string) => { onSelect(t); pop.setOpen(false) }
  const tick = checked === undefined ? value : checked
  return (
    <div className="sh-theme" ref={pop.boxRef}>
      <Tip side="bottom" label={<><b>Theme</b>{hint && <span>{hint}</span>}</>}>
        <button className="sh-pill-btn" onClick={pop.toggle}>
          {value === 'dark' ? <MoonIcon size={16} /> : <SunIcon size={16} />}
          <CaretIcon size={11} style={{ transform: pop.open ? 'rotate(180deg)' : undefined }} />
        </button>
      </Tip>
      <Popover pop={pop} dark={dark}>
        {CONFIG.themes.map((t) => (
          <button key={t} onClick={() => pick(t)}>
            {t === 'dark' ? <MoonIcon size={15} /> : <SunIcon size={15} />}
            <span>{t}</span>
            {tick === t && <CheckIcon size={13} className="chk" />}
          </button>
        ))}
      </Popover>
    </div>
  )
}
