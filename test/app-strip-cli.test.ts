import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { appStripCommand, liveApp } from '../src/cli/app.ts'

/**
 * `marver app strip` (spec 48 part D7) against a temporary MARVER_HOME: no value prints the mode; a value is written
 * only to a running app 1.5.0+ (its app-live.json in state/ or state-dev/), atomically and as Settings writes it, then
 * confirmed when that app's status.json reports exactly the bytes written - here a stand-in app that reports them.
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
function standIn(dir: string, o: { ok?: boolean; afterWrite?: () => void } = {}): () => void {
  let last = ''
  const t = setInterval(() => {
    let text = ''
    try { text = readFileSync(file(), 'utf8') } catch { return }
    const sha = createHash('sha256').update(text).digest('hex')
    if (sha === last) return
    last = sha
    status(dir, Date.now(), sha, o.ok ?? true, ['restoreTabs must be true or false'])
  }, 20)
  return () => clearInterval(t)
}

beforeEach(() => { home = mkdtempSync(join(tmpdir(), 'mv-strip-')); lines = [] })
afterEach(() => { rmSync(home, { recursive: true, force: true }) })

describe('reading', () => {
  it('no value prints the mode config.json says: always when absent, the file\'s otherwise, an invalid one said (exit 1); no app needed', async () => {
    expect(await appStripCommand(undefined, { home, out })).toBe(0)
    writeFileSync(file(), JSON.stringify({ tabStrip: 'never' }))
    expect(await appStripCommand(undefined, { home, out })).toBe(0)
    writeFileSync(file(), JSON.stringify({ tabStrip: 'typo' }))
    expect(await appStripCommand(undefined, { home, out })).toBe(1)
    expect(lines).toEqual(['always', 'never', '"typo" is not a mode - the app keeps its last good config.json'])
  })

  it('refused, never written over: a file that is not one JSON object, one that cannot be read (EACCES), one over 64 KB', async () => {
    live('state')
    writeFileSync(file(), '{ "tabStrip": ')
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(readFileSync(file(), 'utf8')).toBe('{ "tabStrip": ')
    writeFileSync(file(), JSON.stringify({ restoreTabs: false }))
    chmodSync(file(), 0o000)
    try { expect(await appStripCommand('hover', { home, out })).toBe(1) } finally { chmodSync(file(), 0o600) }
    const big = JSON.stringify({ tabStrip: 'hover', $schema: 'x'.repeat(70 * 1024) })
    writeFileSync(file(), big)
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(lines[0]).toMatch(/is not one JSON object/)
    expect(lines[1]).toMatch(/could not be read \(EACCES\) - nothing written$/)
    expect(lines[2]).toMatch(/is over 64 KB: the app does not read it - make it smaller first$/)
    expect(readFileSync(file(), 'utf8')).toBe(big)
  })
})

describe('writing', () => {
  it('an unknown mode, no app running, a stale or dead one, an app before 1.5.0 or a prerelease: refused, nothing written', async () => {
    expect(await appStripCommand('auto', { home, out })).toBe(1)
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    live('state', { at: Date.now() - 120_000 })
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    live('state', { pid: 2 ** 22 + 12345 })
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    for (const version of ['1.4.9', '1.5.0-rc.1', '1.5']) {
      live('state', { version })
      expect(await appStripCommand('hover', { home, out })).toBe(1)
    }
    expect(lines).toEqual([
      'unknown mode "auto": use always, hideUi, hover, never',
      'app not running: open the Marver app first',
      'app not running: open the Marver app first',
      'app not running: open the Marver app first',
      'not applied: needs app 1.5.0 (this one is 1.4.9)',
      'not applied: needs app 1.5.0 (this one is 1.5.0-rc.1)',
      'not applied: needs app 1.5.0 (this one is 1.5)',
    ])
    expect(existsSync(file())).toBe(false)
  })

  it('the mode the file already says: said, nothing written, no app needed; an absent key is written, even for always', async () => {
    writeFileSync(file(), JSON.stringify({ tabStrip: 'hover' }))
    expect(await appStripCommand('hover', { home, out })).toBe(0)
    expect(lines).toEqual(['config.json already says hover'])
    rmSync(file())
    live('state', { version: '1.10.0' })
    const stop = standIn('state')
    try { expect(await appStripCommand('always', { home, out })).toBe(0) } finally { stop() }
    expect(lines[1]).toBe('applied: tab strip always')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ $schema: './schemas/config.schema.json', tabStrip: 'always' })
  })

  it('written whole as Settings writes it (the other keys and their order, a $schema line), no temp left, then confirmed by the app\'s status.json', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ restoreTabs: false, $schema: './mine.json', keepPerfDays: 30, tabStrip: 'typo' }))
    const stop = standIn('state')
    try { expect(await appStripCommand('hover', { home, out })).toBe(0) } finally { stop() }
    expect(lines).toEqual(['applied: tab strip hover'])
    expect(Object.entries(JSON.parse(readFileSync(file(), 'utf8')))).toEqual([['$schema', './mine.json'], ['restoreTabs', false], ['keepPerfDays', 30], ['tabStrip', 'hover']])
    expect(readdirSync(home).filter((n) => n.endsWith('.tmp'))).toEqual([])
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

  it('the app rejects the bytes written (another key in the file): not applied, exit 1, with why', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ restoreTabs: 'yes' }))
    const stop = standIn('state', { ok: false })
    try { expect(await appStripCommand('hideUi', { home, out })).toBe(1) } finally { stop() }
    expect(lines).toEqual(['not applied: the app did not take config.json - restoreTabs must be true or false'])
  })

  it('not confirmed - no answer, an older status naming the same bytes, or the file changed again after the write: written, unconfirmed, exit 0', async () => {
    live('state')
    expect(await appStripCommand('hover', { home, out, confirmMs: 200 })).toBe(0)
    const body = readFileSync(file(), 'utf8')
    status('state', Date.now(), createHash('sha256').update(body.replace('hover', 'never')).digest('hex'))
    // the status already names the bytes about to be written, from before: not this write's confirmation
    expect(await appStripCommand('never', { home, out, confirmMs: 200 })).toBe(0)
    // someone writes again right after ours: the app reports their bytes, never ours
    // (the app's debounce: it judges only the newest bytes)
    const t = setInterval(() => {
      let x = ''
      try { x = readFileSync(file(), 'utf8') } catch { return }
      if (!x.includes('"hideUi"')) return
      const theirs = JSON.stringify({ tabStrip: 'always' })
      writeFileSync(file(), theirs)
      status('state', Date.now(), createHash('sha256').update(theirs).digest('hex'))
    }, 10)
    try { expect(await appStripCommand('hideUi', { home, out, confirmMs: 400 })).toBe(0) } finally { clearInterval(t) }
    expect(lines.map((l) => l.replace(/ \(within .*$/, ''))).toEqual(['written; the app has not confirmed it', 'written; the app has not confirmed it', 'written; the app has not confirmed it'])
  })
})

describe('another writer', () => {
  it('a write between the read and the rename is kept: merged again from the newer bytes', async () => {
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

  it('a file that keeps changing: the temp removed, a conflict said, never renamed over the newest write', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ keepPerfDays: 1 }))
    let n = 1
    const beforeRename = () => { n += 1; writeFileSync(file(), JSON.stringify({ keepPerfDays: n })) }
    expect(await appStripCommand('hover', { home, out, beforeRename })).toBe(1)
    expect(lines).toEqual([`not applied: ${file()} kept changing while it was being written - nothing written, try again`])
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ keepPerfDays: n })
    expect(readdirSync(home).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })

  it('Codex r4: a writer who set the mode in between is not rewritten: already, theirs kept', async () => {
    live('state')
    writeFileSync(file(), JSON.stringify({ keepPerfDays: 7 }))
    const theirs = JSON.stringify({ keepPerfDays: 30, tabStrip: 'hover' })
    const beforeRename = () => { writeFileSync(file(), theirs) }
    expect(await appStripCommand('hover', { home, out, beforeRename })).toBe(0)
    expect(lines).toEqual(['config.json already says hover'])
    expect(readFileSync(file(), 'utf8')).toBe(theirs)
    expect(readdirSync(home).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })
})

describe('Codex r4: the size of what would be written', () => {
  it('a file under 64 KB that the setting would push over it: refused, exit 1, nothing written, no temp', async () => {
    live('state')
    // compact under the limit; written whole with indentation and the key, it would be over
    const near = JSON.stringify({ $schema: 'x'.repeat(64 * 1024 - 40) })
    expect(Buffer.byteLength(near)).toBeLessThanOrEqual(64 * 1024)
    writeFileSync(file(), near)
    expect(await appStripCommand('hover', { home, out })).toBe(1)
    expect(lines[0]).toMatch(/would be over 64 KB with the setting/)
    expect(readFileSync(file(), 'utf8')).toBe(near)
    expect(readdirSync(home).filter((x) => x.endsWith('.tmp'))).toEqual([])
  })
})
