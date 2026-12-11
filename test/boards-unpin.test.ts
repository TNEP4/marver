import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { boardsArchive, boardsPin, boardsPlace, boardsPlaceAt, boardsUnpin } from '../src/cli/boards.ts'
import { nearestStaying, BoardChanged, unpinFrames } from '../src/server/boards.ts'
import { archiveDestination, archiveScenes } from '../src/server/versions.ts'
import { appendEvents, readLog, replay } from '../src/server/comments.ts'
import { boardNodeKeys, composedBoard, layoutBoard } from '../src/shared/board-geometry.ts'
import { loadGeoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { lintBoard } from '../src/shared/board-lint.ts'
import { publishableAgentEvent } from '../src/shared/agent-events.ts'
import { boardsCheck } from '../src/cli/boards-layout.ts'

/**
 * Spec 46 Part 3: `boards unpin` and `boards archive` - the recipe clean-up for every shape, each refusal writing nothing,
 * the open-thread rule (D4), the rev fence, archive's three steps and what happens between them, and a spawned run's
 * journal guard. The session worker's `holds` path is in jam-runs.test.ts (the daemon answers it).
 */

let root = ''
const put = (rel: string, body: string | object) => {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}
const raw = (n: string) => readFileSync(join(root, 'design', 'boards', `${n}.json`), 'utf8')
const board = (n: string) => JSON.parse(raw(n))
const frame = (id: string, meta = '') => put(`design/scenes/${id}.tsx`, `export const meta = { title: '${id}'${meta} }\nexport default () => <main>${id}</main>\n`)
const N = (f: string, x: number, y = 0) => ({ key: f.replace(/\W/g, '-'), frame: f, x, y, w: 1280, h: 720 })
let clock = Date.now()
const resolve = (b: string, id: string) => appendEvents(join(root, 'design', 'comments'), b, [{ id: randomUUID(), ts: ++clock, type: 'resolve', commentId: id }])
const thread = (b: string, f: string, resolved = false) => {
  const id = randomUUID()
  appendEvents(join(root, 'design', 'comments'), b, [{ id, ts: ++clock, type: 'create', commentId: id, board: b, frame: f, nodeKey: f, author: { email: 'nic@local', name: 'Nic' }, body: 'this one' }])
  if (resolved) resolve(b, id)
  return id
}
/** the live board every case starts from: four scenes, a recipe of each shape, the author fields */
const HOME = () => ({
  version: 1, name: 'home', order: 1, title: 'Home', laidOut: true, tidied: { at: '2026-12-01T10:00:00Z', why: 'tidy' },
  layout: {
    rows: [['demo'], { space: 3 }, ['old', { space: 2 }, 'other'], { space: 4 }, ['solo']],
    scenes: { demo: { rows: [['intro', { space: 1 }, 'hero'], { space: 2 }, ['outro']] }, old: { rows: [['02', '01']] } },
  },
  sceneRows: [['demo'], ['old', 'other'], ['solo']],
  nodes: [N('demo/intro', 0), N('demo/hero-a', 1500), N('demo/hero-b', 3000), N('demo/outro', 0, 900), N('old/01', 0, 1800), N('old/02', 1500, 1800), N('other/x', 3000, 1800), N('solo/s', 0, 2700)],
})
const JOBS = 'design/.local/jam-jobs.json'
const A = 'aaaaaaaa-0000-4000-8000-000000000000', B = 'bbbbbbbb-0000-4000-8000-000000000000'
const RUN0 = process.env.MARVER_JAM_RUN

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mv-unpin-'))
  for (const f of ['demo/intro', 'demo/outro', 'old/01', 'old/02', 'other/x', 'other/y', 'solo/s']) frame(f)
  frame('demo/hero-a', ", of: 'demo/hero', variant: 'a'")
  frame('demo/hero-b', ", of: 'demo/hero', variant: 'b'")
  put('design/boards/home.json', HOME())
  delete process.env.MARVER_JAM_RUN
})
afterEach(() => {
  if (RUN0 === undefined) delete process.env.MARVER_JAM_RUN; else process.env.MARVER_JAM_RUN = RUN0
  if (root) rmSync(root, { recursive: true, force: true })
})

describe('boards unpin: the nodes, and every shape of recipe', () => {
  it('a frame: its node and its name go, a lane left empty goes with the spacer that led into it; no other node moves, the author fields stay', async () => {
    const before = board('home')
    const r = await boardsUnpin(root, 'home', ['demo/outro'])
    expect(r).toEqual({ board: 'home', removed: ['demo/outro'], unplaced: ['demo/outro'], putBack: ['npx marver boards pin home demo/outro'] })
    const b = board('home')
    expect(b.nodes).toEqual(before.nodes.filter((n: { frame: string }) => n.frame !== 'demo/outro'))
    expect(b.layout.scenes.demo).toEqual({ rows: [['intro', { space: 1 }, 'hero']] })
    expect({ ...b, nodes: 0, layout: 0 }).toEqual({ ...before, nodes: 0, layout: 0 })
    expect(b.layout.rows).toEqual(before.layout.rows)
  })

  it('a variant group\'s atom stays while one member is left, and goes with its spacer once none is', async () => {
    await boardsUnpin(root, 'home', ['demo/hero-a'])
    expect(board('home').layout.scenes.demo.rows[0]).toEqual(['intro', { space: 1 }, 'hero'])
    await boardsUnpin(root, 'home', ['demo/hero-b'])
    expect(board('home').layout.scenes.demo.rows[0]).toEqual(['intro'])
  })

  it('a whole scene: its atom leaves the board\'s lane (with the spacer after it, at a lane\'s start), its recipe and legacy sceneRows; a scene alone in its lane takes the lane and its spacer', async () => {
    const r = await boardsUnpin(root, 'home', ['old'])
    expect(r.removed).toEqual(['old/01', 'old/02'])
    expect(r.putBack).toEqual(['npx marver boards place home old/01 --before other/x', 'npx marver boards place home old/02 --before old/01'])
    let b = board('home')
    expect(b.layout.rows).toEqual([['demo'], { space: 3 }, ['other'], { space: 4 }, ['solo']])
    expect(b.layout.scenes.old).toBeUndefined()
    expect(b.sceneRows).toEqual([['demo'], ['other'], ['solo']])
    await boardsUnpin(root, 'home', ['solo/s'])
    b = board('home')
    expect(b.layout.rows).toEqual([['demo'], { space: 3 }, ['other']])
    expect(b.sceneRows).toEqual([['demo'], ['other']])
    expect(b.nodes.map((n: { frame: string }) => n.frame)).toEqual(['demo/intro', 'demo/hero-a', 'demo/hero-b', 'demo/outro', 'other/x'])
  })

  it('columns: a frame and a scene leave columns recipes the same way, with their spacers', async () => {
    put('design/boards/home.json', { version: 1, name: 'home', layout: { columns: [['old', { space: 2 }, 'other'], { space: 3 }, ['solo']], scenes: { old: { columns: [['01'], { space: 1 }, ['02']] } } },
      nodes: [N('old/01', 0), N('old/02', 1500), N('other/x', 0, 900), N('solo/s', 0, 1800)] })
    await boardsUnpin(root, 'home', ['old/02'])
    expect(board('home').layout.scenes.old).toEqual({ columns: [['01']] })
    await boardsUnpin(root, 'home', ['solo', 'old'])
    expect(board('home').layout).toEqual({ columns: [['other']] })
  })

  it('the frames left stay composed and lint clean: a recipe left with no lane goes (unlisted frames then lay out as the scene\'s default, and a later pin works); a layout of scene recipes only keeps the implicit flow', async () => {
    frame('old/03')
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['old'], ['other']], scenes: { old: { rows: [['01']] } } }, nodes: [N('old/01', 0), N('old/02', 1500), N('other/x', 0, 900)] })
    await boardsUnpin(root, 'home', ['old/01'])
    expect(board('home').layout).toEqual({ rows: [['old'], ['other']] })
    const g = readGeoBoard(await loadGeoContext(root), 'home')
    expect(lintBoard(g.input, g.lint).filter((f) => f.check === 'recipe')).toEqual([])
    expect((await boardsPin(root, 'home', ['old/03'])).added).toEqual(['old/03'])
    put('design/boards/home.json', { version: 1, name: 'home', layout: { scenes: { old: { rows: [['02', '01']] } } }, nodes: [N('old/01', 0), N('old/02', 1500), N('other/x', 0, 900)] })
    await boardsUnpin(root, 'home', ['old'])
    expect(board('home').layout).toEqual({ rows: [] })
    expect(composedBoard(board('home'))).toBe(true)
    // `rows: []` is the implicit flow: no scene is missing from it - the lint and boards check say nothing of the recipe
    const h = readGeoBoard(await loadGeoContext(root), 'home')
    expect(lintBoard(h.input, h.lint).filter((f) => f.check === 'recipe')).toEqual([])
    const rep = await boardsCheck(root, 'home')
    expect([...rep.session, ...rep.owner].filter((f) => f.check === 'recipe')).toEqual([])
  })

  it('a frame still on another board is not "on no board"; a node whose file is gone can be taken off too', async () => {
    put('design/boards/side.json', { version: 1, name: 'side', nodes: [{ frame: 'demo/intro' }] })
    rmSync(join(root, 'design/scenes/other/x.tsx'))
    const r = await boardsUnpin(root, 'home', ['demo/intro', 'other/x'])
    expect(r).toMatchObject({ removed: ['demo/intro', 'other/x'], unplaced: [], putBack: ['npx marver boards place home demo/intro --before demo/hero-a'] })
    expect(board('home').layout.rows[2]).toEqual(['old'])
  })
})

describe('boards unpin: the put-back lines put the frames back where they were', () => {
  // shaped like an owner's overview (RC, glass-overview): a story row, then one row of scenes, no scene recipe
  const GLASS = () => ({ version: 1, name: 'glass', title: 'Overview', laidOut: true,
    layout: { rows: [['story'], { space: 3 }, ['today', 'feed', 'chat', 'signin']] },
    nodes: [G('story/01', 0), G('story/02', 500), G('today/phone', 0, 1700), G('today/tablet', 500, 1700), G('feed/phone', 1000, 1700), G('chat/tablet', 1500, 1700), G('signin/phone', 2000, 1700)] })
  // each node its frame's own size (a phone), as the canvas saves it
  const G = (f: string, x: number, y = 0) => ({ ...N(f, x, y), w: 390, h: 844 })
  const glass = (b: object = GLASS()) => {
    for (const f of ['story/01', 'story/02', 'today/phone', 'today/tablet', 'feed/phone', 'chat/tablet', 'signin/phone']) frame(f)
    put('design/boards/glass.json', b)
  }
  /** where the board's layout puts each frame */
  const laid = async (name = 'glass') => {
    const g = readGeoBoard(await loadGeoContext(root), name)
    const at = layoutBoard(g.input).positions
    return Object.fromEntries(g.input.nodes.map((n) => [n.frame, at.get(n.key)]))
  }
  /** a printed line, run */
  const play = async (line: string) => {
    const [npx, name, boards, verb, b, ...rest] = line.split(' ')
    expect([npx, name, boards]).toEqual(['npx', 'marver', 'boards'])
    const opt = (k: string) => { const i = rest.indexOf(`--${k}`); return i < 0 ? undefined : rest.splice(i, 2)[1] }
    const after = opt('after'), before = opt('before'), at = opt('at')
    if (at) return boardsPlaceAt(root, b, rest, { at }, verb === 'pin')
    return verb === 'place' ? boardsPlace(root, b, rest, { after, before }) : boardsPin(root, b, rest)
  }

  it('the last frame of the row, a scene of its own: placed after the frame before it, its scene back in the lane', async () => {
    glass()
    const r = await boardsUnpin(root, 'glass', ['signin/phone'])
    expect(r.putBack).toEqual(['npx marver boards place glass signin/phone --after chat/tablet'])
  })

  it.each([[['signin/phone']], [['feed/phone']], [['today/phone']], [['today/tablet']], [['today']], [['feed/phone', 'chat/tablet']], [['today/tablet', 'feed/phone']]])('%j off, the lines run: nodes, recipe and layout as before', async (targets) => {
    glass()
    const before = board('glass'), was = await laid()
    const r = await boardsUnpin(root, 'glass', targets)
    expect(r.putBack.every((l) => l.includes(' place '))).toBe(true)
    for (const l of r.putBack) await play(l)
    const b = board('glass')
    expect(b.layout).toEqual(before.layout)
    expect(b.nodes.map((n: { frame: string }) => n.frame)).toEqual(before.nodes.map((n: { frame: string }) => n.frame))
    expect(await laid()).toEqual(was)
  })

  it.each([['demo/hero-a'], ['demo/hero-b'], ['old/01'], ['old/02']])('a recipe\'s frame %s - a variant group\'s, a scene recipe\'s - goes back into its place in it', async (target) => {
    put('design/boards/home.json', { ...HOME(), nodes: HOME().nodes.map((n) => ({ ...n, w: 390, h: 844 })) })
    const before = board('home'), was = await laid('home')
    for (const l of (await boardsUnpin(root, 'home', [target])).putBack) await play(l)
    expect(board('home').layout).toEqual(before.layout)
    expect(await laid('home')).toEqual(was)
  })

  it('a variant placed after its original, the group named as the original: its name joins the recipe beside it', async () => {
    frame('checkout/cart', ", of: 'checkout/cart', variant: 'a'")
    frame('checkout/cart-drawer', ", of: 'checkout/cart', variant: 'b'")
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['checkout']], scenes: { checkout: { rows: [['cart']] } } }, nodes: [G('checkout/cart', 0)] })
    await boardsPlace(root, 'home', ['checkout/cart-drawer'], { after: 'checkout/cart' })
    expect(board('home').layout.scenes.checkout).toEqual({ rows: [['cart', 'cart-drawer']] })
  })

  it('a recipe naming a variant group whose original is on disk but not on the board: the group is the anchor\'s, as tidy reads it', async () => {
    frame('demo/hero')
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['demo']], scenes: { demo: { rows: [['intro', 'hero', 'outro']] } } },
      nodes: ['demo/intro', 'demo/hero-a', 'demo/hero-b', 'demo/outro'].map((f, i) => G(f, i * 500)) })
    const before = board('home'), was = await laid('home')
    const r = await boardsUnpin(root, 'home', ['demo/intro'])
    expect(r.putBack).toEqual(['npx marver boards place home demo/intro --before demo/hero-a'])
    for (const l of r.putBack) await play(l)
    expect(board('home').layout).toEqual(before.layout)
    expect(await laid('home')).toEqual(was)
  })

  it('columns - a scene\'s, or the board\'s: a place the layout would not keep is never printed; the frame is pinned', async () => {
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['old']], scenes: { old: { columns: [['01'], ['02']] } } }, nodes: [G('old/01', 0), G('old/02', 500)] })
    expect((await boardsUnpin(root, 'home', ['old/01'])).putBack).toEqual(['npx marver boards pin home old/01'])
    put('design/boards/home.json', { version: 1, name: 'home', layout: { columns: [['old'], ['other']] }, nodes: [G('old/01', 0), G('other/x', 500)] })
    expect((await boardsUnpin(root, 'home', ['old'])).putBack).toEqual(['npx marver boards pin home old/01'])
  })

  it('a spacer that left with a frame does not come back: the frames do, in their order', async () => {
    const r = await boardsUnpin(root, 'home', ['demo/intro', 'demo/hero-a'])
    expect(r.putBack).toEqual(['npx marver boards place home demo/hero-a --before demo/hero-b', 'npx marver boards place home demo/intro --before demo/hero-a'])
    for (const l of r.putBack) await play(l)
    expect(board('home').layout.scenes.demo.rows[0]).toEqual(['intro', 'hero'])
  })

  it('a board laid out by hand, and a frame held where it was put: back to their points', async () => {
    glass({ ...GLASS(), layout: undefined, nodes: [...GLASS().nodes.slice(0, 4), { ...G('feed/phone', 3333, 1777), placed: true }] })
    const r = await boardsUnpin(root, 'glass', ['today/phone', 'feed/phone'])
    expect(r.putBack).toEqual(['npx marver boards pin glass today/phone --at 0,1700', 'npx marver boards pin glass feed/phone --at 3333,1777'])
    for (const l of r.putBack) await play(l)
    expect(board('glass').nodes.map((n: { frame: string; x: number; y: number }) => [n.frame, n.x, n.y]))
      .toEqual(expect.arrayContaining([['today/phone', 0, 1700], ['feed/phone', 3333, 1777]]))
  })
})

describe('boards unpin: the put-back lines, the edges', () => {
  const held = (f: string, x: number, y: number) => ({ ...N(f, x, y), placed: true })
  it('a held frame put back first is on the board the next lines are checked on: none that place would refuse is printed', async () => {
    frame('solo/held')
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['solo', 'other']] }, nodes: [N('solo/s', 0), held('solo/held', 5000, 5000), N('other/x', 1560)] })
    expect((await boardsUnpin(root, 'home', ['solo'])).putBack).toEqual(['npx marver boards pin home solo/held --at 5000,5000', 'npx marver boards pin home solo/s'])
  })

  it('a held original does not take its group\'s name in the recipe: tidy lays out without it', async () => {
    frame('demo/hero')
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['demo']], scenes: { demo: { rows: [['intro', 'hero', 'outro']] } } },
      nodes: [N('demo/intro', 0), N('demo/hero-a', 1434), N('demo/hero-b', 2868), N('demo/outro', 4302), held('demo/hero', 0, 5000)] })
    const r = await boardsUnpin(root, 'home', ['demo/intro'])
    expect(r.putBack).toEqual(['npx marver boards place home demo/intro --before demo/hero-a'])
    await boardsPlace(root, 'home', ['demo/intro'], { before: 'demo/hero-a' })
    expect(board('home').layout.scenes.demo).toEqual({ rows: [['intro', 'hero', 'outro']] })
  })
})

describe('boards unpin: refused, nothing written', () => {
  const same = async (args: Parameters<typeof boardsUnpin>, msg: string | RegExp, name = 'home') => {
    const was = raw(name)
    await expect(boardsUnpin(...args)).rejects.toThrow(msg)
    expect(raw(name)).toBe(was)
  }

  it('an unknown board, a frame not on it, a device view, an auto board', async () => {
    await expect(boardsUnpin(root, 'nope', ['demo/intro'])).rejects.toThrow('no board "nope" in design/boards/')
    await same([root, 'home', ['other/y']], 'other/y is not on home - nothing was taken off')
    await same([root, 'home', ['demo/intro', 'other/y']], 'other/y is not on home - nothing was taken off')
    put('design/boards/home.json', { ...HOME(), deviceView: 'mobile' })
    await same([root, 'home', ['demo/intro']], 'home is in a device view (mobile) - switch it back to Default on the canvas, then unpin the frames')
    put('design/boards/all.json', { version: 1, name: 'all', auto: true, nodes: [{ frame: 'demo/intro' }] })
    await same([root, 'all', ['demo/intro']], 'all is an auto board: it shows every frame, so none can be taken off it', 'all')
  })

  it('D4: an open thread on a frame that leaves - its ids named; a resolved one, or one on another board, does not stop it', async () => {
    thread('home', 'demo/intro', true)
    thread('side', 'demo/outro')
    const t1 = thread('home', 'demo/outro'), t2 = thread('home', 'demo/outro'), t3 = thread('home', 'old/01')
    await same([root, 'home', ['demo/outro', 'old']], `open threads on home: demo/outro (${t1}, ${t2}), old/01 (${t3}) - resolve them first: the thread would vanish with the frame`)
    await same([root, 'home', ['old/01']], `an open thread on home: old/01 (${t3}) - resolve them first`)
    expect((await boardsUnpin(root, 'home', ['demo/intro'])).removed).toEqual(['demo/intro'])
  })

  it('the rev fence: read at another rev, nothing is taken off; a writer between the read and the swap: the compare-and-swap refuses (BoardChanged)', async () => {
    const was = raw('home')
    await expect(unpinFrames(root, 'home', ['demo/intro'], { base: 'deadbeef' })).rejects.toThrow(BoardChanged)
    expect(raw('home')).toBe(was)
    // a writer that takes no lock (git, an editor), while the guard is asked under the lock
    const theirs = raw('home').replace('"Home"', '"Home, edited"')
    const writer = { check: () => { writeFileSync(join(root, 'design/boards/home.json'), theirs); return null } }
    await expect(unpinFrames(root, 'home', ['demo/intro'], { run: writer })).rejects.toThrow('design/boards/home.json changed while unpinning - try again')
    expect(raw('home')).toBe(theirs)
  })

  it('a thread opened while a run\'s guard is asked under the lock: the guards are asked again after it, and nothing is taken off', async () => {
    const was = raw('home')
    let id = ''
    const slow = { check: async () => { await new Promise((r) => setTimeout(r, 20)); id = thread('home', 'demo/intro'); return null } }
    await expect(unpinFrames(root, 'home', ['demo/intro'], { run: slow })).rejects.toThrow(/^an open thread on home: demo\/intro \(.+\) - resolve them first/)
    expect(id).not.toBe('')
    expect(raw('home')).toBe(was)
  })

  it('the board\'s own refusal comes before "not on": a missing board, an auto board, named by a scene', async () => {
    await expect(boardsUnpin(root, 'nope', ['demo'])).rejects.toThrow('no board "nope" in design/boards/')
    put('design/boards/all.json', { version: 1, name: 'all', auto: true })
    await expect(boardsUnpin(root, 'all', ['demo'])).rejects.toThrow('all is an auto board')
    await expect(boardsUnpin(root, 'home', ['other/y', 'solo'])).rejects.toThrow('other/y is not on home')
    put('design/boards/side.json', { version: 1, name: 'side', nodes: [] })
    await expect(boardsUnpin(root, 'side', ['demo'])).rejects.toThrow('demo is not on side - nothing was taken off')
  })

  it('a spawned run (journal): another batch\'s frame, made or held, a chat hold, an ended or handed-over run, an archive board - each refused; its own frame is fine', async () => {
    put(JOBS, { batches: [
      { batchId: A, state: 'claimed', frames: ['demo/intro'], gen: 1 },
      { batchId: B, state: 'claimed', frames: ['old/01'], created: ['old/02'] },
      { batchId: 'cccccccc-0000-4000-8000-000000000000', state: 'done', frames: ['other/x'], posted: true },
    ] })
    put('design/.local/work-holds.json', { 'solo/s': Date.now() + 60_000, 'demo/outro': Date.now() - 1 })
    process.env.MARVER_JAM_RUN = `r-${A.slice(0, 8)}.1`
    await same([root, 'home', ['old/01']], 'another run is working on old/01 - leave it on the board')
    await same([root, 'home', ['old/02']], 'another run is working on old/02 - leave it on the board')
    await same([root, 'home', ['solo/s']], 'your agent in chat is working on solo/s - leave it on the board')
    put('design/boards/archive.json', { version: 1, name: 'archive', type: 'archive', layout: { rows: [] }, nodes: [{ frame: 'demo/outro' }] })
    await same([root, 'archive', ['demo/outro']], 'archive is an archive board - its history is Marver\'s: a Live Jam run never takes a frame off it', 'archive')
    // a finished batch's frame (done), an expired chat hold, and its own frame: fine
    expect((await boardsUnpin(root, 'home', ['other/x', 'demo/outro', 'demo/intro'])).removed).toEqual(['other/x', 'demo/outro', 'demo/intro'])
    // another unfinished batch that changes the whole canvas (exclusive, no frame of its own): refused whatever the frame
    put(JOBS, { batches: [{ batchId: A, state: 'claimed', frames: ['demo/intro'], gen: 1 }, { batchId: B, state: 'claimed', frames: [], exclusive: true }] })
    await same([root, 'home', ['demo/hero-a']], 'another run is changing the whole canvas (a shared file) - leave the board as it is until it is done, then run the command again')
    // its generation is old, its results are in, a session holds it or was offered it, the owner dropped it: not working now
    for (const me of [{ gen: 2 }, { gen: 1, results: {} }, { gen: 1, claim: { conn: 'x', inc: 'y', gen: 1 } }, { gen: 1, offer: { conn: 'x', inc: 'y', at: 1 } }, { gen: 1, dropped: true }]) {
      put(JOBS, { batches: [{ batchId: A, state: 'claimed', frames: ['demo/intro'], ...me }] })
      await same([root, 'home', ['demo/hero-a']], `run r-${A.slice(0, 8)}.1 is not working now - it is over, or another runner has it: nothing was taken off`)
    }
    process.env.MARVER_JAM_RUN = 'r-dddddddd.0'
    await same([root, 'home', ['demo/hero-a']], 'run r-dddddddd.0 is not working now')
  })
})

describe('boards archive: three steps, each under its own lock', () => {
  it('end to end: a band of its own on archive (made), with its recipe as it stands on the board - never another board\'s; off the board; run again it is done', async () => {
    // a live board before it in the sidebar with another recipe for the scene: never taken
    put('design/boards/side.json', { version: 1, name: 'side', order: 0, layout: { rows: [['old']], scenes: { old: { rows: [['01'], ['02']] } } }, nodes: [] })
    const r = await boardsArchive(root, 'home', ['old'])
    expect(r).toEqual({ archived: [{ scene: 'old', archive: 'archive', frames: ['old/01', 'old/02'] }], putBack: ['npx marver boards place home old/01 --before other/x', 'npx marver boards place home old/02 --before old/01'] })
    const a = board('archive')
    expect(a).toMatchObject({ type: 'archive', layout: { rows: [['old']], scenes: { old: { rows: [['02', '01']] } } }, nodes: [{ frame: 'old/01' }, { frame: 'old/02' }] })
    const h = board('home')
    expect(h.nodes.map((n: { frame: string }) => n.frame)).not.toContain('old/01')
    expect(h.layout.rows).toEqual([['demo'], { space: 3 }, ['other'], { space: 4 }, ['solo']])
    expect(h.layout.scenes.old).toBeUndefined()
    const was = [raw('home'), raw('archive')]
    expect((await boardsArchive(root, 'home', ['old'])).archived).toEqual([{ scene: 'old', archive: 'archive', frames: [], already: true }])
    expect([raw('home'), raw('archive')]).toEqual(was)
  })

  it('a second band follows a spacer; no recipe on the board: one row of its frames, a variant group one atom', async () => {
    await boardsArchive(root, 'home', ['old'])
    await boardsArchive(root, 'home', ['demo'])
    expect(board('archive').layout.rows).toEqual([['old'], { space: 4 }, ['demo']])
    expect(board('archive').layout.scenes.demo).toEqual({ rows: [['intro', { space: 1 }, 'hero'], { space: 2 }, ['outro']] })
    frame('other/v-a', ", of: 'other/v', variant: 'a'"); frame('other/v-b', ", of: 'other/v', variant: 'b'")
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['other']] }, nodes: [N('other/x', 0), N('other/v-a', 1500), N('other/v-b', 3000)] })
    await boardsArchive(root, 'home', ['other'])
    expect(board('archive').layout.scenes.other).toEqual({ rows: [['x', 'v']] })
    expect(board('home')).toMatchObject({ layout: { rows: [] }, nodes: [] })
  })

  it('a kept version goes to its base\'s archive board; any other scene to its own versions\', else archive', () => {
    frame('demo-v1/intro'); frame('demo-v2/intro')
    put('design/boards/demo-archive.json', { version: 1, name: 'demo-archive', type: 'archive', layout: { rows: [] }, nodes: [{ frame: 'demo-v1/intro' }] })
    expect(archiveDestination(root, 'demo-v2')).toBe('demo-archive')
    expect(archiveDestination(root, 'demo')).toBe('demo-archive')
    expect(archiveDestination(root, 'old')).toBe('archive')
  })

  it('a destination Marver adds no band to (columns, auto, by hand) is refused before any write; one that turns into one between the steps, inside its lock - nothing written anywhere', async () => {
    const was = raw('home')
    for (const arch of [{ layout: { columns: [['x']] } }, { auto: true }, {}]) {
      put('design/boards/archive.json', { version: 1, name: 'archive', type: 'archive', nodes: [], ...arch })
      const a = raw('archive')
      await expect(boardsArchive(root, 'home', ['old'])).rejects.toThrow(/^the archive board archive (is not laid out in rows \(columns, or by hand\)|shows every frame by itself \(auto\)).*nothing was written$/)
      expect([raw('home'), raw('archive')]).toEqual([was, a])
    }
    put('design/boards/archive.json', { version: 1, name: 'archive', type: 'archive', layout: { rows: [] }, nodes: [] })
    const cols = { version: 1, name: 'archive', type: 'archive', layout: { columns: [] }, nodes: [] }
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterRead: () => put('design/boards/archive.json', cols) })).rejects.toThrow('the archive board archive is not laid out in rows')
    expect(raw('home')).toBe(was)
    expect(board('archive')).toEqual(cols)
  })

  it('the source changed between the halves - a thread arrived, a node left: on both boards, said; run again, it finishes', async () => {
    let id = ''
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterPin: () => { id = thread('home', 'old/01') } }))
      .rejects.toThrow(/^archived on archive; nothing was taken off home: an open thread on home: old\/01 \(.+\) - resolve them first: the thread would vanish with the frame - run the command again$/)
    expect(board('home').nodes.filter((n: { frame: string }) => n.frame.startsWith('old/'))).toHaveLength(2)
    expect(board('archive').nodes).toEqual([{ frame: 'old/01' }, { frame: 'old/02' }])
    resolve('home', id)
    const drop = () => { const h = board('home'); h.nodes = h.nodes.filter((n: { frame: string }) => n.frame !== 'old/02'); put('design/boards/home.json', h) }
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterPin: drop })).rejects.toThrow('archived on archive; home changed meanwhile, nothing was taken off it - run the command again')
    expect(board('home').nodes.map((n: { frame: string }) => n.frame)).toContain('old/01')
    expect(await archiveScenes(root, 'home', ['old'])).toEqual([{ scene: 'old', archive: 'archive', frames: ['old/01'] }])
    expect(board('home').nodes.map((n: { frame: string }) => n.frame)).not.toContain('old/01')
    expect(board('archive').layout.rows).toEqual([['old']])
  })

  it('a frame added to the scene, or its recipe edited, between the halves: nothing removed - a frame never leaves unarchived', async () => {
    frame('old/03')
    const add = () => { const h = board('home'); h.nodes.push(N('old/03', 3000, 1800)); put('design/boards/home.json', h) }
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterPin: add })).rejects.toThrow('home changed meanwhile, nothing was taken off it')
    expect(board('home').nodes.filter((n: { frame: string }) => n.frame.startsWith('old/'))).toHaveLength(3)
    const edit = () => { const h = board('home'); h.layout.scenes.old = { rows: [['01', '02', '03']] }; put('design/boards/home.json', h) }
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterPin: edit })).rejects.toThrow('home changed meanwhile, nothing was taken off it')
    expect(board('home').layout.scenes.old).toEqual({ rows: [['01', '02', '03']] })
    // run again: the new frame goes to the archive too, and the band takes the recipe as edited
    await archiveScenes(root, 'home', ['old'])
    expect(board('archive').nodes).toEqual([{ frame: 'old/01' }, { frame: 'old/02' }, { frame: 'old/03' }])
    expect(board('archive').layout.scenes.old).toEqual({ rows: [['01', '02', '03']] })
    expect(board('home').layout.scenes.old).toBeUndefined()
  })

  it('the archive board changed between the halves: its copy gone before the removal - nothing taken off; gone after it - said, with the line that puts them back', async () => {
    const drop = () => { const a = board('archive'); a.nodes = a.nodes.filter((n: { frame: string }) => n.frame !== 'old/01'); put('design/boards/archive.json', a) }
    const was = raw('home')
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterPin: drop })).rejects.toThrow('archive no longer shows old/01 (it changed meanwhile) - nothing was taken off home; run the command again')
    expect(raw('home')).toBe(was)
    await expect(archiveScenes(root, 'home', ['old'], {}, { afterUnpin: drop })).rejects.toThrow('taken off home, but archive no longer shows old/01 (it changed meanwhile) - put them back: npx marver boards pin home old/01')
    expect(board('home').nodes.map((n: { frame: string }) => n.frame)).not.toContain('old/01')
  })

  it('refused: a scene on neither board ("not on"), an archive board as the source, a name that is no scene', async () => {
    await expect(boardsArchive(root, 'home', ['nowhere'])).rejects.toThrow('nowhere is not on home')
    put('design/boards/archive.json', { version: 1, name: 'archive', type: 'archive', layout: { rows: [['old']] }, nodes: [{ frame: 'old/01' }] })
    await expect(boardsArchive(root, 'archive', ['old'])).rejects.toThrow('archive is an archive board - boards archive takes a scene from a live board to its archive')
    await expect(boardsArchive(root, 'home', ['old/01'])).rejects.toThrow('"old/01" is not a scene')
  })
})

describe('a run asked on the very thing that leaves (D4): its own request moves to a frame that stays', () => {
  const asked = (f: string, batch = A) => {
    const id = thread('home', f)
    put(JOBS, { cards: [{ id: `c-${id}`, thread: id }], batches: [{ batchId: batch, state: 'claimed', frames: [f], members: [{ id: 'm1', card: `c-${id}` }] }] })
    process.env.MARVER_JAM_RUN = `r-${batch.slice(0, 8)}.0`
    return id
  }
  const at = (id: string) => { const t = replay(readLog(join(root, 'design', 'comments'), 'home')).find((x) => x.id === id)!; return { frame: t.frame, nodeKey: t.nodeKey } }

  it('the nearest by distance: the frame above the tagged one, never the far end of the row above; equally near or not placed, the board\'s order', () => {
    const b = { nodes: [N('s/left', 0), N('s/mid', 1900), N('s/right', 7900), N('g/a', 0, 1100), N('g/b', 1900, 1100), N('i/low', 0, 2600)] }
    const to = (f: string, gone: string[], on: unknown = b) => nearestStaying('home', on, { frame: f }, gone)?.frame
    expect([to('g/a', ['g/a', 'g/b']), to('g/b', ['g/a', 'g/b']), to('s/right', ['s/right']), to('i/low', ['i/low', 'g/a', 'g/b'])]).toEqual(['s/left', 's/mid', 's/mid', 's/left'])
    const unplaced = { nodes: b.nodes.map(({ frame }) => ({ frame })) }
    expect([to('g/a', ['g/a', 'g/b'], unplaced), to('s/left', ['s/left'], unplaced), to('s/left', b.nodes.map((n) => n.frame))]).toEqual(['s/right', 's/mid', undefined])
  })

  it('archive, then unpin: on the nearest frame that stays, with that node\'s key - a board with no keys too; a run again finds it done', async () => {
    const id = asked('old/02')
    expect((await boardsArchive(root, 'home', ['old'])).moved).toEqual(['the request on old/02 is on other/x now - the owner reads the reply there'])
    expect(at(id)).toEqual({ frame: 'other/x', nodeKey: 'other-x' })
    // the same request run again (a Retry: another batch, the same card)
    put(JOBS, { cards: [{ id: `c-${id}`, thread: id }], batches: [{ batchId: B, state: 'claimed', frames: ['old/02'], members: [{ id: 'm1', card: `c-${id}` }] }] })
    process.env.MARVER_JAM_RUN = `r-${B.slice(0, 8)}.0`
    expect(await boardsArchive(root, 'home', ['old'])).toEqual({ archived: [{ scene: 'old', archive: 'archive', frames: [], already: true }], putBack: [] })
    expect(at(id).frame).toBe('other/x')
    // the frame it went to leaves in its turn: the one above it
    const h = board('home')
    for (const n of h.nodes) delete n.key
    put('design/boards/home.json', h)
    await boardsUnpin(root, 'home', ['other'])
    expect(at(id)).toEqual({ frame: 'demo/hero-b', nodeKey: boardNodeKeys('home', [{ frame: 'demo/hero-b' }])[0] })
  })

  it('someone else\'s thread there still refuses, named, and so does the run\'s own with no frame left to show it: nothing written; the owner\'s own command is refused as before', async () => {
    const id = asked('old/01'), theirs = thread('home', 'old/02')
    const files = () => [raw('home'), existsSync(join(root, 'design/boards/archive.json')), readLog(join(root, 'design', 'comments'), 'home').length]
    const was = files()
    await expect(boardsArchive(root, 'home', ['old'])).rejects.toThrow(`an open thread on home: old/02 (${theirs}) - resolve them first`)
    expect(files()).toEqual(was)
    resolve('home', theirs)
    put('design/boards/home.json', { version: 1, name: 'home', nodes: [N('old/01', 0), N('old/02', 1500), N('gone/file', 3000)] })
    const alone = files()
    await expect(boardsArchive(root, 'home', ['old'])).rejects.toThrow('old/01 holds this run\'s own request, and no other frame would stay on home to show the reply - nothing was taken off: ask the owner which frame to put on home first')
    delete process.env.MARVER_JAM_RUN
    await expect(boardsUnpin(root, 'home', ['old/01'])).rejects.toThrow(`an open thread on home: old/01 (${id}) - resolve them first`)
    expect(files()).toEqual(alone)
  })

  it('a thread that cannot be moved: nothing is taken off, and a run again does both - archive too', async () => {
    const id = asked('old/01'), was = raw('home')
    const log = join(root, 'design', 'comments', 'home.jsonl')
    const locked = async (f: () => Promise<unknown>, why: RegExp) => { chmodSync(log, 0o444); try { await expect(f()).rejects.toThrow(why) } finally { chmodSync(log, 0o644) } }
    await locked(() => boardsUnpin(root, 'home', ['old/01']), /^this run's request could not be moved to demo\/outro first \(.+\) - nothing was taken off$/)
    await locked(() => boardsArchive(root, 'home', ['old']), /^archived on archive; nothing was taken off home: this run's request could not be moved to demo\/outro first \(.+\) - nothing was taken off - run the command again$/)
    expect([raw('home'), at(id).frame]).toEqual([was, 'old/01'])
    expect((await boardsArchive(root, 'home', ['old'])).archived[0].frames).toEqual(['old/01', 'old/02'])
    expect(at(id).frame).toBe('demo/outro')
  })

  it('archive stopped at each point: the thread is always on a frame the board shows, and a run again finishes', async () => {
    const id = asked('old/01')
    const stop = () => { throw new Error('stopped') }
    const run = { check: () => ({ batchId: A, threads: [id] }) }
    const shown = () => board('home').nodes.some((n: { frame: string }) => n.frame === at(id).frame)
    const after = async (t: Parameters<typeof archiveScenes>[4], why: string, frame: string, o: Parameters<typeof archiveScenes>[3] = { run }) => {
      await expect(archiveScenes(root, 'home', ['old'], o, t)).rejects.toThrow(why)
      expect([at(id).frame, shown()]).toEqual([frame, true])
    }
    await after({ afterRead: stop }, 'stopped', 'old/01')
    await after({ afterPin: stop }, 'stopped', 'old/01')
    // the board is not written once the thread has moved (here another writer got in between; a crash leaves the same):
    // the scene is on both boards, the thread on one that stays
    const voice = { get author() { put('design/boards/home.json', { ...board('home'), title: 'Edited' }); return { email: 'nic@local', name: 'Nic' } } }
    await after({}, 'home changed meanwhile, nothing was taken off it', 'demo/outro', { run, voice })
    expect(board('home').nodes.some((n: { frame: string }) => n.frame === 'old/01')).toBe(true)
    await after({ afterUnpin: stop }, 'stopped', 'demo/outro')
    expect(await archiveScenes(root, 'home', ['old'], { run })).toEqual([{ scene: 'old', archive: 'archive', frames: [], already: true }])
    expect(readLog(join(root, 'design', 'comments'), 'home').filter((e) => e.type === 'reanchor')).toHaveLength(1)
  })

  it('a frame on the board twice (Neon): it ends, from the very node that was tagged; two requests of one run each say where they went; an id the published canvas takes', async () => {
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['demo']] }, nodes: [N('demo/intro', 0), N('old/01', 1500), N('other/x', 3000), { ...N('old/01', 4500), key: 'second' }, N('demo/outro', 6000)] })
    const one = thread('home', 'old/01'), two = randomUUID()
    appendEvents(join(root, 'design', 'comments'), 'home', [{ id: two, ts: ++clock, type: 'create', commentId: two, board: 'home', frame: 'old/01', nodeKey: 'second', author: { email: 'nic@local', name: 'Nic' }, body: 'and this' }])
    put(JOBS, { cards: [one, two].map((t) => ({ id: `c-${t}`, thread: t })), batches: [{ batchId: A, state: 'claimed', frames: ['old/01'], members: [one, two].map((t) => ({ card: `c-${t}` })) }] })
    process.env.MARVER_JAM_RUN = `r-${A.slice(0, 8)}.0`
    const r = await boardsUnpin(root, 'home', ['old/01'])
    expect(r.moved).toEqual(['the request on old/01 is on demo/intro now - the owner reads the reply there', 'the request on old/01 is on other/x now - the owner reads the reply there'])
    expect([at(one).frame, at(two).frame]).toEqual(['demo/intro', 'other/x'])
    const log = readLog(join(root, 'design', 'comments'), 'home'), moves = log.filter((e) => e.type === 'reanchor')
    expect(moves.map((e) => e.id).every((x) => x.startsWith(`jam-${A}-off-`) && x.length <= 64)).toBe(true)
    expect(moves.every((e) => publishableAgentEvent(e, log))).toBe(true)
  })
})

describe('the CLI: unpin and archive', () => {
  const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
  const run = (args: string[]) => new Promise<{ code: number; out: string; err: string }>((res) => {
    const e = { ...process.env }
    delete e.MARVER_JAM_RUN
    execFile(process.execPath, [CLI, 'boards', ...args, '--root', root], { env: e }, (err, out, errOut) => res({ code: err ? (err as { code?: number }).code ?? 1 : 0, out, err: errOut }))
  })

  it('prints each frame taken off, the frames now on no board and the lines that put them back; a refusal exits 1; archive prints each scene', async () => {
    const u = await run(['unpin', 'home', 'demo/outro'])
    expect(u.code).toBe(0)
    expect(u.out).toBe('  - demo/outro off home\n  now on no board: demo/outro - their files stay (npx marver boards lists them)\n  put back:\n    npx marver boards pin home demo/outro\n  a frame pinned with no place comes back at the end - drag it or tidy\n')
    const id = thread('home', 'demo/intro')
    const no = await run(['unpin', 'home', 'demo/intro'])
    expect(no.code).toBe(1)
    expect(no.err).toContain(`an open thread on home: demo/intro (${id}) - resolve them first: the thread would vanish with the frame`)
    const a = await run(['archive', 'home', 'old'])
    expect(a.code).toBe(0)
    expect(a.out).toBe('  > old (2 frames) on archive, off home\n  put back:\n    npx marver boards place home old/01 --before other/x\n    npx marver boards place home old/02 --before old/01\n  a frame put back opens its own room; the frames after it move right - Tidy (U) closes it up\n')
    expect((await run(['archive', 'home', 'old'])).out).toBe('  = old is on archive already, and no longer on home\n')
  }, 30_000)

  it('a frame name with a space or a quote is one word to the shell: the printed lines run as they are', async () => {
    frame('solo/my page')
    frame("solo/it's")
    put('design/boards/home.json', { version: 1, name: 'home', layout: { rows: [['solo']] }, nodes: [N('solo/s', 0), N('solo/my page', 1434), N("solo/it's", 2868)] })
    const u = await run(['unpin', 'home', 'solo/my page', "solo/it's"])
    const lines = u.out.split('\n').filter((l) => l.startsWith('    npx marver '))
    expect(lines).toEqual(["    npx marver boards place home 'solo/my page' --after solo/s", "    npx marver boards place home 'solo/it'\\''s' --after 'solo/my page'"])
    for (const l of lines) await new Promise<void>((res, rej) => execFile('/bin/sh', ['-c', `${l.replace('npx marver', '"$NODE" "$CLI"')} --root "$ROOT"`], { env: { ...process.env, NODE: process.execPath, CLI, ROOT: root } }, (e) => (e ? rej(e) : res())))
    expect(board('home').nodes.map((n: { frame: string }) => n.frame)).toEqual(['solo/s', 'solo/my page', "solo/it's"])
  }, 30_000)
})
