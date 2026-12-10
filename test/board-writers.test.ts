import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { execFile } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { boardsFree, boardsNew, boardsPin, boardsPlace, boardsPlaceAt } from '../src/cli/boards.ts'
import { apiMiddleware } from '../src/server/api.ts'
import { ROUTE } from '../src/cli/name.ts'
import { loadGeoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { laneGap, layoutBoard, NODE_HEADER, noteColumnKey, notesCramped, NOTE_GAP, NOTE_W } from '../src/shared/board-geometry.ts'

/**
 * Spec 45 slice W (Part 1): write-time placement - U5 pin, U6 place, U7 a run's --at and boards free, and the CLI words
 * for them (C). Live Jam's layout is on here by a config naming an agent that is on PATH (a stand-in `claude`), never by
 * whatever this machine has installed; off is `jam: { layout: false }`.
 */

let bin = ''
const PATH0 = process.env.PATH
beforeAll(() => {
  bin = mkdtempSync(join(tmpdir(), 'mv-w-bin-'))
  writeFileSync(join(bin, 'claude'), '#!/bin/sh\nexit 0\n')
  chmodSync(join(bin, 'claude'), 0o755)
  process.env.PATH = `${bin}${delimiter}${PATH0 ?? ''}`
})
afterAll(() => { process.env.PATH = PATH0; rmSync(bin, { recursive: true, force: true }) })

let root = ''
const dir = () => join(root, 'design', 'boards')
const w = (n: string, o: unknown) => writeFileSync(join(dir(), `${n}.json`), JSON.stringify(o, null, 2) + '\n')
const raw = (n: string) => readFileSync(join(dir(), `${n}.json`), 'utf8')
const read = (n: string) => JSON.parse(raw(n))
const slide = (n: string) => `export const meta = { title: '${n}', slide: true }\nexport default () => <main>${n}</main>\n`
const frame = (scene: string, name: string, body = slide(name)) => {
  const d = join(root, 'design', 'scenes', scene, ...name.split('/').slice(0, -1))
  mkdirSync(d, { recursive: true })
  writeFileSync(join(root, 'design', 'scenes', scene, `${name}.tsx`), body)
}
const note = (scene: string, name: string, text: string) => writeFileSync(join(root, 'design', 'scenes', scene, `${name}.note.md`), text + '\n')
const layoutOn = () => writeFileSync(join(root, 'design', 'config.ts'), "export default { jam: { agent: 'claude' } }\n")
const layoutOff = () => writeFileSync(join(root, 'design', 'config.ts'), "export default { jam: { agent: 'claude', layout: false } }\n")
const S = (x: number, f: string, y = 0, extra: Record<string, unknown> = {}) => ({ key: f.replace(/\W/g, '-'), frame: f, x, y, w: 1280, h: 720, ...extra })

type Card = { frame: string; x: number; y: number; w: number; h: number }
const cards = (n: string): Card[] => read(n).nodes.map((x: Card) => ({ frame: x.frame, x: x.x, y: x.y, w: x.w ?? 760, h: x.h ?? 600 }))
const overlaps = (cs: Card[]) => {
  const out: string[] = []
  for (let i = 0; i < cs.length; i++) for (let j = i + 1; j < cs.length; j++) {
    const a = cs[i], b = cs[j]
    if (a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h + NODE_HEADER && a.y + a.h + NODE_HEADER > b.y) out.push(`${a.frame} x ${b.frame}`)
  }
  return out
}
/** The board laid out as a tidy would lay it out (the loader and the shared geometry). */
const tidyOf = async (board: string) => layoutBoard(readGeoBoard(await loadGeoContext(root), board).input)
/** Lay a board out as the page does when it opens it, and save the positions. */
const layOut = async (board: string) => {
  const g = readGeoBoard(await loadGeoContext(root), board)
  const { positions } = layoutBoard(g.input)
  const b = read(board)
  g.input.nodes.forEach((n, i) => { const p = positions.get(n.key); if (p) Object.assign(b.nodes[g.index[i]], { key: n.key, x: p.x, y: p.y, w: 1280, h: 720 }) })
  w(board, b)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mv-w-'))
  mkdirSync(dir(), { recursive: true })
  for (const f of ['01-slide', '02-slide', '03-slide']) frame('deck', f)
  frame('extra', '01-extra')
  frame('appendix', '01-more')
  layoutOn()
})
afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })

describe('U5 boards pin: every new node is written in its place', () => {
  it('a new scene on a rows board gets a band of its own after the board\'s own break, and the board stays where a tidy puts it', async () => {
    w('deck', { version: 1, layout: { rows: [['deck'], { space: 2 }, ['appendix']] }, nodes: [{ frame: 'deck/01-slide' }, { frame: 'deck/02-slide' }, { frame: 'appendix/01-more' }] })
    await layOut('deck')
    const before = read('deck').nodes
    const r = await boardsPin(root, 'deck', ['extra/01-extra'])
    expect(r).toEqual({ added: ['extra/01-extra'], already: [] })
    const b = read('deck')
    expect(b.layout).toEqual({ rows: [['deck'], { space: 2 }, ['appendix'], { space: 2 }, ['extra']] })
    expect(b.nodes.slice(0, 3)).toEqual(before)
    const added = b.nodes[3]
    expect(added).toMatchObject({ frame: 'extra/01-extra', w: 1280, h: 720 })
    expect(typeof added.x).toBe('number')
    expect(added.y).toBeGreaterThan(Math.max(...before.map((n: Card) => n.y)))
    expect(overlaps(cards('deck'))).toEqual([])
    expect((await tidyOf('deck')).moved).toBe(0)
  })

  it('a deck on a plain new board, its notes written after its slides are pinned (a Jam run\'s stubs): the board is Marver\'s to lay out, and a tidy gives the notes room', async () => {
    boardsNew(root, 'talk', {})
    expect(read('talk').layout).toEqual({ rows: [] })
    await boardsPin(root, 'talk', ['deck/01-slide', 'deck/02-slide', 'deck/03-slide'])
    expect(read('talk').layout).toEqual({ rows: [['deck']] })
    for (const f of ['01-slide', '02-slide', '03-slide']) note('deck', f, 'Aim, key, visual.')
    const cramped = async () => {
      const ctx = await loadGeoContext(root)
      return notesCramped(read('talk').nodes.map((n: Card & { key?: string }) => ({ ...n, key: n.key ?? n.frame })), { frames: ctx.frames, scenes: ctx.scenes }, () => 0)
    }
    expect(await cramped()).toBe(true)
    await layOut('talk')
    expect(await cramped()).toBe(false)
    expect(overlaps(cards('talk'))).toEqual([])
  })
  it('a frame of a listed scene joins the end of its recipe (a variant right after its group), at its slot', async () => {
    frame('deck', 'pay/a-card'); frame('deck', 'pay/b-cash'); frame('deck', 'pay/c-apple')
    w('deck', { version: 1, layout: { rows: [['deck']], scenes: { deck: { rows: [['01-slide', 'pay/a-card', 'pay/b-cash', '02-slide']] } } },
      nodes: [{ frame: 'deck/01-slide' }, { frame: 'deck/pay/a-card' }, { frame: 'deck/pay/b-cash' }, { frame: 'deck/02-slide' }] })
    await layOut('deck')
    await boardsPin(root, 'deck', ['deck/03-slide'])
    expect(read('deck').layout.scenes.deck.rows).toEqual([['01-slide', 'pay/a-card', 'pay/b-cash', '02-slide', '03-slide']])
    await boardsPin(root, 'deck', ['deck/pay/c-apple'])
    expect(read('deck').layout.scenes.deck.rows).toEqual([['01-slide', 'pay/a-card', 'pay/b-cash', 'pay/c-apple', '02-slide', '03-slide']])
    // 03 went to its slot at the end of the lane; c-apple's slot was 02's, so it was parked clear of every card
    expect(overlaps(cards('deck'))).toEqual([])
    const n03 = read('deck').nodes.find((n: Card) => n.frame === 'deck/03-slide'), n02 = read('deck').nodes.find((n: Card) => n.frame === 'deck/02-slide')
    expect(n03.y).toBe(n02.y)
    expect(n03.x).toBeGreaterThan(n02.x)
  })

  it('columns: the new scene is a column at the end, B before A kept (r1 #7); scene rows: [scene] appended', async () => {
    w('cols', { version: 1, layout: { columns: [['extra'], ['deck']] }, nodes: [{ frame: 'deck/01-slide' }, { frame: 'extra/01-extra' }] })
    await layOut('cols')
    await boardsPin(root, 'cols', ['appendix/01-more'])
    expect(read('cols').layout).toEqual({ columns: [['extra'], ['deck'], ['appendix']] })
    expect(overlaps(cards('cols'))).toEqual([])
    expect((await tidyOf('cols')).moved).toBe(0)
    w('legacy', { version: 1, sceneRows: [['deck']], nodes: [S(0, 'deck/01-slide')] })
    await boardsPin(root, 'legacy', ['extra/01-extra'])
    expect(read('legacy').sceneRows).toEqual([['deck'], ['extra']])
    expect(read('legacy').nodes[1]).toMatchObject({ frame: 'extra/01-extra', w: 1280, h: 720 })
  })

  it('rows and columns together: no band, said; the node is still placed', async () => {
    w('both', { version: 1, layout: { rows: [['deck']], columns: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    const r = await boardsPin(root, 'both', ['extra/01-extra'])
    expect(r.findings?.[0]).toMatch(/rows and columns together/)
    expect(read('both').layout).toEqual({ rows: [['deck']], columns: [['deck']] })
    expect(overlaps(cards('both'))).toEqual([])
  })

  it('r4-4: a new band\'s slot over a held card is parked clear of it', async () => {
    w('held', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide', 0, { placed: true })] })
    await boardsPin(root, 'held', ['extra/01-extra'])
    const b = read('held')
    expect(b.layout).toEqual({ rows: [['deck'], ['extra']] })
    expect(b.nodes[0]).toEqual(S(0, 'deck/01-slide', 0, { placed: true }))
    expect(overlaps(cards('held'))).toEqual([])
  })

  it('a hand board, an arranged board and a device view: nothing but the new node changes, and it overlaps no card', async () => {
    const hand = [S(0, 'deck/01-slide'), S(1400, 'deck/02-slide', 300), S(5000, 'extra/01-extra', -200)]
    w('hand', { version: 1, nodes: hand })
    await boardsPin(root, 'hand', ['deck/03-slide', 'appendix/01-more'])
    expect(read('hand').nodes.slice(0, 3)).toEqual(hand)
    expect(read('hand').nodes.slice(3).every((n: Card) => typeof n.x === 'number' && typeof n.y === 'number')).toBe(true)
    expect(overlaps(cards('hand'))).toEqual([])
    w('mine', { version: 1, arranged: true, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1400, 'deck/02-slide', 900)] })
    await boardsPin(root, 'mine', ['extra/01-extra'])
    expect(read('mine').layout).toEqual({ rows: [['deck']] })
    expect(read('mine').arranged).toBe(true)
    expect(overlaps(cards('mine'))).toEqual([])
    w('device', { version: 1, deviceView: 'mobile', layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    await boardsPin(root, 'device', ['extra/01-extra'])
    expect(read('device').layout).toEqual({ rows: [['deck']] })
    expect(overlaps(cards('device'))).toEqual([])
  })

  it('a new scene with a scene note pinned onto a hand board: its card leaves the note room in front of it (Codex code r1 #5)', async () => {
    writeFileSync(join(root, 'design', 'scenes', 'extra', '_note.md'), 'Why the extra scene is here.\n')
    w('hand', { version: 1, nodes: [S(0, 'deck/01-slide')] })
    await boardsPin(root, 'hand', ['extra/01-extra'])
    const n = read('hand').nodes[1]
    expect(n.y).toBe(0)
    // the scene note's column (SCENE_NOTE_W + NOTE_GAP) sits in front of the card it is hosted by, clear of the card before
    expect(n.x - (380 + NOTE_GAP)).toBeGreaterThanOrEqual(1280)
    // a second frame of the scene does not host it: no extra room
    frame('extra', '02-extra')
    await boardsPin(root, 'hand', ['extra/02-extra'])
    const m = read('hand').nodes[2]
    expect(m.x - (n.x + 1280)).toBeLessThan(380)
    expect(overlaps(cards('hand'))).toEqual([])
  })

  it('a frame pinned above its scene\'s node takes the scene note over: its room is left clear on an arranged board (Codex code r2 #1)', async () => {
    writeFileSync(join(root, 'design', 'scenes', 'extra', '_note.md'), 'Why the extra scene is here.\n')
    frame('extra', '02-extra')
    w('mine', { version: 1, arranged: true, layout: { rows: [['deck'], ['extra']] }, nodes: [S(0, 'deck/01-slide'), S(0, 'extra/01-extra', 1200)] })
    await boardsPin(root, 'mine', ['extra/02-extra'])
    const b = read('mine')
    expect(b.arranged).toBe(true)
    expect(b.nodes.slice(0, 2)).toEqual([S(0, 'deck/01-slide'), S(0, 'extra/01-extra', 1200)])
    const cs = cards('mine')
    expect(overlaps(cs)).toEqual([])
    // the scene's host is whichever of its nodes reads first; the note's column in front of it overlaps no card
    const ex = cs.filter((c) => c.frame.startsWith('extra/')).sort((a, c) => a.y - c.y || a.x - c.x)
    const host = ex[0]
    const room = 380 + NOTE_GAP
    const col = { x: host.x - room, y: host.y, w: room, h: host.h }
    expect(overlaps([...cs.filter((c) => c !== host), { frame: 'note', ...col }]).filter((o) => o.includes('note'))).toEqual([])
  })

  it('a node whose frame is gone from disk never hosts the scene note: the newcomer that does gets its room (Codex code r3)', async () => {
    writeFileSync(join(root, 'design', 'scenes', 'extra', '_note.md'), 'Why the extra scene is here.\n')
    frame('extra', '02-extra')
    // extra/09-gone reads first (y -1200) but has no file: the page skips it, so extra/02-extra hosts the note
    w('mine', { version: 1, arranged: true, layout: { rows: [['deck'], ['extra']] }, nodes: [S(0, 'deck/01-slide'), S(0, 'extra/09-gone', -1200)] })
    await boardsPin(root, 'mine', ['extra/02-extra'])
    const cs = cards('mine').filter((c) => c.frame !== 'extra/09-gone')
    expect(overlaps(cs)).toEqual([])
    const host = cs.find((c) => c.frame === 'extra/02-extra')!
    const room = 380 + NOTE_GAP
    const col = { x: host.x - room, y: host.y, w: room, h: host.h }
    expect(overlaps([...cs.filter((c) => c !== host), { frame: 'note', ...col }]).filter((o) => o.includes('note'))).toEqual([])
  })

  it('a Doc is written with no size, as the canvas saves one, and still placed', async () => {
    frame('extra', 'notes', "import { Doc } from '@marver-design/marver/content'\nexport default () => <Doc><p>x</p></Doc>\n")
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    await boardsPin(root, 'deck', ['extra/notes'])
    const n = read('deck').nodes[1]
    expect(n.frame).toBe('extra/notes')
    expect(typeof n.x).toBe('number')
    expect(n.w).toBeUndefined()
    expect(n.h).toBeUndefined()
  })

  it('off (`jam: { layout: false }`): positionless, as 0.44', async () => {
    layoutOff()
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    await boardsPin(root, 'deck', ['extra/01-extra'])
    expect(read('deck')).toEqual({ version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), { frame: 'extra/01-extra' }] })
  })
})

describe('U6 boards place: the canvas tidy\'s gap, with room for notes', () => {
  it('a noted frame placed after a slide gets laneGap, the frames after it make room, and the page finds no note cramped', async () => {
    note('deck', '03-slide', 'Say the number first.')
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1434, 'deck/02-slide')] })
    const p = await boardsPlace(root, 'deck', ['deck/03-slide'], { after: 'deck/01-slide' })
    expect(p).toMatchObject({ added: true, shifted: 1 })
    const ctx = await loadGeoContext(root)
    const f = (id: string) => ctx.frames.find((x) => x.id === id)!
    const gap = laneGap(f('deck/01-slide'), f('deck/03-slide'), ctx)
    expect(gap).toBe(Math.max(140, 1280 * 0.12) + NOTE_W + NOTE_GAP)
    const at = (id: string) => read('deck').nodes.find((n: Card) => n.frame === id)
    expect(at('deck/03-slide').x).toBe(Math.round(1280 + gap))
    expect(at('deck/02-slide').x).toBe(Math.round(1434 + 1280 + gap))
    const nodes = read('deck').nodes.map((n: Card & { key: string }) => ({ ...n }))
    expect(notesCramped(nodes, { frames: ctx.frames, scenes: ctx.scenes }, () => 0)).toBe(false)
    // before: the noted frame keeps its note room in front of it, its anchor follows
    w('deck2', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1434, 'deck/02-slide')] })
    await boardsPlace(root, 'deck2', ['deck/03-slide'], { before: 'deck/02-slide' })
    const n2 = read('deck2').nodes.map((n: Card & { key: string }) => ({ ...n }))
    expect(n2.find((n: Card) => n.frame === 'deck/03-slide').x).toBe(1434 + NOTE_W + NOTE_GAP)
    expect(notesCramped(n2, { frames: ctx.frames, scenes: ctx.scenes }, () => 0)).toBe(false)
  })

  it('a tall measured note pushes the bands below down by the difference; without a note, today\'s positions', async () => {
    note('deck', '03-slide', 'A long note.')
    const lower = S(0, 'appendix/01-more', 1200)
    w('deck', { version: 1, layout: { rows: [['deck'], ['appendix']] }, nodes: [S(0, 'deck/01-slide'), lower] })
    mkdirSync(join(root, 'design', '.local'), { recursive: true })
    writeFileSync(join(root, 'design', '.local', 'note-heights.json'), JSON.stringify({ [noteColumnKey('deck/03-slide', 'A long note.')]: 2000 }))
    const p = await boardsPlace(root, 'deck', ['deck/03-slide'], { after: 'deck/01-slide' })
    expect(p.pushed).toBe(1)
    expect(read('deck').nodes.find((n: Card) => n.frame === 'appendix/01-more').y).toBe(1200 + 2000 - (720 + NODE_HEADER))
    // no note: 0.44's numbers, nothing pushed
    w('plain', { version: 1, layout: { rows: [['deck'], ['appendix']] }, nodes: [S(0, 'deck/01-slide'), lower] })
    const q = await boardsPlace(root, 'plain', ['deck/02-slide'], { after: 'deck/01-slide' })
    expect(q.pushed).toBeUndefined()
    expect(read('plain').nodes.find((n: Card) => n.frame === 'deck/02-slide')).toMatchObject({ x: 1434, y: 0 })
    expect(read('plain').nodes.find((n: Card) => n.frame === 'appendix/01-more').y).toBe(1200)
  })

  it('off: the noted frame gets 0.44\'s gap', async () => {
    layoutOff()
    note('deck', '03-slide', 'Say the number first.')
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    await boardsPlace(root, 'deck', ['deck/03-slide'], { after: 'deck/01-slide' })
    expect(read('deck').nodes[1]).toMatchObject({ frame: 'deck/03-slide', x: 1434 })
  })
})

describe('U7 a run\'s --at, and boards free', () => {
  const RUN0 = process.env.MARVER_JAM_RUN
  afterEach(() => { if (RUN0 === undefined) delete process.env.MARVER_JAM_RUN; else process.env.MARVER_JAM_RUN = RUN0 })

  it('refused on a composed board with --run and with only MARVER_JAM_RUN, naming the nearest frame; nothing written', async () => {
    delete process.env.MARVER_JAM_RUN
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1434, 'deck/02-slide')] })
    const was = raw('deck')
    // --run: refused before the frame is asked for (no canvas is running here to give it)
    await expect(boardsPlaceAt(root, 'deck', ['deck/03-slide'], { at: '2900,100', run: 'r-12345678.1' }, false))
      .rejects.toThrow('deck lays its frames out itself - use `npx marver boards place deck deck/03-slide --after deck/02-slide`')
    process.env.MARVER_JAM_RUN = 'r-12345678.1'
    await expect(boardsPlaceAt(root, 'deck', ['deck/03-slide'], { at: '-500,0' }, false)).rejects.toThrow(/--after deck\/01-slide`$/)
    await expect(boardsPlaceAt(root, 'deck', ['deck/03-slide', 'extra/01-extra'], { at: '0,0' }, true)).rejects.toThrow(/then each next frame --after the one before\), or `npx marver boards pin deck deck\/03-slide extra\/01-extra` without --at/)
    w('empty', { version: 1, auto: true, nodes: [] })
    await expect(boardsPlaceAt(root, 'empty', ['deck/03-slide'], { at: '0,0' }, false)).rejects.toThrow(/use `npx marver boards pin empty deck\/03-slide` without --at/)
    expect(raw('deck')).toBe(was)
    // a hand board is the run's to place on
    w('hand', { version: 1, nodes: [S(0, 'deck/01-slide')] })
    expect((await boardsPlaceAt(root, 'hand', ['deck/03-slide'], { at: '3000,0' }, false)).frames[0]).toMatchObject({ x: 3000, y: 0, added: true })
  })

  it('an arranged composed board is arranged by hand: a run\'s --at is allowed there and holds the frame; the same board not arranged still refuses it', async () => {
    process.env.MARVER_JAM_RUN = 'r-12345678.1'
    w('mine', { version: 1, arranged: true, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1434, 'deck/02-slide', 900)] })
    expect((await boardsPlaceAt(root, 'mine', ['deck/03-slide'], { at: '3000,2000' }, false)).frames[0]).toMatchObject({ x: 3000, y: 2000, added: true })
    expect(read('mine').nodes[2]).toMatchObject({ frame: 'deck/03-slide', x: 3000, y: 2000 })
    expect(read('mine').arranged).toBe(true)
    // pin --at too
    expect((await boardsPlaceAt(root, 'mine', ['extra/01-extra'], { at: '6000,0' }, true)).frames[0]).toMatchObject({ x: 6000, y: 0 })
    delete process.env.MARVER_JAM_RUN
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(1434, 'deck/02-slide', 900)] })
    const was = raw('deck')
    await expect(boardsPlaceAt(root, 'deck', ['deck/03-slide'], { at: '3000,2000', run: 'r-12345678.1' }, false)).rejects.toThrow(/deck lays its frames out itself/)
    expect(raw('deck')).toBe(was)
  })

  it('off: a run\'s --at holds the frame, as 0.44', async () => {
    layoutOff()
    process.env.MARVER_JAM_RUN = 'r-12345678.1'
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    expect((await boardsPlaceAt(root, 'deck', ['deck/03-slide'], { at: '3000,0' }, false)).frames[0]).toMatchObject({ x: 3000 })
    expect(read('deck').nodes[1].placed).toBe(true)
  })

  it('the owner\'s --at still holds the frame on a composed board', async () => {
    delete process.env.MARVER_JAM_RUN
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    await boardsPlaceAt(root, 'deck', ['deck/02-slide'], { at: '0,2000' }, false)
    expect(read('deck').nodes[1]).toMatchObject({ frame: 'deck/02-slide', x: 0, y: 2000, placed: true })
  })

  it('free strips placed (all, or a scene\'s) and adds a band for each freed scene in y order', async () => {
    w('deck', { version: 1, layout: { rows: [['deck'], { space: 3 }, ['deck']] }, nodes: [
      S(0, 'deck/01-slide', 0, { placed: true }), S(0, 'extra/01-extra', 4000, { placed: true }), S(0, 'appendix/01-more', 2000, { placed: true }), S(2000, 'deck/02-slide')] })
    const one = boardsFree(root, 'deck', 'extra')
    expect(one).toEqual({ board: 'deck', freed: ['extra/01-extra'], bands: ['extra'] })
    expect(read('deck').nodes[0].placed).toBe(true)
    expect(read('deck').nodes[1].placed).toBeUndefined()
    const all = boardsFree(root, 'deck')
    expect(all).toEqual({ board: 'deck', freed: ['deck/01-slide', 'appendix/01-more'], bands: ['appendix'] })
    expect(read('deck').nodes.some((n: { placed?: boolean }) => n.placed)).toBe(false)
    expect(read('deck').layout.rows).toEqual([['deck'], { space: 3 }, ['deck'], { space: 3 }, ['extra'], { space: 3 }, ['appendix']])
    const was = raw('deck')
    expect(boardsFree(root, 'deck')).toEqual({ board: 'deck', freed: [], bands: [] })
    expect(raw('deck')).toBe(was)
    // y order: two scenes freed at once
    w('two', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide'), S(0, 'extra/01-extra', 4000, { placed: true }), S(0, 'appendix/01-more', 2000, { placed: true })] })
    expect(boardsFree(root, 'two').bands).toEqual(['appendix', 'extra'])
    expect(read('two').layout.rows).toEqual([['deck'], ['appendix'], ['extra']])
    w('device', { version: 1, deviceView: 'mobile', nodes: [S(0, 'deck/01-slide', 0, { placed: true })] })
    expect(() => boardsFree(root, 'device')).toThrow(/device view \(mobile\)/)
    expect(() => boardsFree(root, 'deck', 'a/b')).toThrow(/is not a scene/)
  })
})

describe('C the CLI: pin, place, free and a run\'s --at', () => {
  const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
  const run = (args: string[], env: Record<string, string> = {}) => new Promise<{ code: number; out: string; err: string }>((res) => {
    const e = { ...process.env, ...env }
    if (!('MARVER_JAM_RUN' in env)) delete e.MARVER_JAM_RUN
    execFile(process.execPath, [CLI, 'boards', ...args, '--root', root], { env: e }, (err, out, errOut) => res({ code: err ? (err as { code?: number }).code ?? 1 : 0, out, err: errOut }))
  })

  it('pin prints what it added and a recipe it could not band; free says what it freed; a run\'s --at exits 1 with the refusal', async () => {
    w('both', { version: 1, layout: { rows: [['deck']], columns: [['deck']] }, nodes: [S(0, 'deck/01-slide')] })
    const pin = await run(['pin', 'both', 'extra/01-extra'])
    expect(pin.code).toBe(0)
    expect(pin.out).toMatch(/\+ extra\/01-extra on both\n\s+note: the board's recipe has rows and columns together/)
    w('deck', { version: 1, layout: { rows: [['deck']] }, nodes: [S(0, 'deck/01-slide', 0, { placed: true }), S(1434, 'deck/02-slide')] })
    const at = await run(['place', 'deck', 'deck/03-slide', '--at', '3000,0'], { MARVER_JAM_RUN: 'r-12345678.1' })
    expect(at.code).toBe(1)
    expect(at.err).toContain('deck lays its frames out itself - use `npx marver boards place deck deck/03-slide --after deck/02-slide`')
    const free = await run(['free', 'deck'])
    expect(free.code).toBe(0)
    expect(free.out).toContain('freed on deck: deck/01-slide - the board\'s layout places them from now on')
    expect((await run(['free', 'deck'])).out).toContain('nothing held on deck - the layout already places every frame')
    const place = await run(['place', 'deck', 'deck/03-slide', '--after', 'deck/02-slide'])
    expect(place.out).toMatch(/\+ deck\/03-slide on deck, after deck\/02-slide/)
  }, 30_000)
})

describe('an agent\'s drawing on a board (`marver draw new <board>`, POST draw/new)', () => {
  // the Connect harness of boards.test.ts: the route end to end, no HTTP server
  const drive = (layout: boolean, body: unknown, route = 'draw/new') => {
    const mw = apiMiddleware(root, { layout, viewports: { mobile: { width: 390, height: 844 } } })
    const req: any = { method: 'POST', url: `${ROUTE}/api/${route}`, headers: { host: 'localhost:5200', cookie: 'mv_c=tok', 'x-mv-c': 'tok', origin: 'http://localhost:5200' },
      _cbs: {} as Record<string, (arg?: unknown) => void>, on(ev: string, cb: (arg?: unknown) => void) { this._cbs[ev] = cb; return this }, destroy() {} }
    const res: any = { statusCode: 0, headers: {}, body: '', setHeader() {}, end(s?: string) { this.body = s ?? ''; this._done?.() } }
    const done = new Promise<{ status: number; json: any }>((resolve) => {
      res._done = () => resolve({ status: res.statusCode, json: JSON.parse(res.body || 'null') })
      void mw(req, res, () => resolve({ status: 404, json: null }))
    })
    // fed once the handler listens (it imports a module or two first)
    const feed = () => { if (!req._cbs.end) { setTimeout(feed, 5); return } req._cbs.data?.(Buffer.from(JSON.stringify(body))); req._cbs.end() }
    feed()
    return done
  }

  it('with the layout on it is pinned at the drawing\'s size, clear of every card; off, positionless as 0.44', async () => {
    w('deck', { version: 1, nodes: [S(0, 'deck/01-slide')] })
    const r = await drive(true, { board: 'deck', scene: 'sketches', name: 'flow', size: { w: 1200, h: 800 } })
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(read('deck').nodes[1]).toMatchObject({ frame: 'sketches/flow', w: 1200, h: 800 })
    expect(overlaps(cards('deck'))).toEqual([])
    await drive(false, { board: 'deck', scene: 'sketches', name: 'plain' })
    expect(read('deck').nodes[2]).toEqual({ frame: 'sketches/plain' })
  })
  it('POST layout/note-heights merges the page\'s measured note columns into design/.local/note-heights.json', async () => {
    const r = await drive(true, { heights: { 'deck/01-slide#aaaa': 900.4, 'deck/02-slide#bbbb': -3 } }, 'layout/note-heights')
    expect(r.status, JSON.stringify(r.json)).toBe(200)
    expect(r.json).toEqual({ ok: true, changed: 1 })
    expect(JSON.parse(readFileSync(join(root, 'design', '.local', 'note-heights.json'), 'utf8'))).toEqual({ 'deck/01-slide#aaaa': 900 })
    expect((await drive(true, { heights: [1] }, 'layout/note-heights')).status).toBe(400)
  })
})
