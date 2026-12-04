import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { layoutBoard, type GeoFrame, type GeoInput } from '../src/shared/board-geometry.ts'
import { FRAME_CHECKS, lintBoard, noteText, titleNumber, type LintContext } from '../src/shared/board-lint.ts'
import { pinFrames, placeFrame } from '../src/server/boards.ts'

// U8 (spec 45): the layout lint, on synthetic boards shaped like the audit's findings - never anyone's real files.
const VIEWPORTS = { mobile: { width: 390, height: 844 } }
const slide = (scene: string, name: string, extra: Partial<GeoFrame> = {}): GeoFrame => ({ id: `${scene}/${name}`, scene, slide: true, ...extra })
const input = (over: Partial<GeoInput>): GeoInput => ({ nodes: [], frames: [], scenes: [], viewports: VIEWPORTS, heights: {}, noteH: () => 0, layout: undefined, ...over })
const ctx = (over: Partial<LintContext> = {}): LintContext => ({ board: 'b', titles: {}, ...over })
const nodesOf = (frames: GeoFrame[]) => frames.map((f, i) => ({ key: `n${i}`, frame: f.id }))
const scenesOf = (frames: GeoFrame[]) => [...new Set(frames.map((f) => f.scene))].map((name) => ({ name }))
/** the board laid out as the canvas would, so only what a test sets up is off */
const laidOut = (g: GeoInput): GeoInput => {
  const pos = layoutBoard(g).positions
  return { ...g, nodes: g.nodes.map((n) => ({ ...n, ...(pos.get(n.key) ?? {}) })) }
}
const checks = (fs: { check: string; who: string }[]) => fs.map((f) => `${f.who}:${f.check}`)

describe('U8 layout lint', () => {
  it('a clean board, laid out by its recipe, has no findings', () => {
    const frames = [slide('a', '01'), slide('a', '02'), slide('b', '01')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a'], ['b']] } }))
    expect(lintBoard(g, ctx())).toEqual([])
  })

  it('coverage: scenes and frames missing from the recipe, and names that are not there', () => {
    const frames = [slide('a', '01'), slide('a', '02'), slide('b', '01')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a', 'ghost']], scenes: { a: { rows: [['01', 'gone']] } } } }))
    const texts = lintBoard(g, ctx()).filter((f) => f.check === 'recipe').map((f) => f.text)
    expect(texts).toContain("scenes missing from the board's recipe: b")
    expect(texts).toContain("the board's recipe names scenes that do not exist: ghost")
    expect(texts).toContain("frames missing from a's recipe: 02")
    expect(texts).toContain("a's recipe names frames that are not on the board: gone")
  })

  it('a spacer-only lane and space:600 (Calepin\'s pixel values)', () => {
    const frames = [slide('a', '01'), slide('b', '01')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a'], [{ space: 600 }], ['b']] } }))
    const texts = lintBoard(g, ctx()).filter((f) => f.check === 'recipe').map((f) => f.text)
    expect(texts.some((t) => /lane holding only a spacer/.test(t))).toBe(true)
    expect(texts.some((t) => /\{space:600\}/.test(t))).toBe(true)
    // rows and columns together
    const both = lintBoard(laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a']], columns: [['b']] } })), ctx())
    expect(both.some((f) => /rows and columns together/.test(f.text))).toBe(true)
  })

  describe('drift, built by the real pin, place and reflow sequence (D2)', () => {
    let root = ''
    afterEach(() => { if (root) rmSync(root, { recursive: true, force: true }) })
    it('a noted frame placed with place\'s gap drifts from where the recipe puts it', () => {
      root = mkdtempSync(join(tmpdir(), 'mv-lint-'))
      mkdirSync(join(root, 'design', 'boards'), { recursive: true })
      const file = join(root, 'design', 'boards', 'deck.json')
      writeFileSync(file, JSON.stringify({ version: 1, name: 'deck', layout: { rows: [['deck']] }, nodes: [] }, null, 2) + '\n')
      const frames = [slide('deck', '01'), slide('deck', '02'), slide('deck', '03', { note: 'Say the number first.' })]
      const scenes = [{ name: 'deck' }]
      const live = frames.map((f) => f.id)
      // pin: two positionless nodes
      pinFrames(root, 'deck', ['deck/01', 'deck/02'], live)
      // the reflow: the page lays the board out when it opens it, and saves the positions
      const read = () => JSON.parse(readFileSync(file, 'utf8')) as { nodes: { key?: string; frame: string; x?: number; y?: number }[]; layout: unknown }
      const geoOf = () => { const b = read(); return input({ nodes: b.nodes.map((n, i) => ({ key: n.key ?? `k${i}`, frame: n.frame, ...(n.x !== undefined ? { x: n.x, y: n.y } : {}) })), frames, scenes, layout: b.layout }) }
      const pos = layoutBoard(geoOf()).positions
      const b = read()
      b.nodes = b.nodes.map((n, i) => ({ ...n, key: `k${i}`, ...pos.get(`k${i}`) }))
      writeFileSync(file, JSON.stringify(b, null, 2) + '\n')
      expect(lintBoard(geoOf(), ctx({ board: 'deck', type: 'deck' })).filter((f) => f.check === 'drift')).toEqual([])
      // place: the noted 03 after 02, at place's own gap (no note room)
      placeFrame(root, 'deck', 'deck/03', 'after', 'deck/02', frames, VIEWPORTS, {})
      const after = read()
      const g = geoOf()
      g.nodes = after.nodes.map((n, i) => ({ key: n.key ?? `k${i}`, frame: n.frame, ...(typeof n.x === 'number' ? { x: n.x, y: n.y } : {}) }))
      const drift = lintBoard(g, ctx({ board: 'deck', type: 'deck' })).filter((f) => f.check === 'drift')
      expect(drift.map((f) => f.text)).toContain('a tidy would move 1 frame')
      expect(drift.find((f) => /drift after tidy/.test(f.text))?.frames).toEqual(['deck/03'])
      // an arranged board is the owner's: no drift
      expect(lintBoard(g, ctx({ board: 'deck', type: 'deck', arranged: true })).filter((f) => f.check === 'drift')).toEqual([])
    })
  })

  it('the band-gap ratio: a {space:2} break under twice the in-row gap reads as "next" (D3)', () => {
    const frames = [...['01', '02', '03'].map((n) => slide('a', n, { note: 'n' })), ...['01', '02'].map((n) => slide('b', n, { note: 'n' }))]
    const at = (space: number) => lintBoard(laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a'], { space }, ['b']] } })), ctx())
    expect(at(2).filter((f) => f.check === 'band-gap')).toHaveLength(1)
    expect(at(2).find((f) => f.check === 'band-gap')!.text).toMatch(/under twice the 438 px between frames in a row/)
    expect(at(8).filter((f) => f.check === 'band-gap')).toEqual([])
  })

  it('inline alternatives: "(B:" and shared title numbers outside a variant group (D4); a meta.of pair is not flagged', () => {
    const frames = [slide('p', '06c'), slide('p', '06f'), slide('p', '06g'), slide('p', '07'), slide('p', 'a-x', { variantGroup: 'p/x', variant: 'a' }), slide('p', 'b-x', { variantGroup: 'p/x', variant: 'b' })]
    const titles = { 'p/06f': '13 · How a campaign runs (B: logos on the line)', 'p/06g': '13 · How a campaign runs (C: who and when)', 'p/07': '14 · Ambition', 'p/a-x': '15 · Close', 'p/b-x': '15 · Close (B: shorter)', 'p/06c': 'Context (B: aside)' }
    const out = lintBoard(laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames) })), ctx({ titles }))
    const alt = out.filter((f) => f.check === 'alternatives')
    expect(alt.map((f) => f.text)).toEqual([
      '06f, 06g look like two options for frame 13, but they play one after the other. Tag them to make them variants, or retire one.',
      '06c is titled as an option ("(B:") but plays in the sequence. Tag it to make it a variant, or retire it.',
    ])
    expect(alt.every((f) => f.who === 'owner')).toBe(true)
    expect(titleNumber('13 · x')).toBe(13)
    expect(titleNumber('04. Summary')).toBe(4)
    expect(titleNumber('2027 planning')).toBe(null)
    expect(titleNumber('Retired · 09 machine')).toBe(null)
  })

  it('deck numbering: a slide\'s number matches its place (D5); a variant run is one place', () => {
    const frames = [slide('d', '01'), slide('d', '02'), slide('d', 'a-x', { variantGroup: 'd/x', variant: 'a' }), slide('d', 'b-x', { variantGroup: 'd/x', variant: 'b' }), slide('d', '04')]
    const good = { 'd/01': '01 · Cover', 'd/02': '02 · Why', 'd/a-x': '03 · How', 'd/b-x': '03 · How', 'd/04': '04 · End' }
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames) }))
    expect(lintBoard(g, ctx({ type: 'deck', titles: good })).filter((f) => f.check === 'deck')).toEqual([])
    const bad = { ...good, 'd/02': '05 · Why', 'd/04': '02 · End' }
    const deck = lintBoard(g, ctx({ type: 'deck', titles: bad })).filter((f) => f.check === 'deck')
    expect(deck).toHaveLength(1)
    expect(deck[0].text).toBe('2 of 4 slides in d have a number that differs from their place (02 is numbered 5 at place 2). Renumber them, or say the order you want.')
    // not a deck board: no numbering check
    expect(lintBoard(g, ctx({ titles: bad })).filter((f) => f.check === 'deck')).toEqual([])
  })

  it('a Doc on a deck (D8)', () => {
    const frames: GeoFrame[] = [slide('d', '01'), { id: 'd/02s-spec', scene: 'd', contentWidth: 760 }]
    const out = lintBoard(laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames) })), ctx({ type: 'deck' }))
    expect(out.filter((f) => f.check === 'deck').map((f) => f.text)).toEqual(["02s-spec is not a slide but sits on this deck, so it can end up in the deck's play and PDF. Move it to a board of its own?"])
  })

  it('archive: a -vN holding "Retired ·" (A2), an unlisted version (A1), a retired frame in a live scene (A4)', () => {
    const frames = [slide('t-v1', '08'), slide('t-v1', '09-machine'), slide('t-v2', '01'), slide('archive', 'readme')]
    const titles = { 't-v1/09-machine': 'Retired · 09 The machine' }
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['archive'], { space: 4 }, ['t-v2']], scenes: { 't-v2': { rows: [['01']] } } } }))
    const out = lintBoard(g, ctx({ board: 'archive', archive: true, type: 'archive', titles })).filter((f) => f.check === 'archive').map((f) => f.text)
    expect(out).toContain('t-v1 holds a retired frame (09-machine), so it plays inside the version. Was this version made by hand?')
    expect(out).toContain('1 version on archive has no band of its own: t-v1.')
    expect(out).toContain('t-v1 has no order of its own on archive, so its frames lay out by name, not as the deck played.')
    // a live board: the version does not belong there, and a retired frame stays in a live scene
    const live = [slide('t', '01'), slide('t', '09'), slide('t-v3', '01')]
    const lo = lintBoard(laidOut(input({ nodes: nodesOf(live), frames: live, scenes: scenesOf(live) })), ctx({ board: 'deck', titles: { 't/09': 'Retired · 09' } })).filter((f) => f.check === 'archive').map((f) => f.text)
    expect(lo).toEqual(['t-v3 is a kept version but sits on deck, not on an archive board. Move it to the archive?', '09 is retired but still in a live scene. Move it to the archive?'])
    // versions split across two archive boards
    expect(lintBoard(g, ctx({ board: 'archive', archive: true, versionHomes: { t: ['archive', 'deck-archive'] } })).some((f) => f.text === 'The versions of t are split across archive, deck-archive. Keep them on one archive board?')).toBe(true)
  })

  it('held frames on a composed board are the owner\'s to free (D1)', () => {
    const frames = [slide('a', '01'), slide('a', '02')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['a']] } }))
    g.nodes[1] = { ...g.nodes[1], placed: true }
    const held = lintBoard(g, ctx()).filter((f) => f.check === 'held')
    expect(held).toEqual([{ check: 'held', who: 'owner', frames: ['a/02'], text: '1 frame on this board is held where it was dropped, so its layout cannot keep a in order. Tag @marver "free the held frames" to put them back in the layout.' }])
    // a hand board: holding is how it works
    const hand = { ...g, layout: undefined }
    expect(lintBoard(hand, ctx()).filter((f) => f.check === 'held')).toEqual([])
  })

  it('notes: taller than 1.3x their card, and missing in a noted scene (D6)', () => {
    const frames = [slide('s', '01', { note: 'n' }), slide('s', '02', { note: 'n' }), slide('s', '03', { note: 'n' }), slide('s', '04')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), noteH: (k) => (k === 'n0' ? 1100 : k === 'n1' ? 900 : 0) }))
    const notes = lintBoard(g, ctx()).filter((f) => f.check === 'notes')
    expect(notes.map((f) => f.text)).toEqual(['1 note runs well below its frame: 01. Shorten it, or move the detail into the frame.', '1 frame in s has no note while the rest do: 04'])
  })

  it('a variant run with no isolating space, for the session', () => {
    const frames = [slide('s', '01'), slide('s', 'a-x', { variantGroup: 's/x', variant: 'a' }), slide('s', 'b-x', { variantGroup: 's/x', variant: 'b' }), slide('s', '03')]
    const run = (recipe: unknown) => lintBoard(laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['s']], scenes: { s: recipe } } })), ctx()).filter((f) => f.check === 'variant-space')
    expect(run({ rows: [['01', 'x', '03']] })).toHaveLength(1)
    expect(run({ rows: [['01', { space: 2 }, 'x', { space: 2 }, '03']] })).toEqual([])
    expect(run({ rows: [['01', '03'], ['x']] })).toEqual([])
  })

  it('--run: only the frame checks, on the run\'s own frames', () => {
    const frames = [slide('d', '01'), slide('d', '02'), { id: 'd/doc', scene: 'd', contentWidth: 760 }, slide('e', '01')]
    const g = laidOut(input({ nodes: nodesOf(frames), frames, scenes: scenesOf(frames), layout: { rows: [['d']] } }))
    const all = lintBoard(g, ctx({ type: 'deck', titles: { 'd/01': '02 · a', 'd/02': '02 · b' } }))
    expect(all.some((f) => f.check === 'recipe')).toBe(true)
    const mine = lintBoard(g, ctx({ type: 'deck', titles: { 'd/01': '02 · a', 'd/02': '02 · b' }, frames: ['d/doc'] }))
    expect(mine.map((f) => f.check)).toEqual(['deck'])
    expect(mine.every((f) => FRAME_CHECKS.includes(f.check) && f.frames?.includes('d/doc'))).toBe(true)
  })

  it('noteText: the owner findings, at most 5, numbered', () => {
    const f = (i: number, who: 'owner' | 'session' = 'owner') => ({ check: 'notes' as const, who, text: `t${i}` })
    expect(noteText([f(1, 'session'), f(2), f(3), f(4), f(5), f(6), f(7)])).toBe('1. t2\n2. t3\n3. t4\n4. t5\n5. t6')
    expect(noteText([f(1, 'session')])).toBe('')
    expect(checks([f(1)])).toEqual(['owner:notes'])
  })
})

describe('recipeProblems: boards tidy --recipe\'s dry run', async () => {
  const { recipeProblems } = await import('../src/shared/board-lint.ts')
  const known = new Set(['a', 'b'])
  it('a good recipe passes', () => {
    expect(recipeProblems({ rows: [['a'], { space: 4 }, ['b']], scenes: { a: { rows: [['01', { space: 2 }, 'x']] } } }, known)).toEqual([])
  })
  it('refuses an unknown scene, a spacer-only lane, space over 8, rows and columns together', () => {
    expect(recipeProblems({ rows: [['a', 'ghost']] }, known)).toEqual(['the recipe names scenes that do not exist: ghost'])
    expect(recipeProblems({ rows: [['a'], [{ space: 2 }], ['b']] }, known)).toEqual(['the recipe has a lane holding only a spacer'])
    expect(recipeProblems({ rows: [['a'], { space: 600 }, ['b']] }, known)).toEqual(['the recipe has {space:600} - a space is 1 to 8 gutters'])
    expect(recipeProblems({ rows: [['a']], columns: [['b']] }, known)).toEqual(['the recipe has rows and columns together'])
    expect(recipeProblems({ scenes: { a: { rows: [['x']], columns: [['y']] }, zz: { rows: [] } } }, known)).toEqual(["a's recipe has rows and columns together", 'the recipe has a recipe for a scene that does not exist: zz'])
    expect(recipeProblems([], known)).toHaveLength(1)
  })
})
