// Spec 41 package C (focus review): its gallery scenes, by `?scene=` name - only package C edits this file.
// `focus-answer` (7 frames, page 0), `focus-frame` (7 frames on frame 2), `focus-phone` (two phone frames),
// `focus-many` (15 frames on frame 7; `&sheet=1` All frames open), `focus-new` (a frame the run made), `focus-one` (one
// changed frame: no page 0, no filmstrip), `focus-missing` (no After, no Before), `focus-done` (All reviewed),
// `focus-menu` (⋯ open). `&page=N`, `&view=before|after`, `&hold=1`. Its moves count into `window.__focus.calls` and
// `window.__focus.set(state)` changes what it shows.
import { useEffect, useState, type ReactNode } from 'react'
import { FocusView } from '../../../src/client/shell/focus-view.tsx'
import type { FramePage, Page, View } from '../../../src/client/shell/review-sequence.ts'

const q = new URLSearchParams(location.search)

const desk = (label: string, tone: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="800"><rect width="1280" height="800" fill="#fff"/><rect x="48" y="40" width="1184" height="72" rx="14" fill="${tone}"/><rect x="48" y="160" width="700" height="28" rx="6" fill="#d4d6de"/><rect x="48" y="210" width="520" height="28" rx="6" fill="#e4e5eb"/><rect x="48" y="300" width="560" height="420" rx="20" fill="#f2f3f7"/><rect x="672" y="300" width="560" height="420" rx="20" fill="#f2f3f7"/><text x="640" y="770" font-family="sans-serif" font-size="26" fill="#9a9caa" text-anchor="middle">${label}</text></svg>`)}`
const phone = (label: string, tone: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="390" height="844"><rect width="390" height="844" fill="#fff"/><rect x="20" y="60" width="350" height="56" rx="12" fill="${tone}"/><rect x="20" y="150" width="260" height="20" rx="5" fill="#d4d6de"/><rect x="20" y="190" width="300" height="300" rx="16" fill="#f2f3f7"/><rect x="20" y="760" width="350" height="56" rx="28" fill="${tone}"/><text x="195" y="540" font-family="sans-serif" font-size="18" fill="#9a9caa" text-anchor="middle">${label}</text></svg>`)}`

const TONES = ['#0088ff', '#34c759', '#ff9500', '#af52de', '#ff2d55', '#5ac8fa', '#ffcc00']
const NAMES = ['01-hero', '03-votes-view', '04-vote-card', '05-results', '06-share-sheet', '07-empty-state', '08-footer', '09-settings', '10-profile',
  '11-search', '12-filters', '13-detail', '14-compare', '15-checkout', '16-receipt']
const deskPages = (n: number, newAt = -1): FramePage[] => NAMES.slice(0, n).map((name, i) => ({
  frame: `vote/${name}`, after: desk(`${name} - after`, TONES[i % TONES.length]),
  ...(i === newAt ? { new: true as const } : { before: desk(`${name} - before`, '#c9cbd5') }),
}))
const REPLY = 'Compacted the vote section: the cards now sit three to a row on a laptop, the results bar moved under the title, and the share sheet uses the same 14 px rhythm. The empty state got the new illustration.'

function pagesFor(scene: string): Page[] {
  switch (scene) {
    case 'focus-phone': return ['answer', { frame: 'checkout/checkout-mobile', before: phone('checkout - before', '#c9cbd5'), after: phone('checkout - after', '#0088ff') },
      { frame: 'checkout/plans-mobile', before: phone('plans - before', '#c9cbd5'), after: phone('plans - after', '#34c759') }]
    case 'focus-many': return ['answer', ...deskPages(15, 12)]
    case 'focus-new': return ['answer', ...deskPages(3, 2)]
    case 'focus-one': return deskPages(1)
    // pictures named but failing to load (a file gone, refused): they read as missing, never a broken image
    case 'focus-broken': return ['answer', { frame: 'vote/01-hero', before: 'data:image/png;base64,AAAA', after: 'data:image/png;base64,AAAA' }, { frame: 'vote/03-votes-view', after: desk('votes - after', '#34c759'), before: 'data:image/png;base64,AAAA' }]
    case 'focus-missing': return ['answer', { frame: 'vote/01-hero', before: desk('hero - before', '#c9cbd5'), noAfter: true }, { frame: 'vote/03-votes-view', after: desk('votes - after', '#34c759'), noBefore: true }]
    default: return ['answer', ...deskPages(7, 3)]
  }
}

function Focus({ scene }: { scene: string }) {
  const pages = pagesFor(scene)
  const calls: Record<string, number> = ((window as any).__focusCalls ??= {})
  const count = (k: string) => () => { calls[k] = (calls[k] ?? 0) + 1 }
  const startPage = Number(q.get('page') ?? (scene === 'focus-many' ? 7 : scene === 'focus-frame' || scene === 'focus-menu' ? 2 : scene === 'focus-phone' || scene === 'focus-new' ? (scene === 'focus-new' ? 3 : 1) : 0))
  const [s, setS] = useState({
    page: startPage, view: (q.get('view') ?? 'both') as View, hold: q.get('hold') === '1', sheet: q.get('sheet') === '1', menu: scene === 'focus-menu',
    seen: scene === 'focus-many' ? NAMES.slice(0, 7).map((n) => `vote/${n}`) : scene === 'focus-frame' ? ['vote/01-hero'] : [] as string[],
    deciding: false,
  })
  useEffect(() => { (window as any).__focus = { calls, set: (x: Partial<typeof s>) => { setS((o) => ({ ...o, ...x })); return 1 }, get: () => s } })
  const done = scene === 'focus-done' ? '5 reviews · 3 approved · 1 kept for later · 1 quick fix sent to Claude Code' : undefined
  return (
    <div className="jf-at" tabIndex={-1}>
      <FocusView
        title={scene === 'focus-phone' ? 'Mobile checkout and plans' : 'Vote section compaction'} of={[3, 5]}
        pages={pages} page={s.page} view={s.view} hold={s.hold} seen={s.seen} reply={REPLY} by="by Claude Code · 0:47"
        sheet={s.sheet} menu={s.menu} deciding={s.deciding} feedback thread done={done}
        onPage={(i) => { count('page')(); setS((o) => ({ ...o, page: i, sheet: false })) }}
        onView={(v) => setS((o) => ({ ...o, view: v }))}
        onSheet={(on) => setS((o) => ({ ...o, sheet: on }))}
        onMenu={(on) => setS((o) => ({ ...o, menu: on }))}
        onClose={count('close')} onFeedback={count('feedback')} onQuickFix={count('quick')} onLater={count('later')} onGood={count('good')}
        onCanvas={count('view')} onShowCapture={count('capture')} onThread={count('thread')}
      />
    </div>
  )
}

const scene = (name: string) => (): ReactNode => <Focus scene={name} />
export const scenes: Record<string, () => ReactNode> = Object.fromEntries(
  ['focus-answer', 'focus-frame', 'focus-phone', 'focus-many', 'focus-new', 'focus-one', 'focus-missing', 'focus-broken', 'focus-done', 'focus-menu'].map((n) => [n, scene(n)]),
)
