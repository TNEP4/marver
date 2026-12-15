import { afterEach, describe, expect, it, vi } from 'vitest'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { checkCommand, STEP_NAMES, type Answer, type DriveState, type Step } from '../src/shared/drive.ts'
import { cleanOrigin, createDrive, decideOrigin, listOrigins, originRights, type DriveClient } from '../src/server/drive.ts'
import { commandOf, doneLine, driveCommand, driveHelp, refusedLine } from '../src/cli/drive.ts'

/**
 * Agent drive (spec 47), package 1 without a server: the one validator, the way to one page and back over a stand-in for
 * Vite's socket, the origins on file, and the CLI's words as steps and lines. The real socket, HTTP and CLI are in
 * drive-dev.test.ts.
 */
const command = (steps: unknown, more: object = {}) => ({ marver: 'drive', v: 1, id: 'c1', steps, ...more })
const check = (...steps: unknown[]) => checkCommand(command(steps))
const error = (raw: unknown) => { const r = checkCommand(raw); return r.ok ? null : r.error }

describe('checkCommand', () => {
  it('takes each step of the spec as it is', () => {
    const steps: Step[] = [
      { do: 'open', board: 'main', scene: 'deck' }, { do: 'open', frame: 'deck/01' }, { do: 'open', node: 'deck/01@390' },
      { do: 'zoom', to: 'all' }, { do: 'zoom', to: 0.1 }, { do: 'zoom', to: 4 }, { do: 'zoom', on: 'Price', frame: 'deck/01' },
      { do: 'pan', y: -0.8 }, { do: 'play' }, { do: 'play', frame: 'deck/01', board: 'main', as: 'slides', device: 'mobile', theme: 'dark' },
      { do: 'next' }, { do: 'back' }, { do: 'exit' }, { do: 'go', n: 6 }, { do: 'go', label: '6b' }, { do: 'go', frame: 'deck/06' },
      { do: 'prepare', frame: 'deck/07' }, { do: 'scroll', to: 'bottom' }, { do: 'scroll', to: { name: 'Buy', nth: 2 } }, { do: 'scroll', by: -1, in: 'List' },
      { do: 'click', on: 'Buy' }, { do: 'type', on: 'Email', text: '', enter: true }, { do: 'spotlight', on: { name: 'price', nth: 1 }, node: 'n1' },
      { do: 'spotlight', off: true }, { do: 'ui', all: false, sidebar: true }, { do: 'reset' }, { do: 'state' }, { do: 'elements', find: 'pr' },
    ]
    for (const s of steps) expect(check(s), JSON.stringify(s)).toEqual({ ok: true, command: command([s]) })
    expect(new Set(steps.map((s) => s.do))).toEqual(new Set(STEP_NAMES))
  })

  it('drops what it does not know, and keeps if, motion and timeout', () => {
    expect(checkCommand(command([{ do: 'next', fast: 1 }], { page: '#a', x: 1, if: { page: 'p', place: 3, y: 1 }, motion: 'none', timeout: 500 })))
      .toEqual({ ok: true, command: command([{ do: 'next' }], { if: { page: 'p', place: 3 }, motion: 'none', timeout: 500 }) })
  })

  it('spec 48: keeps settle: true; anything else for it is refused', () => {
    expect(checkCommand(command([{ do: 'next' }], { settle: true }))).toEqual({ ok: true, command: command([{ do: 'next' }], { settle: true }) })
    for (const settle of [false, 'yes', 1]) expect(error(command([{ do: 'next' }], { settle })), String(settle)).toMatchObject({ code: 'bad', message: '"settle" takes true, or nothing' })
  })

  it('spec 48 Part F: scroll takes an align; `by` is in screens, from -3 to 3, and says so', () => {
    for (const align of ['nearest', 'center', 'top']) expect(check({ do: 'scroll', to: 'figure 2', align })).toEqual({ ok: true, command: command([{ do: 'scroll', to: 'figure 2', align }]) })
    expect(error(command([{ do: 'scroll', to: 'x', align: 'middle' }]))).toMatchObject({ code: 'bad', message: 'scroll: "align" takes nearest, center, top' })
    for (const by of [3, -3, 0.25]) expect(check({ do: 'scroll', by }).ok).toBe(true)
    for (const by of [3.5, 25, -40, '1']) expect(error(command([{ do: 'scroll', by }])), String(by)).toEqual({ code: 'bad', step: 0, message: 'scroll: "by" is in screens: 0.25 is a quarter screen down, -1 a screen up' })
  })

  it('an unknown step lists the steps, and says which one it was', () => {
    for (const name of ['jump', 'constructor', '__proto__'])
      expect(error(command([{ do: 'next' }, { do: name }]))).toEqual({ code: 'unknown-step', step: 1, message: expect.stringContaining('the steps: open, zoom') })
  })

  it('refuses every other shape, with its step', () => {
    const bad: unknown[] = [
      { do: 'open' }, { do: 'open', board: '' }, { do: 'open', board: 7 }, { do: 'open', frame: 'x'.repeat(201) }, { do: 'open', frame: 'a\nb' },
      { do: 'zoom' }, { do: 'zoom', to: 5 }, { do: 'zoom', to: 0 }, { do: 'zoom', to: NaN }, { do: 'zoom', to: 'Price' }, { do: 'zoom', to: 'all', on: 'x' },
      { do: 'pan' }, { do: 'pan', y: Infinity }, { do: 'play', as: 'deck' }, { do: 'go' }, { do: 'go', n: 0 }, { do: 'go', n: 1.5 }, { do: 'go', n: '6' }, { do: 'go', n: 1, label: '1' },
      { do: 'prepare' }, { do: 'scroll' }, { do: 'scroll', to: 'top', by: 1 }, { do: 'click' }, { do: 'click', on: { name: 'Buy' } }, { do: 'click', on: { name: 'Buy', nth: 0 } },
      { do: 'type', on: 'Email' }, { do: 'type', on: 'Email', text: 'x'.repeat(10_001) }, { do: 'type', on: 'Email', text: '', enter: 1 },
      { do: 'spotlight' }, { do: 'spotlight', off: false }, { do: 'ui' }, { do: 'ui', all: 'no' }, 'next', null, {},
    ]
    for (const s of bad) expect(error(command([{ do: 'next' }, s])), JSON.stringify(s)).toEqual({ code: 'bad', step: 1, message: expect.any(String) })
  })

  it('1 to 12 steps; a read alone; prepare beside others', () => {
    const next = { do: 'next' }
    expect(error(command([]))?.code).toBe('bad')
    expect(error(command(Array(13).fill(next)))?.code).toBe('bad')
    expect(check(...Array(12).fill(next)).ok).toBe(true)
    expect(check({ do: 'prepare', frame: 'a/b' }, next).ok).toBe(true)
    expect(error(command([next, { do: 'state' }]))).toMatchObject({ code: 'bad', step: 1 })
  })

  it('refuses a command off its own shape, and gives its id back when it has one', () => {
    for (const raw of [null, [], 'x', command([{ do: 'next' }], { v: 2 }), command([{ do: 'next' }], { marver: 'x' }), command([{ do: 'next' }], { id: '' }), command([{ do: 'next' }], { timeout: 50 }), command([{ do: 'next' }], { timeout: 12_001 }), command([{ do: 'next' }], { motion: 'slow' }), command([{ do: 'next' }], { if: { place: 1 } })])
      expect(error(raw), JSON.stringify(raw)).toMatchObject({ code: 'bad' })
    expect(checkCommand(command([]))).toMatchObject({ ok: false, id: 'c1' })
    expect(checkCommand({})).not.toHaveProperty('id')
  })
})

// ---- the pages -----------------------------------------------------------------------------------

const STATE: DriveState = {
  page: 'p', place: 1, input: 0, board: 'deck', mode: 'slides', frame: 'deck/06-price', title: 'Price', slide: { n: 6, of: 11, label: '6' }, selected: [], visible: [],
  zoom: 1, device: 'slide', spotlight: null, ui: { all: true, sidebar: true, toolbar: true, pins: true, notes: true, folders: true }, over: null, held: null, hand: null, view: { w: 1280, h: 720, top: 0, height: 720 },
}
const done = (id = 'c1', more: object = {}) => ({ marver: 'answer' as const, v: 1 as const, id, ok: true as const, done: 1, ms: 140, visible: true, state: STATE, ...more })

/** Vite's socket server, as drive uses it; a page is one client and what it was sent. */
function socket() {
  const heard = new Map<string, Set<(data: any, client: DriveClient) => void>>()
  const ws = {
    on: (e: string, fn: any) => { heard.set(e, (heard.get(e) ?? new Set()).add(fn)) },
    off: (e: string, fn: any) => { heard.get(e)?.delete(fn) },
  }
  const page = (label?: string, visible = true) => {
    const got: { event: string; data: any }[] = []
    const client: DriveClient = { send: (event, data) => { got.push({ event, data }) } }
    const say = (event: string, data?: unknown) => { for (const fn of heard.get(event) ?? []) fn(data, client) }
    if (label !== undefined) say('sh:drive-hello', { label, visible })
    const last = (event: string) => got.filter((g) => g.event === event).at(-1)?.data
    return { say, last, id: () => last('sh:drive-page').id as string, close: () => say('vite:client:disconnect'), commands: () => got.filter((g) => g.event === 'sh:drive').length }
  }
  return { ws, page }
}
const drives = (graceMs?: number) => { const s = socket(); return { ...s, drive: createDrive(s.ws, { link: () => 'http://localhost:1/', graceMs }) } }
const next = (more: object = {}) => command([{ do: 'next' }], more)
const code = (a: Answer) => (a.ok ? 'ok' : a.error.code)

describe('the pages of a canvas', () => {
  it('one socket gets the command and only it can answer, once', async () => {
    const { drive, page } = drives()
    const a = page('browser'), b = page('room', false)
    const run = drive.run(next())
    const sent = a.last('sh:drive')
    expect(sent).toEqual({ req: expect.any(String), by: expect.any(Number), command: next(), hands: true })
    // the moment nobody waits for it any more: the command's own timeout from now, 12 s by default
    expect(Math.abs(sent.by - Date.now() - 12_000)).toBeLessThan(500)
    expect(b.commands()).toBe(0)
    b.say('sh:drive-answer', { req: sent.req, answer: done('c1', { ms: 1 }) })
    a.say('sh:drive-answer', { req: sent.req, answer: done() })
    a.say('sh:drive-answer', { req: sent.req, answer: done('c1', { ms: 2 }) })
    expect(await run).toEqual(done())
  })

  it('keeps a page\'s id through its changes, and forgets it when its socket closes', () => {
    const { drive, page } = drives()
    const a = page('  #my\nroom '), id = a.id()
    a.say('sh:drive-hello', { label: 42, visible: false })
    expect(drive.pages()).toEqual([{ id, label: 'browser', visible: false }])
    const b = page('my room')
    a.close()
    expect(drive.pages()).toEqual([{ id: b.id(), label: 'my room', visible: true }])
  })

  it('which page: none, the only one, the only one in sight, else the question', async () => {
    const { drive, page } = drives(0)
    const none = await drive.run(next())
    expect(none).toMatchObject({ ok: false, id: 'c1', done: 0, error: { code: 'no-page', message: expect.stringContaining('http://localhost:1/') } })
    const a = page('browser', false)
    void drive.run(next()); expect(a.commands()).toBe(1)
    const b = page('room')
    void drive.run(next()); expect(b.commands()).toBe(1)
    const c = page('room')
    const which = await drive.run(next())
    expect(which).toMatchObject({ error: { code: 'which-page', options: [{ name: `#${a.id()}`, text: 'browser, in the background' }, { name: `#${b.id()}`, text: 'room, visible' }, { name: `#${c.id()}`, text: 'room, visible' }] } })
    expect([a, b, c].map((p) => p.commands())).toEqual([1, 1, 0])
  })

  it('a label or an id picks; a shared label asks, even when one is in sight; a gone one says so', async () => {
    const { drive, page } = drives()
    const a = page('room'), b = page('room', false), c = page('app', false)
    void drive.run(next({ page: 'app' })); expect(c.commands()).toBe(1)
    void drive.run(next({ page: `#${b.id()}` })); expect(b.commands()).toBe(1)
    const shared = await drive.run(next({ page: 'room' }))
    expect(!shared.ok && shared.error.options?.map((o) => o.name)).toEqual([`#${a.id()}`, `#${b.id()}`])
    expect(await drive.run(next({ page: '#nope' }))).toMatchObject({ error: { code: 'no-page', options: [{}, {}, {}] } })
    expect(code(await drive.run(next({ page: 7 })))).toBe('bad')
  })

  it('a page that closes ends its own command, and no other', async () => {
    const { drive, page } = drives()
    const a = page('a'), b = page('b')
    const one = drive.run(next({ page: 'a' })), two = drive.run(next({ page: 'b', id: 'c2' }))
    a.close()
    expect(code(await one)).toBe('no-page')
    b.say('sh:drive-answer', { req: b.last('sh:drive').req, answer: done('c2') })
    expect(code(await two)).toBe('ok')
  })

  it('a silent page is a timeout, an answer that is none is failed, a bad command reaches no page, and stop ends all', async () => {
    const { drive, page } = drives(0)
    const a = page('a')
    expect(code(await drive.run(next({ timeout: 100 })))).toBe('timeout')
    for (const answer of [undefined, null, 'ok', done('other')]) {
      const run = drive.run(next())
      a.say('sh:drive-answer', { req: a.last('sh:drive').req, answer })
      expect(code(await run)).toBe('failed')
    }
    const n = a.commands()
    expect(await drive.run(command([{ do: 'fly' }]))).toMatchObject({ id: 'c1', error: { code: 'unknown-step' } })
    expect(a.commands()).toBe(n)
    const run = drive.run(next())
    drive.stop()
    expect(code(await run)).toBe('no-page')
    a.say('sh:drive-hello', { label: 'a', visible: true })
    expect(drive.pages()).toEqual([])
  })
})

// ---- the origins -----------------------------------------------------------------------------------

describe('the origins that may drive', () => {
  const was = process.env.MARVER_HOME
  const dirs: string[] = []
  const home = () => { const d = mkdtempSync(join(tmpdir(), 'mv-drive-')); dirs.push(d); return process.env.MARVER_HOME = join(d, 'home') }
  const file = () => join(process.env.MARVER_HOME!, 'drive.json'), timedFile = () => join(process.env.MARVER_HOME!, 'drive-timed.json')
  afterEach(() => { process.env.MARVER_HOME = was; for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }) })
  const ROOM = 'http://localhost:7010'
  const no = { allowed: false, hands: false }

  it('nothing until the owner says so; the exact origin alone; hands apart', async () => {
    home()
    expect(originRights(ROOM)).toEqual(no)
    await decideOrigin(ROOM, 'allow')
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: false })
    await decideOrigin(ROOM, 'allow', { hands: true })
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: true })
    for (const o of ['http://localhost:7011', 'https://localhost:7010', `${ROOM}/`, 'http://127.0.0.1:7010', 'null', null, undefined, {}, 'constructor']) expect(originRights(o), String(o)).toEqual(no)
  })

  it('a no stays until --again', async () => {
    home()
    await decideOrigin(ROOM, 'allow', { hands: true })
    await decideOrigin(ROOM, 'disallow')
    expect(await decideOrigin(ROOM, 'allow', { hands: true })).toBe('refused-before')
    expect(originRights(ROOM)).toEqual(no)
    expect(listOrigins()).toEqual([{ origin: ROOM, ...no }])
    expect(await decideOrigin(ROOM, 'allow', { again: true })).toBe('done')
    expect(await decideOrigin(ROOM, 'allow')).toBe('done')
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: false })
  })

  it('a file that cannot be read whole allows nobody, and is not written over', async () => {
    home()
    await decideOrigin(ROOM, 'allow')
    const good = JSON.parse(readFileSync(file(), 'utf8'))
    for (const text of ['{', '[]', '{}', JSON.stringify({ ...good, v: 2 }), JSON.stringify({ v: 1, origins: { ...good.origins, '*': { allow: true, hands: true } } })]) {
      writeFileSync(file(), text)
      expect(originRights(ROOM), text).toEqual(no)
      await expect(decideOrigin('http://localhost:1', 'allow')).rejects.toThrow(/cannot be read/)
      expect(readFileSync(file(), 'utf8')).toBe(text)
    }
  })

  it('only an http(s) origin is one', () => {
    expect(cleanOrigin('http://localhost:7010/')).toBe(ROOM)
    expect(cleanOrigin('https://room.example')).toBe('https://room.example')
    for (const o of ['null', 'file:///x', 'localhost:7010', 'http://localhost:7010/room', 'http://u@localhost', 'http://*.x.com', 'app://x', '', 7]) expect(cleanOrigin(o), String(o)).toBeNull()
  })

  it('edits at once, from this process and others, all land', async () => {
    const h = home()
    const others = [0, 1, 2].map((i) => new Promise<number | null>((r) => {
      const src = `const m = await import(${JSON.stringify(resolve('src/server/drive.ts'))}); for (let n = 0; n < 5; n++) await m.decideOrigin('http://localhost:' + (${8000 + i * 10} + n), 'allow')`
      spawn(process.execPath, ['--experimental-strip-types', '--no-warnings', '--input-type=module', '-e', src], { stdio: ['ignore', 'ignore', 'inherit'], env: { ...process.env, MARVER_HOME: h } }).once('exit', r)
    }))
    await Promise.all([...Array(10).keys()].map((n) => decideOrigin(`http://localhost:${9000 + n}`, 'allow')))
    expect(await Promise.all(others)).toEqual([0, 0, 0])
    expect(listOrigins()).toHaveLength(25)
    expect(existsSync(`${file()}.lock`)).toBe(false)
  }, 30_000)

  it('a grant for a while ends by itself, leaves nothing behind, and is no grant at all to a canvas on 0.47.0', async () => {
    home()
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.parse('2026-12-12T10:00:00Z'))
      const until = Date.now() + 3600_000
      await decideOrigin(ROOM, 'allow', { hands: true, until })
      expect(originRights(ROOM)).toEqual({ allowed: true, hands: true, until })
      // what 0.47.0 reads holds nothing for it: it is in a file of its own
      expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ v: 1, origins: {} })
      expect(JSON.parse(readFileSync(timedFile(), 'utf8'))).toEqual({ v: 1, origins: { [ROOM]: { hands: true, until } } })
      vi.setSystemTime(until)
      expect(originRights(ROOM)).toEqual(no)
      expect(listOrigins()).toEqual([])
      // ended, it is no decision: a later allow needs no --again, and the next write drops it
      await decideOrigin('http://localhost:1', 'allow')
      expect(JSON.parse(readFileSync(timedFile(), 'utf8'))).toEqual({ v: 1, origins: {} })
      expect(await decideOrigin(ROOM, 'allow')).toBe('done')
    } finally { vi.useRealTimers() }
  })

  it('a no stays through a grant for a while, unless --again; the last word replaces the one before', async () => {
    home()
    const until = Date.now() + 60_000
    await decideOrigin(ROOM, 'disallow')
    expect(await decideOrigin(ROOM, 'allow', { until })).toBe('refused-before')
    expect(originRights(ROOM)).toEqual(no)
    expect(await decideOrigin(ROOM, 'allow', { until, again: true })).toBe('done')
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: false, until })
    await decideOrigin(ROOM, 'allow', { hands: true })
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: true })
    await decideOrigin(ROOM, 'allow', { until })
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: false, until })
    await decideOrigin(ROOM, 'disallow')
    expect(listOrigins()).toEqual([{ origin: ROOM, ...no }])
  })

  it('forget takes an origin off the file, a no included, and records nothing', async () => {
    home()
    await decideOrigin(ROOM, 'disallow')
    await decideOrigin('http://localhost:2', 'allow', { until: Date.now() + 60_000 })
    await decideOrigin(ROOM, 'forget')
    await decideOrigin('http://localhost:2', 'forget')
    expect(JSON.parse(readFileSync(file(), 'utf8'))).toEqual({ v: 1, origins: {} })
    expect(JSON.parse(readFileSync(timedFile(), 'utf8'))).toEqual({ v: 1, origins: {} })
    expect(await decideOrigin(ROOM, 'allow')).toBe('done')
  })

  it('a 0.47.0 allow, which writes drive.json whole, leaves every grant for a while as it was', async () => {
    home()
    const until = Date.now() + 60_000
    await decideOrigin(ROOM, 'allow', { until })
    // 0.47.0's writer: {v, origins}, read and written whole
    const old = JSON.parse(readFileSync(file(), 'utf8'))
    writeFileSync(file(), JSON.stringify({ v: 1, origins: { ...old.origins, 'http://localhost:2': { allow: true, hands: false } } }))
    expect(originRights(ROOM)).toEqual({ allowed: true, hands: false, until })
    expect(originRights('http://localhost:2')).toEqual({ allowed: true, hands: false })
  })

  it('a file of grants for a while that cannot be read whole allows nobody, and is not written over', async () => {
    home()
    await decideOrigin(ROOM, 'allow')
    for (const text of ['{', JSON.stringify({ v: 1, origins: [] }), JSON.stringify({ v: 1, origins: { [ROOM]: { hands: true } } }), JSON.stringify({ v: 1, origins: { '*': { hands: true, until: Date.now() + 1000 } } })]) {
      writeFileSync(timedFile(), text)
      expect(originRights(ROOM), text).toEqual(no)
      await expect(decideOrigin('http://localhost:1', 'allow')).rejects.toThrow(/cannot be read/)
      expect(readFileSync(timedFile(), 'utf8')).toBe(text)
    }
  })

  it('the CLI: --for, how long each has left, forget - one line each', async () => {
    home()
    const lines: string[] = [], errs: string[] = []
    const log = vi.spyOn(console, 'log').mockImplementation((l) => { lines.push(String(l)) }), err = vi.spyOn(console, 'error').mockImplementation((l) => { errs.push(String(l)) })
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(Date.parse('2026-12-12T10:00:00Z'))
      const say = (...argv: string[]) => driveCommand('/nowhere', argv)
      expect(await say('allow', ROOM, '--for', '12h')).toBe(0)
      expect(await say('allow', 'http://localhost:2', '--hands', '--for', '7d')).toBe(0)
      expect(await say('allow', 'http://localhost:3')).toBe(0)
      expect(await say('allow', 'http://localhost:4', '--for', '1499m')).toBe(0)
      expect(await say('forget', 'http://localhost:4')).toBe(0)
      vi.setSystemTime(Date.now() + 61 * 60_000)
      expect(await say('allowed')).toBe(0)
      expect(lines).toEqual([
        `${ROOM}: may move and point (--hands adds click and type), on every canvas of this Mac, for the next 12h`,
        'http://localhost:2: may move, point, click and type, on every canvas of this Mac, for the next 7d',
        'http://localhost:3: may move and point (--hands adds click and type), on every canvas of this Mac',
        'http://localhost:4: may move and point (--hands adds click and type), on every canvas of this Mac, for the next 1d 59m',
        'http://localhost:4: forgotten - it may do nothing until it is allowed again',
        `http://localhost:3: may move and point (--hands adds click and type)\n${ROOM}: may move and point (--hands adds click and type), 10h 59m left\nhttp://localhost:2: may move, point, click and type, 6d 22h 59m left`,
      ])
      lines.length = 0
      expect(await say('disallow', ROOM)).toBe(0)
      expect(await say('allow', ROOM, '--for', '30m')).toBe(1)
      expect(errs.at(-1)).toContain(`next: npx marver drive allow ${ROOM} --for 30m --again`)
      expect(await say('forget', ROOM)).toBe(0)
      expect(lines.at(-1)).toBe(`${ROOM}: forgotten - it may do nothing until it is allowed again`)
      expect(await say('allow', ROOM, '--for', '30m')).toBe(0)
      for (const bad of ['31d', '0m', '12', '1w', '1.5h']) {
        expect(await say('allow', ROOM, '--for', bad), bad).toBe(1)
        expect(errs.at(-1)).toContain('--for takes a time from 1m to 30d')
      }
      expect(await say('disallow', ROOM, '--for', '1h')).toBe(1)
      expect(errs.at(-1)).toContain('disallow takes no --for')
    } finally { vi.useRealTimers(); log.mockRestore(); err.mockRestore() }
  })

  it('a page asks for its origin and gets the answer of now', async () => {
    home()
    const { page } = drives()
    const p = page('room')
    p.say('sh:drive-origin', { origin: ROOM, ask: 1 })
    expect(p.last('sh:drive-origin')).toEqual({ origin: ROOM, ask: 1, ...no })
    await decideOrigin(ROOM, 'allow')
    p.say('sh:drive-origin', { origin: ROOM, ask: 2 })
    expect(p.last('sh:drive-origin')).toEqual({ origin: ROOM, ask: 2, allowed: true, hands: false })
  })
})

// ---- the CLI's words ------------------------------------------------------------------------------

describe('marver drive, as steps and lines', () => {
  const stepsOf = async (...argv: string[]) => {
    const { body } = await commandOf('/nowhere', argv)
    const r = checkCommand(body)
    if (!r.ok) throw new Error(r.error.message)
    return r.command.steps
  }
  it('each command of the spec is its step', async () => {
    const said: [string[], object][] = [
      [['state'], { do: 'state' }], [['elements'], { do: 'elements' }], [['elements', 'buy', 'now'], { do: 'elements', find: 'buy now' }],
      [['zoom', 'all'], { do: 'zoom', to: 'all' }], [['zoom', '1'], { do: 'zoom', to: 1 }], [['zoom', 'Price', '--frame', 'deck/06'], { do: 'zoom', on: 'Price', frame: 'deck/06' }],
      [['pan', '--down', '0.8'], { do: 'pan', y: 0.8 }], [['pan', '--up', '0.8', '--right', '1'], { do: 'pan', x: 1, y: -0.8 }],
      [['play'], { do: 'play' }], [['play', 'design/scenes/deck/06.tsx', '--as', 'slides', '--device', 'mobile', '--theme', 'dark'], { do: 'play', frame: 'deck/06', as: 'slides', device: 'mobile', theme: 'dark' }], [['play', 'pitch'], { do: 'play', board: 'pitch' }],
      [['next'], { do: 'next' }], [['back'], { do: 'back' }], [['exit'], { do: 'exit' }], [['reset'], { do: 'reset' }],
      [['go', '6'], { do: 'go', n: 6 }], [['go', '6b'], { do: 'go', label: '6b' }], [['go', 'deck/06'], { do: 'go', frame: 'deck/06' }],
      [['scroll', 'Pricing'], { do: 'scroll', to: 'Pricing' }], [['scroll', 'top'], { do: 'scroll', to: 'top' }], [['scroll', '--up', '1', '--in', 'List'], { do: 'scroll', by: -1, in: 'List' }],
      [['click', 'Buy', '--nth', '2'], { do: 'click', on: { name: 'Buy', nth: 2 } }], [['type', 'Email', 'a@b.co', '--enter'], { do: 'type', on: 'Email', text: 'a@b.co', enter: true }],
      [['spotlight', 'price'], { do: 'spotlight', on: 'price' }], [['spotlight', '--off'], { do: 'spotlight', off: true }],
      [['ui', '--hide', 'all', '--show', 'sidebar,pins'], { do: 'ui', all: false, sidebar: true, pins: true }],
    ]
    for (const [argv, step] of said) expect(await stepsOf(...argv), argv.join(' ')).toEqual([step])
  })

  it('run takes a list, one step, or a command\'s own fields', async () => {
    expect(await stepsOf('run', '[{"do":"go","n":6},{"do":"spotlight","on":"price"}]')).toHaveLength(2)
    expect(await stepsOf('run', '{"do":"next"}')).toEqual([{ do: 'next' }])
    expect((await commandOf('/nowhere', ['run', '{"steps":[{"do":"next"}],"motion":"none","id":"mine","v":7}', '--page', 'room'])).body).toEqual({ marver: 'drive', v: 1, id: expect.any(String), steps: [{ do: 'next' }], motion: 'none', page: 'room' })
  })

  it('--settle, on a move in play and on run', async () => {
    for (const argv of [['next'], ['back'], ['go', '6'], ['play', 'deck/06'], ['run', '{"do":"next"}']]) expect((await commandOf('/nowhere', [...argv, '--settle'])).body, argv.join(' ')).toMatchObject({ settle: true })
    expect((await commandOf('/nowhere', ['next'])).body).not.toHaveProperty('settle')
    await expect(commandOf('/nowhere', ['zoom', 'all', '--settle'])).rejects.toThrow(/zoom takes no --settle/)
    expect(doneLine(done('c1', { settled: true }), 'next')).toBe('slide 6 of 11 - deck/06-price, still, 140 ms')
    expect(doneLine(done('c1', { settled: false }), 'next')).toBe('slide 6 of 11 - deck/06-price, still moving when it answered, 140 ms')
    expect(driveHelp()).toContain('--settle (play, next, back, go, run)')
  })

  it('spec 48 Part F: --align; what the viewer sees, in the state and the elements', async () => {
    expect(await stepsOf('scroll', 'figure 2', '--align', 'nearest')).toEqual([{ do: 'scroll', to: 'figure 2', align: 'nearest' }])
    await expect(stepsOf('scroll', '--down', '25')).rejects.toThrow('"by" is in screens: 0.25 is a quarter screen down, -1 a screen up')
    expect(doneLine(done('c1', { state: { ...STATE, view: { w: 390, h: 844, top: 400, height: 2400 } } }), 'state')).toContain('showing 400-1244 of 2400 px')
    expect(doneLine(done('c1'), 'state')).not.toContain('showing')
    expect(doneLine(done('c1', { elements: [{ name: 'figure 2', by: 'figure', role: 'img', text: '', onScreen: true, seen: 'part', box: { x: 0, y: 700, w: 300, h: 300 } }] }), 'elements'))
      .toBe('1 to name on deck/06-price:\n  "figure 2"  img (partly on screen)')
  })

  it('says what is wrong with the words, before anything is sent', async () => {
    for (const [argv, why] of [[['click'], /name the element/], [['next', '--frame', 'x'], /next takes no --frame/], [['ui', '--hide', 'menu'], /takes all, sidebar/], [['pan', '--down', 'far'], /--down takes a number/],
      [['type', 'Email'], /then its text/], [['run', 'next'], /run takes JSON/], [['go', '--fast'], /Unknown option '--fast'/]] as [string[], RegExp][]) await expect(commandOf('/nowhere', argv), argv.join(' ')).rejects.toThrow(why)
  })

  it('one line: the place, and only what matters beside it', () => {
    expect(doneLine(done(), 'go')).toBe('slide 6 of 11 - deck/06-price, 140 ms')
    expect(doneLine(done('c1', { edge: true, visible: false, state: { ...STATE, spotlight: 'price' } }), 'next'))
      .toBe('slide 6 of 11 - deck/06-price, nothing further that way, pointing at "price", 140 ms, this page is in the background: the person does not see it yet')
    const canvas: DriveState = { ...STATE, mode: 'canvas', board: 'main', slide: null, zoom: 0.624, selected: [{ node: 'n', frame: 'demo/one' }], ui: { ...STATE.ui, sidebar: false }, held: 'words', over: 'search' }
    expect(doneLine(done('c1', { state: canvas }), 'state')).toBe('board main - demo/one, zoom 62%, hidden: sidebar, covered by search, the person has words not sent yet, page #p')
    expect(doneLine(done('c1', { state: { ...canvas, over: 'target', held: null } }), 'state')).toBe('board main - demo/one, zoom 62%, hidden: sidebar, the Target is on, page #p')
    expect(doneLine(done('c1', { visible: false, state: { ...canvas, over: 'lightbox' } }), 'pan')).toContain('lightbox covers it: the person does not see it yet')
    expect(doneLine(done('c1', { elements: [{ name: 'price', by: 'part', role: 'text', text: '$29', onScreen: false }, { name: 'Buy now', by: 'label', role: 'button', text: 'Buy now', onScreen: true }] }), 'elements'))
      .toBe('2 to name on deck/06-price:\n  price  text, part: $29 (off screen)\n  "Buy now"  button')
  })

  it('a refusal says what there is to choose from and the command to run next', () => {
    const line = (e: object, argv: string[], steps = 1) => refusedLine({ message: 'no', code: 'failed', ...e } as never, { argv, steps })
    expect(line({ code: 'several', options: [{ name: 'Buy', nth: 1, text: 'Buy' }, { name: 'Buy', nth: 2, text: 'Buy all' }] }, ['click', 'Buy']))
      .toBe('no: --nth 1 (Buy); --nth 2 (Buy all) - next: npx marver drive click Buy --nth 1')
    expect(line({ code: 'several', options: [{ name: 'deck/06', node: 'n 1' }] }, ['spotlight', 'the price'])).toMatch(/next: npx marver drive spotlight "the price" --node "n 1"$/)
    expect(line({ code: 'which-page', options: [{ name: '#a1', text: 'room, visible' }] }, ['next'])).toBe('no: "#a1" (room, visible) - next: npx marver drive next --page "#a1"')
    expect(line({ code: 'missing', step: 1, options: [{ name: 'Total' }] }, ['run', '[]'], 2)).toBe('no (step 2 of 2): Total - next: npx marver drive elements')
    for (const c of ['held', 'moved', 'interrupted', 'superseded', 'locked', 'timeout']) expect(line({ code: c }, ['next'])).toMatch(/next: npx marver drive state$/)
  })

  it('alone, it lists every step an agent can take', () => {
    for (const s of STEP_NAMES.filter((n) => n !== 'prepare')) expect(driveHelp()).toContain(`\n  ${s}`)
  })
})
