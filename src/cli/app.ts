/**
 * `marver app strip [always|hideUi|hover|never]` (spec 48 part D7): the Mac app's Tab strip setting, for an agent.
 *
 * No value prints the mode `~/.marver/config.json` sets (MARVER_HOME honoured). A value is written only to an app that
 * runs and takes it - its `app-live.json` (`state/`, else the development build's `state-dev/`) names a live pid, is
 * fresh and says 1.5.0 or later - as Settings writes it: config.json read again, the key set, the file written whole
 * (a temp file renamed over it). Then up to 2 s for that app's `status.json` to show the new file's sha256, judged.
 * One line: applied, not applied (and why), or app not running. Nothing else of the file changes.
 */
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { marverHome } from '../server/slots.ts'
import { pidRuns } from '../server/exclusive.ts'
import { APP_LIVE_FILE, APP_LIVE_FRESH_MS, checkAppLive, newerVersion } from '../shared/deep-link.ts'
import { TAB_STRIP, type TabStrip } from '../shared/app-api.ts'

/** The first app that takes `tabStrip`. */
export const STRIP_FROM = '1.5.0'
const CONFIRM_MS = 2000
/** The biggest settings file the app reads (app/src/shared/settings-keys.ts `FILE_MAX`): a bigger one never applies. */
export const FILE_MAX = 64 * 1024

/** `version` is `from` or later (three numbers each; a prerelease is not) */
const atLeast = (version: string, from: string): boolean => version === from || newerVersion(version, from)

/** The state folder of the app that runs now, with its version; null when none does. */
export function liveApp(home = marverHome(), now = Date.now(), alive: (pid: number) => boolean = pidRuns): { state: string; version: string } | null {
  for (const dir of ['state', 'state-dev']) {
    const state = join(home, dir)
    let f
    try { f = checkAppLive(JSON.parse(readFileSync(join(state, APP_LIVE_FILE), 'utf8'))) } catch { continue }
    if (!f || f.at > now + 5_000 || now - f.at > APP_LIVE_FRESH_MS || !alive(f.pid)) continue
    return { state, version: f.version }
  }
  return null
}

interface Status { at: number; sha: string; ok: boolean; problems: string[] }
function readStatus(state: string): Status | null {
  try {
    const s = JSON.parse(readFileSync(join(state, 'status.json'), 'utf8'))
    const f = s?.files?.['config.json']
    return { at: Number(s.at) || 0, sha: String(f?.sha256 ?? ''), ok: f?.ok === true, problems: Array.isArray(f?.problems) ? f.problems.map((p: { message?: unknown }) => String(p?.message ?? '')) : [] }
  } catch { return null }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

type Loaded = { text: string | null; obj: Record<string, unknown>; mode: TabStrip | 'absent' | { invalid: unknown } }
/** config.json as it is now: absent (ENOENT) reads as the defaults; any other read error, or a file that is not one
 *  JSON object, is a refusal (never written over) */
function load(file: string): Loaded | string {
  let text: string | null = null
  try { text = readFileSync(file, 'utf8') } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code !== 'ENOENT') return `${file} could not be read (${code ?? (err as Error).message}) - nothing written`
  }
  if (text !== null && Buffer.byteLength(text) > FILE_MAX) return `${file} is over ${FILE_MAX / 1024} KB: the app does not read it - make it smaller first`
  let parsed: unknown = {}
  if (text !== null) { try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { parsed = null } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return `${file} is not one JSON object - fix it (or change the setting in the app's Settings) first`
  const obj = parsed as Record<string, unknown>
  const mode = !Object.hasOwn(obj, 'tabStrip') ? 'absent' : (TAB_STRIP as readonly unknown[]).includes(obj.tabStrip) ? obj.tabStrip as TabStrip : { invalid: obj.tabStrip }
  return { text, obj, mode }
}
const shaOf = (s: string) => createHash('sha256').update(s).digest('hex')

/** The command: its one line printed, its exit code returned. */
export async function appStripCommand(mode: string | undefined, o: { home?: string; confirmMs?: number; out?: (s: string) => void; beforeRename?: () => void } = {}): Promise<number> {
  const out = o.out ?? ((s: string) => console.log(s))
  const home = o.home ?? marverHome()
  const file = join(home, 'config.json')
  let cur = load(file)
  if (typeof cur === 'string') { out(cur); return 1 }
  const words = (m: Loaded['mode']) => m === 'absent' ? 'always' : typeof m === 'string' ? m : `${JSON.stringify(m.invalid)} is not a mode - the app keeps its last good config.json`
  if (mode === undefined) { out(words(cur.mode)); return typeof cur.mode === 'object' ? 1 : 0 }
  if (!(TAB_STRIP as readonly string[]).includes(mode)) { out(`unknown mode "${mode}": use ${TAB_STRIP.join(', ')}`); return 1 }
  const app = liveApp(home)
  if (!app) { out('app not running: open the Marver app first'); return 1 }
  if (!atLeast(app.version, STRIP_FROM)) { out(`not applied: needs app ${STRIP_FROM} (this one is ${app.version})`); return 1 }
  const before = readStatus(app.state)
  // the file as it is now, read again just before the write: a Settings or editor write since the first read is kept
  let body = ''
  for (let tries = 0; ; tries++) {
    const now = load(file)
    if (typeof now === 'string') { out(now); return 1 }
    cur = now
    const inForce = cur.mode === 'absent' ? 'always' : cur.mode
    if (inForce === mode) {
      // "already" only once the app has judged these very bytes (an edit may be in its watcher's debounce) and took them
      const s = await judged(app.state, cur.text === null ? '' : shaOf(cur.text), 0, o.confirmMs ?? CONFIRM_MS)
      if (!s) { out(`not applied: the app has not judged ${file} as it is now within ${(o.confirmMs ?? CONFIRM_MS) / 1000} s - see ${join(app.state, 'status.json')}`); return 1 }
      if (!s.ok) { out(`not applied: config.json does not apply - ${s.problems.join('; ') || 'see status.json'}`); return 1 }
      out(`already ${mode}`)
      return 0
    }
    body = JSON.stringify({ $schema: './schemas/config.schema.json', ...cur.obj, tabStrip: mode }, null, 2) + '\n'
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' })
      o.beforeRename?.()   // tests: another writer in the gap
      // changed while the temp was written: merge again from the newer bytes (at most three times)
      const again = load(file)
      if (typeof again === 'string') { rmSync(tmp, { force: true }); out(again); return 1 }
      if (again.text !== cur.text) {
        rmSync(tmp, { force: true })
        if (tries < 3) continue
        // still changing under us: never rename over someone's newer write
        out(`not applied: ${file} kept changing while it was being written - nothing written, try again`)
        return 1
      }
      renameSync(tmp, file)
    } catch (err) {
      rmSync(tmp, { force: true })
      out(`not applied: ${file} could not be written (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`)
      return 1
    }
    break
  }
  const s = await judged(app.state, shaOf(body), before?.at ?? 0, o.confirmMs ?? CONFIRM_MS)
  if (!s) { out(`not applied: the app did not confirm within ${(o.confirmMs ?? CONFIRM_MS) / 1000} s (written to ${file}; ${join(app.state, 'status.json')} says what it did)`); return 1 }
  if (!s.ok) { out(`not applied: config.json did not apply - ${s.problems.join('; ') || 'see status.json'}`); return 1 }
  out(`applied: tab strip ${mode}`)
  return 0
}

/** The app's judgement of the bytes with this sha256, in a status.json newer than `after`; null within `ms`. */
async function judged(state: string, sha: string, after: number, ms: number): Promise<Status | null> {
  const end = Date.now() + ms
  for (;;) {
    const s = readStatus(state)
    if (s && s.sha === sha && s.at > after) return s
    if (Date.now() > end) return null
    await sleep(50)
  }
}
