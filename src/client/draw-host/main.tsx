/**
 * The draw host (spec 38) - runs inside every drawing frame's iframe (`/__mv/draw/?id=…&theme=…`).
 *
 * Loads the drawing (the dev API, or the published copy), mounts Excalidraw through the adapter, saves the person's
 * changes, applies everyone else's (HMR `sh:draw`), and keeps the shell's bar and panel in step (`sh:draw-state`) while
 * running the shell's commands (`sh:draw-cmd`). The shared bridge does theme, wheel, errors and the interact lease.
 */
import { createElement, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
// @ts-expect-error virtual module: null in dev; a published build inlines manifest+boards
import shData from 'virtual:sh-data'
import '../frame-host/bridge.js'
import './draw.css'
import { ROUTE } from '../const.ts'
import type { DrawCmd, DrawElement, DrawPatch, DrawSave, DrawState, DrawHeader } from '../../shared/draw-protocol.ts'
import { READ_ONLY_OPS } from '../../shared/draw-protocol.ts'
import { installCommentProvider } from './comments.ts'
import { DrawSync } from './sync.ts'
import { panelModel } from './state.ts'
import type { Engine, EngineSnapshot } from './adapter.tsx'
import { drawingStrokePlan, strokeCrop } from '../../shared/stroke.ts'

const params = new URLSearchParams(location.search)
const id = params.get('id') ?? ''
const gen = params.get('r') ?? ''
const WS = params.get('ws') ?? ''
const PUBLISHED = (shData as unknown) !== null
const w = window as unknown as Record<string, unknown>
// Excalidraw's fonts come from this canvas (offline, the Mac app, published) - set before the engine module loads
w.EXCALIDRAW_ASSET_PATH = `${location.origin}${ROUTE}/draw-assets/`
// the draw host decides what Escape means (Excalidraw finishing a line or leaving a text keeps it)
w.__mvOwnEscape = true

// Excalidraw ends any gesture in progress when its window gains focus (its "missed pointer-up" cleanup). In a frame
// the shell holds focus, so the first stroke's own press focuses this window and Excalidraw would drop the shape it
// just started. While a pointer is down, that focus event never reaches it (registered before Excalidraw mounts)
let pointerDown = false
addEventListener('pointerdown', () => { pointerDown = true }, true)
addEventListener('pointerup', () => { pointerDown = false }, true)
addEventListener('pointercancel', () => { pointerDown = false }, true)
addEventListener('focus', (e) => { if (pointerDown) e.stopImmediatePropagation() }, true)

let theme: 'light' | 'dark' = params.get('theme') === 'dark' ? 'dark' : 'light'
document.documentElement.dataset.theme = theme
document.documentElement.classList.toggle('dark', theme === 'dark')

const post = (msg: Record<string, unknown>) => { if (window.parent !== window) window.parent.postMessage(msg, location.origin) }
const docId = () => w.__mvBoot as string | undefined
const trusted = (e: MessageEvent) => e.source === window.parent && window.parent !== window && (!e.origin || e.origin === location.origin)
const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
const headers = (json = false): Record<string, string> => ({ ...(json ? { 'content-type': 'application/json' } : {}), 'x-mv-c': csrf(), ...(WS ? { 'x-mv-ws': WS } : {}) })
const apiUrl = (q = '') => `${ROUTE}/api/draw/${encodeURIComponent(id)}${q}`

interface Loaded { rev: number; header: DrawHeader; elements: DrawElement[]; files: Record<string, unknown>; background?: string }

// spec 39: the drawing answers the comment inspector for itself - installed now (the bridge reads it at each call), ready
// once the engine is
const live: { engine: Engine | null; header: DrawHeader; rev: () => number } = { engine: null, header: { rev: 0 }, rev: () => 0 }
const comments = installCommentProvider({ engine: () => live.engine, header: () => live.header, rev: () => live.rev(), post, id })

async function load(): Promise<Loaded> {
  if (PUBLISHED) {
    const r = await fetch(`${ROUTE}/draw-data/${id.split('/').map(encodeURIComponent).join('/')}.excalidraw`)
    if (!r.ok) throw new Error(`drawing "${id}" is not in this published canvas`)
    const f = await r.json()
    return { rev: f.marver?.rev ?? 0, header: f.marver ?? { rev: 0 }, elements: f.elements ?? [], files: f.files ?? {}, background: f.appState?.viewBackgroundColor }
  }
  const r = await fetch(apiUrl(), { headers: headers() })
  if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `drawing "${id}" could not be read (${r.status})`)
  return r.json()
}

function fail(message: string) {
  w.__mvFrameError = message
  w.__mvDrawReady = true          // a shot waits for ready - a failure is ready too (the error is what it reports)
  post({ type: 'sh:error', id, gen, boot: docId(), message })
  const root = document.getElementById('root')!
  root.innerHTML = `<div class="mv-draw-error"><b>drawing failed</b><div>${message.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)}</div></div>`
}

function Host({ data, DrawEngine }: { data: Loaded; DrawEngine: typeof import('./adapter.tsx').DrawEngine }) {
  // opened on its own (no shell around it) with ?edit=1: drawing mode from the start - tests and debugging
  const [edit, setEdit] = useState(window.parent === window && params.get('edit') === '1' && !PUBLISHED)
  const [th, setTh] = useState(theme)
  // spec 39 B1: comment mode picking in this drawing - its own flag, never `edit` (the tool pauses, the selection stays)
  const [picking, setPicking] = useState(false)
  const pickingRef = useRef(false)
  pickingRef.current = picking
  // spec 40: the Target over this drawing (`sh:laser`, its plumbing name) - it names and copies elements, so the tool
  // pauses as for a comment pick (a Target click never draws); the letters stay as they are (10.2's `on`)
  const [targeting, setTargeting] = useState(false)
  /** a shell menu is open over the drawing: arrows, Enter and Escape are the menu's (spec 39 B4) */
  const menuOpen = useRef(false)
  // where the last right-click was (the frame's viewport): Paste from the menu lands there, as Excalidraw's own does
  const menuAt = useRef<{ x: number; y: number } | null>(null)
  // B2: what moves the pins - the camera (panning), a gesture on an element, remote edits arriving
  const gesture = useRef(false)
  const remoteUntil = useRef(0)
  const moving = () => panning.current || gesture.current || Date.now() < remoteUntil.current
  live.header = data.header
  const engine = useRef<Engine | null>(null)
  const frameView = useRef<DrawHeader['view'] | null>(data.header.view ?? null)
  const sync = useRef<DrawSync | null>(null)
  const panning = useRef(false)
  const panTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const lastSent = useRef('')
  const queued = useRef(false)
  const editable = !PUBLISHED
  const editRef = useRef(edit)
  editRef.current = edit
  /** L pressed here (a drawing not being edited) and not yet released: its keyup goes up as the hold's end */
  const lHeld = useRef(false)
  // spec 40 10.2: while Excalidraw edits, its plain letters are its tools (V select, Q lock, S stroke, T text...) - the
  // shell's owned keys (keys.js, from the bridge) take only Esc, modified keys and the letters of a shell mode on now
  w.__mvYieldLetters = () => editRef.current && !pickingRef.current
  /** play's Hide all UI: null outside play (H is Excalidraw's hand there), else whether the UI is hidden */
  const uiHidden = useRef<boolean | null>(null)

  live.rev = () => sync.current?.rev ?? 0
  if (!sync.current) {
    sync.current = new DrawSync(() => engine.current, {
      put: async (body: DrawSave & { sid: string; seq: number }, keepalive?: boolean) => {
        const text = JSON.stringify(body)
        // keepalive (leaving, hiding) only fits a small body; a large one goes as an ordinary request
        const r = await fetch(apiUrl(), { method: 'PUT', headers: headers(true), body: text, keepalive: !!keepalive && text.length < 60_000 })
        if (!r.ok) throw new Error((await r.json().catch(() => null))?.error ?? `save refused (${r.status})`)
        return r.json()
      },
      since: async (rev: number) => {
        const r = await fetch(apiUrl(`?since=${rev}`), { headers: headers() })
        if (!r.ok) throw new Error(`catch-up refused (${r.status})`)
        const a = await r.json()
        return { rev: a.rev, patches: a.patches ?? [], disk: a.disk !== false }
      },
    }, data.rev, data.elements, editable)
    sync.current.knownFiles(Object.keys(data.files ?? {}))
  }

  // the state the shell's bar and panel show, at most once per animation frame, only when it changed
  const sendState = () => {
    if (queued.current) return
    queued.current = true
    requestAnimationFrame(() => {
      queued.current = false
      const eng = engine.current
      if (!eng) return
      const s = eng.appState()
      const model = panelModel(eng.elements() as any, s, editable && editRef.current)
      const v = eng.currentView(), fv = frameView.current
      const state: DrawState = {
        type: 'sh:draw-state', id, boot: docId(), mode: editRef.current ? 'edit' : 'view', editable,
        tool: s.activeTool?.type ?? 'selection', locked: !!s.activeTool?.locked,
        sel: model.sel, sections: model.sections, props: model.props, used: model.used, paper: paperOf(s.viewBackgroundColor, theme === 'dark'),
        zoom: s.zoom?.value ?? 1,
        canUndo: eng.canUndo(), canRedo: eng.canRedo(),
        panning: panning.current, map: { content: eng.contentBox(), view: eng.viewBox() },
        offFrameView: !fv ? false : Math.abs(v.x - fv.x) > 1 || Math.abs(v.y - fv.y) > 1 || Math.abs(v.zoom - fv.zoom) > 0.005,
        rev: sync.current!.rev, pending: sync.current!.pending,
        ...(pickingRef.current ? { picking: true } : {}),
      }
      const key = JSON.stringify(state)
      if (key === lastSent.current) return
      lastSent.current = key
      post(state as unknown as Record<string, unknown>)
    })
  }
  sync.current.onState = sendState
  sync.current.onError = (message) => post({ type: 'sh:draw-error', id, message })

  const lastScroll = useRef('')
  // spec 39 A6: Excalidraw opened its right-click menu - the shell draws Marver's instead (its rows: Excalidraw's own
  // actions as they apply now, plus the comment the point would take); Excalidraw's own is closed at once
  const openMenu = () => {
    const eng = engine.current
    const m = eng?.menu()
    if (!eng || !m) return
    eng.closeMenu()
    // its keys are the menu's from now (the shell confirms with op 'menu' a paint later - a quick arrow must not nudge)
    menuOpen.current = true
    menuAt.current = { x: m.left, y: m.top }
    // shape or paper by the drawing's own hit (Excalidraw's view mode calls everything paper); a view-only drawing's rows
    // are the read-only ones, on the element right-clicked (view mode has no selection)
    const anchor = comments.anchorFor(m.left, m.top) as any
    const hitId: string | undefined = anchor?.el?.draw?.id
    const live = editable && editRef.current
    const rows = live ? m.rows : hitId ? [{ name: 'copyAsPng', labelKey: '' }, { name: 'copyText', labelKey: '' }] : [{ name: 'copyAsPng', labelKey: '' }]
    const selNow = eng.appState()?.selectedElementIds ?? {}
    const sel = Object.keys(selNow).filter((k) => selNow[k])
    post({ type: 'sh:draw-menu', id, rows, element: !!hitId, hitId, sel, point: { x: m.left, y: m.top }, anchor, editable: live })
  }
  const onChange = (snap: EngineSnapshot) => {
    if (snap.appState?.contextMenu) { openMenu(); return }
    sync.current!.changed()
    const s = snap.appState
    const scroll = `${s.scrollX}|${s.scrollY}|${s.zoom?.value}`
    if (scroll !== lastScroll.current) {
      if (lastScroll.current) {
        panning.current = true
        if (panTimer.current) clearTimeout(panTimer.current)
        panTimer.current = setTimeout(() => { panning.current = false; sendState(); comments.changed(moving()) }, 700)
      }
      lastScroll.current = scroll
    }
    sendState()
    comments.changed(moving())
  }

  useEffect(() => {
    const onMsg = (e: MessageEvent) => {
      if (!trusted(e)) return
      const m = e.data
      if (m?.type === 'sh:interactive') {
        setEdit(!!m.on && editable)
        // drawing mode takes the keyboard at once (Excalidraw's letters work from the first key)
        if (m.on && editable) { try { window.focus(); (document.querySelector('.excalidraw') as HTMLElement | null)?.focus({ preventScroll: true }) } catch { /* not allowed: the first click focuses */ } }
        if (!m.on) { void sync.current!.flush(); engine.current?.view('frame', frameView.current) }
      }
      else if (m?.type === 'sh:set-theme') { theme = m.theme === 'dark' ? 'dark' : 'light'; setTh(theme) }
      // comment mode (the inspector takes the clicks; the drawing pauses its tool while it is on)
      else if (m?.type === 'sh:pick') setPicking(!!m.on)
      else if (m?.type === 'sh:laser') setTargeting(!!m.on)
      else if (m?.type === 'sh:draw-crisp') crisp(m.scale)
      else if (m?.type === 'sh:draw-cmd') run(m as DrawCmd)
    }
    addEventListener('message', onMsg)
    // what others changed (the dev server's merged revs)
    const hot = import.meta.hot
    const onPatch = (p: DrawPatch) => {
      if (p.frame !== id) return
      if (p.header?.view !== undefined) frameView.current = p.header.view ?? null
      if (p.header) live.header = { ...live.header, ...p.header }
      // remote and agent edits: pins move with them and land once they stop (300 ms after the last)
      remoteUntil.current = Date.now() + 300
      setTimeout(() => comments.changed(moving()), 320)
      sync.current!.receive(p)
    }
    hot?.on('sh:draw', onPatch)
    // a rev may have landed while the socket was down (decision 8); the first catch-up runs once the engine is ready
    const onConnect = () => sync.current!.resync()
    hot?.on('vite:ws:connect', onConnect)
    const hide = () => { if (document.visibilityState === 'hidden') void sync.current!.flush(true) }
    document.addEventListener('visibilitychange', hide)
    addEventListener('pagehide', () => void sync.current!.flush(true))
    return () => { removeEventListener('message', onMsg); hot?.off?.('sh:draw', onPatch); document.removeEventListener('visibilitychange', hide) }
  }, [])

  // Escape: Excalidraw keeps it while it is finishing something (a line, a text, a crop); otherwise it leaves drawing mode.
  // Play's keys come back to the shell: ⌘\ and ⌘/ (collapse), and H while the UI is hidden (reveal)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const typing = !!engine.current?.appState()?.editingTextElement || (e.target as HTMLElement)?.closest?.('textarea, input') || e.isComposing
      // a shell menu over the drawing (spec 39 B4): its keys, never the drawing's (arrows would nudge, Enter would edit)
      if (menuOpen.current && ['ArrowUp', 'ArrowDown', 'Enter', 'Escape'].includes(e.key)) {
        e.preventDefault(); e.stopPropagation()
        post({ type: 'sh:draw-key', key: e.key === 'ArrowUp' ? 'menu-up' : e.key === 'ArrowDown' ? 'menu-down' : e.key === 'Enter' ? 'menu-enter' : 'menu-close' })
        return
      }
      // C, ⇧C, ⇧T are the shell's inside a drawing (spec 39 B4, amends spec 38 decisions 19-20; ⇧T was ⇧L until spec
      // 40): comment mode, pins, comment outlines - Excalidraw uses C only with Alt, and its T (text) matches the exact
      // case, so ⇧T is free. The message keeps its plumbing name, 'laser-comment'
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.code === 'KeyC') { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:draw-key', key: e.shiftKey ? 'pins' : 'comments' }); return }
      if (!typing && e.shiftKey && !e.metaKey && !e.ctrlKey && !e.altKey && e.code === 'KeyT') { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:draw-key', key: 'laser-comment' }); return }
      // the laser (spec 40 10.2): K, Excalidraw's own laser key, turns on the shell's laser - one laser, the same trail on
      // every frame - and Excalidraw's own tool never runs. L too where L is not Excalidraw's line: a drawing not being
      // edited (a published one in play). With the laser on, L and Esc are the shell's owned keys (keys.js, above)
      // K is a direct toggle (as Excalidraw's own); L is the shell's press/release machine (10.1): its press goes up as a
      // press - held, a stroke drawn, its release turns the laser off again - and its release follows as `sh:keyup`,
      // latched here until it comes (or cancelled when the drawing loses the keyboard first)
      if (!typing && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey && (e.code === 'KeyK' || (e.code === 'KeyL' && !editRef.current))) {
        e.preventDefault(); e.stopPropagation()
        if (e.code === 'KeyL') { lHeld.current = true; post({ type: 'sh:draw-key', key: 'laser', code: e.code, press: true, repeat: e.repeat }) }
        else if (!e.repeat) post({ type: 'sh:draw-key', key: 'laser', code: e.code })
        return
      }
      if ((e.metaKey || e.ctrlKey) && (e.key === '\\' || e.key === '/') && !typing) { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:draw-key', key: e.key === '/' ? 'toolbar' : 'panel' }); return }
      // ⌥⇧D - the theme (Excalidraw's own key for it): D alone stays the diamond inside a drawing (Nic, 26 Nov)
      if (e.altKey && e.shiftKey && !e.metaKey && !e.ctrlKey && e.code === 'KeyD' && !typing) { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:draw-key', key: 'theme' }); return }
      // H in play: Hide all UI, as play's menus say (Nic, 26 Nov) - reveal when hidden
      if (uiHidden.current !== null && !typing && !e.metaKey && !e.ctrlKey && !e.altKey && e.key.toLowerCase() === 'h') { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:draw-key', key: uiHidden.current ? 'reveal' : 'hide' }); return }
      if (e.key !== 'Escape') return
      const s = engine.current?.appState()
      const busy = s && (s.editingTextElement || s.newElement || s.multiElement || s.editingLinearElement || s.croppingElementId || s.openDialog || s.openPopup || s.contextMenu)
      if (busy) return
      // comment mode or a view-only drawing (published, at rest): the shell decides - comments close first (spec 39 B4)
      if (pickingRef.current || !editRef.current) { e.preventDefault(); e.stopPropagation(); post({ type: 'sh:exit-interact', comments: true }); return }
      e.preventDefault(); e.stopPropagation()
      void sync.current!.flush()
      post({ type: 'sh:exit-interact' })
    }
    // L's release (latched at its press, above), and its loss with the keyboard
    const onKeyUp = (e: KeyboardEvent) => { if (lHeld.current && e.code === 'KeyL') { lHeld.current = false; post({ type: 'sh:keyup', key: 'l', code: 'KeyL' }) } }
    const lose = () => { if (lHeld.current) { lHeld.current = false; post({ type: 'sh:keyup', key: 'l', code: 'KeyL', cancel: true }) } }
    addEventListener('keydown', onKey, true)
    addEventListener('keyup', onKeyUp, true)
    addEventListener('blur', lose)
    addEventListener('pagehide', lose)
    return () => { removeEventListener('keydown', onKey, true); removeEventListener('keyup', onKeyUp, true); removeEventListener('blur', lose); removeEventListener('pagehide', lose) }
  }, [])

  const run = (c: DrawCmd) => {
    const eng = engine.current
    if (!eng) return
    if (c.op === 'flush') { void sync.current!.flush().then(() => post({ type: 'sh:draw-flushed', id })); return }
    if (c.op === 'ui') { uiHidden.current = c.hidden; return }
    if (c.op === 'menu') { menuOpen.current = !!c.open; return }
    // calm updates (RC 0.39): the shell counts this live document as showing a revision only once it says so
    if (c.op === 'current') { void sync.current!.confirm().then((ok) => { if (ok) post({ type: 'sh:draw-current', id, ask: c.ask }) }); return }
    if (c.op === 'menu-data') { void menuData(eng, c.what, c.dark ?? theme === 'dark', c.rid, c.ids); return }
    if (c.op === 'stroke-picture') { void strokePicture(eng, c); return }
    if (c.op === 'reveal') { comments.reveal(c.anchor as any); return }
    if (c.op === 'focus') { try { window.focus(); (document.querySelector('.excalidraw') as HTMLElement | null)?.focus({ preventScroll: true }) } catch { /* the next click focuses */ } return }
    // a view-only drawing runs only the commands that change nothing (spec 39 B2)
    if (!editable && !READ_ONLY_OPS.has(c.op)) return
    switch (c.op) {
      case 'tool': eng.setTool(c.tool); break
      case 'lock': eng.toggleLock(); break
      case 'action': eng.run(c.name, c.value); break
      case 'undo': eng.undo(); break
      case 'redo': eng.redo(); break
      case 'insert-image': eng.insertImage(); break
      case 'mode': setEdit(c.edit && editable); break
      case 'view':
        if (c.v === 'save') { const v = eng.currentView(); frameView.current = v; sync.current!.header({ view: v }) }
        else eng.view(c.v, frameView.current)
        break
      case 'export': void exportAs(eng, c.format, c.dark ?? theme === 'dark', c.rid); break
      case 'paste': eng.paste(c.text, c.files, menuAt.current ?? undefined); break
      case 'delete-ids': eng.deleteIds(c.ids); break
    }
    sendState()
  }

  /** what a right-click clipboard row writes (spec 39 B8): the shell writes it, inside the person's click */
  async function menuData(eng: Engine, what: 'copy' | 'svg' | 'text' | 'png', dark: boolean, rid: string, given?: string[]) {
    try {
      if (what === 'copy') { post({ type: 'sh:draw-menu-data', id, rid, mime: 'text/plain', data: eng.clipboardJson(given) }); return }
      if (what === 'text') { post({ type: 'sh:draw-menu-data', id, rid, mime: 'text/plain', data: eng.selectionText(given) }); return }
      if (what === 'svg') { post({ type: 'sh:draw-menu-data', id, rid, mime: 'text/plain', data: await eng.selectionSvg(dark) }); return }
      const sel = eng.appState()?.selectedElementIds ?? {}
      const ids = given?.length ? given : Object.keys(sel).filter((k) => sel[k])
      const { blob } = await eng.exportPng(dark, ids.length ? ids : undefined)
      post({ type: 'sh:draw-menu-data', id, rid, mime: 'image/png', blob })
    } catch (err) { post({ type: 'sh:draw-menu-data', id, rid, error: (err as Error).message }) }
  }

  /** A laser stroke's picture (spec 40 10.14): the drawing's own export with the stroke drawn on it (temporary elements,
   *  never in the drawing) - its runs and marks in drawing units, a mark naming its element boxed by that element's
   *  geometry; at the zoom it was seen at, its crop at least 480 px (no crop: the whole drawing, an end picture) */
  async function strokePicture(eng: Engine, c: Extract<DrawCmd, { op: 'stroke-picture' }>) {
    try {
      const ok = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
      const runs = (Array.isArray(c.runs) ? c.runs : []).slice(0, 256).map((r) => (Array.isArray(r) ? r : []).flatMap((p) => (Array.isArray(p) && ok(p[0]) && ok(p[1]) ? [[p[0], p[1]] as [number, number]] : []))).filter((r) => r.length)
      const marks = (Array.isArray(c.marks) ? c.marks : []).slice(0, 64).flatMap((m) => {
        const g = !m?.rect && typeof m?.id === 'string' ? eng.geo(m.id) : null
        const rect = m?.rect && ok(m.rect.x) && ok(m.rect.y) && ok(m.rect.w) && ok(m.rect.h) ? m.rect : g ? { x: g.x, y: g.y, w: g.w, h: g.h } : null
        // a crossed one's number where the stroke met it (`pos`, drawing units) - else along the runs
        const pos = m?.crossed === true && m.pos && ok(m.pos.x) && ok(m.pos.y) ? { x: m.pos.x, y: m.pos.y } : null
        return Number.isInteger(m?.n) && rect ? [{ n: m.n, rect, ...(m.crossed === true ? { crossed: true as const, ...(pos ? { pos } : {}) } : {}) }] : []
      })
      if (!runs.length && !marks.length) throw new Error('nothing to draw')
      const asked = c.crop && ok(c.crop.x) && ok(c.crop.y) && ok(c.crop.w) && ok(c.crop.h) && c.crop.w > 0 && c.crop.h > 0 ? c.crop : undefined
      const stroke = strokeCrop(runs, marks)
      const content = eng.contentBox()
      const all = content && stroke ? { x: Math.min(content.x, stroke.x), y: Math.min(content.y, stroke.y), w: Math.max(content.x + content.w, stroke.x + stroke.w) - Math.min(content.x, stroke.x), h: Math.max(content.y + content.h, stroke.y + stroke.h) - Math.min(content.y, stroke.y) } : content ?? stroke
      const plan = drawingStrokePlan(asked, eng.camera().zoom, all)
      const starts = Array.isArray(c.starts) ? c.starts.filter((i) => Number.isInteger(i) && i >= 0 && i < runs.length) : undefined
      const { blob, scale } = await eng.exportStroke(c.dark ?? theme === 'dark', { runs, marks, ...(plan.crop ? { crop: plan.crop } : {}), ...(starts?.length ? { starts } : {}), scale: plan.scale })
      post({ type: 'sh:draw-stroke-picture', id, rid: c.rid, blob, scale })
    } catch (err) { post({ type: 'sh:draw-stroke-picture', id, rid: c.rid, error: (err as Error).message }) }
  }

  async function exportAs(eng: Engine, format: 'png' | 'svg' | 'clipboard', dark: boolean, rid?: string) {
    try {
      if (format === 'svg') { const svg = await eng.exportSvg(dark); post({ type: 'sh:draw-export', id, rid, format, data: svg }); return }
      const { blob, scale } = await eng.exportPng(dark)
      if (format === 'clipboard') {
        try { await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]); post({ type: 'sh:draw-export', id, rid, format, ok: true }); return }
        catch { /* not focused here: the shell writes it */ }
      }
      post({ type: 'sh:draw-export', id, rid, format, blob, scale })
    } catch (err) { post({ type: 'sh:draw-error', id, rid, message: `export failed: ${(err as Error).message}` }) }
  }

  // crisp at the canvas's zoom: the engine's pixel ratio follows the camera's scale (capped), re-rendered on settle
  const nativeDpr = useRef(window.devicePixelRatio || 1)
  const crisp = (scale: number) => {
    const s = Number.isFinite(scale) && scale > 1 ? Math.min(scale, 4 / nativeDpr.current) : 1
    const next = Math.min(4, nativeDpr.current * Math.max(1, s))
    if (Math.abs((window.devicePixelRatio || 1) - next) < 0.05) return
    Object.defineProperty(window, 'devicePixelRatio', { configurable: true, get: () => next })
    window.dispatchEvent(new Event('resize'))
    engine.current?.rerender()
  }

  return createElement(DrawEngine, {
    initial: { elements: data.elements, files: data.files, view: data.header.view ?? null, background: data.background },
    theme: th, edit, editable, picking: picking || targeting,
    onReady: (eng: Engine) => {
      engine.current = eng
      live.engine = eng
      // a handle for tests and `marver shot`: the engine, the sync, and readiness (spec 38 decision 22)
      w.__mvDraw = { engine: eng, sync: sync.current, ready: true, setEdit: (on: boolean) => setEdit(on && editable) }
      // what arrived before the engine applies now, then the first catch-up (a rev between the load and the socket)
      sync.current!.ready()
      sync.current!.resync()
      void document.fonts.ready.then(() => { w.__mvDrawReady = true })
      post({ type: 'sh:ready', id, gen, boot: docId(), doc: document.querySelector('meta[name="mv-doc"]')?.getAttribute('content') ?? '', meta: { kind: 'draw' } })
      sendState()
    },
    onChange,
    onPointerDown: () => { sync.current!.pointer(true); gesture.current = true },
    onPointerUp: () => { sync.current!.pointer(false); gesture.current = false; comments.changed(moving()) },
  })
}

async function boot() {
  try {
    const [data, mod] = await Promise.all([load(), import('./adapter.tsx')])
    createRoot(document.getElementById('root')!).render(createElement(Host, { data, DrawEngine: mod.DrawEngine }))
  } catch (err) {
    fail((err as Error).message)
  }
}
boot()

/** The paper as Excalidraw draws it: in dark its canvas wears invert(93%) hue-rotate(180deg), so white is #121212 - the
 *  same filter applied here (the hue rotation undoes the inversion's hue flip, so only lightness turns). */
function paperOf(bg: string | undefined, dark: boolean): string {
  const c = (bg ?? '#ffffff').toLowerCase()
  if (!dark) return c
  const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(c.length === 4 ? `#${c[1]}${c[1]}${c[2]}${c[2]}${c[3]}${c[3]}` : c)
  if (!m) return '#121212'
  const [r, g, b] = m.slice(1).map((h) => parseInt(h, 16))
  // invert(93%) per channel, then a 180° hue turn: keep the inverted lightness, take the original hue
  const inv = (v: number) => Math.round(v * 0.07 + (255 - v) * 0.93)
  const l = (Math.max(r, g, b) + Math.min(r, g, b)) / 2, li = (Math.max(inv(r), inv(g), inv(b)) + Math.min(inv(r), inv(g), inv(b))) / 2
  const k = l === 0 ? 0 : li / l
  const to = (v: number) => Math.max(0, Math.min(255, Math.round(v * k))).toString(16).padStart(2, '0')
  return `#${to(r)}${to(g)}${to(b)}`
}
