/**
 * `marver check [scene/frame ...] [--scene <name>] [--changed] [--json]` (spec 48 H) - the agent's "is it done?" step,
 * as a compiler is: each frame loaded fresh in the headless browser `shot` uses, settled, and no picture taken. One line
 * a frame - `ok`, or `failed` with the first hard error (an uncaught exception or rejection, a module it could not
 * import, its error card, or that it never rendered) - and under it, as warnings, what it wrote with console.error.
 * Exit 0 all ok, 1 one failed, 2 nothing could be checked (dev not running or not reachable). Warnings change no exit.
 *
 * `--changed`, the default when nothing is named: the frames whose files - or anything they import - changed since the
 * last `--changed` check, with the ones that failed then; before any, the frames whose files were written since the dev
 * server started (the work a check follows - never a whole canvas git has not been told about), and those reading an
 * import that resolves nowhere (a file deleted or renamed under it). Results print batch by batch, as they come.
 *
 * The frames are read from the files as they are now, never from a manifest the dev server rewrites a moment later, and
 * an answer counts only when it is a check's, whole: an older dev server's shots are no pass (exit 2).
 */
import { mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { compare, frameDeps, observed, type Observed } from '../server/deps.ts'
import { imports } from '../server/imports.ts'
import { scanFrames, type FrameEntry } from '../server/manifest.ts'
import { readDevInfo } from '../server/work.ts'
import { BATCH_MAX } from '../server/shot.ts'
import { cannotConnect, viaInbox } from './shot.ts'
import { NAME } from './name.ts'

/** `warnings`: what the frame wrote with console.error - to read, never a failure */
type Result = { frame: string; ok: boolean; error?: string; warnings: string[] }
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

/** The frames to check under `--changed`, and what to remember after: what changed since the record - before any,
 *  what was written since the dev server started (`since`). */
function changedFrames(root: string, frames: FrameEntry[], since: number): { ids: string[]; now: Observed } {
  const deps = frameDeps(root, frames)
  const now = observed(root, frames, deps)
  const ids = frames.map((f) => f.id)
  const last = readRecord(root)
  // a deleted or renamed import changes what a frame reads, so the record sees it
  if (last) return { ids: [...new Set([...compare(last.observed, now, deps, ids, true).doc, ...last.failed.filter((id) => ids.includes(id))])], now }
  // The change time, not the modification time: a file moved or copied keeps the one and never the other
  const fresh = (p: string) => { try { return statSync(join(root, p)).ctimeMs >= since } catch { return true } }
  // a file gone since is no longer read: the frame still importing it reads an import that resolves nowhere, and the
  // folder it was in changed when it went. An import that never resolved for us (a generated type, an alias Vite alone
  // knows, a stale snapshot's path) is no change by itself: only its folder, there and written since, says one went
  const im = imports(root)
  const went = (from: string, spec: string) => {
    if (!spec.startsWith('.') && !spec.startsWith('/')) return false
    const d = dirname(spec.startsWith('/') ? spec.slice(1) : join(dirname(from), spec))
    if (d.startsWith('..')) return false
    try { return statSync(join(root, d)).mtimeMs >= since } catch { return false }
  }
  return { ids: ids.filter((id) => (deps.get(id) ?? []).some((p) => fresh(p) || im.of(p).unresolved.some((s) => went(p, s)))), now }
}

/** The dev server takes in a frame made a moment ago a little later (its manifest is rewritten after a pause): wait for
 *  every frame of the files to be in it, or say it cannot be checked. */
async function registered(root: string, ids: string[]): Promise<void> {
  let missing = ids
  for (const by = Date.now() + 5000; ;) {
    try { const known = new Set((JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')).frames ?? []).map((f: { id: string }) => f.id)); missing = ids.filter((id) => !known.has(id)) } catch { /* being rewritten: look again */ }
    if (!missing.length) return
    if (Date.now() > by) throw new Error(`\`${NAME} dev\` has not taken in ${missing.slice(0, 3).join(', ')}${missing.length > 3 ? ` and ${missing.length - 3} more` : ''} yet - is it running for this folder?`)
    await new Promise((r) => setTimeout(r, 200))
  }
}

const OLDER = `this dev server is older than check: restart \`${NAME} dev\` on 0.48 or later`
/** One batch through /api/shots `check` - or, where the network is blocked, the same request through the file inbox. Only
 *  a check's answer (its `check` mark) naming every frame asked, in order, counts. */
async function ask(root: string, info: { port: number; token: string }, frames: string[]): Promise<Result[]> {
  let data: { results?: unknown; error?: string; ok?: boolean; check?: unknown }
  try {
    const res = await fetch(`http://localhost:${info.port}/__mv/api/shots`, {
      method: 'POST', headers: { 'x-mv-work': info.token, 'content-type': 'application/json' }, body: JSON.stringify({ frames, check: true }),
    })
    data = await res.json().catch(() => ({}))
    if (!res.ok) throw Object.assign(new Error(data.error ?? `check failed (${res.status})`), { answered: true })
  } catch (err) {
    if ((err as { answered?: boolean }).answered) throw err
    if (!cannotConnect(err)) throw new Error(`could not reach \`${NAME} dev\` on port ${info.port} - is it still running?`)
    data = await viaInbox(root, { frames, check: true }, Number(process.env.MARVER_SHOT_INBOX_WAIT_MS) > 0 ? Number(process.env.MARVER_SHOT_INBOX_WAIT_MS) : 600_000)
    if (data.ok === false) throw new Error(String(data.error ?? 'check failed'))
  }
  if (data?.check !== 1) throw new Error(OLDER)
  const results = data.results
  const whole = Array.isArray(results) && results.length === frames.length && results.every((r, i) => r && typeof r === 'object' && r.frame === frames[i] && (r.ok === true || (r.ok === false && typeof r.error === 'string'))
    && (r.warnings === undefined || (Array.isArray(r.warnings) && r.warnings.every((w: unknown) => typeof w === 'string'))))
  if (!whole) throw new Error('the dev server\'s answer is not a whole check - check again')
  return (results as Result[]).map((r) => ({ frame: r.frame, ok: r.ok, ...(r.ok ? {} : { error: r.error }), warnings: r.warnings ?? [] }))
}

/** Runs the check and prints it; returns the exit code. Throws when nothing could be checked (the caller exits 2). */
export async function checkCommand(root: string, names: (string | number)[], opts: { scene?: string | number; changed?: boolean; json?: boolean }): Promise<number> {
  const named = names.map(String)   // the argv parser makes a name of digits a number
  if (opts.scene !== undefined && (named.length || opts.changed)) throw new Error(`name the frames one way: ${NAME} check [scene/frame ...] [--changed] | --scene <name>`)
  const info = readDevInfo(root)
  if (!info) throw new Error(`\`${NAME} dev\` is not running in this repo (design/.local/dev.json not found) - start it first.`)
  const say = (line: string) => { if (!opts.json) console.log(line) }
  // the frames as the files are now
  const frames = scanFrames(root).frames
  const known = new Set(frames.map((f) => f.id))
  let ids: string[], found: { ids: string[]; now: Observed } | null = null
  if (opts.scene !== undefined) {
    const scene = String(opts.scene)   // a scene named with digits only arrives as a number
    ids = frames.filter((f) => f.scene === scene).map((f) => f.id).sort()
    if (!ids.length) throw new Error(`no frames in scene "${opts.scene}"`)
  } else {
    found = opts.changed || !named.length ? changedFrames(root, frames, info.ts ?? 0) : null
    ids = [...new Set([...named, ...(found?.ids ?? [])])]
  }
  if (!ids.length) {
    // nothing to check is a look too: the next check compares with it, never with a dev server started since
    if (found) writeRecord(root, { version: 1, observed: found.now, failed: [] })
    if (opts.json) console.log(JSON.stringify({ ok: true, results: [] }, null, 2))
    else say('nothing changed since the last check')
    return 0
  }
  // a name no file has fails on its own (unknown frame); every frame the files have must be the dev server's first
  await registered(root, ids.filter((id) => known.has(id)))
  if (!opts.json && ids.length > BATCH_MAX) console.error(`checking ${ids.length} frames...`)
  const results: Result[] = []
  for (let i = 0; i < ids.length; i += BATCH_MAX) {
    const batch = await ask(root, info, ids.slice(i, i + BATCH_MAX))
    results.push(...batch)
    for (const r of batch) { say(r.ok ? `ok      ${r.frame}` : `failed  ${r.frame}: ${r.error}`); for (const w of r.warnings) say(`        warning: ${w}`) }
  }
  // what this check saw, before it ran: an edit made meanwhile is the next check's
  if (found) writeRecord(root, { version: 1, observed: found.now, failed: results.filter((r) => !r.ok).map((r) => r.frame) })
  const failed = results.filter((r) => !r.ok).length
  if (opts.json) console.log(JSON.stringify({ ok: failed === 0, results }, null, 2))
  else if (results.length > 1) say(`${results.length} frames: ${failed ? `${failed} failed - fix them and check again` : 'all ok'}`)
  return failed ? 1 : 0
}
