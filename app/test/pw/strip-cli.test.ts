/**
 * `marver app strip` (spec 48 part D7) end to end: the package's real command line against the dev build running -
 * the app's own app-live.json found, config.json written as Settings writes it, and the app's status.json confirming
 * the bytes - and the app applying the mode it was told. Needs the package built (`dist/cli.mjs` at the repo root).
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWindow, type WindowRun } from '../harness/window.ts'

const CLI = join(import.meta.dirname, '..', '..', '..', 'dist', 'cli.mjs')
let w: WindowRun
beforeAll(async () => { if (existsSync(CLI)) w = await launchWindow('pw', { extraEnv: { MARVER_APP_FAKE_TRUST: '0' } }) })
afterAll(async () => { await w?.close() })

const strip = (...args: string[]) => spawnSync(process.execPath, [CLI, 'app', 'strip', ...args], { encoding: 'utf8', timeout: 20_000, env: { ...process.env, MARVER_HOME: w.env.home } })
const applied = async () => (await w.run.call<{ strip?: string }>('menu')).strip

describe('marver app strip, against the running app', () => {
  it('sets each mode and the app takes it; no value says the mode; the mode it already has writes nothing', async (ctx) => {
    if (!w) return ctx.skip('the package is not built')
    expect(strip().stdout.trim()).toBe('always')
    for (const m of ['hover', 'never', 'hideUi', 'always']) {
      const r = strip(m)
      expect(r.status, r.stderr + r.stdout).toBe(0)
      expect(r.stdout.trim()).toBe(`applied: tab strip ${m}`)
      expect(await applied()).toBe(m)
    }
    const again = strip('always')
    expect(again.status).toBe(0)
    expect(again.stdout.trim()).not.toContain('applied')
    expect(strip('sideways').status).toBe(1)
    expect(await applied()).toBe('always')
  }, 60_000)
})
