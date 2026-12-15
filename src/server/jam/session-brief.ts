/**
 * What `marver jam next` prints for a session that takes a run (spec 29b, spec 46 Part 4): the request in the owner's
 * own words, the frames it may edit, and how to hand it back - a dozen lines, not the spawned agent's whole prompt. The
 * rules of every run are in design/.local/jam/rules.md (rules.ts), which the brief points at; Claude Code's brief is a
 * lead part (plan, start workers, hand back) above a line and the worker's prompt below it.
 */
import { canvasSubject, drawingSubject } from './drawing.ts'
import { captureWords, madeOf, wordsSince, wordsUntil } from './capture.ts'
import { openFirst, packetFilesLines, packetPath, reviewedPictures, sanitize, versionLines, WORKER_EFFORT_HOW } from './packet.ts'
import type { JobPacket, PacketMember } from './types.ts'
import { RULES_PATH } from './rules.ts'

const clip = (s: string, n: number) => { const t = sanitize(s, 4096).replace(/^\s*@marver\b\s*/i, '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t }

/** The owner's words for a run, newest first, each with its kind - never what became of them (whether an earlier run
 *  did them is in the packet). Oldest to newest they come in the order they were said: the capture, its read-back
 *  notes, then tags and More-work notes in their order. A capture resumed after its read-back (⇧E, a note, Resume) is
 *  two parts - what was said before the pause, the notes written in it, then what was said after - so a correction
 *  spoken after the resume leads; edited, its edit stands for both parts, after those notes. A note is before the
 *  resume when its time is before the resumed capture's id (both the page's wall clock; the record's steps run on
 *  another, so they are split by `resumes.at` alone). */
const wordsOf = (m: PacketMember): { kind: string; text: string }[] => {
  const c = m.brief.capture
  const rs = c?.record.context?.resumes
  const from = c && rs ? madeOf(c.record.id) : 0
  const notes = (c?.added ?? []).map((a) => ({ kind: 'a read-back note', text: a.text, at: a.at }))
  const before = (t: number) => notes.filter((n) => n.at <= t), after = (t: number) => notes.filter((n) => n.at > t)
  const said = !c ? []
    // edited in the read-back: as new as the edit among its notes (a note written after it is newer, one before older)
    : c.edited !== undefined && c.editedAt ? [...before(c.editedAt), { kind: 'the capture (your edit)', text: captureWords(c.record, c.edited) }, ...after(c.editedAt)]
    : rs && c.edited === undefined
      ? [{ kind: 'the capture', text: wordsUntil(c.record, rs.at) }, ...before(from - 1), { kind: 'the capture, resumed', text: wordsSince(c.record, rs.at) }, ...after(from - 1)]
      : [...before(from - 1), { kind: 'the capture', text: captureWords(c.record, c.edited) }, ...after(from - 1)]
  // tags and More-work notes in the order they were written - an edit makes one as new as the edit
  const asks = m.brief.asks.map((a, i) => ({ a, i, t: a.edited ?? a.ts ?? 0 })).sort((x, y) => x.t - y.t || x.i - y.i).map((x) => x.a)
  return [...said, ...asks.map((a) => ({ kind: a.id?.startsWith('mw-') ? 'a More-work note' : 'a tag', text: a.body }))]
    .filter((w) => clip(w.text, Infinity)).reverse()
}

/** A run of the same session this one shares a frame with (F4): its handle, the frames they share, what it is called. */
export interface Overlap { handle: string; frames: string[]; title: string }
export interface BriefOpts {
  /** the session's tool: Claude Code leads the run and its background subagents do the work (F3, spec 46 D5); Codex and
   *  Cursor do it here */
  agent?: 'claude' | 'codex' | 'cursor'
  /** its connection id - what a command names (`--as`) when the session's id does not reach it */
  conn?: string
  overlaps?: Overlap[]
  /** spec 45: Live Jam's layout is on (layout-state.ts layoutOn) - the board's layout is the session's, and it checks and
   *  tidies the boards its runs finished on */
  layout?: boolean
  /** the rules, inlined: design/.local/jam/rules.md could not be written (rules.ts writeRules) */
  rules?: string
}

/** What the session does when it has handed a run back (spec 45, Part 6): its lead's line. */
export const CHECK_LINE = 'When you have handed a run back and it was your last run on its board: `npx marver boards check <board> --shot` - read all of it - then tidy if "Yours" lists anything or the pictures show it (design/instructions/jam.md, "When you hand back a run").'
/** The same for Codex and Cursor, which do their runs themselves: once `jam next` says nothing waits (`as`: the
 *  connection a Cursor command names). */
export const checkLineSelf = (as?: string) => { const a = as ? ` --as ${as}` : ''; return `When \`npx marver jam next${a}\` says nothing waits: \`npx marver boards check <board> --shot${a}\` for each board your runs finished on - read all of it - then tidy once if "Yours" lists anything or the pictures show it (design/instructions/jam.md, "When you hand back a run").` }
/** Every run is pointed at the rules of every run (spec 46 D2). */
export const RULES_LINE = `Read ${RULES_PATH} first: the rules of every run.`
/** How a session's run looks at a frame (rules, 6). */
export const LOOK_LINE = 'To look at a frame: `npx marver shot <scene/frame>` prints the path of its PNG - open it.'

export function sessionBrief(packet: JobPacket, handle: string, as?: string, o: BriefOpts = {}): string {
  const jam = (op: string, rest = '') => `npx marver jam ${op} ${handle}${as ? ` --as ${as}` : ''}${rest}`
  const one = packet.members.length === 1
  // a session record: one file written from the packet - no thread to answer early in, no frame to edit
  const record = packet.members.every((m) => m.brief.wrapup)
  const files = packet.members.flatMap((m) => (m.brief.wrapup ? [m.brief.wrapup.content.file] : []))
  // several requests in one run: the one the owner added to last first, as the words within each (each still answered
  // in its own block) - a correction joins its request without moving it in the queue
  const last = (m: PacketMember) => Math.max(0, ...m.brief.asks.map((a) => a.edited ?? a.ts ?? 0), ...(m.brief.capture?.added ?? []).map((a) => a.at), m.brief.capture?.editedAt ?? 0, m.brief.capture ? madeOf(m.brief.capture.record.id) : 0)
  const asks = packet.members.map((m, i) => ({ m, i, t: last(m) })).sort((a, b) => b.t - a.t || b.i - a.i).map((x) => x.m).flatMap((m) => {
    const at = `${one ? '' : `${m.id} `}on ${m.frames.join(', ') || `board ${m.board}`}`
    if (m.brief.wrapup) {
      const w = m.brief.wrapup.content
      return [`- ${one ? '' : `${m.id}, `}the session record: write it to ${w.file} - that file only, no design work.`,
        ...(w.instructions.trim() ? [`  The owner's instructions for it: "${clip(w.instructions, 1200)}"`] : []),
        ...(w.more?.trim() ? [`  Their note on the record before (improve it by this): "${clip(w.more, 1200)}"`] : [])]
    }
    // the newest whole (past ~1200 characters clipped), each earlier one short: a correction always leads
    const words = wordsOf(m).map((w, i) => `${w.kind}: "${clip(w.text, i ? 200 : 1200)}"`)
    if (words.length < 2) return [`- ${at}, ${words[0] ?? '(no words - see the packet)'}`]
    return [`- ${at}, the owner's words, newest first:`, ...words.map((w) => `  ${w}`)]
  })
  if (record) return [
    `Live Jam run ${handle} - the owner's request from the canvas.`,
    ...asks,
    `The captures and talk it is written from: ${packetPath(packet.batchId)}`,
    '',
    'Do it in this session, then:',
    `1. Write your reply to a file - ONE or TWO plain sentences on what the record says:`,
    ...packet.members.map((m) => `   \`\`\`marver-reply ${m.id}\n   The record ...\n   \`\`\``),
    `2. ${jam('done', ' --file <that file>')} - the canvas posts it.`,
    `A long run: ${jam('progress')} every few minutes. Cannot do it now: ${jam('release')}.`,
    `Edit nothing but ${files.join(', ')}.`,
  ].join('\n')
  // F5: a run that reserves no frame (a capture made on an empty board, a comment on the board itself) makes new ones
  const none = !packet.frames.length && !packet.exclusive?.files.length
  const board = packet.members[0]?.board ?? '<board>'
  const run = ` --run ${handle}${as ? ` --as ${as}` : ''}`
  // N4: "On it" only once the ask is clear - an unclear one is answered with a question, in the reply
  const sayNow = `One line to the owner now, when the ask is clear: ${jam('say', ' "On it - ..."')} (unclear: go straight to the reply, an \`asks\` block).`
  // the pointer to the rules file, or - when it could not be written - the rules themselves, at the end
  const rulesLine = o.rules ? 'The rules of every run are at the end of this brief: read them first.' : RULES_LINE
  const rulesText = o.rules ? ['', o.rules] : []
  const what = [
    ...asks,
    ...packet.members.filter((m) => m.canvas).map((m) => canvasSubject(m, run)),
    ...packet.members.filter((m) => m.draw).map((m) => `${m.id}: ${drawingSubject(m.draw!)}. Use npx marver draw with${run} when reachable; else edit ${m.draw!.file} keeping ids and its revision header. Check with npx marver shot ${m.draw!.frame}. ${m.draw!.since !== undefined ? `describe --since ${m.draw!.since} compares this epoch.` : 'Do not use --since across epochs.'} See design/instructions/draw.md.`),
    none ? `It reserves no frame: make what it asks for as new frames on board ${board}, in a scene of their own if nothing on the board fits.`
      : `Frames you may edit: ${packet.frames.join(', ') || '(none)'}${packet.exclusive?.files.length ? `; and these shared files: ${packet.exclusive.files.join(', ')}` : ''}.`,
    // 0.44 (V): the version Marver kept before it, and frames of kept versions it may only read
    ...versionLines(packet),
    `The thread, ${packet.members.some((m) => m.brief.capture) ? 'the capture\'s picks and pictures, ' : ''}and what earlier runs did: ${packetPath(packet.batchId)}`,
    // 0.42: the files attached - the owner's to open, anyone else's context only
    ...packetFilesLines(packet),
    // spec 40 10.14: its laser strokes' pictures (newest first) and its end pictures, at most 8
    ...openFirst(packet),
    // spec 41: a feedback capture's run - its before and after pictures
    ...reviewedPictures(packet),
  ]
  const reply = [
    `Write the reply to a file, one block per request, plain text, about as long as the ask:`,
    ...packet.members.map((m) => `   \`\`\`marver-reply ${m.id}\n   Done - ...\n   \`\`\``),
    `   Need an answer from the owner first? Open the block with \`\`\`marver-reply ${packet.members[0]?.id ?? 'm1'} asks instead.`,
  ]
  // the guardrails a run carries inline (spec 46 Part 2): its frames, the board through Marver, the hand-back
  const edit = none ? 'Edit no frame that exists, only the new frames you make.' : 'Edit only those frames, and the new frames you make.'
  const boards = `Change a board only with npx marver boards place|pin|unpin|archive <board> ...${run} (a new frame: npx marver boards place ${none ? board : '<board>'} <scene/frame> --after <scene/frame>${run}; a new scene${none ? ' or an empty board' : ''}: npx marver boards pin ${none ? board : '<board>'} <scene/frame>${run}), or, asked to free held frames, npx marver boards free <board> [scene]${o.layout ? ' - never --at on a board the canvas lays out (only where your brief says to), never tidy' : ''}. Never a board file.`
  // F4: a run of this same session holds a frame of this one - the lead decides how the two meet
  const ov = o.overlaps ?? []
  const overlapping = ov.length ? `It overlaps your run${ov.length === 1 ? '' : 's'} ${ov.map((x) => `${x.handle} ("${x.title}") on ${x.frames.join(', ')}`).join('; ')}.` : ''
  if (o.agent === 'claude') {
    // the lead (spec 46 D5): a few lines for the session itself - it plans, starts the workers and hands back - then
    // the worker's prompt below the line
    const n = (i: number) => `${one ? i : i - 1}.`
    return [
      `Live Jam run ${handle} from the owner's canvas. You lead it: plan it, start its workers in the background, and hand it back yourself - so you stay free for the next request.`,
      ...(one ? [`1. ${sayNow}`] : []),
      `${n(2)} Plan it by the split rules (${o.rules ? 'the rules below' : RULES_PATH}, 7; the reply by 8): a new scene of three or more frames (a deck, a flow) is always split - write its \`_\` files and name the frames first.`,
      `${n(3)} Start each worker as a background subagent (Agent tool, run_in_background: true). Its prompt: everything below the line - with its own frames and its part of the ask, when you split - plus what this conversation knows that matters for it. Every run, however small: the next request may be on its way, and it waits while you work. ${WORKER_EFFORT_HOW['agent-effort']} Only if you cannot start a background subagent, do the work here by the rules below the line, then hand back as step ${one ? 5 : 4}.`,
      `${n(4)} Run \`npx marver jam next\` again until nothing waits - with 8 workers out, take no new run until one reports - and end your turn.`,
      `${n(5)} When the last worker of this run reports: ${reply[0][0].toLowerCase()}${reply[0].slice(1)}`, ...reply.slice(1),
      `   Then ${jam('done', ' --file <that file>')} - the canvas posts it and frees the frames. Hand back before anything else you are doing.`,
      ...(o.layout ? [CHECK_LINE] : []),
      `Cannot take it: ${jam('release')}. The owner moved it elsewhere: stop every worker of it first, then release it.`,
      `A worker that died or reported nothing: do its part yourself or start another - never release a run whose frames were changed. After a compaction: \`npx marver jam status${as ? ` --as ${as}` : ''}\` lists the runs you still hold and their frames.`,
      ...(overlapping ? [`${overlapping.slice(0, -1)} - a worker of yours may be editing ${ov.length === 1 ? 'it' : 'them'}. Your call, for speed and quality:`,
        'send this run to that worker (SendMessage: do it after, or fold it in now) - you still hand back each run, each handle with its own done; or start a new worker that makes it as a variant in a NEW frame placed beside it. Never two workers on one frame.'] : []),
      '----',
      `You are a worker of Live Jam run ${handle} - the owner's request from their Marver canvas; the session that started you leads it. ${rulesLine}`,
      ...what,
      LOOK_LINE,
      `- ${edit} A \`_\` file the lead wrote is its: use it, never edit it.`,
      `- ${boards}`,
      `- Report to the session that started you as a worker reports (rules, 7). Never run jam say, jam done or jam release, and never take another run.`,
      `${jam('progress')} every few minutes. A command that answers "the owner moved this run elsewhere": stop editing at once and tell the session that started you.`,
      ...(o.conn && !as ? [`A command that answers "this session is not connected": add --as ${o.conn}.`] : []),
      ...rulesText,
    ].join('\n')
  }
  const tool = o.agent === 'codex' ? 'Codex' : o.agent === 'cursor' ? 'Cursor' : ''
  return [
    `Live Jam run ${handle} - the owner's request from the canvas. ${rulesLine}`,
    ...what,
    LOOK_LINE,
    ...(overlapping ? [`${overlapping} Do it after ${ov.length === 1 ? 'that one' : 'those'}, or together with ${ov.length === 1 ? 'it' : 'them'} (answer every handle).`] : []),
    '',
    tool ? `Do it in this session (Marver gives ${tool} runs to it one at a time), then:` : 'Do it in this session, then:',
    ...(one ? [`1. ${sayNow}`] : []),
    `${one ? '2' : '1'}. ${reply[0]}`, ...reply.slice(1),
    `${one ? '3' : '2'}. ${jam('done', ' --file <that file>')} - the canvas posts it and frees the frames.`,
    `A long run: ${jam('progress')} every few minutes. Cannot do it now: ${jam('release')}.`,
    `${edit} ${boards}`,
    ...(o.layout ? [checkLineSelf(as)] : []),
    ...rulesText,
  ].join('\n')
}
