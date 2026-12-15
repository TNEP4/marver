/**
 * `marver drive` (spec 47): an agent runs the canvas the person has open - go to a place, play a deck, point, click, put a
 * broken view right. Each command is one step of shared/drive.ts (`run` takes several), sent to the dev server, which hands
 * it to one open page and answers once the person can see the result. One line comes back; a refusal names the command to
 * run next. `allow`, `disallow`, `forget` and `allowed` decide which pages that embed a canvas may drive it, on this Mac.
 *
 * The table below is the whole command: what it takes, what it makes, and the list `npx marver drive` prints.
 */
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { NAME, ROUTE } from './name.ts'
import { checkCommand, refusal, timeoutOf, type Answer, type Code, type DriveError, type DriveState, type PageInfo } from '../shared/drive.ts'
import { readDevInfo } from '../server/work.ts'

const RUN = `npx ${NAME} drive`

const OPTIONS = {
  root: { type: 'string' }, page: { type: 'string' }, json: { type: 'boolean' },
  board: { type: 'string' }, frame: { type: 'string' }, node: { type: 'string' }, nth: { type: 'string' }, in: { type: 'string' },
  as: { type: 'string' }, device: { type: 'string' }, theme: { type: 'string' },
  down: { type: 'string' }, up: { type: 'string' }, left: { type: 'string' }, right: { type: 'string' },
  enter: { type: 'boolean' }, off: { type: 'boolean' }, settle: { type: 'boolean' }, align: { type: 'string' },
  hide: { type: 'string', multiple: true }, show: { type: 'string', multiple: true },
  hands: { type: 'boolean' }, again: { type: 'boolean' }, for: { type: 'string' },
} as const
type Flag = keyof typeof OPTIONS
type Flags = ReturnType<typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>>['values']
/** What any command takes. */
const ALWAYS: Flag[] = ['root', 'page', 'json']

/** A command that cannot be sent: said as an answer, like the page's own refusals. */
class Refused extends Error {
  code: Code
  next?: string
  constructor(message: string, code: Code = 'bad', next?: string) { super(message); this.code = code; this.next = next }
}

// ---- the words, as steps -----------------------------------------------------------------------

/** The fields of a step as typed; `checkCommand` reads them, and drops what is absent. */
type Fields = Record<string, unknown>
interface Verb { use: string; does: string; flags?: Flag[]; step(a: string[], f: Flags, root: string): Fields | Promise<Fields> }

const frameId = (w: string) => w.replace(/^design\/scenes\//, '').replace(/\.(tsx|jsx|html)$/, '')
const need = (a: string[], what: string): string => { const w = a.join(' '); if (!w) throw new Refused(`name ${what}`); return w }
const num = (f: Flags, k: 'down' | 'up' | 'left' | 'right' | 'nth'): number | undefined => {
  if (f[k] === undefined) return undefined
  const n = Number(f[k])
  if (!String(f[k]).trim() || !Number.isFinite(n)) throw new Refused(`--${k} takes a number`)
  return n
}
/** `--down 0.8` or `--up 0.8`, as one number. */
const along = (f: Flags, plus: 'down' | 'right', minus: 'up' | 'left'): number | undefined => {
  const p = num(f, plus), m = num(f, minus)
  return p === undefined && m === undefined ? undefined : (p ?? 0) - (m ?? 0)
}
const el = (a: string[], f: Flags, what = 'the element, as it is labelled'): unknown => {
  const name = need(a, what), nth = num(f, 'nth')
  return nth === undefined ? name : { name, nth }
}
const on = (a: string[], f: Flags) => ({ on: el(a, f), frame: f.frame, node: f.node })

/** The words `marver show` takes, as one place. A frame alone goes without a board: the page shows it on the board it is
 *  on, else where it lives - on no board too. */
async function place(root: string, words: string[], board?: string): Promise<Fields> {
  const said = need(words, 'a board, a scene or a frame')
  try {
    const { scanFrames } = await import('../server/manifest.ts')
    if (!board && words.length === 1 && scanFrames(root).frames.some((f) => f.id === frameId(said))) return { frame: frameId(said) }
    const { showPlan } = await import('./show.ts')
    const { board: b, f = [], s = [] } = showPlan(root, words, { board }).target
    if (f.length + s.length > 1) throw new Error(`"${said}" is ${f.length + s.length} places - open one, or \`npx ${NAME} show\` them together`)
    return { board: b, frame: f[0], scene: s[0] }
  } catch (e) { throw new Refused((e as Error).message, 'missing', `npx ${NAME} search ${quote(said)}`) }
}

const PARTS = ['all', 'sidebar', 'toolbar', 'pins', 'notes', 'folders']
function uiParts(f: Flags): Fields {
  const parts: Fields = {}
  for (const [flag, shown] of [['hide', false], ['show', true]] as const) {
    for (const p of (f[flag] ?? []).flatMap((v) => v.split(',')).map((v) => v.trim())) {
      if (!PARTS.includes(p)) throw new Refused(`--${flag} takes ${PARTS.join(', ')}`)
      if (p in parts) throw new Refused(`"${p}" is named twice`)
      parts[p] = shown
    }
  }
  return parts
}

const VERBS: Record<string, Verb> = {
  state: { use: 'state', does: 'what the person sees now: the board or the slide, and what is hidden', step: () => ({}) },
  elements: { use: 'elements [name]', does: 'what can be named in the playing frame, or in --frame', flags: ['frame', 'node'], step: (a, f) => ({ find: a.join(' ') || undefined, frame: f.frame, node: f.node }) },
  open: { use: 'open <board|scene|frame>', does: 'go there on the canvas', flags: ['board'], step: (a, f, root) => place(root, a, f.board) },
  zoom: {
    use: 'zoom all | selection | 1 | "Price" [--frame <frame>]', does: 'the camera: the whole board, a scale, or an element', flags: ['frame', 'node', 'nth'],
    step(a, f) {
      const w = need(a, 'what to zoom to: all, selection, a number or an element')
      return w === 'all' || w === 'selection' ? { to: w } : /^\d*\.?\d+$/.test(w) ? { to: Number(w) } : on(a, f)
    },
  },
  pan: { use: 'pan --down 0.8', does: 'the camera, in views (--up, --left, --right)', flags: ['down', 'up', 'left', 'right'], step: (_, f) => ({ x: along(f, 'right', 'left'), y: along(f, 'down', 'up') }) },
  play: {
    use: 'play [frame|board] [--as slides|prototype|focus]', does: 'play at a frame; send it again for any other slide (--device, --theme)', flags: ['board', 'as', 'device', 'theme', 'settle'],
    // a frame is always <scene>/<name>: a word without a slash is a board
    step(a, f) { const w = frameId(a.join(' ')); return { ...(w.includes('/') ? { frame: w, board: f.board } : { board: f.board ?? (w || undefined) }), as: f.as, device: f.device, theme: f.theme } },
  },
  next: { use: 'next', does: 'the next slide or screen', flags: ['settle'], step: () => ({}) },
  back: { use: 'back', does: 'the one before', flags: ['settle'], step: () => ({}) },
  go: {
    use: 'go 6 | 6b | <frame>', does: 'that slide: its place in the deck, its file\'s number, or its frame', flags: ['settle'],
    step(a) { const w = need(a, 'the slide: 6, 6b or its frame'); return /^\d+$/.test(w) ? { n: Number(w) } : w.includes('/') ? { frame: frameId(w) } : { label: w } },
  },
  exit: { use: 'exit', does: 'back to the canvas', step: () => ({}) },
  scroll: {
    use: 'scroll "Pricing" [--align nearest|center|top] | top | bottom | --down 0.8', does: 'to a part (centred; nearest: the least move that shows it whole), or by screens: 0.25 a quarter down, -1 one up', flags: ['down', 'up', 'in', 'nth', 'align'],
    step(a, f) { const by = along(f, 'down', 'up'); return { to: a.length || by === undefined ? el(a, f, 'where to scroll: an element, top, bottom, or --down 0.8') : undefined, by, in: f.in, align: f.align } },
  },
  click: { use: 'click "Buy"', does: 'click it, in the playing frame', flags: ['nth'], step: (a, f) => ({ on: el(a, f) }) },
  type: {
    use: 'type "Email" "a@b.co" [--enter]', does: 'replace a field\'s text', flags: ['nth', 'enter'],
    step(a, f) { if (a.length !== 2) throw new Refused('name the field, then its text - each in quotes'); return { on: el([a[0]!], f), text: a[1], enter: f.enter } },
  },
  spotlight: { use: 'spotlight "price" | --off', does: 'dim everything but that element (--frame on the canvas)', flags: ['frame', 'node', 'nth', 'off'], step: (a, f) => (f.off ? { off: true } : on(a, f)) },
  ui: { use: 'ui --hide all | --show sidebar', does: `hide or show: ${PARTS.join(', ')}`, flags: ['hide', 'show'], step: (_, f) => uiParts(f) },
  reset: { use: 'reset', does: 'the person is stuck: leave every mode, show the UI, fit the board', step: () => ({}) },
}

/** `run`: a list of steps, one step, or a command's own fields (`steps`, and `if`, `motion`, `timeout`, `settle`). */
function runFields(a: string[]): Fields {
  const text = a[0] === '-' ? readFileSync(0, 'utf8') : need(a, 'the steps, as JSON - or - to read them from stdin')
  let v: unknown
  try { v = JSON.parse(text) } catch { throw new Refused('run takes JSON: \'[{"do":"go","n":6},{"do":"spotlight","on":"price"}]\'') }
  return Array.isArray(v) ? { steps: v } : v && typeof v === 'object' && 'steps' in v ? v as Fields : { steps: [v] }
}

const OTHERS: [use: string, does: string][] = [
  [`run '[{"do":"go","n":6},{"do":"spotlight","on":"price"}]'`, 'several steps as one (- reads stdin)'],
  ['pages', 'the open pages of this canvas; --page <label or #id> picks one'],
  ['allow <origin> [--hands] [--for 12h] | disallow <origin> | forget <origin> | allowed', 'the pages that may embed a canvas and drive it'],
]

/** What `npx marver drive` prints. */
export function driveHelp(): string {
  const rows = [...Object.values(VERBS).map((v): [string, string] => [v.use, v.does]), ...OTHERS]
  return [
    `${RUN} <command> - run the canvas the person has open; the answer comes once they can see it`, '',
    ...rows.map(([use, does]) => use.length > 46 ? `  ${use}\n  ${' '.repeat(46)}  ${does}` : `  ${use.padEnd(46)}  ${does}`), '',
    'An element goes by its data-part, its data-testid, its label or its words; --nth 2 picks one of several. --json prints the whole answer.',
    '--settle (play, next, back, go, run): the answer waits until the slide\'s entrances are over too.',
  ].join('\n')
}

/** A command line as the command to send (pure but for `open`, which reads the frames). Throws `Refused`. */
export async function commandOf(root: string, argv: string[]): Promise<{ action?: string; args: string[]; flags: Flags; body?: Fields }> {
  let parsed
  try { parsed = parseArgs({ args: argv, options: OPTIONS, allowPositionals: true }) } catch (e) { throw new Refused((e as Error).message.split('. ')[0]!) }
  const { values: flags, positionals: [action, ...args] } = parsed
  const verb = action !== undefined && Object.hasOwn(VERBS, action) ? VERBS[action] : undefined
  const takes: Flag[] = [...ALWAYS, ...(verb?.flags ?? []), ...(action === 'allow' ? ['hands', 'again', 'for'] as const : []), ...(action === 'run' ? ['settle'] as const : [])]
  const extra = (Object.keys(flags) as Flag[]).find((k) => !takes.includes(k))
  if (action && extra) throw new Refused(`${action} takes no --${extra}`)
  if (!verb && action !== 'run') return { action, args, flags }
  const fields = verb ? { steps: [{ do: action, ...await verb.step(args, flags, root) }] } : runFields(args)
  return { action, args, flags, body: { ...fields, marver: 'drive', v: 1, id: randomUUID(), ...(flags.page !== undefined ? { page: flags.page } : {}), ...(flags.settle ? { settle: true } : {}) } }
}

// ---- the answer, as a line ---------------------------------------------------------------------

/** An argument as a shell takes it back. */
const quote = (s: string) => (/^[\w./:@%+=-]+$/.test(s) ? s : /["$`\\!]/.test(s) ? `'${s.replace(/'/g, `'\\''`)}'` : `"${s}"`)

function where(s: DriveState): string {
  if (s.mode === 'slides' && s.slide) return `slide ${s.slide.n} of ${s.slide.of} - ${s.frame}`
  if (s.mode !== 'canvas') return `${s.mode} - ${s.frame}`
  const frames = s.selected.map((n) => n.frame)
  return `board ${s.board}${frames.length ? ` - ${frames.slice(0, 3).join(', ')}${frames.length > 3 ? ` and ${frames.length - 3} more` : ''}` : ''}, zoom ${Math.round(s.zoom * 100)}%`
}

/** A tool the person has on, as they know it. */
const TOOLS: Record<string, string> = { comment: 'comment mode is on', target: 'the Target is on', inspect: 'Inspect is on', laser: 'the laser is on' }
/** What `state` says beyond the place: only what is not as usual. */
function unusual(s: DriveState): string[] {
  const hidden = s.ui.all ? (['sidebar', 'toolbar', 'pins', 'notes'] as const).filter((k) => !s.ui[k]) : ['all of the UI']
  return [
    ...(hidden.length ? [`hidden: ${hidden.join(', ')}`] : []),
    ...(s.over ? [TOOLS[s.over] ?? `covered by ${s.over}`] : []),
    ...(s.held ? [s.held === 'words' ? 'the person has words not sent yet' : 'a capture is recording'] : []),
  ]
}

/** spec 48 Part F: what the viewer sees of a page taller than the view */
const seenOf = (s: DriveState): string[] => (s.view && s.view.height > s.view.h + 1 ? [`showing ${s.view.top}-${s.view.top + s.view.h} of ${s.view.height} px`] : [])

/** The line for a command that was done. */
export function doneLine(a: Extract<Answer, { ok: true }>, action?: string): string {
  if (a.elements) {
    const on = a.state.frame ? ` on ${a.state.frame}` : ''
    return [a.elements.length ? `${a.elements.length} to name${on}:` : `nothing to name${on}`,
      ...a.elements.map((e) => `  ${quote(e.name)}${e.nth ? ` --nth ${e.nth}` : ''}  ${e.role}${e.by === 'part' || e.by === 'testid' ? `, ${e.by}` : ''}${e.text && e.text !== e.name ? `: ${e.text}` : ''}${e.seen === 'part' ? ' (partly on screen)' : e.onScreen ? '' : ' (off screen)'}`)].join('\n')
  }
  return [
    where(a.state),
    ...(a.edge ? ['nothing further that way'] : []),
    ...(a.settled === undefined ? [] : [a.settled ? 'still' : 'still moving when it answered']),
    ...(a.state.spotlight ? [`pointing at "${a.state.spotlight}"`] : []),
    ...(action === 'state' ? [...unusual(a.state), ...seenOf(a.state), `page #${a.state.page}`] : [`${Math.round(a.ms)} ms`]),
    ...(a.visible ? [] : [a.state.over && !TOOLS[a.state.over] ? `${a.state.over} covers it: the person does not see it yet` : 'this page is in the background: the person does not see it yet']),
  ].join(', ')
}

/** The command to run after a refusal. */
const NEXT: Partial<Record<Code, string>> = {
  bad: RUN, 'unknown-step': RUN, missing: `${RUN} elements`, 'not-here': `${RUN} play <frame>`,
  'no-hands': `${RUN} allow <origin> --hands`, failed: `${RUN} reset`, stopped: `npx ${NAME} dev`, 'no-page': `${RUN} pages`,
}
const pick = (o: NonNullable<DriveError['options']>[number]) => (o.nth !== undefined ? `--nth ${o.nth}` : o.node !== undefined ? `--node ${quote(o.node)}` : quote(o.name))

/** The line for a refusal: what went wrong, what there is to choose from, and the command to run next. */
export function refusedLine(e: DriveError, o: { argv: string[]; steps: number; next?: string }): string {
  const again = `${RUN} ${o.argv.map(quote).join(' ')}`
  const first = e.options?.[0]
  const next = o.next
    ?? (e.code === 'which-page' && first ? `${again} --page ${quote(first.name)}`
      : e.code === 'several' && first && o.argv[0] !== 'run' ? `${again} ${pick(first)}`
        : e.code === 'missing' && ['go', 'play', 'open'].includes(o.argv[0]!) ? `npx ${NAME} search <words>`
          : NEXT[e.code] ?? `${RUN} state`)
  const choices = e.options?.length ? `: ${e.options.map((x) => `${pick(x)}${x.text ? ` (${x.text})` : ''}`).join('; ')}` : ''
  return `${e.message}${o.steps > 1 && e.step !== undefined ? ` (step ${e.step + 1} of ${o.steps})` : ''}${choices} - next: ${next}`
}

// ---- the dev server ----------------------------------------------------------------------------

/** One request, sent straight to the port dev.json names: no look round first, so a command costs one trip. */
async function ask(root: string, path: string, body?: Fields & { timeout?: number }): Promise<unknown> {
  const info = readDevInfo(root)
  const stopped = () => new Refused(`\`${NAME} dev\` is not running in this repo`, 'stopped')
  if (!info) throw stopped()
  let res: Response
  try {
    res = await fetch(`http://localhost:${info.port}${ROUTE}/api/${path}`, {
      method: body ? 'POST' : 'GET', headers: { 'content-type': 'application/json', 'x-mv-work': info.token },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(timeoutOf(body ?? {}) + 4000),   // past the server's own limit
    })
  } catch (e) {
    if ((e as Error).name === 'TimeoutError') throw new Refused('the dev server did not answer in time', 'timeout')
    // its process runs and the port cannot be reached: a sandbox, not a canvas to start
    if (info.pid === undefined) throw stopped()
    const { unreachable } = await import('./link.ts')
    throw new Refused(unreachable(info.pid), 'stopped', 'the same command, outside the sandbox')
  }
  const v = await res.json().catch(() => null) as { error?: string } | null
  if (res.status === 403) throw stopped()
  if (res.status === 404 || !v) throw new Refused(`the canvas that runs is an older ${NAME}, without drive - stop it and start it again`, 'stopped')
  if (!res.ok) throw new Refused(v.error ?? `the dev server said ${res.status}`, 'failed')
  return v
}

/** `--for 30m`, `12h`, `7d`: how long, in ms - 30 days at most. */
export function grantFor(text: string): number {
  const m = /^(\d+)([mhd])$/.exec(text.trim()), ms = m ? Number(m[1]) * { m: 60_000, h: 3600_000, d: 86_400_000 }[m[2] as 'm' | 'h' | 'd'] : 0
  if (!ms || ms > 30 * 86_400_000) throw new Refused('--for takes a time from 1m to 30d: 30m, 12h or 7d')
  return ms
}
/** What is left of a grant for a while, to the minute: "11h 59m", "1d 59m", "7d". */
function left(until: number): string {
  const m = Math.max(1, Math.ceil((until - Date.now()) / 60_000)), d = Math.floor(m / 1440), h = Math.floor((m % 1440) / 60)
  return [d && `${d}d`, h && `${h}h`, m % 60 && `${m % 60}m`].filter(Boolean).join(' ')
}

/** `allow`, `disallow`, `forget`, `allowed`: the owner's word on the pages that embed a canvas. */
async function origins(action: string, a: string[], f: Flags): Promise<{ line: string; json: unknown }> {
  const { cleanOrigin, decideOrigin, listOrigins } = await import('../server/drive.ts')
  const may = (o: { allowed: boolean; hands: boolean }) => (!o.allowed ? 'no' : o.hands ? 'may move, point, click and type' : 'may move and point (--hands adds click and type)')
  if (action !== 'allowed') {
    const origin = cleanOrigin(a[0])
    if (!origin || a.length > 1) throw new Refused('name one origin: its scheme, host and port, like http://localhost:7010', 'bad', `${RUN} ${action} http://localhost:<port>`)
    const until = f.for === undefined ? undefined : Date.now() + grantFor(f.for)
    if (await decideOrigin(origin, action as 'allow' | 'disallow' | 'forget', { hands: f.hands, again: f.again, until }) === 'refused-before')
      throw new Refused(`the owner said no to ${origin} before - only when they ask for it`, 'bad', `${RUN} allow ${origin}${f.hands ? ' --hands' : ''}${f.for ? ` --for ${f.for}` : ''} --again`)
    // forgotten, it is on file no more: nothing to look up
    if (action === 'forget') return { line: `${origin}: forgotten - it may do nothing until it is allowed again`, json: { origin, allowed: false, hands: false } }
    const now = listOrigins().find((o) => o.origin === origin)!
    return { line: `${origin}: ${may(now)}, on every canvas of this Mac${now.until !== undefined ? `, for the next ${left(now.until)}` : ''}`, json: now }
  }
  const all = listOrigins()
  return { line: all.map((o) => `${o.origin}: ${may(o)}${o.until !== undefined ? `, ${left(o.until)} left` : ''}`).join('\n') || `no page may drive a canvas from outside - ${RUN} allow <origin>`, json: { origins: all } }
}

/** The whole command; its exit code. */
export async function driveCommand(root: string, argv: string[]): Promise<number> {
  const json = argv.includes('--json')
  const print = (line: string, whole: unknown) => console.log(json ? JSON.stringify(whole, null, 2) : line)
  const no = (a: Extract<Answer, { ok: false }>, steps = 1, next?: string) => {
    const line = refusedLine(a.error, { argv: argv.filter((w) => w !== '--json'), steps, next })
    if (json) console.log(JSON.stringify(a, null, 2)); else console.error(`[${NAME}] ${line}`)
    return 1
  }
  try {
    const { action, args, flags, body } = await commandOf(root, argv)
    if (action === undefined) { console.log(driveHelp()); return 0 }
    if (action === 'allow' || action === 'disallow' || action === 'forget' || action === 'allowed') { const r = await origins(action, args, flags); print(r.line, r.json); return 0 }
    if (action === 'pages') {
      const r = await ask(root, 'drive/pages') as { pages: PageInfo[] }
      print(r.pages.map((p) => `#${p.id}  ${p.label}, ${p.visible ? 'visible' : 'in the background'}`).join('\n') || `this canvas is not open anywhere - http://localhost:${readDevInfo(root)?.port}/`, r)
      return 0
    }
    if (!body) throw new Refused(`no command "${action}"`)
    const checked = checkCommand(body)
    if (!checked.ok) return no(refusal(String(body.id), checked.error) as Extract<Answer, { ok: false }>, (body.steps as unknown[])?.length)
    const a = await ask(root, 'drive', body) as Answer
    if (!a.ok) return no(a, checked.command.steps.length)
    print(doneLine(a, action), a)
    return 0
  } catch (e) {
    if (!(e instanceof Refused)) throw e
    return no(refusal('', { code: e.code, message: e.message }) as Extract<Answer, { ok: false }>, 1, e.next)
  }
}
