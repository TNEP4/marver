import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appStripCommand, liveApp } from '../src/cli/app.ts'

/**
 * `marver app strip` (spec 48 part D7) against a temporary MARVER_HOME: no value prints the mode; a value is written
 * only to a running app 1.5.0+ (its app-live.json in state/ or state-dev/), atomically and as Settings writes it, then
 * confirmed by that app's status.json - here a stand-in app that judges config.json as the real one reports it.
 */

let home = ''
let lines: string[] = []
const out = (s: string) => { lines.push(s) }
const file = () => join(home, 'config.json')
const live = (dir: 'state' | 'state-dev', o: { pid?: number; version?: string; at?: number } = {}) => {
  mkdirSync(join(home, dir), { recursive: true })
  writeFileSync(join(home, dir, 'app-live.json'), JSON.stringify({ v: 1, pid: o.pid ?? process.pid, version: o.version ?? '1.5.0', at: o.at ?? Date.now(), workspaces: [] }))
}
const status = (dir: string, at: number, sha: string, ok = true, problems: string[] = []) =>
  writeFileSync(join(home, dir, 'status.json'), JSON.stringify({ v: 1, app: '1.5.0', at, writable: true, files: { 'config.json': { present: true, ok, sha256: sha, ...(ok ? {} : { problems: problems.map((message) => ({ message })) }) } } }))

/** The app's side: each change of config.json judged (a mode it knows applies) and reported in status.json. */
function standIn(dir: string, o: { ok?: boolean } = {}): () => void {
  let last = ''
  const t = setInterval(() => {
    let text = ''
    try { text = readFileSync(file(), 'utf8') } catch { return }
    const sha = createHash('sha256').update(text).digest('hex')
    if (sha === last) return
    last = sha
    status(dir, Date.now(), sha, o.ok ?? true, ['tabStrip must be "always", "hideUi", "hover" or "never"'])
  }, 20)
  return () => clearInterval(t)
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mv-strip-')); lines = [] })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

describe('reading', () => {
  it('no value prints the mode config.json sets: always when absent, the file\'s otherwise; no app needed', async () => {
    expect(await appStripCommand(undefined, { home, out })).toBe(0)
    writeFileSync(file(), JSON.stringify({ tabStrip: 'never' }))
    expect(await appStripCommand(undefined, { home, out })).toBe(0)
    expect(lines).toEqual(['always', 'never'])
  })

  it('a config.json that is not one JSON object is said, never written over', async () => {
    writeFileSync(file(), '{ "tabStrip": ')
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(lines[0]).toMatch(/is not one JSON object/)
    expect(readFileSync(file(), 'utf8')).toBe('{ "tabStrip": ')
  })
})

describe('writing', () => {
  it('an unknown mode, no app running, a stale or dead one, an app before 1.5.0: refused, nothing written', async () => {
    expect(await appStripCommand('auto', { home, out })).toBe(1)
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    live('state', { at: Date.now() - 120_000 })
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    live('state', { pid: 2 ** 22 + 12345 })
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    live('state', { version: '1.4.0' })
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(lines).toEqual([
      'unknown mode "auto": use always, hideUi, hover, never',
      'app not running: open the Marver app first',
      'app not running: open the Marver app first',
      'app not running: open the Marver app first',
      'not applied: needs app 1.5.0 (this one is 1.4.0)',
    ])
    expect(existsSync(file())).toBe(false)
  })

  it('the mode in force already: said once the app has judged the file as it is, nothing written', async () => {
    live('state')
    status('state', Date.now(), '')   // the app's record of an absent config.json
    expect(await appStripCommand('always', { home, out })).toBe(0)
    expect(lines).toEqual(['already always'])
    expect(existsSync(file())).toBe(false)
  })

  it('written whole as Settings writes it (the other keys and their order, a $schema line), no temp left, then confirmed by the app\'s status.json', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ restoreTabs: false, $schema: './mine.json', keepPerfDays: 30 }))
    const stop = standIn('state')
    try { expect(await appStripCommand('hover', { home, out })).toBe(0) } finally { stop() }
    expect(lines).toEqual(['applied: tab strip hover'])
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ $schema: './mine.json', restoreTabs: false, keepPerfDays: 30, tabStrip: 'hover' })
    expect(Object.keys(JSON.parse(readFileSync(file(), 'utf8')))).toEqual(['$schema', 'restoreTabs', 'keepPerfDays', 'tabStrip'])
    expect(readdirSync(home).filter((n) => n.endsWith('.tmp'))).toEqual([])
    lines = []
    expect(await appStripCommand(undefined, { home, out })).toBe(0)
    expect(lines).toEqual(['hover'])
  })

  it('the development build\'s state-dev/ when no release app runs; the release app\'s state/ first', async () => {
    live('state-dev')
    expect(liveApp(home)?.state).toBe(join(home, 'state-dev'))
    const stop = standIn('state-dev')
    try { expect(await appStripCommand('never', { home, out })).toBe(0) } finally { stop() }
    expect(lines).toEqual(['applied: tab strip never'])
    live('state')
    expect(liveApp(home)?.state).toBe(join(home, 'state'))
  })

  it('a file the app did not apply, and an app that never confirms: not applied, with why', async () => {
    live('state')
    const stop = standIn('state', { ok: false })
    try { expect(await appStripCommand('hideUi', { home, out })).toBe(1) } finally { stop() }
    expect(lines[0]).toBe('not applied: config.json did not apply - tabStrip must be "always", "hideUi", "hover" or "never"')
    // an older status.json naming the same bytes does not count: only one newer than the write's start
    const body = readFileSync(file(), 'utf8').replace('hideUi', 'never')
    status('state', 1, createHash('sha256').update(body).digest('hex'))
    expect(await appStripCommand('never', { home, out, confirmMs: 300 })).toBe(1)
    expect(lines[1]).toMatch(/^not applied: the app did not confirm within 0\.3 s/)
  })
})

describe('Codex r1: never losing the person\'s file', () => {
  it('a config.json that cannot be read (EACCES) is refused, never replaced; only an absent one reads as the defaults', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ restoreTabs: false }))
    chmodSync(file(), 0o000)
    try {
      expect(await appStripCommand('hover', { home, out })).toBe(1)
      expect(await appStripCommand(undefined, { home, out })).toBe(1)
    } finally { chmodSync(file(), 0o600) }
    expect(lines.every((l) => /could not be read \(EACCES\) - nothing written/.test(l))).toBe(true)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ restoreTabs: false })
  })

  it('a write by Settings or an editor after the first read is kept: read again before the rename, merged again', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ restoreTabs: false }))
    let n = 0
    const beforeRename = () => { if (n++ === 0) writeFileSync(file(), JSON.stringify({ restoreTabs: false, keepPerfDays: 7 })) }
    const stop = standIn('state')
    try { expect(await appStripCommand('never', { home, out, beforeRename })).toBe(0) } finally { stop() }
    expect(n).toBe(2)
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ $schema: './schemas/config.schema.json', restoreTabs: false, keepPerfDays: 7, tabStrip: 'never' })
    expect(readdirSync(home).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })

  it('an invalid tabStrip is said, not read as always; "already" is never claimed for a file the app rejected; setting a mode fixes the typo', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ tabStrip: 'typo' }))
    expect(await appStripCommand(undefined, { home, out })).toBe(1)
    expect(lines[0]).toBe('"typo" is not a mode - the app keeps its last good config.json')
    // a file whose mode is "always" but which the app rejected (another key): not "already"
    const text = JSON.stringify({ tabStrip: 'always', restoreTabs: 'yes' })
    writeFileSync(file(), text)
    status('state', Date.now(), createHash('sha256').update(text).digest('hex'), false, ['restoreTabs must be true or false'])
    expect(await appStripCommand('always', { home, out })).toBe(1)
    expect(lines[1]).toBe('not applied: config.json does not apply - restoreTabs must be true or false')
    writeFileSync(file(), JSON.stringify({ tabStrip: 'typo' }))
    const stop = standIn('state')
    try { expect(await appStripCommand('always', { home, out })).toBe(0) } finally { stop() }
    expect(lines[2]).toBe('applied: tab strip always')
  })

  it('a prerelease or a malformed version is not 1.5.0 or later; 1.5.0 and 1.10.0 are', async () => {
    for (const [version, ok] of [['1.5.0-rc.1', false], ['1.5', false], ['1.4.9', false], ['1.5.0', true], ['1.10.0', true]] as const) {
      live('state', { version })
      status('state', Date.now(), '')
      lines = []
      const code = await appStripCommand('always', { home, out })
      expect([version, code, lines[0]]).toEqual([version, ok ? 0 : 1, ok ? 'already always' : `not applied: needs app 1.5.0 (this one is ${version})`])
    }
  })
})

describe('Codex r2', () => {
  it('a file that keeps changing under the write: the temp removed, a conflict said, never renamed over the newest write', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ keepPerfDays: 1 }))
    let n = 1
    const beforeRename = () => { n += 1; writeFileSync(file(), JSON.stringify({ keepPerfDays: n })) }
    expect(await appStripCommand('hover', { home, out, beforeRename, confirmMs: 300 })).toBe(1)
    expect(lines).toEqual([`not applied: ${file()} kept changing while it was being written - nothing written, try again`])
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ keepPerfDays: n })
    expect(readdirSync(home).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })

  it('a config.json over 64 KB, which the app never reads, is refused before anything: no "already", no write', async () => {
    live('state')
    const big = JSON.stringify({ tabStrip: 'always', $schema: 'x'.repeat(70 * 1024) })
    writeFileSync(file(), big)
    expect(await appStripCommand('always', { home, out })).toBe(1)
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(lines.every((l) => l.endsWith('is over 64 KB: the app does not read it - make it smaller first'))).toBe(true)
    expect(readFileSync(file(), 'utf8')).toBe(big)
  })

  it('an edit the app has not judged yet (its watcher\'s debounce): "already" waits for the app\'s word on those bytes, and says its rejection', async () => {
    live('state')
    status('state', Date.now(), 'an-older-file')
    writeFileSync(file(), JSON.stringify({ tabStrip: 'always', restoreTabs: 'yes' }))
    let stop = () => {}
    const later = setTimeout(() => { stop = standIn('state', { ok: false }) }, 300)
    try { expect(await appStripCommand('always', { home, out })).toBe(1) } finally { clearTimeout(later); stop() }
    expect(lines[0]).toMatch(/^not applied: config\.json does not apply - /)
    // never judged at all: said, not "already"
    writeFileSync(file(), JSON.stringify({ tabStrip: 'always' }))
    expect(await appStripCommand('always', { home, out, confirmMs: 200 })).toBe(1)
    expect(lines[1]).toMatch(/^not applied: the app has not judged .* as it is now within 0\.2 s/)
  })
})
