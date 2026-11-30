/**
 * Focus review (spec 41 section 4): the run's pages over the whole window, black in both themes. Mounted once beside
 * the panels (JamSurface); drawn while `useJamUi.focus`. Its keys run in jam-focus-keys.ts's row of `jamKey`, never in a
 * listener of its own (a Space hold's keyup, blur and visibilitychange only end the hold).
 *
 * `FocusView` draws it from props (the Jam gallery draws it alone, test/fixtures/jam-gallery/scenes-c.tsx); `JamFocus`
 * feeds it from the stores and owns what the overlay does to the page around it: the shell behind it `inert`, the
 * keyboard's focus moved in and given back, the Space hold ended, the pictures loaded ahead.
 */
import { useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { HARNESS } from './Comments.tsx'
import { FocusView } from './focus-view.tsx'
import { useJamUi } from './jam-state.ts'
import { useJamQueue, type JamCard } from './jam-queue.ts'
import { useComments } from './comments-store.ts'
import { picture } from './jam-pictures.ts'
import { focusCard, focusClose, focusDecide, focusFeedback, focusFrames, focusMenu, focusPage, focusPages, focusQuickFix, focusSetView, focusShowCapture, focusThread, focusView, useFocusUi } from './jam-focus-keys.ts'
import { summaryLine, tally } from './review-sequence.ts'
import type { CmdOpts } from './commands.ts'

const CLICK: CmdOpts = { via: 'click', in: 'shell' }

// ---- from the stores ------------------------------------------------------------------------------------------------

/** "0:47", "1:05:02" - a run's working time as its tile's clock showed it. */
const clock = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`
}

/** The children of `.sh-app` other than the overlay (and the tooltips): made `inert` while focus review is open, new
 *  ones too (a panel that re-mounts for the next review), and given back as they were on close. */
function useInertBehind(on: boolean, root: HTMLElement | null) {
  useEffect(() => {
    const app = document.querySelector('.sh-app')
    if (!on || !app || !root) return
    const made: Element[] = []
    const take = (el: Element) => {
      if (el === root || el.classList.contains('sh-tip') || el.hasAttribute('inert')) return
      el.setAttribute('inert', '')
      made.push(el)
    }
    for (const el of Array.from(app.children)) take(el)
    const mo = new MutationObserver((rs) => { for (const r of rs) for (const n of Array.from(r.addedNodes)) if (n instanceof Element) take(n) })
    mo.observe(app, { childList: true })
    return () => { mo.disconnect(); for (const el of made) el.removeAttribute('inert') }
  }, [on, root])
}

/** Where the keyboard goes back to when focus review closes: the Quick fix composer when ⇧⏎ opened it (its words typed
 *  at once land there, the caret at their end), else the card's verdict row, or the canvas. */
function giveFocusBack() {
  requestAnimationFrame(() => requestAnimationFrame(() => {
    const field = useJamUi.getState().moreOpen ? document.querySelector<HTMLTextAreaElement>('[data-jam-quickfix] textarea') : null
    if (field) { field.focus({ preventScroll: true }); field.setSelectionRange(field.value.length, field.value.length); return }
    const to = document.querySelector<HTMLElement>('[data-jam-verdicts] button:not([disabled]), [data-jam-review] .jm-verdicts button:not([disabled]), [data-jam-review] button:not([disabled])')
    ;(to ?? document.querySelector<HTMLElement>('.sh-app'))?.focus({ preventScroll: true })
  }))
}

/** Reduced motion, live. */
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches

export function JamFocus() {
  const focus = useJamUi((s) => s.focus)
  const ui = useJamUi()
  const cards = useJamQueue((s) => s.cards)
  const agent = useJamQueue((s) => s.agent)
  const threads = useComments((s) => s.threads)
  const f = useFocusUi()
  const [root, setRoot] = useState<HTMLDivElement | null>(null)
  const [idle, setIdle] = useState(false)
  const idleTimer = useRef<number | undefined>(undefined)

  // while a decision is in flight the decided card may leave review before the next one opens: it stays on screen
  const last = useRef<JamCard | undefined>(undefined)
  const now = focus ? focusCard(ui) : undefined
  if (now) last.current = now
  else if (!focus || !ui.deciding) last.current = undefined
  const card = now ?? last.current
  const pages = useMemo(() => focusPages(card).map((p) => (p === 'answer' ? p : { ...p, before: picture(p.before), after: picture(p.after) })), [card])
  const page = Math.min(ui.page, Math.max(0, pages.length - 1))

  // the frames seen: a frame page shown is seen (its tick on the filmstrip and in All frames)
  const cur = pages[page]
  useEffect(() => {
    if (!card || !cur || cur === 'answer') return
    const had = ui.seen[card.id] ?? []
    if (!had.includes(cur.frame)) ui.setSeen(card.id, [...had, cur.frame])
  }, [card?.id, cur && cur !== 'answer' ? cur.frame : null])

  // the shell behind it inert; the keyboard's focus in, and back on close
  useInertBehind(focus, root)
  const was = useRef(false)
  useEffect(() => {
    document.documentElement.classList.toggle('mv-focus-review', focus)
    if (focus && root) root.focus({ preventScroll: true })
    if (!focus && was.current) giveFocusBack()
    was.current = focus
  }, [focus, root])
  useEffect(() => () => document.documentElement.classList.remove('mv-focus-review'), [])

  // a Space hold ends on its keyup, and whenever the window stops hearing keys: blur, a hidden tab
  useEffect(() => {
    if (!f.hold) return
    const end = () => useFocusUi.getState().set({ hold: false })
    const up = (e: KeyboardEvent) => { if (e.key === ' ' || e.code === 'Space') end() }
    const away = () => { if (document.visibilityState === 'hidden') end() }
    window.addEventListener('keyup', up, true)
    window.addEventListener('blur', end)
    document.addEventListener('visibilitychange', away)
    return () => { window.removeEventListener('keyup', up, true); window.removeEventListener('blur', end); document.removeEventListener('visibilitychange', away) }
  }, [f.hold])

  // the ⋯ menu closes on a press outside it
  useEffect(() => {
    if (!f.menu || !root) return
    const down = (e: PointerEvent) => { const t = e.target as Element | null; if (!t?.closest('.jf-menu, [data-jam-focus-more]')) focusMenu(false, CLICK) }
    window.addEventListener('pointerdown', down, true)
    return () => window.removeEventListener('pointerdown', down, true)
  }, [f.menu, root])

  // the bar fades after 2 s without the pointer moving (reduced motion: it stays)
  const wake = () => {
    window.clearTimeout(idleTimer.current)
    setIdle(false)
    if (!reduced()) idleTimer.current = window.setTimeout(() => setIdle(true), 2000)
  }
  useEffect(() => { if (focus) wake(); else { window.clearTimeout(idleTimer.current); setIdle(false) } }, [focus])
  useEffect(() => () => window.clearTimeout(idleTimer.current), [])

  if (!focus) return null
  const app = document.querySelector('.sh-app')
  if (!app) return null

  const list = (cards ?? []).filter((c) => c.state === 'review')
  const of: [number, number] | undefined = card ? [list.findIndex((c) => c.id === card.id) + 1, list.length] : undefined
  const reply = card?.reply ? threads.find((t) => t.id === card.thread)?.replies.find((r) => r.id === card.reply)?.body ?? '' : ''
  const by = card?.ran ? `by ${HARNESS[card.ran.agent] ?? card.ran.agent}${card.ran.ms != null ? ` · ${clock(card.ran.ms)}` : ''}` : undefined
  const who = agent ? HARNESS[agent] ?? agent : 'Claude Code'
  const done = card ? undefined : summaryLine(tally(ui.round?.items ?? []), who)

  return createPortal(
    // a button pressed with the pointer gives the keyboard back to the overlay: ⏎ and Space are focus review's keys then,
    // never that button's (a control reached by Tab keeps them - jam-focus-keys.ts)
    <div className="jf-at" ref={setRoot} tabIndex={-1} role="dialog" aria-modal="true" aria-label="Focus review"
      onClick={(e) => { if (e.detail > 0 && (e.target as Element).closest('button') && root?.isConnected) root.focus({ preventScroll: true }) }}>
      <FocusView
        title={card?.title ?? ''} of={of} pages={pages} page={page} view={ui.view} hold={f.hold} seen={card ? ui.seen[card.id] ?? [] : []}
        reply={reply} by={by} sheet={f.frames} menu={f.menu} deciding={!!ui.deciding} idle={idle}
        feedback={card?.kind === 'capture' && !!card.batch} thread={!!card?.thread} done={done}
        onPage={(i) => focusPage(i, CLICK)}
        onView={(v) => focusSetView(v, CLICK)}
        onSheet={(on) => focusFrames(on, CLICK)}
        onMenu={(on) => focusMenu(on, CLICK)}
        onClose={() => focusClose(CLICK)}
        onFeedback={() => focusFeedback(CLICK)}
        onQuickFix={() => focusQuickFix(CLICK)}
        onLater={() => focusDecide('later', CLICK)}
        onGood={() => focusDecide('good', CLICK)}
        onCanvas={() => focusView(CLICK)}
        onShowCapture={() => focusShowCapture(CLICK)}
        onThread={() => focusThread(CLICK)}
        wake={wake}
      />
    </div>,
    app,
  )
}
