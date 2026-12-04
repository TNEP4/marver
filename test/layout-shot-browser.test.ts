// `boards check --shot` (spec 45, Part 2), where it happens: a real `marver dev`, the canvas's own headless Chrome
// through the read-only perf run page. Two PNGs - the board at fit, its first bands at about 25% - and the board file
// never written by the page that took them. Skips, never fails, without Chrome.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { findChrome } from '../src/server/cdp.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { loadGeoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { boardShots, firstBands } from '../src/server/layout-shot.ts'

const slide = (n: number) => `export const meta = { title: '${n} · Slide', slide: true }\nexport default () => <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', background: '#${(0x224466 + n * 0x111111).toString(16).slice(-6)}' }}><h1 style={{ color: 'white', fontSize: 96 }}>{${n}}</h1></main>\n`
const board = { version: 1, name: 'deck', auto: false, type: 'deck', layout: { rows: [['a'], { space: 2 }, ['b'], { space: 2 }, ['c'], { space: 2 }, ['d']] },
  nodes: ['a/01', 'a/02', 'b/01', 'c/01', 'd/01'].map((f, i) => ({ key: `n${i}`, frame: f, x: i * 1500, y: 0 })) }

const chrome = !!findChrome()
let root = ''
let dev: Dev | null = null

describe.skipIf(!chrome)('boards check --shot', () => {
  beforeAll(async () => {
    root = fixtureRoot('mv-layout-shot-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/a/01.tsx': slide(1), 'design/scenes/a/02.tsx': slide(2),
      'design/scenes/b/01.tsx': slide(3), 'design/scenes/c/01.tsx': slide(4), 'design/scenes/d/01.tsx': slide(5),
      'design/boards/deck.json': JSON.stringify(board, null, 2) + '\n',
    })
    dev = await startDev(root)
  }, 120_000)
  afterAll(async () => { await dev?.stop(); if (root) rmSync(root, { recursive: true, force: true }) })

  it('two pictures, the first three bands named, the board untouched', async () => {
    const before = readFileSync(join(root, 'design', 'boards', 'deck.json'), 'utf8')
    const g = readGeoBoard(await loadGeoContext(root), 'deck')
    expect(firstBands(g)).toEqual(['a', 'b', 'c'])
    const r = await boardShots(root, 'deck', `${dev!.origin}/`, g)
    expect('paths' in r ? r.paths.map((p) => p.split('/').pop()) : r).toEqual(['deck-fit.png', 'deck-bands.png'])
    for (const p of (r as { paths: string[] }).paths) {
      expect(existsSync(p)).toBe(true)
      expect(statSync(p).size).toBeGreaterThan(2_000)
      expect(readFileSync(p).subarray(1, 4).toString()).toBe('PNG')
    }
    expect(readFileSync(join(root, 'design', 'boards', 'deck.json'), 'utf8')).toBe(before)
  }, 180_000)
})
