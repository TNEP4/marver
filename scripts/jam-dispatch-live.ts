/**
 * The dispatcher, live (0.28, F3 + F4; spec 46 Part 4) - a REAL interactive Claude Code session leads each Jam run: it
 * hands the work to background subagents (its workers), several at once, and hands every run back itself.
 *
 *   node scripts/jam-dispatch-live.ts [model] [case]       (default model: sonnet; default case: dispatch)
 *
 * The workspace: its CLAUDE.md is only `@design/AGENTS.md`, and design/AGENTS.md and design/instructions/ are the
 * shipped templates (no crutch line). Three frames on board `home` (and, for `deck`, an empty board `deck`). Once the
 * idle session's listener has connected, the case's requests land.
 *
 * dispatch (F3 + F4) - three owner @marver tags land at once on the three frames; while the first frame's run is
 *   working, a fourth lands on that same frame. PASS: all four are answered and posted as the session's; at least two
 *   runs were claimed at the same time (the daemon's own view, sampled every half second); the session's transcript
 *   shows background subagents (the Agent tool with run_in_background: true); the fourth was offered to the session
 *   while the first was still its (not held back behind it) and the brief named the overlap; and the session made a
 *   choice for it - reported (sent to the subagent on that frame, a variant in a new frame, or done in the session).
 *
 * The lead splits (spec 46 Part 4, D5) - one request each, judged from the daemon's journal and the transcripts (the
 * session's and each of its subagents'):
 * one   - a tag on one frame asking for one change: ONE worker makes it, and the lead hands back (the worker does not).
 * three - ONE capture that touched the three frames and asks for three separate changes, one on each: the lead splits
 *   (three workers; two pass when each frame still has exactly one writer - the grouping is printed), ONE `jam done`,
 *   one reply.
 * deck  - ONE capture on the empty board asking for a 4-slide deck that shares one layout: the lead writes the scene's
 *   `_layout` and names the slides before its workers start; the workers put their slides on the board with
 *   `--run <handle>`; ONE `jam done`.
 *   Each asserts (PASS/FAIL per line): one run, taken by the session and delivered; only the lead ran `jam say` /
 *   `jam done` / `jam release` (no worker did); `jam done` went through exactly once per run; the lead said one line
 *   (`jam say`: a run of one request); its workers were background subagents; no two workers wrote one file, and the
 *   lead wrote no frame itself (a deck's `_` files are the lead's); the reply was posted in the request's thread as the
 *   session's; the frames changed as asked. It prints what the lead did - its workers, which frames each was given
 *   and wrote - and, on a FAIL, the lead's own transcript lines.
 *
 * Spends real tokens. Needs the built CLI (`pnpm build`): the workspace runs dist/cli.mjs, as a canvas does. The daemon
 * runs in this process and the session talks to it through files. So that a worker can look at its frames
 * (`npx marver shot`), the workspace renders - this checkout's node_modules linked in, the package itself as
 * @marver-design/marver - and the harness starts `marver dev` on it (without its daemon: this process holds the lock),
 * its slots moved off localhost:4805-4824 (MARVER_SLOT_BASE) and its Marver home into a temporary folder. Whatever is
 * still running in the workspace at the end is stopped.
 */
import { execFileSync, spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, relative } from 'node:path'
import { randomUUID } from 'node:crypto'
import { appendEvents, readLog, replay, type CommentEvent } from '../src/server/comments.ts'
import { startJam } from '../src/server/jam/daemon.ts'
import { record } from '../src/server/jam/ledger.ts'
import { ensureConnectors } from '../src/server/jam/connectors.ts'
import { listConns } from '../src/server/jam/conn.ts'
import { jamLive } from '../src/server/jam/live.ts'
import { enumerateInstructionTemplates } from '../src/server/managed.ts'
import type { JamConfig } from '../src/server/config.ts'
import type { Batch, Journal } from '../src/server/jam/types.ts'

const CASES = ['dispatch', 'one', 'three', 'deck'] as const
type Case = typeof CASES[number]
const isCase = (a: string): a is Case => (CASES as readonly string[]).includes(a)
const argv = process.argv.slice(2)
const kase: Case = argv.find(isCase) ?? 'dispatch'
const model = argv.find((a) => !isCase(a)) || 'sonnet'
const repo = realpathSync(join(import.meta.dirname, '..'))
const root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-jam-dispatch-')))
const say = (m: string) => console.log(`[dispatch-live${kase === 'dispatch' ? '' : `:${kase}`}] ${m}`)
// never a canvas slot someone uses, never ~/.marver: a `marver dev` a subagent starts lands in a block of its own
const ownHome = process.env.MARVER_HOME ? undefined : (process.env.MARVER_HOME = mkdtempSync(join(tmpdir(), 'mv-jam-dispatch-home-')))
process.env.MARVER_SLOT_BASE ||= String(40_000 + Math.floor(Math.random() * 20_000))

// the workspace: three frames on a board, a profile, a marver that is this checkout, and the shipped teaching
const scenes = join(root, 'design', 'scenes', 'demo')
mkdirSync(scenes, { recursive: true })
mkdirSync(join(root, 'design', '.local'), { recursive: true })
mkdirSync(join(root, 'design', 'boards'), { recursive: true })
writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ name: 'Live check', email: 'live@local' }))
const frames = { hero: join(scenes, 'hero.tsx'), about: join(scenes, 'about.tsx'), pricing: join(scenes, 'pricing.tsx') }
writeFileSync(frames.hero, 'export default function Hero() {\n  return <h1>Welcome to the demo</h1>\n}\n')
writeFileSync(frames.about, 'export default function About() {\n  return <h1>About the demo</h1>\n}\n')
writeFileSync(frames.pricing, 'export default function Pricing() {\n  return <h1>Pricing for the demo</h1>\n}\n')
writeFileSync(join(root, 'design', 'boards', 'home.json'), JSON.stringify({ version: 1, nodes: [{ frame: 'demo/hero' }, { frame: 'demo/about' }, { frame: 'demo/pricing' }] }, null, 2) + '\n')
// the deck case: an empty board the deck is made on
const DECK = 'deck'
if (kase === 'deck') writeFileSync(join(root, 'design', 'boards', `${DECK}.json`), JSON.stringify({ version: 1, name: DECK, auto: false, nodes: [] }, null, 2) + '\n')
writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'jam-dispatch-live', private: true, type: 'module' }))
mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
// the built CLI, as a canvas runs it: `marver dev` from the TypeScript source looks for its pages in the wrong place
const CLI = join(repo, 'dist', 'cli.mjs')
if (!existsSync(CLI)) { console.error('build the CLI first: pnpm build'); process.exit(2) }
// a canvas that renders (as test/eval/jam-outcome.ts seedCanvas wires one): this checkout's node_modules, and the package
// itself as @marver-design/marver
mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
for (const e of readdirSync(join(repo, 'node_modules'))) if (!['.bin', '.vite', '.vite-marver', '@marver-design'].includes(e)) symlinkSync(join(repo, 'node_modules', e), join(root, 'node_modules', e))
symlinkSync(repo, join(root, 'node_modules', '@marver-design', 'marver'))
const bin = join(root, 'node_modules', '.bin', 'marver')
writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`)
chmodSync(bin, 0o755)
// what `marver init` gives a repo with an app and no component library - the contract and the method files
const templates = join(repo, 'templates')
writeFileSync(join(root, 'design', 'AGENTS.md'), readFileSync(join(templates, 'AGENTS-studio.md'), 'utf8')
  .replaceAll('{{UI_GUIDANCE}}', 'Use the app\'s existing components and stylesheets (import them directly); there is no Tailwind or component library detected - extract shared pieces into design/components/.')
  .replace(/\{\{NEXT_NOTES\}\}\n?/, ''))
for (const { rel, body } of enumerateInstructionTemplates(templates)) {
  mkdirSync(dirname(join(root, 'design', rel)), { recursive: true })
  writeFileSync(join(root, 'design', rel), body)
}
writeFileSync(join(root, 'CLAUDE.md'), '@design/AGENTS.md\n')

const connectors = ensureConnectors(root, { agents: ['claude'], bin })
say(`connectors: ${connectors.map((c) => `${c.agent} ${c.state}`).join(', ')}`)

// sessionMax unset: a Claude Code session holds up to 8 runs
const cfg: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: false, capture: 'confirm', loc: true, names: false, runner: 'auto', session: true, context: 'fork', mcp: true, skills: true, others: false }
const jam = startJam(root, cfg, (m) => say(m.trim()))
if (!jam) { say('the daemon did not start'); process.exit(1) }
const sesId = `ses-${Date.now()}-dispchk`
const ses = await jamLive.session!({ action: 'start', id: sesId })
say(`jam session: ${ses.ok ? 'running' : ses.error}`)
// the canvas, so `npx marver shot` works for a worker: `marver dev` on the workspace, its log in design/.local
const devLog = openSync(join(root, 'design', '.local', 'harness-dev.log'), 'a')
const devServer = spawn(process.execPath, [CLI, 'dev'], { cwd: root, stdio: ['ignore', devLog, devLog], env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX_|MARVER_JAM)/.test(k))) })

const exp = join(root, '.drive.exp')
writeFileSync(exp, `set timeout 1500
log_file -noappend ${join(root, '.drive.log')}
spawn claude --model ${model} --dangerously-skip-permissions
expect {
  -re {trust} { sleep 1; send "\\033\\[B"; sleep 0.5; send "\\r"; exp_continue }
  -re {Bypass Permissions mode} { sleep 1; send "\\033\\[B"; sleep 0.5; send "\\r"; exp_continue }
  -re {JAM-LIVE-STOP} { }
  timeout { }
  eof { }
}
`)
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX_|MARVER_JAM)/.test(k)))
const tty = spawn('expect', [exp], { cwd: root, stdio: 'ignore', env: { ...env, TERM: 'xterm-256color', COLUMNS: '140', LINES: '40' } })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = async (what: string, ok: () => boolean, ms: number, step = 1_000) => {
  const end = Date.now() + ms
  while (Date.now() < end) { if (ok()) return true; await sleep(step) }
  say(`timed out waiting for ${what}`)
  return false
}
/** the processes working in the workspace - lsof exits 1 when a file under it is open by none, the pids printed all the same */
const inWorkspace = (): number[] => {
  let out = ''
  try { out = execFileSync('lsof', ['-t', '-a', '-d', 'cwd', '+D', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }) } catch (e) { out = String((e as { stdout?: string }).stdout ?? '') }
  return out.split('\n').map(Number).filter((p) => p && p !== process.pid)
}
const tag = (frame: string, body: string): string => {
  const id = randomUUID()
  const ev: CommentEvent = { id, ts: Date.now(), type: 'create', commentId: id, frame, nodeKey: frame, author: { email: 'live@local', name: 'Live check' }, body }
  appendEvents(join(root, 'design', 'comments'), 'home', [ev])
  record(root, 'home', id)
  return id
}

// the daemon's own view, sampled every half second: when each request was offered, taken (claimed) and finished
type Seen = { offered?: number; claimed?: number; left?: number; waitsFor?: string; runner?: string; overlapOffered?: boolean }
const seen = new Map<string, Seen>()   // by tag (event) id
const timeline: string[] = []
let maxClaimed = 0, maxClaimedAt = 0
let t0 = 0
const rel = (t?: number) => (t === undefined ? '-' : `+${((t - t0) / 1000).toFixed(1)}s`)
const sample = () => {
  const v = jamLive.view?.()
  if (!v) return
  const now = Date.now()
  let claimed = 0
  for (const c of v.cards) {
    // by its first event (a tag), else by the card (a capture)
    const ev = seen.has(c.events[0]) ? c.events[0] : c.id
    const s = seen.get(ev)
    if (!s) continue
    const r = c.runner
    if (r?.state === 'claimed') claimed += 1
    if (r?.state === 'offered' && s.offered === undefined) { s.offered = now; timeline.push(`${rel(now)} offered ${ev.slice(0, 8)} to the ${r.kind}`) }
    if (r?.state === 'claimed' && s.claimed === undefined) { s.claimed = now; s.offered ??= now; timeline.push(`${rel(now)} claimed ${ev.slice(0, 8)} (${r.kind})`) }
    if (r) s.runner = r.kind
    if (c.waitsFor && !s.waitsFor) { s.waitsFor = `${c.waitsFor.frame}${c.waitsFor.by ? ` (by ${c.waitsFor.by})` : ''}`; timeline.push(`${rel(now)} ${ev.slice(0, 8)} waits for ${s.waitsFor}`) }
    if (s.claimed !== undefined && s.left === undefined && c.state !== 'working') { s.left = now; timeline.push(`${rel(now)} ${ev.slice(0, 8)} ${c.state}`) }
  }
  if (claimed > maxClaimed) { maxClaimed = claimed; maxClaimedAt = now }
}
let sampling = true
const sampler = (async () => { while (sampling) { try { sample() } catch { /* a view mid-write */ } await sleep(500) } })()

const ASKS = {
  // the hero's is the biggest: its run must still be working when the fourth reaches the session (a dispatcher takes
  // its runs one after another, a few seconds each - a one-line hero was done before it got to the fourth)
  one: '@marver make this frame a proper landing hero: the headline exactly "Dispatched one", a one-line subheading, a short paragraph introducing the demo, a "Get started" button and a "Learn more" link, and a row of three small feature cards (a title and one sentence each), styled inline. Then reply confirming.',
  two: '@marver change this frame\'s headline to exactly "Dispatched two", then reply confirming.',
  three: '@marver change this frame\'s headline to exactly "Dispatched three", then reply confirming.',
  four: '@marver also add a small line under the headline that reads exactly "Fourth ask", then reply confirming.',
}

type Conn = ReturnType<typeof listConns>[number]

/** The dispatcher (F3 + F4): three tags at once, then a fourth on the first one's frame while its run works. */
async function dispatchCase(conn: Conn): Promise<boolean> {
  let pass = false
  t0 = Date.now()
  // three at once, on three frames
  const ids = { one: tag('demo/hero', ASKS.one), two: tag('demo/about', ASKS.two), three: tag('demo/pricing', ASKS.three) } as Record<string, string>
  for (const k of ['one', 'two', 'three']) seen.set(ids[k], {})
  jamLive.poke?.()
  say('tagged three frames at once - waiting for the hero run to be working')
  const replies = () => replay(readLog(join(root, 'design', 'comments'), 'home')).flatMap((t) => t.replies.filter((r) => r.agent).map((r) => ({ ...r, thread: t.id })))
  const EARLY = /^jam-(c-)?e\d+-[0-9a-f]{8}-[0-9a-f]{4}-/
  const finals = () => replies().filter((r) => !EARLY.test(r.id ?? ''))
  const earlyOn = (thread: string) => replies().some((r) => r.thread === thread && EARLY.test(r.id ?? ''))
  const finalOn = (thread: string) => finals().some((r) => r.thread === thread)
  // the fourth, on the hero frame, while its run is working: once the hero's subagent said "On it" and the session has
  // taken all three (it is free again, so it takes the fourth at once) - or 45 s after the hero was taken
  await until('the hero run to be taken', () => seen.get(ids.one)!.claimed !== undefined, 420_000, 250)
  const allTaken = () => ['one', 'two', 'three'].every((k) => seen.get(ids[k])!.claimed !== undefined)
  await until('the hero run to say On it and all three to be taken', () => (earlyOn(ids.one) && allTaken()) || finalOn(ids.one)
    || Date.now() - (seen.get(ids.one)!.claimed ?? Date.now()) > 45_000, 120_000, 250)
  const heroStillWorking = !finalOn(ids.one) && seen.get(ids.one)!.left === undefined
  ids.four = tag('demo/hero', ASKS.four)
  seen.set(ids.four, {})
  const fourAt = Date.now()
  jamLive.poke?.()
  timeline.push(`${rel(fourAt)} tagged the fourth on demo/hero (hero run ${heroStillWorking ? 'still working' : 'ALREADY FINISHED - the overlap was not exercised'})`)
  say(`tagged the fourth on demo/hero ${rel(fourAt)} - hero run still working: ${heroStillWorking}`)
  // was the fourth offered while the hero run was still the session's? (not held back behind it)
  await until('the fourth to be offered', () => seen.get(ids.four)!.offered !== undefined || seen.get(ids.four)!.claimed !== undefined, 300_000, 250)
  const four = seen.get(ids.four)!, hero = seen.get(ids.one)!
  const fourOffer = four.offered ?? four.claimed
  const heroEnd = () => Math.min(hero.left ?? Infinity, ...finals().filter((r) => r.thread === ids.one).map((r) => r.ts))
  four.overlapOffered = fourOffer !== undefined && fourOffer < heroEnd() && !four.waitsFor
  say(`the fourth offered ${rel(fourOffer)}; hero run left ${rel(hero.left)}; offered beside it: ${four.overlapOffered}${four.waitsFor ? ` (it waited for ${four.waitsFor})` : ''}`)

  await until('all four replies', () => ['one', 'two', 'three', 'four'].every((k) => finalOn(ids[k])), 900_000)
  await sleep(2_000)
  sample()

  const allFrames = readdirSync(scenes).filter((f) => f.endsWith('.tsx'))
  const read = (f: string) => readFileSync(join(scenes, f), 'utf8')
  const fourthIn = allFrames.filter((f) => read(f).includes('Fourth ask'))
  const edited = read('hero.tsx').includes('Dispatched one') && read('about.tsx').includes('Dispatched two') && read('pricing.tsx').includes('Dispatched three') && fourthIn.length > 0
  const label = (thread: string) => Object.entries(ids).find(([, v]) => v === thread)?.[0] ?? thread.slice(0, 8)
  for (const r of replies().sort((a, b) => a.ts - b.ts)) say(`reply ${label(r.thread)} ${EARLY.test(r.id ?? '') ? '(early)' : '(final)'} [${r.agentMeta?.harness}/${r.agentMeta?.runner ?? '-'}] ${rel(r.ts)} ${(r.body ?? '').replace(/\s+/g, ' ').slice(0, 140)}`)
  const answered = ['one', 'two', 'three', 'four'].every((k) => finals().some((r) => r.thread === ids[k] && r.agentMeta?.runner === 'session' && r.agentMeta?.harness === 'claude'))

  // overlap in time: the daemon's own view (two runs claimed at one sample), and the claims' spans side by side
  const spans = Object.entries(ids).map(([k, id]) => {
    const s = seen.get(id)!
    const end = Math.min(s.left ?? Infinity, ...finals().filter((r) => r.thread === id).map((r) => r.ts))
    return { k, from: s.claimed, to: Number.isFinite(end) ? end : undefined }
  })
  for (const s of spans) say(`claim ${s.k}: ${rel(s.from)} -> ${rel(s.to)}`)
  const pairs: string[] = []
  for (let i = 0; i < spans.length; i++) for (let j = i + 1; j < spans.length; j++) {
    const a = spans[i], b = spans[j]
    if (a.from !== undefined && b.from !== undefined && a.to !== undefined && b.to !== undefined && Math.max(a.from, b.from) < Math.min(a.to, b.to))
      pairs.push(`${a.k}+${b.k} (${((Math.min(a.to, b.to) - Math.max(a.from, b.from)) / 1000).toFixed(1)}s)`)
  }
  const concurrent = maxClaimed >= 2 && pairs.length > 0
  say(`claims overlapping: ${pairs.join(', ') || 'none'}; at most ${maxClaimed} claimed at once (${rel(maxClaimedAt)})`)

  // the session's transcript: background subagents, the overlap brief, and what it did with it
  const projects = join(homedir(), '.claude', 'projects')
  let transcript = '', tdir = ''
  try { for (const d of readdirSync(projects)) { const f = join(projects, d, `${conn.session}.jsonl`); if (existsSync(f)) { transcript = readFileSync(f, 'utf8'); tdir = join(projects, d); break } } } catch { /* none */ }
  type Step = { kind: 'use'; id: string; name: string; input: Record<string, unknown> } | { kind: 'result'; id: string; text: string }
  const steps: Step[] = []
  const known = new Set<string>()
  for (const line of transcript.split('\n')) {
    let o: any
    try { o = JSON.parse(line) } catch { continue }
    for (const c of Array.isArray(o?.message?.content) ? o.message.content : []) {
      if (c?.type === 'tool_use' && !known.has(`u${c.id}`)) { known.add(`u${c.id}`); steps.push({ kind: 'use', id: String(c.id), name: String(c.name), input: c.input ?? {} }) }
      if (c?.type === 'tool_result' && !known.has(`r${c.tool_use_id}`)) {
        known.add(`r${c.tool_use_id}`)
        const text = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? '').join('\n') : ''
        steps.push({ kind: 'result', id: String(c.tool_use_id), text })
      }
    }
  }
  const isAgent = (s: Step) => s.kind === 'use' && (s.name === 'Agent' || s.name === 'Task')
  const agentCalls = steps.filter(isAgent)
  const bg = agentCalls.filter((s) => s.kind === 'use' && (s.input.run_in_background === true || s.input.run_in_background === 'true')).length
  // the jam next that printed the overlap, and what the session did right after it (its `jam say` is the brief's first
  // step for every run of one request, never a choice)
  const at = steps.findIndex((s) => s.kind === 'result' && /It overlaps your run/.test(s.text))
  const after = at < 0 ? [] : steps.slice(at + 1).filter((s): s is Extract<Step, { kind: 'use' }> => s.kind === 'use')
  const firstMove = after.find((s) => s.name === 'SendMessage' || s.name === 'Agent' || s.name === 'Task' || s.name === 'Edit' || s.name === 'Write'
    || (s.name === 'Bash' && /jam (done|release)|boards place/.test(String(s.input.command ?? ''))))
  const newFrames = allFrames.filter((f) => !['hero.tsx', 'about.tsx', 'pricing.tsx'].includes(f))
  const board = (() => { try { return JSON.parse(readFileSync(join(root, 'design', 'boards', 'home.json'), 'utf8')).nodes.map((n: { frame: string }) => n.frame) as string[] } catch { return [] } })()
  let choice = 'none found'
  if (firstMove) {
    const what = firstMove.name === 'Bash' ? String(firstMove.input.command) : JSON.stringify(firstMove.input)
    if (firstMove.name === 'SendMessage') choice = `sent to the subagent on the frame (SendMessage to ${String(firstMove.input.to ?? '?')})`
    else if (firstMove.name === 'Agent' || firstMove.name === 'Task') choice = /boards place|variant|new frame/i.test(what) ? 'a new subagent making a variant in a new frame' : 'a new subagent on the same frame'
    else choice = `done in the session itself (${firstMove.name})`
    choice += `: ${what.replace(/\s+/g, ' ').slice(0, 300)}`
  }
  say(`transcript: ${transcript ? `${agentCalls.length} Agent call(s), ${bg} with run_in_background: true; overlap brief seen: ${at >= 0}` : 'not found'} (${tdir})`)
  say(`the dispatcher's choice on the overlap: ${choice}`)
  say(`new frames: ${newFrames.join(', ') || 'none'}; "Fourth ask" in: ${fourthIn.join(', ') || 'nowhere'}; board: ${board.join(', ')}`)
  say(`timeline:\n  ${timeline.join('\n  ')}`)

  // (reported only) how each worker looked at its work
  for (const w of transcripts(conn.session!).subs) say(`${w.who} "${one(String(w.use?.input.description ?? '?'), 50)}" looked: ${looksOf(w.steps)}`)
  pass = edited && answered && concurrent && bg >= 3 && !!four.overlapOffered && at >= 0 && !!firstMove
  // taken while the hero's run was still working - else its brief rightly names no overlap (the run it overlapped is done)
  const tookBeside = four.claimed !== undefined && four.claimed < heroEnd()
  say(pass ? 'JAM-DISPATCH-LIVE PASS' : `JAM-DISPATCH-LIVE FAIL: edited=${edited} answered=${answered} concurrent=${concurrent} background-agents=${bg} overlap-offered=${four.overlapOffered} taken-beside-hero=${tookBeside} overlap-brief=${at >= 0} choice=${!!firstMove}`)
  return pass
}

// ---- the lead splits (spec 46 Part 4): one, three, deck ----------------------------------------------------------

/** A capture ended with E, made in the Jam session running: its words, on `board`, touching `touched` (none: a capture
 *  on an empty board) - queued as it lands. Its card is the capture's id; its thread is `cap-<id>`. */
const capture = async (board: string, touched: string[], words: string): Promise<string> => {
  const id = `cap-${Date.now()}-${randomUUID().replaceAll('-', '').slice(0, 6)}`
  const r = await jamLive.capture!({ format: 'marver.jam.capture', v: 1, id, context: { canvas: 'live', board, session: sesId }, view: { board, frames: touched, theme: 'light' },
    timeline: [{ at: 1_000, event: 'view', view: { board, frames: touched } }, ...(touched.length ? [{ at: 1_500, event: 'select', frames: touched }] : []), { at: 2_000, event: 'words', text: words }], pictures: [] })
  if (!r.ok || r.held) throw new Error(`the capture did not queue: ${r.error ?? r.held}`)
  return id
}

/** One tool call or result, or a line of text, in a transcript - the lead's or one of its subagents'. */
type Step = { i: number; who: string; kind: 'use'; id: string; name: string; input: Record<string, any>; ts: number }
  | { i: number; who: string; kind: 'result'; id: string; text: string; error: boolean }
  | { i: number; who: string; kind: 'text'; text: string }
/** A subagent of the session: its transcript, and the Agent call that started it (`use`, in the lead's). */
interface Sub { id: string; who: string; depth: number; use?: Extract<Step, { kind: 'use' }>; steps: Step[] }

/** The session's transcript and its subagents' (`<project>/<session>/subagents/agent-<id>.jsonl` and its `.meta.json`,
 *  which names the Agent call that started it). A step is written more than once: each is kept once. */
function transcripts(session: string): { dir: string; lead: Step[]; subs: Sub[] } {
  const projects = join(homedir(), '.claude', 'projects')
  let dir = ''
  try { for (const d of readdirSync(projects)) if (existsSync(join(projects, d, `${session}.jsonl`))) { dir = join(projects, d); break } } catch { /* none */ }
  if (!dir) return { dir, lead: [], subs: [] }
  const parse = (file: string, who: string): Step[] => {
    const out: Step[] = []
    const known = new Set<string>()
    let text = ''
    try { text = readFileSync(file, 'utf8') } catch { return out }
    for (const line of text.split('\n')) {
      let o: any
      try { o = JSON.parse(line) } catch { continue }
      for (const c of Array.isArray(o?.message?.content) ? o.message.content : []) {
        if (c?.type === 'tool_use' && !known.has(`u${c.id}`)) { known.add(`u${c.id}`); out.push({ i: out.length, who, kind: 'use', id: String(c.id), name: String(c.name), input: c.input ?? {}, ts: Date.parse(o?.timestamp ?? '') || 0 }) }
        if (c?.type === 'tool_result' && !known.has(`r${c.tool_use_id}`)) {
          known.add(`r${c.tool_use_id}`)
          const t = typeof c.content === 'string' ? c.content : Array.isArray(c.content) ? c.content.map((x: any) => x?.text ?? '').join('\n') : ''
          out.push({ i: out.length, who, kind: 'result', id: String(c.tool_use_id), text: t, error: c.is_error === true })
        }
        if (c?.type === 'text' && o?.message?.role === 'assistant' && String(c.text ?? '').trim() && !known.has(`t${o.uuid}${c.text}`)) { known.add(`t${o.uuid}${c.text}`); out.push({ i: out.length, who, kind: 'text', text: String(c.text) }) }
      }
    }
    return out
  }
  const lead = parse(join(dir, `${session}.jsonl`), 'lead')
  const uses = new Map(lead.flatMap((s) => (s.kind === 'use' ? [[s.id, s] as const] : [])))
  const subs: Sub[] = []
  const sdir = join(dir, session, 'subagents')
  let names: string[] = []
  try { names = readdirSync(sdir).filter((f) => f.endsWith('.jsonl')).sort((a, b) => statSync(join(sdir, a)).birthtimeMs - statSync(join(sdir, b)).birthtimeMs) } catch { /* none */ }
  for (const f of names) {
    const id = f.replace(/^agent-/, '').replace(/\.jsonl$/, '')
    let meta: { toolUseId?: string; spawnDepth?: number } = {}
    try { meta = JSON.parse(readFileSync(join(sdir, f.replace(/\.jsonl$/, '.meta.json')), 'utf8')) } catch { /* an older Claude Code: no meta */ }
    const who = `worker ${subs.length + 1} (${id.slice(0, 7)})`
    subs.push({ id, who, depth: meta.spawnDepth ?? 1, use: meta.toolUseId ? uses.get(meta.toolUseId) : undefined, steps: parse(join(sdir, f), who) })
  }
  return { dir, lead, subs }
}

const one = (s: string, n = 220) => s.replace(/\s+/g, ' ').trim().slice(0, n)
/** How a transcript looked at its work: its `marver shot` calls and what they answered, the pictures it read, and any
 *  canvas it started itself or source it copied to render */
function looksOf(steps: Step[]): string {
  const uses = steps.filter((s): s is Extract<Step, { kind: 'use' }> => s.kind === 'use')
  const shots = uses.filter((s) => /marver shot\b/.test(String(s.input.command ?? ''))).map((s) => {
    const r = steps.find((x): x is Extract<Step, { kind: 'result' }> => x.kind === 'result' && x.id === s.id)
    const failed = !r || r.error || /not running|no canvas|error|failed|refused/i.test(r.text) && !/\.png/.test(r.text)
    return failed ? `failed (${one(r?.text ?? 'no result', 90)})` : 'ok'
  })
  const pngs = uses.filter((s) => s.name === 'Read' && /\.png$/i.test(String(s.input.file_path ?? ''))).length
  const devs = uses.filter((s) => /marver (dev|canvas)\b|\bnohup\b/.test(String(s.input.command ?? ''))).map((s) => one(String(s.input.command), 90))
  const copies = uses.filter((s) => /\bcp\s+-R?\S*\s[^;&|]*marver[^;&|]*\/src\b|ln -s[^;&|]*\/src\b/.test(String(s.input.command ?? ''))).map((s) => one(String(s.input.command), 90))
  return `shot ${shots.length ? shots.join(', ') : 'never'}; ${pngs} picture(s) read${devs.length ? `; STARTED A CANVAS: ${devs.join(' / ')}` : ''}${copies.length ? `; COPIED SOURCE: ${copies.join(' / ')}` : ''}`
}
const cmdOf = (s: Step) => (s.kind === 'use' && s.name === 'Bash' ? String(s.input.command ?? '') : '')
/** A `marver jam <op>` command's handle, for each one a Bash call runs */
const jamOps = (s: Step, op: string): string[] => [...cmdOf(s).matchAll(new RegExp(`marver jam ${op}\\s+(\\S+)`, 'g'))].map((m) => (/^['"]?r-\w{8}\.\d+\b/.test(m[1]) ? /r-\w{8}\.\d+/.exec(m[1])![0] : `? (${m[1]})`))
const resultOf = (steps: Step[], use: Step) => steps.find((r): r is Extract<Step, { kind: 'result' }> => r.kind === 'result' && use.kind === 'use' && r.id === use.id)

/** The files under design/scenes a step writes: an Edit / Write / MultiEdit, or a shell command (a redirect, tee,
 *  sed -i, cp, mv, or a node/python script that writes) naming one of `known` (paths from design/scenes/). */
function writesOf(s: Step, known: string[]): { file: string; how: string }[] {
  if (s.kind !== 'use') return []
  const p = String(s.input.file_path ?? s.input.notebook_path ?? '')
  if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(s.name)) {
    const at = p.indexOf('design/scenes/')
    return at < 0 ? [] : [{ file: p.slice(at + 'design/scenes/'.length), how: s.name }]
  }
  const cmd = cmdOf(s)
  if (!cmd) return []
  const out: { file: string; how: string }[] = []
  // a script run from the shell (python, node) that writes files: every frame path it names is its
  if (/\b(python3?|node)\b/.test(cmd) && /(open\([^)]*['"][wa]['"]|writeFile|\.write_text|\.write\()/.test(cmd))
    for (const f of known) {
      // its path, or its folder and its own name apart (`p = 'design/scenes/tidewell/' + f` over '01-why', '02-what')
      const dir = `scenes/${f.split('/').slice(0, -1).join('/')}`, stem = f.split('/').pop()!.replace(/\.\w+$/, '')
      if (cmd.includes(`scenes/${f}`) || (new RegExp(`${dir.replace(/[.]/g, '\\.')}(?![\\w.-])`).test(cmd) && new RegExp(`['"]${stem.replace(/[.]/g, '\\.')}(\\.\\w+)?['"]`).test(cmd))) out.push({ file: f, how: 'shell: a script that writes' })
    }
  const writes = /(^|[^>&2])>>?\s*\S|\btee\b|\bsed\s+-i|\b(cp|mv)\s|writeFile|open\([^)]*['"][wa]['"]|\.write_text|\.write\(/
  for (const part of cmd.split(/&&|;|\n|\|\|/)) {
    if (!writes.test(part)) continue
    for (const f of known) {
      const base = f.split('/').pop()!
      // through a variable the command sets to its folder: `D=design/scenes/tidewell; cat > $D/01-why.tsx`
      const folder = `scenes/${f.split('/').slice(0, -1).join('/')}`.replace(/[.]/g, '\\.')
      if (new RegExp(`\\$\\{?\\w+\\}?/${base.replace(/[.]/g, '\\.')}(?![\\w.-])`).test(part) && new RegExp(`${folder}(?![\\w.-])`).test(cmd)) { out.push({ file: f, how: `shell: ${one(part, 100)}` }); continue }
      // its path from scenes/ (any prefix), or its bare name - a command run in its folder; never another folder's file of that name
      if (part.includes(`scenes/${f}`) || part.startsWith(f) || new RegExp(`(^|[\\s'"])${f.replace(/[.]/g, '\\.')}`).test(part) || new RegExp(`(^|[\\s'"])${base.replace(/[.]/g, '\\.')}`).test(part)) out.push({ file: f, how: `shell: ${one(part, 100)}` })
    }
  }
  return out
}

/** Every file under design/scenes, from there (`demo/hero.tsx`) */
const sceneFiles = (): string[] => {
  const base = join(root, 'design', 'scenes')
  const walk = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(d, e.name)) : [relative(base, join(d, e.name))]))
  try { return walk(base) } catch { return [] }
}
const readScene = (f: string) => { try { return readFileSync(join(root, 'design', 'scenes', f), 'utf8') } catch { return '' } }
const isFrame = (f: string) => /\.(tsx|jsx|html|excalidraw)$/.test(f) && !f.split('/').pop()!.startsWith('_')

const SPLIT = {
  one: { board: 'home', words: '@marver change this frame\'s headline to exactly "One worker did this", then reply confirming.' },
  three: { board: 'home', touched: ['demo/hero', 'demo/about', 'demo/pricing'],
    words: 'Three separate changes, one on each of these three frames. On the hero frame, change the headline to exactly "Hero split". On the about frame, add a short paragraph under the headline that reads exactly "About split". On the pricing frame, add a button under the headline labelled exactly "Pricing split". Then reply confirming.' },
  deck: { board: DECK,
    words: 'Make a four-slide deck on this board introducing Tidewell, a tide-tracking app. The four slides in order, titled exactly "Tidewell 1 - Why", "Tidewell 2 - What", "Tidewell 3 - How" and "Tidewell 4 - When", each with two or three short lines under its title. All four share one layout: a dark navy background and a footer that reads exactly "Tidewell launch deck" on every slide. Then reply confirming.' },
}
const DECK_TITLES = ['Tidewell 1 - Why', 'Tidewell 2 - What', 'Tidewell 3 - How', 'Tidewell 4 - When']

async function splitCase(k: 'one' | 'three' | 'deck', conn: Conn): Promise<boolean> {
  const before = new Map(sceneFiles().map((f) => [f, readScene(f)]))
  t0 = Date.now()
  const card = k === 'one' ? tag('demo/hero', SPLIT.one.words) : await capture(SPLIT[k].board, k === 'three' ? SPLIT.three.touched : [], SPLIT[k].words)
  // a tag's card is `c-<its event>` and its thread the event; a capture's card is its id, its thread `cap-<id>`
  const thread = k === 'one' ? card : `cap-${card}`
  const cardId = k === 'one' ? `c-${card}` : card
  seen.set(card, {})
  jamLive.poke?.()
  say(`${k === 'one' ? 'tagged demo/hero' : `captured on board ${SPLIT[k].board}${k === 'three' ? ' (touching demo/hero, demo/about, demo/pricing)' : ' (empty, no frame)'}`} - waiting for the lead to hand it back`)
  const board = SPLIT[k].board
  const replies = () => replay(readLog(join(root, 'design', 'comments'), board)).flatMap((t) => t.replies.filter((r) => r.agent).map((r) => ({ ...r, thread: t.id })))
  const EARLY = /^jam-(c-)?e\d+-[0-9a-f]{8}-[0-9a-f]{4}-/
  const finals = () => replies().filter((r) => r.thread === thread && !EARLY.test(r.id ?? ''))
  await until('the reply', () => finals().length > 0, 660_000)
  const handedBack = Date.now()
  // the lead may still be writing its last steps (a board check after done); the transcripts settle - and a `jam done`
  // chained with a `boards check --shot` returns (its result in the transcript) well after the reply is posted
  await sleep(8_000)
  await until('the lead\'s jam done to return', () => {
    const { lead } = transcripts(conn.session!)
    const ds = lead.filter((s) => jamOps(s, 'done').length > 0)
    return ds.length > 0 && ds.every((d) => !!resultOf(lead, d))
  }, 120_000)
  sample()
  say(`handed back ${rel(handedBack)}`)
  for (const r of replies().filter((x) => x.thread === thread).sort((a, b) => a.ts - b.ts)) say(`reply ${EARLY.test(r.id ?? '') ? '(early)' : '(final)'} [${r.agentMeta?.harness}/${r.agentMeta?.runner ?? '-'}] ${rel(r.ts)} ${one(r.body ?? '', 200)}`)

  // the daemon's journal: the request's run(s)
  const j = JSON.parse(readFileSync(join(root, 'design', '.local', 'jam-jobs.json'), 'utf8')) as Journal
  const runs = j.batches.filter((b) => b.members.some((m) => m.card === cardId))
  const show = (b: Batch) => `${b.batchId.slice(0, 8)} [${b.runner?.kind ?? '-'} ${b.state}${b.posted ? ', posted' : ''}${b.early ? ', said a line' : ''}] frames ${b.frames.join(', ') || '(none)'}${b.created?.length ? `; made ${b.created.join(', ')}` : ''}${b.madeScenes?.length ? `; scenes ${b.madeScenes.join(', ')}` : ''}`
  say(`journal: ${runs.map(show).join(' | ') || 'no run'}`)

  // the transcripts: the lead's and its workers'
  const { dir, lead, subs } = transcripts(conn.session!)
  const workers = subs.filter((s) => s.depth <= 1)
  const all = [...lead, ...subs.flatMap((s) => s.steps)]
  const handles = [...new Set([...lead.flatMap((s) => (s.kind === 'result' ? [...s.text.matchAll(/Live Jam run (r-\w{8}\.\d+)/g)].map((m) => m[1]) : [])), ...all.flatMap((s) => jamOps(s, '(?:say|done|progress|release)'))])]
  const opsBy = (op: string) => all.flatMap((s) => jamOps(s, op).map((h) => {
    const steps = s.who === 'lead' ? lead : subs.find((x) => x.who === s.who)!.steps
    const r = resultOf(steps, s)
    // went through: what the command prints when it does ("Posted." for say, "Delivered" for done) - a command chained
    // after it in the same call can fail the call's exit code; a release has no such line, its call's exit code decides
    const said = op === 'say' ? /\bPosted\b/ : op === 'done' ? /\bDelivered\b/ : undefined
    return { who: s.who, handle: h, ok: !!r && (said ? said.test(r.text) : !r.error), out: one(r?.text ?? '(no result)', 160) }
  }))
  const says = opsBy('say'), dones = opsBy('done'), releases = opsBy('release')
  const agentUses = lead.filter((s): s is Extract<Step, { kind: 'use' }> => s.kind === 'use' && (s.name === 'Agent' || s.name === 'Task'))
  const bg = agentUses.filter((s) => s.input.run_in_background === true || s.input.run_in_background === 'true')
  const files = sceneFiles()
  const writers = new Map<string, { who: string; how: string; i: number }[]>()
  for (const s of all) for (const w of writesOf(s, files)) (writers.get(w.file) ?? writers.set(w.file, []).get(w.file)!).push({ who: s.who, how: w.how, i: s.i })
  // a file no step names (a shell function or loop that builds its name, `cat > "$1.tsx"`): its writer is the one
  // transcript whose shell commands write and name its folder or its frame id - said as inferred, never guessed among two
  const SHELL_WRITE = /(^|[^>&2])>>?\s*\S|\btee\b|\bsed\s+-i|writeFile|open\([^)]*['"][wa]['"]|\.write_text|\.write\(/
  for (const f of files.filter((x) => !writers.has(x) && before.get(x) !== readScene(x) && !/^[^/]+-v\d+\//.test(x))) {
    const folder = `scenes/${f.split('/').slice(0, -1).join('/')}`, id = f.replace(/\.\w+$/, '')
    const by = [...new Set(all.filter((s) => { const c = cmdOf(s); return SHELL_WRITE.test(c) && (c.includes(folder) || c.includes(id)) }).map((s) => s.who))]
    if (by.length === 1) writers.set(f, [{ who: by[0], how: 'shell (inferred: it writes in that folder)', i: all.find((s) => s.who === by[0] && cmdOf(s).includes(folder))?.i ?? 0 }])
    else if (by.length > 1) say(`writer of ${f}: not one transcript - ${by.join(', ')} each write in its folder`)
  }
  // (never a version Marver kept before the run, `<scene>-v<N>/`: Marver's, not the run's)
  const changed = files.filter((f) => before.get(f) !== readScene(f) && !/^[^/]+-v\d+\//.test(f))
  const firstAgent = agentUses[0]?.i ?? Infinity
  // a file made before the lead started its first worker is the lead's, whatever command made it (a loop that builds
  // its names, `cat > $d/0$n-$f.tsx`): only the lead runs then - read from the file's birth time
  const firstAgentAt = agentUses[0]?.ts || Infinity
  for (const f of changed.filter((x) => !before.has(x))) {
    let born = Infinity
    try { born = statSync(join(root, 'design', 'scenes', f)).birthtimeMs } catch { /* gone */ }
    const ws = writers.get(f) ?? []
    if (born < firstAgentAt && !ws.some((w) => w.who === 'lead')) writers.set(f, [{ who: 'lead', how: 'made before the first worker started (its birth time)', i: -1 }, ...ws.filter((w) => !w.how.startsWith('shell (inferred'))])
  }

  // what the lead did
  say(`transcripts: lead + ${subs.length} subagent(s) (${dir || 'not found'}); run handle(s): ${handles.join(', ') || 'none seen'}`)
  say(`the lead started ${agentUses.length} subagent(s), ${bg.length} in the background`)
  for (const w of subs) say(`${w.who} looked: ${looksOf(w.steps)}`)
  for (const w of subs) {
    const prompt = String(w.use?.input.prompt ?? '')
    // its frames as the lead wrote them (the brief's "Frames you may edit" line), else every frame its prompt names
    const mayEdit = /Frames? you (?:may )?(?:edit|make|own)[^\n]*/i.exec(prompt)?.[0]
    const given = mayEdit ? [one(mayEdit, 160)] : files.filter((f) => isFrame(f) || f.includes('/_')).filter((f) => prompt.includes(f.replace(/\.\w+$/, '')) || prompt.includes(f))
    const wrote = [...writers].filter(([, ws]) => ws.some((x) => x.who === w.who)).map(([f]) => f)
    const pins = w.steps.flatMap((s) => [...cmdOf(s).matchAll(/marver boards (pin|place)[^\n;&|]*/g)].map((m) => one(m[0], 140)))
    say(`${w.who}${w.depth > 1 ? ` (depth ${w.depth})` : ''}: "${one(String(w.use?.input.description ?? '?'), 60)}"${w.use && !(w.use.input.run_in_background === true || w.use.input.run_in_background === 'true') ? ' NOT in the background' : ''}; given: ${given.join(', ') || '-'}; wrote: ${wrote.join(', ') || 'nothing'}${pins.length ? `; ${pins.join(' / ')}` : ''}`)
  }
  for (const [f, ws] of writers) say(`writer ${f}: ${[...new Set(ws.map((w) => w.who))].join(', ')} (${[...new Set(ws.map((w) => w.how.startsWith('shell') ? 'shell' : w.how))].join(', ')})`)
  say(`changed under design/scenes: ${changed.join(', ') || 'nothing'}`)
  for (const o of [...says, ...dones, ...releases]) say(`${o.who}: jam ${says.includes(o) ? 'say' : dones.includes(o) ? 'done' : 'release'} ${o.handle} -> ${o.ok ? 'ok' : 'REFUSED/ERROR'}: ${o.out}`)

  // the assertions
  const checks: [string, boolean, string][] = []
  const check = (name: string, ok: boolean, detail = '') => checks.push([name, ok, detail])
  const run = runs[0]
  check('one run in the journal, taken by the session and delivered', runs.length === 1 && run.runner?.kind === 'session' && run.state === 'done' && !!run.posted, runs.map(show).join(' | '))
  const notLead = [...says, ...dones, ...releases].filter((o) => o.who !== 'lead')
  check('only the lead ran jam say / done / release (no worker did)', notLead.length === 0, notLead.map((o) => `${o.who} ran ${o.handle}`).join('; '))
  const doneOk = new Map<string, number>()
  for (const d of dones) if (d.ok && d.who === 'lead') doneOk.set(d.handle, (doneOk.get(d.handle) ?? 0) + 1)
  const runHandles = handles.filter((h) => !!run && h.startsWith(`r-${run.batchId.slice(0, 8)}`))
  check('jam done went through exactly once per run', runHandles.length > 0 && runHandles.every((h) => (doneOk.get(h) ?? 0) === 1) && [...doneOk.values()].every((n) => n === 1),
    `${dones.length} done call(s): ${dones.map((d) => `${d.who} ${d.handle} ${d.ok ? 'ok' : 'refused'}`).join(', ')}`)
  const leadSaid = says.filter((o) => o.who === 'lead' && o.ok)
  check('the lead said one line to the owner (jam say: a run of one request)', leadSaid.length === 1 && !!run?.early, leadSaid.map((o) => o.out).join(' / '))
  check('its workers were background subagents', workers.length > 0 && workers.every((w) => w.use && (w.use.input.run_in_background === true || w.use.input.run_in_background === 'true')), `${workers.length} worker(s), ${bg.length} started in the background`)
  const shared = [...writers].filter(([f, ws]) => new Set(ws.filter((w) => w.who !== 'lead').map((w) => w.who)).size > 1).map(([f, ws]) => `${f}: ${[...new Set(ws.map((w) => w.who))].join(' + ')}`)
  check('no two workers wrote one file', shared.length === 0, shared.join('; '))
  // a new frame the lead stubbed before its first worker started and ONE worker then filled is that worker's (rule 1:
  // several new frames are written as stubs first, so the set shows at once) - one writer
  const stubbed = (f: string) => { const ws = writers.get(f) ?? []; const by = new Set(ws.filter((w) => w.who !== 'lead').map((w) => w.who)); return !before.has(f) && by.size === 1 && ws.filter((w) => w.who === 'lead').every((w) => w.i < firstAgent) }
  const leadFrames = [...writers].filter(([f, ws]) => isFrame(f) && ws.some((w) => w.who === 'lead') && !stubbed(f)).map(([f]) => f)
  check('the lead wrote no frame itself (its workers did the work; a stub a worker then filled is the worker\'s)', leadFrames.length === 0, leadFrames.join(', '))
  check('the reply was posted in the request\'s thread as the session\'s', finals().length === 1 && finals()[0].agentMeta?.runner === 'session' && finals()[0].agentMeta?.harness === 'claude', `${finals().length} final reply(ies)`)
  const writersOf = (f: string) => [...new Set((writers.get(f) ?? []).map((w) => w.who))]
  const byWorker = (f: string) => { const w = writersOf(f); return w.length === 1 && w[0] !== 'lead' }

  if (k === 'one') {
    check('ONE worker', workers.length === 1, `${workers.length}`)
    check('the worker wrote demo/hero.tsx, and only it did', byWorker('demo/hero.tsx'), writersOf('demo/hero.tsx').join(', ') || 'no writer seen')
    check('the frame changed as asked', readScene('demo/hero.tsx').includes('One worker did this') && changed.every((f) => f === 'demo/hero.tsx'), `changed: ${changed.join(', ')}`)
  }
  if (k === 'three') {
    const three = ['demo/hero.tsx', 'demo/about.tsx', 'demo/pricing.tsx']
    check('the lead split it: 3 workers (2 accepted when each frame still has one writer)', workers.length === 3 || workers.length === 2, `${workers.length} worker(s)`)
    check('each of the three frames has exactly one writer, a worker', three.every(byWorker), three.map((f) => `${f}: ${writersOf(f).join(' + ') || 'none seen'}`).join('; '))
    const marks: Record<string, string> = { 'demo/hero.tsx': 'Hero split', 'demo/about.tsx': 'About split', 'demo/pricing.tsx': 'Pricing split' }
    check('the frames changed as asked', three.every((f) => readScene(f).includes(marks[f])), three.map((f) => `${f}: ${readScene(f).includes(marks[f])}`).join(', '))
  }
  if (k === 'deck') {
    const slides = files.filter((f) => isFrame(f) && !before.has(f) && /slide:\s*true/.test(readScene(f)))
    const titled = DECK_TITLES.map((t) => slides.filter((f) => readScene(f).includes(t)))
    const deckScenes = [...new Set(slides.map((f) => f.split('/').slice(0, -1).join('/')))]
    // the footer once in the scene's shared files (its _layout, or a `_` module the slides import), else on every slide
    const sceneShared = files.filter((f) => deckScenes.some((sc) => f.startsWith(`${sc}/_`)))
    const footer = sceneShared.some((f) => readScene(f).includes('Tidewell launch deck')) || slides.every((f) => readScene(f).includes('Tidewell launch deck'))
    const onBoard = (() => { try { return (JSON.parse(readFileSync(join(root, 'design', 'boards', `${DECK}.json`), 'utf8')).nodes as { frame?: string }[]).map((n) => n.frame) } catch { return [] } })()
    say(`deck: slides ${slides.join(', ') || 'none'}; scene(s) ${deckScenes.join(', ') || '-'}; shared _ files ${sceneShared.join(', ') || 'none'}; board ${DECK}: ${onBoard.join(', ') || '(empty)'}`)
    check('2 to 4 workers', workers.length >= 2 && workers.length <= 4, `${workers.length}`)
    // the scene's shared `_` files, any name (rule 7): at least one the lead wrote before its first worker started, and no
    // worker wrote a `_` file the lead wrote
    const leadShared = sceneShared.filter((f) => (writers.get(f) ?? []).some((w) => w.who === 'lead' && w.i < firstAgent))
    const touched = leadShared.filter((f) => (writers.get(f) ?? []).some((w) => w.who !== 'lead'))
    check('the lead wrote the new scene\'s shared _ file(s) before any worker started, and no worker edited one', leadShared.length > 0 && touched.length === 0,
      `${sceneShared.map((f) => `${f}: ${writersOf(f).join(' + ') || 'no writer seen'}`).join('; ') || 'no _ file'}${touched.length ? `; edited by a worker: ${touched.join(', ')}` : ''}`)
    const prompts = workers.map((w) => String(w.use?.input.prompt ?? ''))
    // named before the workers started: the worker that wrote a slide had its name in its prompt (a prompt may also
    // name the slides other workers make, to keep off them)
    // (its id, or its scene's folder and its own name: "design/scenes/tidewell/ with frames 01-why, 02-what ...")
    const names = (p: string, f: string) => { const id = f.replace(/\.\w+$/, ''), [sc, n] = [id.split('/').slice(0, -1).join('/'), id.split('/').pop()!]; return p.includes(id) || (p.includes(sc) && new RegExp(`\\b${n.replace(/[.]/g, '\\.')}\\b`).test(p)) }
    const named = slides.map((f) => ({ f, ok: workers.some((w) => writersOf(f).includes(w.who) && names(String(w.use?.input.prompt ?? ''), f)), in: prompts.filter((p) => names(p, f)).length }))
    check('the lead named the slides: each slide is named in the prompt of the worker that made it', slides.length > 0 && named.every((n) => n.ok), named.map((n) => `${n.f}: ${n.ok} (in ${n.in} prompt(s))`).join(', '))
    // one writer a slide: the workers' slides disjoint, a lead stub then one worker's fill counting as one
    const oneWriter = (f: string) => byWorker(f) || stubbed(f)
    check('each slide has one writer (no slide written by two workers; a lead stub then one worker\'s fill is one)', slides.length > 0 && slides.every(oneWriter), slides.map((f) => `${f}: ${writersOf(f).join(' then ') || 'none seen'}`).join('; '))
    // on the board exactly once - pinned or placed by the lead or by a worker, either
    const pins = all.flatMap((s) => [...cmdOf(s).matchAll(/marver boards (pin|place)[^\n;&|]*/g)].map((m) => `${s.who}: ${one(m[0], 110)}`))
    const counts = slides.map((f) => ({ id: f.replace(/\.\w+$/, ''), n: onBoard.filter((x) => x === f.replace(/\.\w+$/, '')).length }))
    check('every slide is on the board exactly once (put there by the lead or a worker)', slides.length > 0 && counts.every((c) => c.n === 1), `${counts.map((c) => `${c.id}: ${c.n}`).join(', ')}${pins.length ? `; ${pins.join(' / ')}` : ''}`)
    check('the deck is as asked: 4 slides, each title once, the shared footer, all on the board', slides.length === 4 && titled.every((t) => t.length === 1) && footer && slides.every((f) => onBoard.includes(f.replace(/\.\w+$/, ''))),
      `${slides.length} slide(s); titles ${titled.map((t) => t.length).join('/')}; footer ${footer}; on the board ${slides.filter((f) => onBoard.includes(f.replace(/\.\w+$/, ''))).length}`)
  }

  for (const [name, ok, detail] of checks) say(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ` - ${detail}` : ''}`)
  const pass = checks.every(([, ok]) => ok)
  if (!pass) {
    // the WHY: the lead's own lines, in order
    say('the lead\'s transcript:')
    for (const s of lead) {
      if (s.kind === 'text') say(`  [${s.i}] says: ${one(s.text, 300)}`)
      else if (s.kind === 'use') say(`  [${s.i}] ${s.name}${s.name === 'Bash' ? `: ${one(cmdOf(s), 260)}` : s.name === 'Agent' || s.name === 'Task' ? `${s.input.run_in_background ? ' (background)' : ''}: "${one(String(s.input.description ?? ''), 60)}" - ${one(String(s.input.prompt ?? ''), 260)}` : `: ${one(String(s.input.file_path ?? s.input.to ?? JSON.stringify(s.input)), 200)}`}`)
      else if (/jam (next|say|done)|Live Jam run|refused|error/i.test(s.text) || s.error) say(`  [${s.i}] -> ${s.error ? 'ERROR ' : ''}${one(s.text, 300)}`)
    }
  }
  say(`timeline:\n  ${timeline.join('\n  ')}`)
  say(pass ? `JAM-DISPATCH-LIVE ${k} PASS (${((handedBack - t0) / 1000).toFixed(0)} s to hand back)` : `JAM-DISPATCH-LIVE ${k} FAIL: ${checks.filter(([, ok]) => !ok).map(([n]) => n).join('; ')}`)
  return pass
}

let pass = false
try {
  if (!await until('the session to connect', () => listConns(root).some((c) => c.agent === 'claude' && !c.ended), 90_000)) throw new Error('no connection')
  const conn = listConns(root).find((c) => c.agent === 'claude' && !c.ended)!
  say(`connected: ${conn.id} pid ${conn.pid} session ${conn.session} - case ${kase}, model ${model}`)
  const devInfo = join(root, 'design', '.local', 'dev.json')
  if (await until('the canvas (marver dev)', () => existsSync(devInfo), 90_000, 500)) say(`canvas: ${(() => { try { const d = JSON.parse(readFileSync(devInfo, 'utf8')); return `up on port ${d.port ?? '?'}` } catch { return 'up' } })()}`)
  else say(`canvas: did not start - a worker's shot fails (design/.local/harness-dev.log: ${one(readFileSync(join(root, 'design', '.local', 'harness-dev.log'), 'utf8').slice(-400), 400)})`)
  await sleep(5_000)   // idle, for real
  pass = kase === 'dispatch' ? await dispatchCase(conn) : await splitCase(kase, conn)
} catch (err) {
  say(`JAM-DISPATCH-LIVE FAIL: ${(err as Error).message}`)
  say(`timeline:\n  ${timeline.join('\n  ')}`)
} finally {
  sampling = false
  await sampler
  try { tty.kill('SIGTERM') } catch { /* gone */ }
  try { devServer.kill('SIGTERM') } catch { /* gone */ }
  jam.stop()
  // anything still running in the workspace (a `marver dev` a subagent started, the session itself) - stopped before
  // the workspace goes: a dev server stopping writes design/.local again and would make it anew
  await sleep(1_000)
  const left = inWorkspace()
  for (const p of left) { try { process.kill(p, 'SIGTERM') } catch { /* gone */ } }
  for (let i = 0; i < 20 && inWorkspace().length; i++) await sleep(250)
  for (const p of inWorkspace()) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } }
  if (left.length) say(`stopped ${left.length} process(es) left running in the workspace: ${left.join(', ')}`)
  if (ownHome) rmSync(ownHome, { recursive: true, force: true })
  if (pass) rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  else say(`workspace kept: ${root} (the session's screen: .drive.log)`)
  setTimeout(() => process.exit(pass ? 0 : 1), 500)
}
