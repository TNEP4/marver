import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * Spec 48 G, on a real dev server in a real browser: a frame that fails the way a dependency rebuild leaves it reloads
 * once, quietly, and renders - a pre-bundle that is gone at once, two Reacts only once the dev server has renamed its
 * pre-bundles lately; one that fails that way twice shows the card; a genuine error shows the card at once; a heal
 * spends the load's one automatic reload. Each frame counts its documents on the shell (module code runs once per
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
const frame = (name: string, error: string, when: string, where: 'boot' | 'render', after = '') => `const p = window.parent as any
const n = (p.__docs ??= {})[${JSON.stringify(name)}] = (p.__docs[${JSON.stringify(name)}] ?? 0) + 1
${where === 'boot' ? `if (${when}) throw new TypeError(${JSON.stringify(error)})\n` : ''}${after}export const meta = { viewport: 'desktop' }
export default function F() {
  ${where === 'render' ? `if (${when}) throw new TypeError(${JSON.stringify(error)})\n  ` : ''}return <main><h1>${name} renders</h1></main>
}
`
const nodeOf = (key: string) => `window.__mvStore.getState().nodes.find((n) => n.key === ${JSON.stringify(key)})`
const docs = (name: string) => browser!.eval(s, `window.__docs?.[${JSON.stringify(name)}] ?? 0`)
const reloads = (): Record<string, any>[] => {
  try { return readFileSync(join(root, 'design/.local/perf/reloads.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] }
}

// the ready watchdog's 10 s, run ten times faster: its own timer, no other (as r30-edits-reloads-browser's)
const FAST_WATCHDOG = `(() => {
  if (window.parent !== window) return
  const orig = window.setTimeout
  window.setTimeout = function (fn, ms, ...a) { if (ms === 10000 && /FrameNode/.test(new Error().stack ?? '')) ms = 1000; return orig.call(this, fn, ms, ...a) }
})()`

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-heal-'))
  put('package.json', { name: 'heal-fixture', private: true, type: 'module' })
  const repoRoot = join(import.meta.dirname, '..')
  mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
  for (const e of readdirSync(join(repoRoot, 'node_modules'))) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoRoot, 'node_modules', e), join(root, 'node_modules', e)) }
  symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
  put('design/config.ts', 'export default { jam: false }\n')
  put('tsconfig.json', { compilerOptions: { jsx: 'react-jsx' } })
  put('design/theme.css', 'body { margin: 0 }\n')
  put('design/scenes/kit/react.tsx', frame('react', "Cannot read properties of null (reading 'useContext')", 'n === 1', 'render'))
  put('design/scenes/kit/gone.tsx', frame('gone', `Failed to fetch dynamically imported module: ${ORIGIN}/node_modules/.vite-marver/deps/chunk-GONE.js?v=1a2b3c4d`, 'n === 1', 'boot'))
  put('design/scenes/kit/always.tsx', frame('always', "Cannot read properties of null (reading 'useState')", 'true', 'render'))
  put('design/scenes/kit/typo.tsx', frame('typo', 'pricing is not defined', 'true', 'render'))
  // heals once, then its next document never says ready: the watchdog must not reload it a second time
  put('design/scenes/kit/hang.tsx', frame('hang', `Failed to fetch dynamically imported module: ${ORIGIN}/node_modules/.vite-marver/deps/chunk-GONE.js?v=1`, 'n === 1', 'boot', 'await new Promise(() => {})\n'))
  put('design/scenes/kit/dep.tsx', 'export default () => <main>dep</main>\n')
  const at = (key: string, f: string, x: number) => ({ key, frame: f, x, y: 0, w: 1440, h: 900 })
  put('design/boards/main.json', { version: 1, name: 'main', auto: false, order: 0, nodes: [
    at('k-react', 'kit/react', 0), at('k-gone', 'kit/gone', 1500), at('k-always', 'kit/always', 3000), at('k-typo', 'kit/typo', 4500),
    at('k-hang', 'kit/hang', 6000), at('k-dep', 'kit/dep', 7500),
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
  await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: FAST_WATCHDOG }, s)
  await browser.go(s, `${ORIGIN}/#/b/main?f=kit/react,kit/gone,kit/always,kit/typo,kit/hang,kit/dep`)
  await browser.until(s, 'window.__mvStore?.getState().nodes.length === 6', 30_000)
}, 120_000)

afterAll(async () => {
  await browser?.close()
  server?.kill()
  if (root) rmSync(root, { recursive: true, force: true })
})

const heals = () => reloads().filter((l) => l.kind === 'ready' && l.cause === 'heal').map((l) => l.node as string)
const iframeText = (key: string) => browser!.eval(s, `document.querySelector('[data-node="${key}"] iframe')?.contentDocument?.body?.innerText ?? ''`)

describe('a frame hit by a dependency rebuild heals itself (spec 48 G)', () => {
  it('a pre-bundle that is gone: one quiet reload, and it renders', async () => {
    if (!browser) return
    await browser.until(s, `${nodeOf('k-gone')}?.status === 'ready'`, 30_000)
    expect(await docs('gone')).toBe(2)
    expect(await iframeText('k-gone')).toContain('gone renders')
    const t0 = Date.now()
    while (Date.now() - t0 < 15_000 && !heals().includes('k-gone')) await sleep(200)
    expect(heals()).toContain('k-gone')
  }, 60_000)

  it('a heal spends the load\'s one automatic reload: the watchdog never reloads the healed frame again', async () => {
    if (!browser) return
    await browser.until(s, `window.__docs?.hang === 2`, 30_000)
    await sleep(3000)   // three watchdog deadlines at the fast rate
    expect(await docs('hang')).toBe(2)
    expect(await browser.eval(s, `${nodeOf('k-hang')}.status`)).toBe('loading')
    expect(await browser.eval(s, `${nodeOf('k-hang')}.readyRetried`)).toBe(true)
  }, 60_000)

  it('two Reacts with no recent rebuild, and a genuine error: the card at once', async () => {
    if (!browser) return
    await browser.until(s, ['k-react', 'k-always', 'k-typo'].map((k) => `${nodeOf(k)}?.status === 'error'`).join(' && '), 30_000)
    await sleep(1000)
    for (const name of ['react', 'always', 'typo']) expect(await docs(name), name).toBe(1)
    expect(await browser.eval(s, `${nodeOf('k-typo')}.error`)).toContain('pricing is not defined')
    expect(await browser.eval(s, `document.querySelector('[data-node="k-react"] .sh-card.err')?.innerText ?? ''`)).toContain('frame failed')
  }, 60_000)

  it('a page-wide reload that renamed no pre-bundle (a tsconfig edit) is no rebuild: two Reacts still show the card', async () => {
    if (!browser) return
    await browser.eval(s, 'window.__mark = 1')
    put('tsconfig.json', { compilerOptions: { jsx: 'react-jsx', strict: true } })
    await browser.until(s, 'window.__mark === undefined && window.__mvStore?.getState().nodes.length === 6', 60_000)
    expect(log).toContain('changed tsconfig file detected')
    await browser.until(s, `${nodeOf('k-react')}?.status === 'error'`, 30_000)
    expect(await docs('react')).toBe(1)
    expect(await fetch(`${ORIGIN}/__mv/api/hello`).then((r) => r.json())).not.toHaveProperty('depsAgoMs')
  }, 120_000)

  it('after the dev server renames its pre-bundles: two Reacts heal once; failing twice shows the card', async () => {
    if (!browser) return
    await browser.eval(s, 'window.__mark = 1')
    // new libraries: Vite bundles its dependencies again and reloads every page (the shell's counters start over)
    put('design/scenes/kit/dep.tsx', "import { PDFDocument } from 'pdf-lib'\nimport { generateKeyBetween } from 'fractional-indexing'\nimport { create } from 'zustand'\nconsole.log(PDFDocument, generateKeyBetween, create)\nexport default () => <main>dep 2</main>\n")
    await browser.until(s, 'window.__mark === undefined && window.__mvStore?.getState().nodes.length === 6', 60_000)
    expect(await fetch(`${ORIGIN}/__mv/api/hello`).then((r) => r.json())).toMatchObject({ depsAgoMs: expect.any(Number) })
    await browser.until(s, `${nodeOf('k-react')}?.status === 'ready' && ${nodeOf('k-always')}?.status === 'error'`, 30_000)
    expect(await docs('react')).toBe(2)
    expect(await iframeText('k-react')).toContain('react renders')
    expect(await docs('always')).toBe(2)
    expect(await browser.eval(s, `document.querySelector('[data-node="k-always"] .sh-card.err')?.innerText ?? ''`)).toContain('frame failed')
  }, 120_000)
})
