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
import { APP_LIVE_FILE, APP_LIVE_FRESH_MS, checkAppLive } from '../shared/deep-link.ts'
import { TAB_STRIP, type TabStrip } from '../shared/app-api.ts'

/** The first app that takes `tabStrip`. */
export const STRIP_FROM = '1.5.0'
const CONFIRM_MS = 2000

const newer = (a: string, b: string): boolean => {
  const n = (v: string) => v.split(/[.+-]/).slice(0, 3).map((x) => Number.parseInt(x, 10) || 0)
  const [x, y] = [n(a), n(b)]
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!
  return true
}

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

/** The command: its one line printed, its exit code returned. */
export async function appStripCommand(mode: string | undefined, o: { home?: string; confirmMs?: number; out?: (s: string) => void } = {}): Promise<number> {
  const out = o.out ?? ((s: string) => console.log(s))
  const home = o.home ?? marverHome()
  const file = join(home, 'config.json')
  let text: string | undefined
  try { text = readFileSync(file, 'utf8') } catch { /* absent: the defaults */ }
  let parsed: unknown = {}
  if (text !== undefined) { try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')) } catch { parsed = null } }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { out(`${file} is not one JSON object - fix it (or change the setting in the app's Settings) first`); return 1 }
  const obj = parsed as Record<string, unknown>
  const now = (TAB_STRIP as readonly unknown[]).includes(obj.tabStrip) ? obj.tabStrip as TabStrip : 'always'
  if (mode === undefined) { out(now); return 0 }
  if (!(TAB_STRIP as readonly string[]).includes(mode)) { out(`unknown mode "${mode}": use ${TAB_STRIP.join(', ')}`); return 1 }
  const app = liveApp(home)
  if (!app) { out('app not running: open the Marver app first'); return 1 }
  if (!newer(app.version, STRIP_FROM)) { out(`not applied: needs app ${STRIP_FROM} (this one is ${app.version})`); return 1 }
  if (now === mode) { out(`already ${mode}`); return 0 }
  const before = readStatus(app.state)
  const body = JSON.stringify({ $schema: './schemas/config.schema.json', ...obj, tabStrip: mode }, null, 2) + '\n'
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try { writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' }); renameSync(tmp, file) } catch (err) {
    rmSync(tmp, { force: true })
    out(`not applied: ${file} could not be written (${(err as NodeJS.ErrnoException).code ?? (err as Error).message})`)
    return 1
  }
  const sha = createHash('sha256').update(body).digest('hex')
  const end = Date.now() + (o.confirmMs ?? CONFIRM_MS)
  for (;;) {
    const s = readStatus(app.state)
    if (s && s.sha === sha && s.at > (before?.at ?? 0)) {
      if (s.ok) { out(`applied: tab strip ${mode}`); return 0 }
      out(`not applied: config.json did not apply - ${s.problems.join('; ') || 'see status.json'}`)
      return 1
    }
    if (Date.now() > end) { out(`not applied: the app did not confirm within ${(o.confirmMs ?? CONFIRM_MS) / 1000} s (written to ${file}; ${join(app.state, 'status.json')} says what it did)`); return 1 }
    await sleep(50)
  }
}
