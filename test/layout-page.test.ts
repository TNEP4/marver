import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'

/**
 * Spec 45 on the page (slice P), the shell's own store in node, its dev server faked: arranged boards (P1), the
 * automatic tidies gated (P2), reloads that keep the view (P3, the store's half - the camera's is the browser case in
 * layout-page-browser.test.ts), the tidied toast (P4), the switch off (P5), the rebase of the owner's moves on a 409
 * (Codex r4-1), newcomers repaired (r4-5), note heights reported (L14) and a session capture's registration (r4-2).
 */

const CFG = vi.hoisted(() => ({
  viewports: { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } },
  themes: ['light', 'dark'], noTheme: false,
  jam: { chime: true, capture: 'confirm', layout: true } as { chime: boolean; capture: string; layout?: boolean } | null,
}))
vi.mock('virtual:sh-config', () => ({ default: CFG }))
vi.mock('virtual:sh-data', () => ({ default: null }))
const g = globalThis as Record<string, unknown>
g.addEventListener ??= () => {}
g.removeEventListener ??= () => {}
g.window ??= globalThis
g.document ??= { cookie: '', querySelector: () => null, querySelectorAll: () => [], addEventListener: () => {}, visibilityState: 'visible' }
g.location ??= { origin: 'http://localhost', hash: '', pathname: '/', search: '' }
g.CSS ??= { escape: (x: string) => x }

// ---- the dev server, faked: board files, the manifest, the writes it took -------------------------------------------

const sha = (t: string) => createHash('sha256').update(t).digest('hex')
const files = new Map<string, string>()
const puts: { board: string; body: any; status: number }[] = []
const posts: { path: string; body: any }[] = []
let manifest: { frames: any[]; scenes: any[] } = { frames: [], scenes: [] }
/** how long the capture-open answer takes, ms (Infinity: never) */
let openDelay = 0
const write = (name: string, board: unknown) => files.set(name, JSON.stringify(board, null, 2) + '\n')
const read = (name: string) => JSON.parse(files.get(name)!)
const answer = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

g.fetch = async (url: string, init: RequestInit = {}) => {
  const path = String(url)
  if (path === '/design/manifest.json') return answer(manifest)
  const m = /^\/__mv\/api\/(.+)$/.exec(path)
  const api = m?.[1] ?? ''
  if (api === 'sizes') return answer({ heights: {}, measuring: [] })
  // a sealed draft capture on board `deck`, to resume (Codex code r1 #3)
  if (api.startsWith('jam/capture?id=')) return answer({ sealed: true, record: { format: 'marver.jam.capture', v: 1, id: decodeURIComponent(api.slice(15)), context: { canvas: 'c', board: 'deck', session: 'sess-r' }, view: {}, timeline: [], pictures: [] } })
  const b = /^boards\/([\w-]+)$/.exec(api)
  if (b && (!init.method || init.method === 'GET')) {
    const t = files.get(b[1])
    return answer(t ? { board: JSON.parse(t), sha256: sha(t) } : { board: null })
  }
  if (b && init.method === 'PUT') {
    const body = JSON.parse(String(init.body))
    const cur = files.get(b[1]) ?? ''
    if (cur && body.baseHash !== sha(cur)) { puts.push({ board: b[1], body, status: 409 }); return answer({ error: 'board changed on disk', board: JSON.parse(cur), sha256: sha(cur) }, 409) }
    // the server keeps the author fields a page save leaves out (boards.ts AUTHOR_FIELDS: `tidied` among them)
    const next = { ...body.board }
    if (cur && next.tidied === undefined && JSON.parse(cur).tidied) next.tidied = JSON.parse(cur).tidied
    const text = JSON.stringify(next, null, 2) + '\n'
    files.set(b[1], text)
    puts.push({ board: b[1], body, status: 200 })
    return answer({ sha256: sha(text) })
  }
  if (init.method === 'POST') {
    const body = JSON.parse(String(init.body ?? '{}'))
    posts.push({ path: api, body })
    if (api === 'jam/capture-open') {
      if (openDelay === Infinity) return new Promise<Response>(() => {})
      if (openDelay) await new Promise((r) => setTimeout(r, openDelay))
      return answer({ ok: true })
    }
    return answer({ ok: true })
  }
  return answer({})
}

const { useStore, layoutOn, DISK_WON, MOVE_KEPT, MOVE_LOST } = await import('../src/client/shell/store.ts')
const { canvasCtl } = await import('../src/client/shell/canvas/ctl.ts')
const { noteColumnKey } = await import('../src/shared/board-geometry.ts')
const st = () => useStore.getState()
// the page's first load is its boot: every load after it is a switch or a reload
write('zz-elsewhere', { version: 1, name: 'zz-elsewhere', auto: false, nodes: [] })
useStore.setState({ board: 'zz-elsewhere' })
await st().boot()

// ---- fixtures ------------------------------------------------------------------------------------------------------

const frame = (id: string, extra: Record<string, unknown> = {}) => ({ id, file: `design/scenes/${id}.tsx`, kind: 'tsx', scene: id.split('/')[0], viewport: 'mobile', ...extra })
/** a deck of three phone frames in one scene, laid out by its recipe; 02 carries a note */
const DECK_FRAMES = [frame('d/01'), frame('d/02', { note: 'why 02' }), frame('d/03')]
const SCENES = [{ name: 'd', frames: 3 }, { name: 'e', frames: 1 }, { name: 'v', frames: 2 }]
/** positions no tidy would give: the owner's own */
const HAND = [{ key: 'a', frame: 'd/01', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'd/02', x: 3000, y: 1500, w: 390, h: 844 }, { key: 'c', frame: 'd/03', x: 6000, y: 0, w: 390, h: 844 }]
const deck = (extra: Record<string, unknown> = {}, nodes: unknown[] = HAND) => ({ version: 1, name: 'deck', auto: false, layout: { rows: [['d']] }, nodes, ...extra })
const pos = () => Object.fromEntries(st().nodes.map((n) => [n.key, [n.x, n.y]]))
const lastPut = (board = 'deck') => puts.filter((p) => p.board === board).at(-1)

/** Open `name` from the file as it is now (a switch from another board, so nothing carries over). */
async function open(name: string) {
  if (st().board === name) useStore.setState({ board: 'zz-elsewhere' })
  if (!files.has('zz-elsewhere')) write('zz-elsewhere', { version: 1, name: 'zz-elsewhere', auto: false, nodes: [] })
  // the manifest the page holds is the one the server has: a switch merges a newer one it already had (applyManifest)
  useStore.setState({ dirty: false, manifest: structuredClone(manifest) as never })
  await st().switchBoard(name)
  expect(st().board).toBe(name)
}

beforeEach(() => {
  vi.useFakeTimers()
  CFG.jam = { chime: true, capture: 'confirm', layout: true }
  manifest = { frames: [...DECK_FRAMES, frame('e/01'), frame('v/a-x', { variantGroup: 'v/x' }), frame('v/b-x', { variantGroup: 'v/x' })], scenes: SCENES }
  files.clear(); puts.length = 0; posts.length = 0
  useStore.setState({ toasts: [], selection: [], gesture: false })
  canvasCtl.holdView = () => {}
})
afterEach(async () => {
  await vi.advanceTimersByTimeAsync(5000)   // a pending save or reflow of this test lands in this test
  vi.useRealTimers()
})

describe('P1 arranged: a drag sets it, a save keeps it, only U clears it', () => {
  it('a drag on a composed board sets arranged and says so once; the save writes it; a reload reads it; U clears it', async () => {
    write('deck', deck())
    await open('deck')
    expect(st().arranged).toBe(false)
    st().moveNode('a', 10, 20)
    st().moveNode('a', 11, 21)
    expect(st().arranged).toBe(true)
    expect(st().toasts.filter((t) => t.text.startsWith('You moved a frame')).map((t) => t.text)).toEqual(["You moved a frame, so Marver now leaves Deck's layout to you. Press Tidy (U) to hand it back."])
    await vi.advanceTimersByTimeAsync(600)
    expect(lastPut()?.body.board.arranged).toBe(true)
    expect(read('deck').arranged).toBe(true)
    // read back
    await open('deck')
    expect(st().arranged).toBe(true)
    // the page's own reflow and the owner's device view do not clear it
    st().setDeviceView('desktop')
    expect(st().arranged).toBe(true)
    st().setDeviceView(null)
    // U does
    st().tidyByHand()
    expect(st().arranged).toBe(false)
    await vi.advanceTimersByTimeAsync(600)
    expect(read('deck').arranged).toBeUndefined()
  })

  it('a group drag sets it too; on the Not on a board view nothing is set', async () => {
    write('deck', deck())
    await open('deck')
    st().moveSelectedBy(5, 5, { a: { x: 0, y: 0 }, b: { x: 3000, y: 1500 } })
    expect(st().arranged).toBe(true)
  })
})

describe('P2 the gate: on an arranged board no automatic tidy moves a frame, and each still saves', () => {
  it('a resize ending on a recipe board', async () => {
    write('deck', deck({ arranged: true }))
    await open('deck')
    const before = pos()
    st().setGesture(true)
    st().resizeNode('a', 420, 844)
    st().setGesture(false)
    await vi.advanceTimersByTimeAsync(600)
    expect(pos()).toEqual(before)
    expect(lastPut()?.body.board.nodes.find((n: any) => n.key === 'a')).toMatchObject({ x: 0, y: 0, w: 420 })
  })

  it('a board switch with a resize pending', async () => {
    write('deck', deck({ arranged: true }))
    await open('deck')
    const before = pos()
    st().setGesture(true)
    st().resizeNode('a', 430, 844)
    useStore.setState({ gesture: false })   // the switch comes before the gesture's end hook
    write('other', { version: 1, name: 'other', auto: false, nodes: [] })
    await st().switchBoard('other')
    const saved = read('deck').nodes
    expect(saved.map((n: any) => [n.key, n.x, n.y])).toEqual(Object.entries(before).map(([k, [x, y]]) => [k, x, y]))
    expect(saved[0].w).toBe(430)
  })

  it('a note reflow (a long note measured beside a cramped neighbour)', async () => {
    // 02's note room (284 px in front of it) holds 01's card
    const cramped = [{ key: 'a', frame: 'd/01', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'd/02', x: 500, y: 0, w: 390, h: 844 }, { key: 'c', frame: 'd/03', x: 6000, y: 0, w: 390, h: 844 }]
    write('deck', deck({ arranged: true }, cramped))
    await open('deck')
    const before = pos()
    st().noteMeasured('b', 2000)
    await vi.advanceTimersByTimeAsync(2000)
    expect(pos()).toEqual(before)
    // the same board not arranged: the reflow makes the room (it loads tidied already: undo that first)
    write('deck', deck({}, cramped))
    await open('deck')
    expect(pos().b[0] - pos().a[0]).toBeGreaterThan(390 + 284)
  })

  it('a load with a positionless node: the node is parked clear of every card, nothing else moves, and it saves', async () => {
    write('deck', deck({ arranged: true }, [...HAND, { key: 'e', frame: 'e/01' }]))
    await open('deck')
    const p = pos()
    expect({ a: p.a, b: p.b, c: p.c }).toEqual({ a: [0, 0], b: [3000, 1500], c: [6000, 0] })
    const e = st().nodes.find((n) => n.key === 'e')!
    for (const n of st().nodes) if (n !== e) expect(e.x >= n.x + n.w || e.x + e.w <= n.x || e.y >= n.y + n.h + 28 || e.y + e.h + 28 <= n.y, `e clear of ${n.key}`).toBe(true)
    expect(st().dirty).toBe(true)
    await vi.advanceTimersByTimeAsync(600)
    expect(read('deck').nodes.find((n: any) => n.key === 'e')).toMatchObject({ x: e.x, y: e.y })
  })

  it('a hand board (no recipe) with a positionless node parks it too; a board with no positions at all is laid out', async () => {
    write('hand', { version: 1, name: 'hand', auto: false, nodes: [...HAND, { key: 'e', frame: 'e/01' }] })
    await open('hand')
    expect(pos()).toMatchObject({ a: [0, 0], b: [3000, 1500], c: [6000, 0] })
    write('bare', { version: 1, name: 'bare', auto: false, nodes: [{ frame: 'd/01' }, { frame: 'd/02' }, { frame: 'd/03' }] })
    await open('bare')
    const xs = st().nodes.map((n) => n.x)
    expect(new Set(xs).size).toBe(3)   // laid out in a row, not stacked
  })

  it('U, a device view and a size preset still tidy an arranged board', async () => {
    write('deck', deck({ arranged: true }))
    await open('deck')
    const hand = pos()
    st().setDeviceView('desktop')
    expect(pos()).not.toEqual(hand)
    st().setDeviceView(null)
    await open('deck')
    useStore.setState({ selection: ['a'] })
    st().resizeSelected('desktop')
    expect(pos()).not.toEqual(hand)
    await open('deck')
    st().tidyByHand()
    expect(pos()).not.toEqual(hand)
  })

  it('a board that is not arranged: an automatic tidy whose layout would run over a held card moves nothing', async () => {
    // b is held where the recipe puts a's lane
    const nodes = [{ key: 'a', frame: 'd/01', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'd/02', x: 700, y: 0, w: 390, h: 844, placed: true }, { key: 'c', frame: 'd/03', x: 6000, y: 0, w: 390, h: 844 }]
    write('deck', deck({}, nodes))
    await open('deck')
    const before = pos()
    st().setGesture(true)
    st().resizeNode('c', 420, 844)
    st().setGesture(false)
    await vi.advanceTimersByTimeAsync(600)
    expect(pos()).toEqual(before)
    // free of the held card, the same resize end does tidy
    write('deck', deck({}, nodes.map((n) => (n.key === 'b' ? { ...n, x: 90000 } : n))))
    await open('deck')
    st().setGesture(true)
    st().resizeNode('c', 420, 844)
    st().setGesture(false)
    expect(pos().c[0]).not.toBe(6000)
  })
})

describe('P3 reloads keep the view (the store\'s half)', () => {
  it('a disk or save-conflict reload asks the canvas to hold its view just before the board commits; others do not; nothing waits', async () => {
    write('deck', deck())
    await open('deck')
    const calls: string[] = []
    canvasCtl.holdView = () => { calls.push(`hold:${st().nodes.find((n) => n.key === 'a')!.x}`) }
    write('deck', deck({}, HAND.map((n) => ({ ...n, x: n.x + 100 }))))
    expect(await st().boot(undefined, 'disk')).toBe(true)
    // held with the board as it was on screen, then the new one committed
    expect(calls).toEqual(['hold:0'])
    expect(pos().a).toEqual([100, 0])
    write('deck', deck({}, HAND.map((n) => ({ ...n, x: n.x + 200 }))))
    await st().boot(undefined, 'save-conflict')
    expect(calls).toEqual(['hold:0', 'hold:100'])
    await st().boot(undefined, 'app-shown')
    expect(calls.length).toBe(2)
  })
})

describe('P4 the tidied toast', () => {
  it('shows once per tidied.at, on a reload - opening the board only learns it', async () => {
    write('deck', deck({ tidied: { at: '2026-12-05T10:00:00Z', why: 'first' } }))
    await open('deck')
    const said = () => st().toasts.filter((t) => t.text.startsWith('Your session tidied')).map((t) => t.text)
    expect(said()).toEqual([])
    write('deck', deck({ tidied: { at: '2026-12-05T11:00:00Z', why: 'bands back in order' } }))
    await st().boot(undefined, 'disk')
    expect(said()).toEqual(['Your session tidied Deck: bands back in order'])
    write('deck', deck({ tidied: { at: '2026-12-05T11:00:00Z', why: 'bands back in order' }, title: 'Deck' }))
    await st().boot(undefined, 'disk')
    expect(said()).toHaveLength(1)
  })
})

describe('P5 off: jam.layout false, Live Jam off, and a published canvas (layout-page-published.test.ts)', () => {
  for (const [name, jam] of [['jam.layout false', { chime: true, capture: 'confirm', layout: false }], ['Live Jam off', null]] as const) {
    it(`${name}: a drag sets nothing, a note reflow runs on a dragged recipe board, a reload does not anchor, no note height is sent`, async () => {
      CFG.jam = jam
      expect(layoutOn()).toBe(false)
      const cramped = [{ key: 'a', frame: 'd/01', x: 0, y: 0, w: 390, h: 844 }, { key: 'b', frame: 'd/02', x: 3000, y: 0, w: 390, h: 844 }, { key: 'c', frame: 'd/03', x: 6000, y: 0, w: 390, h: 844 }]
      write('deck', deck({}, cramped))
      await open('deck')
      st().moveNode('a', 2800, 0)   // into b's note room
      expect(st().arranged).toBe(false)
      expect(st().toasts.some((t) => t.text.startsWith('You moved a frame'))).toBe(false)
      st().noteMeasured('b', 2000)
      await vi.advanceTimersByTimeAsync(3000)
      expect(pos().a).not.toEqual([2800, 0])   // the reflow made room, as 0.44
      expect(read('deck').arranged).toBeUndefined()
      let held = 0
      canvasCtl.holdView = () => { held++ }
      write('deck', deck({}, cramped.map((n) => ({ ...n, y: 50 }))))
      await st().boot(undefined, 'disk')
      expect(held).toBe(0)
      expect(posts.filter((p) => p.path === 'layout/note-heights')).toEqual([])
    })
  }

  it('off, an arranged flag in the file is kept by saves and does not stop the page\'s tidies', async () => {
    CFG.jam = { chime: true, capture: 'confirm', layout: false }
    write('deck', deck({ arranged: true }))
    await open('deck')
    st().setGesture(true)
    st().resizeNode('a', 420, 844)
    st().setGesture(false)
    expect(pos()).not.toEqual({ a: [0, 0], b: [3000, 1500], c: [6000, 0] })
    st().tidyByHand()
    await vi.advanceTimersByTimeAsync(600)
    expect(read('deck').arranged).toBe(true)
  })
})

describe('Codex r4-1: a 409 rebases the owner\'s unsaved moves', () => {
  it('a drag pending while a tidy commits: the drag is kept, arranged set, the tidy\'s other positions kept', async () => {
    write('deck', deck())
    await open('deck')
    st().moveNode('a', 50, 4000)                       // the owner's drag, not saved yet
    // the session's tidy writes the board meanwhile (a's old spot leaves 02's note no room: the rebased load does not
    // re-run the recipe - the board is the owner's now)
    const tidied = HAND.map((n, i) => ({ ...n, x: i * 600, y: 0 }))
    write('deck', deck({ tidied: { at: '2026-12-05T12:00:00Z', why: 'one row' } }, tidied))
    await vi.advanceTimersByTimeAsync(600)            // the autosave: 409, rebase, saved again
    expect(puts.map((p) => p.status)).toEqual([409, 200])
    const file = read('deck')
    expect(file.arranged).toBe(true)
    expect(file.nodes.map((n: any) => [n.key, n.x, n.y])).toEqual([['a', 50, 4000], ['b', 600, 0], ['c', 1200, 0]])
    expect(file.tidied).toEqual({ at: '2026-12-05T12:00:00Z', why: 'one row' })
    expect(st().dirty).toBe(false)
    expect(st().toasts.map((t) => t.text)).toContain(MOVE_KEPT)
    expect(st().toasts.map((t) => t.text)).not.toContain(DISK_WON)
  })

  it('a resize is rebased with its size; a second 409 falls back to the reload and says the move was lost', async () => {
    write('deck', deck({ arranged: true }))
    await open('deck')
    st().setGesture(true); st().resizeNode('b', 500, 900); st().setGesture(false)
    write('deck', deck({ arranged: true }, HAND.map((n) => ({ ...n, y: n.y + 7 }))))
    // the first rebased save loses again: someone writes once more between the re-read and the PUT
    let once = true
    const real = g.fetch as (u: string, i?: RequestInit) => Promise<Response>
    g.fetch = async (u: string, i: RequestInit = {}) => {
      if (i.method === 'PUT' && puts.length === 1 && once) { once = false; write('deck', deck({ arranged: true }, HAND.map((n) => ({ ...n, y: n.y + 9 })))) }
      return real(u, i)
    }
    try {
      await vi.advanceTimersByTimeAsync(600)
    } finally { g.fetch = real }
    expect(puts.map((p) => p.status)).toEqual([409, 409])
    // the owner's node as they left it, the others as the disk had them
    expect(puts[1].body.board.nodes.map((n: any) => [n.key, n.y, n.w])).toEqual([['a', 7, 390], ['b', 1500, 500], ['c', 7, 390]])
    expect(st().toasts.map((t) => t.text)).toContain(MOVE_LOST)
    expect(pos().b).toEqual([3000, 1509])
    expect(st().nodes.find((n) => n.key === 'b')!.w).toBe(390)
  })

  it('a move already saved is never put back: drag A, its save in flight, drag B; another writer moves A; B\'s 409 rebases B only (Codex code r1 #1)', async () => {
    write('deck', deck({ arranged: true }))
    await open('deck')
    // the first PUT waits until the test lets it answer
    let release!: () => void
    const held = new Promise<void>((r) => { release = r })
    const real = g.fetch as (u: string, i?: RequestInit) => Promise<Response>
    let first = true
    g.fetch = async (u: string, i: RequestInit = {}) => {
      if (i.method === 'PUT' && first) { first = false; await held }
      return real(u, i)
    }
    try {
      st().moveNode('a', 50, 4000)
      await vi.advanceTimersByTimeAsync(600)          // A's save is on its way
      st().moveNode('b', 60, 5000)                     // B moved before it answers
      release()
      await vi.advanceTimersByTimeAsync(0)
      expect(puts.map((p) => p.status)).toEqual([200])
      expect(read('deck').nodes.find((n: any) => n.key === 'a').x).toBe(50)
      // another window moves A after A's save landed
      const now = read('deck')
      write('deck', { ...now, nodes: now.nodes.map((n: any) => (n.key === 'a' ? { ...n, x: 400, y: 0 } : n.key === 'b' ? { ...n, x: 3000, y: 1500 } : n)) })
      await vi.advanceTimersByTimeAsync(600)          // B's save: 409, rebased, saved
    } finally { g.fetch = real }
    expect(puts.map((p) => p.status)).toEqual([200, 409, 200])
    const file = read('deck')
    expect(file.nodes.map((n: any) => [n.key, n.x, n.y])).toEqual([['a', 400, 0], ['b', 60, 5000], ['c', 6000, 0]])
    expect(st().toasts.map((t) => t.text)).toContain(MOVE_KEPT)
  })

  it('a save put off by a resize in flight is not an edit of another kind: the drag and the resize are both rebased (Codex code r1 #2)', async () => {
    write('deck', deck())
    await open('deck')
    st().moveNode('a', 50, 4000)                       // a drag...
    st().setGesture(true); st().resizeNode('b', 500, 900)   // ...and a resize begun before its save fires
    await vi.advanceTimersByTimeAsync(600)            // the save fires mid-resize and is put off
    expect(puts).toHaveLength(0)
    write('deck', deck({}, HAND.map((n) => ({ ...n, y: n.y + 7 }))))   // another writer meanwhile
    st().setGesture(false)
    await vi.advanceTimersByTimeAsync(600)
    expect(puts.map((p) => p.status)).toEqual([409, 200])
    const file = read('deck')
    expect(file.nodes.map((n: any) => [n.key, n.x, n.y, n.w])).toEqual([['a', 50, 4000, 390], ['b', 3000, 1500, 500], ['c', 6000, 7, 390]])
    expect(file.arranged).toBe(true)
    expect(st().toasts.map((t) => t.text)).toContain(MOVE_KEPT)
    expect(st().toasts.map((t) => t.text)).not.toContain(DISK_WON)
  })

  it('other unsaved edits keep today\'s rule: the disk wins', async () => {
    write('deck', deck())
    await open('deck')
    st().moveNode('a', 50, 4000)
    useStore.setState({ selection: ['b'] })
    st().setSelectedTheme('dark')
    write('deck', deck({}, HAND.map((n) => ({ ...n, y: 77 }))))
    await vi.advanceTimersByTimeAsync(600)
    expect(puts.map((p) => p.status)).toEqual([409])
    expect(st().toasts.map((t) => t.text)).toContain(DISK_WON)
    expect(pos().a).toEqual([0, 77])
  })
})

describe('Codex r4-5: newcomers are repaired before they commit', () => {
  it('an arranged auto board: a variant newcomer at load, and one joining live, land clear of the card the owner put in their spot', async () => {
    // the owner dragged e/01 to where the variant b-x would go (right of a-x)
    const nodes = [{ key: 'ax', frame: 'v/a-x', x: 0, y: 0, w: 390, h: 844 }, { key: 'e', frame: 'e/01', x: 530, y: 0, w: 390, h: 844 }]
    manifest = { frames: [frame('v/a-x', { variantGroup: 'v/x' }), frame('e/01'), frame('v/b-x', { variantGroup: 'v/x' })], scenes: SCENES }
    write('auto', { version: 1, name: 'auto', auto: true, arranged: true, nodes })
    await open('auto')
    const clear = () => {
      const ns = st().nodes
      for (const a of ns) for (const b of ns) if (a !== b) expect(a.x >= b.x + b.w || a.x + a.w <= b.x || a.y >= b.y + b.h + 28 || a.y + a.h + 28 <= b.y, `${a.key} over ${b.key}`).toBe(true)
    }
    expect(st().nodes.map((n) => n.frame)).toEqual(['v/a-x', 'e/01', 'v/b-x'])
    clear()
    // live: a third variant arrives while the board is open - where it would go (right of b-x), the owner put e/01
    const bx = st().nodes.find((n) => n.frame === 'v/b-x')!
    useStore.setState((s) => ({ nodes: s.nodes.map((n) => (n.key === 'e' ? { ...n, x: bx.x + bx.w + 140 } : n)) }))
    const before = st().nodes.length
    st().applyManifest({ frames: [...manifest.frames, frame('v/c-x', { variantGroup: 'v/x' })], scenes: SCENES })
    expect(st().nodes.length).toBe(before + 1)
    clear()
  })
})

describe('L14: note heights reported', () => {
  it('a measured note column goes to the server under its column key, batched; the same height is not sent again; hidden says nothing', async () => {
    write('deck', deck())
    await open('deck')
    st().noteMeasured('b', 1234)
    st().noteMeasured('b', 1300)
    await vi.advanceTimersByTimeAsync(1600)
    const sent = posts.filter((p) => p.path === 'layout/note-heights')
    expect(sent).toEqual([{ path: 'layout/note-heights', body: { heights: { [noteColumnKey('d/02', 'why 02')]: 1300 } } }])
    st().noteMeasured('b', 0)
    st().noteMeasured('b', 1300)
    await vi.advanceTimersByTimeAsync(1600)
    expect(posts.filter((p) => p.path === 'layout/note-heights')).toHaveLength(1)
  })
})

describe('Codex r4-2: a session capture registers before it records', () => {
  it('a slow acknowledgement: recording waits for it; one past 2 s records anyway, unregistered, and keeps telling the server', async () => {
    const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
    write('deck', deck())
    await open('deck')
    openDelay = 800
    const started = useJamCapture.getState().start(undefined, 'sess-1')
    void useJamCapture.getState().start(undefined, 'sess-1')   // S again while it registers: ignored
    await vi.advanceTimersByTimeAsync(700)
    expect(useJamCapture.getState().current).toBeNull()
    expect(posts.filter((p) => p.path === 'jam/capture-open')).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(200)
    await started
    const id = useJamCapture.getState().current!
    expect(id).toBeTruthy()
    expect(useJamCapture.getState().caps[id].unregistered).toBeUndefined()
    // its open was told once (the renewal comes in 20 s), with the id it records under
    expect(posts.filter((p) => p.path === 'jam/capture-open').map((p) => p.body)).toEqual([{ capture: id, session: 'sess-1', on: true }])
    useJamCapture.getState().drop()
    await vi.advanceTimersByTimeAsync(100)

    posts.length = 0
    openDelay = Infinity
    const late = useJamCapture.getState().start(undefined, 'sess-1')
    await vi.advanceTimersByTimeAsync(1999)
    expect(useJamCapture.getState().current).toBeNull()
    await vi.advanceTimersByTimeAsync(2)
    await late
    const id2 = useJamCapture.getState().current!
    expect(useJamCapture.getState().caps[id2].unregistered).toBe(true)
    openDelay = 0
    await vi.advanceTimersByTimeAsync(1100)
    expect(useJamCapture.getState().caps[id2].unregistered).toBeUndefined()
    expect(posts.filter((p) => p.path === 'jam/capture-open' && p.body.capture === id2 && p.body.on).length).toBeGreaterThanOrEqual(2)
    useJamCapture.getState().drop()
  })

  it('an acknowledgement that comes after the capture was dropped: the server is told it is closed again', async () => {
    const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
    write('deck', deck())
    await open('deck')
    posts.length = 0
    openDelay = 3000
    const started = useJamCapture.getState().start(undefined, 'sess-3')
    await vi.advanceTimersByTimeAsync(2001)
    await started
    const id = useJamCapture.getState().current!
    expect(useJamCapture.getState().caps[id].unregistered).toBe(true)
    useJamCapture.getState().drop()                 // let go here before the server answered
    await vi.advanceTimersByTimeAsync(1500)         // ...which it does now: open
    const told = posts.filter((p) => p.path === 'jam/capture-open' && p.body.capture === id).map((p) => p.body.on)
    expect(told).toEqual([true, false, false])      // registered, dropped, and closed again after the late open
    openDelay = 0
  })

  it('a resumed session capture registers too: it records once the server has it, else after 2 s, unregistered and told again (Codex code r1 #3)', async () => {
    const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
    const { useJamQueue } = await import('../src/client/shell/jam-queue.ts')
    write('deck', deck())
    await open('deck')
    useJamQueue.setState({ session: { id: 'sess-r' } as never })
    try {
      posts.length = 0
      openDelay = Infinity
      const resumed = useJamCapture.getState().resume('cap-draft-1')
      await vi.advanceTimersByTimeAsync(1999)
      expect(useJamCapture.getState().current).toBeNull()
      expect(posts.filter((p) => p.path === 'jam/capture-open')).toHaveLength(1)
      await vi.advanceTimersByTimeAsync(2)
      expect(await resumed).toBe(true)
      const id = useJamCapture.getState().current!
      expect(useJamCapture.getState().caps[id].resumes?.id).toBe('cap-draft-1')
      expect(useJamCapture.getState().caps[id].unregistered).toBe(true)
      expect(posts.filter((p) => p.path === 'jam/capture-open').map((p) => p.body.capture)).toEqual([id])   // the open was told once, with its id
      openDelay = 0
      await vi.advanceTimersByTimeAsync(1100)        // the one-second retry
      expect(useJamCapture.getState().caps[id].unregistered).toBeUndefined()
      useJamCapture.getState().drop()
    } finally { openDelay = 0; useJamQueue.setState({ session: null }) }
  })

  it('a draft queued from another tab while its resume registers: resume answers no, nothing records, and the registration is let go (Codex code r2 #2)', async () => {
    const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
    const { useJamQueue } = await import('../src/client/shell/jam-queue.ts')
    const { resumeDraft } = await import('../src/client/shell/jam-keys.ts')
    write('deck', deck())
    await open('deck')
    const card = (state: string) => ({ id: 'cap-draft-1', state, board: 'deck', frames: [] }) as never
    useJamQueue.setState({ session: { id: 'sess-r' } as never, cards: [card('draft')] })
    try {
      posts.length = 0
      openDelay = 800
      const resumed = resumeDraft('cap-draft-1')
      await vi.advanceTimersByTimeAsync(400)
      expect(posts.filter((p) => p.path === 'jam/capture-open')).toHaveLength(1)
      // meanwhile another tab queues the draft
      useJamQueue.setState({ cards: [card('queued')] })
      await vi.advanceTimersByTimeAsync(500)        // the server acknowledges the open
      expect(await resumed).toBe(false)
      expect(useJamCapture.getState().current).toBeNull()
      expect(useJamCapture.getState().caps).toEqual({})
      // registered, then let go: the server holds no open capture for it
      const opens = posts.filter((p) => p.path === 'jam/capture-open')
      expect(opens.map((p) => p.body.on)).toEqual([true, false])
      expect(new Set(opens.map((p) => p.body.capture)).size).toBe(1)
      expect(posts.filter((p) => p.path !== 'jam/capture-open')).toEqual([])   // nothing recorded or sent
      expect(useJamCapture.getState().settling).toBeNull()
    } finally { openDelay = 0; useJamQueue.setState({ session: null, cards: null }) }
  })

  it('off: a session capture records at once, as 0.44', async () => {
    CFG.jam = { chime: true, capture: 'confirm', layout: false }
    const { useJamCapture } = await import('../src/client/shell/jam-capture.ts')
    write('deck', deck())
    await open('deck')
    openDelay = Infinity
    void useJamCapture.getState().start(undefined, 'sess-2')
    expect(useJamCapture.getState().current).toBeTruthy()
    useJamCapture.getState().drop()
    openDelay = 0
  })
})
