import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Answer, DriveState, Input } from '../src/shared/drive.ts'
import type { Caller, Drive, Person } from '../src/client/shell/drive/run.ts'

/**
 * Agent drive's two doors in the page (spec 47), on a fake dev socket and a fake embedding page: who is answered, where the
 * answer goes, what a `disallow` ends, and how often the parent hears of the person. The person's input itself is in
 * drive-browser.test.ts: it takes a real browser.
 */
// the wiring, and what it pulls in, is the browser test's
vi.mock('../src/client/shell/store.ts', () => ({ CONFIG: {} }))
vi.mock('../src/client/shell/goto.ts', () => ({ onMenuRelay: () => () => {} }))
vi.mock('../src/client/shell/drive/shell.ts', () => ({ shell: {} }))
vi.mock('../src/client/shell/drive/parts.ts', () => ({ parts: {} }))
vi.mock('../src/client/shell/app-bridge.ts', () => ({ onAppSays: () => {} }))
const { parentDoor, socketDoor } = await import('../src/client/shell/drive/doors.ts')

const ROOM = 'http://localhost:7000'
const STATE = { board: 'main' } as DriveState
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

function fakeDrive() {
  const ran: { raw: unknown; o: unknown }[] = [], closed: string[] = [], people = new Set<() => void>(), answering = new Set<(door: string, answer: Answer) => void>()
  const now = { page: true, covered: false, held: null as DriveState['held'], reloads: 0, busy: null as string | null }
  const d: Drive = {
    run: async (raw, o) => { ran.push({ raw, o }); return { marver: 'answer', v: 1, id: (raw as { id: string }).id, ok: true } as Answer },
    state: () => STATE, close: (door) => { closed.push(door) }, escape: () => false,
    onPerson: (fn) => { people.add(fn); return () => { people.delete(fn) } },
    seen: () => ({ page: now.page, covered: now.covered, held: now.held }), reloading: () => { now.reloads++ },
    busy: () => now.busy, onAnswer: (fn) => { answering.add(fn); return () => { answering.delete(fn) } },
  }
  /** a command that holds `busy` until it answers, whichever door it came from */
  const answered = (answer: Answer = { marver: 'answer', v: 1, id: 'x', ok: true, visible: now.page && !now.covered } as Answer) => { const door = now.busy ?? 'server'; now.busy = null; for (const fn of answering) fn(door, answer) }
  return { ...d, ran, closed, now, answered, tookBack: () => { for (const fn of people) fn() } }
}

describe('the dev socket', () => {
  const socket = () => {
    const on = new Map<string, (d: any) => void>(), sent: [string, any][] = []
    return { sent, ws: { on: (e: string, fn: (d: any) => void) => { on.set(e, fn) }, send: (e: string, d: unknown) => { sent.push([e, d]) } }, hear: (e: string, d?: unknown) => on.get(e)!(d) }
  }
  it('says who it is, again to a server that came back; runs a command for its request alone', async () => {
    const { ws, sent, hear } = socket(), drive = fakeDrive()
    const ids: string[] = []
    let visible = true
    const door = socketDoor({ ws, drive, label: 'room', visible: () => visible, named: (id) => { ids.push(id) } })
    visible = false
    door.hello(); hear('vite:ws:connect')
    expect(sent).toEqual([true, false, false].map((v) => ['sh:drive-hello', { label: 'room', visible: v }]))
    hear('sh:drive-page', { id: 'ab12', label: 'room' })
    expect(ids).toEqual(['ab12'])
    hear('sh:drive', { req: 'r1', command: { id: 'a' }, hands: true, by: 123 })
    await wait(0)
    expect(drive.ran).toEqual([{ raw: { id: 'a' }, o: { hands: expect.any(Function), door: 'server', by: 123 } }])
    expect(sent.at(-1)).toEqual(['sh:drive-answer', { req: 'r1', answer: expect.objectContaining({ id: 'a' }) }])
  })
  it('asks what an origin may do: each question its own answer, none from a server that went', async () => {
    const { ws, sent, hear } = socket()
    const { ask } = socketDoor({ ws, drive: fakeDrive(), label: 'x', visible: () => true, waitMs: 30 })
    const a = ask('http://a'), b = ask('http://b'), c = ask('http://c')
    const [qa, qb] = sent.slice(1).map(([, d]) => d.ask)
    hear('sh:drive-origin', { ask: qb, allowed: true, hands: true })
    hear('sh:drive-origin', { ask: qa, allowed: false, hands: true })
    expect([await a, await b, await c]).toEqual([{ allowed: false, hands: false }, { allowed: true, hands: true }, null])
  })
})

describe('the page that embeds this one', () => {
  let stop = () => {}
  afterEach(() => stop())
  function embedded(o: { allowed?: boolean; hands?: boolean; until?: number; againMs?: number; lookMs?: number; booted?: Promise<unknown>; askMs?: number } = {}) {
    const got: { m: any; to: string }[] = [], heard = new Set<(k: Input) => void>(), drive = fakeDrive()
    let reload = () => {}
    const rights = { now: { allowed: o.allowed ?? true, hands: o.hands ?? false, ...(o.until ? { until: o.until } : {}) } as { allowed: boolean; hands: boolean; until?: number } | null, asked: 0, ms: o.askMs ?? 1 }
    const parent = { postMessage: (m: unknown, to: string) => { got.push({ m, to }) } }
    let hear: (e: unknown) => void = () => {}
    const win = { parent, addEventListener: (_: string, fn: (e: unknown) => void) => { hear = fn }, removeEventListener() {} } as unknown as Window
    const person: Person = { count: () => 0, since: () => null, on: (fn) => { heard.add(fn); return () => { heard.delete(fn) } } }
    stop = parentDoor({ win, drive, person, ask: async () => { rights.asked++; await wait(rights.ms); return rights.now }, booted: o.booted ?? Promise.resolve(), version: '0.47.0', againMs: o.againMs ?? 60_000, lookMs: o.lookMs ?? 60_000, reloads: (fn) => { reload = fn } })
    return { got, drive, rights, reload: () => reload(), says: (data: unknown, from: { source?: unknown; origin?: string } = {}) => hear({ source: parent, origin: ROOM, data, ...from }), did: (k: Input) => { for (const fn of heard) fn(k) }, kinds: () => got.map((x) => x.m.marver) }
  }
  const HELLO = { marver: 'hello', v: 1 }, command = (id: string) => ({ marver: 'drive', v: 1, id, steps: [{ do: 'next' }] })

  it('ready, to the exact origin that asked: once for hellos that came together, and once the canvas booted', async () => {
    let boot = () => {}
    const t = embedded({ hands: true, booted: new Promise<void>((r) => { boot = r }) })
    t.says(HELLO); t.says(HELLO); await wait(10); t.says(HELLO)
    expect(t.got).toEqual([])
    boot(); await wait(8)
    expect(t.got).toEqual([{ to: ROOM, m: expect.objectContaining({ marver: 'ready', v: 1, version: '0.47.0', hands: true, state: STATE }) }])
    expect(t.got[0]!.m.steps).toContain('spotlight')
    expect(t.got[0]!.m.events).toEqual(['ready', 'refused', 'answer', 'hand', 'reloading', 'visibility', 'ui', 'held'])
    // spec 48: it reads `settle` - a capability of its own, never a step
    expect(t.got[0]!.m.settle).toBe(true)
    expect(t.got[0]!.m.sleeps).toBe(true)   // Part E: hidden by its page, it sleeps
    expect(t.got[0]!.m.steps).not.toContain('settle')
  })
  it('refused when the owner did not allow it - and nothing else is ever said to it', async () => {
    const t = embedded({ allowed: false })
    t.says(HELLO); await wait(5)
    t.says(command('a')); await wait(5)
    t.did('press'); await wait(5)
    expect(t.got).toEqual([1, 2].map(() => ({ to: ROOM, m: { marver: 'refused', v: 1, why: 'origin' } })))
    expect(t.drive.ran).toEqual([])
  })
  it('only its direct parent, and only one that has an origin, is heard', async () => {
    const t = embedded()
    t.says(HELLO, { source: {} }); t.says(HELLO, { origin: 'null' }); t.says({ type: 'sh:ready' }); t.says(null)
    await wait(5)
    expect(t.rights.asked).toBe(0)
  })
  it('a command runs with the hands it has then, and is answered there', async () => {
    const t = embedded()
    t.says(HELLO); await wait(5)
    t.rights.now = { allowed: true, hands: true }
    t.says(command('a')); await wait(5)
    expect(t.drive.ran).toEqual([{ raw: command('a'), o: expect.objectContaining({ door: ROOM, grant: `${ROOM} 1` }) }])
    const may = (t.drive.ran[0]!.o as Caller).hands
    expect(may()).toBe(true)
    // less now: a command under way has less too, as soon as the server says so
    t.rights.now = { allowed: true, hands: false }
    t.says(HELLO); await wait(8)
    expect(may()).toBe(false)
    expect(t.got.find((x) => x.m.marver === 'answer')).toEqual({ to: ROOM, m: expect.objectContaining({ id: 'a' }) })
  })
  it('a disallow ends what it runs and what it hears, without a word from it', async () => {
    const t = embedded({ againMs: 20 })
    t.says(HELLO); await wait(5)
    t.rights.now = { allowed: false, hands: false }
    await wait(40)
    expect(t.drive.closed).toEqual([`${ROOM} 1`])
    expect(t.kinds()).toEqual(['ready', 'refused'])
    t.did('press'); await wait(5)
    expect(t.kinds()).toEqual(['ready', 'refused'])
  })
  it('a no that comes while a command runs: its answer, which says where the person is, is never sent', async () => {
    const t = embedded()
    t.says(HELLO); await wait(8)
    const ran = t.drive.run
    t.drive.run = async (...a) => { t.rights.now = { allowed: false, hands: false }; return ran(...a) }
    t.says(command('a')); await wait(10)
    expect(t.kinds()).toEqual(['ready', 'refused'])
  })
  it('no timer of its own until a page is let in, and none once it is let go', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval'), cleared = vi.spyOn(globalThis, 'clearInterval'), timeouts = vi.spyOn(globalThis, 'setTimeout')
    try {
      const t = embedded({ allowed: false, againMs: 20 })
      t.says(HELLO); await wait(5)
      const before = timeouts.mock.calls.length
      t.did('press'); t.did('key')
      expect(intervals).not.toHaveBeenCalled()
      expect(timeouts.mock.calls.length).toBe(before)
      t.rights.now = { allowed: true, hands: false }
      t.says(HELLO); await wait(8)
      expect(intervals).toHaveBeenCalledTimes(2)   // the owner's word, and what changes by itself
      t.rights.now = { allowed: false, hands: false }
      await wait(40)
      expect(cleared).toHaveBeenCalled()
      const n = t.got.length
      t.did('press'); await wait(10)
      expect(t.got.length).toBe(n)
    } finally { intervals.mockRestore(); cleared.mockRestore(); timeouts.mockRestore() }
  })
  it('a server gone quiet takes the hands of a command under way: nobody answering is no', async () => {
    const t = embedded({ hands: true })
    t.says(HELLO); await wait(8)
    t.says(command('a')); await wait(8)
    const o = t.drive.ran.at(-1)!.o as Caller
    expect(o.hands()).toBe(true)
    t.rights.now = null
    expect(await o.fresh!()).toBe(null)
    expect(o.hands()).toBe(false)
  })
  it('a server that stopped: nothing runs and nothing is said - not to one let in before either', async () => {
    const t = embedded()
    t.rights.now = null
    t.says(command('a')); await wait(5)
    expect(t.got).toEqual([])
    t.rights.now = { allowed: true, hands: false }
    t.says(HELLO); await wait(5)
    t.rights.now = null
    t.says(command('b')); await wait(5)
    t.did('press'); await wait(5)
    expect(t.kinds()).toEqual(['ready'])
    expect(t.drive.ran).toEqual([])
  })
  it('the person\'s input, at most four times a second: the first at once, then the latest', async () => {
    const t = embedded()
    t.says(HELLO); await wait(5)
    t.did('press')
    for (let i = 0; i < 50; i++) { t.did('wheel'); await wait(5) }
    t.did('key')
    await wait(300)
    const hands = t.got.filter((x) => x.m.marver === 'hand')
    expect(hands.length).toBeGreaterThanOrEqual(2)
    expect(hands.length).toBeLessThanOrEqual(4)
    expect(hands.at(-1)).toEqual({ to: ROOM, m: { marver: 'hand', v: 1, kind: 'key', state: STATE } })
  })

  it('every message is asked for right before it goes; when the answer is not yes, what waits behind it goes too', async () => {
    const t = embedded()
    t.says(HELLO); await wait(5)
    const asked = t.rights.asked
    t.did('press'); await wait(5)
    expect(t.rights.asked).toBe(asked + 1)
    expect(t.kinds()).toEqual(['ready', 'hand'])
    // the server goes quiet as an answer and a hand wait their turn: neither goes, nor what came after them
    t.drive.run = async (raw) => { t.rights.now = null; return { marver: 'answer', v: 1, id: (raw as { id: string }).id, ok: true } as Answer }
    t.says(command('a')); t.did('key'); await wait(400)
    expect(t.kinds()).toEqual(['ready', 'hand'])
    // nothing of the person is heard meanwhile; once the server says yes again, the next one goes
    t.drive.tookBack(); t.did('press'); await wait(300)
    t.rights.now = { allowed: true, hands: false }
    t.says(HELLO); await wait(10)
    t.drive.tookBack(); await wait(10)
    expect(t.kinds()).toEqual(['ready', 'hand', 'ready', 'ui'])
  })

  it('a grant lost takes all it had on its way: a hand waiting its turn, a ui behind it, an answer - a new grant hears none of it', async () => {
    const t = embedded()
    t.says(HELLO); await wait(5)
    t.did('press'); await wait(5)
    let finish = () => {}
    t.drive.run = (raw) => new Promise((r) => { finish = () => r({ marver: 'answer', v: 1, id: (raw as { id: string }).id, ok: true } as Answer) })
    t.says(command('slow')); await wait(5)
    t.did('esc'); t.drive.tookBack()   // the esc waits its quarter second, the ui behind it
    t.rights.now = { allowed: false, hands: false }
    t.says(HELLO); await wait(5)
    t.rights.now = { allowed: true, hands: false }
    t.says(HELLO); await wait(5)
    finish(); await wait(300)
    t.did('key'); await wait(300)
    expect(t.got.map((x) => x.m.kind ?? x.m.marver)).toEqual(['ready', 'press', 'refused', 'ready', 'key'])
  })

  it('hands are told a quarter second apart as they are posted, an Esc before what comes after it', async () => {
    const t = embedded({ askMs: 120 })
    t.says(HELLO); await wait(400)
    const at: number[] = []
    const post = t.got.push.bind(t.got)
    t.got.push = (...x) => { at.push(performance.now()); return post(...x) }
    // the server slow to say yes: what comes meanwhile is one message, and a wheel or a key never hides an Esc
    for (const k of ['press', 'key', 'wheel', 'press', 'esc', 'wheel', 'key'] as Input[]) { t.did(k); await wait(60) }
    await wait(300); t.did('wheel'); await wait(1000)
    // the first is the latest when it goes, whichever that was
    expect(t.got.filter((x) => x.m.marver === 'hand').map((x) => x.m.kind).slice(1)).toEqual(['esc', 'wheel'])
    expect(at).toHaveLength(3)
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(249)
  })

  it('a page on its way out never says ready', async () => {
    let boot = () => {}
    const t = embedded({ booted: new Promise<void>((r) => { boot = r }) })
    t.says(HELLO); await wait(5)
    t.reload(); boot(); await wait(10)
    expect(t.kinds()).toEqual(['reloading'])
  })

  it('a message made as the grant ends is not posted: the clock is read once more right before it goes', async () => {
    const t = embedded({ until: Date.now() + 60 })
    t.drive.state = () => { const by = Date.now() + 80; while (Date.now() < by) { /* a state that takes its time */ } return STATE }
    t.says(HELLO); await wait(150)
    expect(t.kinds()).toEqual(['refused'])
    expect(t.drive.closed).toEqual([`${ROOM} 1`])
  })

  it('a grant for a while closes at its end with nothing else happening, and a command under it has that end for deadline', async () => {
    const until = Date.now() + 80
    const t = embedded({ until })
    t.says(HELLO); await wait(5)
    t.says(command('a')); await wait(5)
    expect((t.drive.ran[0]!.o as Caller).by).toBe(until)
    await wait(120)
    expect(t.drive.closed).toEqual([`${ROOM} 1`])
    expect(t.kinds()).toEqual(['ready', 'answer', 'refused'])
  })

  it('a silent server: nothing of the person is collected and nothing looked at, until it says yes again', async () => {
    const intervals = vi.spyOn(globalThis, 'setInterval'), cleared = vi.spyOn(globalThis, 'clearInterval')
    try {
      const t = embedded({ lookMs: 10 })
      t.says(HELLO); await wait(5)
      t.rights.now = null
      t.says(command('a')); await wait(10)
      expect(cleared).toHaveBeenCalled()
      const looks = intervals.mock.calls.length
      t.drive.now.page = false; t.did('press'); await wait(60)
      expect(intervals.mock.calls.length).toBe(looks)
      t.rights.now = { allowed: true, hands: false }
      t.says(HELLO); await wait(60)
      // what changed meanwhile is told once it is back; the press then was not heard
      expect(t.got.map((x) => x.m.kind ?? x.m.marver)).toEqual(['ready', 'ready', 'visibility'])
    } finally { intervals.mockRestore(); cleared.mockRestore() }
  })

  it('a grant for a while ends by this page\'s clock: no hands, nothing heard, the page closed - whatever the server says', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t = embedded({ hands: true, until: Date.now() + 60_000 })
      t.says(HELLO); await wait(5)
      t.says(command('a')); await wait(5)
      const o = t.drive.ran[0]!.o as Caller
      expect(o.hands()).toBe(true)
      vi.setSystemTime(Date.now() + 60_000)
      expect(o.hands()).toBe(false)
      t.did('press'); await wait(10)
      expect(t.kinds()).toEqual(['ready', 'answer', 'refused'])
      expect(t.drive.closed).toEqual([`${ROOM} 1`])
      // a server that has not caught up says yes with the same end: still no
      t.says(command('b')); await wait(5)
      expect(t.drive.ran).toHaveLength(1)
    } finally { vi.useRealTimers() }
  })

  it('visibility and held: told once a value holds, never a flicker, never what a command changed', async () => {
    const t = embedded({ lookMs: 10 })
    t.says(HELLO); await wait(30)
    t.drive.now.page = false; await wait(40)
    t.drive.now.held = 'words'; await wait(40)
    t.drive.now.held = null; t.drive.now.page = true; await wait(40)
    expect(t.got.filter((x) => x.m.marver !== 'ready').map((x) => x.m)).toEqual([
      { marver: 'visibility', v: 1, visible: false, state: STATE }, { marver: 'held', v: 1, held: 'words', state: STATE },
      { marver: 'visibility', v: 1, visible: true, state: STATE }, { marver: 'held', v: 1, held: null, state: STATE },
    ])
    const n = t.got.length
    // there and gone between two looks: nothing
    t.drive.now.page = false; await wait(4); t.drive.now.page = true; await wait(40)
    expect(t.got.length).toBe(n)
    // out of sight, search opened meanwhile, back in front under it: still not visible, nothing to tell
    t.drive.now.page = false; await wait(40)
    t.drive.now.covered = true; t.drive.now.page = true; await wait(40)
    expect(t.got.slice(n).map((x) => x.m.visible)).toEqual([false])
    // another door's reset puts search away: the command's, its answer says it - here too, nothing
    t.drive.now.busy = 'server'; t.drive.now.covered = false; await wait(40); t.drive.answered(); await wait(40)
    expect(t.got.length).toBe(n + 1)
    // this page's own command: what changes until its answer is posted is the command's - a closing that comes late too
    let finish = () => {}
    t.drive.run = (raw) => new Promise((r) => { t.drive.now.busy = ROOM; finish = () => { t.drive.answered(); r({ marver: 'answer', v: 1, id: (raw as { id: string }).id, ok: true } as Answer) } })
    t.says(command('slow')); await wait(5)
    t.drive.now.covered = true; await wait(40); t.drive.now.covered = false; t.drive.now.page = false; await wait(40)
    finish(); await wait(60)
    expect(t.kinds().slice(n + 1)).toEqual(['answer'])
    // and after it, the person's again
    t.drive.now.page = true; await wait(40)
    expect(t.got.at(-1)!.m).toMatchObject({ marver: 'visibility', visible: true })
  })

  it('spec 48: a refusal says nothing of what the person sees - the page hidden meanwhile is still told', async () => {
    const t = embedded({ lookMs: 10 })
    t.says(HELLO); await wait(30)
    let finish = () => {}
    t.drive.run = (raw) => new Promise((r) => { t.drive.now.busy = ROOM; finish = () => { const a = { marver: 'answer', v: 1, id: (raw as { id: string }).id, ok: false, done: 0, ms: 9, error: { code: 'timeout', message: 'late' } } as Answer; t.drive.answered(a); r(a) } })
    t.says(command('stalled')); await wait(5)
    t.drive.now.page = false; await wait(40)      // hidden while it stalls
    finish(); await wait(60)
    expect(t.kinds().slice(1)).toEqual(['answer', 'visibility'])
    expect(t.got.at(-1)!.m).toMatchObject({ marver: 'visibility', visible: false })
    // shown again: told, once
    t.drive.now.page = true; await wait(40)
    expect(t.got.slice(-1).map((x) => [x.m.marver, x.m.visible])).toEqual([['visibility', true]])
  })

  it('a grant for a while renewed before this page saw it end: what was set under the ended one goes with it', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const t = embedded({ until: Date.now() + 60_000 })
      t.says(HELLO); await wait(5)
      t.says(command('a')); await wait(5)
      expect(t.drive.ran[0]!.o).toMatchObject({ door: ROOM, grant: `${ROOM} 1` })
      vi.setSystemTime(Date.now() + 61_000)   // its end timer has not run: a page that slept
      t.rights.now = { allowed: true, hands: false, until: Date.now() + 60_000 }
      t.says(command('b')); await wait(5)
      expect(t.drive.closed).toEqual([`${ROOM} 1`])
      // its ids stay this page's: one sent again under the renewed grant is the same command
      expect(t.drive.ran[1]!.o).toMatchObject({ door: ROOM, grant: `${ROOM} 2` })
    } finally { vi.useRealTimers() }
  })

  it('an event says what is true as it goes: a value gone again while the grant is asked for is not told', async () => {
    const t = embedded({ lookMs: 5, askMs: 60 })
    t.says(HELLO); await wait(100)
    t.drive.now.held = 'words'; await wait(30)   // two looks agree: on its way, the grant being asked for
    t.drive.now.held = null; await wait(200)
    expect(t.kinds()).toEqual(['ready'])
  })

  it('the person bringing the UI back: one `ui` for one act of theirs', async () => {
    const t = embedded()
    t.drive.tookBack(); await wait(5)
    expect(t.got).toEqual([])   // nobody let in: nothing
    t.says(HELLO); await wait(5)
    t.drive.tookBack(); t.drive.tookBack(); await wait(10)
    expect(t.got.at(-1)).toEqual({ to: ROOM, m: { marver: 'ui', v: 1, by: 'person', state: STATE } })
    expect(t.kinds()).toEqual(['ready', 'ui'])
    // the key that did it is told first, though it waits its turn
    t.did('key'); await wait(10)
    t.did('esc'); t.drive.tookBack(); await wait(400)
    expect(t.got.slice(-3).map((x) => x.m.kind ?? x.m.marver)).toEqual(['key', 'esc', 'ui'])
  })

  it('about to load again: what runs ends, and the page is told - one let in alone', async () => {
    const t = embedded()
    t.reload(); await wait(5)
    expect([t.got, t.drive.now.reloads]).toEqual([[], 1])
    t.says(HELLO); await wait(5)
    t.reload(); await wait(5)
    expect(t.got.at(-1)).toEqual({ to: ROOM, m: { marver: 'reloading', v: 1 } })
  })

  it('a command from another door (the CLI): the person\'s tab and words are still told; only what covers the view is its doing', async () => {
    const t = embedded({ lookMs: 10 })
    t.says(HELLO); await wait(30)
    t.drive.now.busy = 'server'
    t.drive.now.page = false; await wait(40)
    t.drive.now.held = 'words'; await wait(40)
    t.drive.now.covered = true; await wait(40)
    t.drive.answered(); await wait(40)
    expect(t.got.slice(1).map((x) => [x.m.marver, x.m.visible ?? x.m.held])).toEqual([['visibility', false], ['held', 'words']])
  })

  it('the ui the person brought back is told with the state of that moment, whatever a command did since', async () => {
    const t = embedded()
    t.says(HELLO); await wait(5)
    let device = 'fill'
    t.drive.state = () => ({ ...STATE, device })
    t.did('key'); await wait(5)
    t.did('key'); t.drive.tookBack()   // waits its turn behind the key
    await wait(1)
    device = 'laptop'                  // a command, meanwhile
    await wait(400)
    expect(t.got.at(-1)!.m).toMatchObject({ marver: 'ui', state: { device: 'fill' } })
  })
})
