import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'

// spec 45 contract: the shared geometry (U1-U4) and the page/server parity. The page's store is imported with its
// virtual modules mocked, as apply-manifest.test.ts does.
const VIEWPORTS = { mobile: { width: 390, height: 844 }, desktop: { width: 1440, height: 900 }, laptop: { width: 1280, height: 800 } }
vi.mock('virtual:sh-config', () => ({ default: { viewports: VIEWPORTS, themes: ['light', 'dark'], noTheme: false } }))
vi.mock('virtual:sh-data', () => ({ default: null }))
const g = globalThis as Record<string, unknown>
g.addEventListener ??= () => {}
g.removeEventListener ??= () => {}
g.window ??= globalThis
g.document ??= { cookie: '', querySelector: () => null, addEventListener: () => {}, visibilityState: 'visible' }
g.location ??= { origin: 'http://localhost', hash: '', pathname: '/', search: '' }

const geo = await import('../src/shared/board-geometry.ts')
const { sha256 } = await import('../src/shared/sha256.ts')
const { placeNewcomers } = await import('../src/shared/auto-place.ts')
const { tidy, parseLayout } = await import('../src/client/shell/tidy.ts')
type GeoFrame = import('../src/shared/board-geometry.ts').GeoFrame
type GeoInput = import('../src/shared/board-geometry.ts').GeoInput

const slide = (scene: string, name: string, extra: Partial<GeoFrame> = {}): GeoFrame => ({ id: `${scene}/${name}`, scene, slide: true, ...extra })
const input = (over: Partial<GeoInput>): GeoInput => ({ nodes: [], frames: [], scenes: [], viewports: VIEWPORTS, heights: {}, noteH: () => 0, layout: undefined, ...over })

describe('sha256 and the identities', () => {
  it('matches node:crypto on every padding boundary and on non-ASCII text', () => {
    for (const s of ['', 'a', 'x'.repeat(55), 'x'.repeat(56), 'x'.repeat(63), 'x'.repeat(64), 'x'.repeat(65), 'y'.repeat(1000), 'slides · 13 – é 🎛️', JSON.stringify({ nodes: [{ frame: 'a/b', x: 1 }] }, null, 2) + '\n']) {
      expect(sha256(s)).toBe(createHash('sha256').update(s).digest('hex'))
    }
  })
  it('boardRev is the first 8 hex of the file text sha256', () => {
    const text = '{\n  "nodes": []\n}\n'
    expect(geo.boardRev(text)).toBe(createHash('sha256').update(text).digest('hex').slice(0, 8))
    expect(geo.boardRev(text + ' ')).not.toBe(geo.boardRev(text))
  })
  it('noteColumnKey names the frame and changes with what its column holds', () => {
    const k = geo.noteColumnKey('deck/01', 'A note')
    expect(k.startsWith('deck/01#')).toBe(true)
    expect(geo.noteColumnKey('deck/01', 'A note')).toBe(k)
    expect(geo.noteColumnKey('deck/01', 'A note, edited')).not.toBe(k)
    expect(geo.noteColumnKey('deck/01', 'A note', 'The scene')).not.toBe(k)
    expect(geo.noteColumnKey('deck/02', 'A note')).not.toBe(k)
  })
  it('boardNodeKeys keeps file keys and mints the page\'s keys for blank and duplicate ones', async () => {
    const { stableNodeKey } = await import('../src/client/shell/keys.ts')
    const keys = geo.boardNodeKeys('b', [{ frame: 's/a', key: 'k1' }, { frame: 's/a' }, { frame: 's/b', key: 'k1' }, null, { nope: 1 }, { frame: 's/a', key: '' }])
    expect(keys).toEqual(['k1', stableNodeKey('b', 's/a', 0), stableNodeKey('b', 's/b', 0), stableNodeKey('b', 's/a', 1)])
  })
})

describe('frameSize: one rule for the page, boards place and the PDF', () => {
  it('gives what the page gives, for every kind of frame', async () => {
    const { frameSize: pageSize } = await import('../src/client/shell/store.ts')
    const frames = [
      { id: 's/slide', file: 'x', kind: 'tsx' as const, scene: 's', slide: true },
      { id: 's/slide-laptop', file: 'x', kind: 'tsx' as const, scene: 's', slide: true, viewport: 'laptop' },
      { id: 's/draw', file: 'x', kind: 'draw' as const, scene: 's', size: { w: 1200, h: 500 } },
      { id: 's/draw-bare', file: 'x', kind: 'draw' as const, scene: 's' },
      { id: 's/doc', file: 'x', kind: 'tsx' as const, scene: 's', contentWidth: 760 },
      { id: 's/doc-desk', file: 'x', kind: 'tsx' as const, scene: 's', contentWidth: 760, viewport: 'desktop' },
      { id: 's/phone', file: 'x', kind: 'tsx' as const, scene: 's' },
      { id: 's/desk', file: 'x', kind: 'tsx' as const, scene: 's', viewport: 'desktop' },
    ]
    for (const f of frames) {
      const { w, h } = geo.frameSize(f, VIEWPORTS, {})
      expect({ id: f.id, w, h }).toEqual({ id: f.id, ...pageSize(f) })
    }
    expect(geo.frameSize(undefined, VIEWPORTS, {})).toEqual({ w: 390, h: 844, auto: false })
    expect(geo.frameSize({ id: 's/doc', contentWidth: 760 }, VIEWPORTS, { 's/doc@760': 1234 })).toEqual({ w: 760, h: 1234, auto: true })
    expect(geo.frameSize({ id: 's/doc', contentWidth: 760 }, VIEWPORTS, (id, w) => (id === 's/doc' && w === 760 ? 999 : undefined)).h).toBe(999)
  })
  it('nodeSize: a saved size wins, except an auto Doc with a known height, which opens at its default size', () => {
    const doc = { id: 's/doc', scene: 's', contentWidth: 760 }
    expect(geo.nodeSize({ w: 500, h: 400 }, doc, VIEWPORTS, { 's/doc@760': 1234 })).toEqual({ w: 760, h: 1234 })
    expect(geo.nodeSize({ w: 500, h: 400, sizeMode: 'manual' }, doc, VIEWPORTS, { 's/doc@760': 1234 })).toEqual({ w: 500, h: 400 })
    expect(geo.nodeSize({ w: 500, h: 400 }, doc, VIEWPORTS, {})).toEqual({ w: 500, h: 400 })
    expect(geo.nodeSize({}, slide('s', 'a'), VIEWPORTS, {})).toEqual({ w: 1280, h: 720 })
  })
})

describe('U1 parity: the page\'s tidyInput + tidy and layoutBoard give the same positions', async () => {
  const { tidyInput } = await import('../src/client/shell/store.ts')
  const { setNoteHeight, clearNoteHeights } = await import('../src/client/shell/notes.ts')
  // a deck scene with noted and un-noted slides and a scene note, a doc scene with committed heights, a variant run,
  // and held nodes
  const frames: GeoFrame[] = [
    slide('deck', '01-cover', { note: 'Open with the ask.' }),
    slide('deck', '02-why'),
    slide('deck', '03-how', { note: 'A long note.' }),
    slide('deck', 'a-close', { variantGroup: 'deck/close', variant: 'a' }),
    slide('deck', 'b-close', { variantGroup: 'deck/close', variant: 'b', note: 'The other close.' }),
    slide('deck', '05-end'),
    { id: 'spec/brief', scene: 'spec', contentWidth: 760, note: 'Read first.' },
    { id: 'spec/plan', scene: 'spec', contentWidth: 1280 },
    { id: 'spec/held', scene: 'spec', contentWidth: 760 },
    { id: 'phones/home', scene: 'phones' },
    { id: 'phones/cart', scene: 'phones', viewport: 'desktop' },
  ]
  const scenes = [{ name: 'deck', note: 'The deck, in order.' }, { name: 'spec' }, { name: 'phones' }, { name: 'empty-phase' }]
  const heights = { 'spec/brief@760': 1900, 'spec/plan@1280': 600 }
  const file = [
    { key: 'n1', frame: 'deck/01-cover' }, { key: 'n2', frame: 'deck/02-why', x: 5, y: 5 }, { key: 'n3', frame: 'deck/03-how' },
    { key: 'n4', frame: 'deck/b-close' }, { key: 'n5', frame: 'deck/a-close' }, { key: 'n6', frame: 'deck/05-end' },
    { key: 'n7', frame: 'spec/brief' }, { key: 'n8', frame: 'spec/plan', w: 900, h: 300 },
    { key: 'n9', frame: 'spec/held', x: 4000, y: 9000, w: 760, h: 500, placed: true },
    { key: 'n10', frame: 'phones/home' }, { key: 'n11', frame: 'phones/cart', x: 0, y: 0, placed: true },
  ]
  const measured: Record<string, number> = { n1: 1400, n4: 900 }
  const recipes: Record<string, unknown> = {
    'no recipe': undefined,
    'rows with a break': { rows: [['deck'], { space: 3 }, ['spec', 'phones'], ['empty-phase']] },
    'columns': { columns: [['phones'], ['deck', 'spec']] },
    'scene recipes': { rows: [['deck'], ['spec']], scenes: { deck: { rows: [['02-why', '01-cover', { space: 2 }, 'close', { space: 2 }, '03-how'], ['05-end']] } } },
  }
  for (const [name, layout] of Object.entries(recipes)) {
    it(name, () => {
      const manifest = { frames: frames.map((f) => ({ ...f, file: 'x', kind: 'tsx' as const })), scenes: scenes.map((s) => ({ ...s, frames: 1 })) }
      const byId = new Map(frames.map((f) => [f.id, f]))
      // the page's nodes, as boot hydrates them (sizes by the one rule)
      const pageNodes = file.map((n) => {
        const s = geo.nodeSize(n, byId.get(n.frame), VIEWPORTS, heights)
        return { key: n.key, frame: n.frame, x: n.x ?? 0, y: n.y ?? 0, w: s.w, h: s.h, theme: 'light', status: 'ready' as const, ...(n.placed ? { placed: true as const } : {}) }
      })
      clearNoteHeights()
      for (const [k, h] of Object.entries(measured)) setNoteHeight(k, h)
      const page = tidy(tidyInput(pageNodes, manifest), parseLayout(layout, () => {}) ?? undefined, () => {}, new Set(scenes.map((s) => s.name)))
      clearNoteHeights()
      const out = geo.layoutBoard(input({ nodes: file, frames, scenes, heights, noteH: (k) => measured[k] ?? 0, layout }))
      expect(Object.fromEntries(out.positions)).toEqual(Object.fromEntries(page.map((p) => [p.key, { x: p.x, y: p.y }])))
      // held nodes are not laid out; every other node is
      expect(out.positions.has('n9')).toBe(false)
      expect(out.positions.has('n11')).toBe(false)
      expect(out.positions.size).toBe(file.length - 2)
      expect(out.moved).toBeGreaterThan(0)
    })
  }
  it('scene rows: the legacy shorthand lays out as plain rows', () => {
    const base = input({ nodes: file.filter((n) => !n.placed), frames, scenes, heights })
    const a = geo.layoutBoard({ ...base, sceneRows: [['spec'], ['deck', 'phones']] })
    const b = geo.layoutBoard({ ...base, layout: { rows: [['spec'], ['deck', 'phones']] } })
    expect(Object.fromEntries(a.positions)).toEqual(Object.fromEntries(b.positions))
  })
  it('an auto board sheds the nodes whose frame is gone, as the page does', () => {
    const out = geo.layoutBoard(input({ nodes: [{ key: 'a', frame: 'deck/02-why' }, { key: 'gone', frame: 'deck/99-gone' }], frames, scenes, auto: true }))
    expect([...out.positions.keys()]).toEqual(['a'])
  })
  it('moved counts only the nodes the layout would move', () => {
    const one = input({ nodes: [{ key: 'a', frame: 'deck/02-why' }], frames, scenes })
    const at = geo.layoutBoard(one).positions.get('a')!
    expect(geo.layoutBoard({ ...one, nodes: [{ key: 'a', frame: 'deck/02-why', ...at }] }).moved).toBe(0)
  })
})

describe('U2 the held check', () => {
  // D1's shape: the story band held where `--at` dropped it, one story frame still in the layout
  const frames = [...['01', '02', '03'].map((n) => slide('proposal', n)), ...['01', '02', '03', '04'].map((n) => slide('story', n))]
  const scenes = [{ name: 'proposal' }, { name: 'story' }]
  const layout = { rows: [['proposal'], ['story']] }
  it('a held story band shaped like D1 reports the overlaps', () => {
    const nodes = [
      ...['01', '02', '03'].map((n, i) => ({ key: `p${n}`, frame: `proposal/${n}`, x: i * 1434, y: 0 })),
      ...['01', '02', '03'].map((n, i) => ({ key: `s${n}`, frame: `story/${n}`, x: i * 1434, y: 900, placed: true })),
      { key: 's04', frame: 'story/04' },
    ]
    const out = geo.layoutBoard(input({ nodes, frames, scenes, layout }))
    expect(out.heldOverlaps.length).toBeGreaterThan(0)
    expect(out.heldOverlaps.every((o) => o.node === 's04' && o.held.startsWith('s0'))).toBe(true)
  })
  it('a held band clear of the layout passes', () => {
    const nodes = [
      ...['01', '02', '03'].map((n, i) => ({ key: `p${n}`, frame: `proposal/${n}`, x: i * 1434, y: 0 })),
      ...['01', '02', '03'].map((n, i) => ({ key: `s${n}`, frame: `story/${n}`, x: i * 1434, y: 5000, placed: true })),
      { key: 's04', frame: 'story/04' },
    ]
    expect(geo.layoutBoard(input({ nodes, frames, scenes, layout })).heldOverlaps).toEqual([])
  })
})

describe('U3 insertBand: a new scene gets a band on the board\'s own axis', () => {
  it('rows: appended after a copy of the board\'s own band break', () => {
    const layout = { rows: [['a'], { space: 4 }, ['b']], scenes: { a: { rows: [['x']] } } }
    const out = geo.insertBand(layout, undefined, 'c')
    expect(out.layout).toEqual({ rows: [['a'], { space: 4 }, ['b'], { space: 4 }, ['c']], scenes: { a: { rows: [['x']] } } })
    expect(layout.rows).toHaveLength(3)   // the input is never edited
    expect(geo.insertBand({ rows: [['a'], ['b']] }, undefined, 'c').layout).toEqual({ rows: [['a'], ['b'], ['c']] })
  })
  it('columns: a column appended, B still before A (r1 #7)', () => {
    const out = geo.insertBand({ columns: [['b'], ['a']] }, undefined, 'c')
    expect(out.layout).toEqual({ columns: [['b'], ['a'], ['c']] })
    // and the canvas lays it out that way: b, then a, then c, left to right
    const frames = ['a', 'b', 'c'].map((s) => slide(s, '01'))
    const pos = geo.layoutBoard(input({ nodes: frames.map((f) => ({ key: f.scene, frame: f.id })), frames, scenes: ['a', 'b', 'c'].map((name) => ({ name })), layout: out.layout })).positions
    expect(pos.get('b')!.x).toBeLessThan(pos.get('a')!.x)
    expect(pos.get('a')!.x).toBeLessThan(pos.get('c')!.x)
  })
  it('scene rows only: [scene] appended', () => {
    expect(geo.insertBand(undefined, [['a'], ['b']], 'c')).toEqual({ sceneRows: [['a'], ['b'], ['c']] })
  })
  it('auto with no recipe, a recipe of scene recipes alone, a scene already listed: nothing', () => {
    expect(geo.insertBand(undefined, undefined, 'c')).toEqual({})
    expect(geo.insertBand({ scenes: { a: { rows: [['x']] } } }, [['a']], 'c')).toEqual({})
    expect(geo.insertBand({ rows: [['a', 'c']] }, undefined, 'c')).toEqual({})
    expect(geo.insertBand(undefined, [['c']], 'c')).toEqual({})
  })
  it('rows and columns together: a finding, no change', () => {
    const out = geo.insertBand({ rows: [['a']], columns: [['b']] }, undefined, 'c')
    expect(out.layout).toBeUndefined()
    expect(out.sceneRows).toBeUndefined()
    expect(out.finding).toMatch(/rows and columns together/)
  })
})

describe('U4 parkNode: a new node never overlaps a card', () => {
  const card = (frame: string, x: number, y = 0, w = 1000, h = 700) => ({ frame, x, y, w, h })
  const overlaps = (p: { x: number; y: number }, size: { w: number; h: number }, nodes: { x: number; y: number; w: number; h: number }[]) =>
    nodes.some((n) => p.x < n.x + n.w && p.x + size.w > n.x && p.y < n.y + n.h + 28 && p.y + size.h + 28 > n.y)
  it('r2 #4: A at x=0 w=1000, a card at x=1140 w=1000 - B of A\'s group lands right of the card', () => {
    const nodes = [card('s/a', 0), card('s/other', 1140)]
    const groupOf = (f: string) => (f === 's/a' ? 's/g' : undefined)
    const p = geo.parkNode(nodes, { id: 's/b', scene: 's', variantGroup: 's/g' }, { w: 1000, h: 700 }, groupOf)
    expect(p.y).toBe(0)
    expect(p.x).toBeGreaterThanOrEqual(2140)
    expect(overlaps(p, { w: 1000, h: 700 }, nodes)).toBe(false)
  })
  it('a chain of three obstacles: it jumps past each', () => {
    const nodes = [card('s/a', 0), card('s/x', 1140), card('s/y', 2300), card('s/z', 3500, 300)]
    const p = geo.parkNode(nodes, { id: 's/b', scene: 's', variantGroup: 's/g' }, { w: 1000, h: 700 }, (f) => (f === 's/a' ? 's/g' : undefined))
    expect(p.x).toBeGreaterThan(4500)
    expect(overlaps(p, { w: 1000, h: 700 }, nodes)).toBe(false)
  })
  it('an empty board: the origin; an ungrouped node: past the right edge, where placeNewcomers puts it', () => {
    expect(geo.parkNode([], { id: 's/b', scene: 's' }, { w: 390, h: 844 }, () => undefined)).toEqual({ x: 0, y: 0 })
    const nodes = [card('s/a', 0), card('s/c', 1200, 2000)]
    const p = geo.parkNode(nodes, { id: 's/b', scene: 's' }, { w: 390, h: 844 }, () => undefined)
    const pn = placeNewcomers(nodes.map((n) => ({ ...n })), [{ id: 's/b' }], () => ({ w: 390, h: 844 }), (f, x, y, w, h) => ({ frame: f.id, x, y, w, h }))
    expect(p).toEqual({ x: pn[2].x, y: pn[2].y })
  })
  it('from a slot that overlaps (r4-4): it moves right from there until clear', () => {
    const nodes = [card('a/01', 0, 0)]
    const p = geo.parkNode(nodes, { id: 'b/01', scene: 'b' }, { w: 1000, h: 700 }, () => undefined, { x: 0, y: 0 })
    expect(p.y).toBe(0)
    expect(overlaps(p, { w: 1000, h: 700 }, nodes)).toBe(false)
    // a clear slot is kept
    expect(geo.parkNode(nodes, { id: 'b/01', scene: 'b' }, { w: 1000, h: 700 }, () => undefined, { x: 0, y: 2000 })).toEqual({ x: 0, y: 2000 })
  })
  it('a noted node keeps its note room clear too', () => {
    const nodes = [card('s/a', 0)]
    const p = geo.parkNode(nodes, { id: 's/b', scene: 's', note: 'hi' }, { w: 1000, h: 700 }, () => undefined)
    expect(p.x - geo.noteReserve(true, false)).toBeGreaterThanOrEqual(1000)
  })
  it('a node that hosts its scene\'s note keeps that note\'s room clear too (Codex code r1 #5)', () => {
    const nodes = [card('a/01', 0)]
    const f = { id: 's/b', scene: 's' }
    const scenes = [{ name: 's', note: 'why s' }, { name: 'a' }]
    const sceneOf = (id: string) => id.split('/')[0]
    expect(geo.hostsSceneNote(nodes, f, scenes, sceneOf)({ x: 1096, y: 0 })).toBe(true)
    // a node of the scene already there that reads first keeps the note; one that reads later loses it (Codex code r2 #1)
    expect(geo.hostsSceneNote([...nodes, card('s/a', 3000)], f, scenes, sceneOf)({ x: 4000, y: 0 })).toBe(false)
    expect(geo.hostsSceneNote([...nodes, card('s/a', 3000)], f, scenes, sceneOf)({ x: 1096, y: 0 })).toBe(true)
    expect(geo.hostsSceneNote([...nodes, card('s/a', 0, 1200)], f, scenes, sceneOf)({ x: 1096, y: 0 })).toBe(true)
    expect(geo.hostsSceneNote([...nodes, card('s/a', 0, 1200)], f, scenes, sceneOf)({ x: 0, y: 2400 })).toBe(false)
    expect(geo.hostsSceneNote(nodes, f, [{ name: 's' }], sceneOf)({ x: 1096, y: 0 })).toBe(false)
    const p = geo.parkNode(nodes, f, { w: 1000, h: 700 }, () => undefined, undefined, true)
    expect(p.x - geo.noteReserve(false, true)).toBeGreaterThanOrEqual(1000)
    // parkAdded hands it the scenes
    const added = { frame: 's/b', x: 1096, y: 0, w: 1000, h: 700 }
    const all = [{ frame: 'a/01', x: 0, y: 0, w: 1000, h: 700 }, added]
    geo.parkAdded(all, new Set([added]), (id) => (id === 's/b' ? f : { id, scene: sceneOf(id) }), () => undefined, scenes)
    expect(added.x - geo.noteReserve(false, true)).toBeGreaterThanOrEqual(1000)
  })
  it('a newcomer that reads before the scene\'s node already there hosts its note, and keeps its room (Codex code r2 #1)', () => {
    // Codex's repro: A at (0,0), B1 at (0,1200), both 1280x720; B2 parks on the top row, above B1, so it hosts b's note
    const nodes = [card('a/01', 0, 0, 1280, 720), card('b/01', 0, 1200, 1280, 720)]
    const scenes = [{ name: 'a' }, { name: 'b', note: 'why b' }]
    const sceneOf = (id: string) => id.split('/')[0]
    const f = { id: 'b/02', scene: 'b' }
    const p = geo.parkNode(nodes, f, { w: 1280, h: 720 }, () => undefined, undefined, geo.hostsSceneNote(nodes, f, scenes, sceneOf))
    const all = [...nodes.map((n, i) => ({ ...n, key: `k${i}` })), { frame: 'b/02', ...p, w: 1280, h: 720, key: 'new' }]
    expect(geo.sceneNoteHost(all, sceneOf, 'b')).toBe('new')
    // the hosted note's column in front of its host overlaps no card
    const r = geo.noteReserve(false, true)
    const note = { x0: p.x - r, x1: p.x, y0: p.y, y1: p.y + 720 + geo.NODE_HEADER }
    for (const n of nodes) expect(note.x0 < n.x + n.w && note.x1 > n.x && note.y0 < n.y + n.h + geo.NODE_HEADER && note.y1 > n.y).toBe(false)
    expect(overlaps(p, { w: 1280, h: 720 }, nodes)).toBe(false)
    expect(geo.notesCramped(all, { frames: [{ id: 'a/01', scene: 'a' }, { id: 'b/01', scene: 'b' }, f], scenes }, () => 0)).toBe(false)
    // parkAdded and the page's parking ask the same question at every spot
    const added = { frame: 'b/02', x: 1376, y: 0, w: 1280, h: 720 }
    const list = [...nodes, added]
    geo.parkAdded(list, new Set([added]), (id) => ({ id, scene: sceneOf(id) }), () => undefined, scenes)
    expect({ x: added.x, y: added.y }).toEqual(p)
  })
  it('placeNewcomers itself is unchanged', () => {
    const nodes = [{ frame: 's/a', x: 0, y: 0, w: 1000 }, { frame: 's/c', x: 1200, y: 0, w: 500 }]
    const out = placeNewcomers(nodes, [{ id: 's/a', variantGroup: 'g' }, { id: 's/b', variantGroup: 'g' }, { id: 's/d' }], () => ({ w: 400, h: 300 }), (f, x, y, w) => ({ frame: f.id, x, y, w }))
    expect(out.slice(2)).toEqual([{ frame: 's/b', x: 1140, y: 0, w: 400 }, { frame: 's/d', x: 1796, y: 0, w: 400 }])
  })
})

describe('laneGap and laidOutOf', () => {
  it('laneGap is the canvas tidy\'s gap: the gutter of the wider card plus the next frame\'s note room', () => {
    const a = slide('d', '01'), b = slide('d', '02'), n = slide('d', '03', { note: 'x' })
    expect(geo.laneGap(a, b, { viewports: VIEWPORTS, heights: {} })).toBeCloseTo(153.6)
    expect(geo.laneGap(a, n, { viewports: VIEWPORTS, heights: {} })).toBeCloseTo(153.6 + 284)
    // and it is the gap the canvas leaves
    const pos = geo.layoutBoard(input({ nodes: [{ key: 'a', frame: a.id }, { key: 'n', frame: n.id }], frames: [a, n], scenes: [{ name: 'd' }] })).positions
    expect(pos.get('n')!.x - (pos.get('a')!.x + 1280)).toBeCloseTo(geo.laneGap(a, n, { viewports: VIEWPORTS, heights: {} }))
  })
  it('laidOutOf records each auto Doc whose height is known, as the page\'s sizeRecord', () => {
    const frames: GeoFrame[] = [{ id: 's/doc', scene: 's', contentWidth: 760 }, { id: 's/unknown', scene: 's', contentWidth: 760 }, { id: 's/man', scene: 's', contentWidth: 760 }, slide('s', 'sl')]
    const out = geo.laidOutOf({ nodes: [{ key: 'a', frame: 's/doc' }, { key: 'b', frame: 's/unknown' }, { key: 'c', frame: 's/man', sizeMode: 'manual', w: 700, h: 100 }, { key: 'd', frame: 's/sl' }], frames, viewports: VIEWPORTS, heights: { 's/doc@760': 1500, 's/man@760': 900 } })
    expect(out).toEqual({ a: '760x1500' })
  })
  it('composedBoard and effectiveFlow read a board as the page does', () => {
    expect(geo.composedBoard({})).toBe(false)
    expect(geo.composedBoard({ auto: true })).toBe(true)
    expect(geo.composedBoard({ sceneRows: [['a']] })).toBe(true)
    expect(geo.composedBoard({ sceneRows: [[]] })).toBe(false)
    expect(geo.effectiveFlow({ rows: [['a']] }, [['b']])).toEqual({ rows: [['a']] })
  })
})

describe('parkAdded (Codex r4-5): newcomers repaired before commit', () => {
  it('an arranged auto board: placeNewcomers\' spots repaired so no newcomer lands on a card', () => {
    // the owner dragged a card into the spot placeNewcomers picks for the variant
    const nodes = [{ frame: 's/a-x', x: 0, y: 0, w: 1000, h: 700 }, { frame: 's/moved', x: 1140, y: 0, w: 1000, h: 700 }]
    const frames: GeoFrame[] = [{ id: 's/a-x', scene: 's', variantGroup: 's/x' }, { id: 's/moved', scene: 's' }, { id: 's/b-x', scene: 's', variantGroup: 's/x' }, { id: 's/c', scene: 's' }]
    const before = nodes.length
    placeNewcomers(nodes, frames, () => ({ w: 1000, h: 700 }), (f, x, y, w, h) => ({ frame: f.id, x, y, w, h }))
    const added = new Set(nodes.slice(before))
    const groupOf = (id: string) => frames.find((f) => f.id === id)?.variantGroup
    expect(geo.parkAdded(nodes, added, (id) => frames.find((f) => f.id === id), groupOf)).toBeGreaterThan(0)
    for (const a of nodes) for (const b of nodes) {
      if (a === b) continue
      expect(a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h + 28 && a.y + a.h + 28 > b.y).toBe(false)
    }
  })
})
