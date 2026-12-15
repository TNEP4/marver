/**
 * Sidebar marks in the shell (spec 25, variant B - one slot). Colour on a row's icon and title
 * carries the state (blue new, orange needs you); the row's one right-hand slot holds what matters
 * most: a question's numbered bubble, then the row's own count or status, then a frame's dot.
 */
import { onScreen } from './inset.ts'
import { useEffect, type HTMLAttributes, type ReactNode } from 'react'
import { create } from 'zustand'
import { useStore, PUBLISHED, shownRev } from './store.ts'
import { useComments } from './comments-store.ts'
import { boardQuestions, frameMark, isNew, questions, type Ask, type FrameMark } from '../../shared/marks.ts'
import { cmd, endOnAnswer, type CmdOpts } from './commands.ts'
import { api } from './api.ts'
import { pageShown } from './page-shown.ts'

/** Mark all as seen (spec 30): `mark-seen` ends on the marks write's answer - the sidebar's, or the relay from the
 *  tab's menu (#51). Nothing new to clear is a noop: no write goes. */
export function markSeenFrom(how: CmdOpts, frames: string[]): void {
  const s = useStore.getState(), m = s.marks
  const h = cmd('mark-seen', { ...how, frames: frames.length })
  if (!m || !frames.some((id) => isNew(m, id))) { h.noop('nothing-new'); return }
  endOnAnswer(h, 'marks/seen')
  s.markSeen(frames)
}

/** A resolve-all scope (spec 31 B.1): what you see - a board, a folder, a scene, one frame (0.33), or the whole canvas (the app's tab). */
export type ResolveScope = { board: string } | { folder: string } | { scene: string } | { frame: string } | { canvas: true }

/** One POST to the dev server's comment actions, tried once more with the same op on no answer (a retry returns the
 *  same receipt). */
async function commentAction(path: 'resolve-all' | 'undo', body: Record<string, unknown>): Promise<{ ok: boolean; status: number; data: any }> {
  const csrf = /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
  const once = async () => {
    const r = await api(`comment-actions/${path}`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf }, body: JSON.stringify(body) })
    return { ok: r.ok || r.status === 207, status: r.status, data: await r.json().catch(() => ({})) }
  }
  try { return await once() } catch { return await once() }
}

/** Resolve all comments (spec 31 B.1-B.3): every open thread in `scope` but what Jam is at work on, then a notice
 *  that says how many, with Undo - which reopens what is unchanged since, and says Jam's finished items stay finished. */
export async function resolveAllFrom(how: CmdOpts, scope: ResolveScope): Promise<void> {
  const h = cmd('resolve-all', how)
  const s = useStore.getState()
  if (PUBLISHED) { h.noop('published'); return }
  // the server reads which frames a board shows from its saved file (release review): the open board's edits waiting for
  // their autosave go first, and while they are not saved nothing is resolved - a frame just taken off it would still
  // count (as the PDF export's check). The canvas scope reads no board, so it never waits
  const st = () => useStore.getState()
  const reads = 'board' in scope ? st().board === scope.board : !('canvas' in scope)
  if (reads) for (let i = 0; i < 5 && st().dirty; i++) if (!(await st().save())) break
  if (reads && st().dirty) { h.fail('api'); s.toast('this board\'s latest changes are not saved yet - nothing was resolved; try again in a moment'); return }
  const op = crypto.randomUUID()
  let r: Awaited<ReturnType<typeof commentAction>>
  try { r = await commentAction('resolve-all', { op, scope }) } catch { h.fail('api'); s.toast('could not reach the dev server'); return }
  if (!r.ok) { h.fail('api'); s.toast(String(r.data?.error ?? `resolve-all failed (${r.status})`)); return }
  // the notice says it at once; the threads follow with one sweep of the logs (seconds on a canvas with many boards)
  void useComments.getState().sweep()
  const n = Array.isArray(r.data?.resolved) ? r.data.resolved.length : 0
  if (!n && !r.data?.failed?.length) { h.noop('nothing-open'); s.toast(String(r.data?.summary ?? 'Nothing to resolve')); return }
  if (r.data?.failed?.length) h.fail('api'); else h.done()
  const summary = String(r.data?.summary ?? `Resolved ${n}`)
  if (!n) { s.toast(summary, undefined, 8000); return }
  s.toast(summary, { label: 'Undo', id: 'resolve-undo', run: () => { void undoResolveAll(op) } }, 10_000)
}

/** The notice's Undo (spec 31 B.3): records `resolve-undo` itself - the notice's button only runs it. */
async function undoResolveAll(op: string): Promise<void> {
  const h = cmd('resolve-undo', { via: 'click', in: 'shell' })
  const s = useStore.getState()
  let r: Awaited<ReturnType<typeof commentAction>>
  try { r = await commentAction('undo', { op }) } catch { h.fail('api'); s.toast('could not reach the dev server'); return }
  if (!r.ok) { h.fail('api'); s.toast(String(r.data?.error ?? `undo failed (${r.status})`)); return }
  void useComments.getState().sweep()
  if (r.data?.failed?.length) h.fail('api'); else h.done()
  s.toast(String(r.data?.summary ?? 'Reopened'), undefined, 6000)
}

/** Every frame's mark, derived ONCE per change of marks, threads or manifest. Rows and headers read
 *  one string each, so a change re-renders only what it changes - never the whole shell. */
interface View { q: Map<string, Ask>; qb: Map<string, Ask>; frame: Record<string, string>; fresh: Record<string, true> }
const useMarkView = create<View>(() => ({ q: new Map(), qb: new Map(), frame: {}, fresh: {} }))
const derive = () => {
  const { marks, manifest } = useStore.getState()
  // a published canvas shows no marks at all: no seen state there, and its threads are not yours
  const q = PUBLISHED ? new Map<string, Ask>() : questions(useComments.getState().threads)
  const qb = PUBLISHED ? new Map<string, Ask>() : boardQuestions(useComments.getState().threads)
  const frame: Record<string, string> = {}, fresh: Record<string, true> = {}
  for (const f of manifest?.frames ?? []) {
    const m = frameMark(marks, q, f.id)
    if (m) frame[f.id] = m.kind === 'new' ? 'new' : `${m.kind}:${m.n}`
    if (isNew(marks, f.id)) fresh[f.id] = true
  }
  useMarkView.setState({ q, qb, frame, fresh })
}
useStore.subscribe((s, p) => { if (s.marks !== p.marks || s.manifest !== p.manifest) derive() })
useComments.subscribe((s, p) => { if (s.threads !== p.threads) derive() })

export const asksNow = (): Map<string, Ask> => useMarkView.getState().q
/** Open Marver questions per frame - for the board list, a light component that rolls up per board. */
export const useAsks = (): Map<string, Ask> => useMarkView((s) => s.q)
/** Open Marver questions on no frame, per board (spec 48 C) - counted on the board's own row. */
export const useBoardAsks = (): Map<string, Ask> => useMarkView((s) => s.qb)

const parse = (k: string): FrameMark => {
  if (!k) return null
  if (k === 'new') return { kind: 'new' }
  const [kind, n] = k.split(':')
  return { kind: kind as 'ask' | 'answered', n: Number(n) }
}
export const useFrameMark = (id: string): FrameMark => parse(useMarkView((s) => s.frame[id] ?? ''))

/** A row standing for many frames: open questions and new frames among `ids`, as one primitive -
 *  the row re-renders only when the pair changes. */
export function useRollup(ids: readonly string[]): { asks: number; fresh: number } {
  const k = useMarkView((s) => {
    let asks = 0, fresh = 0
    for (const id of new Set(ids)) { const f = s.frame[id]; if (f?.startsWith('ask:')) asks += Number(f.slice(4)); if (s.fresh[id]) fresh++ }
    return `${asks}:${fresh}`
  })
  const [asks, fresh] = k.split(':').map(Number)
  return { asks, fresh }
}

/** The row's tone class: blue for new, orange for a question (answered or not). */
export const toneOf = (m: FrameMark): string => (!m ? '' : m.kind === 'new' ? ' mk-new' : ' mk-ask')

export const Bubble = ({ n, hollow }: { n: number; hollow?: boolean }) => (
  <i className={`mk-bubble${hollow ? ' hollow' : ''}`} data-mark={hollow ? 'answered' : 'ask'}
    aria-label={hollow ? `${n} answered, waiting on the agent` : `${n} waiting on you`}>{n}</i>
)

/** A frame row's slot: the bubble, or the blue dot. */
export function FrameSlot({ m }: { m: FrameMark }) {
  if (!m) return null
  if (m.kind === 'new') return <i className="mk-slot"><i className="mk-dot" data-mark="new" aria-label="new" /></i>
  return <i className="mk-slot"><Bubble n={m.n} hollow={m.kind === 'answered'} /></i>
}

/** A sidebar frame row that wears its frame's mark: the tone on the row, the slot at its end. */
export function MarkedRow({ frame, className, children, ...rest }: { frame: string; className: string; children: ReactNode } & HTMLAttributes<HTMLDivElement>) {
  const m = useFrameMark(frame)
  return <div className={className + toneOf(m)} {...rest}>{children}<FrameSlot m={m} /></div>
}

/** Looking at a frame counts as seeing it (spec 25): any part of it in the window for two seconds,
 *  at a readable zoom (scale 0.5 or more) - for the revision its document shows (spec 26): a frame
 *  still loading, stale, or showing an older revision than its last edit is not showing that edit, and
 *  the clock starts again when a new revision is up. In focus or play the stage counts the same way,
 *  once an Update it holds is applied. Polls once a second, and only frames that are new. */
export function useSeenOnScreen() {
  useEffect(() => {
    if (PUBLISHED) return
    const since = new Map<string, number>()   // "where@changed:shown" -> when it came into view
    const tick = () => {
      const s = useStore.getState(), m = s.marks
      const now = Date.now()
      const shown = new Map<string, string>()   // clock key -> node key (or 'stage'); a newer change or document restarts the clock
      if (m && pageShown() && s.play) {
        const st = s.stageShown, f = st?.at
        if (st && f && !s.playUpdateRevision && isNew(m, f)) {
          const [e, r] = st.shown.split(':')
          if (e === m.epoch && Number(r) >= (m.doc[f] ?? 0)) shown.set(`play:${f}@${m.changed[f] ?? 0}:${st.shown}`, 'stage')
        }
      } else if (m && pageShown() && s.scale >= 0.5) {
        // in view: some of it inside the window and not all of that under the open sidebar
        const P = document.querySelector('.sh-panel:not(.closed)')?.getBoundingClientRect()
        // and not all of it under the open search lens (spec 35): a frame behind the glass is not looked at
        const L = document.querySelector('.sr-lens')?.getBoundingClientRect()
        for (const n of s.nodes) {
          if (n.status !== 'ready' || n.stale || !isNew(m, n.frame) || shownRev(n, m) < (m.doc[n.frame] ?? 0)) continue
          const r = document.querySelector<HTMLElement>(`.sh-node[data-node="${CSS.escape(n.key)}"]`)?.getBoundingClientRect()
          if (!r) continue
          // the part on screen below the scroll edge (inset.ts): under the Mac app's strip is not seen
          const on = onScreen(r)
          if (!on) continue
          const x0 = on.left, x1 = on.right, y0 = on.top, y1 = on.bottom
          if (P && x0 >= P.left && x1 <= P.right && y0 >= P.top && y1 <= P.bottom) continue
          if (L && x0 >= L.left && x1 <= L.right && y0 >= L.top && y1 <= L.bottom) continue
          shown.set(`${n.key}@${m.changed[n.frame] ?? 0}:${n.shown}`, n.key)
        }
      }
      for (const k of [...since.keys()]) if (!shown.has(k)) since.delete(k)
      const due: string[] = []
      for (const [k, where] of shown) { const t = since.get(k) ?? now; since.set(k, t); if (now - t >= 2000) due.push(where) }
      if (due.length) s.look(due)
    }
    const id = setInterval(tick, 1000)
    return () => clearInterval(id)
  }, [])
}
