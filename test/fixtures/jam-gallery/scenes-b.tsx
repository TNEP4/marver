// Spec 41 package B (review card): its gallery scenes, by `?scene=` name - only package B edits this file.
// review-answer: page 0 of a 7-frame review · review-frame: a frame page (`&pop=1` the name popover, `&page=n`) ·
// review-one: one changed frame (phone) · review-quickfix: the Quick fix composer with a chip · folded-head (`&rec=1`
// recording) · review-narrow: the card at 360 px · review-none: a run with only unchanged shots · record: a session
// record under review (`&w=360` a 360 px panel, `&busy=1` a decision with the server; `window.__rec` sets busy, closes
// and reopens it). Each choice counts into `window.__b` (decide, feedback, focus, page, menu, more, moreOpen).
import { useState, type ReactNode } from 'react'
import { clearMoreDraft, FocusPanel, FoldedHead, ReviewDetail } from '../../../src/client/shell/jam-panel.tsx'
import { Lane } from '../../../src/client/shell/jam-lane.tsx'
import { RecordDetail } from '../../../src/client/shell/jam-session.tsx'
import type { JamCard } from '../../../src/client/shell/jam-queue.ts'

const q = new URLSearchParams(location.search)
const b = ((window as any).__b ??= { decide: [] as string[], feedback: 0, focus: 0, pages: [] as number[], menu: 0, more: [] as unknown[], close: 0, moreOpen: [] as boolean[] })

/** A stand-in picture: a frame-like card drawn as an SVG data URL, `w` x `h`. */
const pic = (label: string, tone: string, w = 1280, h = 800) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="${w}" height="${h}" fill="#fff"/><rect x="${w * .04}" y="${h * .05}" width="${w * .92}" height="${h * .1}" rx="12" fill="${tone}"/><rect x="${w * .04}" y="${h * .22}" width="${w * .6}" height="${h * .04}" rx="6" fill="#d4d6de"/><rect x="${w * .04}" y="${h * .3}" width="${w * .45}" height="${h * .04}" rx="6" fill="#e4e5eb"/><rect x="${w * .04}" y="${h * .42}" width="${w * .44}" height="${h * .48}" rx="16" fill="#f2f3f7"/><rect x="${w * .52}" y="${h * .42}" width="${w * .44}" height="${h * .48}" rx="16" fill="#f2f3f7"/><text x="${w / 2}" y="${h * .97}" font-family="sans-serif" font-size="${Math.round(h * .035)}" fill="#9a9caa" text-anchor="middle">${label}</text></svg>`)}`

const NAMES = ['01-rows', '03-votes-view', '04-agent-reads', '05-team-avatars', '06-my-vote', '07-logos', '08-no-votes']
const NEW = new Set(['03-votes-view', '05-team-avatars', '08-no-votes'])
const SEVEN = NAMES.map((n, i) => ({ frame: `votes/${n}`, before: NEW.has(n) ? undefined : pic(`${n} - before`, '#c9cbd5'), after: pic(`${n} - after`, ['#0088ff', '#34c759', '#ff9f0a', '#af52de'][i % 4]), ...(NEW.has(n) ? { new: true } : {}) }))
const REPLY = "Done - the team shows as photo or colour avatars with the comment on hover, your note line is gone, there's a My vote label at the top, logos sit beside the name, and the rows are tighter. I also drew the vote with no answers yet as its own frame, and the agent-reads row uses the same avatars."
const LANE = [
  { id: 'r1', state: 'review' as const, title: 'Calibration export design', line: 'Ready to review' },
  { id: 'r2', state: 'review' as const, title: 'Vote section compaction', line: 'Ready to review' },
  { id: 'w', state: 'working' as const, title: 'Sticky-note feedback', line: 'Claude Code is working · 0:31' },
]

function Card({ shots, page0 = 0, more0 = false, width = 560, title = 'Vote section compaction', reply = REPLY, pop0 = false, feedback = true }: {
  shots: { frame: string; before?: string; after?: string; new?: boolean; same?: boolean }[]; page0?: number; more0?: boolean; width?: number; title?: string; reply?: string; pop0?: boolean; feedback?: boolean
}) {
  const [page, setPage] = useState(Number(q.get('page') ?? page0))
  const [view, setView] = useState<'both' | 'before' | 'after'>((q.get('view') as 'before' | 'after' | null) ?? 'both')
  const [more, setMore] = useState(more0)
  const [menu, setMenu] = useState(q.get('menu') === '1')
  const [pop, setPop] = useState(pop0 || q.get('pop') === '1')
  const [seen, setSeen] = useState<string[]>(['votes/01-rows'])
  return (
    <>
      <FocusPanel left={10} fixed={width}>
        <ReviewDetail title={title} of={[2, 3]} onPrev={() => {}} onNext={() => {}} reply={reply} shots={shots} by="by Claude Code · 0:47"
          page={page} onPage={(i) => { b.pages.push(i); setPage(i); const f = shots.filter((s) => !s.same)[i - (shots.filter((s) => !s.same).length >= 2 ? 1 : 0)]; if (f && !seen.includes(f.frame)) setSeen([...seen, f.frame]) }}
          view={view} onFlip={setView} seen={seen}
          more={more} onMoreOpen={setMore} draftKey={`gallery-${q.get('scene')}`} runFrames={shots.map((s) => s.frame)} agent="Claude Code"
          onDecide={(v, _o, m) => { b.decide.push(v); if (m) b.more.push(m); if (v === 'more') { clearMoreDraft(`gallery-${q.get('scene')}`); setMore(false) } }}
          {...(feedback ? { onFeedback: () => { b.feedback++ } } : {})} onFocus={() => { b.focus++ }} onShowCapture={() => {}} onThread={() => {}}
          menu={menu} onMenu={(on) => { b.menu++; setMenu(on) }} pop={pop} onPop={setPop} onClose={() => { b.close++ }} />
      </FocusPanel>
      <Lane tiles={LANE} selected="r2" onOpen={() => {}} />
    </>
  )
}

function Head() {
  const [rec, setRec] = useState(q.get('rec') === '1')
  return (
    <>
      <FocusPanel left={10} className="folded">
        <FoldedHead title="Vote section compaction" sub="7 changed frames" recording={rec} pending={q.get('pending') === '1'}
          onCapture={() => { b.feedback++; setRec(true) }} onBack={() => { b.focus++ }} onClose={() => { b.close++; setRec(false) }} />
      </FocusPanel>
      <Lane tiles={LANE} selected="r2" onOpen={() => {}} />
    </>
  )
}

/** A session record under review, as JamSurface draws it: its panel closed and opened again unmounts it (`ui.close`
 *  also closes Quick fix). */
const RECORD = { id: 'gallery-record', kind: 'wrapup', state: 'review', title: 'Session record', file: 'context/sessions/2026-11-30-jam.md', rev: 1, batch: 'b1' } as unknown as JamCard
function Record() {
  const w = q.get('w')
  const [more, setMore] = useState(false)
  const [busy, setBusy] = useState(q.get('busy') === '1')
  const [shown, setShown] = useState(true)
  ;(window as any).__rec = { setBusy, close: () => { setShown(false); setMore(false) }, open: () => setShown(true) }
  return (
    <>
      <FocusPanel left={10} {...(w ? { fixed: Number(w) } : {})} onClose={() => { b.close++ }}>
        {shown && <RecordDetail card={RECORD} agent="Claude Code" more={more} busy={busy} of={[2, 2]} onPrev={() => {}}
          onMoreOpen={(on) => { b.moreOpen.push(on); setMore(on) }}
          onMore={(text) => { b.decide.push('more'); b.more.push(text); clearMoreDraft(RECORD.id); setMore(false) }}
          onGood={() => { b.decide.push('good') }} onLater={() => { b.decide.push('later') }} onRetry={() => {}} onDrop={() => {}} />}
      </FocusPanel>
      <Lane tiles={LANE} selected="r2" onOpen={() => {}} />
    </>
  )
}

const PHONE = [{ frame: 'pricing/checkout-mobile', before: pic('Checkout - before', '#c9cbd5', 390, 844), after: pic('Checkout - after', '#34c759', 390, 844) }, { frame: 'pricing/plans', before: pic('p', '#ccc'), after: pic('p', '#ccc'), same: true }]
const ONE_REPLY = 'Pay now stays pinned to the bottom of the screen and the yearly saving shows under the plan, so the total and the saving read together before you pay. The card fields keep their order, and the coupon field moved under the total where it reads as part of the price.'

export const scenes: Record<string, () => ReactNode> = {
  'review-answer': () => <Card shots={SEVEN} />,
  'review-frame': () => <Card shots={SEVEN} page0={2} />,
  'review-one': () => <Card shots={PHONE} title="Checkout pay bar" reply={ONE_REPLY} />,
  'review-quickfix': () => <Card shots={SEVEN} page0={2} more0 />,
  'review-none': () => <Card shots={[{ frame: 'pricing/plans', before: pic('p', '#ccc'), after: pic('p', '#ccc'), same: true }]} title="Plans copy" reply="Nothing on the canvas needed to change - the copy already said it." />,
  'review-narrow': () => <Card shots={SEVEN} width={360} />,
  'review-missing': () => <Card shots={[{ frame: 'votes/a', before: pic('a - before', '#ccc') }, { frame: 'votes/b', after: pic('b - after', '#0088ff') }]} page0={1} />,
  'folded-head': () => <Head />,
  record: () => <Record />,
}
