import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * Spec 48 G, on a real dev server in a real browser: a frame that fails the way a dependency rebuild leaves it (a
 * pre-bundle that is gone, two Reacts) reloads once, quietly, and renders; one that fails that way twice shows the card;
 * a genuine error shows the card at once. Each frame counts its documents on the shell (module code runs once per
 * document). Skips without Chrome.
 */

const PORT = 9550 + Math.floor(Math.random() * 200)
const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
let ORIGIN = `http://localhost:${PORT}`
let root = ''
let server: ChildProcess | null = null
let browser: Browser | null = null
let log = ''
let s = ''

const put = (rel: string, body: string | object) => {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** a frame whose `n`th document (1 = its first) throws `error` - at module level (`boot`) or while it renders */
const frame = (name: string, error: string, when: string, where: 'boot' | 'render') => `const p = window.parent as any
const n = (p.__docs ??= {})[${JSON.stringify(name)}] = (p.__docs[${JSON.stringify(name)}] ?? 0) + 1
${where === 'boot' ? `if (${when}) throw new TypeError(${JSON.stringify(error)})\n` : ''}export const meta = { viewport: 'desktop' }
export default function F() {
  ${where === 'render' ? `if (${when}) throw new TypeError(${JSON.stringify(error)})\n  ` : ''}return <main><h1>${name} renders</h1></main>
}
`
const nodeOf = (key: string) => `window.__mvStore.getState().nodes.find((n) => n.key === ${JSON.stringify(key)})`
const docs = (name: string) => browser!.eval(s, `window.__docs?.[${JSON.stringify(name)}] ?? 0`)
const reloads = (): Record<string, any>[] => {
  try { return readFileSync(join(root, 'design/.local/perf/reloads.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-heal-'))
  put('package.json', { name: 'heal-fixture', private: true, type: 'module' })
  const repoRoot = join(import.meta.dirname, '..')
  mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
  for (const e of readdirSync(join(repoRoot, 'node_modules'))) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoRoot, 'node_modules', e), join(root, 'node_modules', e)) }
  symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
  put('design/config.ts', 'export default { jam: false }\n')
  put('design/theme.css', 'body { margin: 0 }\n')
  put('design/scenes/kit/react.tsx', frame('react', "Cannot read properties of null (reading 'useContext')", 'n === 1', 'render'))
  put('design/scenes/kit/gone.tsx', frame('gone', `Failed to fetch dynamically imported module: ${ORIGIN}/node_modules/.vite-marver/deps/chunk-GONE.js?v=1a2b3c4d`, 'n === 1', 'boot'))
  put('design/scenes/kit/always.tsx', frame('always', "Cannot read properties of null (reading 'useState')", 'true', 'render'))
  put('design/scenes/kit/typo.tsx', frame('typo', 'pricing is not defined', 'true', 'render'))
  const at = (key: string, f: string, x: number) => ({ key, frame: f, x, y: 0, w: 1440, h: 900 })
  put('design/boards/main.json', { version: 1, name: 'main', auto: false, order: 0, nodes: [
    at('k-react', 'kit/react', 0), at('k-gone', 'kit/gone', 1500), at('k-always', 'kit/always', 3000), at('k-typo', 'kit/typo', 4500),
  ] })
  server = spawn(process.execPath, [CLI, 'dev', '--root', root, '--port', String(PORT)], { cwd: root, stdio: 'pipe', env: { ...process.env, BROWSER: 'none', CI: '1' } })
  server.stdout?.on('data', (d) => { log += d; const m = log.match(/→ (http:\/\/localhost:\d+)\//); if (m) ORIGIN = m[1] })
  server.stderr?.on('data', (d) => { log += d })
  const t0 = Date.now()
  while (Date.now() - t0 < 60_000 && !/→ http:\/\/localhost:\d+\//.test(log)) await sleep(100)
  while (Date.now() - t0 < 60_000) { if (await fetch(`${ORIGIN}/`).then((r) => r.ok, () => false)) break; await sleep(200) }
  browser = await Browser.launch()
  if (!browser) return
  s = await browser.tab({ width: 1400, height: 900 })
  await browser.go(s, `${ORIGIN}/#/b/main?f=kit/react,kit/gone,kit/always,kit/typo`)
  await browser.until(s, 'window.__mvStore?.getState().nodes.length === 4', 30_000)
}, 120_000)

afterAll(async () => {
  await browser?.close()
  server?.kill()
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('a frame hit by a dependency rebuild heals itself (spec 48 G)', () => {
  it('each signature reloads once, quietly, and renders', async () => {
    if (!browser) return
    for (const [key, name] of [['k-react', 'react'], ['k-gone', 'gone']]) {
      await browser.until(s, `${nodeOf(key)}?.status === 'ready'`, 30_000)
      expect(await docs(name), name).toBe(2)
      expect(await browser.eval(s, `document.querySelector('[data-node="${key}"] iframe')?.contentDocument?.body?.innerText ?? ''`)).toContain(`${name} renders`)
    }
    // the reload log names why it loaded again
    const t0 = Date.now()
    while (Date.now() - t0 < 15_000 && reloads().filter((l) => l.kind === 'ready' && l.cause === 'heal').length < 2) await sleep(200)
    expect(reloads().filter((l) => l.kind === 'ready' && l.cause === 'heal').map((l) => l.node).sort()).toEqual(['k-gone', 'k-react'])
  }, 90_000)

  it('a frame that fails that way twice shows the card; a genuine error shows it at once', async () => {
    if (!browser) return
    await browser.until(s, `${nodeOf('k-always')}?.status === 'error' && ${nodeOf('k-typo')}?.status === 'error'`, 30_000)
    await sleep(1500)   // nothing reloads them after
    expect(await docs('always')).toBe(2)
    expect(await docs('typo')).toBe(1)
    expect(await browser.eval(s, `${nodeOf('k-typo')}.error`)).toContain('pricing is not defined')
    expect(await browser.eval(s, `document.querySelector('[data-node="k-always"] .sh-card.err')?.innerText ?? ''`)).toContain('frame failed')
  }, 60_000)
})
