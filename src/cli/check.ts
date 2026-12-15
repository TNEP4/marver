/**
 * `marver check [scene/frame ...] [--scene <name>] [--changed] [--json]` (spec 48 H) - the agent's "is it done?" step,
 * as a compiler is: each frame loaded fresh in the headless browser `shot` uses, settled, and no picture taken. One line
 * a frame - `ok`, or `failed` with the first error (the exception text, a module it could not import, its error card, or
 * that it never rendered). Exit 0 all ok, 1 one failed, 2 nothing could be checked (dev not running or not reachable).
 *
 * `--changed`, the default when nothing is named: the frames whose files - or anything they import - changed since the
 * last `--changed` check, with the ones that failed then; before any, the frames the git working tree changes.
 */
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { compare, frameDeps, observed, type Observed } from '../server/deps.ts'
import type { FrameEntry } from '../server/manifest.ts'
import { readDevInfo } from '../server/work.ts'
import { BATCH_MAX } from '../server/shot.ts'
import { cannotConnect, viaInbox } from './shot.ts'
import { NAME } from './name.ts'

type Result = { frame: string; ok: boolean; error?: string }
type Frame = Pick<FrameEntry, 'id' | 'file' | 'kind'>
/** What the last `--changed` check saw: every frame's reads by size and mtime (deps.ts), and the frames that failed. */
type Record_ = { version: 1; observed: Observed; failed: string[] }

const RECORD = ['design', '.local', 'check.json']

function readRecord(root: string): Record_ | null {
  try {
    const r = JSON.parse(readFileSync(join(root, ...RECORD), 'utf8'))
    return r?.version === 1 && r.observed?.files && r.observed?.frames && Array.isArray(r.failed) ? r : null
  } catch { return null }
}
function writeRecord(root: string, r: Record_): void {
  const file = join(root, ...RECORD), tmp = `${file}.${process.pid}.tmp`
  try { mkdirSync(join(root, 'design', '.local'), { recursive: true }); writeFileSync(tmp, JSON.stringify(r)); renameSync(tmp, file) } catch { /* the next check compares with the one before */ }
}

/** The paths the git working tree changes (staged, unstaged, untracked), relative to `root`; null without git. */
function gitChanged(root: string): Set<string> | null {
  try {
    const git = (...a: string[]) => execFileSync('git', a, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
    const prefix = git('rev-parse', '--show-prefix').trim()
    const out = new Set<string>()
    const parts = git('status', '--porcelain', '-z', '--untracked-files=all', '--', '.').split('\0')
    for (let i = 0; i < parts.length; i++) {
      const p = parts[i]
      if (p.length < 4) continue
      if (/[RC]/.test(p.slice(0, 2))) i++   // a rename or copy: its old path follows
      if (p.slice(3).startsWith(prefix)) out.add(p.slice(3 + prefix.length))
    }
    return out
  } catch { return null }
}

/** The frames to check under `--changed`, and what to remember after: what changed since the record, or in git. */
function changedFrames(root: string, frames: Frame[]): { ids: string[]; now: Observed } {
  const deps = frameDeps(root, frames)
  const now = observed(root, frames, deps)
  const ids = frames.map((f) => f.id)
  const last = readRecord(root)
  if (last) return { ids: [...new Set([...compare(last.observed, now, deps, ids, true).doc, ...last.failed.filter((id) => ids.includes(id))])], now }
  const git = gitChanged(root)
  // no record and no git: nothing says what changed - every frame, once
  return { ids: git ? ids.filter((id) => (deps.get(id) ?? []).some((p) => git.has(p))) : ids, now }
}

/** One batch through /api/shots `check` - or, where the network is blocked, the same request through the file inbox. */
async function ask(root: string, info: { port: number; token: string }, body: Record<string, unknown>): Promise<Result[]> {
  let data: { results?: Result[]; error?: string; ok?: boolean }
  try {
    const res = await fetch(`http://localhost:${info.port}/__mv/api/shots`, {
      method: 'POST', headers: { 'x-mv-work': info.token, 'content-type': 'application/json' }, body: JSON.stringify({ ...body, check: true }),
    })
    data = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(data.error ?? `check failed (${res.status})`), { answered: true })
  } catch (err) {
    if ((err as { answered?: boolean }).answered) throw err
    if (!cannotConnect(err)) throw new Error(`could not reach \`${NAME} dev\` on port ${info.port} - is it still running?`)
    data = await viaInbox(root, { ...body, check: true }, Number(process.env.MARVER_SHOT_INBOX_WAIT_MS) > 0 ? Number(process.env.MARVER_SHOT_INBOX_WAIT_MS) : 600_000)
    if (data.ok === false) throw new Error(String(data.error ?? 'check failed'))
  }
  return (data.results ?? []).map((r) => (r.ok ? { frame: r.frame, ok: true } : { frame: r.frame, ok: false, error: r.error ?? 'failed' }))
}

/** Runs the check and prints it; returns the exit code. Throws when nothing could be checked (the caller exits 2). */
export async function checkCommand(root: string, named: string[], opts: { scene?: string; changed?: boolean; json?: boolean }): Promise<number> {
  if (opts.scene !== undefined && (named.length || opts.changed)) throw new Error(`name the frames one way: ${NAME} check [scene/frame ...] [--changed] | --scene <name>`)
  const info = readDevInfo(root)
  if (!info) throw new Error(`\`${NAME} dev\` is not running in this repo (design/.local/dev.json not found) - start it first.`)
  const say = (line: string) => { if (!opts.json) console.log(line) }
  let results: Result[]
  if (opts.scene !== undefined) results = await ask(root, info, { scene: String(opts.scene) })
  else {
    const changed = opts.changed || !named.length
    let frames: Frame[] = []
    try { frames = JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')).frames ?? [] } catch { /* no manifest yet: nothing changed */ }
    const found = changed ? changedFrames(root, frames) : null
    const ids = [...new Set([...named, ...(found?.ids ?? [])])]
    if (!ids.length) {
      if (opts.json) console.log(JSON.stringify({ ok: true, results: [] }, null, 2))
      else say('nothing changed since the last check')
      return 0
    }
    results = []
    for (let i = 0; i < ids.length; i += BATCH_MAX) results.push(...await ask(root, info, { frames: ids.slice(i, i + BATCH_MAX) }))
    // what this check saw, before it ran: an edit made meanwhile is the next check's
    if (found) writeRecord(root, { version: 1, observed: found.now, failed: results.filter((r) => !r.ok).map((r) => r.frame) })
  }
  const failed = results.filter((r) => !r.ok).length
  if (opts.json) console.log(JSON.stringify({ ok: failed === 0, results }, null, 2))
  else {
    for (const r of results) say(r.ok ? `ok      ${r.frame}` : `failed  ${r.frame}: ${r.error}`)
    if (results.length > 1) say(`${results.length} frames: ${failed ? `${failed} failed - fix them and check again` : 'all ok'}`)
  }
  return failed ? 1 : 0
}
