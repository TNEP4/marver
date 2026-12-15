/**
 * `marver app strip [always|hideUi|hover|never]` (spec 48 part D7): the Mac app's Tab strip setting, for an agent.
 *
 * No value prints the mode `~/.marver/config.json` says (MARVER_HOME honoured; absent: always). A value the file
 * already says is said so, nothing written. Any other is written only for an app that runs and takes it - its
 * `app-live.json` (`state/`, else the development build's `state-dev/`) names a live pid, is fresh and says 1.5.0 or
 * later - as Settings writes it: the key set, the file written whole (a temp renamed over it), merged again from newer
 * bytes when someone wrote in between (a conflict after three tries: nothing renamed). Then up to 2 s for that app's
 * `status.json` to report exactly the bytes written. One line; exit 0 for applied and for written but not yet
 * confirmed (the file changed again, or the app said nothing in time), 1 for every refusal and for bytes it rejected.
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

interface Status { at: number; sha: string; present: boolean; ok: boolean; problems: string[] }
function readStatus(state: string): Status | null {
  try {
    const s = JSON.parse(readFileSync(join(state, 'status.json'), 'utf8'))
    const f = s?.files?.['config.json']
    return { at: Number(s.at) || 0, sha: String(f?.sha256 ?? ''), present: f?.present === true, ok: f?.ok === true, problems: Array.isArray(f?.problems) ? f.problems.map((p: { message?: unknown }) => String(p?.message ?? '')) : [] }
  } catch { return null }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const shaOf = (s: string) => createHash('sha256').update(s).digest('hex')

type Loaded = { text: string | null; obj: Record<string, unknown> }
/** config.json as it is now: absent (ENOENT) reads as {}; any other read error, a file over the app's limit or one
 *  that is not one JSON object is a refusal (never written over) */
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
  return { text, obj: parsed as Record<string, unknown> }
}

/** The command: its one line printed, its exit code returned. */
export async function appStripCommand(mode: string | undefined, o: { home?: string; confirmMs?: number; out?: (s: string) => void; beforeRename?: () => void } = {}): Promise<number> {
  const out = o.out ?? ((s: string) => console.log(s))
  const home = o.home ?? marverHome()
  const file = join(home, 'config.json')
  const first = load(file)
  if (typeof first === 'string') { out(first); return 1 }
  const said = first.obj.tabStrip
  if (mode === undefined) {
    if (said === undefined) { out('always'); return 0 }
    if ((TAB_STRIP as readonly unknown[]).includes(said)) { out(String(said)); return 0 }
    out(`${JSON.stringify(said)} is not a mode - the app keeps its last good config.json`)
    return 1
  }
  if (!(TAB_STRIP as readonly string[]).includes(mode)) { out(`unknown mode "${mode}": use ${TAB_STRIP.join(', ')}`); return 1 }
  if (said === mode) { out(`config.json already says ${mode}`); return 0 }
  const app = liveApp(home)
  if (!app) { out('app not running: open the Marver app first'); return 1 }
  if (!atLeast(app.version, STRIP_FROM)) { out(`not applied: needs app ${STRIP_FROM} (this one is ${app.version})`); return 1 }
  const before = readStatus(app.state)?.at ?? 0
  let body = ''
  for (let tries = 0; ; tries++) {
    const cur = load(file)
    if (typeof cur === 'string') { out(cur); return 1 }
    // a writer in between set the mode already: theirs stands
    if (cur.obj.tabStrip === mode) { out(`config.json already says ${mode}`); return 0 }
    body = JSON.stringify({ $schema: './schemas/config.schema.json', ...cur.obj, tabStrip: mode }, null, 2) + '\n'
    if (Buffer.byteLength(body) > FILE_MAX) { out(`not applied: ${file} would be over ${FILE_MAX / 1024} KB with the setting: the app would not read it - make it smaller first`); return 1 }
    const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFileSync(tmp, body, { mode: 0o600, flag: 'wx' })
      o.beforeRename?.()   // tests: another writer in the gap
      // written to between the read and the rename: merged again from the newer bytes, three times at most
      const again = load(file)
      if (typeof again === 'string' || again.text !== cur.text) {
        rmSync(tmp, { force: true })
        if (typeof again === 'string') { out(again); return 1 }
        if (tries < 3) continue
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
  // the app's word on exactly the bytes written
  const sha = shaOf(body)
  const ms = o.confirmMs ?? CONFIRM_MS
  const end = Date.now() + ms
  for (;;) {
    const s = readStatus(app.state)
    if (s && s.present && s.sha === sha && s.at > before) {
      if (s.ok) { out(`applied: tab strip ${mode}`); return 0 }
      out(`not applied: the app did not take config.json - ${s.problems.join('; ') || 'see status.json'}`)
      return 1
    }
    if (Date.now() > end) { out(`written; the app has not confirmed it (within ${ms / 1000} s - ${join(app.state, 'status.json')} says what it did)`); return 0 }
    await sleep(50)
  }
}
