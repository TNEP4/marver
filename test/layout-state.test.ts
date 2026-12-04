import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { hash } from '../src/server/hash.ts'
import { AUTHOR_FIELDS, boardFields } from '../src/server/boards.ts'
import { isBoardName } from '../src/shared/board-tree.ts'
import { boardRev, noteColumnKey } from '../src/shared/board-geometry.ts'
import { jamLayoutOn, readArranged, readLaidOutField, readTidied } from '../src/shared/layout-fields.ts'
import * as st from '../src/server/layout-state.ts'
import { geoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { lintBoard } from '../src/shared/board-lint.ts'
import { OPS, verify } from '../src/server/jam/transport.ts'

// spec 45 contract: the board fields, the switch, the files under design/.local/layout/, the loader and the op name.
let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'mv-layout-')); mkdirSync(join(root, 'design', 'boards'), { recursive: true }) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

describe('board fields', () => {
  it('tidied is an author field the page keeps; arranged is the page\'s own', () => {
    expect(AUTHOR_FIELDS).toContain('tidied')
    expect(AUTHOR_FIELDS).not.toContain('arranged' as never)
    const tidied = { at: '2026-12-04T12:04:00.000Z', why: 'bands in deck order' }
    expect(boardFields({ tidied }, isBoardName).tidied).toEqual(tidied)
    expect(boardFields({ tidied: { at: 'never', why: 'x' } }, isBoardName).tidied).toBeUndefined()
  })
  it('the readers: arranged only when true, tidied with a real time and one line, laidOut as WxH', () => {
    expect(readArranged(true)).toBe(true)
    expect(readArranged('true')).toBe(false)
    expect(readTidied({ at: '2026-12-04T12:04:00Z', why: ' two\nlines ' })).toEqual({ at: '2026-12-04T12:04:00Z', why: 'two lines' })
    expect(readTidied({ at: 5 })).toBeUndefined()
    expect(readLaidOutField({ a: '760x1200', b: 'big', c: 3 })).toEqual({ a: '760x1200' })
  })
  it('the switch: Live Jam on and layout not false, never on a published canvas', () => {
    expect(jamLayoutOn({})).toBe(true)
    expect(jamLayoutOn({ layout: true })).toBe(true)
    expect(jamLayoutOn({ layout: false })).toBe(false)
    expect(jamLayoutOn(null)).toBe(false)
    expect(jamLayoutOn(undefined)).toBe(false)
    expect(jamLayoutOn({}, true)).toBe(false)
    expect(st.layoutOn({ jam: undefined })).toBe(false)
  })
})

describe('layout state files', () => {
  it('the tidy record round-trips and is removed; a broken one reads as none', () => {
    expect(st.readTidyRecord(root, 'deck')).toBeNull()
    const rec = { at: '2026-12-04T12:04:00Z', why: 'w', wrote: hash('after'), before: 'before' }
    st.writeTidyRecord(root, 'deck', rec)
    expect(st.tidyRecordFile(root, 'deck')).toBe(join(root, 'design', '.local', 'layout', 'deck.tidy.json'))
    expect(st.readTidyRecord(root, 'deck')).toEqual(rec)
    writeFileSync(st.tidyRecordFile(root, 'deck'), '{"at":1}')
    expect(st.readTidyRecord(root, 'deck')).toBeNull()
    st.removeTidyRecord(root, 'deck')
    expect(existsSync(st.tidyRecordFile(root, 'deck'))).toBe(false)
    expect(() => st.tidyRecordFile(root, '../x')).toThrow()
  })
  it('the note record round-trips', () => {
    st.writeNoteRecord(root, 'deck', { commentId: 'c1', text: '1. a' })
    expect(st.readNoteRecord(root, 'deck')).toEqual({ commentId: 'c1', text: '1. a' })
    expect(st.readNoteRecord(root, 'other')).toBeNull()
  })
  it('note heights merge (read, merge, rename): invalid entries ignored, 0 removes', () => {
    expect(st.readNoteHeights(root)).toEqual({})
    expect(st.mergeNoteHeights(root, { 'd/01#aaaa': 900.4, 'd/02#bbbb': -3, 'd/03#cccc': 'x' })).toBe(1)
    expect(st.mergeNoteHeights(root, { 'd/01#aaaa': 900 })).toBe(0)
    expect(st.mergeNoteHeights(root, { 'd/04#dddd': 1200, 'd/01#aaaa': 0 })).toBe(2)
    expect(st.readNoteHeights(root)).toEqual({ 'd/04#dddd': 1200 })
    expect(JSON.parse(readFileSync(st.noteHeightsFile(root), 'utf8'))).toEqual({ 'd/04#dddd': 1200 })
  })
  it('jam done warns once per run', () => {
    expect(st.doneWarned(root, 'r-1a2b')).toBe(false)
    st.markDoneWarned(root, 'r-1a2b')
    expect(st.doneWarned(root, 'r-1a2b')).toBe(true)
    expect(st.doneWarnedFile(root, '../../x')).toBe(join(root, 'design', '.local', 'layout', 'done-warned', '______x.json'))
  })
  it('the words: state lines and refusals', () => {
    expect(st.layoutStateLine('busy', 'deck')).toBe('A run is still working on deck - check again when it reports')
    expect(st.layoutStateLine('tidied', 'deck', { at: new Date(2026, 11, 4, 12, 4).toISOString(), why: 'bands' })).toBe('Tidied by your session at 12:04 (bands)')
    expect(st.tidyRefusalLine('changed', 'deck', { base: 'abcd1234' })).toBe('deck changed since rev abcd1234 - run boards check again')
    expect(st.undoRefusedLine('deck')).toBe('deck changed since the tidy - nothing was put back.')
  })
})

describe('the loader', () => {
  it('reads a board into the pure input, keyed as the page keys it, with its rev, state and note heights', () => {
    const frames = [
      { id: 'd/01', scene: 'd', slide: true, note: 'first', title: '01 · Cover' },
      { id: 'd/02', scene: 'd', slide: true, title: '02 · Why' },
    ]
    const text = JSON.stringify({ version: 1, name: 'deck', type: 'deck', arranged: true, tidied: { at: '2026-12-04T12:04:00Z', why: 'w' }, layout: { rows: [['d']] }, nodes: [{ frame: 'd/01', x: 0, y: 0 }, 'junk', { frame: 'd/02', key: 'k2', x: 2000, y: 0, placed: true }] }, null, 2) + '\n'
    writeFileSync(join(root, 'design', 'boards', 'deck.json'), text)
    st.mergeNoteHeights(root, { [noteColumnKey('d/01', 'first', 'The deck')]: 1500 })
    const ctx = geoContext(root, { frames, scenes: [{ name: 'd', note: 'The deck' }] }, { mobile: { width: 390, height: 844 } })
    const b = readGeoBoard(ctx, 'deck')
    expect(b.rev).toBe(boardRev(text))
    expect(b.sha256).toBe(hash(text))
    expect(b.index).toEqual([0, 2])
    expect(b.input.nodes.map((n) => n.key)[1]).toBe('k2')
    expect(b.input.nodes[1].placed).toBe(true)
    expect(b.input.noteH(b.input.nodes[0].key, 'd/01')).toBe(1500)   // it hosts the scene note: the column holds both
    expect(b.input.noteH('k2', 'd/02')).toBe(0)
    expect({ arranged: b.arranged, tidied: b.tidied, composed: b.composed, type: b.type, archive: b.archive }).toEqual({ arranged: true, tidied: { at: '2026-12-04T12:04:00Z', why: 'w' }, composed: true, type: 'deck', archive: false })
    expect(b.lint.titles['d/02']).toBe('02 · Why')
    expect(readGeoBoard(ctx, 'deck', { recipe: { rows: [['x']] } }).input.layout).toEqual({ rows: [['x']] })
    // the lint runs on it as is
    expect(lintBoard(b.input, b.lint).some((f) => f.check === 'held')).toBe(true)
    expect(() => readGeoBoard(ctx, 'nope')).toThrow(/no board "nope"/)
  })
})

describe('the layout op', () => {
  it('is a Jam op the transport accepts', () => {
    expect(OPS).toContain('layout')
    expect(verify(root, { v: 1, id: '00000000-0000-0000-0000-000000000000', conn: 'claude-000000000000', op: 'nope', args: {}, ts: Date.now(), mac: '' }, new Set())).toEqual({ ok: false, id: '00000000-0000-0000-0000-000000000000', error: 'not a Jam request' })
  })
})
