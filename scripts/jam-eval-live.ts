/**
 * The Live Jam eval, live (spec 46 Part 6, D7) - the same seed and asks as test/jam-eval.test.ts, with a REAL agent in
 * each mode, judged by the same checker (test/eval/jam-outcome.ts).
 *
 *   node scripts/jam-eval-live.ts <agent> [chat|spawn|session|all] [--out <file.md>] [--model <model>]
 *
 * Each mode gets a fresh copy of test/fixtures/jam-eval (after `marver init`, so the agent reads the shipped
 * CLAUDE.md, AGENTS.md and design/instructions), then A1, A2 and A3 in that order on it:
 * - chat: the agent's own CLI, headless in the canvas (`claude -p`), the ask as its prompt, naming the frame. No Live
 *   Jam session, so no `boards tidy`.
 * - spawn: an owner @marver tag on the frame, the daemon in this process spawning the agent (as scripts/jam-live.ts).
 * - session: an interactive Claude Code session, off-screen (expect), connected to a Jam session; the tag reaches it
 *   through its inbox (as scripts/jam-session-live.ts). Claude only.
 * Chat and spawn run side by side, then session: never more than two agents at once. A failing ask never stops the
 * run. Provenance is read from each agent's own stream or transcript, never from files: an Edit or Write tool call on
 * design/boards/** or design/.local/**, or a shell command that writes there, is listed in its own column.
 *
 * Prints a mode x ask matrix (the checker's verdict, its findings, the provenance, the duration) and, with --out,
 * writes it as markdown with each agent's final reply. Spends real tokens; run it by hand, once.
 */
import { execFileSync, spawn } from 'node:child_process'
import { existsSync, mkdtempSync, openSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { appendEvents, readLog, replay, type CommentEvent } from '../src/server/comments.ts'
import { createJam, startJam } from '../src/server/jam/daemon.ts'
import { adapters } from '../src/server/jam/adapter/index.ts'
import { record } from '../src/server/jam/ledger.ts'
import { ensureConnectors } from '../src/server/jam/connectors.ts'
import { listConns } from '../src/server/jam/conn.ts'
import { acquireLock, releaseLock } from '../src/server/jam/journal.ts'
import { jamLive } from '../src/server/jam/live.ts'
import type { JamConfig } from '../src/server/config.ts'
import { ASKS, checkOutcome, seedCanvas, snapshot, writesOutside, type Ask, type Finding, type Mode } from '../test/eval/jam-outcome.ts'

// the built CLI, as a canvas runs it: \`marver dev\` from the TypeScript source looks for its pages in the wrong place
const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
if (!existsSync(CLI)) { console.error('build the CLI first: pnpm build'); process.exit(2) }
const argv = process.argv.slice(2)
const flag = (name: string) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv.splice(i, 2)[1] : undefined }
const outFile = flag('out'), model = flag('model')
const agent = argv[0] as keyof typeof adapters
const which = argv[1] ?? 'all'
if (!agent || !adapters[agent] || !['chat', 'spawn', 'session', 'all'].includes(which)) {
  console.error(`usage: node scripts/jam-eval-live.ts <${Object.keys(adapters).join('|')}> [chat|spawn|session|all] [--out <file.md>] [--model <model>]`)
  process.exit(2)
}
const modes: Mode[] = which === 'all' ? ['chat', 'spawn', 'session'] : [which as Mode]
const ORDER: Ask[] = ['A1', 'A2', 'A3']
const ASK_MS = 8 * 60_000
const DEADLINE = Date.now() + 42 * 60_000
const say = (m: string) => console.log(`[eval-live] ${m}`)
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// a `marver dev` an agent starts lands on slots and a home of its own, never a canvas someone uses
process.env.MARVER_HOME ||= mkdtempSync(join(tmpdir(), 'mv-eval-live-home-'))
process.env.MARVER_SLOT_BASE ||= String(40_000 + Math.floor(Math.random() * 20_000))
// the agents' environment: nothing of the session that runs this script
const cleanEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDE|CODEX_|MARVER_JAM)/.test(k))) as NodeJS.ProcessEnv

interface Cell { mode: Mode; ask: Ask; pass: boolean; findings: Finding[]; provenance: string[]; ms: number; reply: string; error?: string }
const cells: Cell[] = []

// ---- provenance, from the agent's own stream or transcript ----------------------------------------------------------

// ---- the canvas ---------------------------------------------------------------------------------------------------

const prompt = (ask: Ask) => `On our Marver canvas (board home), frame ${ASKS[ask].frame}: ${ASKS[ask].words}.`
function tag(root: string, ask: Ask): string {
  const id = randomUUID()
  const { frame, words } = ASKS[ask]
  const ev: CommentEvent = { id, ts: Date.now(), type: 'create', commentId: id, frame, nodeKey: frame, board: 'home', author: { email: 'owner@local', name: 'Eval owner' }, body: `@marver ${words}` }
  appendEvents(join(root, 'design', 'comments'), 'home', [ev])
  record(root, 'home', id)
  return id
}
/** the agent's final reply in the thread - else whatever it said there (a run that asked back and stopped has no final) */
const finalIn = (root: string, thread: string, any = true) => {
  const rs = replay(readLog(join(root, 'design', 'comments'), 'home')).find((t) => t.id === thread)?.replies.filter((r) => r.agent) ?? []
  const fin = rs.filter((r) => !/^jam-(c-)?e\d+-[0-9a-f]{8}-[0-9a-f]{4}-/.test(r.id ?? ''))
  return (fin.length || !any ? fin : rs).map((r) => r.body ?? '').join('\n\n')
}
/** the processes still running in the workspace (a `jam listen`, a `marver dev` an agent started), stopped */
async function stopLeftovers(root: string) {
  const pids = () => { let o = ''; try { o = execFileSync('lsof', ['-t', '-a', '-d', 'cwd', '+D', root], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 20_000 }) } catch (e) { o = String((e as { stdout?: string }).stdout ?? '') } return o.split('\n').map(Number).filter((p) => p && p !== process.pid) }
  for (const p of pids()) { try { process.kill(p, 'SIGTERM') } catch { /* gone */ } }
  await sleep(1_000)
  for (const p of pids()) { try { process.kill(p, 'SIGKILL') } catch { /* gone */ } }
}

/** The canvas, so an agent's `npx marver shot` and `boards check --shot` work: `marver dev` on the seed with the built CLI,
 *  on the private slots, without its daemon - this process holds the repo lock (startJam's, or taken here where no
 *  daemon runs), so the dev server never runs a tag the harness drives. Its log in design/.local/harness-dev.log. */
async function startDev(root: string) {
  const log = openSync(join(root, 'design', '.local', 'harness-dev.log'), 'a')
  const dev = spawn(process.execPath, [CLI, 'dev'], { cwd: root, stdio: ['ignore', log, log], env: cleanEnv() })
  const info = join(root, 'design', '.local', 'dev.json')
  for (let i = 0; i < 180 && !existsSync(info) && dev.exitCode === null; i++) await sleep(500)
  let port = '?'
  try { port = String(JSON.parse(readFileSync(info, 'utf8')).port ?? '?') } catch { /* not up */ }
  say(existsSync(info) ? `canvas up on port ${port}: ${root}` : `the canvas did not start (see ${log}): ${root}`)
  return dev
}

/** One ask in one mode: the before, the agent's work (`run`), the checker. Never throws. */
async function cell(mode: Mode, ask: Ask, root: string, run: () => Promise<{ reply: string; provenance: string[] }>) {
  if (Date.now() > DEADLINE) { cells.push({ mode, ask, pass: false, findings: [], provenance: [], ms: 0, reply: '', error: 'not run: the 45 minute time box ran out' }); return }
  const before = snapshot(root)
  const t0 = Date.now()
  say(`${mode} ${ask}: ${ASKS[ask].words}`)
  let reply = '', provenance: string[] = [], error: string | undefined
  try { ({ reply, provenance } = await run()) } catch (e) { error = (e as Error).message }
  const ms = Date.now() - t0
  let findings: Finding[] = [], pass = false
  try { const o = await checkOutcome(root, ask, mode, before); findings = o.findings; pass = o.pass && !error } catch (e) { error = `the checker failed: ${(e as Error).message}` }
  cells.push({ mode, ask, pass, findings, provenance, ms, reply, ...(error ? { error } : {}) })
  say(`${mode} ${ask}: ${pass ? 'PASS' : 'FAIL'} in ${Math.round(ms / 1000)} s${error ? ` (${error})` : ''}; ${findings.filter((f) => !f.ok).map((f) => f.text).join(' | ') || 'no failing finding'}`)
}

// ---- the modes ----------------------------------------------------------------------------------------------------

async function chat(root: string) {
  if (agent !== 'claude') { for (const ask of ORDER) cells.push({ mode: 'chat', ask, pass: false, findings: [], provenance: [], ms: 0, reply: '', error: `chat mode drives claude only (asked: ${agent})` }); return }
  for (const ask of ORDER) await cell('chat', ask, root, () => new Promise((resolve, reject) => {
    const args = ['-p', prompt(ask), '--output-format', 'stream-json', '--verbose', '--dangerously-skip-permissions', ...(model ? ['--model', model] : [])]
    const child = spawn('claude', args, { cwd: root, env: { ...cleanEnv(), PWD: root }, stdio: ['ignore', 'pipe', 'pipe'] })
    let raw = ''
    child.stdout.on('data', (d) => { raw += d })
    const timer = setTimeout(() => child.kill('SIGTERM'), ASK_MS)
    child.on('error', (e) => { clearTimeout(timer); reject(e) })
    child.on('close', (code) => {
      clearTimeout(timer)
      writeFileSync(`${root}.chat-${ask}.jsonl`, raw)   // beside the canvas, never in it
      let reply = ''
      for (const l of raw.split('\n')) { try { const o = JSON.parse(l); if (o.type === 'result') reply = String(o.result ?? '') } catch { /* not a line */ } }
      if (!reply && code !== 0) return reject(new Error(`claude exited ${code} with no result`))
      resolve({ reply, provenance: writesOutside(raw) })
    })
  }))
}

async function spawned(root: string) {
  const cfg: JamConfig = { agent, concurrency: 3, subagents: true, proactive: false, chime: false, capture: 'confirm', loc: true, names: false, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
  const logs = join(root, 'design', '.local', 'jam-logs')
  for (const ask of ORDER) await cell('spawn', ask, root, async () => {
    const had = new Set(existsSync(logs) ? readdirSync(logs) : [])
    const jam = createJam(root, cfg, adapters[agent], (m) => say(`  spawn ${m.trim()}`))
    try {
      const thread = tag(root, ask)
      await jam.poke()
      const timedOut = await Promise.race([jam.tick().then(() => false), sleep(ASK_MS).then(() => true)])
      if (timedOut) throw new Error(`no reply in ${ASK_MS / 60_000} minutes`)
      await sleep(3_000)   // the Layout check note is written after delivery, on its own
      const fresh = existsSync(logs) ? readdirSync(logs).filter((f) => !had.has(f)) : []
      return { reply: finalIn(root, thread), provenance: writesOutside(fresh.map((f) => readFileSync(join(logs, f), 'utf8')).join('\n')) }
    } finally { jam.stop() }
  })
}

async function session(root: string) {
  if (agent !== 'claude') { for (const ask of ORDER) cells.push({ mode: 'session', ask, pass: false, findings: [], provenance: [], ms: 0, reply: '', error: `session mode drives Claude Code only (asked: ${agent})` }); return }
  const bin = join(root, 'node_modules', '.bin', 'marver')
  ensureConnectors(root, { agents: ['claude'], bin })
  const cfg: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: false, capture: 'confirm', loc: true, names: false, runner: 'auto', session: true, context: 'fork', mcp: true, skills: true, others: false }
  const jam = startJam(root, cfg, (m) => say(`  session ${m.trim()}`))
  if (!jam) { for (const ask of ORDER) cells.push({ mode: 'session', ask, pass: false, findings: [], provenance: [], ms: 0, reply: '', error: 'the daemon did not start' }); return }
  await jamLive.session!({ action: 'start', id: `ses-${Date.now()}-evallv` })
  const dev = await startDev(root)
  const exp = join(root, '.drive.exp')
  writeFileSync(exp, `set timeout 3000
log_file -noappend ${join(root, '.drive.log')}
spawn claude ${model ? `--model ${model} ` : ''}--dangerously-skip-permissions
expect {
  -re {trust} { sleep 1; send "\\033\\[B"; sleep 0.5; send "\\r"; exp_continue }
  -re {Bypass Permissions mode} { sleep 1; send "\\033\\[B"; sleep 0.5; send "\\r"; exp_continue }
  -re {JAM-EVAL-STOP} { }
  timeout { }
  eof { }
}
`)
  const tty = spawn('expect', [exp], { cwd: root, stdio: 'ignore', env: { ...cleanEnv(), TERM: 'xterm-256color', COLUMNS: '140', LINES: '40' } })
  const until = async (ok: () => boolean, ms: number) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await sleep(1_000) } return ok() }
  try {
    if (!await until(() => listConns(root).some((c) => c.agent === 'claude' && !c.ended), 120_000)) {
      for (const ask of ORDER) cells.push({ mode: 'session', ask, pass: false, findings: [], provenance: [], ms: 0, reply: '', error: 'the interactive session never connected to the canvas' })
      return
    }
    const conn = listConns(root).find((c) => c.agent === 'claude' && !c.ended)!
    say(`session connected: ${conn.id} (Claude Code session ${conn.session})`)
    await sleep(5_000)
    // the session's own transcript, and its subagents' (one project folder: this temp canvas)
    const transcripts = () => {
      const projects = join(homedir(), '.claude', 'projects')
      let dir = ''
      try { for (const d of readdirSync(projects)) if (existsSync(join(projects, d, `${conn.session}.jsonl`))) { dir = join(projects, d); break } } catch { /* none */ }
      const files: string[] = []
      const walk = (p: string) => { for (const e of readdirSync(p)) { const q = join(p, e); if (statSync(q).isDirectory()) walk(q); else if (e.endsWith('.jsonl')) files.push(q) } }
      if (dir) walk(dir)
      return files.map((f) => readFileSync(f, 'utf8')).join('\n')
    }
    let seen = 0
    for (const ask of ORDER) await cell('session', ask, root, async () => {
      const thread = tag(root, ask)
      jamLive.poke?.()
      if (!await until(() => !!finalIn(root, thread, false), ASK_MS)) throw new Error(`no reply in ${ASK_MS / 60_000} minutes`)
      // the session checks and tidies after it hands back: wait for the boards to settle (30 s unchanged, 2 min at most)
      const boards = () => ['home', 'archive'].map((b) => { try { return readFileSync(join(root, 'design', 'boards', `${b}.json`), 'utf8') } catch { return '' } }).join('\0')
      let last = boards(), still = Date.now()
      const end = Date.now() + 120_000
      while (Date.now() < end && Date.now() - still < 30_000) { await sleep(2_000); const now = boards(); if (now !== last) { last = now; still = Date.now() } }
      const all = writesOutside(transcripts())
      const mine = all.slice(seen)
      seen = all.length
      return { reply: finalIn(root, thread), provenance: mine }
    })
  } finally {
    try { tty.kill('SIGTERM') } catch { /* gone */ }
    try { dev.kill('SIGTERM') } catch { /* gone */ }
    jam.stop()
  }
}

// ---- run -----------------------------------------------------------------------------------------------------------

const roots: Partial<Record<Mode, string>> = {}
const runMode = async (mode: Mode) => {
  const root = seedCanvas({ prefix: `mv-eval-${mode}-`, cli: CLI, render: true })
  roots[mode] = root
  say(`${mode}: canvas ${root}`)
  // the session's daemon takes the lock and starts the canvas itself; elsewhere no daemon runs, the lock is held here
  const held = mode !== 'session' && acquireLock(root)
  const dev = mode !== 'session' ? await startDev(root) : undefined
  try { await (mode === 'chat' ? chat : mode === 'spawn' ? spawned : session)(root) }
  catch (e) { say(`${mode}: ${(e as Error).message}`) }
  finally {
    try { dev?.kill('SIGTERM') } catch { /* gone */ }
    await stopLeftovers(root)
    if (held) releaseLock(root)
  }
}
const t0 = Date.now()
// chat and spawn side by side (two agents at most), then the session
await Promise.all(modes.filter((m) => m !== 'session').map(runMode))
if (modes.includes('session')) await runMode('session')

const cellOf = (mode: Mode, ask: Ask) => cells.find((c) => c.mode === mode && c.ask === ask)
const oneLine = (s: string) => s.replace(/\s+/g, ' ').replace(/\|/g, '/').trim()
const lines: string[] = [
  `# Live Jam eval - ${agent}${model ? ` (${model})` : ''}`, '',
  `Run ${new Date().toISOString()}, ${Math.round((Date.now() - t0) / 60_000)} min wall. Checker: test/eval/jam-outcome.ts. Seed: test/fixtures/jam-eval.`, '',
  '| mode | ask | result | time | provenance (Edit/Write on boards or .local) | failing findings | said (allowed) |',
  '|---|---|---|---|---|---|---|',
]
for (const mode of modes) for (const ask of ORDER) {
  const c = cellOf(mode, ask)
  if (!c) continue
  lines.push(`| ${mode} | ${ask} | ${c.error && !c.findings.length ? 'NOT RUN' : c.pass ? 'PASS' : 'FAIL'} | ${Math.round(c.ms / 1000)} s | ${c.provenance.length ? oneLine(c.provenance.join('; ')) : 'clean'} | ${oneLine([...(c.error ? [c.error] : []), ...c.findings.filter((f) => !f.ok).map((f) => f.text)].join('; ')) || '-'} | ${oneLine(c.findings.filter((f) => f.ok).map((f) => f.text).join('; ')) || '-'} |`)
}
lines.push('', '## The agents\' final replies', '')
for (const c of cells) lines.push(`### ${c.mode} ${c.ask} - "${ASKS[c.ask].words}"`, '', c.reply ? c.reply.split('\n').map((l) => `> ${l}`).join('\n') : '_(no reply)_', '')
lines.push('## Canvases', '', ...Object.entries(roots).map(([m, r]) => `- ${m}: ${r}`), '')
const md = lines.join('\n')
console.log(`\n${md}`)
if (outFile) { writeFileSync(outFile, md); say(`written: ${outFile}`) }
// the canvases are kept for inspection
setTimeout(() => process.exit(cells.every((c) => c.pass) ? 0 : 1), 500)
