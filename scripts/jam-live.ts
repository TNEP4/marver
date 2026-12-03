/**
 * Live Jam agent check - the REAL daemon loop spawning the REAL agent CLI, end to end.
 *
 *   node scripts/jam-live.ts <claude|codex|cursor|droid|opencode|grok|pi> [jobs]
 *
 * Builds a throwaway workspace, plants an owner-ledgered @marver mention asking for one
 * edit to the frame it sits on (0.26: a job edits only the frames it reserves), runs the
 * daemon until it replies, then verifies: the edit landed, the reply posted with the right
 * harness, and prints what the agent said. Needs the CLI installed
 * AND logged in - this spends real tokens, which is the point: it proves the whole path
 * (spawn, jail, stream parse, reply) against the live tool, not a fixture.
 *
 * `jobs` > 1 plants that many mentions on DIFFERENT frames at once - the concurrency
 * proof: N parallel instances of the same CLI must all edit their own file and reply
 * (CLIs can fight over local locks/session state in ways a single run never shows).
 *
 *   node scripts/jam-live.ts <agent> feedback
 *
 * Spec 41's feedback on a run: a first run (a stand-in agent, no tokens) is reviewed with a RED before picture and a
 * BLUE after picture of its frame; a capture made on that review is confirmed and the REAL agent runs it, asked what
 * colour the frame was before and after. It passes when its reply names both colours - it opened the reviewed run's
 * pictures from the packet.
 *
 *   node scripts/jam-live.ts <agent> files
 *
 * 0.42's files (spec 41 section 6, "Agents"): a GREEN PNG stored through the local store and attached to a capture's
 * note, and a .md holding a secret word attached to an owner's @marver reply on that capture's thread. It passes when the
 * agent's reply names the colour and the word - it opened both files by their packet paths.
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { appendEvents, readLog, replay, type CommentEvent } from '../src/server/comments.ts'
import { createJam } from '../src/server/jam/daemon.ts'
import { adapters } from '../src/server/jam/adapter/index.ts'
import { claudeAdapter } from '../src/server/jam/adapter/claude.ts'
import { addPicture } from '../src/server/jam/capture.ts'
import { record } from '../src/server/jam/ledger.ts'
import type { CaptureRecord, JamAdapter } from '../src/server/jam/types.ts'
import type { JamConfig } from '../src/server/config.ts'

const which = process.argv[2] as keyof typeof adapters
if (!which || !adapters[which]) {
  console.error(`usage: node scripts/jam-live.ts <${Object.keys(adapters).join('|')}>`)
  process.exit(2)
}

const feedback = process.argv[3] === 'feedback'
const files = process.argv[3] === 'files'
const jobs = feedback || files ? 1 : Math.max(1, Math.min(16, Number(process.argv[3]) || 1))
const SECRET = 'PELICAN'

const root = mkdtempSync(join(tmpdir(), 'mv-jam-live-'))
const dir = join(root, 'design', 'comments')
mkdirSync(join(root, 'design', '.local'), { recursive: true })
writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ name: 'Live check', email: 'live@local' }))

const cfg: JamConfig = { agent: which, concurrency: 6, subagents: false, proactive: false, chime: true, capture: 'confirm', loc: true, names: true, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
let feedbackCapture = ''
if (feedback) await feedbackRun()
let filesThread = ''
const jam = createJam(root, cfg, adapters[which], (m) => console.log(' ', m.trim()))

const frameFile = (i: number) => join(root, 'design', 'scenes', 'demo', `hero-${i}.tsx`)
mkdirSync(join(root, 'design', 'scenes', 'demo'), { recursive: true })
for (let i = 0; i < jobs; i++) {
  writeFileSync(frameFile(i), 'export default function Hero() {\n  return <h1>Welcome to the demo</h1>\n}\n')
  if (feedback || files) continue
  const id = randomUUID()
  const ev: CommentEvent = {
    id, ts: Date.now(), type: 'create', commentId: id, frame: `demo/hero-${i}`, nodeKey: `demo/hero-${i}`,
    author: { email: 'live@local', name: 'Live check' },
    body: `Hey @marver: change this frame's headline to exactly "Design is live", then reply confirming.`,
  }
  appendEvents(dir, 'home', [ev])
  record(root, 'home', id)
}

if (files) await filesRun()
console.log(`jam-live: spawning ${which} x${jobs} in ${root} (this runs the real CLI and spends tokens)`)
await jam.tick()
jam.stop()

// (feedback: the real agent's replies only, in the feedback capture's thread - not the stand-in's)
const replies = replay(readLog(dir, 'home')).filter((t) => (!feedback || t.id === `cap-${feedbackCapture}`) && (!files || t.id === filesThread)).flatMap((t) => t.replies.filter((r) => r.agent))
const edits = Array.from({ length: jobs }, (_, i) => feedback || files || readFileSync(frameFile(i), 'utf8').includes('Design is live'))
const edited = edits.every(Boolean)
const finals = replies.filter((r) => !/^jam-e\d+-/.test(r.id ?? ''))   // early acks have jam-e<attempt>- ids
for (const r of replies) console.log(`  reply [${r.agentMeta?.harness}${r.agentMeta?.model ? '/' + r.agentMeta.model : ''}] ${(r.body ?? '').slice(0, 160)}`)
const said = finals.map((r) => r.body ?? '').join('\n')
const ok = files
  ? /\bgreen\b/i.test(said) && new RegExp(SECRET, 'i').test(said) && replies.every((r) => r.agentMeta?.harness === which)
  : feedback
  ? /\bred\b/i.test(said) && /\bblue\b/i.test(said) && replies.every((r) => r.agentMeta?.harness === which)
  : edited && finals.length >= jobs && replies.every((r) => r.agentMeta?.harness === which)
if (feedback) {
  const packet = readdirSync(join(root, 'design', '.local', 'jam', 'packets')).map((f) => JSON.parse(readFileSync(join(root, 'design', '.local', 'jam', 'packets', f), 'utf8'))).find((p) => p.members?.some((m: { card: string }) => m.card === feedbackCapture))
  const pics = packet?.members.flatMap((m: { pictures?: { file: string; kind?: string; reviewed?: boolean }[] }) => m.pictures ?? []).filter((x: { reviewed?: boolean }) => x.reviewed) ?? []
  console.log(`  the packet's reviewed pictures: ${pics.map((x: { file: string; kind?: string }) => `${x.kind} ${x.file}`).join('; ') || 'none'}`)
}

if (files) {
  const packets = readdirSync(join(root, 'design', '.local', 'jam', 'packets')).map((f) => JSON.parse(readFileSync(join(root, 'design', '.local', 'jam', 'packets', f), 'utf8')))
  const listed = packets.flatMap((p) => p.members.flatMap((m: { files?: { path: string; name: string; from: string; owner: boolean }[] }) => m.files ?? []))
  console.log(`  the packet's files: ${listed.map((x: { path: string; name: string; from: string; owner: boolean }) => `${x.name} (${x.from}, ${x.owner ? 'owner' : 'other'}) ${x.path}`).join('; ') || 'none'}`)
}

if (ok) {
  console.log(`JAM-LIVE PASS (${which}${jobs > 1 ? ` x${jobs} parallel` : ''})`)
  rmSync(root, { recursive: true, force: true })
} else {
  console.log(`JAM-LIVE FAIL (${which}): edits=${edits.map(Number).join('')} finals=${finals.length}/${jobs}`)
  const logs = join(root, 'design', '.local', 'jam-logs')
  try { for (const f of readdirSync(logs)) console.log(`  raw agent output: ${join(logs, f)}`) } catch { /* none written */ }
  console.log(`  workspace kept for inspection: ${root}`)
  process.exit(1)
}

/**
 * 0.42: a GREEN PNG on a capture's note and a .md with a secret word on an owner's @marver reply in its thread - both
 * stored through the local store (package S's `storeFile`) on the board, so the packet lists them, checked.
 */
async function filesRun() {
  const { localStore, storeFile } = await import('../src/server/files.ts')
  const src = join(root, 'attach')
  mkdirSync(src, { recursive: true })
  writeFileSync(join(src, 'swatch.png'), solidPng([30, 180, 60]))
  writeFileSync(join(src, 'brief.md'), `# Brief\n\nThe secret word for this check is ${SECRET}.\n`)
  let png, md
  try {
    png = await storeFile(localStore(root), 'home', join(src, 'swatch.png'), 'swatch.png')
    md = await storeFile(localStore(root), 'home', join(src, 'brief.md'), 'brief.md')
  } catch (e) { console.log(`JAM-LIVE FAIL (${which}): the local store refused the files (${(e as Error).message}) - it needs package S`); process.exit(1) }
  const r: CaptureRecord = {
    format: 'marver.jam.capture', v: 1, id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    context: { canvas: 'jam-live', board: 'home', review: true }, view: { board: 'home', frames: ['demo/hero-0'], theme: 'light' },
    timeline: [{ at: 1_000, event: 'view', view: { frames: ['demo/hero-0'] } }, { at: 2_000, event: 'note', text: 'this is the colour I mean', files: [png] }],
    pictures: [],
  }
  const a = await jam.capture(r)
  const note = (a.card ? JSON.parse(readFileSync(join(root, 'design', '.local', 'jam', 'captures', `${r.id}.json`), 'utf8')) as CaptureRecord : r).timeline.find((x) => x.event === 'note') as { files?: unknown[] } | undefined
  if (!a.ok || !note?.files?.length) { console.log(`JAM-LIVE FAIL (${which}): the capture's note did not keep its file (${a.error ?? 'dropped'})`); process.exit(1) }
  // kept, not sent: its thread exists, and the tag in it is the ask (the capture is its context)
  const k = await jam.act(r.id, a.card!.rev, 'keep')
  if (!k.ok) { console.log(`JAM-LIVE FAIL (${which}): the capture was not kept: ${k.error}`); process.exit(1) }
  filesThread = `cap-${r.id}`
  const id = randomUUID()
  appendEvents(dir, 'home', [{ id, ts: Date.now(), type: 'reply', commentId: randomUUID(), parentId: filesThread, board: 'home', author: { email: 'live@local', name: 'Live check' }, files: [md],
    body: '@marver Open the files attached here: the picture on my capture\'s note and brief.md. In one line, tell me the colour of the picture and the secret word in brief.md. Change nothing.' }])
  record(root, 'home', id)
  console.log(`jam-live: ${png.name} on the capture's note, ${md.name} on the reply - stored under design/.local/files/home`)
}

/** A solid 64 x 40 PNG of one colour (8-bit RGB), written whole with no library. */
function solidPng(rgb: [number, number, number]): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]) }
  const w = 64, h = 40
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const row = Buffer.concat([Buffer.from([0]), Buffer.from(Array.from({ length: w }, () => rgb).flat())])
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))])
}

/**
 * Spec 41: the run being reviewed, made with a stand-in agent (no tokens) and pictured RED before and BLUE after; then
 * a capture made on that review, confirmed - the real agent below runs it, with the reviewed run's pictures in its packet.
 */
async function feedbackRun() {
  const shots = join(root, 'design', '.local', 'shots')
  mkdirSync(shots, { recursive: true })
  writeFileSync(join(shots, 'red.png'), solidPng([220, 30, 30]))
  writeFileSync(join(shots, 'blue.png'), solidPng([30, 60, 220]))
  const taken = new Map<string, number>()
  const standIn: JamAdapter = {
    name: 'claude', supportsSubagents: true,
    spawnArgs() { return { cmd: process.execPath, args: ['-e', `process.stdout.write(JSON.stringify({result:'Done: the hero background is now the new colour.'}))`] } },
    parse: claudeAdapter.parse,
  }
  const first = createJam(root, { ...cfg, names: false }, standIn, () => {}, {
    shoot: async (frame, _theme, entry) => { const n = taken.get(frame) ?? 0; taken.set(frame, n + 1); return addPicture(root, join('design', '.local', 'shots', n === 0 ? 'red.png' : 'blue.png'), { frame, ...entry }) },
  })
  const capture = (words: string, reviewing?: { card: string; batch: string; rev: number }): CaptureRecord => ({
    format: 'marver.jam.capture', v: 1, id: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    context: { canvas: 'jam-live', board: 'home', ...(reviewing ? { reviewing } : {}) },
    view: { board: 'home', frames: ['demo/hero-0'], theme: 'light' },
    timeline: [{ at: 1_000, event: 'view', view: { frames: ['demo/hero-0'] } }, { at: 2_000, event: 'words', text: words }],
    pictures: [],
  })
  const r = capture('change the hero background colour')
  const a = await first.capture(r)
  await first.act(r.id, a.card!.rev, 'confirm')
  await first.tick()
  first.stop()
  const reviewed = first.snapshot().cards.find((c) => c.id === r.id)
  const batch = first.snapshot().batches.find((b) => b.batchId === reviewed?.batch)
  if (reviewed?.state !== 'review' || !batch?.shots?.some((x) => x.before && x.after && !x.same)) { console.log(`JAM-LIVE FAIL (${which}): the run to review did not reach review with a before and an after (${reviewed?.state})`); process.exit(1) }
  console.log(`jam-live: the run to review is ready (${r.id}), pictured red before, blue after`)
  // the feedback capture, as Give feedback records it - confirmed, so the real agent's job is waiting
  const second = createJam(root, { ...cfg, names: false }, adapters[which], () => {})
  const f = capture('Look at the run I was reviewing, before and after it. In one line, tell me what colour the hero frame was in its BEFORE picture and in its AFTER picture. Change nothing.', { card: reviewed.id, batch: reviewed.batch!, rev: reviewed.rev })
  const fa = await second.capture(f)
  const ok = await second.act(f.id, fa.card!.rev, 'confirm')
  second.stop()
  if (!ok.ok) { console.log(`JAM-LIVE FAIL (${which}): the feedback capture was not queued: ${ok.error}`); process.exit(1) }
  feedbackCapture = f.id
}
