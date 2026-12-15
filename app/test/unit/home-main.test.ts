/**
 * Home's main side (src/main/home.ts; spec 28 A2.7, A2.12, A2.14 #5, #24, v1.13 r2 #6): recent.json, the first-launch
 * marker, home:action and link:open - in node with Electron mocked.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { LinkEntry, RecentEntry } from '../../src/main/home.ts'

const fx = vi.hoisted(() => ({ opened: [] as string[], copied: [] as string[] }))
vi.mock('electron', () => ({
  app: { getVersion: () => '0.1.0', getName: () => 'Marver Dev', getPath: () => '/nowhere', commandLine: { hasSwitch: () => false }, isReady: () => true },
  nativeTheme: { themeSource: 'system' },
  shell: { openPath: async (p: string) => { fx.opened.push(p); return '' } },
  clipboard: { writeText: (t: string) => { fx.copied.push(t) } },
}))

type Home = typeof import('../../src/main/home.ts')
type Cfg = typeof import('../../src/main/config.ts')
let h: Home
let cfg: Cfg
let base: string
let home: string
let repos: string

const WS = (n: number) => n.toString(16).padStart(16, '0')
const entry = (n: number, over: Partial<RecentEntry> = {}): RecentEntry => ({
  workspace: WS(n), root: join(repos, `repo${n}`), name: `Canvas ${n}`, origin: `http://[::1]:${4900 + n}`, lastSeen: 1000 + n, ...over,
})

beforeEach(async () => {
  vi.resetModules()
  process.env.MARVER_APP_TEMP_DIRS = ''   // these fixtures live in the temp folder Recently here hides (spec 31 E1)
  base = realpathSync(mkdtempSync(join(tmpdir(), 'mvapp-home-')))
  home = join(base, 'home')
  repos = join(base, 'repos')
  mkdirSync(repos)
  process.env.MARVER_HOME = home
  cfg = await import('../../src/main/config.ts')
  h = await import('../../src/main/home.ts')
  fx.opened.length = 0
  fx.copied.length = 0
})
afterEach(() => { vi.useRealTimers(); rmSync(base, { recursive: true, force: true }); delete process.env.MARVER_HOME; delete process.env.MARVER_APP_TEMP_DIRS })

const boot = () => { cfg.ensureHome({ version: '0.1.0', dev: true }); cfg.loadFiles(); h.startHome() }
const recentFile = () => join(home, 'state-dev', 'recent.json')

describe('checkEntry and checkRecent', () => {
  it('an entry: refuses a bad workspace, a relative root, an origin with a path or credentials, a bad port or time', () => {
    expect(h.checkEntry(entry(1))).toBe(true)
    expect(h.checkEntry(entry(1, { port: 5298 }))).toBe(true)
    for (const bad of [
      entry(1, { workspace: '../../etc' }), entry(1, { workspace: 'ABCDEF0123456789' }), entry(1, { root: 'repos/x' }),
      entry(1, { root: '/a\0b' }), entry(1, { root: `/${'a'.repeat(4096)}` }), entry(1, { origin: 'http://[::1]:4901/x' }),
      entry(1, { origin: 'http://u:p@[::1]:4901' }), entry(1, { name: '' }), entry(1, { port: 0 }), entry(1, { port: Number.NaN }),
      entry(1, { port: 70000 }), entry(1, { port: 4.5 }), entry(1, { lastSeen: Number.NaN }), entry(1, { lastSeen: '1' as never }),
    ]) expect(h.checkEntry(bad), JSON.stringify(bad)).toBe(false)
  })

  it('the file: only its envelope - entries are judged one by one, so one bad entry costs only itself', () => {
    expect(h.checkRecent({ v: 1, canvases: [entry(1), { workspace: 'bad' }] })).toBe(true)
    expect(h.checkRecent({ v: 1, canvases: Array.from({ length: 21 }, (_, i) => entry(i + 1)) })).toBe(true)
    for (const bad of [{ v: 2, canvases: [] }, { v: 1 }, { v: 1, canvases: {} }, [], null]) expect(h.checkRecent(bad), JSON.stringify(bad)).toBe(false)
  })
})

describe('Recently here', () => {
  it('newest first, one per workspace, at most 20 - the oldest dropped', () => {
    const list = Array.from({ length: 21 }, (_, i) => entry(i + 1))
    const t = h.tidyRecent([...list, entry(3, { lastSeen: 1 })])
    expect(t).toHaveLength(20)
    expect(t[0].workspace).toBe(WS(21))
    expect(t.map((e) => e.workspace)).not.toContain(WS(1))
    expect(t.find((e) => e.workspace === WS(3))!.lastSeen).toBe(1003)
  })

  it('a running canvas is never listed; the folder with ~, the id main\'s, a hue by workspace', () => {
    const v = h.recentViewsOf([entry(1, { root: '/Users/nic/tms broker' }), entry(2)], [WS(2)], '/Users/nic')
    expect(v).toEqual([{ id: `r_${WS(1)}`, name: 'Canvas 1', folder: '~/tms broker', lastSeen: 1001, hue: expect.any(Number) }])
    expect(v[0].id).toMatch(/^[A-Za-z0-9_-]{1,32}$/)   // the bridge's id pattern
  })

  it('at launch: a cut-short recent.json goes aside and Recently here is empty; the next verify writes a fresh one', async () => {
    cfg.ensureHome({ version: '0.1.0', dev: true })
    writeFileSync(recentFile(), '{"v":1,"canvases":[{"works')
    cfg.loadFiles()
    h.startHome()
    expect(h.recentViews([])).toEqual([])
    expect(readFileSync(`${recentFile()}.bad`, 'utf8')).toBe('{"v":1,"canvases":[{"works')
    mkdirSync(join(repos, 'repo1'))
    h.noteVerified({ ws: WS(1), root: join(repos, 'repo1'), name: 'One', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    await new Promise((r) => setTimeout(r, 1100))
    expect(JSON.parse(readFileSync(recentFile(), 'utf8')).canvases).toEqual([expect.objectContaining({ workspace: WS(1), name: 'One' })])
  })

  it('at launch: a bad entry is dropped alone - the others stay, and the file is written again without it', async () => {
    cfg.ensureHome({ version: '0.1.0', dev: true })
    mkdirSync(join(repos, 'repo1'))
    mkdirSync(join(repos, 'repo2'))
    writeFileSync(recentFile(), JSON.stringify({ v: 1, canvases: [entry(1), { ...entry(2), port: null }, entry(3, { root: 'relative' }), entry(2)] }))
    cfg.loadFiles()
    h.startHome()
    expect(h.recentViews([]).map((v) => v.name)).toEqual(['Canvas 2', 'Canvas 1'])
    expect(existsSync(`${recentFile()}.bad`)).toBe(false)
    await new Promise((r) => setTimeout(r, 1100))
    expect(JSON.parse(readFileSync(recentFile(), 'utf8')).canvases.map((e: RecentEntry) => e.workspace)).toEqual([WS(2), WS(1)])
  })

  it('a verified canvas launch would refuse is never recorded: a NaN port cannot empty Recently here after a restart', async () => {
    boot()
    mkdirSync(join(repos, 'a'))
    h.noteVerified({ ws: WS(1), root: join(repos, 'a'), name: 'Good', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    h.noteVerified({ ws: WS(2), root: join(repos, 'a'), name: 'NaN port', origin: 'http://127.0.0.1:5298', slot: null, port: Number.NaN })
    h.noteVerified({ ws: WS(3), root: `/${'a'.repeat(5000)}`, name: 'Long root', origin: 'http://[::1]:4903', slot: 3, port: 4903 })
    h.noteVerified({ ws: WS(4), root: '/a\0b', name: 'NUL', origin: 'http://[::1]:4904', slot: 4, port: 4904 })
    h.noteVerified(null as never)
    expect(h.recentEntries().map((e) => e.name)).toEqual(['Good'])
    h.flushRecent([])
    vi.resetModules()
    cfg = await import('../../src/main/config.ts')
    h = await import('../../src/main/home.ts')
    boot()
    expect(h.recentViews([]).map((v) => v.name)).toEqual(['Good'])
  })

  it('at launch: an entry whose folder is gone is dropped', () => {
    cfg.ensureHome({ version: '0.1.0', dev: true })
    mkdirSync(join(repos, 'repo2'))
    writeFileSync(recentFile(), JSON.stringify({ v: 1, canvases: [entry(1), entry(2)] }))
    cfg.loadFiles()
    h.startHome()
    expect(h.recentViews([]).map((v) => v.name)).toEqual(['Canvas 2'])
  })

  it('a port of its own is kept for --port; a slot canvas keeps none; noteGone stamps the time', () => {
    boot()
    mkdirSync(join(repos, 'a'))
    h.noteVerified({ ws: WS(5), root: join(repos, 'a'), name: 'A', origin: 'http://127.0.0.1:5298', slot: null, port: 5298 })
    h.noteVerified({ ws: WS(6), root: join(repos, 'a'), name: 'B', origin: 'http://[::1]:4806', slot: 2, port: 4806 })
    const es = h.recentEntries()
    expect(es.find((e) => e.workspace === WS(5))!.port).toBe(5298)
    expect(es.find((e) => e.workspace === WS(6))).not.toHaveProperty('port')
    const before = es.find((e) => e.workspace === WS(5))!.lastSeen
    h.noteGone(WS(5))
    expect(h.recentEntries().find((e) => e.workspace === WS(5))!.lastSeen).toBeGreaterThanOrEqual(before)
  })

  it('refuses a verified record that would name a file badly', () => {
    boot()
    h.noteVerified({ ws: '../x', root: '/tmp', name: 'x', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    h.noteVerified({ ws: WS(1), root: 'relative', name: 'x', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    expect(h.recentEntries()).toEqual([])
  })

  it('the quit flush writes at once, running canvases stamped now', () => {
    boot()
    mkdirSync(join(repos, 'a'))
    h.noteVerified({ ws: WS(7), root: join(repos, 'a'), name: 'A', origin: 'http://[::1]:4807', slot: 3, port: 4807 })
    const t = Date.now()
    h.flushRecent([WS(7)])
    const f = JSON.parse(readFileSync(recentFile(), 'utf8'))
    expect(f.canvases[0].lastSeen).toBeGreaterThanOrEqual(t)
  })
})

describe('Shared canvases: state/shared.json (A4.6 #47)', () => {
  const sharedFile = () => join(home, 'state-dev', 'shared.json')
  const link = (n: number, o: Partial<{ url: string; host: string; lastSeen: number }> = {}) => ({ url: `https://c${n}.example.com/#/b/main`, host: `c${n}.example.com`, lastSeen: 1000 + n, ...o })

  it('a link: an https place a tab could hold - never a sign-in route, a loopback host, credentials, or a host not its own', () => {
    expect(h.checkSharedLink(link(1))).toBe(true)
    expect(h.checkSharedLink(link(1, { url: 'https://pilot.example.com:8443/', host: 'pilot.example.com:8443' }))).toBe(true)
    for (const bad of [
      link(1, { url: 'https://c1.example.com/__mv/id/finish#code=secret' }), link(1, { url: 'https://c1.example.com/__mv/id/start' }),
      link(1, { url: 'https://localhost/', host: 'localhost' }), link(1, { url: 'https://127.0.0.1/', host: '127.0.0.1' }),
      link(1, { url: 'http://c1.example.com/' }), link(1, { url: 'https://u:p@c1.example.com/' }), link(1, { host: 'other.example.com' }),
      link(1, { url: 'https://C1.example.com/#/b/main' }), link(1, { lastSeen: Number.NaN }), { url: 'https://c1.example.com/', host: 'c1.example.com' }, null,
    ]) expect(h.checkSharedLink(bad), JSON.stringify(bad)).toBe(false)
    expect(h.checkSharedFile({ v: 1, links: [link(1), 'x'] })).toBe(true)
    for (const bad of [{ v: 2, links: [] }, { v: 1 }, { v: 1, links: {} }, null]) expect(h.checkSharedFile(bad)).toBe(false)
  })

  it('newest first, one per origin, at most 12; each commit\'s place noted, its origin\'s older link replaced', () => {
    boot()
    for (let i = 1; i <= 14; i++) h.noteShared({ url: `https://c${i}.example.com/`, host: `c${i}.example.com` })
    expect(h.sharedLinks().map((l) => l.host)).toEqual(Array.from({ length: 12 }, (_, i) => `c${14 - i}.example.com`))
    h.noteShared({ url: 'https://c5.example.com/#/b/later', host: 'c5.example.com' })
    expect(h.sharedLinks()[0]).toMatchObject({ url: 'https://c5.example.com/#/b/later', host: 'c5.example.com' })
    expect(h.sharedLinks().filter((l) => l.host === 'c5.example.com')).toHaveLength(1)
    // what a tab would never hold is never kept
    h.noteShared({ url: 'https://c5.example.com/__mv/id/finish#code=secret', host: 'c5.example.com' })
    h.noteShared({ url: 'https://localhost/', host: 'localhost' })
    expect(h.sharedLinks()[0]!.url).toBe('https://c5.example.com/#/b/later')
    expect(h.sharedLinks()).toHaveLength(12)
  })

  it('flushed at quit and read back at launch; a bad link dropped alone, a bad file set aside', async () => {
    boot()
    h.noteShared({ url: 'https://pilot.example.com/#/b/plans', host: 'pilot.example.com' })
    h.flushShared()
    const f = JSON.parse(readFileSync(sharedFile(), 'utf8'))
    expect(f).toMatchObject({ v: 1, links: [{ url: 'https://pilot.example.com/#/b/plans', host: 'pilot.example.com' }] })
    writeFileSync(sharedFile(), JSON.stringify({ v: 1, links: [...f.links, link(2, { url: 'https://c2.example.com/__mv/id/start' }), link(3)] }))
    vi.resetModules()
    cfg = await import('../../src/main/config.ts')
    h = await import('../../src/main/home.ts')
    boot()
    expect(h.sharedLinks().map((l) => l.host)).toEqual(['pilot.example.com', 'c3.example.com'])
    writeFileSync(sharedFile(), '{"v":1,')
    vi.resetModules()
    cfg = await import('../../src/main/config.ts')
    h = await import('../../src/main/home.ts')
    boot()
    expect(h.sharedLinks()).toEqual([])
    expect(existsSync(`${sharedFile()}.bad`)).toBe(true)
  })

  it('Home gets them on `shared` at its app:ready and at once when the list changes; a link seen again, once a debounce later - never a stale "Opened 3 days ago"', async () => {
    vi.useFakeTimers({ now: 1_000_000 })
    boot()
    const sent: { ch: string; p: unknown }[] = []
    let ready = (_c: { kind: string }) => {}
    h.mountPages({ handle: () => {}, onReady: (fn: typeof ready) => { ready = fn; return () => {} }, send: (_t: string, ch: string, p: unknown) => { sent.push({ ch, p }); return true } } as never, {
      running: () => [], onRunningChange: () => () => {}, homeExcluded: () => [], onHomeExcludedChange: () => () => {}, setFilesPill: () => {},
      linkPorts: { byPort: () => undefined, open: async () => ({ ok: true }), openRemote: async () => ({ ok: true }), deep: () => 'bad' },
    })
    ready({ kind: 'home' })
    const pushes = () => sent.filter((x) => x.ch === 'shared').map((x) => x.p as { url: string; lastSeen: number }[])
    expect(pushes()).toEqual([[]])
    h.noteShared({ url: 'https://pilot.example.com/', host: 'pilot.example.com' })
    expect(pushes()).toHaveLength(2)
    expect(pushes().at(-1)).toEqual([expect.objectContaining({ url: 'https://pilot.example.com/', host: 'pilot.example.com', lastSeen: 1_000_000 })])
    // the same link again 3 days later, a few commits in a row: one push, a debounce later, with the new time
    await vi.advanceTimersByTimeAsync(3 * 86_400_000)
    for (let i = 0; i < 3; i++) h.noteShared({ url: 'https://pilot.example.com/', host: 'pilot.example.com' })
    expect(pushes()).toHaveLength(2)
    await vi.advanceTimersByTimeAsync(1000)
    expect(pushes()).toHaveLength(3)
    expect(pushes().at(-1)![0]!.lastSeen).toBe(h.sharedLinks()[0]!.lastSeen)
    expect(h.sharedLinks()[0]!.lastSeen).toBe(1_000_000 + 3 * 86_400_000)
    await vi.advanceTimersByTimeAsync(5000)
    expect(pushes()).toHaveLength(3)
    // another link: at once, the one waiting folded into it
    h.noteShared({ url: 'https://pilot.example.com/', host: 'pilot.example.com' })
    h.noteShared({ url: 'https://tide.example.com/', host: 'tide.example.com' })
    expect(pushes()).toHaveLength(4)
    await vi.advanceTimersByTimeAsync(5000)
    expect(pushes()).toHaveLength(4)
  })
})

describe('first launch', () => {
  it('welcome until state/launched exists; written once Home has shown; the welcome stays for the run', async () => {
    boot()
    expect(h.homeInfo()).toEqual({ welcome: true, writable: true })
    h.noteHomeShown()
    h.noteHomeShown()
    await new Promise((r) => setTimeout(r, 50))
    const marker = join(home, 'state-dev', 'launched')
    expect(JSON.parse(readFileSync(marker, 'utf8'))).toMatchObject({ v: 1, app: '0.1.0' })
    expect(h.homeInfo().welcome).toBe(true)
    vi.resetModules()
    cfg = await import('../../src/main/config.ts')
    h = await import('../../src/main/home.ts')
    boot()
    expect(h.homeInfo().welcome).toBe(false)
  })

  it('running/ and prefer/ made by marver dev do not end the welcome (F2)', () => {
    mkdirSync(join(home, 'running'), { recursive: true })
    mkdirSync(join(home, 'prefer'), { recursive: true })
    boot()
    expect(h.homeInfo().welcome).toBe(true)
  })

  it('an unwritable home: no marker, and it says so', () => {
    mkdirSync(home, { mode: 0o500 })
    boot()
    expect(h.homeInfo()).toEqual({ welcome: true, writable: false })
    h.noteHomeShown()
    expect(existsSync(join(home, 'state-dev', 'launched'))).toBe(false)
    rmSync(home, { recursive: true, force: true })
  })
})

describe('home:action', () => {
  it('copies main\'s own fixed commands by id', async () => {
    boot()
    for (const id of ['dev', 'init', 'update'] as const) expect(await h.homeAction({ action: 'copy', id })).toEqual({ ok: true })
    expect(fx.copied).toEqual(['npx marver dev', 'npm i -D @marver-design/marver && npx marver init', 'npm i -D @marver-design/marver@latest'])
  })

  it('copy-start: the recorded root, quoted whole, with --port for a port of its own', async () => {
    boot()
    mkdirSync(join(repos, "it's here"))
    h.noteVerified({ ws: WS(1), root: join(repos, "it's here"), name: 'A', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    h.noteVerified({ ws: WS(2), root: join(repos, "it's here"), name: 'B', origin: 'http://127.0.0.1:5298', slot: null, port: 5298 })
    expect(await h.homeAction({ action: 'copy-start', id: `r_${WS(1)}` })).toEqual({ ok: true })
    expect(await h.homeAction({ action: 'copy-start', id: `r_${WS(2)}` })).toEqual({ ok: true })
    const q = join(repos, "it'\\''s here")
    expect(fx.copied).toEqual([`cd '${q}' && npx marver dev`, `cd '${q}' && npx marver dev --port 5298`])
  })

  it('refuses what it does not hold: a recent id it has not, a command text, another action', async () => {
    boot()
    for (const a of [
      { action: 'copy-start', id: `r_${WS(9)}` }, { action: 'copy-start', id: `r:${WS(1)}` }, { action: 'copy', id: 'rm -rf ~' }, { action: 'copy', id: 'toString' },
      { action: 'run', id: 'dev' }, null, 'copy',
    ]) expect((await h.homeAction(a)).ok, JSON.stringify(a)).toBe(false)
    // spec 32 D8.1: a card main does not hold answers `missing` (the funnel fails it so)
    expect(await h.homeAction({ action: 'copy-start', id: `r_${WS(9)}` })).toEqual({ ok: false, why: 'missing' })
    expect(fx.copied).toEqual([])
  })

  it('show-files opens the folder', async () => {
    boot()
    expect(await h.homeAction({ action: 'show-files' })).toEqual({ ok: true })
    expect(fx.opened).toEqual([home])
  })
})

describe('link:open', () => {
  const ready: LinkEntry = { state: 'ready', origin: 'http://[::1]:4806', port: 4806, ws: WS(1), name: 'TMS broker' }
  /** the https links handed to `openRemote` by the last run */
  let remote: string[] = []
  const run = (url: unknown, entries: LinkEntry[], answer: { ok: true } | { ok: false; why: 'refused' } = { ok: true }) => {
    const opened: { url: string | null; rest: string }[] = []
    remote = []
    return h.openLink({ url }, {
      byPort: (p) => entries.find((e) => e.port === p),
      open: async (_e, u, rest) => { opened.push({ url: u, rest }); return answer },
      openRemote: async (u) => { remote.push(u); return answer },
      deep: () => 'bad',
    }).then((a) => ({ a, opened }))
  }

  it('rebuilds a local link on the entry\'s bound origin, whatever host it wrote', async () => {
    const r = await run('http://127.0.0.1:4806/#/b/flow?f=x', [ready])
    expect(r).toEqual({ a: { ok: true }, opened: [{ url: 'http://[::1]:4806/#/b/flow?f=x', rest: '/#/b/flow?f=x' }] })
  })

  it('a port no canvas holds opens nothing; gone or closing counts as nothing', async () => {
    expect(await run('http://localhost:4807/', [ready])).toEqual({ a: { ok: false, why: 'nothing' }, opened: [] })
    expect(await run('http://localhost:4806/', [{ ...ready, state: 'closing' }])).toEqual({ a: { ok: false, why: 'nothing' }, opened: [] })
  })

  it('a starting canvas gets the path to load at ready (A2.14 #24)', async () => {
    expect(await run('localhost:4806/#/b/x', [{ ...ready, state: 'starting', origin: null }])).toEqual({ a: { ok: true }, opened: [{ url: null, rest: '/#/b/x' }] })
  })

  it('an https link goes to its remote tab, its answer passed through - never `later` (A4.6 #39); credentials, other hosts, 2 KB and non-strings are bad', async () => {
    expect(await run('https://pilot.example.com/b?x=1#/b/flow', [ready])).toEqual({ a: { ok: true }, opened: [] })
    expect(remote).toEqual(['https://pilot.example.com/b?x=1#/b/flow'])
    expect((await run('https://pilot.example.com/', [ready], { ok: false, why: 'refused' })).a).toEqual({ ok: false, why: 'refused' })
    for (const u of ['http://example.com/', 'http://u:p@localhost:4806/', `http://localhost:4806/#${'a'.repeat(2048)}`, 42, null]) {
      expect((await run(u, [ready])), String(u).slice(0, 40)).toEqual({ a: { ok: false, why: 'bad' }, opened: [] })
      expect(remote).toEqual([])
    }
  })

  it('only the canvas\'s own page: another document on its port is bad, never handed to the tabs (A2.14 #11)', async () => {
    for (const u of ['http://localhost:4806/design/frames/x.html', 'http://localhost:4806/api/x', 'http://localhost:4806//evil.com/']) {
      expect(await run(u, [ready]), u).toEqual({ a: { ok: false, why: 'bad' }, opened: [] })
    }
    expect(await run('http://localhost:4806/design/x.html', [{ ...ready, state: 'starting', origin: null }])).toEqual({ a: { ok: false, why: 'bad' }, opened: [] })
    expect((await run('http://localhost:4806/index.html?n=1#/b/x', [ready])).opened).toEqual([{ url: 'http://[::1]:4806/index.html?n=1#/b/x', rest: '/index.html?n=1#/b/x' }])
  })

  it('passes the guard\'s refusal through', async () => {
    expect((await run('http://localhost:4806/?n=1', [ready], { ok: false, why: 'refused' })).a).toEqual({ ok: false, why: 'refused' })
  })
})

describe('mountPages (ports.ts): the pages\' channels, mounted once at ready', () => {
  interface Sent { target: string; ch: string; p: unknown }
  function fakeBridge() {
    const handlers = new Map<string, (ctx: { kind: string }, p: unknown) => unknown>()
    const ready = new Set<(ctx: { kind: string }) => void>()
    const sent: Sent[] = []
    return {
      handlers, sent,
      bridge: {
        handle(ch: string, fn: (ctx: { kind: string }, p: unknown) => unknown) { handlers.set(ch, fn) },
        onReady(fn: (ctx: { kind: string }) => void) { ready.add(fn); return () => ready.delete(fn) },
        send(target: string, ch: string, p: unknown) { sent.push({ target, ch, p }); return true },
      },
      ready(kind: string) { for (const fn of ready) fn({ kind }) },
      /** an invoke as the real bridge answers it: the handler's return value, awaited */
      invoke: async (ch: string, p?: unknown) => await handlers.get(ch)!({ kind: 'home' }, p),
    }
  }

  it('mounts home:action, link:open, settings:get, settings:set (the invokes) and settings:reveal; answers each', async () => {
    boot()
    mkdirSync(join(repos, 'a'))
    h.noteVerified({ ws: WS(1), root: join(repos, 'a'), name: 'A', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    const f = fakeBridge()
    const pills: unknown[] = []
    const { INVOKES, CH } = await import('../../src/shared/channels.ts')
    h.mountPages(f.bridge as never, {
      running: () => [], onRunningChange: () => () => {}, homeExcluded: () => [], onHomeExcludedChange: () => () => {}, setFilesPill: (p) => pills.push(p),
      linkPorts: { byPort: (port) => (port === 4901 ? { state: 'ready', origin: 'http://[::1]:4901', port, ws: WS(1), name: 'A' } : undefined), open: async () => ({ ok: true }), openRemote: async () => ({ ok: true }), deep: () => 'bad' },
    })
    expect([...f.handlers.keys()].sort()).toEqual([...INVOKES, CH.settingsReveal].sort())
    expect(await f.invoke(CH.homeAction, { action: 'copy-start', id: `r_${WS(1)}` })).toEqual({ ok: true })
    expect(await f.invoke(CH.linkOpen, { url: 'http://localhost:4901/#/b/x' })).toEqual({ ok: true })
    expect(await f.invoke(CH.linkOpen, { url: 'http://localhost:4902/' })).toEqual({ ok: false, why: 'nothing' })
    expect(await f.invoke(CH.settingsGet)).toMatchObject({ dir: home, shown: ['config.restoreTabs', 'config.unloadUnderPressure', 'config.recorder', 'config.keepPerfDays', 'config.notifications', 'config.dockBadge', 'config.autoUpdate', 'config.tabStrip', 'theme.mode'], update: { show: 'idle', checkedAt: null, token: null } })
    expect(await f.invoke(CH.settingsSet, { file: 'config', key: 'restoreTabs', value: false })).toEqual({ ok: true })
    await f.invoke(CH.settingsReveal)
    expect(fx.opened).toEqual([home])
    expect(pills).toEqual([null])   // the files pill at once
  })

  it('pushes home:info and recent at Home\'s app:ready and on each change; status to Settings', async () => {
    boot()
    let running: string[] = []
    let runningChanged = () => {}
    const f = fakeBridge()
    const off = h.mountPages(f.bridge as never, {
      running: () => running, onRunningChange: (fn) => { runningChanged = fn; return () => {} }, homeExcluded: () => running, onHomeExcludedChange: () => () => {}, setFilesPill: () => {},
      linkPorts: { byPort: () => undefined, open: async () => ({ ok: true }), openRemote: async () => ({ ok: true }), deep: () => 'bad' },
    })
    f.ready('home')
    expect(f.sent.map((s) => s.ch)).toEqual(['home:info', 'recent', 'shared'])
    expect(f.sent[0].p).toEqual({ welcome: true, writable: true })
    mkdirSync(join(repos, 'a'))
    h.noteVerified({ ws: WS(1), root: join(repos, 'a'), name: 'A', origin: 'http://[::1]:4901', slot: 1, port: 4901 })
    expect(f.sent.at(-1)).toMatchObject({ target: 'home', ch: 'recent', p: [expect.objectContaining({ name: 'A' })] })
    running = [WS(1)]
    runningChanged()
    expect(f.sent.at(-1)).toEqual({ target: 'home', ch: 'recent', p: [] })   // running now: not recent
    f.sent.length = 0
    f.ready('settings')
    expect(f.sent).toEqual([{ target: 'settings', ch: 'status', p: expect.objectContaining({ v: 1 }) }])
    writeFileSync(join(home, 'config.json'), '[]')
    await cfg.reread()
    expect(f.sent.at(-1)).toMatchObject({ target: 'settings', ch: 'status' })
    off()
  })

  it('home.ts and config.ts export the contract objects (held by the typecheck: satisfies HomePorts, FilesPorts)', () => {
    expect(Object.keys(h.homePorts).sort()).toContain('mountPages')
    expect(Object.keys(cfg.filesPorts).sort()).toEqual(expect.arrayContaining(['readTabsFile', 'tabsWriter', 'onPill', 'onStatus']))
  })
})
