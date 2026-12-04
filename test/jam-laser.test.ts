/**
 * Spec 40 sections 5b and 7, 10.8-10.13, 10.18 - the laser in Live Jam on the server: what a sealed record keeps of a
 * stroke (every bound), of a comment written during a capture and of a Target click on the empty canvas; bundles that
 * keep their box, point and a drawing's element; the frames a stroke touches; a resume's continuity over frozen strokes;
 * the packet's words (said dropped when the words were edited) and where the capture's comment is pinned (a stroke's
 * over[0], a drawing's element).
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { checkRecord, continues, factsOf, firstPoint, captureFrames } from '../src/server/jam/capture.ts'
import { goalText, packetBrief } from '../src/server/jam/packet.ts'
import { touchedFrames } from '../src/shared/capture-frames.ts'
import { createJam } from '../src/server/jam/daemon.ts'
import { claudeAdapter } from '../src/server/jam/adapter/claude.ts'
import { readLog } from '../src/server/comments.ts'
import { emptyDoc, serializeDrawFile, wholeElement } from '../src/server/draw/file.ts'
import type { CaptureRecord, JamAdapter, Step } from '../src/server/jam/types.ts'
import type { JamConfig } from '../src/server/config.ts'

let n = 0
const capId = () => `cap-${Date.now() + n++}-${Math.random().toString(36).slice(2, 8)}`
const T0 = 1_000_000
const PAY = { tag: 'button', quote: 'Pay $153.60', source: 'design/scenes/checkout/pay.tsx:14:9', cssPath: 'main > button', rect: { x: 40, y: 600, w: 220, h: 48 } }
const laser = (o: Record<string, unknown> = {}) => ({
  at: T0 + 2000, frame: 'checkout/pay', event: 'laser', n: 1, dur: 900,
  world: [[100, 200, 0], [160, 240, 450], [100, 200, 900]],
  box: { x: 100, y: 200, w: 60, h: 40 },
  frames: [{ frame: 'checkout/pay', runs: [[[30, 590, 0], [270, 600, 300], [30, 660, 900]]], box: { x: 30, y: 590, w: 240, h: 70 } }],
  shape: { kind: 'circle', conf: 0.86 },
  dwell: [{ x: 150, y: 620, ms: 400, frame: 'checkout/pay' }],
  over: [{ mark: 1, frame: 'checkout/pay', rel: 'enclosed', cover: 0.82, ms: 640, bundle: PAY }],
  style: { fontSize: '16px', padding: '12px 20px', width: '220px', height: '48px', color: 'rgb(255, 255, 255)', background: 'rgb(0, 0, 0)' },
  said: 'make this bigger',
  ...o,
})
const rec = (timeline: unknown[], o: Partial<CaptureRecord> = {}): CaptureRecord => ({
  format: 'marver.jam.capture', v: 1, id: o.id ?? capId(),
  context: { canvas: 'test', board: 'home', review: true, ...(o.context ?? {}) },
  view: { board: 'home', frames: ['checkout/pay'] },
  timeline: timeline as Step[], pictures: o.pictures ?? [],
})
const checked = (timeline: unknown[]) => { const r = checkRecord(rec(timeline)); if (typeof r === 'string') throw new Error(r); return r }

describe('a laser step as the server keeps it (spec 40 10.8)', () => {
  it('a whole stroke is kept as sent: frames with runs and box, world, shape, dwell, over with its bundle, style, said', () => {
    const r = checked([laser()])
    expect(r.timeline).toEqual([laser()])
  })

  it('every bound: 8 frames, 4 runs of 32 points, 8 dwells, 4 marks, 6 style properties, 2,000 characters said; numbers finite and clamped', () => {
    const run = Array.from({ length: 50 }, (_, i) => [i, i * 2, i * 10])
    const frames = Array.from({ length: 12 }, (_, i) => ({ frame: `s/f${i}`, runs: Array.from({ length: 6 }, () => run), box: { x: 0, y: 0, w: 1, h: 1 } }))
    const over = Array.from({ length: 7 }, (_, i) => ({ mark: i + 1, rel: 'crossed', cover: 3, ms: -5, bundle: { tag: 'div' } }))
    const r = checked([laser({
      n: 3, dur: 9e9, frames, over, said: 'x'.repeat(5000), world: run,
      dwell: Array.from({ length: 20 }, (_, i) => ({ x: i, y: 1e12, ms: 300 })),
      style: { fontSize: '1px', padding: '2px', width: '3px', height: '4px', color: 'red', background: 'blue', margin: '9px', outerHTML: '<b>' },
      shape: { kind: 'blob', conf: 7 },
    })])
    const s = r.timeline[0] as Extract<Step, { event: 'laser' }>
    expect(s.dur).toBe(600_000)
    expect(s.frames).toHaveLength(8)
    expect(s.frames[0].runs).toHaveLength(4)
    expect(s.frames[0].runs![0]).toHaveLength(32)
    expect(s.world).toHaveLength(32)
    expect(s.dwell).toHaveLength(8)
    expect(s.dwell![0].y).toBe(1e6)
    expect(s.over).toHaveLength(4)
    expect(s.over.every((o) => o.cover === 1 && o.ms === 0)).toBe(true)
    expect(Object.keys(s.style!).sort()).toEqual(['background', 'color', 'fontSize', 'height', 'padding', 'width'])
    expect(s.said!.length).toBeLessThanOrEqual(2001)
    expect(s.shape).toEqual({ kind: 'scribble', conf: 1 })
  })

  it('refused or dropped: no number, a bad rel, a point that is not finite, a picture that is not an id', () => {
    expect(checked([laser({ n: undefined })]).timeline).toEqual([])
    expect(checked([laser({ n: 1.5 })]).timeline).toEqual([])
    const r = checked([laser({ over: [{ mark: 1, rel: 'stabbed', cover: 1, ms: 1 }, { mark: 2, rel: 'under', cover: 0.5, ms: 3, draw: { id: 'rect-a', type: 'rectangle', label: 'A', labelId: 'txt-a', rev: 4 } }],
      frames: [{ frame: 'a/b', runs: [[[NaN, 1, 0], [1, 2, 3]]] }], picture: '../../etc' })]).timeline[0] as Extract<Step, { event: 'laser' }>
    // a shape's words are its bound text element: its id is kept with the shape's
    expect(r.over).toEqual([{ mark: 2, rel: 'under', cover: 0.5, ms: 3, draw: { id: 'rect-a', type: 'rectangle', label: 'A', labelId: 'txt-a', rev: 4 } }])
    expect(r.frames[0].runs).toEqual([[[1, 2, 3]]])
    expect(r.picture).toBeUndefined()
    // a crossed one keeps where the stroke met it (finite, to a tenth, clamped) - no other rel has one (Codex r6)
    const c = checked([laser({ over: [{ mark: 1, rel: 'crossed', cover: 0.1, ms: 9, draw: { id: 'arrow-1', type: 'arrow' }, pos: { x: 300.04, y: 9e9 } },
      { mark: 2, rel: 'enclosed', cover: 1, ms: 9, draw: { id: 'cart', type: 'rectangle' }, pos: { x: 1, y: 2 } }, { mark: 3, rel: 'crossed', cover: 0.1, ms: 9, draw: { id: 'pay', type: 'rectangle' }, pos: { x: 'a', y: 2 } }] })]).timeline[0] as Extract<Step, { event: 'laser' }>
    expect(c.over.map((o) => o.pos)).toEqual([{ x: 300, y: 1e6 }, undefined, undefined])
    // a drawing's frame keeps its scene runs, a code frame's its document px
    const d = checked([laser({ frames: [{ frame: 'sk/flow', scene: [[[400, 300, 0], [500, 320, 200]]], box: { x: 400, y: 300, w: 100, h: 20 } }] })]).timeline[0] as Extract<Step, { event: 'laser' }>
    expect(d.frames[0]).toEqual({ frame: 'sk/flow', scene: [[[400, 300, 0], [500, 320, 200]]], box: { x: 400, y: 300, w: 100, h: 20 } })
  })
})

describe('picks, clicks, comments and places (spec 40 5b, 7, 10.13, 10.18)', () => {
  it('a pick keeps pos (frame px) beside its marker number; its bundle keeps rect, pos and a drawing element', () => {
    const r = checked([{ at: T0, frame: 'sk/flow', event: 'pick', point: 3, pos: { x: 430.25, y: 330 }, mode: 'interact',
      bundle: { tag: 'excalidraw:rectangle', rect: { x: 1, y: 2, w: 3, h: 4 }, pos: { fx: 0.5, fy: 2 }, draw: { id: 'rect-login', type: 'rectangle', label: 'Login', labelId: 'txt-login', rev: 2, evil: 1 } } }])
    expect(r.timeline[0]).toEqual({ at: T0, frame: 'sk/flow', event: 'pick', point: 3, pos: { x: 430.3, y: 330 }, mode: 'interact',
      bundle: { tag: 'excalidraw:rectangle', rect: { x: 1, y: 2, w: 3, h: 4 }, pos: { fx: 0.5, fy: 1 }, draw: { id: 'rect-login', type: 'rectangle', label: 'Login', labelId: 'txt-login', rev: 2 } } })
    // the paper has no label, and a label id is a string of 256 at most
    const p = checked([{ at: T0, frame: 'sk/flow', event: 'pick', mode: 'interact', bundle: { draw: { type: 'paper', x: 1, y: 2, labelId: 'txt' } } },
      { at: T0 + 1, frame: 'sk/flow', event: 'pick', mode: 'interact', bundle: { draw: { id: 'r', type: 'rectangle', labelId: 7 } } }])
    expect((p.timeline[0] as any).bundle.draw).toEqual({ type: 'paper', x: 1, y: 2 })
    expect((p.timeline[1] as any).bundle.draw).toEqual({ id: 'r', type: 'rectangle' })
  })
  it('a comment step: thread, event, anchor, an excerpt of 280, queued when it tagged @marver; without ids it is dropped', () => {
    const r = checked([
      { at: T0, frame: 'checkout/pay', event: 'comment', threadId: 't1', eventId: 'e1', anchor: PAY, excerpt: 'y'.repeat(400), queued: true },
      { at: T0 + 1, frame: 'checkout/pay', event: 'comment', threadId: 't1', eventId: 'e2', reply: true, excerpt: 'ok' },
      { at: T0 + 2, event: 'comment', excerpt: 'no ids' },
    ])
    expect(r.timeline).toHaveLength(2)
    expect(r.timeline[0]).toMatchObject({ event: 'comment', threadId: 't1', eventId: 'e1', anchor: PAY, queued: true })
    expect((r.timeline[0] as { excerpt: string }).excerpt.length).toBeLessThanOrEqual(281)
    expect(r.timeline[1]).toEqual({ at: T0 + 1, frame: 'checkout/pay', event: 'comment', threadId: 't1', eventId: 'e2', reply: true, excerpt: 'ok' })
  })
  it('a place step: its world point and the frames near it; no point, no step', () => {
    const r = checked([{ at: T0, event: 'place', where: { world: { x: 2800.04, y: 120 } }, near: 'between checkout/02-cart and checkout/03-pay' }, { at: T0 + 1, event: 'place', where: {} }])
    expect(r.timeline).toEqual([{ at: T0, event: 'place', where: { world: { x: 2800, y: 120 } }, near: 'between checkout/02-cart and checkout/03-pay' }])
  })
})

describe('what a stroke touches, and where its comment goes (spec 40 10.9)', () => {
  it('a laser step touches every frame it went over, a comment its frame; a place touches nothing', () => {
    const tl = [
      { at: 1, event: 'view', view: { frames: ['a/one', 'a/two', 'a/three'] } },
      { at: 2, event: 'place', where: { world: { x: 0, y: 0 } }, near: 'between a/one and a/two' },
      { at: 3, event: 'laser', frame: 'a/two', frames: [{ frame: 'a/two' }, { frame: 'a/three' }] },
      { at: 4, event: 'comment', frame: 'a/four', threadId: 't', eventId: 'e', excerpt: '' },
    ]
    expect(touchedFrames(tl)).toEqual(['a/two', 'a/three', 'a/four'])
    expect(touchedFrames(tl.slice(0, 2))).toEqual(['a/one', 'a/two', 'a/three'])   // a place alone: the view as it began
    // (0.44: a page that marks the view it began with - the frame most on screen; an older record keeps three)
    expect(touchedFrames([{ ...tl[0], start: true }, tl[1]])).toEqual(['a/one'])
    expect(captureFrames(checked([laser({ frames: [{ frame: 'checkout/pay' }, { frame: 'checkout/cart' }] })]))).toEqual(['checkout/pay', 'checkout/cart'])
  })
  it('the first point is a pick or click, or a stroke\'s over[0] - a drawing element named as such', () => {
    expect(firstPoint(checked([laser()]))).toEqual({ frame: 'checkout/pay', bundle: PAY })
    const d = checked([laser({ over: [{ mark: 1, frame: 'sk/flow', rel: 'enclosed', cover: 1, ms: 9, draw: { id: 'rect-login', type: 'rectangle' } }] })])
    expect(firstPoint(d)).toEqual({ frame: 'sk/flow', bundle: {}, draw: { id: 'rect-login', type: 'rectangle' } })
    expect(firstPoint(checked([laser({ over: [] })]))).toBeUndefined()
    expect(factsOf(checked([{ at: T0, event: 'view', view: {} }, laser(), laser({ n: 2, at: T0 + 4000 })]))).toBe('0:04 · 2 strokes')
  })
})

describe('resume over strokes (spec 40 10.11, 10.18)', () => {
  it('moved by one offset, a stroke continues unchanged; a stroke whose path, marks or words changed does not', () => {
    const prev = checked([{ at: T0, event: 'view', view: {} }, laser()])
    const d = 50_000
    const moved = (s: Step) => ({ ...s, at: s.at + d })
    const ok = checkRecord(rec([...prev.timeline.map(moved), { at: T0 + d + 9000, event: 'note', text: 'more' }])) as CaptureRecord
    expect(continues(prev, ok, T0 + d + 5000)).toBe(true)
    for (const change of [{ said: 'something else' }, { over: [] }, { frames: [] }, { dur: 901 }]) {
      const bad = checkRecord(rec([moved(prev.timeline[0]), { ...moved(prev.timeline[1]), ...change }])) as CaptureRecord
      expect(continues(prev, bad, T0 + d + 5000)).toBe(false)
    }
  })
})

describe('the packet (spec 40 5b, 10.12)', () => {
  const brief = (edited?: string) => ({ asks: [], history: [], capture: { record: rec([laser(), { at: T0 + 9000, event: 'words', text: 'and that' }]), recordHash: 'h', ...(edited !== undefined ? { edited } : {}) } })
  it('said stays unless the words were edited - then every said goes (an empty edit too), and nothing else does', () => {
    const b = brief()
    expect(packetBrief(b)).toBe(b)
    for (const e of ['make it red', '']) {
      const p = packetBrief(brief(e))
      const s = p.capture!.record.timeline[0] as Record<string, unknown>
      expect(s.said).toBeUndefined()
      expect(s.over).toEqual(laser().over)
      expect(p.capture!.record.timeline[1]).toEqual({ at: T0 + 9000, event: 'words', text: 'and that' })
    }
  })
  it('every capture in the packet is read so - the reviewed run\'s capture and a session record\'s captures too - and the brief itself is never changed (r2 #10)', () => {
    const edited = (e?: string) => ({ record: rec([laser()]), recordHash: 'h', ...(e !== undefined ? { edited: e } : {}) })
    const b = { asks: [], history: [], capture: { ...edited(), reviewed: { asks: [], result: 'done', capture: edited('bigger') } },
      wrapup: { hash: 'w', content: { captures: [{ id: 'cap-1', title: 't', state: 'done', ...edited('') }, { id: 'cap-2', title: 't', state: 'done', ...edited() }] } } }
    const frozen = JSON.stringify(b)
    const p = packetBrief(b)
    const saidOf = (r: { timeline: unknown[] }) => (r.timeline[0] as { said?: string }).said
    // its own capture: not edited, keeps its said
    expect(saidOf(p.capture!.record)).toBe('make this bigger')
    expect(saidOf(p.capture!.reviewed!.capture!.record)).toBeUndefined()
    expect(saidOf(p.wrapup!.content.captures[0].record)).toBeUndefined()
    expect(saidOf(p.wrapup!.content.captures[1].record)).toBe('make this bigger')
    expect(p.wrapup!.content.captures[1]).toBe(b.wrapup.content.captures[1])
    expect(JSON.stringify(b)).toBe(frozen)
  })
  it('the prompt teaches laser, place and comment steps', () => {
    const g = goalText({ v: 2, kind: 'marver.jam.job', batchId: 'b-1', frames: ['checkout/pay'], members: [{ id: 'm1', card: 'c', kind: 'capture', board: 'home', frames: ['checkout/pay'], brief: brief() as never }] })
    expect(g).toContain('A `laser` step')
    expect(g).toContain('`over[0]`')
    expect(g).toContain('`said`')
    expect(g).toContain('the edited words are the ask')
    expect(g).toContain('`over[].mark`')
    expect(g).toContain('A `place` step')
    expect(g).toContain('--at x,y')
    expect(g).toContain('`queued`')
  })
})

describe('the capture\'s comment on a drawing element (spec 40 10.18)', () => {
  const CFG: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: true, capture: 'confirm', loc: true, names: false, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
  const AGENT = fileURLToPath(new URL('./fixtures/jam-agent.cjs', import.meta.url))
  const agent = (): JamAdapter => ({ name: 'claude', supportsSubagents: true, parse: claudeAdapter.parse,
    spawnArgs(goal) { const file = /design\/\.local\/jam\/packets\/[\w-]+\.json/.exec(goal)![0]; return { cmd: process.execPath, args: [AGENT, file], env: { MODE: JSON.stringify('ok'), OPTS: '{}' } } } })
  const setup = () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-jam-laser-'))
    mkdirSync(join(root, 'design', '.local'), { recursive: true })
    mkdirSync(join(root, 'design', 'scenes', 'sk'), { recursive: true })
    writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ email: 'nic@local', name: 'Nic' }))
    const doc = emptyDoc({ epoch: 'test' })
    for (const x of [{ id: 'rect-login', type: 'rectangle', x: 10, y: 20, width: 100, height: 80, boundElements: [{ id: 'lbl', type: 'text' }] }, { id: 'lbl', type: 'text', text: 'Login', containerId: 'rect-login' }]) doc.elements.set(x.id, wholeElement(x, 'owner', 1))
    writeFileSync(join(root, 'design', 'scenes', 'sk', 'flow.excalidraw'), serializeDrawFile(doc))
    return root
  }
  for (const [what, step] of [
    ['a pick\'s bundle.draw', { at: T0 + 1000, frame: 'sk/flow', event: 'pick', point: 1, mode: 'interact', bundle: { tag: 'excalidraw:rectangle', draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } } }],
    ['a stroke\'s over[0]', laser({ frame: 'sk/flow', frames: [{ frame: 'sk/flow' }], over: [{ mark: 1, frame: 'sk/flow', rel: 'enclosed', cover: 1, ms: 300, draw: { id: 'rect-login', type: 'rectangle', label: 'Login', rev: 0 } }] })],
  ] as const) {
    it(`confirm pins it on ${what}: the element by id, from the drawing's file - never a DOM lookup`, async () => {
      const root = setup()
      let asked = 0
      const jam = createJam(root, CFG, agent(), undefined, { anchor: async () => { asked++; return { ok: false, unchecked: 'not here' } }, shoot: async () => null })
      try {
        const r = rec([{ at: T0, event: 'view', view: { frames: ['sk/flow'] } }, { at: T0 + 500, event: 'words', text: 'bigger' }, step])
        const a = await jam.capture(r)
        expect((await jam.act(r.id, a.card!.rev, 'confirm')).ok).toBe(true)
        const ev = readLog(join(root, 'design', 'comments'), 'home').find((e) => e.id === `cap-${r.id}-e`)!
        expect(ev.frame).toBe('sk/flow')
        expect(ev.anchor).toMatchObject({ el: { draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } } })
        expect(asked).toBe(0)
      } finally { jam.stop(); rmSync(root, { recursive: true, force: true }) }
    })
  }
})
