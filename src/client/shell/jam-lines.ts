/**
 * What jam cards say in words (spec 27) - the status icon's tooltip, a lane tile's status line, a
 * capture's merged timeline. Pure, so it is tested without a page.
 */
import type { JamCard } from './jam-queue.ts'
import type { Bundle, CaptureRecord, DrawRef } from '../../server/jam/types.ts'

const ordinal = (n: number) => `${n}${n % 100 >= 11 && n % 100 <= 13 ? 'th' : ['th', 'st', 'nd', 'rd'][n % 10] ?? 'th'}`
const clock = (ms: number) => { const s = Math.max(0, Math.floor(ms / 1000)); return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` }

/** Why a copy (or a fresh agent) runs it, in a few words, by the reason the canvas gave (daemon.ts, runs.ts): the one that
 *  matches, never a near one - any other reason as it was given. */
const whyShort = (w: string) => w.endsWith('it let it go') ? 'yours let it go' : w.startsWith('your session didn') ? 'yours was busy'
  : w.startsWith('your session was idle') ? 'yours was idle' : w.startsWith('the Jam session had ended') ? 'the Jam session had ended'
  : w.startsWith('no session open') ? 'no session open here' : w

/** Who runs a working card, in words (spec 29b): the tool at work, as its tile says it ("Claude Code is working · 0:42" -
 *  Nic, 29 Oct: "Your session" said nothing), then whose run it is - your session, a copy of it and why a copy took it, or
 *  a background run - and, for your session, where the run stands. `name` is the agent's name ("Claude Code"); unknown,
 *  "Agent". The detail is the working tile's tooltip too (laneTip), so the tile and the icon never disagree. */
export function runnerLine(c: JamCard, name: (agent: string) => string | undefined, now = Date.now()): { head: string; detail?: string } | null {
  const r = c.runner
  if (c.state !== 'working' || !r) return null
  const tool = (r.agent && name(r.agent)) || undefined
  const yours = tool ? `your ${tool} session` : 'your session'
  const working = `${tool ?? 'Agent'} is working · ${clock(now - c.at)}`
  if (r.kind === 'session') {
    if (r.state === 'offered') return { head: `Dispatching · ${clock(now - c.at)}`, detail: `Offered to ${yours} - it takes the run when it is free` }
    if (r.state === 'waiting') return { head: 'Waiting for your session', detail: 'Open Claude Code, Codex or Cursor in this repo - it takes the run' }
    if (r.state === 'stalled') return { head: `No word from ${yours} for a while`, detail: 'Give it back, run it in the background, or drop it' }
    if (r.state === 'stopping') return { head: `Stopping - waiting for ${yours} to let go`, detail: 'Its frames stay reserved until it does' }
    return { head: working, detail: `In ${yours}${r.agent === 'claude' ? ' - it leads, background subagents of it do the work' : ''}` }
  }
  const why = r.why ? ` (${whyShort(r.why)})` : ''
  if (r.kind === 'fork') return { head: working, detail: `In a copy of ${yours}${why} - with your conversation, tools, MCP servers and skills` }
  return { head: working, detail: `A background ${tool ?? 'agent'} run${why}` }
}

/** What the icon's tooltip says: the state, then the detail - position, clock and agent, the reason
 *  a held card waits, why a card failed. */
export function statusLines(c: JamCard, agent: string | null, harness: Record<string, string>, now = Date.now()): { head: string; detail?: string } {
  const tags = c.events.length > 1 ? ` · ${c.events.length} tags` : ''
  // waiting for more than its place (one runs alone, your session is full): why, never a place in line it does not have -
  // and before a frame another run holds, which it waits for too: that run ending is not enough (Codex's review)
  const w = c.waitsFor
  const also = w ? `; ${w.by === 'chat' ? 'your agent in chat' : w.by ? `"${w.by}"` : 'another run'} is working on ${w.frame}` : ''
  // (0.44 fix H: one that runs alone keeps its place in line - the requests before it go first, the ones after it wait)
  if (c.state === 'queued' && c.waiting === 'alone') return { head: `Queued · waits to run alone${tags}`, detail: `It ${c.exclusive ? 'changes a shared file' : 'names no frame'}, so it runs on its own: after the requests before it, once nothing else runs${also}. Requests after it wait for it.` }
  if (c.state === 'queued' && c.waiting === 'behind') return { head: `Queued · waits - one before it runs alone${tags}`, detail: `A request made before this one runs on its own - this one starts after it${also}` }
  if (c.state === 'queued' && w) {
    return { head: `Queued · waits for ${w.frame}${tags}`, detail: w.by === 'chat' ? 'Your agent in chat is working on it - this one starts when it is done'
      : w.by ? `"${w.by}" is working on it - this one starts when it is done` : 'Another run is working on it - this one starts when it is done' }
  }
  if (c.state === 'queued' && c.waiting === 'session') return { head: `Queued · waits - your session is full${tags}`, detail: 'Your session holds all the runs it can - this one goes to it when one of them ends' }
  if (c.state === 'queued') {
    const p = c.position ?? 1
    return { head: p <= 1 ? `Queued · next${tags}` : `Queued · ${ordinal(p)}${tags} - runs after ${p - 1} other${p - 1 === 1 ? '' : 's'}` }
  }
  if (c.state === 'working') return runnerLine(c, (a) => harness[a], now) ?? { head: `${(agent && harness[agent]) || 'Agent'} is working · ${clock(now - c.at)}` }
  if (c.state === 'asks') return { head: 'Asks you - see the question below' }
  if (c.state === 'failed') return { head: `Failed - ${c.note ?? 'the agent could not finish'}`, detail: 'Retry here, or tag @marver again' }
  return { head: c.state }
}

// ---- the lane --------------------------------------------------------------------------------------

/** A card as the lane reads it: the queue's card, with its last run's shots when the view has them. */
export type LaneCard = JamCard & { shots?: { frame: string; before?: string; after?: string }[]
  /** spec 41: the run this capture is feedback on (its title), and the capture a run's feedback went into (its title) */
  feedbackOn?: string; feedbackIn?: string }

/** A card that still stands for something on the lane: not dropped. */
const live = (c: JamCard) => c.state !== 'dropped'

/** Spec 41 section 1: each card's feedback links, by id - `on`: the title of the run a capture is feedback on; `in`: the
 *  title of the capture a run's feedback went into. A run whose id is some live card's `reviewing.card` reads "feedback
 *  in" that card's title (the newest such card, when several followed it); a card with `reviewing` reads "Feedback on"
 *  its run's title, when the run is still in the list. A card never links to itself. */
export function feedbackLinks(cards: readonly JamCard[]): Record<string, { in?: string; on?: string }> {
  const out: Record<string, { in?: string; on?: string }> = {}
  const byId = new Map(cards.map((c) => [c.id, c]))
  const title = (c: JamCard) => c.title ?? 'Capture'
  const newest = new Map<string, JamCard>()
  for (const c of cards) {
    const run = c.reviewing?.card
    const r = run && run !== c.id && live(c) ? byId.get(run) : undefined
    if (!r) continue
    out[c.id] = { ...out[c.id], on: title(r) }
    const was = newest.get(r.id)
    if (!was || was.made <= c.made) newest.set(r.id, c)
  }
  for (const [run, c] of newest) out[run] = { ...out[run], in: title(c) }
  return out
}

/** A tile's status line (spec 27 Part 1): "To confirm", "Queued · 2nd", "Queued · next", "Claude Code
 *  is working · 0:41", "Dispatching", "Asks you", "Ready to review", "Done · 2 frames", "Kept, not sent", "Failed ·
 *  Retry". A queue position counts every queued card, tags included - they share one queue. `name` is the agent's
 *  name ("Claude Code"); unknown, "Agent". */
export function laneLine(c: LaneCard, now = Date.now(), name: (agent: string) => string | undefined = () => undefined): string {
  switch (c.state) {
    // a draft the queue would not take (a conflicting comment under its id - an E capture, or a confirm): it says
    // so, never "To confirm" - E's never asked you to confirm anything
    case 'draft': return c.note ? 'Not queued' : c.feedbackOn !== undefined ? `Feedback on "${c.feedbackOn}"` : 'To confirm'
    case 'confirming': return 'Confirming'
    // waiting for one that runs alone, or on a frame another run holds: why, never a place in line it does not have (the
    // run alone first - a frame's run ending is not enough while it waits for that too; Codex's review)
    case 'queued': {
      if (c.waiting) return c.waiting === 'alone' ? 'Waits to run alone' : c.waiting === 'session' ? 'Waits · your session is full' : 'Waits · one before it runs alone'
      if (c.waitsFor) return `Waits for ${c.waitsFor.frame.split('/').pop()}`
      // a feedback capture says which run it follows (spec 41); a reason it waits wins over it
      if (c.feedbackOn !== undefined) return `Feedback on "${c.feedbackOn}"`
      const p = c.position ?? 1; return p <= 1 ? 'Queued · next' : `Queued · ${ordinal(p)}`
    }
    case 'working': {
      // the tool at work, whoever runs it (Nic, 29 Oct: "Your session" and "a copy of your session" said nothing) - whose
      // run it is, and why a copy took it, is the tile's tooltip (laneTip); your session not holding it yet says so
      const r = c.runner
      if (r?.kind === 'session' && r.state && r.state !== 'claimed') return r.state === 'offered' ? 'Dispatching' : r.state === 'waiting' ? 'Waiting for a session' : r.state === 'stalled' ? 'Stalled · choose' : 'Stopping'
      // a feedback capture at work says which run it follows (spec 41); who runs it is the tile's tooltip
      if (c.feedbackOn !== undefined) return `Feedback on "${c.feedbackOn}"`
      return `${(r?.agent && name(r.agent)) || 'Agent'} is working · ${clock(now - c.at)}`
    }
    case 'asks': return 'Asks you'
    case 'review': return 'Ready to review'
    // a run a feedback capture followed says where its feedback went (spec 41)
    case 'done': { if (c.feedbackIn !== undefined) return `Done · feedback in "${c.feedbackIn}"`; const n = c.shots?.length ?? 0; return n ? `Done · ${n} frame${n === 1 ? '' : 's'}` : 'Done' }
    case 'kept': return 'Kept, not sent'
    case 'failed': return 'Failed · Retry'
    case 'dropped': return 'Dropped'
  }
}

/** A working tile's tooltip (0.28.0): whose run it is - your session, a copy of it and why, a background run - the
 *  status icon's own detail (runnerLine), so the two never disagree. Other tiles have none. */
export const laneTip = (c: LaneCard, name: (agent: string) => string | undefined): string | undefined => runnerLine(c, name)?.detail

// ---- the read-back ---------------------------------------------------------------------------------

/** One line of a capture's detail: its time in the capture, the kind of step, the words, the element's
 *  source (file:line) and point number when it has them. */
export interface TimelineLine { t: string; kind: string; text: string; source?: string; point?: number
  /** a device or view step's viewport name, as configured - the panel shows its label and icon (spec 31 F.3) */
  device?: string
  /** a note's files (0.42) - its chips in the read-back - and how many could not be kept ("1 file could not be kept") */
  files?: import('../../shared/files.ts').FileRef[]
  filesDropped?: number }

/** A drawing's element as a line names it (spec 40 section 7): `rectangle "Login" (rect-login)`, `paper`. */
const drawn = (d: DrawRef): string => (d.id ? `${d.type}${d.label ? ` "${d.label}"` : ''} (${d.id})` : 'paper')
/** `<span> "Save 20%"` - an element as a line names it; a secret stays "•••"; a drawing's element in its own words. */
const el = (b: Bundle): string => b.draw ? drawn(b.draw) :
  [b.tag ? `<${b.tag}>` : '', b.quote ? `"${b.quote}"` : b.ariaLabel ? `"${b.ariaLabel}"` : b.testId ? `#${b.testId}` : ''].filter(Boolean).join(' ') || 'an element'
/** The source without its column: file:line is what a reader follows. */
const src = (b: Bundle): string | undefined => (b.source ? b.source.replace(/:\d+:\d+$/, (m) => m.slice(0, m.lastIndexOf(':'))) : undefined)
/** What a stroke did, by the shape it reads as - "circled", "underlined" - and what it went over. */
const STROKE: Record<string, string> = { circle: 'circled', arrow: 'pointed at', underline: 'underlined', cross: 'crossed out', line: 'drew over', scribble: 'scribbled over' }
/** A frame as a reader says it: its last segment, capitalised. */
const frameName = (f?: string): string => {
  const last = (f ?? '').split('/').pop() ?? ''
  return last ? last[0].toUpperCase() + last.slice(1).replace(/-/g, ' ') : 'the frame'
}

/** The read-back's merged timeline (spec 27 Part 3): words and notes interleaved with every pick,
 *  click, hover, field, screen and UI step at the moment it happened, timed from the capture's first
 *  step. With `edited`, your edit stands in for the words (one line at 0:00); every step stays. */
export function timelineLines(r: CaptureRecord, edited?: string): TimelineLine[] {
  const t0 = r.timeline[0]?.at ?? 0
  const at = (ms: number) => clock(ms - t0)
  // your edit stands in for the words and the notes - an empty one too (you deleted them)
  const ed = edited === undefined ? undefined : edited.trim()
  const out: TimelineLine[] = ed !== undefined ? [{ t: at(t0), kind: 'words', text: ed ? `"${ed}"` : '(no words - your edit removed them)' }] : []
  let pictures = 0
  for (const s of r.timeline) {
    const t = at(s.at)
    // a drawing's element names its drawing where a DOM element names its source line (spec 40 section 7)
    const from = (b: Bundle, frame?: string) => (b.draw ? (frame ? { source: frame } : {}) : src(b) ? { source: src(b) } : {})
    switch (s.event) {
      case 'words': if (ed === undefined) out.push({ t, kind: 'words', text: `"${s.text}"` }); break
      // (0.42: its files stay with the record when the words were edited - the note line keeps only them then)
      case 'note': {
        const f = { ...(s.files?.length ? { files: s.files } : {}), ...(s.filesDropped ? { filesDropped: s.filesDropped } : {}) }
        if (ed === undefined) out.push({ t, kind: 'note', text: s.text ? `"${s.text}"` : '', ...f })
        else if (f.files || f.filesDropped) out.push({ t, kind: 'note', text: '', ...f })
        break
      }
      case 'pick': case 'click':
        out.push({ t, kind: s.event, text: `${el(s.bundle)}${s.mode !== 'canvas' && !s.bundle.draw ? ` · ${s.mode}` : ''}`, ...from(s.bundle, s.frame), ...(s.point != null ? { point: s.point } : {}) }); break
      case 'hover': out.push({ t, kind: 'hover', text: `held over ${el(s.bundle)}`, ...from(s.bundle, s.frame) }); break
      // `[0:12] (laser 2) circled <button> "Pay $153.60" · checkout/PayButton.tsx:14` - what it went over first, or where
      case 'laser': {
        const o = s.over[0]
        const verb = STROKE[s.shape?.kind] ?? 'drew over'
        const what = o ? (o.draw ? drawn(o.draw) : o.bundle ? el(o.bundle) : 'an element') : s.frames.length ? frameName(s.frames[0].frame).toLowerCase() : 'the canvas'
        const more = s.over.length > 1 ? ` (+${s.over.length - 1})` : ''
        out.push({ t, kind: 'laser', text: `${verb} ${what}${more}`, ...(o?.draw ? { source: o.frame ?? s.frame } : o?.bundle ? from(o.bundle) : {}), point: s.n }); break
      }
      case 'comment': out.push({ t, kind: 'comment', text: `${s.reply ? 'replied' : 'commented'} "${s.excerpt}"${s.queued ? ' · @marver' : ''}`, ...(s.frame ? { source: s.frame } : {}) }); break
      case 'place': out.push({ t, kind: 'place', text: `x ${Math.round(s.where.world.x)} · y ${Math.round(s.where.world.y)}${s.near ? ` · ${s.near}` : ''}` }); break
      case 'field': out.push({ t, kind: 'field', text: `${el(s.bundle)} → ${s.value}`, ...from(s.bundle) }); break
      case 'screen': out.push({ t, kind: 'screen', text: `moved to ${s.to}` }); break
      case 'scroll': out.push({ t, kind: 'scroll', text: `scrolled to ${Math.round(s.y)}` }); break
      case 'view': {
        const v = s.view
        const where = v.board ? (v.frames?.length ? `${v.board} / ${v.frames.map(frameName).join(', ')}` : v.board) : v.frames?.map(frameName).join(', ')
        const size = v.viewport ? `${v.viewport}${v.width ? ` ${v.width}×${v.height}` : ''}` : ''
        out.push({ t, kind: 'view', text: [where, size, v.theme].filter(Boolean).join(' · ') || 'the canvas', ...(v.viewport ? { device: v.viewport } : {}) }); break
      }
      case 'select': out.push({ t, kind: 'select', text: s.frames.map(frameName).join(', ') || 'nothing' }); break
      case 'device': out.push({ t, kind: 'device', text: `${frameName(s.frame)} · ${s.viewport}${s.width ? ` ${s.width}` : ''}`, device: s.viewport }); break
      case 'theme': out.push({ t, kind: 'theme', text: s.theme }); break
      case 'copied': out.push({ t, kind: 'copied', text: `${s.what} of ${frameName(s.frame)}` }); break
      case 'interact': out.push({ t, kind: 'interact', text: s.on ? 'on' : 'off' }); break
      case 'picture':
        pictures++
        out.push({ t, kind: 'picture', text: `${frameName(s.frame).toLowerCase()}${s.why === 'end' ? ` at E${s.strokes ? ' with its strokes' : ''}` : s.why === 'pick' ? ' at a pick' : s.why === 'stroke' ? ` · stroke${s.n !== undefined ? ` ${s.n}` : ''}` : ''}${s.source === 'live' ? ` · ${AS_SEEN}` : ''}`, point: pictures }); break
      case 'missing': out.push({ t, kind: 'missing', text: s.what }); break
    }
  }
  return out
}

/** A live picture's words (A4.6 #38): the Mac app's picture of the stage, as the owner saw it - not a render. */
const AS_SEEN = 'as you saw it'
/** A capture's picture as the read-back and the review's Capture tab caption it: "picture N", and "picture N · as you saw
 *  it" for a live one (its picture step says `source: 'live'`). */
export function pictureCaption(r: CaptureRecord, id: string, n: number): string {
  const live = r.timeline.some((s) => s.event === 'picture' && s.id === id && s.source === 'live')
  return `picture ${n}${live ? ` · ${AS_SEEN}` : ''}`
}

/** A line as plain text, the spec's format: `[0:05] (pick 1) <span> "Save 20%" · file.tsx:48`,
 *  `[0:04] "this badge"`, `[0:13] (interact on)`. */
export function lineText(l: TimelineLine): string {
  if (l.kind === 'words') return `[${l.t}] ${l.text}`
  if (l.kind === 'interact') return `[${l.t}] (interact ${l.text})`
  if (l.kind === 'copied') return `[${l.t}] (copied) ${l.text}`
  const head = l.point != null ? `${l.kind} ${l.point}` : l.kind
  return `[${l.t}] (${head}) ${l.text}${l.source ? ` · ${l.source}` : ''}`
}
