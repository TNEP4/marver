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
import { checkCommand, refusal, slideLabel, STEPS, timeoutOf, type Answer, type Command, type DriveError, type DriveState, type El, type Input, type Option, type Step } from '../../../shared/drive.ts'
import type { Ctx, Done, ElementOps, Fail, PlayOps, Spotlight, Surface, UiOps } from './contract.ts'
import type { Live, Shell } from './shell.ts'

/** The person's own input (doors.ts): how many so far, when the last one was, and each as it comes. */
export interface Person { count(): number; since(): number | null; on(fn: (kind: Input) => void): () => void }
export interface Parts { play: PlayOps; els: ElementOps; spot: Spotlight; ui: UiOps; shell: Shell; person: Person
  /** this page, as the server calls it */
  page: () => string }
export interface Drive {
  /** `door`: the door and who is behind it - an id is that caller's own */
  run(raw: unknown, o: { hands: boolean; door: string }): Promise<Answer>
  state(): DriveState
  /** that door closed (its origin is no longer allowed): what it still runs ends */
  close(door: string): void
}

/** How long something on the page may take to show, its entrance included, before the command gives up on it. */
const LAND_MS = 4000
/** Answers kept for retries. */
const KEPT = 200

type Act = Done<{ edge?: true }>
const OK: Act = { ok: true }
const fail = (code: Fail['code'], message: string, options?: Option[]): Fail => ({ ok: false, code, message, ...(options?.length ? { options } : {}) })
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms))
const nameOf = (el: El) => (typeof el === 'string' ? el : el.name)
const reduced = () => typeof matchMedia === 'function' && matchMedia('(prefers-reduced-motion: reduce)').matches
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

interface Flight { door: string; why: DriveError | null; step: number; ctx: Ctx; end(e: DriveError): void; ended: Promise<void>
  nav: number
  /** what the spotlight was put on before the new slide showed (`beforeReveal`) */
  lit: Element | null }

export function createDrive({ play, els, spot, ui, shell, person, page }: Parts): Drive {
  let flight: Flight | null = null
  const kept = new Map<string, { body: string; answer: Promise<Answer> }>()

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
  // what an agent hid for a presentation is back when it ends, however it ends: the person's Esc too
  let behind = !shell.canvas()
  shell.onChange(() => {
    look()
    const was = behind
    behind = !shell.canvas()
    if (was && !behind) ui.clear()
  })

  const state = (): DriveState => {
    const at = look(), { frame } = at
    const deck = at.mode === 'slides' ? play.list() : null
    return {
      page: page(), ...shell.view(), ...at, place, input: person.count(), title: frame && shell.titleOf(frame),
      slide: deck && deck.i >= 0 ? { n: deck.i + 1, of: deck.frames.length, label: slideLabel(deck.frames[deck.i]!, deck.i + 1) } : null,
      spotlight: spot.name(), ui: ui.read(), hand: person.since(),
    }
  }

  // ---- admission --------------------------------------------------------------------------------------------

  function run(raw: unknown, o: { hands: boolean; door: string }): Promise<Answer> {
    const from = performance.now()
    const checked = checkCommand(raw)
    if (!checked.ok) return Promise.resolve(refusal(checked.id ?? '', checked.error))
    // checked, it holds its fields in one order: two that mean the same read the same
    const { command } = checked, body = JSON.stringify(command), key = `${o.door} ${command.id}`
    const before = kept.get(key)
    if (before) return before.body === body ? before.answer : Promise.resolve(refusal(command.id, { code: 'bad', message: 'this id was used for another command - a new one for each' }))
    const answer = admit(command, o, from)
    kept.set(key, { body, answer })
    if (kept.size > KEPT) kept.delete(kept.keys().next().value!)
    return answer
  }

  const held = (): DriveError | null => {
    const h = shell.held()
    return h && { code: 'held', message: h === 'words' ? 'the person has words not sent yet on this canvas - ask them to send or clear them' : 'a capture is recording - wait until it ends' }
  }

  async function admit(c: Command, { hands, door }: { hands: boolean; door: string }, from: number): Promise<Answer> {
    const no = (e: DriveError): Answer => ({ ...refusal(c.id, e, Math.round(performance.now() - from)), state: state() })
    const touches = c.steps.findIndex((s) => STEPS[s.do] === 'hands'), moves = c.steps.findIndex((s) => !harmless(s))
    if (touches >= 0 && !hands) return no({ code: 'no-hands', step: touches, message: 'click and type are not allowed for this page - its owner allows them with `marver drive allow <origin> --hands`' })
    const why = moves >= 0 ? (shell.shut() ?? held()) : null
    if (why) return no({ ...error(why), step: moves })
    if (c.if) {
      const now = state()
      if (c.if.page !== now.page || (c.if.place ?? now.place) !== now.place || (c.if.input ?? now.input) !== now.input) {
        return no({ code: 'moved', message: 'the canvas is no longer as you last saw it - read "state" and decide again' })
      }
    }
    const reads = c.steps.every((s) => STEPS[s.do] === 'read' || STEPS[s.do] === 'prepare')
    return reads ? quiet(c, from, no) : perform(c, door, from)
  }

  const error = (f: Fail | DriveError): DriveError => ({ code: f.code, message: f.message, ...(f.options ? { options: f.options } : {}) })
  const done = (c: Command, from: number, more: Partial<Extract<Answer, { ok: true }>> = {}): Answer =>
    ({ marver: 'answer', v: 1, id: c.id, ok: true, done: c.steps.length, ms: Math.round(performance.now() - from), visible: shell.visible(), state: state(), ...more })

  /** Reads, and frames warmed up ahead: beside whatever runs. */
  async function quiet(c: Command, from: number, no: (e: DriveError) => Answer): Promise<Answer> {
    const s = c.steps[0]!
    if (s.do === 'elements') {
      const at = aim(s)
      if (!at.ok) return no({ ...error(at), step: 0 })
      // a frame not up yet is loaded for it, and the read waits a moment only: it ends nothing, and holds nobody up
      const live = 'node' in at ? await shell.load(at.node, { signal: AbortSignal.timeout(Math.min(LAND_MS, timeoutOf(c))) }) : at
      if (!live.ok) return no({ ...error(live), step: 0 })
      return done(c, from, { elements: els.list(live.doc, s.find) })
    }
    await Promise.race([Promise.all(c.steps.map((p) => p.do === 'prepare' && play.prepare(p.frame))), wait(timeoutOf(c))])
    return done(c, from)
  }

  // ---- a command that changes something ---------------------------------------------------------------------

  async function perform(c: Command, door: string, from: number): Promise<Answer> {
    const moves = c.steps.some((s) => STEPS[s.do] === 'move')
    flight?.end({ code: 'superseded', message: 'a newer command took the canvas' })
    const f = takeOff(c, door, moves ? shell.navigate() : shell.navNow())
    const off = person.on((kind) => {
      const s = c.steps[f.step]!
      if (kind === 'wheel' && !WHEEL_STOPS.has(s.do) && !(s.do === 'spotlight' && shell.canvas())) return
      f.end({ code: 'interrupted', input: kind, message: 'the person took over - let them, then read "state"' })
    })
    // a wait reads nothing: what ends a command without an event (words typed, a navigation) is looked at here
    const watch = setInterval(f.ctx.alive, 100)
    const late = setTimeout(() => f.end({ code: 'timeout', message: 'it took too long - what was on screen stays' }), timeoutOf(c) - (performance.now() - from))
    let n = 0, edge = false
    try {
      await Promise.race([shell.booted, f.ended])
      if (moves && f.ctx.alive()) shell.takeCamera()
      for (; n < c.steps.length && f.ctx.alive(); n++) {
        f.step = n
        const r = await Promise.race([act(c, n, f), f.ended])
        // ended while it ran: what it answers then says nothing of what is on screen
        if (!r || f.why) break
        if (!r.ok) { f.end(error(r.code === 'failed' ? shell.stopped() ?? r : r)); break }
        if (r.edge) edge = true
      }
      if (n === c.steps.length && shell.visible() && !PAINTED.has(c.steps[n - 1]!.do)) await shell.painted()
    } catch (e) {
      f.end(error(shell.stopped() ?? fail('failed', (e as Error).message)))
    } finally {
      off(); clearInterval(watch); clearTimeout(late)
      f.end({ code: 'superseded', message: '' })   // the reason, if none came first, is not said: it only closes `ctx`
      if (flight === f) flight = null
    }
    if (n === c.steps.length) return done(c, from, edge ? { edge: true } : {})
    return { ...refusal(c.id, { ...f.why!, step: f.step }, Math.round(performance.now() - from)), done: n, state: state() }
  }

  function takeOff(c: Command, door: string, nav: number): Flight {
    const ctl = new AbortController()
    const f: Flight = {
      door, nav, why: null, step: 0, lit: null,
      end(e) { if (!f.why) { f.why = e; ctl.abort() } },
      ended: new Promise((r) => ctl.signal.addEventListener('abort', () => r(), { once: true })),
      ctx: {
        signal: ctl.signal, still: c.motion === 'none' || reduced(),
        alive() {
          if (f.why) return false
          const why = !shell.isLatest(nav) ? { code: 'superseded' as const, message: 'the canvas went somewhere else meanwhile' }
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
        if (shell.where().drawing) await shell.leaveFrame(ctx)   // a drawing plays over everything: it closes first
        return show({ ...s, board }, next, f)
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
        await shell.leaveFrame(ctx)
        if (!shell.canvas()) { const r = await play.leave({ fit: true }, ctx); if (!r.ok) return r }
        return shell.rest(ctx)
      case 'prepare': {
        const warm = play.prepare(s.frame)
        // beside other steps it is for later: it keeps nobody waiting
        if (c.steps.length === 1) await warm
        return OK
      }
      case 'scroll': return scroll(s, ctx)
      case 'click': case 'type': return touch(s, ctx)
      case 'spotlight': {
        if ('off' in s) { spot.off(ctx); return OK }
        const r = await point(s, f)
        // never the old hole over a new view - unless something newer has the spotlight by now
        if (!r.ok && ctx.alive()) spot.off(ctx)
        return r
      }
      case 'ui': { const { do: _, ...part } = s; ui.set(part); return OK }
      case 'reset': return reset(f)
      default: return fail('bad', `${s.do} goes alone in its command`)
    }
  }

  const modeNow = () => { const m = shell.where().mode; return m === 'slides' || m === 'prototype' || m === 'focus' ? m : undefined }

  /** Out of play and of any frame the person is inside, as a move to the canvas starts; a refusal is kept to be said. */
  const out = (ctx: Ctx, refused: (f: Fail) => void) => async () => {
    spot.off(ctx)
    await shell.leaveFrame(ctx)
    const r = await play.leave({ fit: false }, ctx)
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
    if (!r.ok) return r
    if (f.ctx.alive() && !f.lit && frameNow() !== was && next?.do !== 'spotlight') spot.off(f.ctx)
    return r.edge ? { ok: true, edge: true } : OK
  }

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
    return els.scroll(at.doc, 'by' in s ? { by: s.by, ...(r ? { in: r.el } : {}) } : { to: r ? r.el : s.to as 'top' | 'bottom' }, ctx)
  }

  async function touch(s: Extract<Step, { do: 'click' | 'type' }>, ctx: Ctx): Promise<Act> {
    const at = playing()
    if (!at) return deckNow() ? BROKEN : NOT_PLAYING
    const r = els.find(at.doc, s.on, { hands: true })
    if (!r.ok) return r
    const did = s.do === 'click' ? await els.click(r.el, ctx) : await els.type(r.el, s.text, { enter: s.enter }, ctx)
    if (!did.ok) return did
    // where it led: a link in the stage starts its swap in the click itself, and the state waits for the new frame
    await wait(0)
    const stage = (at.win as Window & { __mvStage?: { seq: number; at: string | null } }).__mvStage
    if (stage && stage.seq !== at.seq) {
      for (const by = performance.now() + LAND_MS; ctx.alive() && performance.now() < by && shell.visible() && (!stage.at || playing()?.at !== stage.at);) await wait(16)
    }
    return OK
  }

  // ---- the rescue --------------------------------------------------------------------------------------------------

  /** Everything that can be put right is, in the order a person would: what covers the view, the modes, the chrome, play,
   *  then the whole board. What could not be is said once the rest is done. */
  async function reset(f: Flight): Promise<Act> {
    spot.off(f.ctx)
    ui.clear()     // first: what the person set shows again, then what they are stuck in is put right - as their own setting
    shell.clear()
    let no: Fail | undefined
    const r = await shell.refit(f.nav, out(f.ctx, (x) => { no = x }), f.ctx)
    return shell.stopped() ?? (r.ok ? r : no ?? r)
  }

  return { run, state, close: (door) => { if (flight?.door === door) flight.end({ code: 'not-here', message: 'this page may no longer drive the canvas' }) } }
}
