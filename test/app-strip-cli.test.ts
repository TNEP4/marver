import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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

  it('the mode in force already: said, nothing written', async () => {
    live('state')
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
