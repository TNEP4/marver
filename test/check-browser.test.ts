import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { createServer as httpServer } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * Spec 48 H: `npx marver check` on a real dev server - the frame that renders is ok, the one that throws and the one
 * that imports a missing module fail with their reason, the exit code says which, --json is the same answer, and
 * --changed checks what changed since the last check (before any: the git working tree's). Skips without Chrome.
 */

const PORT = 9350 + Math.floor(Math.random() * 200)
const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
let ORIGIN = `http://localhost:${PORT}`
let root = ''
let server: ChildProcess | null = null
let chrome = false
let log = ''

const put = (rel: string, body: string | object) => {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const frame = (body: string, head = '') => `${head}export const meta = { viewport: 'desktop' }\nexport default function F() {\n  ${body}\n}\n`
const check = (...args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, 'check', '--root', root, ...args], { encoding: 'utf8', timeout: 120_000, env: { ...process.env, MARVER_SHOT_INBOX_WAIT_MS: '5000' } })
  return { code: r.status, out: r.stdout, err: r.stderr }
}
const lines = (out: string) => out.trim().split('\n')

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-check-'))
  put('package.json', { name: 'check-fixture', private: true, type: 'module' })
  const repoRoot = join(import.meta.dirname, '..')
  mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
  for (const e of readdirSync(join(repoRoot, 'node_modules'))) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoRoot, 'node_modules', e), join(root, 'node_modules', e)) }
  symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
  put('.gitignore', 'node_modules\ndesign/.local\n')
  put('design/config.ts', 'export default { jam: false }\n')
  put('design/theme.css', 'body { margin: 0 }\n')
  put('src/Title.tsx', 'export function Title() { return <h1>title</h1> }\n')
  put('design/scenes/kit/good.tsx', frame('return <main>good</main>'))
  put('design/scenes/kit/titled.tsx', frame('return <main><Title /></main>', "import { Title } from '../../../src/Title.tsx'\n"))
  put('design/scenes/kit/throws.tsx', frame("const plans: any = undefined\n  return <main>{plans.map((p: string) => p)}</main>"))
  put('design/scenes/kit/missing.tsx', frame('return <main><Nope /></main>', "import { Nope } from './nope.tsx'\n"))
  put('design/scenes/more/logs.tsx', frame("useEffect(() => { console.error('Payment API answered 500') }, [])\n  return <main>logs</main>", "import { useEffect } from 'react'\n"))
  put('design/scenes/more/keys.tsx', frame("return <main>{['a', 'b'].map((x) => <p>{x}</p>)}</main>"))
  put('design/scenes/more/vite.tsx', frame("console.error('[vite] server connection lost. Polling for restart...')\n  return <main>vite</main>"))
  put('design/scenes/more/input.tsx', frame('return <main><input value="fixed" /></main>'))
  put('design/scenes/more/twice.tsx', frame("throw new Error('second')", "queueMicrotask(() => { throw new Error('first') })\n"))
  put('design/scenes/2026/plan.tsx', frame('return <main>2026</main>'))
  // an import only Vite resolves (a generated type), written before the dev server started: never a change by itself
  put('design/scenes/more/typed.tsx', frame('return <main>typed</main>', "import type { Route } from './+types/typed'\n"))
  put('design/scenes/more/probe.tsx', frame('return <main>probe</main>', "Object.defineProperty(window, '__mvFrameError', { get() { throw new Error('unreadable') } })\n"))
  // a committed canvas: only what changes after this is --changed's first answer
  execFileSync('git', ['init', '-q'], { cwd: root })
  execFileSync('git', ['add', '-A'], { cwd: root })
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'canvas'], { cwd: root })
  chrome = !!(await Browser.launch().then(async (b) => { await b?.close(); return b }))
  if (!chrome) return
  server = spawn(process.execPath, [CLI, 'dev', '--root', root, '--port', String(PORT)], { cwd: root, stdio: 'pipe', env: { ...process.env, BROWSER: 'none', CI: '1' } })
  server.stdout?.on('data', (d) => { log += d; const m = log.match(/→ (http:\/\/localhost:\d+)\//); if (m) ORIGIN = m[1] })
  server.stderr?.on('data', (d) => { log += d })
  const t0 = Date.now()
  while (Date.now() - t0 < 60_000 && !/→ http:\/\/localhost:\d+\//.test(log)) await sleep(100)
  while (Date.now() - t0 < 60_000) { if (await fetch(`${ORIGIN}/`).then((r) => r.ok, () => false)) break; await sleep(200) }
}, 120_000)

afterAll(() => {
  server?.kill()
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('npx marver check (spec 48 H)', () => {
  it('a good frame is ok; one that throws and one importing a missing module fail with their reason; exit 1', () => {
    if (!chrome) return
    const r = check('kit/good', 'kit/throws', 'kit/missing')
    expect(r.code, r.err).toBe(1)
    const [good, throws, missing, sum] = lines(r.out)
    expect(good).toBe('ok      kit/good')
    expect(throws).toMatch(/^failed {2}kit\/throws: .*Cannot read properties of undefined \(reading 'map'\)/)
    expect(missing).toMatch(/^failed {2}kit\/missing: .*Failed to resolve import "\.\/nope\.tsx"/)
    expect(sum).toBe('3 frames: 2 failed - fix them and check again')
  }, 120_000)

  it('all ok exits 0; --json is the same answer; an unknown frame fails alone', () => {
    if (!chrome) return
    const ok = check('kit/good', 'kit/titled')
    expect(ok.code, ok.err).toBe(0)
    expect(lines(ok.out)).toEqual(['ok      kit/good', 'ok      kit/titled', '2 frames: all ok'])
    const j = check('kit/good', 'kit/nothing', '--json')
    expect(j.code).toBe(1)
    const data = JSON.parse(j.out)
    expect(data.ok).toBe(false)
    expect(data.results[0]).toEqual({ frame: 'kit/good', ok: true, warnings: [] })
    expect(data.results[1]).toMatchObject({ frame: 'kit/nothing', ok: false, error: expect.stringContaining('unknown frame') })
    const scene = check('--scene', 'kit', '--json')
    expect(JSON.parse(scene.out).results.map((x: { frame: string }) => x.frame)).toEqual(['kit/good', 'kit/missing', 'kit/throws', 'kit/titled'])
  }, 120_000)

  it('inside a sandbox it cannot reach the server: the same check goes through the file inbox - same output, same exit code', async () => {
    if (!chrome) return
    const dev = join(root, 'design', '.local', 'dev.json')
    const real = readFileSync(dev, 'utf8')
    // a port nothing listens on: refused, as a sandbox's blocked network refuses it
    const closed = await new Promise<number>((r) => { const t = createServer(); t.listen(0, '127.0.0.1', () => { const p = (t.address() as { port: number }).port; t.close(() => r(p)) }) })
    writeFileSync(dev, JSON.stringify({ ...JSON.parse(real), port: closed }))
    try {
      const r = spawnSync(process.execPath, [CLI, 'check', '--root', root, 'kit/good', 'kit/missing'], { encoding: 'utf8', timeout: 120_000 })
      expect(r.status, r.stderr).toBe(1)
      expect(lines(r.stdout)[0]).toBe('ok      kit/good')
      expect(lines(r.stdout)[1]).toMatch(/^failed {2}kit\/missing: .*Failed to resolve import/)
    } finally { writeFileSync(dev, real) }
  }, 120_000)

  it('--changed (the default): what was written since dev started first, then what changed since the last check and what failed then', () => {
    if (!chrome) return
    // before any check: nothing written since dev started - kit/missing's import that never resolved, from before, is no change
    let r = check()
    expect(r.code, r.err).toBe(0)
    expect(r.out.trim()).toBe('nothing changed since the last check')
    // an edit to a component reaches the frame that imports it; the failing frames are fixed in the working tree
    put('src/Title.tsx', 'export function Title() { return <h1>title 2</h1> }\n')
    put('design/scenes/kit/missing.tsx', frame('return <main>found</main>'))
    put('design/scenes/kit/throws.tsx', frame("throw new Error('still broken')"))
    r = check()
    expect(r.code).toBe(1)
    expect(lines(r.out).slice(0, 3)).toEqual(['ok      kit/missing', 'failed  kit/throws: the frame rendered an error - still broken', 'ok      kit/titled'])
    // nothing edited since: the frame that failed is checked again, nothing else
    r = check('--changed')
    expect(lines(r.out)).toEqual(['failed  kit/throws: the frame rendered an error - still broken'])
    // fixed: checked once more, then nothing is left
    put('design/scenes/kit/throws.tsx', frame('return <main>fixed</main>'))
    r = check()
    expect(r.code).toBe(0)
    expect(lines(r.out)).toEqual(['ok      kit/throws'])
    expect(check().out.trim()).toBe('nothing changed since the last check')
  }, 180_000)

  it('only hard evidence fails a frame, the earliest of it; console.errors are warnings to read; an unreadable frame is no pass', () => {
    if (!chrome) return
    const r = check('more/logs', 'more/input', 'more/vite', 'more/twice', 'more/probe', '--json')
    expect(r.code).toBe(1)
    const [logs, input, vite, twice, probe] = JSON.parse(r.out).results
    expect(logs).toEqual({ frame: 'more/logs', ok: true, warnings: ['Payment API answered 500'] })
    // React 19's own words, its format string filled in
    expect(input).toMatchObject({ frame: 'more/input', ok: true })
    expect(input.warnings[0]).toMatch(/You provided a `value` prop to a form field without an `onChange` handler/)
    expect(input.warnings[0]).not.toContain('%s')
    expect(vite).toEqual({ frame: 'more/vite', ok: true, warnings: [] })   // Vite's echo of the dev server
    expect(twice).toMatchObject({ frame: 'more/twice', ok: false, error: 'the page threw: Error: first' })   // never the later card
    expect(probe).toMatchObject({ frame: 'more/probe', ok: false, error: 'could not read the frame once it rendered - check it again' })
    // the lines: a warning under its frame, the exit code its failures' alone
    const ok = check('more/logs')
    expect(ok.code).toBe(0)
    expect(lines(ok.out)).toEqual(['ok      more/logs', '        warning: Payment API answered 500'])
  }, 120_000)

  it('a scene named with digits is a scene, through the real command line', () => {
    if (!chrome) return
    const r = check('--scene', '2026')
    expect(r.code, r.err).toBe(0)
    expect(lines(r.out)).toEqual(['ok      2026/plan'])
  }, 60_000)

  it('a frame made a moment ago is checked, not missed: the files say what exists, the dev server is waited for', () => {
    if (!chrome) return
    put('design/scenes/more/fresh.tsx', frame('return <main>fresh</main>'))
    const r = check('more/fresh')
    expect(r.code, r.err).toBe(0)
    expect(lines(r.out)).toEqual(['ok      more/fresh'])
  }, 60_000)

  it('--changed before any check: what was written since the dev server started, and a frame whose import was deleted under it - not the rest', () => {
    if (!chrome) return
    put('src/Old.tsx', 'export function Old() { return <p>old</p> }\n')
    put('design/scenes/more/olds.tsx', frame('return <main><Old /></main>', "import { Old } from '../../../src/Old.tsx'\n"))
    // moved since, its modification time kept: a frame of its own now, so this check's
    const long = new Date(Date.now() - 86_400_000)
    utimesSync(join(root, 'design/scenes/more/keys.tsx'), long, long)
    mkdirSync(join(root, 'design/scenes/moved'), { recursive: true })
    renameSync(join(root, 'design/scenes/more/keys.tsx'), join(root, 'design/scenes/moved/keys.tsx'))
    rmSync(join(root, 'design', '.local', 'check.json'), { force: true })
    rmSync(join(root, 'src', 'Old.tsx'))
    put('design/scenes/more/today.tsx', frame('return <main>today</main>'))
    const r = check('--json')
    const data = JSON.parse(r.out)
    const frames = data.results.map((x: { frame: string }) => x.frame)
    expect(data.results.find((x: { frame: string }) => x.frame === 'more/olds')).toMatchObject({ ok: false, error: expect.stringContaining('Failed to resolve import') })
    expect(frames).toContain('more/today')
    expect(frames).toContain('moved/keys')
    // written before this dev server started, untouched since: no record says it changed, so it is not this check's
    expect(frames).not.toContain('more/input')
    expect(frames).not.toContain('more/typed')
  }, 120_000)

  it('only a check\'s whole answer counts: an older dev server\'s shots, or an answer that is no check, exit 2', async () => {
    if (!chrome) return
    const dev = join(root, 'design', '.local', 'dev.json')
    const real = readFileSync(dev, 'utf8')
    let answer = ''
    // an older dev server: it takes `check` for a shot and answers with a picture
    const old = httpServer((req, res) => { res.setHeader('content-type', 'application/json'); res.end(answer) })
    const port = await new Promise<number>((r) => old.listen(0, '127.0.0.1', () => r((old.address() as { port: number }).port)))
    writeFileSync(dev, JSON.stringify({ ...JSON.parse(real), port }))
    const run = () => new Promise<{ code: number | null; err: string }>((done) => {
      const p = spawn(process.execPath, [CLI, 'check', '--root', root, 'kit/good'])
      let err = ''
      p.stderr.on('data', (d) => { err += d })
      p.on('close', (code) => done({ code, err }))
    })
    try {
      answer = JSON.stringify({ results: [{ frame: 'kit/good', ok: true, path: 'design/.local/shots/kit--good--light.png' }] })
      let r = await run()
      expect(r.code).toBe(2)
      expect(r.err).toContain('this dev server is older than check')
      answer = JSON.stringify({ check: 1, results: [] })
      r = await run()
      expect(r.code).toBe(2)
      expect(r.err).toContain('not a whole check')
      answer = 'not json'
      expect((await run()).code).toBe(2)
    } finally { writeFileSync(dev, real); old.close() }
  }, 60_000)

  it('the API refuses what a check does not take', async () => {
    if (!chrome) return
    const { port, token } = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8'))
    for (const extra of [{ isolated: true }, { deadline: 1000 }, { scale: 2 }]) {
      const r = await fetch(`http://localhost:${port}/__mv/api/shots`, { method: 'POST', headers: { 'x-mv-work': token, 'content-type': 'application/json' }, body: JSON.stringify({ frames: ['kit/good'], check: true, ...extra }) })
      expect(r.status).toBe(400)
      expect((await r.json()).error).toBe('a check takes no isolated, deadline or scale')
    }
  }, 30_000)

  it('a crash with no message, a throw of a string, a script that is not there and a thrown Error about ResizeObserver all fail', () => {
    if (!chrome) return
    put('design/scenes/late/empty.tsx', frame('throw new Error()'))
    put('design/scenes/late/str.tsx', frame("throw 'bad input'"))
    put('design/scenes/late/page.html', '<!doctype html><html><head></head><body><h1>page</h1><script type="module" src="/design/scenes/late/gone.js"></script></body></html>\n')
    put('design/scenes/late/resize.tsx', frame('return <main>resize</main>', "setTimeout(() => { throw new Error('ResizeObserver loop limit exceeded') })\n"))
    const r = check('late/empty', 'late/str', 'late/page', 'late/resize', '--json')
    expect(r.code, r.err).toBe(1)
    const [empty, str, page, resize] = JSON.parse(r.out).results
    expect(empty).toMatchObject({ ok: false, error: 'the frame rendered an error - the frame crashed, with no message' })
    expect(str).toMatchObject({ ok: false, error: 'the frame rendered an error - bad input' })
    expect(page).toMatchObject({ ok: false, error: expect.stringMatching(/^could not load a module: \S+\/design\/scenes\/late\/gone\.js \(HTTP 404\)/) })
    expect(resize).toMatchObject({ ok: false, error: 'the page threw: Error: ResizeObserver loop limit exceeded' })
  }, 120_000)

  it('a page that never renders keeps its warnings', () => {
    if (!chrome) return
    put('design/scenes/late/blank.html', '<!doctype html><html><head><script>console.error("no content yet")</script></head><body></body></html>\n')
    const r = check('late/blank', '--json')
    expect(r.code).toBe(1)
    expect(JSON.parse(r.out).results[0]).toMatchObject({ ok: false, error: expect.stringContaining('the frame never rendered'), warnings: ['no content yet'] })
  }, 120_000)

  it('a scene named 01 is scene 01, never 1, through the real command line', () => {
    if (!chrome) return
    put('design/scenes/01/a.tsx', frame('return <main>01</main>'))
    put('design/scenes/1/b.tsx', frame('return <main>1</main>'))
    expect(lines(check('--scene', '01').out)).toEqual(['ok      01/a'])
    expect(lines(check('--scene=01').out)).toEqual(['ok      01/a'])
  }, 60_000)

  it('exit 2 when it cannot check: no dev server, or a scene that does not exist', () => {
    if (!chrome) return
    expect(check('--scene', 'nowhere').code).toBe(2)
    const away = mkdtempSync(join(tmpdir(), 'mv-check-none-'))
    try {
      const r = spawnSync(process.execPath, [CLI, 'check', 'kit/good', '--root', away], { encoding: 'utf8' })
      expect(r.status).toBe(2)
      expect(r.stderr).toContain('is not running in this repo')
    } finally { rmSync(away, { recursive: true, force: true }) }
  }, 60_000)
})
