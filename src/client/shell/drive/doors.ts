/**
 * Agent drive's doors in the page (spec 47), and the person's own input.
 *
 * - **The dev socket**: the page says who it is (`sh:drive-hello`) and gets its id (`sh:drive-page`); a command comes to this page alone (`sh:drive`) and is
 *   answered once (`sh:drive-answer`). HTTP and the CLI come this way; they hold the dev token.
 * - **postMessage**: the page that embeds this one, and no other window. It may do nothing until the owner allowed its
 *   exact origin on this Mac (`marver drive allow`); the server is asked at its hello, at each command, and every 5 s
 *   while it is let in, so a `disallow` also ends what it hears. Every message goes to that origin, never `*`.
 * - **The person**: each press, key and wheel they make, in the shell or inside a frame - what ends a command, and what the
 *   embedding page is told (`hand`).
 *
 * The full dev shell alone loads this, behind a compile-time gate (App.tsx): no build carries any of it.
 */
import { refusal, STEP_NAMES, type Input, type ToParent } from '../../../shared/drive.ts'
import { onAppSays } from '../app-bridge.ts'
import { onMenuRelay } from '../goto.ts'
import { APP } from '../marver-app.ts'
import { PERF_RUN } from '../perf-run.ts'
import { CONFIG } from '../store.ts'
import { parts } from './parts.ts'
import { createDrive, type Drive, type Person } from './run.ts'
import { shell } from './shell.ts'

// ---- the person --------------------------------------------------------------------------------------------------

const TEXT = 'textarea, input, select, [contenteditable=""], [contenteditable="true"]'
const MODIFIERS = new Set(['Shift', 'Control', 'Alt', 'Meta', 'CapsLock', 'Fn'])

/**
 * Every input the person makes, counted once where it happens: the shell's window, and each frame's own document (the
 * stage's and a played drawing's too), which the shell never hears. Trusted events only - what a command clicks or types
 * is a script's, and never counts - plus a choice in the Mac app's menu, told as `go`. A held key repeats: one input.
 */
export function watchPerson(win: Window = window, escape: () => boolean = () => false): Person & { stop(): void; listening(): number } {
  const heard = new Set<(kind: Input) => void>(), offs = new Map<Document, () => void>()
  let count = 0, last: number | null = null
  const did = (kind: Input) => { count++; last = performance.now(); for (const fn of [...heard]) fn(kind) }
  const press = (e: Event) => { if (e.isTrusted) did('press') }
  const key = (e: KeyboardEvent) => {
    // their Esc may be for the UI an agent hid (run.ts `escape`): then it does only that - never one that leaves a field
    if (e.isTrusted && !e.repeat && e.key === 'Escape' && !(e.composedPath()[0] as Element).matches?.(TEXT) && escape()) { e.preventDefault(); e.stopImmediatePropagation() }
    if (e.isTrusted && !e.repeat && !MODIFIERS.has(e.key)) did('key')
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
export interface Rights { allowed: boolean; hands: boolean }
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
  ws.on('sh:drive-origin', (m) => asked.get(m?.ask)?.({ allowed: m.allowed === true, hands: m.allowed === true && m.hands === true }))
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

/** `hand` messages go at most this often; the stop itself never waits. */
const HAND_MS = 250
const AGAIN_MS = 5000

export function parentDoor(o: { win: Window; drive: Drive; person: Person; ask: Ask; booted: Promise<unknown>; version: string; againMs?: number }): () => void {
  const { win, drive, person } = o, parent = win.parent
  if (parent === win) return () => {}
  /** the origin let in, as the server last said; `sure` false while the server is silent: nothing is told then */
  let grant: { origin: string; hands: boolean; sure: boolean } | null = null
  let greeting: string | null = null
  const say = (origin: string, m: ToParent) => parent.postMessage(m, origin)

  async function rights(origin: string): Promise<Rights | null> {
    const r = await o.ask(origin)
    if (r?.allowed) { grant = { origin, hands: r.hands, sure: true }; watch() }   // a command under way reads `hands` off it: less now is less for it too
    else if (grant?.origin === origin) {
      if (r) { grant = null; unwatch(); drive.close(origin) } else grant.sure = false
    }
    return r
  }
  const refused = (origin: string) => say(origin, { marver: 'refused', v: 1, why: 'origin' })

  async function hello(origin: string): Promise<void> {
    // it asks every 250 ms until it hears something: one answer for those that come while this one is worked out
    if (greeting === origin) return
    greeting = origin
    try {
      const r = await rights(origin)
      if (!r) return
      if (!r.allowed) return refused(origin)
      await o.booted
      const now = await rights(origin)   // the boot may have taken a while
      if (now?.allowed) say(origin, { marver: 'ready', v: 1, version: o.version, steps: STEP_NAMES, hands: now.hands, state: drive.state() })
    } finally { greeting = null }
  }
  async function command(origin: string, raw: { id?: unknown }): Promise<void> {
    /** may it hear what comes next - asked of the server each time; a canvas that stopped is said only to one let in before */
    const heard = async (): Promise<boolean> => {
      const r = await rights(origin)
      if (r && !r.allowed) refused(origin)
      else if (!r && grant?.origin === origin) say(origin, refusal(String(raw.id ?? ''), { code: 'stopped', message: 'this canvas stopped - npx marver dev brings it back' }))
      return !!r?.allowed
    }
    if (!await heard()) return
    const fresh = async () => { const now = await rights(origin); return now && now.allowed && now.hands }
    const answer = await drive.run(raw, { hands: () => grant?.origin === origin && grant.sure && grant.hands, fresh, door: origin })
    if (await heard()) say(origin, answer)   // it holds where the person is: never to one the owner said no to meanwhile
  }
  const onMessage = (e: MessageEvent) => {
    // its direct parent alone, from an origin that can be answered (a sandboxed page has none)
    if (e.source !== parent || !/^https?:\/\//.test(e.origin)) return
    if (e.data?.marver === 'hello') void hello(e.origin)
    else if (e.data?.marver === 'drive') void command(e.origin, e.data)
  }
  win.addEventListener('message', onMessage)
  // the owner's word read again while a page is let in, and only then: a canvas nobody drives keeps no timer
  let again: ReturnType<typeof setInterval> | undefined
  function watch() { again ??= setInterval(() => { const at = grant?.origin; if (at) void rights(at).then((r) => { if (r && !r.allowed) refused(at) }) }, o.againMs ?? AGAIN_MS) }
  function unwatch() { clearInterval(again); again = undefined; clearTimeout(timer); timer = undefined; next = null }

  // told a turn later, so the state holds what their input did; then the latest of each quarter second
  let next: Input | null = null, timer: ReturnType<typeof setTimeout> | undefined
  const tell = () => {
    timer = undefined
    if (!next) return
    const kind = next
    next = null
    if (grant?.sure) say(grant.origin, { marver: 'hand', v: 1, kind, state: drive.state() })
    timer = setTimeout(tell, HAND_MS)
  }
  const off = person.on((kind) => { if (!grant) return; next = kind; timer ??= setTimeout(tell, 0) })
  return () => { win.removeEventListener('message', onMessage); clearInterval(again); clearTimeout(timer); off() }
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
  const person = watchPerson(window, () => drive.escape())
  // the server's name for this connection, the last it gave: what `--page` takes is what `state` says. It comes before any
  // answer about an origin, so no embedding page ever hears the one before it
  let page = ''
  const drive: Drive = createDrive({ ...parts, shell, person, page: () => page })
  const { hello, ask } = socketDoor({ ws, drive, label: label(), visible: shell.visible, named: (id) => { page = id } })
  document.addEventListener('visibilitychange', hello)
  onAppSays(hello)
  parentDoor({ win: window, drive, person, ask, booted: shell.booted, version: CONFIG.version ?? '0.0.0' })
  // dev-only inspection hook for tests, as show.ts's (this module is in no build)
  ;(window as unknown as { __mvDrive: unknown }).__mvDrive = { run: drive.run, state: drive.state, person }
}
