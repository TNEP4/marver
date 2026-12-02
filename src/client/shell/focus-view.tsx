/**
 * Focus review's look (spec 41 section 4, frames 23-26, 29a, 29b): drawn from props only, so the Jam gallery draws it
 * alone (test/fixtures/jam-gallery/scenes-c.tsx) and jam-focus.tsx feeds it from the stores. No store, no listener here.
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { Tip } from './Tip.tsx'
import { CheckIcon, CommentIcon, FrameCornersIcon, GridIcon, ImagesSquareIcon, MarverMark, WaveformIcon, XIcon } from './icons.tsx'
import { focusLayout, type FramePage, type Page, type Size, type View } from './review-sequence.ts'
import { bottomFit, longStrip, stripScroll, stripTiles, stripView, tileCentre, tileOf } from './focus-strip.ts'

/** a tooltip carrying a key waits 700 ms (spec 41 section 3) */
const KEY_TIP = 700

/** Marver's avatar (Comments.tsx's MarverAvatar, without its imports): the answer tile's */
const MarverAvatar = ({ size = 20 }: { size?: number }) => (
  <span className="cm-avatar cm-marver" style={{ width: size, height: size }} aria-label="Marver"><MarverMark size={Math.round(size * 0.42)} /></span>
)

// ---- glyphs (the frames' kit, _v2.tsx) ------------------------------------------------------------------------------

const vg = (d: ReactNode) => ({ size = 14 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden>{d}</svg>
)
const BoltGlyph = vg(<path d="M9.2 1.5 3.5 9h4.3l-1 5.5L12.5 7H8.2z" />)
const ClockGlyph = vg(<><circle cx="8" cy="8" r="6.25" /><path d="M8 4.6V8l2.4 1.5" /></>)
const ChecksGlyph = vg(<><path d="m1.2 8.6 3 3 6.3-6.6" /><path d="m8.2 11.3.3.3 6.3-6.6" /></>)
const DotsGlyph = ({ size = 18 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 256 256" fill="currentColor" aria-hidden><circle cx="60" cy="128" r="14" /><circle cx="128" cy="128" r="14" /><circle cx="196" cy="128" r="14" /></svg>
)
/** a 2 x 2 squares glyph: All frames */
const GridGlyph = ({ size = 13 }: { size?: number }) => (
  <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden>
    <rect x="1.5" y="1.5" width="5.5" height="5.5" rx="1.4" /><rect x="9" y="1.5" width="5.5" height="5.5" rx="1.4" />
    <rect x="1.5" y="9" width="5.5" height="5.5" rx="1.4" /><rect x="9" y="9" width="5.5" height="5.5" rx="1.4" />
  </svg>
)
/** the review glyph: a filled 8 px blue dot in a 3 px soft ring */
const BlueDot = () => (
  <svg width={14} height={14} viewBox="0 0 14 14" aria-label="Ready to review" className="jf-dot">
    <circle cx="7" cy="7" r="7" fill="var(--mv-blue)" fillOpacity=".24" /><circle cx="7" cy="7" r="4" fill="var(--mv-blue)" />
  </svg>
)

// ---- picture sizes --------------------------------------------------------------------------------------------------

const sizes = new Map<string, Size>()
/** Each picture's natural size, learned as it loads (every page's, loaded ahead): the layout compares the shapes. */
function useSizes(urls: (string | undefined)[]): (url?: string) => Size | undefined {
  const [, bump] = useState(0)
  const key = urls.filter(Boolean).join('\n')
  useEffect(() => {
    let live = true
    for (const url of urls) {
      if (!url || sizes.has(url)) continue
      const im = new Image()
      im.onload = () => { if (im.naturalWidth > 0 && im.naturalHeight > 0) { sizes.set(url, { w: im.naturalWidth, h: im.naturalHeight }); if (live) bump((n) => n + 1) } }
      im.src = url
    }
    return () => { live = false }
  }, [key])
  return (url) => (url ? sizes.get(url) : undefined)
}

/** An element's size, kept current. */
function useBox<T extends HTMLElement>(): [React.RefObject<T | null>, Size] {
  const ref = useRef<T>(null)
  const [box, setBox] = useState<Size>({ w: 0, h: 0 })
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const read = () => setBox((b) => (b.w === el.clientWidth && b.h === el.clientHeight ? b : { w: el.clientWidth, h: el.clientHeight }))
    read()
    const ro = new ResizeObserver(read)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])
  return [ref, box]
}

// ---- the view -------------------------------------------------------------------------------------------------------

/** A frame's name as the review shows it: the last part of its id. */
export const frameName = (f: string) => f.split('/').pop() ?? f

export interface FocusProps {
  title: string
  /** the review's place in the round: "3 of 5" */
  of?: [number, number]
  /** the pages (review-sequence.ts `pagesOf`), each frame page's `before` / `after` a picture URL */
  pages: Page[]
  page: number
  view: View
  /** Space held: the Befores in place of the Afters */
  hold?: boolean
  /** the frames already seen (their ticks) */
  seen?: string[]
  reply: string
  /** "by Claude Code · 0:47" (absent: left out) */
  by?: string
  /** All frames open, the ⋯ menu open */
  sheet?: boolean
  menu?: boolean
  /** a decision in flight: the verdicts wait */
  deciding?: boolean
  /** a session record has no Give feedback */
  feedback?: boolean
  /** the run has a thread (⋯ Open thread) */
  thread?: boolean
  /** after the last verdict: the round's one line */
  done?: string
  /** the bar has faded (2 s without the pointer moving) */
  idle?: boolean
  /** the window's width, for the bottom row (absent: measured) */
  width?: number
  onPage(i: number): void
  onView(v: View): void
  onSheet(on: boolean): void
  onMenu(on: boolean): void
  onClose(): void
  onFeedback(): void
  onQuickFix(): void
  onLater(): void
  onGood(): void
  onCanvas(): void
  onShowCapture(): void
  onThread(): void
  /** the pointer moved over it (the bar wakes) */
  wake?(): void
}

const isFrame = (p: Page | undefined): p is FramePage => !!p && p !== 'answer'

/** One picture slot on a frame page: its label and URL, or why it has none. */
interface Slot { label: 'Before' | 'After'; url?: string; none?: string }
function slotsOf(p: FramePage, view: View, hold: boolean): Slot[] {
  // (`none` stands in for a picture missing or one that fails to load)
  const before: Slot = { label: 'Before', url: p.before, none: 'No before picture' }
  // Space held: the Before in place of every After (a new frame has none to show)
  const after: Slot = hold && p.before ? { label: 'Before', url: p.before, none: 'No before picture' } : { label: 'After', url: p.after, none: 'No picture' }
  if (p.new) return [after]
  return view === 'both' ? [before, after] : view === 'before' ? [before] : [after]
}

const DEFAULT: Size = { w: 1280, h: 800 }
/** the label above a picture (11 px and its 8 px gap) and the stage's breathing room above and below */
const LAB = 21
const PAD = 24

export function FocusView(p: FocusProps) {
  const cur = p.pages[p.page]
  const frames = p.pages.filter(isFrame)
  const answer = p.pages[0] === 'answer'
  const pos = isFrame(cur) ? frames.indexOf(cur) + 1 : 0
  const urls = useMemo(() => frames.flatMap((f) => [f.before, f.after]), [p.pages])
  const sizeOf = useSizes(urls)
  const [rootRef, win] = useBox<HTMLDivElement>()
  const width = p.width ?? win.w
  // the pill's width with its labels: measured from a hidden copy, so the labels can go without the measure going too
  const pillRef = useRef<HTMLDivElement>(null)
  const [pillW, setPillW] = useState(560)
  useLayoutEffect(() => { const w = pillRef.current?.scrollWidth; if (w && w !== pillW) setPillW(w) })
  // and with its glyphs only: when even that leaves the strip no room, the strip gives way to its count button
  const compactRef = useRef<HTMLDivElement>(null)
  const [compactW, setCompactW] = useState(300)
  useLayoutEffect(() => { const w = compactRef.current?.scrollWidth; if (w && w !== compactW) setCompactW(w) })
  const aspect = (f: FramePage) => { const s = sizeOf(f.after) ?? sizeOf(f.before); return s ? s.w / s.h : undefined }
  const strip = stripTiles(frames.map((f) => tileOf(aspect(f))), answer)
  const fit = bottomFit({ width, pages: p.pages.length, frames: frames.length, strip: strip.width, pill: pillW, compact: compactW })
  const showCount = fit.count
  const gone = isFrame(cur) && cur.gone
  const switchOff = !isFrame(cur) || !!cur.new
  // page 0 of 2 or more changed frames
  const overview = answer && cur === 'answer'

  if (p.done !== undefined) {
    return (
      <div className="jf" ref={rootRef} data-jam-focus-review="done" onPointerMove={p.wake}>
        <div className="jf-bar"><span className="sp" /><Tip inv label="Back to the canvas" keys="Esc" delay={KEY_TIP}><button className="jf-ib" aria-label="Back to the canvas" onClick={() => p.onClose()}><XIcon size={14} /></button></Tip></div>
        <div className="jf-stage">
          <div className="jf-done">
            <span className="ok"><CheckIcon size={26} /></span>
            <h2>All reviewed</h2>
            {p.done && <p data-jam-summary="">{p.done}</p>}
            <button className="jf-donebtn" onClick={() => p.onClose()}>Back to the canvas <kbd>Esc</kbd></button>
          </div>
        </div>
        <div className="jf-bottom" />
      </div>
    )
  }

  return (
    <div className="jf" ref={rootRef} data-jam-focus-review="" onPointerMove={p.wake}>
      <div className={`jf-bar${p.idle && !p.menu ? ' idle' : ''}`}>
        <BlueDot />
        <h3>{p.title}</h3>
        {p.of && <span className="dim">{p.of[0]} of {p.of[1]}</span>}
        {isFrame(cur) ? (
          <span className="mid" data-jam-focus-mid="">
            <span className="nm">{frameName(cur.frame)}</span>
            {cur.new && <span className="new">New</span>}
            {gone && <span className="dim">Not on the canvas now</span>}
            {!showCount && frames.length > 1 && <span className="dim">{pos} / {frames.length}</span>}
          </span>
        ) : overview && (
          // page 0, the overview: as the card's bar reads it, "Overview · N frames"
          <span className="mid" data-jam-focus-mid="overview">
            <span className="nm">Overview</span>
            <span className="dim">{frames.length} frames</span>
          </span>
        )}
        <span className="sp" />
        {/* Both / Before / After: on a frame page only - the overview has nothing to switch */}
        {!overview && (
          <div className={`jf-seg${switchOff ? ' off' : ''}`} aria-disabled={switchOff || undefined}>
            {(['both', 'before', 'after'] as const).map((v) => (
              <button key={v} className={v === p.view && !switchOff ? 'on' : undefined} tabIndex={switchOff ? -1 : 0} onClick={() => p.onView(v)}>{v[0].toUpperCase() + v.slice(1)}</button>
            ))}
          </div>
        )}
        <Tip inv label="More"><button className={`jf-ib${p.menu ? ' on' : ''}`} aria-label="More" aria-expanded={!!p.menu} data-jam-focus-more="" onClick={() => p.onMenu(!p.menu)}><DotsGlyph /></button></Tip>
        <Tip inv label="Back to the card" keys="F" delay={KEY_TIP}><button className="jf-ib" aria-label="Back to the card" onClick={() => p.onClose()}><XIcon size={14} /></button></Tip>
      </div>

      <div className="jf-stage">
        {cur === 'answer' || cur === undefined ? (
          <Answer reply={p.reply} by={p.by} frames={frames} sizeOf={sizeOf} onPage={(i) => p.onPage(answer ? i + 1 : i)} />
        ) : (
          <FramePics page={cur} view={p.view} hold={!!p.hold} sizeOf={sizeOf} />
        )}
        {p.sheet && (
          <div className="jf-sheet" data-jam-focus-sheet="">
            <div className="in">
              <div className="hd"><GridGlyph />All frames<span className="dim">{frames.length} changed</span><span className="sp" />
                <button className="jf-ib sm" aria-label="Close All frames" onClick={() => p.onSheet(false)}><XIcon size={12} /></button></div>
              <div className="jf-grid" style={{ gridTemplateColumns: `repeat(${Math.max(2, Math.min(5, Math.floor((width - 96) / 196)))}, 184px)` }}>
                {frames.map((f, i) => (
                  <Thumb key={f.frame} f={f} w={184} size={sizeOf(f.after) ?? sizeOf(f.before)} on={i + 1 === pos} tick={p.seen?.includes(f.frame)} onClick={() => p.onPage(answer ? i + 1 : i)} />
                ))}
              </div>
            </div>
          </div>
        )}
      </div>

      <div className="jf-bottom">
        {fit.strip === 'film' && (
          <Filmstrip frames={frames} answer={answer} page={p.page} seen={p.seen ?? []} long={longStrip(frames.length)} aspect={aspect} onPage={p.onPage} />
        )}
        {showCount && (
          <Tip inv label="All frames" keys="G" delay={KEY_TIP}>
            <button className={`jf-count${p.sheet ? ' on' : ''}`} data-jam-focus-count="" onClick={() => p.onSheet(!p.sheet)}><GridGlyph />{pos || '–'} / {frames.length}</button>
          </Tip>
        )}
        <Verdicts {...p} glyphs={fit.glyphs} />
        {/* the pill with its labels, unseen: what the row would need (the labels go when it does not fit) */}
        <div className="jf-measure" aria-hidden="true" ref={pillRef}><Verdicts {...p} glyphs={false} measure /></div>
        <div className="jf-measure" aria-hidden="true" ref={compactRef}><Verdicts {...p} glyphs measure /></div>
      </div>

      {p.menu && (
        <div className="sh-menu sh-menu-dark jf-menu" data-jam-focus-menu="">
          <button onClick={() => p.onShowCapture()}><WaveformIcon size={14} /><span>Show capture</span></button>
          {p.thread && <button onClick={() => p.onThread()}><CommentIcon size={14} /><span>Open thread</span></button>}
          <i className="div" />
          {p.feedback !== false && <button onClick={() => p.onFeedback()}><i className="jf-rec" /><span>Feedback on canvas</span><kbd>S</kbd></button>}
          <button onClick={() => p.onClose()}><FrameCornersIcon size={14} /><span>Back to the card</span><kbd>F</kbd></button>
        </div>
      )}
    </div>
  )
}

/** The verdict pill (frames 24, 26): Give feedback (the primary, teal) · Quick fix · Keep for later · Approve all changes
 *  · View. Keys only in the light long-hover tooltips. `glyphs`: the ghosts without their labels. */
function Verdicts(p: FocusProps & { glyphs: boolean; measure?: boolean }) {
  const busy = !!p.deciding
  const ghost = (label: string, keys: string, glyph: ReactNode, onAct: () => void, extra?: Record<string, string>) => {
    const b = <button aria-label={label} disabled={busy && !p.measure} tabIndex={p.measure ? -1 : undefined} {...extra} onClick={() => onAct()}>{glyph}{!p.glyphs && <span>{label}</span>}</button>
    return p.measure ? b : <Tip inv label={label} keys={keys} delay={KEY_TIP}>{b}</Tip>
  }
  return (
    <div className={`jf-vpill${p.glyphs ? ' glyphs' : ''}`} data-jam-focus-verdicts={p.measure ? undefined : ''} aria-busy={busy || undefined}>
      {p.feedback !== false && (p.measure ? <button className="give" tabIndex={-1}><i className="jf-rec" />Give feedback</button> : (
        <Tip inv label="Give feedback" keys="S" delay={KEY_TIP}><button className="give" disabled={busy} data-verdict="feedback" onClick={() => p.onFeedback()}><i className="jf-rec" />Give feedback</button></Tip>
      ))}
      {ghost('Quick fix', '⇧⏎', <BoltGlyph />, p.onQuickFix, { 'data-verdict': 'quick' })}
      {ghost('Keep for later', '→', <ClockGlyph />, p.onLater, { 'data-verdict': 'later' })}
      {ghost('Approve all changes', '⏎', <ChecksGlyph />, p.onGood, { 'data-verdict': 'good' })}
      <span className="sep" />
      {ghost('View', 'V', <GridIcon size={15} />, p.onCanvas, { 'data-verdict': 'view' })}
    </div>
  )
}

/** A picture that may not load (its file gone, refused): what stands in for a missing one then - never a broken image
 *  (as the card's `Shot`). */
function Pic({ url, alt, none }: { url?: string; alt: string; none: ReactNode }) {
  const [failed, setFailed] = useState<string | null>(null)
  return url && failed !== url ? <img src={url} alt={alt} draggable={false} onError={() => setFailed(url)} /> : <>{none}</>
}

/** Page 0: the reply large and centred, who ran it, then the changed frames - a click opens one. */
function Answer({ reply, by, frames, sizeOf, onPage }: { reply: string; by?: string; frames: FramePage[]; sizeOf: (u?: string) => Size | undefined; onPage(i: number): void }) {
  return (
    <div className="jf-big" data-jam-focus-answer="">
      <div className="reply">
        <p>{reply}</p>
        {by && <span className="who">{by}</span>}
      </div>
      {frames.length > 0 && (
        <div className="jf-grid" style={{ gridTemplateColumns: `repeat(${Math.min(4, frames.length)}, 196px)` }}>
          {frames.map((f, i) => <Thumb key={f.frame} f={f} w={196} size={sizeOf(f.after) ?? sizeOf(f.before)} onClick={() => onPage(i)} />)}
        </div>
      )}
    </div>
  )
}

/** A frame in a grid: its After, its name, New. */
function Thumb({ f, w, size, on, tick, onClick }: { f: FramePage; w: number; size?: Size; on?: boolean; tick?: boolean; onClick(): void }) {
  const s = size ?? DEFAULT
  const h = Math.round(Math.min(w * 1.6, (w * s.h) / s.w))
  return (
    <button className={`jf-thumb${on ? ' on' : ''}`} style={{ width: w }} data-frame={f.frame} onClick={() => onClick()}>
      <span className="pic" style={{ height: h }}>
        <Pic url={f.after} alt="" none={<span className="none"><ImagesSquareIcon size={13} />No picture</span>} />
        {tick && !on && <span className="tick"><CheckIcon size={9} /></span>}
      </span>
      <span className="nm"><span>{frameName(f.frame)}</span>{f.new && <span className="new">New</span>}</span>
    </button>
  )
}

/** A frame page's pictures: both layouts computed, the one showing each picture larger wins (24 / 24 / 24 for two wide
 *  pictures edge to edge, 32 apart for narrower ones); labels above them. */
function FramePics({ page, view, hold, sizeOf }: { page: FramePage; view: View; hold: boolean; sizeOf: (u?: string) => Size | undefined }) {
  const [ref, box] = useBox<HTMLDivElement>()
  const slots = slotsOf(page, view, hold)
  const known = sizeOf(page.after) ?? sizeOf(page.before)
  const shapes = slots.map((s) => sizeOf(s.url) ?? known ?? DEFAULT)
  const stage = { w: box.w, h: Math.max(0, box.h - 2 * PAD - LAB) }
  let L = focusLayout(stage, shapes)
  // stacked, each picture carries its own label
  if (L.dir === 'column') L = { ...focusLayout({ w: stage.w, h: stage.h - LAB * (slots.length - 1) }, shapes) }
  const phone = shapes[0].h > shapes[0].w
  return (
    <div className="jf-pics" ref={ref} data-jam-focus-pics={L.dir} style={{ flexDirection: L.dir, gap: L.gap } as CSSProperties}>
      {box.w > 0 && slots.map((s, i) => {
        const b = L.boxes[i] ?? { w: 0, h: 0 }
        return (
          <div key={i} className={`jf-lab${s.label === 'After' ? ' after' : ''}`} data-jam-focus-slot={s.label.toLowerCase()}>
            <b>{s.label}</b>
            <span className={`jf-pic${phone ? ' phone' : ''}`} style={{ width: b.w, height: b.h }}>
              <Pic url={s.url} alt={s.label} none={<span className="none"><ImagesSquareIcon size={14} />{s.none}</span>} />
            </span>
          </div>
        )
      })}
    </div>
  )
}

/** The filmstrip (frames 24-26): the answer tile first, then each frame's After; the active one raised, ticks on the
 *  seen ones. A long one (more than nine) masks its ends and scrolls the active tile to the middle. */
function Filmstrip({ frames, answer, page, seen, long, aspect, onPage }: {
  frames: FramePage[]; answer: boolean; page: number; seen: string[]; long: boolean; aspect: (f: FramePage) => number | undefined; onPage(i: number): void
}) {
  const { tiles, width } = stripTiles(frames.map((f) => tileOf(aspect(f))), answer)
  const view = long ? stripView() : width
  const scroll = long ? stripScroll(tileCentre(tiles, page), view, width) : 0
  return (
    // a masked end only where tiles go on past it
    <div className={`jf-strip${long ? ' long' : ''}`} data-jam-focus-strip=""
      style={{ width: view, '--ml': scroll > 0.5 ? '40px' : '0px', '--mr': scroll < width - view - 0.5 ? '40px' : '0px' } as CSSProperties}>
      <div className="in" style={{ transform: `translateX(${-scroll}px)` }}>
        {tiles.map((t, i) => {
          const f = answer ? (i === 0 ? null : frames[i - 1]) : frames[i]
          const on = i === page
          const tip = f ? frameName(f.frame) : 'The answer'
          return (
            <Tip inv key={f?.frame ?? 'answer'} label={tip}>
              <button className={`jf-film${f ? '' : ' ans'}${on ? ' on' : ''}${f && seen.includes(f.frame) ? ' seen' : ''}`} style={{ width: t.w, height: t.h }}
                aria-label={tip} aria-current={on || undefined} data-page={i} onClick={() => onPage(i)}>
                {f ? <Pic url={f.after} alt="" none={<span className="none" />} /> : <MarverAvatar size={20} />}
                {f && !on && seen.includes(f.frame) && <span className="tick"><CheckIcon size={8} /></span>}
              </button>
            </Tip>
          )
        })}
      </div>
    </div>
  )
}

