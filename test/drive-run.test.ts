import { describe, expect, it, vi } from 'vitest'
import type { Answer, DriveState, Input, Step } from '../src/shared/drive.ts'
import type { Ctx, ElementOps, Fail, PlayOps, Spotlight, Surface, UiOps, Went } from '../src/client/shell/drive/contract.ts'
import { createDrive, type Caller, type Parts } from '../src/client/shell/drive/run.ts'
import type { Shell } from '../src/client/shell/drive/shell.ts'

/**
 * Agent drive's executor (spec 47) on a fake shell, player and frame: admission, order, what ends a command and what does
 * not, retries, the deadline, landing, and a page nobody sees. No page: the rules alone.
 */

const DECK = ['deck/01-open', 'deck/02-why', 'deck/06-price', 'deck/06b-answer', 'deck/close']
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
const ok = { ok: true } as const

/** A world the fakes share: what is on screen, what was done to it, and the ways a test holds a step open. */
function world() {
  const w = {
    board: 'main', frame: null as string | null, selected: [] as { node: string; frame: string }[],
    nodes: [{ node: 'n1', frame: 'demo/one' }, { node: 'n2', frame: 'demo/two' }, { node: 'n2b', frame: 'demo/two' }],
    held: null as DriveState['held'], visible: true, locked: false, stopped: false, nav: 0, input: 0,
    log: [] as string[], ctxs: [] as Ctx[], lit: null as string | null,
    /** settle: what the frame's stillness waits on (null: still at once), and each wait's bound */
    still: null as Promise<unknown> | null, seq: 1, stills: [] as { by: number; same: () => boolean; still: boolean }[],
    /** element names each frame has, and the ones that show */
    has: { 'deck/06-price': ['price'], 'demo/one': ['buy'], 'demo/two': ['buy'] } as Record<string, string[]>, shows: true,
    /** awaited by every move in play, before it lands */
    gate: null as Promise<unknown> | null, cameraGate: null as Promise<unknown> | null, candidate: false,
    boot: Promise.resolve() as Promise<unknown>,
    follow: null as PlayOps['followed'] | null, beforeMissing: null as (() => void) | null, leads: null as Went | null, pressCtx: null as Ctx | null, point: { x: 7, y: 9 } as { x: number; y: number } | null, openFails: null as Fail | null, shut: null as ReturnType<Shell['shut']>, tellShut: () => {}, paint: null as Promise<void> | null,
    covered: false, covers: null as string | null, entering: false, drawing: null as string | null, unsaved: false, slides: new Set(DECK), plain: new Set<string>(), hides: false,
    changed: [] as (() => void)[], person: new Set<(k: Input) => void>(), taken: () => {}, byShow: false, agents: new Set<() => boolean>(), picked: () => {},
    did(kind: Input) { w.input++; for (const fn of [...w.person]) fn(kind) },
    changes() { for (const fn of w.changed) fn() },
  }
  const surface = (at: string): Surface => ({ iframe: { at } as unknown as HTMLIFrameElement, win: {} as Window, doc: { at, getAnimations: () => [] } as unknown as Document, at, boot: 'b', seq: w.seq })
  const land = async (at: string, ctx: Ctx) => {
    w.ctxs.push(ctx)
    await w.gate
    if (!ctx.alive()) return false
    w.frame = at; w.log.push(`on ${at}`); w.changes()
    return true
  }
  const play: PlayOps = {
    // a dispatch starts a navigation when the test says the next one does (`w.leads`); one started outside a dispatch is not
    // the press's
    press: (ctx, dispatch) => { w.log.push('dispatch'); w.pressCtx = ctx; dispatch(); const n = w.leads; w.leads = null; return n },
    followed: async (went, ctx) => (w.follow ? w.follow(went, ctx) : { ok: true, surface: surface(w.frame!) }),
    surface: () => (w.frame ? surface(w.frame) : null),
    list: () => (w.frame ? { frames: DECK, i: DECK.indexOf(w.frame) } : null),
    async enter(o, ctx) {
      w.log.push(`enter ${o.board ?? '-'} ${o.frame ?? '-'} ${o.as ?? '-'}`)
      const at = o.frame ?? DECK[0]!
      if (w.candidate && o.beforeReveal) o.beforeReveal(surface(at))
      if (at === 'deck/broken') return { ok: false, code: 'failed', message: 'it threw' }
      return (await land(at, ctx)) ? { ok: true, surface: surface(at) } : { ok: false, code: 'superseded', message: '' }
    },
    async step(dir, ctx) {
      const i = DECK.indexOf(w.frame!), to = DECK[i + dir]
      if (!to) return { ok: true, surface: surface(w.frame!), edge: true }
      await land(to, ctx)
      return { ok: true, surface: surface(to) }
    },
    async leave(_, ctx) {
      w.ctxs.push(ctx)
      if (w.locked) return { ok: false, code: 'locked', message: 'locked to this view' }
      if (w.frame) { w.frame = null; w.log.push('left play'); w.changes() }
      return ok
    },
    prepare: async (f, as) => { w.log.push(`warm ${f}${as ? ` as ${as}` : ''}`); if (f === 'deck/unknown') return false; await w.gate; return true },
  }
  const elements: Record<string, Element> = {}
  const els: ElementOps = {
    find(doc, el) {
      const at = (doc as unknown as { at: string }).at, name = typeof el === 'string' ? el : el.name
      const el1 = elements[`${at} ${name}`] ??= { name, at } as unknown as Element
      return w.has[at]?.includes(name) ? { ok: true, el: el1, name } : { ok: false, code: 'missing', message: `no "${name}"` }
    },
    list: () => [{ name: 'price', by: 'part', role: 'text', text: '$9', onScreen: true, seen: 'full', box: { x: 10, y: 20, w: 100, h: 30 } }],
    view: (doc) => ({ w: 1280, h: 720, top: (doc as unknown as { at: string }).at === 'deck/close' ? 300 : 0, height: 2000 }),
    // as the real one: its bound, its showing and the command's end each stop it - finished at once when still
    async untilStill(doc, ctx, o) {
      w.stills.push({ ...o, still: ctx.still }); w.log.push(`still? ${(doc as unknown as { at: string }).at}`)
      if (ctx.still || !w.still) return true
      let t: ReturnType<typeof setTimeout> | undefined
      const r = await Promise.race([w.still.then(() => true), new Promise<false>((done) => { t = setTimeout(() => done(false), Math.max(0, o.by - Date.now())) }), new Promise<false>((done) => ctx.signal.addEventListener('abort', () => done(false)))])
      clearTimeout(t)
      return r && o.same() && ctx.alive()
    },
    seen: () => w.shows, untilSeen: async (_, ctx) => w.shows || new Promise((r) => ctx.signal.addEventListener('abort', () => r(false))),
    scroll: async (_, o) => { w.log.push(`scroll ${JSON.stringify(o)}`); await w.cameraGate; return ok },
    pointOf: () => w.point, click: async (_el, _ctx, at, dispatch) => { (dispatch ?? ((f) => f()))(() => w.log.push(`click${at ? ` at ${at.x},${at.y}` : ''}`)); return ok }, type: async (_, t) => { w.log.push(`type ${t}`); return ok },
  }
  const spot: Spotlight = { on: (o) => { w.lit = o.name; w.log.push(`lit ${o.name}`) }, off: () => { if (w.lit) w.log.push('unlit'); w.lit = null }, name: () => w.lit }
  const UI = { all: true, sidebar: true, toolbar: true, pins: true, notes: true, folders: true as const }
  const ui: UiOps = { onTaken: (fn) => { w.taken = fn; return () => {} }, read: () => UI, hides: () => w.hides, keepWhile: () => {}, set: (p) => { w.hides = p.all === false; w.log.push(`ui ${JSON.stringify(p)}`) }, clear: (parts) => { if (!parts || parts.includes('all')) w.hides = false; w.log.push(parts ? `ui clear ${parts.join()}` : 'ui clear') } }
  const camera = async (what: string, ctx: Ctx) => { w.ctxs.push(ctx); await w.cameraGate; if (ctx.alive()) w.log.push(what); return ok }
  const shell: Shell = {
    where: () => ({ board: w.board, mode: w.drawing ? 'drawing' : w.frame ? 'slides' : 'canvas', drawing: w.drawing }),
    isSlide: (f) => w.slides.has(f) ? true : w.plain.has(f) ? false : null, slidesOn: (b) => b !== 'locked', entering: () => w.entering, covered: () => w.covered, reaches: (_l, at) => { w.log.push(`free at ${at.x},${at.y}`); return !w.covers }, onShut: (fn) => { w.tellShut = fn },
    view: () => ({ selected: w.selected, visible: [], zoom: 1, over: w.covered ? 'search' : null, held: w.held, device: w.frame ? 'fill' : null }), onDevicePicked: (fn) => { w.picked = fn; return () => {} },
    titleOf: () => null, onChange: (fn) => { w.changed.push(fn); return () => {} },
    canvas: () => !w.frame && !w.drawing, byAgent: () => w.byShow || [...w.agents].some((a) => a()), asAgent: (a) => { w.agents.add(a); return () => { w.agents.delete(a) } }, visible: () => w.visible, held: () => w.held, shut: () => w.shut,
    stopped: () => (w.stopped ? { ok: false, code: 'stopped', message: 'stopped' } : null),
    get booted() { return w.boot }, takeCamera: () => { w.log.push('took the camera') }, navigate: () => ++w.nav, navNow: () => w.nav, isLatest: (n) => n === w.nav, painted: async () => { await w.paint },
    async open(s, _nav, leave, ctx) {
      if (s.frame === 'no/where') return { ok: false, code: 'missing', message: 'no frame' }
      if (s.frame === 'slow/miss') { await wait(5); w.beforeMissing?.(); return { ok: false, code: 'missing', message: 'no frame' } }
      if (s.frame === 'bad/x') return { ok: false, code: 'failed', message: 'bad/x shows an error', detail: 'Error: hunter2' }
      if (!await leave()) return { ok: false, code: 'locked', message: '' }
      return camera(`open ${s.board ?? s.scene ?? s.frame ?? s.node}`, ctx)
    },
    refit: async (_n, leave, ctx) => (await leave()) ? camera('refit', ctx) : { ok: false, code: 'locked', message: '' },
    zoom: (to, ctx) => camera(`zoom ${to}`, ctx), pan: (x, y, ctx) => camera(`pan ${x} ${y}`, ctx), rest: async () => ok,
    home: async (f) => (f === 'far/away' ? 'other' : undefined),
    copies: (o) => (o.node ? w.nodes.filter((n) => n.node === o.node) : o.frame ? w.nodes.filter((n) => n.frame === o.frame) : w.selected),
    load: async (n) => (n === 'n-heavy' ? { ok: false, code: 'failed', message: 'still loading' } : (w.log.push(`load ${n}`), { ok: true, iframe: {} as HTMLIFrameElement, doc: { at: w.nodes.find((x) => x.node === n)!.frame } as unknown as Document })),
    fitTo: (_l, el, ctx) => camera(`fit ${(el as unknown as { name: string }).name}`, ctx), inSight: () => false,
    leaveFrame: async () => { if (w.drawing) { if (w.unsaved) return { ok: false, code: 'failed', message: 'not saved yet' }; w.drawing = null; w.log.push('left the drawing'); w.changes() } return ok }, clear: () => { w.log.push('clear') },
  }
  const parts: Parts = { page: () => 'p1', play, els, spot, ui, shell, person: { count: () => w.input, since: () => null, on: (fn) => { w.person.add(fn); return () => { w.person.delete(fn) } } } }
  const drive = createDrive(parts)
  let n = 0
  const run = (steps: unknown[], o: { hands?: boolean | (() => boolean); door?: string; id?: string } & Record<string, unknown> = {}): Promise<Answer> => {
    const { hands = false, door = 'a', id = `c${++n}`, by, fresh, grant, ...more } = o as typeof o & Partial<Caller>
    return drive.run({ marver: 'drive', v: 1, id, steps, ...more }, { hands: typeof hands === 'function' ? hands : () => hands, door, by, fresh, ...(grant ? { grant } : {}) })
  }
  return { w, drive, run, says: async (steps: Step[], o = {}) => { const a = await run(steps, o); return a.ok ? `ok ${a.done}` : `${a.error.code} at ${a.error.step} after ${a.done}` } }
}
/** A promise and the way to let it go. */
const gate = () => { let open = () => {}; const p = new Promise<void>((r) => { open = r }); return { p, open } }

describe('admission: the whole command, before anything moves', () => {
  it('a bad shape, an unknown step, hands not allowed, words held: refused with the step, nothing done', async () => {
    const { w, run, says } = world()
    expect(await run([{ do: 'fly' }])).toMatchObject({ ok: false, done: 0, error: { code: 'unknown-step', step: 0 } })
    expect(await says([{ do: 'play', frame: 'deck/02-why' }, { do: 'click', on: 'price' }])).toBe('no-hands at 1 after 0')
    w.held = 'words'
    expect(await says([{ do: 'prepare', frame: 'deck/close' }, { do: 'go', n: 2 }])).toBe('held at 1 after 0')
    expect(await says([{ do: 'reset' }])).toBe('held at 0 after 0')
    expect(w.log).toEqual([])
    // what only looks, or only gives the view back, is never held
    expect(await says([{ do: 'state' }])).toBe('ok 1')
    expect(await says([{ do: 'spotlight', off: true }, { do: 'ui', all: true }])).toBe('ok 2')
    expect(await says([{ do: 'ui', all: true, sidebar: false }])).toBe('held at 0 after 0')
  })

  it('`if`: the page, the place and the person as the caller last saw them', async () => {
    const { w, run } = world()
    const read = await run([{ do: 'state' }])
    const { page, place, input } = read.state!
    expect(await run([{ do: 'zoom', to: 'all' }], { if: { page, place, input } })).toMatchObject({ ok: true })
    expect(await run([{ do: 'zoom', to: 'all' }], { if: { page: 'another' } })).toMatchObject({ error: { code: 'moved' } })
    w.did('press')
    expect(await run([{ do: 'zoom', to: 'all' }], { if: { page, input } })).toMatchObject({ error: { code: 'moved' }, state: { input: input + 1 } })
    await run([{ do: 'play', frame: 'deck/02-why' }])
    expect(await run([{ do: 'next' }], { if: { page, place } })).toMatchObject({ error: { code: 'moved' } })
  })

  it('`place` rises whoever moved, between two reads too', async () => {
    const { w, drive } = world()
    const at = drive.state().place
    w.board = 'other'; w.changes(); w.board = 'main'; w.changes()
    expect(drive.state().place).toBe(at + 2)
  })
})

describe('order', () => {
  it('steps run one after the other, and the first failure stops there with what was done', async () => {
    const { w, run } = world()
    const a = await run([{ do: 'ui', all: false }, { do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'nothing' }, { do: 'next' }])
    expect(a).toMatchObject({ ok: false, done: 2, error: { code: 'missing', step: 2 }, state: { frame: 'deck/06-price', slide: { n: 3, of: 5, label: '6' }, spotlight: null } })
    expect(w.log).toEqual(['took the camera', 'ui {"all":false}', 'enter - deck/06-price slides', 'on deck/06-price'])
  })

  it('a slide by its place, by its label and by its frame; none, with the deck', async () => {
    const { w, run } = world()
    expect(await run([{ do: 'go', n: 2 }])).toMatchObject({ error: { code: 'not-here' } })
    await run([{ do: 'play' }])
    const to = async (s: unknown) => ((await run([s])) as { state: DriveState }).state.frame
    expect(await to({ do: 'go', n: 2 })).toBe('deck/02-why')
    expect(await to({ do: 'go', label: '6' })).toBe('deck/06-price')
    expect(await to({ do: 'go', label: '06B' })).toBe('deck/06b-answer')
    expect(await to({ do: 'go', label: '5' })).toBe('deck/close')   // no number in its name: its place
    // one made during the talk: play is asked for it, in the same mode
    expect(await to({ do: 'go', frame: 'deck/07-new' })).toBe('deck/07-new')
    expect(w.log.at(-2)).toBe('enter - deck/07-new slides')
    const a = await run([{ do: 'go', n: 9 }])
    expect(a).toMatchObject({ error: { code: 'missing', message: 'no slide 9 - the deck has 5' } })
    expect((a as { error: { options: { name: string }[] } }).error.options.map((x) => x.name)).toEqual(DECK)
  })

  it('a deck stops at its ends: ok, and edge', async () => {
    const { run } = world()
    await run([{ do: 'play', frame: 'deck/close' }])
    expect(await run([{ do: 'next' }])).toMatchObject({ ok: true, edge: true, state: { slide: { n: 5 } } })
    const back = await run([{ do: 'back' }])
    expect(back).toMatchObject({ ok: true, state: { slide: { n: 4, label: '6b' } } })
    expect(back).not.toHaveProperty('edge')
  })

  it('play takes the board to play on: the one named, or where a frame that is not here lives', async () => {
    const { w, run } = world()
    await run([{ do: 'play', frame: 'demo/one', board: 'third', as: 'focus' }])
    await run([{ do: 'play', frame: 'far/away' }])
    expect(w.log.filter((x) => x.startsWith('enter'))).toEqual(['enter third demo/one focus', 'enter other far/away -'])
  })

  it('a frame warmed up beside other steps keeps nobody waiting', async () => {
    const { w, says } = world()
    await says([{ do: 'play' }])
    const g = gate()
    expect(await Promise.race([says([{ do: 'zoom', to: 'all' }]).then(() => 'answered'), wait(50)])).toBe('answered')
    w.gate = g.p
    expect(await Promise.race([says([{ do: 'prepare', frame: 'deck/02-why' }, { do: 'spotlight', off: true }]), wait(200)])).toBe('ok 2')
    g.open()
  })

  it('alone, it answers once the frame is warm, and says so; one that cannot be, at once', async () => {
    const { w, run } = world(), g = gate()
    w.gate = g.p
    const warming = run([{ do: 'prepare', frame: 'deck/02-why' }])
    expect(await Promise.race([warming, wait(30)])).toBeUndefined()
    g.open()
    expect(await warming).toMatchObject({ ok: true, warm: true })
    w.gate = new Promise(() => {})
    expect(await Promise.race([run([{ do: 'prepare', frame: 'deck/unknown' }]), wait(30)])).toMatchObject({ ok: true, warm: false })
    // several are for later: answered at once, and nothing said of them
    const several = await Promise.race([run([{ do: 'prepare', frame: 'deck/close' }, { do: 'prepare', frame: 'deck/02-why' }]), wait(30)])
    expect(several).toMatchObject({ ok: true })
    expect(several).not.toHaveProperty('warm')
    // warmed as `play` would play it: a slide as a slide, on a board that allows it
    w.gate = null; w.log.length = 0
    w.slides.add('demo/slide'); w.plain.add('demo/screen')
    for (const frame of ['demo/slide', 'demo/screen']) await run([{ do: 'prepare', frame }])
    expect(w.log).toEqual(['warm demo/slide as slides', 'warm demo/screen'])
    // beside a move it is for later: nothing said of it
    expect(await run([{ do: 'play' }, { do: 'prepare', frame: 'deck/close' }])).not.toHaveProperty('warm')
  })
})

describe('the spotlight', () => {
  it('with a move before it: put on the new slide before that slide is seen, and once only', async () => {
    const { w, says } = world()
    w.candidate = true
    expect(await says([{ do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'price' }])).toBe('ok 2')
    expect(w.log).toEqual(['took the camera', 'enter - deck/06-price slides', 'lit price', 'on deck/06-price'])
  })
  it('in a deck already open: once the slide has landed; and the old one never stays over a slide without it', async () => {
    const { w, says } = world()
    await says([{ do: 'play', frame: 'deck/02-why' }])
    expect(await says([{ do: 'go', label: '6' }, { do: 'spotlight', on: 'price' }])).toBe('ok 2')
    expect(w.lit).toBe('price')
    expect(await says([{ do: 'go', n: 1 }, { do: 'spotlight', on: 'price' }])).toBe('missing at 1 after 1')
    expect(w.lit).toBe(null)
    await says([{ do: 'go', label: '6' }, { do: 'spotlight', on: 'price' }])
    await says([{ do: 'next' }])
    expect(w.lit).toBe(null)
  })
  it('answers only once the element shows', async () => {
    const { w, says } = world()
    await says([{ do: 'play', frame: 'deck/06-price' }])
    w.shows = false
    expect(await says([{ do: 'spotlight', on: 'price' }], { timeout: 200 })).toBe('timeout at 0 after 0')
    // a page in the background has nobody to show it to: at once, and it says so
    w.visible = false
    expect(await says([{ do: 'spotlight', on: 'price' }])).toBe('ok 1')
  })
  it('on the canvas: two copies are several, with their nodes; one is brought into sight', async () => {
    const { w, run, says } = world()
    expect(await run([{ do: 'spotlight', on: 'buy', frame: 'demo/two' }])).toMatchObject({ error: { code: 'several', options: [{ name: 'demo/two', node: 'n2' }, { name: 'demo/two', node: 'n2b' }] } })
    expect(await says([{ do: 'spotlight', on: 'buy', node: 'n2b' }])).toBe('ok 1')
    expect(w.log).toEqual(['load n2b', 'fit buy', 'lit buy'])
    expect(await says([{ do: 'zoom', on: 'buy' }])).toBe('missing at 0 after 0')
  })
})

describe('what ends a command', () => {
  it('the person\'s press or key, at once - and nothing lands after', async () => {
    for (const kind of ['press', 'key', 'go'] as const) {
      const { w, run } = world(), g = gate()
      await run([{ do: 'play' }])
      w.gate = g.p
      const a = run([{ do: 'go', n: 2 }, { do: 'ui', all: false }])
      await wait(10)
      w.did(kind)
      expect(await a).toMatchObject({ ok: false, done: 0, error: { code: 'interrupted', input: kind, step: 0 }, state: { frame: DECK[0] } })
      expect(w.ctxs.at(-1)!.signal.aborted).toBe(true)
      g.open(); await wait(10)
      expect(w.log.filter((x) => x.startsWith('on '))).toEqual([`on ${DECK[0]}`])
      expect(w.log).not.toContain('ui {"all":false}')
    }
  })
  it('a wheel: a camera or a scroll under way, never a slide on its way', async () => {
    const { w, run, says } = world(), g = gate(), c = gate()
    w.cameraGate = c.p
    const pan = run([{ do: 'pan', y: 1 }])
    await wait(10); w.did('wheel')
    expect(await pan).toMatchObject({ error: { code: 'interrupted', input: 'wheel' } })
    c.open()
    w.gate = g.p
    const slide = says([{ do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'price' }])
    await wait(10); w.did('wheel'); g.open()
    expect(await slide).toBe('ok 2')
  })
  it('a newer command from any door, and any newer navigation', async () => {
    const { w, run, says } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const old = run([{ do: 'go', n: 2 }], { door: 'a' }), newer = says([{ do: 'go', n: 3 }], { door: 'b' } as object)
    expect(await old).toMatchObject({ error: { code: 'superseded', step: 0 } })
    g.open()
    expect(await newer).toBe('ok 1')
    expect(w.log.filter((x) => x.startsWith('on '))).toEqual([`on ${DECK[0]}`, 'on deck/06-price'])
    const g2 = gate()
    w.gate = g2.p
    const third = run([{ do: 'go', n: 1 }])
    await wait(10); w.nav++   // a show, a link, Back
    expect(await third).toMatchObject({ error: { code: 'superseded' } })
    g2.open()
  })
  it('a spotlight a newer one overtook never puts the newer one out', async () => {
    const { w, run, says } = world()
    w.has['deck/06-price'] = ['price', 'late']
    await run([{ do: 'play', frame: 'deck/06-price' }])
    w.shows = false
    const old = run([{ do: 'spotlight', on: 'late' }])
    await wait(10)
    w.shows = true
    expect(await says([{ do: 'spotlight', on: 'price' }])).toBe('ok 1')
    expect(await old).toMatchObject({ error: { code: 'superseded' } })
    await wait(10)
    expect(w.lit).toBe('price')
  })
  it('reads and prepare end nothing; pointing and the UI take no navigation from the person', async () => {
    const { w, run, says } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const going = says([{ do: 'go', n: 3 }])
    await wait(10)
    expect(await says([{ do: 'state' }])).toBe('ok 1')
    const warm = says([{ do: 'prepare', frame: 'deck/close' }])
    const nav = w.nav
    g.open()
    expect(await going).toBe('ok 1')
    expect(await warm).toBe('ok 1')
    await says([{ do: 'ui', sidebar: true }]); await says([{ do: 'spotlight', on: 'price' }])
    expect(w.nav).toBe(nav)
  })
  it('its deadline: what was on screen stays, and nothing moves after', async () => {
    const { w, run } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const a = await run([{ do: 'go', n: 3 }], { timeout: 150 })
    expect(a).toMatchObject({ error: { code: 'timeout', step: 0 }, state: { frame: DECK[0] } })
    expect(a.ms).toBeLessThan(400)
    g.open(); await wait(10)
    expect(w.frame).toBe(DECK[0])
  })
  it('words typed while it runs: held, before the next effect', async () => {
    const { w, run } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const a = run([{ do: 'go', n: 3 }])
    await wait(10); w.held = 'words'; g.open()
    expect(await a).toMatchObject({ error: { code: 'held' }, state: { frame: DECK[0] } })
  })
  it('its door closed: that door\'s command alone', async () => {
    const { w, drive, run } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const a = run([{ do: 'go', n: 3 }], { door: 'http://localhost:1' })
    await wait(10)
    drive.close('http://localhost:2')
    expect(await Promise.race([a, wait(30)])).toBeUndefined()
    drive.close('http://localhost:1')
    expect(await a).toMatchObject({ error: { code: 'not-here' } })
    g.open()
  })
})

describe('retries', () => {
  it('the same id joins the run under way - it never ends it - then gets the same answer; another door\'s is another\'s', async () => {
    const { w, run } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const steps = [{ do: 'go', n: 3 }]
    const first = run(steps, { id: 'x' }), second = run(steps, { id: 'x' })
    await wait(10); g.open()
    const a = await first
    expect(a).toMatchObject({ ok: true })
    expect(await second).toBe(a)
    expect(await run(steps, { id: 'x' })).toBe(a)
    expect(w.log.filter((x) => x === 'on deck/06-price')).toHaveLength(1)
    expect(await run([{ do: 'go', n: 1 }], { id: 'x' })).toMatchObject({ error: { code: 'bad' } })
    expect(await run(steps, { id: 'x', motion: 'none' })).toMatchObject({ error: { code: 'bad' } })
    expect(await run([{ do: 'go', n: 1 }], { id: 'x', door: 'b' })).toMatchObject({ ok: true })
  })
})

describe('the boot, a stopped server, a locked board', () => {
  it('a command during the boot waits for it, then takes the camera; a newer one ends it there', async () => {
    const { w, run, says } = world(), b = gate()
    w.boot = b.p
    const a = run([{ do: 'open', board: 'x' }]), n = says([{ do: 'open', board: 'y' }])
    expect(await a).toMatchObject({ error: { code: 'superseded' } })
    await wait(10)
    expect(w.log).toEqual([])
    b.open()
    expect(await n).toBe('ok 1')
    expect(w.log).toEqual(['took the camera', 'open y'])
  })
  it('a failure on a canvas that stopped says so', async () => {
    const { w, says } = world()
    w.stopped = true
    expect(await says([{ do: 'play', frame: 'deck/broken' }])).toBe('stopped at 0 after 0')
  })
  it('a board with no way out: open and reset say locked; reset still puts the rest right', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.locked = true; w.log.length = 0
    expect(await run([{ do: 'open', board: 'x' }])).toMatchObject({ error: { code: 'locked', message: 'locked to this view' } })
    expect(await run([{ do: 'reset' }])).toMatchObject({ error: { code: 'locked' } })
    expect(w.log.filter((x) => x !== 'took the camera')).toEqual(['ui clear', 'clear'])
    w.locked = false
    expect(await run([{ do: 'reset' }])).toMatchObject({ ok: true, state: { mode: 'canvas' } })
    expect(w.log.slice(-3)).toEqual(['clear', 'left play', 'refit'])
  })
})

describe('inside a frame, and from behind', () => {
  it('scroll, click and type act on what plays; the canvas\'s moves wait until it is in front', async () => {
    const { w, says, run } = world()
    expect(await says([{ do: 'scroll', by: 1 }])).toBe('not-here at 0 after 0')
    await says([{ do: 'play', frame: 'deck/06-price' }])
    w.log.length = 0
    expect(await says([{ do: 'scroll', to: 'bottom' }, { do: 'scroll', by: 0.8 }, { do: 'click', on: 'price' }, { do: 'type', on: 'price', text: 'hi' }], { hands: true })).toBe('ok 4')
    expect(w.log).toEqual(['took the camera', 'scroll {"to":"bottom"}', 'scroll {"by":0.8}', 'free at 7,9', 'free at 7,9', 'dispatch', 'click at 7,9', 'free at 7,9', 'free at 7,9', 'type hi'])
    expect(await says([{ do: 'zoom', to: 'all' }])).toBe('not-here at 0 after 0')
    expect(await run([{ do: 'elements' }])).toMatchObject({ ok: true, elements: [{ name: 'price' }] })
  })
  it('elements on the canvas: the frame is loaded for it, the camera stays, and one that does not load is said', async () => {
    const { w, says } = world()
    w.nodes.push({ node: 'n-heavy', frame: 'demo/heavy' })
    expect(await says([{ do: 'elements', frame: 'demo/one' }])).toBe('ok 1')
    expect(await says([{ do: 'elements', node: 'n-heavy' }])).toBe('failed at 0 after 0')
    expect(w.log).toEqual(['load n1'])
  })
  it('a page in the background: done, and visible false', async () => {
    const { w, run } = world()
    w.visible = false
    expect(await run([{ do: 'play' }])).toMatchObject({ ok: true, visible: false })
  })
  it('motion none, and reduced motion, reach every effect', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }], { motion: 'none' })
    expect(w.ctxs.at(-1)!.still).toBe(true)
    await run([{ do: 'next' }])
    expect(w.ctxs.at(-1)!.still).toBe(false)
    vi.stubGlobal('matchMedia', () => ({ matches: true }))
    await run([{ do: 'next' }])
    expect(w.ctxs.at(-1)!.still).toBe(true)
    vi.unstubAllGlobals()
  })
})

describe('rights, and time, while it runs', () => {
  const slow = async (steps: unknown[], o: Record<string, unknown>, mid: (t: ReturnType<typeof world>) => void) => {
    const t = world(), g = gate()
    await t.run([{ do: 'play', frame: 'deck/01-open' }])
    t.w.gate = g.p
    const a = t.run([{ do: 'go', label: '6' }, ...steps], o)
    await wait(20); mid(t); g.open()
    return { t, a: await a }
  }
  it('hands taken back before its click: the click never runs', async () => {
    let hands = true
    const { t, a } = await slow([{ do: 'click', on: 'price' }], { hands: () => hands }, () => { hands = false })
    expect(a).toMatchObject({ ok: false, error: { code: 'no-hands' } })
    expect(t.w.log).not.toContain('click')
  })
  it('... and asked again right before it, after every wait, where only the asking finds out; silence is no', async () => {
    for (const [answer, code] of [[false, 'no-hands'], [null, 'stopped'], [true, null]] as const) {
      const asked: string[][] = []
      let log: string[] = []
      const { t, a } = await slow([{ do: 'click', on: 'price' }], { hands: true, fresh: async () => { asked.push([...log]); return answer } }, (x) => { log = x.w.log })
      if (code) {
        expect(a).toMatchObject({ ok: false, done: 1, error: { code, step: 1 } })
        expect(t.w.log).not.toContain('click at 7,9')
      } else {
        expect(a).toMatchObject({ ok: true })
        // one point, for the shell's hit-test (before the asking and after it) and for the press
        expect(t.w.log.slice(-3)).toEqual(['free at 7,9', 'dispatch', 'click at 7,9'])
      }
      // asked after the waits, the shell's hit-test already passed
      expect(asked).toHaveLength(1)
      expect(asked[0]!.at(-1)).toBe('free at 7,9')
    }
  })
  it('a command delivered too late never starts; one whose time passes while the page slept goes no further', async () => {
    const { w, run } = world()
    expect(await run([{ do: 'play' }], { by: Date.now() - 1 })).toMatchObject({ ok: false, done: 0, error: { code: 'timeout' } })
    expect(w.log).toEqual([])
    // nor does it end what runs
    const g = gate(); w.gate = g.p
    const runs = run([{ do: 'play' }])
    await run([{ do: 'ui', all: false }], { by: Date.now() - 1 })
    g.open()
    expect(await runs).toMatchObject({ ok: true })
    const now = vi.spyOn(Date, 'now')
    try {
      const at = performance.timeOrigin + performance.now()
      now.mockImplementation(() => at)
      const { t, a } = await slow([{ do: 'click', on: 'price' }], { hands: true, by: at + 60_000 }, () => { now.mockImplementation(() => at + 61_000) })
      expect(a).toMatchObject({ ok: false, error: { code: 'timeout' } })
      expect(t.w.log).not.toContain('click')
    } finally { now.mockRestore() }
  })
  it('the app\'s tab goes out of sight: what is left stops, and nothing starts until it is back', async () => {
    const shut = { ok: false as const, code: 'not-here' as const, message: 'another tab' }
    const { t, a } = await slow([{ do: 'ui', all: false }], {}, ({ w }) => { w.shut = shut; w.tellShut() })
    expect(a).toMatchObject({ ok: false, done: 0, error: { code: 'not-here' } })
    expect(t.w.log).not.toContain('ui {"all":false}')
    expect(await t.says([{ do: 'next' }])).toBe('not-here at 0 after 0')
    expect(await t.says([{ do: 'state' }])).toBe('ok 1')
  })
  it('stopped while its last step is being painted: done, and it says what stopped it', async () => {
    const { w, run } = world(), g = gate()
    w.paint = g.p
    const a = run([{ do: 'ui', all: false }])
    await wait(10); w.did('key')
    expect(await a).toMatchObject({ ok: false, done: 1, error: { code: 'interrupted', input: 'key', step: 0 } })
    g.open()
  })
})

describe('an id runs once, for the page\'s life', () => {
  it('hundreds of commands later, what came of it - with the state as it is now', async () => {
    const { w, run } = world(), steps = [{ do: 'ui', all: false }]
    await run(steps, { id: 'first' })
    for (let i = 0; i < 250; i++) await run([{ do: i % 2 ? 'state' : 'ui', ...(i % 2 ? {} : { all: true }) }])
    const ran = w.log.filter((x) => x === 'ui {"all":false}').length
    expect(await run(steps, { id: 'first' })).toMatchObject({ ok: true, done: 1, id: 'first', state: { board: 'main' } })
    expect(w.log.filter((x) => x === 'ui {"all":false}')).toHaveLength(ran)
    expect(await run([{ do: 'ui', all: true }], { id: 'first' })).toMatchObject({ error: { code: 'bad' } })
  })
  it('one still running is joined, whatever was asked meanwhile', async () => {
    const { w, run } = world(), g = gate()
    await run([{ do: 'play' }])
    w.gate = g.p
    const steps = [{ do: 'go', n: 3 }], a = run(steps, { id: 'slow' })
    for (let i = 0; i < 250; i++) await run([{ do: 'state' }])
    const b = run(steps, { id: 'slow' })
    g.open()
    expect(await b).toBe(await a)
    expect(w.log.filter((x) => x === 'on deck/06-price')).toHaveLength(1)
  })
})

describe('where a click leads', () => {
  const lead = async (follow: PlayOps['followed'], o = {}, step: object = { do: 'click', on: 'price' }) => {
    const t = world()
    await t.run([{ do: 'play', frame: 'deck/06-price' }])
    t.w.follow = follow
    t.w.leads = { went: 'mine' }
    return { t, a: await t.run([step], { hands: true, door: 'http://room', ...o }) }
  }
  it('is waited for; its error is the step\'s; and the command\'s end is its end', async () => {
    const there = gate()
    setTimeout(there.open, 60)
    const ok_ = await lead(async () => { await there.p; return { ok: true, surface: null as unknown as Surface } })
    expect(ok_.a).toMatchObject({ ok: true }); expect(ok_.a.ms).toBeGreaterThan(50)
    expect((await lead(async () => ({ ok: false, code: 'failed', message: 'threw: hunter2' }))).a).toMatchObject({ ok: false, error: { code: 'failed', step: 0 } })
    let ended = false
    const never: PlayOps['followed'] = (_went, ctx) => new Promise(() => { ctx.signal.addEventListener('abort', () => { ended = true }) })
    expect((await lead(never, { timeout: 150 })).a).toMatchObject({ ok: false, error: { code: 'timeout' } })
    expect(ended).toBe(true)
  })
  it('only what the press itself started is followed: a navigation of the person\'s is nobody\'s to wait for, or call off', async () => {
    const follow = vi.fn(async () => ({ ok: true as const, surface: null as unknown as Surface }))
    const t = world()
    await t.run([{ do: 'play', frame: 'deck/06-price' }])
    t.w.follow = follow
    await t.run([{ do: 'click', on: 'price' }], { hands: true })   // the person's link, or none: the dispatch started nothing
    expect(follow).not.toHaveBeenCalled()
    t.w.leads = { went: 'mine' }
    await t.run([{ do: 'click', on: 'price' }], { hands: true })
    expect(follow).toHaveBeenCalledWith({ went: 'mine' }, expect.anything())
  })
  it('a frame\'s own error is told to the token\'s holder, never to an embedding page', async () => {
    const { run } = world()
    expect(await run([{ do: 'play', frame: 'deck/broken' }], { door: 'server' })).toMatchObject({ error: { code: 'failed', message: 'it threw' } })
    const a = await run([{ do: 'play', frame: 'deck/broken' }], { door: 'http://room' })
    expect(a).toMatchObject({ error: { code: 'failed' } })
    expect(JSON.stringify(a)).not.toContain('threw')
  })
})

describe('what lies over it', () => {
  it('done behind something that covers the view is not visible; nothing is clicked or typed there', async () => {
    const { w, run, says } = world()
    await run([{ do: 'play', frame: 'deck/06-price' }])
    w.covered = true
    expect(await run([{ do: 'next' }, { do: 'back' }])).toMatchObject({ ok: true, visible: false })
    expect(await says([{ do: 'click', on: 'price' }], { hands: true })).toBe('failed at 0 after 0')
    w.covered = false; w.covers = 'a bar'
    expect(await says([{ do: 'type', on: 'price', text: 'x' }], { hands: true })).toBe('failed at 0 after 0')
    expect(w.log.filter((x) => /^click|^type/.test(x))).toEqual([])
  })
})

describe('the UI an agent hid', () => {
  const hidden = async (o = {}) => { const t = world(); await t.run([{ do: 'ui', all: false }, { do: 'play' }], o); t.w.log.length = 0; return t }
  const leaves = (w: ReturnType<typeof world>['w']) => { w.frame = null; w.changes() }
  it('stays hidden through the agent\'s own exit, open and the next deck', async () => {
    const { w, says } = await hidden()
    for (const steps of [[{ do: 'exit' }], [{ do: 'play', frame: 'deck/02-why' }], [{ do: 'open', board: 'other' }]] as Step[][]) expect(await says(steps)).toBe('ok 1')
    expect(w.log).not.toContain('ui clear')
    expect(w.hides).toBe(true)
  })
  it('is back when the person leaves play, with nothing running or over what runs', async () => {
    const a = await hidden()
    leaves(a.w)
    expect(a.w.hides).toBe(false)
    const b = await hidden(), g = gate()
    b.w.gate = g.p
    const going = b.run([{ do: 'go', n: 3 }])
    await wait(10); b.w.did('key'); leaves(b.w); g.open()
    await going
    expect(b.w.hides).toBe(false)
  })
  it('their Esc on the canvas brings it back and does only that; on a play still loading it does both; elsewhere it is theirs', async () => {
    const { w, drive, run } = await hidden()
    expect(drive.escape()).toBe(false)                        // in play: play's own way out
    expect(w.hides).toBe(true)
    await run([{ do: 'exit' }])
    w.covered = true
    expect([drive.escape(), w.hides]).toEqual([false, true])   // search's, a review's
    w.covered = false
    expect([drive.escape(), w.hides]).toEqual([true, false])
    expect(drive.escape()).toBe(false)                        // nothing hidden: an Esc like any other
    await run([{ do: 'ui', all: false }])
    w.entering = true
    expect([drive.escape(), w.hides]).toEqual([false, false])
  })
  it('what the person brings back is said; what a command, reset or a grant that ends brings back is not', async () => {
    const { w, drive, run } = await hidden({ door: 'http://room' })
    let told = 0
    drive.onPerson(() => { told++ })
    await run([{ do: 'exit' }]); await run([{ do: 'play' }])
    leaves(w)                                       // their Esc or Back out of play
    expect([w.hides, told]).toEqual([false, 1])
    await run([{ do: 'ui', all: false }])
    expect([drive.escape(), told]).toEqual([true, 2])   // their Esc on the canvas
    await run([{ do: 'ui', all: false }])
    w.taken()                                       // H, the toolbar, the sidebar's button: the mask says so
    expect(told).toBe(3)
    for (const steps of [[{ do: 'ui', all: true }], [{ do: 'ui', all: false }], [{ do: 'reset' }], [{ do: 'ui', all: false }, { do: 'play' }], [{ do: 'exit' }]] as Step[][]) await run(steps, { door: 'http://room' })
    drive.close('http://room')
    expect(told).toBe(3)
  })
  it('a show leaving play brings it back, and that is nobody\'s doing', async () => {
    const { w, drive } = await hidden()
    let told = 0
    drive.onPerson(() => { told++ })
    w.byShow = true
    leaves(w)
    w.taken()
    expect([w.hides, told]).toEqual([false, 0])
  })
  it('a command is busy until its answer is made, and says so in that very turn; a read is not', async () => {
    const { w, drive, run } = world(), g = gate()
    let heard = 0
    drive.onAnswer((door) => { heard++; expect([door, drive.busy()]).toEqual(['a', null]) })
    w.cameraGate = g.p
    const going = run([{ do: 'zoom', to: 'all' }])
    await wait(5)
    expect(drive.busy()).toBe('a')
    g.open()
    await going.then(() => expect(heard).toBe(1))
    await run([{ do: 'state' }])
    expect(heard).toBe(1)
  })
  it('what a command brings back of the UI while it runs is never the person\'s: the same mark as a show\'s', async () => {
    const { w, drive, run } = await hidden()
    await run([{ do: 'exit' }])
    let told = 0
    drive.onPerson(() => { told++ })
    const g = gate()
    w.cameraGate = g.p
    const going = run([{ do: 'zoom', to: 'all' }])
    await wait(5)
    w.taken()                    // the mask's own report, while the command runs
    expect(told).toBe(0)
    g.open(); await going
    w.taken()
    expect(told).toBe(1)
  })
  it('the device the person picks is theirs, said as the UI they bring back; never while a command runs', async () => {
    const { w, drive, run } = world()
    let told = 0
    drive.onPerson(() => { told++ })
    expect((await run([{ do: 'play' }])).state).toMatchObject({ device: 'fill' })
    w.picked()
    expect(told).toBe(1)
    const g = gate()
    w.gate = g.p
    const going = run([{ do: 'next' }])
    await wait(5); w.picked(); g.open(); await going
    expect(told).toBe(1)
  })
  it('an id is its door\'s whatever the grant: sent again under a renewed one it runs once; what it hid goes with its grant', async () => {
    const { w, drive, run } = world()
    const first = await run([{ do: 'ui', all: false }], { door: 'http://room', grant: 'g1', id: 'same' })
    const n = w.log.length
    expect(await run([{ do: 'ui', all: false }], { door: 'http://room', grant: 'g2', id: 'same' })).toEqual(first)
    expect(w.log.length).toBe(n)
    drive.close('http://room')
    expect(w.hides).toBe(true)
    drive.close('g1')
    expect(w.hides).toBe(false)
  })
  it('goes with the page that hid it, and only with that one', async () => {
    const { w, drive } = await hidden({ door: 'http://room' })
    drive.close('http://other')
    expect(w.hides).toBe(true)
    drive.close('http://room')
    expect(w.hides).toBe(false)
  })
})

describe('a drawing that is playing', () => {
  it('closes only once what comes next is there; one that cannot be saved is said, by reset too', async () => {
    const { w, run } = world()
    w.drawing = 'pad/sketch'
    expect(await run([{ do: 'play', frame: 'deck/broken' }])).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(w.drawing).toBe('pad/sketch')
    w.unsaved = true
    expect(await run([{ do: 'reset' }])).toMatchObject({ ok: false, error: { code: 'failed', message: 'not saved yet' } })
    expect(w.log).toContain('refit')                          // the rest is put right all the same
    expect(await run([{ do: 'open', board: 'x' }])).toMatchObject({ ok: false, error: { message: 'not saved yet' } })
    w.unsaved = false
    expect(await run([{ do: 'play', frame: 'deck/02-why' }])).toMatchObject({ ok: true })
    expect(w.log.slice(-2)).toEqual(['on deck/02-why', 'left the drawing'])
  })
})

describe('`play` with no `as`', () => {
  it('a slide plays as a slide on any board that allows it; another frame as the board does', async () => {
    const { w, run } = world(), as = () => w.log.filter((x) => x.startsWith('enter')).at(-1)
    w.plain.add('demo/one')
    await run([{ do: 'play', frame: 'deck/02-why' }]); expect(as()).toBe('enter - deck/02-why slides')
    await run([{ do: 'play', frame: 'demo/one' }]); expect(as()).toBe('enter - demo/one -')
    await run([{ do: 'play', frame: 'deck/02-why', as: 'prototype' }]); expect(as()).toBe('enter - deck/02-why prototype')
    await run([{ do: 'play', frame: 'deck/02-why', board: 'locked' }]); expect(as()).toBe('enter locked deck/02-why -')
    // made a moment ago, not known here yet: as the deck it joins
    await run([{ do: 'play', frame: 'deck/02-why' }])
    await run([{ do: 'play', frame: 'deck/07-new' }]); expect(as()).toBe('enter - deck/07-new slides')
  })
})

describe('round two', () => {
  it('a read and a warm-up have the time that is left, never a fresh one; a state read leaves no timer behind', async () => {
    const { w, run } = world(), g = gate()
    w.gate = g.p
    const a = await run([{ do: 'prepare', frame: 'deck/close' }], { by: Date.now() + 40 })
    expect(a).toMatchObject({ ok: false, error: { code: 'timeout' } })
    expect(a.ms).toBeLessThan(200)
    g.open()
    const timers = vi.spyOn(globalThis, 'setTimeout')
    try { expect(await run([{ do: 'state' }])).toMatchObject({ ok: true }); expect(timers).not.toHaveBeenCalled() } finally { timers.mockRestore() }
  })
  it('a read\'s id is never taken by another command, however long ago', async () => {
    const { w, run } = world()
    await run([{ do: 'state' }], { id: 'look' })
    for (let i = 0; i < 120; i++) await run([{ do: 'state' }])
    expect(await run([{ do: 'ui', all: false }], { id: 'look' })).toMatchObject({ error: { code: 'bad' } })
    expect(w.log).not.toContain('ui {"all":false}')
    expect(await run([{ do: 'state' }], { id: 'look' })).toMatchObject({ ok: true, id: 'look' })
  })
  it('each part of the UI is the one who hid it: a grant that ends takes back its own; the folders are nobody\'s', async () => {
    const { w, run, drive } = world()
    await run([{ do: 'ui', sidebar: false }], { door: 'http://room' })
    await run([{ do: 'ui', folders: false }], { door: 'server' })
    drive.close('server')
    expect(w.log.filter((x) => x.startsWith('ui clear'))).toEqual([])
    drive.close('http://room')
    expect(w.log.at(-1)).toBe('ui clear sidebar')
    await run([{ do: 'ui', pins: false, toolbar: false }], { door: 'http://room' })
    await run([{ do: 'ui', toolbar: true }], { door: 'server' })
    drive.close('http://room')
    expect(w.log.at(-1)).toBe('ui clear pins')
  })
  it('the frame\'s own words go to the dev token\'s holder, never to an embedding page', async () => {
    const { run } = world()
    expect(await run([{ do: 'open', frame: 'bad/x' }], { door: 'server' })).toMatchObject({ error: { message: 'bad/x shows an error: Error: hunter2' } })
    const a = await run([{ do: 'open', frame: 'bad/x' }], { door: 'http://room' })
    expect(a).toMatchObject({ error: { message: 'bad/x shows an error' } })
  })
  it('its deadline goes with it to the stage, and with the press', async () => {
    const { w, run } = world()
    await run([{ do: 'play', frame: 'deck/06-price' }])
    const by = Date.now() + 5000
    await run([{ do: 'next' }], { by })
    expect(w.ctxs.at(-1)!.by).toBe(by)
    await run([{ do: 'back' }])
    await run([{ do: 'click', on: 'price' }], { hands: true, by })
    // the press is dispatched under the command's own deadline: what it starts commits before it, or never
    expect(w.pressCtx!.by).toBe(by)
    expect(w.log.slice(-2)).toEqual(['dispatch', 'click at 7,9'])
  })
})

describe('round three', () => {
  it('a permission check nobody answered stays `stopped`, though the rights it left say no hands meanwhile', async () => {
    let silent = false
    const { t, a } = await (async () => {
      const t = world(), g = gate()
      await t.run([{ do: 'play', frame: 'deck/01-open' }])
      t.w.gate = g.p
      const a = t.run([{ do: 'go', label: '6' }, { do: 'click', on: 'price' }], { hands: () => !silent, fresh: async () => { silent = true; await wait(150); return null } })
      await wait(20); g.open()
      return { t, a: await a }
    })()
    expect(a).toMatchObject({ ok: false, done: 1, error: { code: 'stopped', step: 1 } })
    expect(t.w.log).not.toContain('click at 7,9')
  })
})

describe('spec 48 Part F: what the viewer sees', () => {
  it('the state says the view of what plays - none on the canvas; scroll hands its align on', async () => {
    const { w, run } = world()
    expect((await run([{ do: 'state' }])).state!.view).toBeNull()
    await run([{ do: 'play', frame: 'deck/06-price' }])
    expect((await run([{ do: 'state' }])).state!.view).toEqual({ w: 1280, h: 720, top: 0, height: 2000 })
    expect(await run([{ do: 'scroll', to: 'price', align: 'nearest' }])).toMatchObject({ ok: true })
    expect(w.log.at(-1)).toBe('scroll {"to":{"name":"price","at":"deck/06-price"},"align":"nearest"}')
    expect(await run([{ do: 'scroll', to: 'price' }])).toMatchObject({ ok: true })
    expect(w.log.at(-1)).toBe('scroll {"to":{"name":"price","at":"deck/06-price"}}')
  })
})

describe('spec 48: settle', () => {
  it('a move that leaves a slide playing waits for it to be still, and says so; without settle nothing waits, no word', async () => {
    const { w, run } = world(), g = gate()
    expect(await run([{ do: 'play' }])).not.toHaveProperty('settled')
    expect(w.stills).toEqual([])
    w.still = g.p
    let answered = false
    const a = run([{ do: 'next' }], { settle: true }).then((x) => { answered = true; return x })
    await wait(30)
    expect(answered).toBe(false)
    g.open()
    expect(await a).toMatchObject({ ok: true, settled: true, state: { frame: DECK[1] } })
    expect(w.log.slice(-2)).toEqual([`on ${DECK[1]}`, `still? ${DECK[1]}`])
    // play, go and back too; the same showing throughout
    for (const steps of [[{ do: 'go', n: 3 }], [{ do: 'back' }], [{ do: 'play', frame: 'deck/close' }]]) expect(await run(steps, { settle: true })).toMatchObject({ ok: true, settled: true })
    const { same } = w.stills.at(-1)!
    expect(same()).toBe(true)
    w.frame = null   // nothing plays any more: no longer what the command left
    expect(same()).toBe(false)
  })
  it('a move with a step after it - the documented [play, spotlight] - waits too, on the frame left playing; none left playing, no word', async () => {
    const { w, run } = world(), g = gate()
    w.still = g.p
    let answered = false
    const a = run([{ do: 'play', frame: 'deck/06-price' }, { do: 'spotlight', on: 'price' }], { settle: true }).then((x) => { answered = true; return x })
    await wait(30)
    expect(answered).toBe(false)
    g.open()
    expect(await a).toMatchObject({ ok: true, done: 2, settled: true, state: { frame: 'deck/06-price', spotlight: 'price' } })
    expect(w.log.at(-1)).toBe('still? deck/06-price')
    w.still = Promise.resolve()
    expect(await run([{ do: 'next' }, { do: 'spotlight', off: true }], { settle: true })).toMatchObject({ ok: true, settled: true })
    // the move, then out of play: nothing is playing to be still
    const out = await run([{ do: 'next' }, { do: 'exit' }], { settle: true })
    expect(out).toMatchObject({ ok: true, done: 2 })
    expect(out).not.toHaveProperty('settled')
  })
  it('capped by what is left of its time, less 250 ms, and by 4 s: settled false - never a timeout', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.still = new Promise(() => {})
    const t0 = Date.now()
    const a = await run([{ do: 'next' }], { settle: true, timeout: 600 })
    expect(a).toMatchObject({ ok: true, settled: false })
    expect(Date.now() - t0).toBeLessThan(600)
    expect(w.stills.at(-1)!.by).toBeLessThanOrEqual(t0 + 600 - 250 + 5)
    // with all the time there is: 4 s at most
    const t1 = Date.now()
    w.still = Promise.resolve()
    await run([{ do: 'next' }], { settle: true })
    expect(w.stills.at(-1)!.by - t1).toBeLessThanOrEqual(4000 + 5)
    expect(w.stills.at(-1)!.by - t1).toBeGreaterThan(3900)
  })
  it('the person, or a newer command, still ends it at once', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.still = new Promise(() => {})
    const a = run([{ do: 'next' }], { settle: true })
    await wait(20)
    w.did('press')
    expect(await a).toMatchObject({ ok: false, done: 1, error: { code: 'interrupted', input: 'press' } })
    const b = run([{ do: 'next' }], { settle: true })
    await wait(20)
    const c = run([{ do: 'back' }])
    expect(await b).toMatchObject({ ok: false, error: { code: 'superseded' } })
    expect(await c).toMatchObject({ ok: true })
  })
  it('its own deadline: the command\'s passing meanwhile (a page that slept, a late frame) is settled false - never a timeout', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.still = new Promise(() => {})
    const now = vi.spyOn(Date, 'now'), t0 = Date.now()
    try {
      const a = run([{ do: 'next' }], { settle: true, timeout: 1000 })
      await wait(30)
      now.mockImplementation(() => t0 + 60_000)   // the clock jumps past the command's deadline while it settles
      await wait(150)                              // ...and the command's own watch looks meanwhile
      now.mockRestore()
      expect(await a).toMatchObject({ ok: true, settled: false, state: { frame: DECK[1] } })
    } finally { now.mockRestore() }
  })
  it('the phase starts as the last step succeeds: the command\'s deadline passing as it looks is no timeout', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.still = Promise.resolve()
    const now = vi.spyOn(Date, 'now'), t0 = Date.now()
    let jump = false, covered = false
    Object.defineProperty(w, 'covered', { configurable: true, get: () => { if (jump) now.mockImplementation(() => t0 + 60_000); return covered }, set: (v) => { covered = v } })
    try {
      const a = run([{ do: 'next' }], { settle: true, timeout: 1000 })
      jump = true
      expect(await a).toMatchObject({ ok: true, done: 1 })
    } finally { now.mockRestore() }
  })
  it('a navigation as the cap comes is the answer: superseded, never settled false', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    w.still = new Promise(() => {})
    const a = run([{ do: 'next' }], { settle: true, timeout: 600 })
    setTimeout(() => { w.nav++ }, 330)   // between the command's own looks, just before its settle cap
    expect(await a).toMatchObject({ ok: false, done: 1, error: { code: 'superseded' } })
  })
  it('what it ends on is checked: another showing is superseded; nothing playing, or covered, says nothing', async () => {
    const { w, run } = world()
    await run([{ do: 'play' }])
    let g = gate(); w.still = g.p
    let a = run([{ do: 'next' }], { settle: true })
    await wait(20); w.seq = 2; g.open()
    expect(await a).toMatchObject({ ok: false, done: 1, error: { code: 'superseded' } })
    g = gate(); w.still = g.p
    a = run([{ do: 'next' }], { settle: true })
    await wait(20); w.covered = true; g.open()
    const covered = await a
    expect(covered).toMatchObject({ ok: true, visible: false })
    expect(covered).not.toHaveProperty('settled')
    // covered and replaced meanwhile: replaced first
    w.covered = false
    g = gate(); w.still = g.p
    a = run([{ do: 'next' }], { settle: true })
    await wait(20); w.covered = true; w.seq = 3; g.open()
    expect(await a).toMatchObject({ ok: false, error: { code: 'superseded' } })
    w.covered = false
    g = gate(); w.still = g.p
    a = run([{ do: 'next' }], { settle: true })
    await wait(20); w.frame = null; g.open()
    expect(await a).not.toHaveProperty('settled')
  })
  it('only a command that leaves something playing, in a page the person sees, carries it; motion none is still at once', async () => {
    const { w, run } = world()
    w.still = new Promise(() => {})
    for (const steps of [[{ do: 'zoom', to: 'all' }], [{ do: 'state' }], [{ do: 'ui', all: false }]]) expect(await run(steps, { settle: true })).not.toHaveProperty('settled')
    // the last step leaves the canvas
    expect(await run([{ do: 'exit' }], { settle: true })).not.toHaveProperty('settled')
    w.visible = false
    expect(await run([{ do: 'play' }], { settle: true })).not.toHaveProperty('settled')
    w.visible = true
    const n = w.stills.length
    expect(await run([{ do: 'go', n: 2 }], { settle: true, motion: 'none' })).toMatchObject({ ok: true, settled: true })
    expect(w.stills.slice(n).map((x) => x.still)).toEqual([true])
  })
})

describe('round four', () => {
  it('a lookup that answers after the deadline is the deadline\'s: timeout, not what it found', async () => {
    const { w, run } = world()
    const now = vi.spyOn(Date, 'now'), t0 = Date.now()
    now.mockImplementation(() => t0)
    try {
      w.beforeMissing = () => now.mockImplementation(() => t0 + 60_000)
      expect(await run([{ do: 'open', frame: 'slow/miss' }])).toMatchObject({ ok: false, error: { code: 'timeout' } })
    } finally { now.mockRestore() }
  })
})
