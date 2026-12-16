/**
 * Agent drive's executor (spec 47): a command off any door, run on the canvas the person is looking at, with one answer.
 *
 * - **Admission.** The whole command is checked before anything moves: its shape, a retry (the same id joins the run, or
 *   gets its answer again), click and type allowed, nothing held (words not sent, a capture recording), its `if`.
 * - **One owner of the view.** One command that changes anything runs at a time, whatever its door; a newer one, or any
 *   navigation (goto.ts's counter: a show, a link, Back), ends it. Reads and `prepare` end nothing.
 * - **Ended means no later effect.** Every effect gets `ctx`: `alive()` read right before it, and a signal that aborts when
 *   the command ends, for any reason - the person, a newer command, its deadline, its own end.
 * - **An answer means the person can see it.** Each step resolves once it is on screen; what a step points at is waited
 *   for until it shows. On a page in the background nothing is waited for, and the answer says `visible: false`.
 *
 * The shell, play, the elements, the spotlight and the UI mask are given to it, so its rules are tested without them.
 */
import { checkCommand, refusal, slideLabel, STEPS, timeoutOf, type Answer, type Command, type DriveError, type DriveState, type El, type Input, type Option, type Step, type UiState } from '../../../shared/drive.ts'
import type { Ctx, Done, ElementOps, Fail, PlayOps, Spotlight, Surface, UiOps, Went } from './contract.ts'
import type { Live, Shell } from './shell.ts'

/** The person's own input (doors.ts): how many so far, when the last one was, and each as it comes. */
export interface Person { count(): number; since(): number | null; on(fn: (kind: Input) => void): () => void }
export interface Parts { play: PlayOps; els: ElementOps; spot: Spotlight; ui: UiOps; shell: Shell; person: Person
  /** this page, as the server calls it */
  page: () => string }
/** Who sent a command. `door`: the door and who is behind it - an id is that caller's own. */
export interface Caller {
  door: string
  /** the grant it runs under, when that is not its door's for good: what it hides goes when that grant goes (`close`).
   *  Its ids stay its door's: one sent again under a renewed grant still runs once */
  grant?: string
  /** may it click and type - as of now: asked again before each */
  hands(): boolean
  /** may it click and type right now, asked afresh where its rights can change while a command runs: null, nobody said */
  fresh?(): Promise<boolean | null>
  /** past this time (Date.now) nobody waits for the answer any more: it may not start, nor go on */
  by?: number
}
export interface Drive {
  run(raw: unknown, o: Caller): Promise<Answer>
  state(): DriveState
  /** that door, or grant, closed (its origin is no longer allowed): what it still runs ends, and what it hid is back */
  close(door: string): void
  /** The person's Esc, before anyone else hears it. True: it brought back the UI an agent hid, and does only that. */
  escape(): boolean
  /** told when the person brings back what an agent hid - their Esc, H, the toolbar, leaving play - never when a command,
   *  `reset` or a grant that ends does */
  onPerson(fn: () => void): () => void
  /** what the embedding page is told of when it changes by itself: the page in front (`page`) and nothing over the canvas
   *  (`covered`) make an answer's `visible`; `held` */
  seen(): { page: boolean; covered: boolean; held: DriveState['held'] }
  /** the door of the command that changes anything running now, or null: what changes meanwhile is its own, its answer
   *  says it */
  busy(): string | null
  /** told as such a command's answer is made, in the same turn, with its door and the answer */
  onAnswer(fn: (door: string, answer: Answer) => void): () => void
  /** the page is about to load again: what runs ends */
  reloading(): void
}

/** How long something on the page may take to show, its entrance included, before the command gives up on it. */
const LAND_MS = 4000
/** Answers kept whole for a retry; of an older one, what came of it. Its id is never forgotten: it runs once. */
const WHOLE = 100
interface Kept { body: string; answer?: Promise<Answer>; brief?: Answer }
/** A command's fields, told apart from any other's without keeping its words (a typed text may be long). */
function digest(text: string): string {
  let a = 0x811c9dc5, b = 5381
  for (let i = 0; i < text.length; i++) { const c = text.charCodeAt(i); a = Math.imul(a ^ c, 0x01000193); b = Math.imul(b, 33) ^ c }
  return `${text.length} ${a >>> 0} ${b >>> 0}`
}

type Act = Done<{ edge?: true }>
const OK: Act = { ok: true }
const fail = (code: Fail['code'], message: string, options?: Option[]): Fail => ({ ok: false, code, message, ...(options?.length ? { options } : {}) })
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const nameOf = (el: El) => (typeof el === 'string' ? el : el.name)
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
const LATE: DriveError = { code: 'timeout', message: 'it took too long - what was on screen stays' }
const NO_HANDS: DriveError = { code: 'no-hands', message: 'click and type are not allowed for this page - its owner allows them with `marver drive allow <origin> --hands`' }
const NOT_PLAYING = fail('not-here', 'nothing is playing - "play" starts at any frame')
const BROKEN = fail('failed', 'this frame shows an error, nothing in it can be reached - "go" to another, or mend it')
const PLAYING = fail('not-here', 'the canvas is behind what plays - "open" or "exit" goes back to it')

/** A step that only looks, or only takes something away from over the view: never held, and it ends nothing of the person's. */
const harmless = (s: Step): boolean => STEPS[s.do] === 'read' || STEPS[s.do] === 'prepare' || (s.do === 'spotlight' && 'off' in s)
  || (s.do === 'ui' && Object.entries(s).every(([k, v]) => k === 'do' || v === true))
/** The steps a wheel stops: the ones it would fight with. A slide already on its way arrives. */
const WHEEL_STOPS = new Set<Step['do']>(['open', 'zoom', 'pan', 'scroll', 'reset'])

/** The steps that answer only once their frame is painted: play waits for it itself. */
const PAINTED = new Set<Step['do']>(['play', 'go', 'next', 'back'])

interface Flight { from: Caller; why: DriveError | null; step: number; ctx: Ctx; end(e: DriveError): void; ended: Promise<void>
  nav: number
  /** its deadline (Date.now) */
  until: number
  /** its rights are being asked: their answer, not the guess before it, says what happens */
  asking?: boolean
  /** what the spotlight was put on before the new slide showed (`beforeReveal`) */
  lit: Element | null
  /** its steps are done and it waits for the frame to be still (`settle`): that wait has a deadline of its own, and the
   *  command's never turns the move into a timeout */
  settling?: boolean }

export function createDrive({ play, els, spot, ui, shell, person, page }: Parts): Drive {
  let flight: Flight | null = null
  const kept = new Map<string, Kept>(), whole: string[] = []

  // ---- what is on screen ------------------------------------------------------------------------------------

  /** play is up: the deck and where it stands - with an error card on its stage too, which the next move leaves */
  const deckNow = () => (shell.canvas() ? null : play.list())
  /** the frame on stage, in reach */
  const playing = (): Surface | null => (shell.canvas() ? null : play.surface())
  const frameNow = (): string | null => { const on = playing()?.at; if (on) return on; const deck = deckNow(); return deck?.frames[deck.i] ?? null }
  // `place` rises with the board, the mode or the frame on stage, whoever changed it - also between two reads
  let place = 0, stood = ''
  const look = () => {
    const { board, mode, drawing } = shell.where(), frame = drawing ?? frameNow()
    const now = `${board} ${mode} ${frame}`
    if (now !== stood) { if (stood) place++; stood = now }
    return { board, mode, frame }
  }
  look()
  // what an agent hid stays hidden from a deck to a board and on; it is back when the PERSON leaves play - their Esc,
  // their Back: any way out that no command is making now
  const unhide = () => { owners.clear(); ui.clear() }
  // and what the person brings back is said: the agent may want to know they took over
  const people = new Set<() => void>()
  // an agent's move - a show, a link the app hands over, a command - brings the UI back too: nobody's own doing
  const tookBack = () => { if (!shell.byAgent()) for (const fn of [...people]) fn() }
  ui.onTaken(tookBack)
  shell.onDevicePicked(tookBack)   // the device they pick themselves: theirs, as the UI they bring back
  let behind = !shell.canvas()
  shell.onChange(() => {
    look()
    const was = behind
    behind = !shell.canvas()
    if (was && !behind && !flight?.ctx.alive()) { const hid = ui.hides(); unhide(); if (hid) tookBack() }
  })
  shell.onShut(() => { flight?.ctx.alive() })

  const state = (): DriveState => {
    const at = look(), { frame } = at
    const deck = at.mode === 'slides' ? play.list() : null
    return {
      page: page(), ...shell.view(), ...at, place, input: person.count(), title: frame && shell.titleOf(frame),
      slide: deck && deck.i >= 0 ? { n: deck.i + 1, of: deck.frames.length, label: slideLabel(deck.frames[deck.i]!, deck.i + 1) } : null,
      spotlight: spot.name(), ui: ui.read(), hand: person.since(),
      // what the viewer sees of what plays (spec 48 Part F)
      view: ((p) => (p ? els.view(p.doc) : null))(playing()),
    }
  }

  // ---- admission --------------------------------------------------------------------------------------------

  function run(raw: unknown, o: Caller): Promise<Answer> {
    const from = performance.now()
    const checked = checkCommand(raw)
    if (!checked.ok) return Promise.resolve(refusal(checked.id ?? '', checked.error))
    // checked, it holds its fields in one order: two that mean the same read the same
    const { command } = checked, body = digest(JSON.stringify(command)), key = `${o.door} ${command.id}`
    const before = kept.get(key)
    if (before) {
      if (before.body !== body) return Promise.resolve(refusal(command.id, { code: 'bad', message: 'this id was used for another command - a new one for each' }))
      return before.answer ?? Promise.resolve({ ...before.brief!, state: state() })
    }
    if (o.by !== undefined && Date.now() >= o.by) return Promise.resolve(refusal(command.id, LATE))
    const entry: Kept = { body }
    kept.set(key, entry)
    // its deadline, from now: one budget for its whole life, whatever it is
    const until = Math.min(Date.now() + timeoutOf(command), o.by ?? Infinity)
    return (entry.answer = admit(command, o, from, until).then((a) => {
      whole.push(key)
      if (whole.length > WHOLE) shorten(whole.shift()!)
      return a
    }))
  }
  /** An answer nobody asked again for: what came of it, never its id - a read's too, which may not be reused for a move. */
  function shorten(key: string): void {
    const old = kept.get(key)
    void old?.answer?.then((a) => {
      const { state: _, elements: __, ...rest } = a as Answer & { elements?: unknown }
      old.brief = (rest.ok ? rest : { ...rest, error: { ...rest.error, options: undefined } }) as Answer
      old.answer = undefined
    })
  }

  const held = (): DriveError | null => {
    const h = shell.held()
    return h && { code: 'held', message: h === 'words' ? 'the person has words not sent yet on this canvas - ask them to send or clear them' : 'a capture is recording - wait until it ends' }
  }

  async function admit(c: Command, o: Caller, from: number, until: number): Promise<Answer> {
    const no = (e: DriveError): Answer => ({ ...refusal(c.id, e, Math.round(performance.now() - from)), state: state() })
    const touches = c.steps.findIndex((s) => STEPS[s.do] === 'hands'), moves = c.steps.findIndex((s) => !harmless(s))
    if (touches >= 0 && !o.hands()) return no({ ...NO_HANDS, step: touches })
    const why = moves >= 0 ? (shell.shut() ?? held()) : null
    if (why) return no({ ...error(why), step: moves })
    if (c.if) {
      const now = state()
      if (c.if.page !== now.page || (c.if.place ?? now.place) !== now.place || (c.if.input ?? now.input) !== now.input) {
        return no({ code: 'moved', message: 'the canvas is no longer as you last saw it - read "state" and decide again' })
      }
    }
    const reads = c.steps.every((s) => STEPS[s.do] === 'read' || STEPS[s.do] === 'prepare')
    return reads ? quiet(c, from, until, no, o) : perform(c, o, from, until)
  }

  /** `door`: who hears it - the frame's own words (`detail`) go to the dev token's holder alone */
  const error = (f: Fail | DriveError, door?: string): DriveError => ({ code: f.code, message: 'detail' in f && f.detail && door === 'server' ? `${f.message}: ${f.detail}` : f.message, ...(f.options ? { options: f.options } : {}) })
  /** the person can see it: the page in front, and nothing over the canvas */
  const inSight = () => shell.visible() && !shell.covered()
  const done = (c: Command, from: number, more: Partial<Extract<Answer, { ok: true }>> = {}): Answer =>
    ({ marver: 'answer', v: 1, id: c.id, ok: true, done: c.steps.length, ms: Math.round(performance.now() - from), visible: inSight(), state: state(), ...more })

  /** Reads, and frames warmed up ahead: beside whatever runs. */
  async function quiet(c: Command, from: number, until: number, no: (e: DriveError) => Answer, o: Caller): Promise<Answer> {
    const s = c.steps[0]!
    const late = (): Answer => no({ ...LATE, step: 0 })
    if (Date.now() >= until) return late()
    if (s.do === 'state') return done(c, from)
    if (s.do === 'elements') {
      const at = aim(s)
      if (!at.ok) return no({ ...error(at), step: 0 })
      // a frame not up yet is loaded for it, and the read waits a moment only: it ends nothing, and holds nobody up
      const live = 'node' in at ? await shell.load(at.node, { signal: AbortSignal.timeout(Math.max(0, Math.min(LAND_MS, until - Date.now()))) }) : at
      if (Date.now() >= until) return late()
      if (!live.ok) return no({ ...error(live, o.door), step: 0 })
      return done(c, from, { elements: els.list(live.doc, s.find) })
    }
    // several are for later: none is waited for
    if (c.steps.length > 1 || s.do !== 'prepare') { for (const p of c.steps) if (p.do === 'prepare') void warm(p.frame); return done(c, from) }
    // one alone: warm, or why not at once - in what is left of its own time, never more
    let timer: ReturnType<typeof setTimeout> | undefined
    const ran = await Promise.race([warm(s.frame), new Promise<null>((r) => { timer = setTimeout(() => r(null), until - Date.now()) })])
    clearTimeout(timer)
    return ran !== null && Date.now() < until ? done(c, from, { warm: ran }) : late()
  }

  // ---- a command that changes something ---------------------------------------------------------------------

  async function perform(c: Command, o: Caller, from: number, until: number): Promise<Answer> {
    const moves = c.steps.some((s) => STEPS[s.do] === 'move')
    flight?.end({ code: 'superseded', message: 'a newer command took the canvas' })
    const f = takeOff(c, o, moves ? shell.navigate() : shell.navNow(), until)
    const mine = shell.asAgent(() => !f.why)   // what it brings back of the UI is not the person's
    const off = person.on((kind) => {
      const s = c.steps[f.step]!
      // waiting for the frame to be still (`settle`), any input of theirs ends it - a wheel too
      if (kind === 'wheel' && !f.settling && !WHEEL_STOPS.has(s.do) && !(s.do === 'spotlight' && shell.canvas())) return
      f.end({ code: 'interrupted', input: kind, message: 'the person took over - let them, then read "state"' })
    })
    // a wait reads nothing: what ends a command without an event (words typed, a navigation) is looked at here
    const watch = setInterval(f.ctx.alive, 100)
    const late = setTimeout(f.ctx.alive, f.until - Date.now() + 1)
    let n = 0, edge = false, settled: boolean | undefined
    try {
      await Promise.race([shell.booted, f.ended])
      if (moves && f.ctx.alive()) shell.takeCamera()
      for (; n < c.steps.length && f.ctx.alive(); n++) {
        f.step = n
        const r = await Promise.race([act(c, n, f), f.ended])
        if (!r) break
        // a step that says why it stopped is the answer - unless it only gave way: the stage may hear of the deadline
        // before the timer here, and then the command's own end is what happened
        // ...and one that came after its deadline is the deadline's - but a permission nobody answered stays `stopped`
        if (!r.ok && r.code !== 'superseded' && !f.why && (Date.now() < f.until || r.code === 'stopped')) { f.end(error(r.code === 'failed' ? shell.stopped() ?? r : r, o.door)); break }
        if (!f.ctx.alive()) break
        if (!r.ok) { f.end(error(r, o.door)); break }
        if (r.edge) edge = true
      }
      if (n === c.steps.length && shell.visible() && !PAINTED.has(c.steps[n - 1]!.do)) await Promise.race([shell.painted(), f.ended])
      // a move anywhere in it: the frame it leaves playing, whatever followed the move (a spotlight on it, a click that led
      // on) - `still` says nothing where none plays or none is in sight
      if (c.settle && n === c.steps.length && c.steps.some((s) => PAINTED.has(s.do))) settled = await still(f)
    } catch (e) {
      console.error('[marver] drive', e)   // said here alone: its words may be the prototype's
      f.end(error(shell.stopped() ?? fail('failed', 'the canvas could not do that')))
    } finally {
      off(); clearInterval(watch); clearTimeout(late); mine()
      if (flight === f) flight = null
    }
    // ended while its last step was being painted: done, and no longer what the person looks at
    const why = f.why
    f.end({ code: 'superseded', message: '' })   // closes `ctx`, for what still holds it
    const answer: Answer = !why ? done(c, from, { ...(edge ? { edge: true } : {}), ...(settled !== undefined ? { settled } : {}) })
      : { ...refusal(c.id, { ...why, step: f.step }, Math.round(performance.now() - from)), done: n, state: state() }
    for (const fn of [...answering]) fn(o.door, answer)   // in the same turn: what it says is what is true now
    return answer
  }

  /** `settle` (spec 48), a phase of its own once the last step has succeeded: the move is done, and this only says whether
   *  the frame it left playing is still. One absolute deadline from here - min(4 s, the command's less 250 ms) - and the
   *  command's own no longer applies: it ends with true, false, no word (nothing playing, out of sight), or superseded -
   *  never a timeout. The person still ends it at once. */
  async function still(f: Flight): Promise<boolean | undefined> {
    f.settling = true
    const by = Math.min(Date.now() + LAND_MS, f.until - 250)
    const s = playing()
    if (!s || !inSight() || f.why) return undefined
    // the same showing throughout: another one is no longer what this command left
    const shows = (p: Surface | null) => !!p && p.boot === s.boot && p.seq === s.seq
    const over = new AbortController(), stop = () => over.abort()
    const timer = setTimeout(stop, Math.max(0, by - Date.now()))
    f.ctx.signal.addEventListener('abort', stop, { once: true })
    const ctx: Ctx = { ...f.ctx, signal: over.signal, alive: () => !over.signal.aborted && f.ctx.alive() }
    let r: boolean
    try {
      // a step after the move may still be resizing what plays around the frame (the UI hidden: its 320 ms fit; another
      // device: the device's own) - the play view's finite animations, its own entrance included
      const play = s.iframe.closest?.('.sh-play'), resizing = () => !!play?.getAnimations({ subtree: true }).some((a) => a.playState === 'running' && Number((a.effect as KeyframeEffect | null)?.getComputedTiming().endTime) <= LAND_MS)
      while (resizing() && Date.now() < by && ctx.alive()) await wait(16)
      r = resizing() ? false : await Promise.race([els.untilStill(s.doc, ctx, { by, same: () => shows(playing()) && inSight() }),
        new Promise<false>((done) => over.signal.addEventListener('abort', () => done(false), { once: true }))])
    } finally { clearTimeout(timer); f.ctx.signal.removeEventListener('abort', stop) }
    // what it ended on, whatever ended the wait: a navigation or the person meanwhile is theirs (the command's own checks,
    // its deadline aside); another showing is superseded - covered or not; then nothing playing, or out of sight: no word
    if (!f.ctx.alive()) return undefined
    const now = playing()
    if (now && !shows(now)) { f.end({ code: 'superseded', message: 'the canvas went somewhere else meanwhile' }); return undefined }
    return now && inSight() ? r : undefined
  }

  function takeOff(c: Command, from: Caller, nav: number, until: number): Flight {
    const ctl = new AbortController(), touches = c.steps.map((s) => STEPS[s.do]).lastIndexOf('hands')
    const f: Flight = {
      from, nav, why: null, step: 0, lit: null, until,
      end(e) { if (!f.why) { f.why = e; ctl.abort() } },
      ended: new Promise((r) => ctl.signal.addEventListener('abort', () => r(), { once: true })),
      ctx: {
        signal: ctl.signal, still: c.motion === 'none' || reduced(), by: until,
        alive() {
          if (f.why) return false
          // the clock itself, not only the timer: a page that slept wakes with its timers late
          const why = Date.now() >= f.until && !f.settling ? LATE : touches >= f.step && !f.asking && !from.hands() ? NO_HANDS : !shell.isLatest(nav) ? { code: 'superseded' as const, message: 'the canvas went somewhere else meanwhile' }
            : shell.shut() ?? (c.steps.every(harmless) ? null : held())
          if (why) f.end(error(why))
          return !f.why
        },
      },
    }
    return (flight = f)
  }

  /** One step, resolved once the person can see what it did. */
  async function act(c: Command, i: number, f: Flight): Promise<Act> {
    const s = c.steps[i]!, { ctx } = f, next = c.steps[i + 1]
    switch (s.do) {
      case 'open': {
        let no: Fail | undefined
        const r = await shell.open(s, f.nav, out(ctx, (x) => { no = x }), ctx)
        return r.ok ? r : no ?? r
      }
      case 'zoom':
        if (!shell.canvas()) return PLAYING
        return 'to' in s ? shell.zoom(s.to, ctx) : zoomOn(s, ctx)
      case 'pan': return shell.canvas() ? shell.pan(s.x ?? 0, s.y ?? 0, ctx) : PLAYING
      case 'play': {
        const board = s.board ?? (s.frame && await shell.home(s.frame))
        if (!ctx.alive()) return OK
        const { drawing } = shell.where()
        const r = await show({ ...s, board, as: s.as ?? (s.frame ? kindOf(s.frame, board) : undefined) }, next, f)
        if (!r.ok || !drawing) return r
        // a drawing plays over everything: it closes once what comes next is known to be there
        const left = await shell.leaveFrame(ctx)
        if (left.ok) await shell.painted()
        return left.ok ? r : left
      }
      case 'go': {
        const deck = deckNow()
        if (!deck) return NOT_PLAYING
        const at = slide(s, deck.frames)
        return at.ok ? show({ frame: at.frame, as: modeNow() }, next, f) : at
      }
      case 'next': case 'back': return deckNow() ? arrive(() => play.step(s.do === 'next' ? 1 : -1, ctx), next, f) : NOT_PLAYING
      case 'exit':
        if (shell.canvas() && !shell.where().drawing) return OK
        spot.off(ctx)
        const left = await shell.leaveFrame(ctx)
        if (!left.ok) return left
        if (!shell.canvas()) { const r = await leavePlay(true, ctx); if (!r.ok) return r }
        return shell.rest(ctx)
      case 'prepare':
        // beside other steps it is for later: it keeps nobody waiting (alone, it is a read: `quiet`)
        void warm(s.frame)
        return OK
      case 'scroll': return scroll(s, ctx)
      case 'click': case 'type': return touch(s, f)
      case 'spotlight': {
        if ('off' in s) { spot.off(ctx); return OK }
        const r = await point(s, f)
        // never the old hole over a new view - unless something newer has the spotlight by now
        if (!r.ok && ctx.alive()) spot.off(ctx)
        return r
      }
      case 'ui': {
        const { do: _, ...part } = s
        ui.set(part)
        // the folders are the person's own setting, changed as they would: nobody's to take back
        if (part.all === true) owners.clear()
        for (const [k, v] of Object.entries(part) as [keyof UiState, boolean][]) if (k !== 'folders' && !(k === 'all' && v)) owners.set(k, f.from.grant ?? f.from.door)
        return OK
      }
      case 'reset': return reset(f)
      default: return fail('bad', `${s.do} goes alone in its command`)
    }
  }

  /** Warms a frame up as `play` would play it here. */
  const warm = (frame: string) => play.prepare(frame, kindOf(frame))
  const modeNow = () => { const m = shell.where().mode; return m === 'slides' || m === 'prototype' || m === 'focus' ? m : undefined }

  /** Out of play by a command's own step: what the agent hid stays hidden. */
  async function leavePlay(fit: boolean, ctx: Ctx): Promise<Done> {
    ui.keepWhile(ctx.alive)
    try { return await play.leave({ fit }, ctx) } finally { ui.keepWhile(null) }
  }

  /** A slide plays as a slide, on a plain board too. One made a moment ago, not known here yet, plays as the deck does. */
  const kindOf = (frame: string, board?: string) => {
    const here = shell.where(), slide = shell.isSlide(frame) ?? ((board ?? here.board) === here.board && here.mode === 'slides')
    return slide && shell.slidesOn(board ?? here.board) ? 'slides' as const : undefined
  }

  /** Out of play and of any frame the person is inside, as a move to the canvas starts; a refusal is kept to be said. */
  const out = (ctx: Ctx, refused: (f: Fail) => void) => async () => {
    spot.off(ctx)
    const left = await shell.leaveFrame(ctx)
    if (!left.ok) { refused(left); return false }
    return outOfPlay(ctx, refused)
  }
  const outOfPlay = async (ctx: Ctx, refused: (f: Fail) => void) => {
    const r = await leavePlay(false, ctx)
    if (r.ok || shell.canvas()) return true
    refused(r)
    return false
  }

  // ---- play ---------------------------------------------------------------------------------------------------

  /** Plays at a frame. A spotlight that comes next is put on the new slide before it is seen, where it can be. */
  function show(to: { frame?: string; board?: string; as?: 'slides' | 'prototype' | 'focus'; device?: string; theme?: string }, next: Step | undefined, f: Flight): Promise<Act> {
    const on = next?.do === 'spotlight' && 'on' in next && !next.node && (!next.frame || next.frame === to.frame) ? next.on : null
    const beforeReveal = on === null ? undefined : (s: Surface) => {
      const r = els.find(s.doc, on)
      // it comes with the slide, in its first picture: a fade of its own would lag behind it
      if (r.ok && f.ctx.alive()) { spot.on({ iframe: s.iframe, el: r.el, name: r.name, still: true }); f.lit = r.el }
    }
    return arrive(() => play.enter({ frame: to.frame, board: to.board, as: to.as, device: to.device, theme: to.theme, beforeReveal }, f.ctx), next, f)
  }
  /** A move in play: the spotlight of the slide it left goes, unless the next step is about to place it. */
  async function arrive(go: () => Promise<Done<{ edge?: true }>>, next: Step | undefined, f: Flight): Promise<Act> {
    const was = frameNow()
    const r = await go()
    if (!r.ok) return quietly(r, f)
    if (f.ctx.alive() && !f.lit && frameNow() !== was && next?.do !== 'spotlight') spot.off(f.ctx)
    return r.edge ? { ok: true, edge: true } : OK
  }

  /** A frame that failed says it in its own words, and they may hold what the person typed: an embedding page is told only
   *  that it did. (The dev token's holder can read the frame's file, and its error is how it mends it.) */
  const quietly = (r: Fail, f: Flight): Fail => (r.code === 'failed' && f.from.door !== 'server' ? fail('failed', 'the frame could not be shown - the canvas says why') : r)

  /** The slide a `go` names. One made during the talk is not in the list yet: play reads the board again for it. */
  function slide(s: Extract<Step, { do: 'go' }>, deck: string[]): Done<{ frame: string }> {
    if ('frame' in s) return { ok: true, frame: s.frame }
    const label = 'label' in s ? s.label.trim().toLowerCase().replace(/^0+(?=.)/, '') : ''
    const hits = 'n' in s ? deck.slice(s.n - 1, s.n) : deck.filter((id, i) => slideLabel(id, i + 1) === label)
    if (hits.length === 1) return { ok: true, frame: hits[0]! }
    const options = (ids: string[]) => ids.slice(0, 60).map((id) => ({ name: id, text: [slideLabel(id, deck.indexOf(id) + 1), shell.titleOf(id)].filter(Boolean).join(' - ') }))
    if (hits.length) return fail('several', `${hits.length} slides are numbered ${label} - go to one by its frame`, options(hits))
    return fail('missing', `no slide ${'n' in s ? s.n : s.label} - the deck has ${deck.length}`, options(deck))
  }

  // ---- inside a frame --------------------------------------------------------------------------------------------

  /** The frame a step means: the one playing, else a copy on the canvas - by its frame, its node, or the one selected. */
  function aim(s: { frame?: string; node?: string }): Done<Live> | Done<{ node: string }> {
    const at = playing()
    if (at) return !s.node && (!s.frame || s.frame === at.at) ? { ok: true, iframe: at.iframe, doc: at.doc } : fail('not-here', `${at.at} is what plays - "go" or "play" to another frame first`)
    if (deckNow()) return BROKEN
    if (!shell.canvas()) return fail('not-here', 'a drawing is open: its shapes are read with `marver draw describe`')
    const copies = shell.copies(s)
    if (copies.length === 1) return { ok: true, node: copies[0]!.node }
    if (copies.length) return fail('several', `${copies.length} frames here - name one by its node`, copies.map((x) => ({ name: x.frame, node: x.node })))
    return s.frame || s.node ? fail('missing', `${s.frame ?? s.node} is not on this board - "open" it`) : fail('missing', 'name the frame, or select one')
  }

  /** On the canvas: the frame woken, the element found, and brought to where its frame shows it. */
  async function reach(s: { on: El; frame?: string; node?: string }, ctx: Ctx): Promise<Done<{ live: Live; el: Element; name: string }>> {
    const at = aim(s)
    if (!at.ok) return at
    const live = 'node' in at ? await shell.load(at.node, { wake: true, signal: ctx.signal }) : at
    if (!live.ok) return live
    const r = els.find(live.doc, s.on)
    if (!r.ok) return r
    if (!els.seen(r.el)) { const there = await els.scroll(live.doc, { to: r.el }, ctx); if (!there.ok) return there }
    return { ok: true, live, el: r.el, name: r.name }
  }

  async function zoomOn(s: { on: El; frame?: string; node?: string }, ctx: Ctx): Promise<Act> {
    const r = await reach(s, ctx)
    return r.ok ? shell.fitTo(r.live, r.el, ctx) : r
  }

  async function point(s: { on: El; frame?: string; node?: string }, f: Flight): Promise<Act> {
    const r = await reach(s, f.ctx)
    if (!r.ok) return r
    if (shell.canvas() && !shell.inSight(r.live, r.el)) { const there = await shell.fitTo(r.live, r.el, f.ctx); if (!there.ok) return there }
    if (!f.ctx.alive()) return OK   // ended: what ended it is the answer
    if (f.lit !== r.el) spot.on({ iframe: r.live.iframe, el: r.el, name: r.name, still: f.ctx.still })
    return (await seen(r.el, f.ctx)) ? OK : fail('timeout', `"${nameOf(s.on)}" is there, and does not show`)
  }

  /** The element can be seen, its entrance over - at once on a page nobody sees, where no entrance runs. */
  async function seen(el: Element, ctx: Ctx): Promise<boolean> {
    let over = false
    const hidden = (async () => { while (!over && shell.visible()) await wait(100); return true })()
    try { return await Promise.race([els.untilSeen(el, ctx), hidden, wait(LAND_MS).then(() => false)]) } finally { over = true }
  }

  async function scroll(s: Extract<Step, { do: 'scroll' }>, ctx: Ctx): Promise<Act> {
    const at = playing()
    if (!at) return deckNow() ? BROKEN : NOT_PLAYING
    const named = 'to' in s ? (s.to === 'top' || s.to === 'bottom' ? null : s.to) : s.in ?? null
    const r = named && els.find(at.doc, named)
    if (r && !r.ok) return r
    return els.scroll(at.doc, 'by' in s ? { by: s.by, ...(r ? { in: r.el } : {}) } : { to: r ? r.el : s.to as 'top' | 'bottom', ...(s.align ? { align: s.align } : {}) }, ctx)
  }

  async function touch(s: Extract<Step, { do: 'click' | 'type' }>, f: Flight): Promise<Act> {
    const { ctx } = f
    if (shell.covered()) return fail('failed', `${shell.view().over} covers what plays - "reset" closes it`)
    const at = playing()
    if (!at) return deckNow() ? BROKEN : NOT_PLAYING
    const r = els.find(at.doc, s.on, { hands: true })
    if (!r.ok) return r
    // a slide still arriving takes no press: its view transition lies over the whole page until it is over
    const moving = () => at.doc.getAnimations().some((a) => ((a.effect as KeyframeEffect | null)?.pseudoElement ?? '').startsWith('::view-transition'))
    for (const by = performance.now() + LAND_MS; moving() && performance.now() < by && ctx.alive();) await wait(16)
    if (!(await seen(r.el, ctx))) return ctx.alive() ? fail('timeout', `"${r.name}" does not show`) : OK
    // one point: where the frame says a press lands, where the shell is asked if it is free, and where it is pressed
    const covered = fail('failed', `something on the canvas covers "${r.name}" - "ui" hides the bars, "reset" puts the rest away`)
    let p = els.pointOf(r.el, s.do)
    if (p && !shell.reaches(at, p)) return covered
    // the right to touch, asked now - after every wait, right before it: a long command may have outlived it. Nobody
    // answering is no
    f.asking = true
    const may = f.from.fresh ? await f.from.fresh().finally(() => { f.asking = false }) : (f.asking = false, true)
    if (may === null) return fail('stopped', 'the canvas could not say whether this page may still click - nothing was pressed')
    if (!may) return { ...NO_HANDS, ok: false }
    if (!ctx.alive()) return OK
    p = els.pointOf(r.el, s.do)
    if (p && !shell.reaches(at, p)) return covered
    // what follows is what this press itself started, caught around each of its dispatches - never the person's link
    let went: Went | null = null
    const dispatch = (fn: () => void) => { const w = play.press(ctx, fn); if (w) went = w }
    const did = s.do === 'click' ? await els.click(r.el, ctx, p ?? undefined, dispatch) : await els.type(r.el, s.text, { enter: s.enter, at: p ?? undefined, dispatch }, ctx)
    if (!did.ok) return did
    // where it led is part of it: the new frame on screen, or its error - and called off with the command, so nothing moves later
    const led = went ? await play.followed(went, ctx) : null
    return led && !led.ok ? quietly(led, f) : OK
  }
  const answering = new Set<(door: string, answer: Answer) => void>()
  /** Who set each part of the UI layer, so a page's grant ending takes back its own parts alone. */
  const owners = new Map<keyof UiState, string>()

  // ---- the rescue --------------------------------------------------------------------------------------------------

  /** Everything that can be put right is, in the order a person would: what covers the view, the modes, the chrome, play,
   *  then the whole board. What could not be is said once the rest is done. */
  async function reset(f: Flight): Promise<Act> {
    spot.off(f.ctx)
    unhide()        // first: what the person set shows again, then what they are stuck in is put right - as their own setting
    shell.clear()
    const left = await shell.leaveFrame(f.ctx)
    if (!f.ctx.alive()) return OK
    let no: Fail | undefined
    const r = await shell.refit(f.nav, () => outOfPlay(f.ctx, (x) => { no = x }), f.ctx)
    return shell.stopped() ?? (!r.ok ? no ?? r : left)
  }

  return {
    run, state,
    close(door) {
      if (flight && (flight.from.grant ?? flight.from.door) === door) flight.end({ code: 'not-here', message: 'this page may no longer drive the canvas' })
      const mine: (keyof UiState)[] = [...owners].filter(([, by]) => by === door).map(([part]) => part)
      if (mine.length) { for (const p of mine) owners.delete(p); ui.clear(mine) }
    },
    escape() {
      if (!ui.hides()) return false
      // play on its way: the Esc calls that off as it always does, and the UI is back with it
      if (shell.entering()) { unhide(); tookBack(); return false }
      if (!shell.canvas() || shell.covered()) return false
      unhide()
      tookBack()
      return true
    },
    onPerson(fn) { people.add(fn); return () => { people.delete(fn) } },
    seen: () => ({ page: shell.visible(), covered: shell.covered(), held: shell.held() }),
    busy: () => flight?.from.door ?? null,
    onAnswer(fn) { answering.add(fn); return () => { answering.delete(fn) } },
    reloading() { flight?.end({ code: 'failed', message: 'the page loads again - send hello once it has, and read "state"' }) },
  }
}
