/**
 * Agent drive's doors in the page (spec 47), and the person's own input.
 *
 * - **The dev socket**: the page says who it is (`sh:drive-hello`) and gets its id (`sh:drive-page`); a command comes to this page alone (`sh:drive`) and is
 *   answered once (`sh:drive-answer`). HTTP and the CLI come this way; they hold the dev token.
 * - **postMessage**: the page that embeds this one, and no other window. It may do nothing until the owner allowed its
 *   exact origin on this Mac (`marver drive allow`); the server is asked at its hello, at each command, before each
 *   message it is sent, and every 5 s while it is let in, so a `disallow` also ends what it hears. A grant for a while ends
 *   by this page's clock too. Every message goes to that origin, never `*`.
 * - **The person**: each press, key and wheel they make, in the shell or inside a frame - what ends a command, and what the
 *   embedding page is told (`hand`) - and what they bring back of the UI an agent hid (`ui`).
 * - **What changes by itself**: whether the person can see the canvas (`visibility`), and what holds every move (`held`),
 *   looked at while a page is let in; and a page about to load again (`reloading`).
 *
 * The full dev shell alone loads this, behind a compile-time gate (App.tsx): no build carries any of it.
 */
import { EVENTS, STEP_NAMES, type DriveState, type Input, type ToParent } from '../../../shared/drive.ts'
import { personActed } from '../agent-moves.ts'
import { onAppSays } from '../app-bridge.ts'
import { onMenuRelay } from '../goto.ts'
import { APP } from '../marver-app.ts'
import { PERF_RUN } from '../perf-run.ts'
import { CONFIG } from '../store.ts'
import { parts } from './parts.ts'
import { createDrive, type Drive, type Person } from './run.ts'
import { shell } from './shell.ts'
import { shownPage } from '../page-shown.ts'

// ---- the person --------------------------------------------------------------------------------------------------

const TEXT = 'textarea, input, select, [contenteditable=""], [contenteditable="true"]'
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

/**
 * Every input the person makes, counted once where it happens: the shell's window, and each frame's own document (the
 * stage's and a played drawing's too), which the shell never hears. Trusted events only - what a command clicks or types
 * is a script's, and never counts - plus a choice in the Mac app's menu, told as `go`. A held key repeats: one input.
 */
/**
 * `out`: their Escape now means they want out - an agent hid some of the UI, or something plays: told as `esc`, decided
 * here once, before `escape` has its say.
 */
export function watchPerson(win: Window = window, escape: () => boolean = () => false, out: () => boolean = () => false): Person & { stop(): void; listening(): number } {
  const heard = new Set<(kind: Input) => void>(), offs = new Map<Document, () => void>()
  let count = 0, last: number | null = null
  const did = (kind: Input) => { count++; last = performance.now(); personActed(); for (const fn of [...heard]) fn(kind) }
  const press = (e: Event) => { if (e.isTrusted) did('press') }
  const key = (e: KeyboardEvent) => {
    if (!e.isTrusted || e.repeat) return
    // told first, then what it brings back
    if (!MODIFIERS.has(e.key)) did(e.key === 'Escape' && out() ? 'esc' : 'key')
    // their Esc may be for the UI an agent hid (run.ts `escape`): then it does only that - never one that leaves a field
    if (e.key === 'Escape' && !(e.composedPath()[0] as Element).matches?.(TEXT) && escape()) { e.preventDefault(); e.stopImmediatePropagation() }
  }
  const wheel = (e: Event) => { if (e.isTrusted) did('wheel') }
  /** one document's input, ahead of its own handlers; once per document - a frame that loads again is a new one */
  const listen = (w: Window | null | undefined) => {
    try {
      const doc = w?.document
      if (!w || !doc || offs.has(doc)) return
      w.addEventListener('pointerdown', press, { capture: true, passive: true })
      w.addEventListener('keydown', key, true)
      w.addEventListener('wheel', wheel, { capture: true, passive: true })
      const off = () => {
        offs.delete(doc)
        try { w.removeEventListener('pointerdown', press, true); w.removeEventListener('keydown', key, true); w.removeEventListener('wheel', wheel, true) } catch { /* it went elsewhere */ }
      }
      offs.set(doc, off)
      // the document goes - its frame left the page, or loads another: nothing of it is kept here
      if (w !== win) w.addEventListener('pagehide', off, { once: true })
    } catch { /* a frame that left this origin: nothing of it is ours to hear */ }
  }
  listen(win)
  for (const f of win.document.querySelectorAll('iframe')) listen(f.contentWindow)
  // a frame's first word to the shell comes as it starts, its load event once all of it is in: the first of the two
  const spoke = (e: MessageEvent) => { const w = e.source as Window | null; try { if (w?.frameElement?.ownerDocument === win.document) listen(w) } catch { /* another origin's */ } }
  const loaded = (e: Event) => { if (e.target instanceof HTMLIFrameElement) listen(e.target.contentWindow) }
  win.addEventListener('message', spoke)
  win.document.addEventListener('load', loaded, true)
  const offMenu = onMenuRelay(() => did('go'))
  return {
    count: () => count,
    since: () => (last === null ? null : Math.round(performance.now() - last)),
    on(fn) { heard.add(fn); return () => { heard.delete(fn) } },
    listening: () => offs.size,
    stop() {
      for (const off of [...offs.values()]) off()
      offMenu(); win.removeEventListener('message', spoke); win.document.removeEventListener('load', loaded, true)
      heard.clear()
    },
  }
}

// ---- the dev socket ------------------------------------------------------------------------------------------------

export interface Socket { on(event: string, fn: (data: any) => void): void; send(event: string, data: unknown): void }
/** `until`: a grant for a while ends then (Date.now ms) */
export interface Rights { allowed: boolean; hands: boolean; until?: number }
/** What the owner decided on an origin; null when the server does not say (it stopped). */
export type Ask = (origin: string) => Promise<Rights | null>

export function socketDoor(o: { ws: Socket; drive: Drive; label: string; visible: () => boolean; named?: (id: string) => void; waitMs?: number }): { hello(): void; ask: Ask } {
  const { ws, drive } = o
  const asked = new Map<number, (r: Rights | null) => void>()
  let n = 0
  const hello = () => ws.send('sh:drive-hello', { label: o.label, visible: o.visible() })
  ws.on('vite:ws:connect', hello)   // a server that started again knows no page
  ws.on('sh:drive-page', (m) => { if (typeof m?.id === 'string') o.named?.(m.id) })
  ws.on('sh:drive', (m) => {
    void drive.run(m?.command, { hands: () => m?.hands === true, door: 'server', ...(typeof m?.by === 'number' ? { by: m.by } : {}) }).then((answer) => ws.send('sh:drive-answer', { req: m?.req, answer }))
  })
  ws.on('sh:drive-origin', (m) => asked.get(m?.ask)?.({ allowed: m.allowed === true, hands: m.allowed === true && m.hands === true, ...(typeof m.until === 'number' ? { until: m.until } : {}) }))
  hello()
  return {
    hello,
    ask: (origin) => new Promise((done) => {
      const ask = ++n
      const end = (r: Rights | null) => { clearTimeout(late); asked.delete(ask); done(r) }
      const late = setTimeout(() => end(null), o.waitMs ?? 2000)
      asked.set(ask, end)
      ws.send('sh:drive-origin', { origin, ask })
    }),
  }
}

// ---- the page that embeds this one -----------------------------------------------------------------------------------

/** `hand` messages go at most this often, apart as they are posted; the stop itself never waits. */
const HAND_MS = 250
const AGAIN_MS = 5000
/** How often what changes by itself is looked at, while a page is let in: a value counts once two looks agree. */
const LOOK_MS = 200
/** The longest a timer waits: a grant that ends later is looked at again then. */
const LONGEST = 2 ** 31 - 1

type Seen = ReturnType<Drive['seen']>
/** what an answer's `visible` says */
const shows = (s: Seen) => s.page && !s.covered

export function parentDoor(o: { win: Window; drive: Drive; person: Person; ask: Ask; booted: Promise<unknown>; version: string; againMs?: number; lookMs?: number
  /** told as the page is about to load again (Vite's `vite:beforeFullReload`) */
  reloads?: (fn: () => void) => void }): () => void {
  const { win, drive, person } = o, parent = win.parent
  if (parent === win) return () => {}
  /** the origin let in, as the server last said; `sure` false while the server is silent: nothing is heard, looked at or
   *  told then */
  let grant: { origin: string; key: string; hands: boolean; sure: boolean; until?: number } | null = null
  /** each grant's own key: what a command under it hid of the UI goes when that grant goes - an ended one renewed too */
  let grants = 0
  /** rises each time the grant is lost or in doubt: whatever was on its way for the grant before goes no further */
  let gen = 0
  /** this document is about to be replaced: it says `ready` no more */
  let departing = false
  let greeting: string | null = null
  /** a grant for a while ends at its time, by this page's clock - whatever the server has not said yet */
  const lapsed = (until?: number) => until !== undefined && Date.now() >= until

  async function rights(origin: string): Promise<Rights | null> {
    const said = await o.ask(origin), r = said && lapsed(said.until) ? { allowed: false, hands: false } : said
    if (r?.allowed) {
      // a command under way reads `hands` off it: less now is less for it too
      // one that ended by this page's clock, renewed before the page saw it end, is let go of all the same
      if (grant && lapsed(grant.until)) letGo()
      grant = { origin, key: grant?.origin === origin ? grant.key : `${origin} ${++grants}`, hands: r.hands, sure: true, until: r.until }
      watch()
    } else if (grant?.origin === origin) {
      if (r) letGo(); else doubt()
    }
    return r
  }
  /** what was on its way for the grant goes no further */
  function drop(): void { gen++; hand = null; back = null; clearTimeout(handTimer); handTimer = undefined }
  /** the server is silent: the person is not heard and nothing is looked at, until it says yes again */
  function doubt(): void { grant!.sure = false; drop(); clearInterval(looking); looking = undefined }
  function letGo(): void { const key = grant?.key; grant = null; drop(); unwatch(); if (key) drive.close(key) }
  /** The one message ever sent without a grant: no, and how to be let in is the owner's to say. */
  const refused = (origin: string) => parent.postMessage({ marver: 'refused', v: 1, why: 'origin' } satisfies ToParent, origin)
  /** a grant for a while that has ended goes, by this page's clock: true then */
  function expire(): boolean {
    if (!grant || !lapsed(grant.until)) return false
    const at = grant.origin
    letGo(); refused(at)
    return true
  }

  // every other message goes this one way, in order, for the grant it was made for (`g`): the server is asked whether that
  // grant holds, the message is made, and the grant and the clock are read once more right before it goes - to its
  // origin alone. A grant lost or in doubt meanwhile takes all that waits with it
  let queue: Promise<unknown> = Promise.resolve()
  function send(make: () => ToParent | null, g = gen): Promise<boolean> {
    const sent = queue.then(async () => {
      const origin = grant?.origin
      if (g !== gen || !origin || expire()) return false
      const r = await rights(origin)
      if (r && !r.allowed) refused(origin)
      if (g !== gen || !r?.allowed) return false
      const m = make()
      if (!m || g !== gen || !grant?.sure || grant.origin !== origin || expire()) return false
      parent.postMessage(m, origin)
      return true
    })
    queue = sent.catch(() => false)
    return sent
  }

  async function hello(origin: string): Promise<void> {
    // it asks every 250 ms until it hears something: one answer for those that come while this one is worked out
    if (greeting === origin) return
    greeting = origin
    try {
      const r = await rights(origin)
      if (!r) return
      if (!r.allowed) return refused(origin)
      const g = gen
      await o.booted   // the boot may take a while: the grant is asked for again as `ready` goes, and a page on its way out never says it
      await send(() => (departing ? null : { marver: 'ready', v: 1, version: o.version, steps: STEP_NAMES, events: EVENTS, hands: grant!.hands, state: drive.state(), settle: true, sleeps: true }), g)
    } finally { greeting = null }
  }
  async function command(origin: string, raw: { id?: unknown }): Promise<void> {
    const r = await rights(origin)
    if (r && !r.allowed) refused(origin)
    if (!r?.allowed) return   // a canvas that does not say runs nothing, and says nothing
    // the grant it runs under: its hands, and its end - a grant for a while is the command's deadline too
    const g = gen, { until, key } = grant!
    const fresh = async () => { const now = await rights(origin); return now && now.allowed && now.hands }
    const hands = () => g === gen && !!grant?.sure && grant.hands && !lapsed(grant.until)
    owed++
    try {
      const answer = await drive.run(raw, { hands, fresh, door: origin, grant: key, ...(until !== undefined ? { by: until } : {}) })
      await send(() => answer, g)   // it holds where the person is: never to one the owner said no to meanwhile
    } finally { owed-- }
  }
  const onMessage = (e: MessageEvent) => {
    // its direct parent alone, from an origin that can be answered (a sandboxed page has none)
    if (e.source !== parent || !/^https?:\/\//.test(e.origin)) return
    if (e.data?.marver === 'hello') void hello(e.origin)
    else if (e.data?.marver === 'drive') void command(e.origin, e.data)
  }
  win.addEventListener('message', onMessage)

  // while a page is let in, and only then - a canvas nobody drives keeps no timer: the owner's word read again, the
  // grant's end, and what changes by itself looked at
  let again: ReturnType<typeof setInterval> | undefined, looking: ReturnType<typeof setInterval> | undefined, ends: ReturnType<typeof setTimeout> | undefined
  function watch() {
    again ??= setInterval(() => {
      const at = grant?.origin
      if (at && !expire()) void rights(at).then((r) => { if (r && !r.allowed) refused(at) })
    }, o.againMs ?? AGAIN_MS)
    clearTimeout(ends)
    const end = () => { if (!expire() && grant?.until !== undefined) ends = setTimeout(end, Math.min(LONGEST, grant.until - Date.now())) }
    if (grant?.until !== undefined) ends = setTimeout(end, Math.min(LONGEST, grant.until - Date.now()))
    if (!looking) {
      // from what is true as it is let in - or, back from a silence, from what was told before it
      const now = drive.seen()
      if (!told) base = told = now
      last = now
      looking = setInterval(look, o.lookMs ?? LOOK_MS)
    }
  }
  function unwatch() {
    clearInterval(again); clearInterval(looking); clearTimeout(ends); again = looking = ends = undefined
    told = base = last = null
  }

  // the person's input: the latest since the last one told - an Esc before anything else - a turn later, so the state
  // holds what it did; then a quarter second apart, as posted
  let hand: Input | null = null, handTimer: ReturnType<typeof setTimeout> | undefined, handAt = -Infinity
  function handSoon(): void {
    if (handTimer !== undefined || !hand) return
    const g = gen
    handTimer = setTimeout(() => {
      void send(() => { const kind = hand; hand = null; return kind && { marver: 'hand', v: 1, kind, state: drive.state() } }, g).then((posted) => {
        if (posted) handAt = performance.now()
        if (g !== gen) return
        handTimer = undefined
        sayBack(); handSoon()
      })
    }, Math.max(0, handAt + HAND_MS - performance.now()))
  }
  const offHand = person.on((kind) => {
    if (!grant?.sure) return
    hand = hand === 'esc' ? 'esc' : kind
    handSoon()
  })

  // the person brought back what an agent hid: once for one act of theirs, told after the input that did it
  // - with the state as that act of theirs left it (its own turn over): a command after it says its own in its answer
  let back: DriveState | null = null
  function sayBack(): void {
    const state = back
    if (!state || handTimer !== undefined) return
    back = null
    void send(() => ({ marver: 'ui', v: 1, by: 'person', state }))
  }
  const offUi = drive.onPerson(() => {
    if (!grant?.sure) return
    const waiting = !!back, g = gen
    back = drive.state()
    queueMicrotask(() => { if (back && g === gen) back = drive.state() })
    if (!waiting && handTimer === undefined) setTimeout(sayBack, 0)
  })

  // what the answers' `visible` and `held` say, changed by itself: a value two looks agree on (`base`) that differs from
  // the one told, told once - read again as it goes. While this page's own command runs, and until it has its answer,
  // what changes is the command's: its answer says it (`told` is then what it said), and nothing more is sent for it.
  // Another door's command (the CLI) is heard of by nobody here: only what covers the view is its doing - a reset puts
  // search away - and the person's tab and words are still told
  let last: Seen | null = null, base: Seen | null = null, told: Seen | null = null, owed = 0
  const telling = { visibility: false, held: false }
  const ours = () => owed > 0 || (!!grant && drive.busy() === grant.origin)
  function look() {
    const now = drive.seen(), was = last
    last = now
    if (ours()) { if (base) base = now; return }
    if (!grant?.sure || !base || !told || !was) return
    base = { page: was.page === now.page ? now.page : base.page, covered: was.covered === now.covered ? now.covered : base.covered, held: was.held === now.held ? now.held : base.held }
    if (drive.busy()) { base = { ...base, covered: now.covered }; told = { ...told, covered: now.covered } }
    // what the page knows holds, whatever its parts did meanwhile (back in front, under search): they are known with it
    if (shows(base) === shows(told)) told = { ...told, page: base.page, covered: base.covered }
    if (shows(base) !== shows(told)) tell('visibility')
    if (base.held !== told.held) tell('held')
  }
  function tell(what: 'visibility' | 'held'): void {
    if (telling[what]) return
    telling[what] = true
    void send(() => {
      const now = drive.seen()
      if (!told || ours()) return null
      if (what === 'visibility') {
        if (shows(now) === shows(told)) return null
        told = { ...told, page: now.page, covered: now.covered }
        return { marver: 'visibility', v: 1, visible: shows(now), state: drive.state() }
      }
      if (now.held === told.held) return null
      told = { ...told, held: now.held }
      return { marver: 'held', v: 1, held: now.held, state: drive.state() }
    }).finally(() => { telling[what] = false })
  }
  const offAnswer = drive.onAnswer((door, answer) => {
    if (!told || !base || !last) return
    const now = drive.seen()
    // this page's: all of it is what the answer says - when it says it: a refusal names no `visible`, so whether the person
    // sees it is still to be told (its state says what holds); another door's: what covers the view
    if (door === grant?.origin && 'visible' in answer) told = base = last = now
    else if (door === grant?.origin) { told = { ...told, held: now.held }; base = last = now }
    else { told = { ...told, covered: now.covered }; base = { ...base, covered: now.covered }; last = { ...last, covered: now.covered } }
  })

  // about to load again: what runs ends, and the page is told while its grant can still be asked for - best effort
  o.reloads?.(() => {
    departing = true
    drive.reloading()
    void send(() => ({ marver: 'reloading', v: 1 }))
  })
  return () => { win.removeEventListener('message', onMessage); grant = null; drop(); unwatch(); offHand(); offUi(); offAnswer() }
}

// ---- both, in this page ----------------------------------------------------------------------------------------------

/** What this page is called: `?view=<name>` in its address (a page that embeds it names it so), else where it runs. */
const label = () => new URLSearchParams(location.search).get('view')?.trim() || (APP ? 'app' : 'browser')

let started = false
/** App.tsx, once the shell listens. */
export function startDrive(): void {
  const ws = import.meta.hot as Socket | undefined
  // a headless perf run is nobody's page
  if (started || !ws || PERF_RUN) return
  started = true
  const person = watchPerson(window, () => drive.escape(), () => parts.ui.hides() || !shell.canvas())
  // the server's name for this connection, the last it gave: what `--page` takes is what `state` says. It comes before any
  // answer about an origin, so no embedding page ever hears the one before it
  let page = ''
  const drive: Drive = createDrive({ ...parts, shell, person, page: () => page })
  const { hello, ask } = socketDoor({ ws, drive, label: label(), visible: shell.visible, named: (id) => { page = id } })
  shownPage.addEventListener('visibilitychange', hello)
  onAppSays(hello)
  parentDoor({ win: window, drive, person, ask, booted: shell.booted, version: CONFIG.version ?? '0.0.0', reloads: (fn) => ws.on('vite:beforeFullReload', fn) })
  // dev-only inspection hook for tests, as show.ts's (this module is in no build)
  ;(window as unknown as { __mvDrive: unknown }).__mvDrive = { run: drive.run, state: drive.state, person }
}
