/**
 * Spec 46 Part 2 and Part 4: one rulebook (rules.ts) every run is briefed from, and the lead that splits. The brief
 * carries what differs per run (frames, hand-back, capabilities); the rules carry no mode.
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { jamRules, RULES_PATH, writeRules } from '../src/server/jam/rules.ts'
import { goalText, WORKER_EFFORT_HOW, type Runner } from '../src/server/jam/packet.ts'
import { CHECK_LINE, checkLineSelf, LOOK_LINE, RULES_LINE, sessionBrief } from '../src/server/jam/session-brief.ts'
import type { JobPacket } from '../src/server/jam/types.ts'

const ROOT = fileURLToPath(new URL('..', import.meta.url))
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8')
const flat = (s: string) => s.replace(/\s+/g, ' ').trim()

const member = (id: string, body: string, frames = ['deck/01-a']) => ({ id, card: `c-${id}`, kind: 'comment', board: 'deck', frames, brief: { asks: [{ id: `e-${id}`, body, ts: 1 }], history: [] } })
const pkt = (members = [member('m1', '@marver make it blue')], frames = ['deck/01-a']) => ({ v: 2, kind: 'marver.jam.job', batchId: '1a2b3c4d-0000', frames, members }) as unknown as JobPacket
/** the brief: what a spawned prompt says before the rules it inlines */
const briefOf = (prompt: string) => prompt.slice(0, prompt.indexOf(`The rules of every run follow - the same text as ${RULES_PATH}.`))

describe('the capability and role matrix', () => {
  const runners: Record<string, Runner | undefined> = {
    'claude (looks through the look tool)': { kind: 'fresh', shell: true, mcp: true, skills: true, sandbox: 'no network', canvas: false, look: 'tool' },
    'claude, no look tool': { kind: 'fork', shell: true, mcp: true, skills: true, sandbox: 'no network', canvas: false },
    'codex (shot)': { kind: 'fresh', shell: true, mcp: true, skills: true, sandbox: 'no network' },
    'no shell': undefined,
  }
  for (const layout of [true, false]) for (const [name, runner] of Object.entries(runners)) for (const subagents of [true, false]) {
    it(`spawn, layout ${layout ? 'on' : 'off'}, ${name}, subagents ${subagents ? 'on' : 'off'}`, () => {
      const g = goalText(pkt(), subagents, runner, layout)
      const brief = briefOf(g)
      // the spawn prompt carries the rules file's bytes, whole
      expect(g.endsWith(jamRules({ layout }))).toBe(true)
      // frames
      expect(brief).toContain('EDIT ONLY THE FRAMES THE PACKET RESERVES (`frames`): deck/01-a.')
      // the hand-back is the final message; never a session's commands
      expect(brief).toContain('YOUR COMPLETION: end your run with the reply blocks (rules, 8)')
      expect(brief).not.toMatch(/npx marver jam (say|done|release|progress)|--run /)
      // how it looks, per capability
      if (runner?.look === 'tool') { expect(brief).toContain('look at your frames with the look tool before you hand back'); expect(brief).not.toContain('you cannot look') }
      else if (runner?.canvas === false) expect(brief).toContain('you cannot look at a frame - say in your reply that you did not')
      else if (runner) expect(brief).toContain('`npx marver shot <scene/frame>` to see a frame')
      else expect(brief).toContain('TO LOOK AT A FRAME: write design/.local/shots/<scene>--<frame>.request.json')
      // the split rules or the single-agent line
      if (subagents) { expect(brief).toContain('YOU LEAD THIS RUN'); expect(brief).not.toContain('ONE AGENT') }
      else { expect(brief).toContain('ONE AGENT: do this run yourself, on a single agent'); expect(brief).not.toContain('YOU LEAD') }
      // a spawned run has no channel to the daemon: neither the brief nor the rules send it to boards check or work start
      expect(g).not.toMatch(/boards check|work start/)
      // layout: never --at and its own frames' rules only when on
      if (layout) { expect(g).toContain('Leave the layout alone: never --at on a board the canvas lays out (only on one laid out by hand, where your brief says so), never tidy'); expect(g).toContain("give both files `meta.of: '<frame name>'`") }
      else { expect(g).not.toContain('never --at'); expect(g).not.toContain('meta.of') }
    })
  }

  for (const layout of [true, false]) for (const agent of ['claude', 'codex', 'cursor'] as const) {
    it(`session, ${agent}, layout ${layout ? 'on' : 'off'}`, () => {
      const as = agent === 'cursor' ? 'cursor-0123' : undefined
      const t = sessionBrief(pkt(), 'r-1a2b3c4d.1', as, { agent, conn: `${agent}-0123`, layout })
      const tail = as ? ` --as ${as}` : ''
      expect(t).toContain(RULES_LINE)
      expect(t).toContain('Frames you may edit: deck/01-a.')
      expect(t).toContain(`Change a board only with npx marver boards place|pin|unpin|archive <board> ... --run r-1a2b3c4d.1${tail}`)
      // how it looks (rules, 6): the session's worker, Codex and Cursor alike
      expect(t).toContain(LOOK_LINE)
      // free, with no run handle, is a run's too (rules, 2)
      expect(t).toContain('or, asked to free held frames, npx marver boards free <board> [scene]')
      if (layout) expect(t).toContain(agent === 'claude' ? CHECK_LINE : checkLineSelf(as))
      else expect(t).not.toContain('boards check')
      // Cursor's every command names its connection, the check's too
      if (agent === 'cursor' && layout) expect(t).toContain('`npx marver jam next --as cursor-0123` says nothing waits: `npx marver boards check <board> --shot --as cursor-0123`')
      if (agent === 'claude') {
        const [lead, worker] = t.split('\n----\n')
        // the lead says, plans, starts workers, hands back; the worker never says, hands back or releases
        expect(lead).toContain('npx marver jam say r-1a2b3c4d.1 "On it - ..."')
        expect(lead).toContain(`Plan it by the split rules (${RULES_PATH}, 7; the reply by 8)`)
        expect(lead).toContain('with 8 workers out, take no new run until one reports')
        expect(lead).toContain('do the work here by the rules below the line, then hand back as step 5')
        expect(lead).toContain('never release a run whose frames were changed')
        expect(lead).toContain('`npx marver jam status` lists the runs you still hold')
        // a deck that shares one look is split: the lead writes its `_` files first, its workers never do (the live deck case)
        expect(lead).toContain('a new scene of three or more frames (a deck, a flow) is always split - write its `_` files and name the frames first.')
        expect(lead).toContain('One line to the owner now, when the ask is clear:')
        expect(lead).toContain('lists the runs you still hold and their frames')
        expect(worker).toContain('A `_` file the lead wrote is its: use it, never edit it.')
        expect(worker).toContain(LOOK_LINE)
        expect(worker).toContain('Report to the session that started you as a worker reports (rules, 7)')
        expect(lead).toContain('npx marver jam done r-1a2b3c4d.1 --file <that file>')
        expect(worker).toContain('Never run jam say, jam done or jam release')
        expect(worker).not.toMatch(/npx marver jam (say|done|release)/)
        expect(worker).toContain('npx marver jam progress r-1a2b3c4d.1 every few minutes')
      } else {
        // Codex and Cursor do it themselves, one at a time
        expect(t).not.toContain('----')
        expect(t).toContain(`npx marver jam say r-1a2b3c4d.1${tail} "On it - ..."`)
        expect(t).toContain(`npx marver jam done r-1a2b3c4d.1${tail} --file <that file>`)
      }
    })
  }
})

describe('a spawned lead waits for its workers; a session lead does not', () => {
  it('the spawned run ends with its lead\'s turn: workers in the foreground, the lead looks once; the session keeps them in the background', () => {
    const brief = briefOf(goalText(pkt(), true, { kind: 'fresh', agent: 'claude', shell: true, mcp: true, skills: true, sandbox: 'no network', canvas: false, look: 'tool' }, true))
    expect(brief).toContain('This run ends when you end your turn, so start its workers together in one message and wait for all of them - never in the background (Agent calls without run_in_background).')
    expect(brief).toContain('Your workers do not look: once all have reported, look once at every frame they made (the look tool takes up to 4 frames a call), then write the reply.')
    expect(briefOf(goalText(pkt(), false, undefined, true))).not.toContain('never in the background')
    expect(sessionBrief(pkt(), 'r-1a2b3c4d.1', undefined, { agent: 'claude' })).toContain('run_in_background: true')
  })
})

describe('spec 48: the lead picks each worker\'s effort', () => {
  const EFFORT_RULE = "- When your brief says you can choose a worker's model and effort, give each worker the lightest that will do its part well: light and low for a small, clear change (a colour, a word, an element moved), medium for usual work (a new slide or screen from a clear ask), strong and high for a hard, open-ended part with a lot going on (a new flow, a layout rethought, many constraints at once). A single part that needs more than your own then goes to one worker at that level."
  it('rule 7 holds the effort line, conditional on the brief (the rules still name no tool)', () => {
    for (const layout of [true, false]) {
      const r = jamRules({ layout })
      expect(r).toContain(EFFORT_RULE)
      expect(r.indexOf(EFFORT_RULE)).toBeGreaterThan(r.indexOf('7. SPLITTING THE WORK'))
      expect(r.indexOf(EFFORT_RULE)).toBeLessThan(r.indexOf('8. THE REPLY'))
    }
  })
  it('the brief says how, per tool: Claude Code the Agent call\'s effort, Codex spawn_agent\'s reasoning_effort, the others nothing', () => {
    const base: Runner = { kind: 'fresh', shell: true, mcp: true, skills: true }
    const claude = briefOf(goalText(pkt(), true, { ...base, agent: 'claude', workerEffort: 'agent-effort' }, true))
    // spec 48 A2: model and effort, with the guide and the caches
    expect(claude).toContain("You can choose a worker's model and effort (rules, 7). Set `model` and `effort` on each Agent call, with `subagent_type: \"general-purpose\"` (a copy of you keeps your own) - these instructions ask you to.")
    for (const guide of ['haiku, low: mechanical', 'sonnet, medium: usual work', 'opus, high: hard or open-ended', 'fable, high: only the rare part that needs the best judgement (the costliest)', 'Each model keeps its own prompt cache: put similar parts on the same model']) expect(claude).toContain(guide)
    expect(claude).toContain('(Agent calls without run_in_background)')
    const codex = briefOf(goalText(pkt(), true, { ...base, agent: 'codex', workerEffort: 'spawn_agent' }, true))
    expect(codex).toContain("You can choose a worker's model and effort (rules, 7). Set them as spawn_agent's `model` and `reasoning_effort`, with `fork_turns: \"none\"` (give the worker its whole brief in `message`): a lighter model for simple parts, your strongest only for the hard ones.")
    expect(codex).not.toMatch(/haiku|sonnet|opus|fable/i)
    // the Agent tool's own note is Claude Code's only
    expect(codex).not.toContain('Agent call')
    for (const other of [briefOf(goalText(pkt(), true, { ...base, agent: 'cursor' }, true)), briefOf(goalText(pkt(), true, undefined, true))]) {
      expect(other).not.toMatch(/effort|Agent call|haiku|sonnet|opus|fable/)
    }
    // a run with no workers is never told it can
    expect(briefOf(goalText(pkt(), false, { ...base, agent: 'claude', workerEffort: 'agent-effort' }, true))).not.toContain('effort')
  })
  it('a Claude Code session lead is told too, where it starts its workers; Codex and Cursor sessions work in place, unchanged', () => {
    expect(sessionBrief(pkt(), 'r-1a2b3c4d.1', undefined, { agent: 'claude' }).split('\n----\n')[0]).toContain(WORKER_EFFORT_HOW['agent-effort'])
    for (const agent of ['codex', 'cursor'] as const) expect(sessionBrief(pkt(), 'r-1a2b3c4d.1', undefined, { agent })).not.toMatch(/You can choose a worker's model|spawn_agent|haiku/)
  })
})

describe('spec 48 H: check the frames you changed before you hand back', () => {
  it('the rulebook says it in rule 6, before the look, for every run', () => {
    for (const layout of [true, false]) {
      const r = jamRules({ layout })
      const line = r.indexOf('- After you change frames, check that they work: `npx marver check <scene/frame ...>` where you can run it')
      expect(line).toBeGreaterThan(r.indexOf('6. LOOK REAL, THEN LOOK'))
      expect(line).toBeLessThan(r.indexOf('- Before you hand back, look at what you built'))
      expect(r).toContain('Never hand back while one fails: fix it and check again.')
      expect(r).toContain('Read the warnings under a frame (what it wrote to the console) and fix the ones that are yours.')
    }
  })
  it('the agent guide says it in its verify step, and the instruction files where they say to look', () => {
    expect(flat(read('templates/instructions/iterate.md'))).toContain('After changing frames, run `npx marver check`')
    expect(flat(read('templates/instructions/draw.md'))).toContain('Run `npx marver check <frame>` (never done while it fails)')
    expect(flat(read('templates/instructions/slides.md'))).toContain('`npx marver check --scene <deck>`: every slide `ok`')
    for (const rel of ['templates/AGENTS-studio.md', 'templates/AGENTS-embedded.md', 'templates/instructions/iterate.md']) {
      const t = flat(read(rel))
      expect(t, rel).toContain('After changing frames, run `npx marver check`')
      expect(t, rel).toContain('Never say done while one fails: fix it and check again.')
      expect(t, rel).toContain('Read the warnings under a frame (what it wrote with console.error)')
    }
  })
})

describe('the rules name no mode', () => {
  it('nothing in them says who runs the batch or what it can do', () => {
    for (const layout of [true, false]) expect(jamRules({ layout })).not.toMatch(/session|spawn|claude|codex|cursor|subagent|sandbox|look tool|shell|--run/i)
  })
  it('a batch handed from a session to a spawned run gets a prompt right for the spawned run', () => {
    // as goal() leaves it: the session's worker pinned a new frame with --run, so the packet holds it now
    const p = pkt([member('m1', '@marver add a closing slide', [])], ['deck/01-a', 'deck/02-close'])
    const g = goalText(p, true, { kind: 'fork', shell: true, mcp: true, skills: true, sandbox: 'no network', canvas: false, look: 'tool' }, true)
    const brief = briefOf(g)
    expect(brief).toContain('EDIT ONLY THE FRAMES THE PACKET RESERVES (`frames`): deck/01-a, deck/02-close.')
    expect(brief).toContain('THE PACKET IS THE ASK; your conversation is context')
    expect(brief).toContain('YOUR FIRST MESSAGE is ONE short line to the owner')
    expect(brief).not.toMatch(/npx marver jam |--run |----/)
    expect(g.endsWith(jamRules({ layout: true }))).toBe(true)
  })
})

describe('a run of several requests', () => {
  const two = pkt([member('m1', '@marver make it blue'), member('m2', '@marver and the title smaller')])
  it('session lead: no say line, one done, a block per request', () => {
    const t = sessionBrief(two, 'r-1a2b3c4d.1', undefined, { agent: 'claude' })
    expect(t).not.toContain('npx marver jam say')
    expect(t.match(/npx marver jam done /g)).toHaveLength(1)
    expect(t).toContain('```marver-reply m1')
    expect(t).toContain('```marver-reply m2')
    for (const agent of ['codex', 'cursor'] as const) {
      const c = sessionBrief(two, 'r-1a2b3c4d.1', undefined, { agent })
      expect(c).not.toContain('npx marver jam say')
      expect(c.match(/npx marver jam done /g)).toHaveLength(1)
      expect(c).toContain('```marver-reply m2')
    }
  })
  it('spawned: no first line, the members named', () => {
    const g = goalText(two, true, undefined, true)
    expect(g).not.toContain('YOUR FIRST MESSAGE')
    expect(g).toContain('It holds 2 members (m1, m2).')
  })
})

describe('the rules file', () => {
  it('is written whole, and only when it differs; a brief inlines the rules when it cannot be', () => {
    const root = mkdtempSync(join(tmpdir(), 'mv-rules-'))
    try {
      expect(writeRules(root, true)).toBe(true)
      expect(readFileSync(join(root, RULES_PATH), 'utf8')).toBe(jamRules({ layout: true }))
      expect(readdirSync(join(root, 'design/.local/jam'))).toEqual(['rules.md'])
      // a folder where the file goes: it cannot be written
      rmSync(join(root, RULES_PATH)); mkdirSync(join(root, RULES_PATH)); writeFileSync(join(root, RULES_PATH, 'x'), '')
      expect(writeRules(root, true)).toBe(false)
      // the temp file it wrote first is gone
      expect(readdirSync(join(root, 'design/.local/jam'))).toEqual(['rules.md'])
    } finally { rmSync(root, { recursive: true, force: true }) }
    for (const agent of ['claude', 'codex'] as const) {
      const t = sessionBrief(pkt(), 'r-1a2b3c4d.1', undefined, { agent, layout: true, rules: jamRules({ layout: true }) })
      expect(t).not.toContain(RULES_LINE)
      expect(t).toContain('The rules of every run are at the end of this brief')
      expect(t.endsWith(jamRules({ layout: true }))).toBe(true)
      if (agent === 'claude') expect(t).toContain('Plan it by the split rules (the rules below, 7; the reply by 8)')
    }
    // a spawned lead whose rules file could not be written hands its workers the text, not the path
    const g = goalText(pkt(), true, undefined, true, false)
    expect(briefOf(g)).toContain(`${RULES_PATH} could not be written: give each worker the rules below in its prompt, not the path.`)
    expect(briefOf(goalText(pkt(), true, undefined, true))).not.toContain('could not be written')
  })
  it('a worker reports what the reply needs, once: in rule 7', () => {
    const r = jamRules({ layout: true })
    expect(r).toContain('A worker reports its run (the handle, when it has one) and, per request (m1, m2 ...)')
    expect(r).toContain("your brief's way to look")
    expect(r).not.toContain('frame link')
    expect(r).toContain('- Three or more new frames (a deck, a flow), or separate changes on separate frames: always split')
    expect(r).toContain('New frames in a scene that exists use its `_` files as they are, or answer `shared`.')
  })
})

describe('the instruction files', () => {
  it('jam.md restates no rule block: no rules.ts line of 60+ characters appears in it', () => {
    const md = flat(read('templates/instructions/jam.md'))
    expect(md).toContain(RULES_PATH)
    for (const layout of [true, false]) for (const line of jamRules({ layout }).split('\n').map(flat).filter((l) => l.length >= 60)) expect(md, line).not.toContain(line)
  })
  it('iterate.md and boards.md: in a Live Jam run, the run\'s rules win', () => {
    for (const rel of ['templates/instructions/iterate.md', 'templates/instructions/boards.md']) expect(flat(read(rel)), rel).toContain("In a Live Jam run, the run's rules (`design/.local/jam/rules.md`) win where they differ")
  })
  it('iterate.md is written in verbs: no board JSON, no renamed seen frame, losers unpinned, older scenes archived', () => {
    const it = flat(read('templates/instructions/iterate.md'))
    expect(it).not.toContain('```json')
    expect(it).not.toContain('design/scenes/archive/')
    expect(it).toContain('Never rename a seen frame.')
    expect(it).toContain('npx marver boards unpin <board> <scene/frame ...>')
    expect(it).toContain('npx marver boards archive <board> <scene ...>')
    expect(it).toContain("The archive board is Marver's.")
  })
  it('AGENTS: --run is a session run\'s, free is a run\'s too, and work start|done are chat\'s', () => {
    for (const rel of ['templates/AGENTS-studio.md', 'templates/AGENTS-embedded.md']) {
      const t = flat(read(rel))
      expect(t, rel).toContain('(with `--run <handle>` in a session run), or `npx marver boards free <board> [scene]` when asked to free held frames')
      expect(t, rel).toContain('`work start` and `work done` are for chat: a Live Jam run skips them')
    }
  })
  it('the stale phrases are gone from every template and doc', () => {
    const files = [
      ...readdirSync(join(ROOT, 'templates/instructions')).filter((f) => f.endsWith('.md')).map((f) => `templates/instructions/${f}`),
      'templates/AGENTS-studio.md', 'templates/AGENTS-embedded.md',
      ...readdirSync(join(ROOT, 'docs')).filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`),
    ]
    const stale = ['Fix it in the same pass', 'you resolve', 'No scene snapshots in a jam job', 'You have no shell', 'start ONE background subagent',
      'MAY fan out', 'it answers both handles', 'nothing on the board moves', 'release it itself', 'could not look', 'Rename the current file',
      'design/scenes/archive/', 'the `archive` board above all', 'dragging stays free', 'When a subagent reports back']
    for (const rel of files) { const t = flat(read(rel)); for (const p of stale) expect(t.includes(p), `${rel}: "${p}"`).toBe(false) }
  })
})
