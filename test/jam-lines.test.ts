import { describe, expect, it } from 'vitest'
import { feedbackLinks, laneLine, laneTip, lineText, pictureCaption, runnerLine, statusLines, timelineLines, type LaneCard } from '../src/client/shell/jam-lines.ts'
import type { CaptureRecord } from '../src/server/jam/types.ts'

const card = (o: Partial<LaneCard>): LaneCard => ({ id: 'cap-1', kind: 'capture', board: 'home', frames: [], events: [], state: 'queued', rev: 1, made: 0, order: 0, at: 0, ...o })

describe('the lane: a tile\'s status line', () => {
  it('says where each capture stands, with the queue position counting every queued card', () => {
    expect(laneLine(card({ state: 'draft' }))).toBe('To confirm')
    expect(laneLine(card({ state: 'confirming' }))).toBe('Confirming')
    expect(laneLine(card({ state: 'queued', position: 1 }))).toBe('Queued · next')
    // waiting on a frame another run holds: which one (its name without its scene), never a place in line
    expect(laneLine(card({ state: 'queued', waitsFor: { frame: 'test-deck/01-slide', by: 'Icon labels' } }))).toBe('Waits for 01-slide')
    expect(laneLine(card({ state: 'queued', position: 2 }))).toBe('Queued · 2nd')
    expect(laneLine(card({ state: 'queued', position: 13 }))).toBe('Queued · 13th')
    expect(laneLine(card({ state: 'working', at: 1000 }), 42_000)).toBe('Agent is working · 0:41')
    expect(laneLine(card({ state: 'asks' }))).toBe('Asks you')
    expect(laneLine(card({ state: 'review' }))).toBe('Ready to review')
    expect(laneLine(card({ state: 'done' }))).toBe('Done')
    expect(laneLine(card({ state: 'done', shots: [{ frame: 'a' }, { frame: 'b' }] }))).toBe('Done · 2 frames')
    expect(laneLine(card({ state: 'kept' }))).toBe('Kept, not sent')
    expect(laneLine(card({ state: 'failed' }))).toBe('Failed · Retry')
  })

  it('a queued card that waits for more than its place says why, the tooltip too - never "Queued · next" (Nic, 28 Oct: a capture on an empty board sat "Queued · next" while it waited to run alone)', () => {
    expect(laneLine(card({ state: 'queued', position: 1, waiting: 'alone' }))).toBe('Waits to run alone')
    expect(laneLine(card({ state: 'queued', position: 1, waiting: 'behind', frames: ['deck/02-slide'] }))).toBe('Waits · one before it runs alone')
    expect(statusLines(card({ state: 'queued', position: 1, waiting: 'alone' }), 'claude', {})).toEqual({ head: 'Queued · waits to run alone', detail: 'It names no frame, so it runs on its own: after the requests before it, once nothing else runs. Requests after it wait for it.' })
    expect(statusLines(card({ state: 'queued', position: 1, waiting: 'alone', exclusive: true, frames: ['deck/01-slide'] }), 'claude', {}).detail).toBe('It changes a shared file, so it runs on its own: after the requests before it, once nothing else runs. Requests after it wait for it.')
    expect(statusLines(card({ state: 'queued', position: 1, waiting: 'behind' }), 'claude', {})).toEqual({ head: 'Queued · waits - one before it runs alone', detail: 'A request made before this one runs on its own - this one starts after it' })
  })

  it('one that runs alone and holds a frame another run works on (a shared-file job) says it waits to run alone - that run ending is not enough - and names the frame\'s run after (Codex\'s review: it read "Waits for first", and the tooltip said it starts when that run is done)', () => {
    const w = { frames: ['menu/first'], waitsFor: { frame: 'menu/first', by: 'Icon labels' } }
    expect(laneLine(card({ state: 'queued', waiting: 'alone', exclusive: true, ...w }))).toBe('Waits to run alone')
    expect(statusLines(card({ state: 'queued', waiting: 'alone', exclusive: true, ...w }), 'claude', {})).toEqual({ head: 'Queued · waits to run alone', detail: 'It changes a shared file, so it runs on its own: after the requests before it, once nothing else runs; "Icon labels" is working on menu/first. Requests after it wait for it.' })
    expect(laneLine(card({ state: 'queued', waiting: 'behind', ...w, waitsFor: { frame: 'menu/first', by: 'chat' } }))).toBe('Waits · one before it runs alone')
    expect(statusLines(card({ state: 'queued', waiting: 'behind', ...w, waitsFor: { frame: 'menu/first', by: 'chat' } }), 'claude', {}).detail).toBe('A request made before this one runs on its own - this one starts after it; your agent in chat is working on menu/first')
  })

  it('one with no frame while your session holds all the runs it can says so - a request after it may start first (Codex\'s review: it read "Queued · next")', () => {
    expect(laneLine(card({ state: 'queued', waiting: 'session' }))).toBe('Waits · your session is full')
    expect(statusLines(card({ state: 'queued', waiting: 'session' }), 'claude', {})).toEqual({ head: 'Queued · waits - your session is full', detail: 'Your session holds all the runs it can - this one goes to it when one of them ends' })
  })
})

describe('spec 41: the two feedback lines', () => {
  const run = card({ id: 'run-1', state: 'done', title: 'Vote section compaction', shots: [{ frame: 'a' }, { frame: 'b' }, { frame: 'c' }], made: 1 })
  const fb = (o: Partial<LaneCard> = {}) => card({ id: 'cap-2', state: 'queued', title: 'Avatars overlap', made: 2, reviewing: { card: 'run-1', batch: 'b1', rev: 3 }, ...o })

  it('feedbackLinks: the run reads "in" its follow-up\'s title, the follow-up reads "on" the run\'s; nothing for the rest', () => {
    const other = card({ id: 'cap-3', state: 'review', title: 'Footer' })
    expect(feedbackLinks([run, fb(), other])).toEqual({ 'run-1': { in: 'Avatars overlap' }, 'cap-2': { on: 'Vote section compaction' } })
    expect(feedbackLinks([run, other])).toEqual({})
    // the run not in the list: no "on", no "in"
    expect(feedbackLinks([fb(), other])).toEqual({})
    // a dropped follow-up links nothing; a card never links to itself
    expect(feedbackLinks([run, fb({ state: 'dropped' })])).toEqual({})
    expect(feedbackLinks([card({ id: 'x', reviewing: { card: 'x', batch: 'b', rev: 1 } })])).toEqual({})
    // two follow-ups: the run names the newest; each follow-up names the run
    const later = fb({ id: 'cap-4', title: 'Logo size', made: 5 })
    expect(feedbackLinks([run, later, fb()])).toEqual({ 'run-1': { in: 'Logo size' }, 'cap-2': { on: 'Vote section compaction' }, 'cap-4': { on: 'Vote section compaction' } })
    // a capture with no title is "Capture"
    expect(feedbackLinks([run, fb({ title: undefined })])['run-1']).toEqual({ in: 'Capture' })
  })

  it('the lines read exactly as spec 1: "Done · feedback in" the capture, "Feedback on" the run - a queued card\'s waiting reason wins', () => {
    const l = feedbackLinks([run, fb()])
    const tile = (c: LaneCard) => laneLine({ ...c, ...(l[c.id]?.in ? { feedbackIn: l[c.id].in } : {}), ...(l[c.id]?.on ? { feedbackOn: l[c.id].on } : {}) }, 10_000)
    expect(tile(run)).toBe('Done · feedback in "Avatars overlap"')
    expect(tile(fb())).toBe('Feedback on "Vote section compaction"')
    expect(laneLine(card({ state: 'draft', feedbackOn: 'Vote section compaction' }))).toBe('Feedback on "Vote section compaction"')
    expect(laneLine(card({ state: 'working', at: 0, feedbackOn: 'Vote section compaction' }), 47_000)).toBe('Feedback on "Vote section compaction"')
    // the waiting reason wins for a queued card
    expect(laneLine(card({ state: 'queued', waiting: 'alone', feedbackOn: 'Vote section compaction' }))).toBe('Waits to run alone')
    expect(laneLine(card({ state: 'queued', waitsFor: { frame: 'deck/01-slide', by: 'x' }, feedbackOn: 'Vote section compaction' }))).toBe('Waits for 01-slide')
    // a session not holding the run yet still says so; a draft the queue refused says so
    expect(laneLine(card({ state: 'working', feedbackOn: 'V', runner: { batch: 'x', agent: 'claude', kind: 'session', state: 'stalled', gen: 1 } }))).toBe('Stalled · choose')
    expect(laneLine(card({ state: 'draft', note: 'conflict', feedbackOn: 'V' }))).toBe('Not queued')
    // without links, as before
    expect(laneLine(run)).toBe('Done · 3 frames')
  })
})

describe('the read-back: a capture\'s merged timeline', () => {
  const t0 = 1_000_000
  const rec: CaptureRecord = {
    format: 'marver.jam.capture', v: 1, id: 'cap-1700000000000-abcd',
    context: { canvas: 'c', board: 'pricing' }, view: {}, pictures: ['p-0000000000000001'],
    timeline: [
      { at: t0, event: 'view', view: { board: 'pricing', frames: ['pricing/checkout'], viewport: 'laptop', width: 1280, height: 800, theme: 'light' } },
      { at: t0 + 1000, event: 'select', frames: ['pricing/checkout'] },
      { at: t0 + 4000, event: 'words', text: 'this badge' },
      { at: t0 + 5000, frame: 'pricing/checkout', event: 'pick', point: 1, mode: 'canvas', bundle: { tag: 'span', quote: 'Save 20%', source: 'design/scenes/pricing/checkout.tsx:48:7' } },
      { at: t0 + 9000, event: 'note', text: 'the outline one, not the filled pill' },
      { at: t0 + 10000, event: 'device', frame: 'pricing/checkout', viewport: 'Phone', width: 390, height: 844 },
      { at: t0 + 12000, event: 'theme', theme: 'dark' },
      { at: t0 + 13000, event: 'interact', on: true },
      { at: t0 + 15000, frame: 'pricing/checkout', event: 'click', point: 3, mode: 'interact', bundle: { tag: 'button', quote: 'Upgrade', source: 'design/scenes/pricing/checkout.tsx:62:9' } },
      { at: t0 + 16000, event: 'interact', on: false },
      { at: t0 + 17000, event: 'copied', what: 'path', frame: 'pricing/checkout' },
      { at: t0 + 18000, frame: 'pricing/checkout', event: 'field', bundle: { tag: 'input', quote: '•••' }, value: 'changed (12 characters)' },
      { at: t0 + 19000, frame: 'pricing/checkout', event: 'picture', id: 'p-0000000000000001', why: 'end' },
      { at: t0 + 19500, event: 'missing', what: 'a probe that never answered' },
    ],
  }

  it('reads in the spec\'s format: words and notes among every step, at the moment each happened', () => {
    expect(timelineLines(rec).map(lineText)).toEqual([
      '[0:00] (view) pricing / Checkout · laptop 1280×800 · light',
      '[0:01] (select) Checkout',
      '[0:04] "this badge"',
      '[0:05] (pick 1) <span> "Save 20%" · design/scenes/pricing/checkout.tsx:48',
      '[0:09] (note) "the outline one, not the filled pill"',
      '[0:10] (device) Checkout · Phone 390',
      '[0:12] (theme) dark',
      '[0:13] (interact on)',
      '[0:15] (click 3) <button> "Upgrade" · interact · design/scenes/pricing/checkout.tsx:62',
      '[0:16] (interact off)',
      '[0:17] (copied) path of Checkout',
      '[0:18] (field) <input> "•••" → changed (12 characters)',
      '[0:19] (picture 1) checkout at E',
      '[0:19] (missing) a probe that never answered',
    ])
  })

  it('your edit stands in for the words and the notes; every other step stays; an empty edit says so', () => {
    const lines = timelineLines(rec, 'make the badge the outline style')
    expect(lines[0]).toEqual({ t: '0:00', kind: 'words', text: '"make the badge the outline style"' })
    expect(lines.filter((l) => l.kind === 'words')).toHaveLength(1)
    expect(lines.filter((l) => l.kind === 'note')).toHaveLength(0)
    expect(timelineLines(rec, '')[0].text).toMatch(/no words/)
    expect(lines.find((l) => l.kind === 'pick')?.source).toBe('design/scenes/pricing/checkout.tsx:48')
  })

  it('a live picture (A4.6 #38) reads "as you saw it", in its timeline line and its caption; a render as before', () => {
    const live = 'p-0000000000000002'
    const r: CaptureRecord = { ...rec, pictures: ['p-0000000000000001', live],
      timeline: [...rec.timeline, { at: t0 + 21000, frame: 'pricing/checkout', event: 'picture', id: live, why: 'key', source: 'live' }] }
    expect(timelineLines(r).filter((l) => l.kind === 'picture').map(lineText)).toEqual(['[0:19] (picture 1) checkout at E', '[0:21] (picture 2) checkout · as you saw it'])
    expect(r.pictures.map((id, i) => pictureCaption(r, id, i + 1))).toEqual(['picture 1', 'picture 2 · as you saw it'])
  })
})

describe('who runs it, in words (spec 29b)', () => {
  const base = { id: 'c1', kind: 'comment' as const, board: 'b', frames: ['s/f'], events: ['e'], state: 'working' as const, rev: 1, made: 0, order: 0, at: Date.now() - 41_000 }
  const name = (a: string) => ({ claude: 'Claude Code', codex: 'Codex' } as Record<string, string>)[a]
  it('your session: dispatching, working, stalled, stopping; a copy; a fresh agent', () => {
    const run = (r: object) => ({ ...base, runner: { batch: 'x', agent: 'claude', kind: 'session' as const, ...r } })
    expect(runnerLine(run({ state: 'offered' }), name)?.head).toMatch(/^Dispatching · 0:4\d$/)
    expect(runnerLine(run({ state: 'claimed', gen: 1 }), name)?.head).toMatch(/^Claude Code is working · 0:4\d$/)
    expect(runnerLine(run({ state: 'stalled', gen: 1 }), name)?.detail).toBe('Give it back, run it in the background, or drop it')
    expect(runnerLine(run({ state: 'stopping', gen: 1 }), name)?.head).toContain('waiting for your Claude Code session to let go')
    expect(runnerLine({ ...base, runner: { batch: 'x', agent: 'codex', kind: 'fork' } }, name)?.head).toMatch(/^Codex is working · 0:4\d$/)
    expect(runnerLine({ ...base, runner: { batch: 'x', agent: 'claude', kind: 'fresh', why: 'your session is too long to copy - a fresh agent took it' } }, name)?.detail).toContain('too long to copy')
    expect(runnerLine({ ...base, state: 'queued' }, name)).toBeNull()
    expect(laneLine({ ...base, runner: { batch: 'x', agent: 'claude', kind: 'session', state: 'stalled', gen: 1 } }, Date.now(), name)).toBe('Stalled · choose')
  })

  // Nic, 29 Oct: "'Your session' is just a terrible name ... I don't really understand the difference between 'Your session'
  // and 'a copy of your session'" - the tile says the tool at work; whose run it is shows on hover, the icon's own detail
  it('a working tile says the tool at work - never "Your session" or "a copy" - and its tooltip whose run it is and why a copy took it; the status icon says the same', () => {
    const at = base.at, now = at + 42_000
    const cases: [object, string, string][] = [
      [{ kind: 'session', agent: 'claude', state: 'claimed', gen: 1 }, 'Claude Code is working · 0:42', 'In your Claude Code session - it leads, background subagents of it do the work'],
      [{ kind: 'session', agent: 'codex', state: 'claimed', gen: 1 }, 'Codex is working · 0:42', 'In your Codex session'],
      [{ kind: 'fork', agent: 'claude' }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fork', agent: 'claude', why: "your session didn't take it - it was busy or away" }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session (yours was busy) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fork', agent: 'claude', why: "your session didn't take it - it already holds 3 runs" }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session (yours was busy) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fork', agent: 'claude', why: "your session didn't take it - it let it go" }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session (yours let it go) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fork', agent: 'codex', why: 'your session was idle - Codex takes a run only while it works' }, 'Codex is working · 0:42', 'In a copy of your Codex session (yours was idle) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fork', agent: 'claude', why: 'the Jam session had ended' }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session (the Jam session had ended) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fresh', agent: 'claude' }, 'Claude Code is working · 0:42', 'A background Claude Code run'],
      [{ kind: 'fresh', agent: 'claude', why: 'your session is too long to copy - a fresh agent took it' }, 'Claude Code is working · 0:42', 'A background Claude Code run (your session is too long to copy - a fresh agent took it)'],
      // 0.44 fix C: a Jam session on and no session of yours open here (or one open that takes no work) - said on the tile
      [{ kind: 'fresh', agent: 'claude', why: 'no session open in this folder' }, 'Claude Code is working · 0:42', 'A background Claude Code run (no session open here)'],
      [{ kind: 'fork', agent: 'claude', why: 'no session open in this folder' }, 'Claude Code is working · 0:42', 'In a copy of your Claude Code session (no session open here) - with your conversation, tools, MCP servers and skills'],
      [{ kind: 'fresh', agent: 'claude', why: 'your session is in plan mode' }, 'Claude Code is working · 0:42', 'A background Claude Code run (your session is in plan mode)'],
      [{ kind: 'fork', agent: 'codex', why: 'your session is muted' }, 'Codex is working · 0:42', 'In a copy of your Codex session (your session is muted) - with your conversation, tools, MCP servers and skills'],
      // an agent with no name here: "Agent", never its bare id
      [{ kind: 'fresh', agent: 'gemini' }, 'Agent is working · 0:42', 'A background agent run'],
      [{ kind: 'session', agent: 'gemini', state: 'claimed', gen: 1 }, 'Agent is working · 0:42', 'In your session'],
    ]
    for (const [r, line, tip] of cases) {
      const c = { ...base, runner: { batch: 'x', ...r } as LaneCard['runner'] }
      expect(laneLine(c, now, name)).toBe(line)
      expect(laneTip(c, name)).toBe(tip)
      // the status icon: the tile's words, its tooltip as the detail
      expect(statusLines(c, 'claude', { claude: 'Claude Code', codex: 'Codex' }, now)).toEqual({ head: line, detail: tip })
      expect(line + tip).not.toMatch(/Your session ·|a copy is on it|Yours was|A copy of your session/)
    }
    // with no names at all (the lane before it has them): "Agent is working"
    expect(laneLine({ ...base, runner: { batch: 'x', kind: 'fork', agent: 'claude' } }, now)).toBe('Agent is working · 0:42')
  })

  it('offered to your session and not taken yet: "Dispatching", the session it went to on hover; the rare states keep their words; other tiles have no tooltip', () => {
    const run = (state: string) => ({ ...base, runner: { batch: 'x', agent: 'claude', kind: 'session' as const, state: state as 'offered' } })
    expect(laneLine(run('offered'), Date.now(), name)).toBe('Dispatching')
    expect(laneTip(run('offered'), name)).toBe('Offered to your Claude Code session - it takes the run when it is free')
    expect(laneLine(run('waiting'), Date.now(), name)).toBe('Waiting for a session')
    expect(laneLine(run('stalled'), Date.now(), name)).toBe('Stalled · choose')
    expect(laneLine(run('stopping'), Date.now(), name)).toBe('Stopping')
    for (const state of ['queued', 'review', 'done', 'draft', 'failed'] as const) expect(laneTip({ ...base, state, runner: run('claimed').runner }, name)).toBeUndefined()
    expect(laneTip({ ...base }, name)).toBeUndefined()   // working with no runner yet: no tooltip
  })
})

describe('the read-back over strokes, drawings, comments and places (spec 40 5b, 7, 10.13)', () => {
  const rec = (timeline: unknown[]): CaptureRecord => ({ format: 'marver.jam.capture', v: 1, id: 'cap-1', context: { canvas: 'x', board: 'checkout' }, view: {}, timeline: timeline as CaptureRecord['timeline'], pictures: [] })
  const stroke = (o: Record<string, unknown> = {}) => ({ at: 12_000, frame: 'checkout/pay', event: 'laser', n: 2, dur: 800, frames: [{ frame: 'checkout/pay' }], shape: { kind: 'circle', conf: 0.9 },
    over: [{ mark: 1, rel: 'enclosed', cover: 0.9, ms: 500, bundle: { tag: 'button', quote: 'Pay $153.60', source: 'checkout/PayButton.tsx:14:9' } }], said: 'bigger', ...o })
  it('a stroke: its number, what it did and to what, the source line - in the spec\'s words', () => {
    const l = timelineLines(rec([{ at: 0, event: 'view', view: {} }, stroke()]))
    expect(lineText(l[1])).toBe('[0:12] (laser 2) circled <button> "Pay $153.60" · checkout/PayButton.tsx:14')
    expect(lineText(timelineLines(rec([stroke({ shape: { kind: 'underline', conf: 0.9 }, over: [...stroke().over, { mark: 2, rel: 'crossed', cover: 0.1, ms: 3, bundle: { tag: 'span' } }] })]))[0]))
      .toBe('[0:00] (laser 2) underlined <button> "Pay $153.60" (+1) · checkout/PayButton.tsx:14')
    // over nothing: the frame it was on, or the canvas
    expect(timelineLines(rec([stroke({ over: [], shape: { kind: 'scribble', conf: 0.6 } })]))[0].text).toBe('scribbled over pay')
    expect(timelineLines(rec([stroke({ over: [], frames: [], shape: { kind: 'arrow', conf: 0.8 } })]))[0].text).toBe('pointed at the canvas')
  })
  it('a pick on a drawing names its element and its drawing', () => {
    const l = timelineLines(rec([{ at: 0, frame: 'sketches/checkout-flow', event: 'pick', point: 3, mode: 'interact', bundle: { tag: 'excalidraw:rectangle', draw: { id: 'rect-login', type: 'rectangle', label: 'Login' } } }]))
    expect(lineText(l[0])).toBe('[0:00] (pick 3) rectangle "Login" (rect-login) · sketches/checkout-flow')
    expect(timelineLines(rec([stroke({ over: [{ mark: 1, frame: 'sk/flow', rel: 'enclosed', cover: 1, ms: 9, draw: { id: 'r1', type: 'ellipse' } }] })]))[0]).toMatchObject({ text: 'circled ellipse (r1)', source: 'sk/flow' })
  })
  it('a comment written meanwhile and a place on the empty canvas', () => {
    const l = timelineLines(rec([
      { at: 0, frame: 'checkout/pay', event: 'comment', threadId: 't', eventId: 'e', excerpt: 'tighter', queued: true },
      { at: 3000, event: 'place', where: { world: { x: 2800.4, y: 120 } }, near: 'between checkout/02-cart and checkout/03-pay' },
    ]))
    expect(lineText(l[0])).toBe('[0:00] (comment) commented "tighter" · @marver · checkout/pay')
    expect(lineText(l[1])).toBe('[0:03] (place) x 2800 · y 120 · between checkout/02-cart and checkout/03-pay')
  })
})
