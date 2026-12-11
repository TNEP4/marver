/**
 * `marver boards` - the sidebar as the agent sees it: every folder and board in reading
 * order - sub-folders indented under their parent - from the files (no dev server needed). One
 * call answers "what folders exist, what is in them, what ranks where" before the agent writes `folder` on a board or edits
 * `design/boards/_folders.json`. `--json` gives the tree shape the shell uses.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { NAME } from './name.ts'
import { addFolders, checkBoardsDir, checkRealDirs, boardFields, frameNodes, freeFrames, isRegularFile, listBoardFiles, parseAt, parseBoard, pinFrames, placeFrame, placeFramesAt, putBack, readMembership, readRegistry, runAtRefusal, staying, unpinFrames, EXCLUSIVE_HOLD, type Freed, type Pinned, type PlaceGeo, type Placed, type PlacedAt, type RunHold, type Unpinned, type UnpinOpts, type UnpinRun } from '../server/boards.ts'
import { appendEvents, readLog } from '../server/comments.ts'
import { after as tsAfter } from '../server/comment-actions.ts'
import { offId } from '../server/jam/types.ts'
import { boardNodeKeys } from '../shared/board-geometry.ts'
import { annotateBoards } from '../server/board-status.ts'
import { scanFrames, type Manifest } from '../server/manifest.ts'
import { resolveTargets } from './link.ts'
import { HANDLE, journalBatch, strings } from './boards-layout.ts'
import { ALL_SCENES, buildTree, flatten, folderMap, humanize, isBoardName, type Folder, type TreeItem } from '../shared/board-tree.ts'
import { BOARD_TYPES, FOLDER_MODULES, knownType, readCapability, resolveType, type BoardType } from '../shared/board-types.ts'
import { PHASE_LABEL, STATUS_LABEL } from '../shared/status.ts'
import type { ArchivedScene } from '../server/versions.ts'

export function boardsCommand(root: string, opts: { json?: boolean }): void {
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const { boards, skipped } = listBoardFiles(dir)
  const reg = readRegistry(dir)
  if (reg.state === 'malformed') throw new Error(reg.error)
  const rows = boards.map((b) => ({ name: b.name, ...boardFields(b.json, isBoardName), ...(b.error ? { error: b.error } : {}) }))
  const tree = buildTree(rows, reg.folders)
  // spec 20: each board's resolved type, and its status with the evidence that decided it
  const fm = folderMap(tree)
  const notes = annotateBoards(root, boards, reg.folders, (n) => fm.get(n) ?? null)
  // spec 26: every frame goes on the board it belongs to - the ones on none are listed apart
  const { unplaced } = readMembership(root, scanFrames(root).frames.map((f) => f.id))
  if (opts.json) {
    const out = rows.map((r) => ({ ...r, ...(notes.get(r.name) ?? {}) }))
    const invalid = Object.fromEntries(boards.flatMap((b) => (b.error ? [[b.name, b.error]] : [])))
    console.log(JSON.stringify({ tree, boards: out, landing: flatten(tree)[0] ?? null, unplaced, registry: reg.state === 'ok' ? 'design/boards/_folders.json' : null, ...(Object.keys(invalid).length ? { invalid } : {}) }, null, 2))
    return
  }
  const notOnABoard = () => { if (unplaced.length) console.log(`\nnot on a board (${unplaced.length}): ${unplaced.join(', ')}\n  every frame goes on the board it belongs to: npx ${NAME} boards pin <board> <scene/frame ...>`) }
  if (!tree.length) { console.log('no boards yet - design/boards/ is empty'); notOnABoard(); return }
  const order = (n: string) => { const o = rows.find((r) => r.name === n)?.order; return o === undefined ? '' : `  order ${o}` }
  const title = (t?: string) => (t ? `  "${t}"` : '')
  const desc = (d?: string) => (d ? `  - ${d}` : '')
  const kind = (n: string) => {
    const a = notes.get(n)
    if (!a) return ''
    const st = a.status ? ` · ${STATUS_LABEL[a.status.status]}${a.status.fill ? ` (${PHASE_LABEL[a.status.fill]})` : ''}${a.status.reason ? `: ${a.status.reason}` : ''}` : ''
    return a.type === 'plain' && !st ? '' : `  [${a.type}${st}]`
  }
  const bad = (n: string) => { const e = boards.find((b) => b.name === n)?.error; return e ? `  (invalid JSON: ${e})` : '' }   // #6
  const boardLine = (n: string) => { const r = rows.find((x) => x.name === n); return `${n}${bad(n)}${title(r?.title)}${kind(n)}${order(n)}${desc(r?.description)}` }
  const count = (f: Folder) => {
    const boards = f.items.filter((k) => k.kind === 'board').length, subs = f.items.length - boards
    return `${boards} board${boards === 1 ? '' : 's'}${subs ? `, ${subs} folder${subs === 1 ? '' : 's'}` : ''}`
  }
  const print = (items: TreeItem[], pad: string, parent: string | null) => {
    for (const it of items) {
      if (it.kind === 'board') { console.log(`${pad}${boardLine(it.name)}`); continue }
      const where = parent ? `sub-folder of ${parent}` : 'folder'
      const implied = reg.folders.some((f) => f.name === it.name) ? '' : ', implied by its boards - not in _folders.json'
      console.log(`${pad}${it.name}/${title(it.title)}  (${where}${it.type ? `, ${it.type}` : ''}, ${count(it)}${implied})${desc(it.description)}`)
      print(it.items, `${pad}  `, it.name)
      if (!it.items.length) console.log(`${pad}  (empty)`)
    }
  }
  print(tree, '', null)
  const landing = flatten(tree)[0]
  if (landing) console.log(`\nlanding board: ${landing}`)
  console.log(`registry: ${reg.state === 'ok' ? 'design/boards/_folders.json' : 'none (no empty or ranked folders yet)'}`)
  if (skipped.length) console.log(`skipped (not regular files): ${skipped.join(', ')}`)
  notOnABoard()
  // the listing is where an agent looks: a feature board reading Backlog says why, and what to offer
  const withStatus = [...notes.values()].filter((n) => n.status).length
  if (withStatus && !existsSync(join(root, 'context')))
    console.log(`\nno context/ yet - every feature and project board reads Backlog. Agent: end your reply with the context line in design/AGENTS.md ("Before the method").`)
}

/** `marver boards new <name>` - a board in its type's starting layout (spec 20): a feature's three
 *  phase scenes (spec, lo-fi, hi-fi) as three bands, a start board rendering context/INDEX.md and
 *  context/shipped.md, a deck's title slide. The type is `--type`, else the folder's. Never
 *  overwrites a board, a scene brief or a frame that exists. */
export function boardsNew(root: string, name: string, opts: { type?: string; folder?: string; title?: string; description?: string; capability?: string }): string[] {
  if (!isBoardName(name) || name === ALL_SCENES) throw new Error(`"${name}" is not a board name - lowercase letters, numbers and dashes`)
  const dir = join(root, 'design', 'boards')
  const de = checkBoardsDir(root, dir)
  if (de) throw new Error(de)
  const file = join(dir, `${name}.json`)
  if (existsSync(file)) throw new Error(`design/boards/${name}.json exists - a board is never overwritten`)
  if (opts.type !== undefined && !knownType(opts.type)) throw new Error(`--type ${opts.type}: use ${BOARD_TYPES.join(', ')}`)
  if (opts.folder !== undefined && !isBoardName(opts.folder)) throw new Error(`--folder ${opts.folder} is not a folder name`)
  if (opts.capability !== undefined && !readCapability(opts.capability)) throw new Error(`--capability ${opts.capability} is not a capability slug`)
  const reg = readRegistry(dir)
  if (reg.state === 'malformed') throw new Error(reg.error)
  const folder = opts.folder ? (reg.state === 'ok' ? reg.folders.find((f) => f.name === opts.folder) : undefined) : undefined
  const parent = folder?.parent && reg.state === 'ok' ? reg.folders.find((f) => f.name === folder.parent) : undefined
  const type: BoardType = resolveType(opts.type, folder?.type, parent?.type)
  const label = opts.title ?? humanize(name)
  const created: string[] = []
  // every write lands inside the project, through real directories, and only where nothing is:
  // exclusive creation, so a file another author wrote a moment ago is never truncated
  const put = (rel: string, body: string) => {
    const f = join(root, rel)
    const scene = rel.split('/')[2]
    const bad = checkRealDirs(root, [[join(root, 'design'), 'design'], [join(root, 'design', 'scenes'), 'design/scenes'], [join(root, 'design', 'scenes', scene), `design/scenes/${scene}`]])
    if (bad) throw new Error(bad)
    mkdirSync(join(f, '..'), { recursive: true })
    try { writeFileSync(f, body, { flag: 'wx' }); created.push(rel) }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e }
  }
  const brief = (scene: string, title: string, body: string, phase?: string) =>
    put(`design/scenes/${scene}/_brief.md`, `---\ntitle: ${title}\n${phase ? `phase: ${phase}\n` : ''}---\n${body}\n`)

  let nodes: { frame: string }[] = []
  let layout: unknown = { rows: [] }   // a plain board: Marver lays out what lands on it, with room for notes, and can tidy it
  if (type === 'feature') {
    const cap = opts.capability ?? name
    const [specs, lofi, hifi] = [`${name}-specs`, `${name}-lofi`, name]
    brief(specs, `${label} - spec`, `${label}: what it does, for whom, and its limits - the thinking before the screens. Its contract is context/product/${cap}.md once accepted.`, 'spec')
    brief(lofi, `${label} - lo-fi`, `${label} in throwaway wireframes: structure and copy, no styling.`, 'lofi')
    brief(hifi, label, `${label} in hi-fi, from the product's real components.`, 'hifi')
    layout = { rows: [[specs], { space: 3 }, [lofi], { space: 4 }, [hifi]] }
  } else if (type === 'start') {
    const strip = "(md: string) => md.replace(/^<!--[^\\n]*-->\\n/, '').replace(/^---\\n[\\s\\S]*?\\n---\\n/, '')"
    const frame = (file: string, title: string, src: string, desc: string) => put(`design/scenes/${name}/${file}.tsx`,
      `// Renders ${src} - the file is the truth; this frame only shows it.\nimport { Doc, Md } from '@marver-design/marver/content'\nimport text from '../../../${src}?raw'\n\nexport const meta = { title: '${title}', intent: 'spec', description: '${desc}' }\n\nconst body = ${strip}\n\nexport default () => (\n  <Doc>\n    <Md>{body(text)}</Md>\n  </Doc>\n)\n`)
    brief(name, label, 'The way in: the index and the shipped record, rendered from context/.')
    frame('index', 'The index', 'context/INDEX.md', 'context/INDEX.md, rendered - where every question is answered')
    frame('shipped', 'Shipped', 'context/shipped.md', 'context/shipped.md, rendered - what runs where, with its evidence')
    nodes = [{ frame: `${name}/index` }, { frame: `${name}/shipped` }]
    layout = { rows: [[name]] }
  } else if (type === 'deck') {
    brief(name, label, `${label}: the deck. Read design/instructions/slides.md before the first slide.`)
    put(`design/scenes/${name}/01-title.tsx`, `export const meta = { title: '${label.replace(/'/g, "\\'")}', slide: true }\n\nexport default function Frame() {\n  return (\n    <main style={{ minHeight: '100vh', display: 'grid', placeItems: 'center', padding: 96 }}>\n      <h1 style={{ fontSize: 72, margin: 0 }}>${label.replace(/[<>{}]/g, '')}</h1>\n    </main>\n  )\n}\n`)
    nodes = [{ frame: `${name}/01-title` }]
    layout = { rows: [[name]] }
  }
  const board = {
    version: 1, name, auto: false,
    ...(opts.type ? { type: opts.type } : {}),
    ...(opts.folder ? { folder: opts.folder } : {}),
    ...(opts.title ? { title: opts.title } : {}),
    ...(opts.description ? { description: opts.description } : {}),
    ...(opts.capability ? { capability: opts.capability } : {}),
    nodes,
    layout,
  }
  mkdirSync(dir, { recursive: true })
  try { writeFileSync(file, JSON.stringify(board, null, 2) + '\n', { flag: 'wx' }) }
  catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error(`design/boards/${name}.json exists - a board is never overwritten`); throw e }
  created.unshift(`design/boards/${name}.json (${type}${opts.type ? '' : type === 'plain' ? '' : `, from ${opts.folder}`})`)
  return created
}

/** Live Jam's layout (spec 45 L12) as the board writers read it: the config's viewports and the committed Doc heights
 *  always; while the layout is on (layout-state.ts `layoutOn`), also the geometry context write-time placement reads -
 *  the frames as scanned now (a frame made a moment ago is in it), and the note heights the page measured. Off (or a
 *  config that will not load): no `geo`, and every writer writes as 0.44 did. */
async function writeContext(root: string, manifest: Manifest): Promise<{ viewports: Record<string, { width: number; height: number }>; heights: Record<string, number>; geo?: PlaceGeo }> {
  const { loadConfig } = await import('../server/config.ts')
  const config = await loadConfig(root).catch(() => null)
  const viewports = config?.viewports ?? {}
  const { layoutOn } = await import('../server/layout-state.ts')
  if (!config || !layoutOn(config)) {
    const { readSizes } = await import('../server/sizes.ts')
    return { viewports, heights: readSizes(root) }
  }
  const { geoContext } = await import('../server/board-geometry.ts')
  const geo = geoContext(root, { frames: manifest.frames, scenes: manifest.scenes }, viewports)
  return { viewports, heights: geo.heights, geo }
}

/** Is this a Live Jam run's command: `--run`, or a run's own environment (the daemon spawns each run with MARVER_JAM_RUN). */
const isRun = (opts: { run?: unknown }): boolean => opts.run !== undefined || !!process.env.MARVER_JAM_RUN

/** `marver boards pin <board> <scene/frame | scene ...>` - put frames on a board without hand-editing
 *  its JSON (spec 26, Part 7): appended as nodes, the ones it already shows skipped. With Live Jam's layout on (spec 45)
 *  each new node is written in its place: a new scene in a band of its own, a frame of a listed scene in its recipe,
 *  never over a card. */
export async function boardsPin(root: string, board: string, targets: string[]): Promise<Pinned> {
  if (!targets.length) throw new Error('name the frames: boards pin <board> <scene/frame | scene ...>')
  const manifest = scanFrames(root)
  const live = manifest.frames.map((f) => f.id)
  const frames = resolveTargets(live, targets).all
  return pinFrames(root, board, frames, live, (await writeContext(root, manifest)).geo)
}

/** `--run <handle>` (F1): a Live Jam run's new frames are given to that run first, so no other runner gets them while it
 *  works (the canvas refuses when another run or your chat agent has one). */
async function toRun(root: string, frames: string[], opts: { run?: unknown; as?: unknown }) {
  if (typeof opts.run !== 'string' || !opts.run) throw new Error('name the run: --run <handle> (r-xxxxxxxx.N, from jam next)')
  const { ownConn } = await import('./jam.ts')
  const { request } = await import('../server/jam/transport.ts')
  for (const frame of frames) {
    const r = await request(root, ownConn(root, process.env, typeof opts.as === 'string' ? opts.as : undefined), 'own', { handle: opts.run, frame })
    if (r.ok === false) throw new Error(String(r.error ?? 'the canvas did not give it to that run'))
  }
}

/** `marver boards pin <board> <scene/frame ...> --run <handle>` (F5): pinned as `boards pin` does, each frame given to that
 *  Live Jam run first - how a run that reserves no frame puts what it made on an empty board, where nothing is to place it beside. */
export async function boardsPinRun(root: string, board: string, targets: string[], opts: { run?: unknown; as?: unknown }): Promise<Pinned> {
  if (!targets.length) throw new Error('name the frames: boards pin <board> <scene/frame | scene ...>')
  const manifest = scanFrames(root)
  const live = manifest.frames.map((f) => f.id)
  // read once: the frames given to the run are the ones pinned (Codex's review: a scene read again after the canvas
  // answered pinned a frame made meanwhile, never given to it)
  const frames = resolveTargets(live, targets).all
  await toRun(root, frames, opts)
  return pinFrames(root, board, frames, live, (await writeContext(root, manifest)).geo)
}

/** `marver boards place <board> <scene/frame> --after|--before <scene/frame> [--run <handle>]` (F1): a frame next to
 *  another, the frames after it moved right to make room - what "put this next to slide 01" needs, with no board file
 *  edited by hand. `--run`: a Live Jam run's new frame (a variant) is given to that run first, so no other runner gets it
 *  while it works (the canvas refuses when another run or your chat agent has it). */
export async function boardsPlace(root: string, board: string, targets: string[], opts: { after?: unknown; before?: unknown; at?: unknown; run?: unknown; as?: unknown }): Promise<Placed> {
  const after = typeof opts.after === 'string' ? opts.after : undefined, before = typeof opts.before === 'string' ? opts.before : undefined
  if (targets.length !== 1) throw new Error('name one frame to place: boards place <board> <scene/frame> --after <scene/frame>')
  if (opts.at !== undefined) throw new Error('--at places through boardsPlaceAt')
  if (!!after === !!before) throw new Error('say where: --after <scene/frame>, --before <scene/frame> or --at x,y (one of them)')
  const manifest = scanFrames(root)
  const live = manifest.frames.map((f) => f.id)
  const one = (raw: string) => {
    const r = resolveTargets(live, [raw])
    if (r.exact.length !== 1 || r.all.length !== 1) throw new Error(`"${raw}" is not one frame - name a frame (<scene>/<name>), not a scene`)
    return r.exact[0]
  }
  const frame = one(targets[0]), anchor = one((after ?? before)!)
  if (opts.run !== undefined) await toRun(root, [frame], opts)
  const { viewports, heights, geo } = await writeContext(root, manifest)
  return placeFrame(root, board, frame, after ? 'after' : 'before', anchor, manifest.frames, viewports, heights, geo)
}

/** `marver boards place <board> <scene/frame> --at x,y` and `boards pin <board> <scene/frame ...> --at x,y` (spec 40
 *  10.16): the frame's node with its top-left at that canvas point - what a Target click on the empty canvas copies -
 *  and, for several frames, the next ones to its right with the board's gap. `--at` excludes `--after`/`--before`;
 *  `--run` gives each frame to that Live Jam run first, as for place and pin. The node is user-placed: tidy and the
 *  board's layout keep it there. */
export async function boardsPlaceAt(root: string, board: string, targets: string[], opts: { after?: unknown; before?: unknown; at?: unknown; run?: unknown; as?: unknown }, many: boolean): Promise<PlacedAt> {
  if (opts.after !== undefined || opts.before !== undefined) throw new Error('--at takes the place of --after/--before - name one of them')
  const usage = many ? 'boards pin <board> <scene/frame ...> --at x,y' : 'boards place <board> <scene/frame> --at x,y'
  if (!targets.length || (!many && targets.length !== 1)) throw new Error(`name ${many ? 'the frames' : 'one frame'} to place: ${usage}`)
  const at = parseAt(opts.at)
  const manifest = scanFrames(root)
  const live = manifest.frames.map((f) => f.id)
  let frames: string[]
  if (many) frames = resolveTargets(live, targets).all
  else {
    const r = resolveTargets(live, [targets[0]])
    if (r.exact.length !== 1 || r.all.length !== 1) throw new Error(`"${targets[0]}" is not one frame - name a frame (<scene>/<name>), not a scene`)
    frames = r.exact
  }
  if (!frames.length) throw new Error(`no frame named by ${targets.join(' ')}`)
  const { viewports, heights, geo } = await writeContext(root, manifest)
  // spec 45 L3: a run's --at on a board that lays itself out is refused - asked before the frames are given to the run,
  // and again under the board's lock
  const run = geo && isRun(opts) ? { many } : undefined
  if (run) {
    const file = join(root, 'design', 'boards', `${board}.json`)
    const why = isRegularFile(file) ? runAtRefusal(board, parseBoard(readFileSync(file, 'utf8')).json, frames, at, manifest.frames, viewports, heights, many) : null
    if (why) throw new Error(why)
  }
  if (opts.run !== undefined) await toRun(root, frames, opts)
  return placeFramesAt(root, board, frames, at, manifest.frames, viewports, heights, run)
}

/** `marver boards free <board> [scene]` (spec 45): the frames `--at` held on a board - all, or a scene's - go back to its
 *  layout, each freed scene with a band of its own. What a run does when the owner tags "free the held frames". */
export function boardsFree(root: string, board: string, scene?: string): Freed {
  if (scene !== undefined && !/^[^/\s]+$/.test(scene)) throw new Error(`"${scene}" is not a scene - name one scene, or none for every held frame`)
  return freeFrames(root, board, scene)
}

// ---- spec 46: boards unpin, boards archive ------------------------------------------------------------------------

/** How long a guard under a board lock waits for the daemon's `holds` answer: well under the lock's 10 s takeover. */
const HOLDS_MS = 3_000

/** A spawned run (MARVER_JAM_RUN, no channel to the daemon from its sandbox): the journal and the work holds, read once -
 *  its batch must be working now (not handed back, not taken by a session, this generation), and no frame another
 *  unfinished batch holds or made, or your agent in chat holds. A snapshot, best effort: the board's lock and
 *  compare-and-swap protect the file. What is the run's own, or why not. */
function journalHold(root: string, handle: string, frames: readonly string[]): string | RunHold {
  const over = `run ${handle} is not working now - it is over, or another runner has it: nothing was taken off`
  type B = { batchId?: unknown; members?: { card?: unknown }[]; frames?: unknown; created?: unknown; state?: unknown; results?: unknown; claim?: unknown; posted?: unknown; gen?: unknown; exclusive?: unknown; dropped?: unknown; offer?: unknown }
  const j = journalBatch<B>(root, handle)
  if (!j) return over
  const { batches, me } = j
  // working now: formed, no results yet, run by no session (no claim, not offered to one), not dropped, this generation
  if (!me || me.state !== 'claimed' || me.results !== undefined || me.claim !== undefined || me.offer !== undefined || me.dropped === true
    || (typeof me.gen === 'number' ? me.gen : 0) !== j.gen) return over
  const others = batches.filter((b) => b !== me && b.state === 'claimed' && b.posted !== true)
  if (others.some((b) => b.exclusive === true)) return EXCLUSIVE_HOLD
  let holds: Record<string, unknown> = {}
  try { holds = JSON.parse(readFileSync(join(root, 'design', '.local', 'work-holds.json'), 'utf8')) ?? {} } catch { /* no chat holds */ }
  for (const f of frames) {
    if (others.some((b) => strings(b.frames).includes(f) || strings(b.created).includes(f))) return `another run is working on ${f} - leave it on the board`
    if (typeof holds[f] === 'number' && (holds[f] as number) > Date.now()) return `your agent in chat is working on ${f} - leave it on the board`
  }
  return { batchId: String(me.batchId), threads: strings((me.members ?? []).map((m) => j.cards.find((c) => c.id === m.card)?.thread)) }
}

/** A Live Jam run's guard for `unpin` and `archive` (spec 46), or none: the owner's command. A session's worker (`--run`)
 *  asks the daemon (`holds`: its handle a live claim of this session, no frame another running batch's or your chat
 *  agent's) once early, and again under each board lock that takes frames off. A spawned run (MARVER_JAM_RUN) reads the
 *  journal under the board lock (`journalHold`). */
async function runGuard(root: string, opts: { run?: unknown; as?: unknown }, frames: readonly string[]): Promise<UnpinRun | undefined> {
  if (opts.run !== undefined) {
    if (typeof opts.run !== 'string' || !HANDLE.test(opts.run)) throw new Error('name the run: --run <handle> (r-xxxxxxxx.N, from jam next)')
    const { ownConn } = await import('./jam.ts')
    const { request } = await import('../server/jam/transport.ts')
    const conn = ownConn(root, process.env, typeof opts.as === 'string' ? opts.as : undefined), handle = opts.run
    const holds = async (fs: readonly string[], ms?: number): Promise<string | RunHold> => {
      const r = await request(root, conn, 'holds', { handle, frames: [...fs] }, ms)
      return r.ok === false ? String(r.error ?? 'the canvas refused it') : { batchId: String(r.batchId), threads: strings(r.threads) }
    }
    // asked once early (a refusal before any lock), and again under each board lock, answered within a few seconds -
    // well under the lock's takeover time; no answer by then, nothing is taken off
    const early = await holds(frames)
    if (typeof early === 'string') throw new Error(early)
    return { check: (fs) => holds(fs, HOLDS_MS).catch(() => 'the canvas did not answer in time - nothing was taken off; run the command again') }
  }
  const handle = process.env.MARVER_JAM_RUN
  if (!handle) return undefined
  return { check: (fs) => journalHold(root, handle, fs) }
}

/** A board as its file says now, read without the lock (the lock-held read decides); null when there is none. */
const boardNow = (root: string, board: string): unknown => {
  const file = join(root, 'design', 'boards', `${board}.json`)
  return isBoardName(board) && isRegularFile(file) ? parseBoard(readFileSync(file, 'utf8')).json : null
}

/** The put-back commands as printed: each alone on its line, to copy and run; then, once, what they do not restore. */
export function putBackText(lines: readonly string[]): string[] {
  if (!lines.length) return []
  return ['  put back:', ...lines.map((l) => `    ${l}`),
    ...(lines.some((l) => / --(after|before) /.test(l)) ? ['  a frame put back opens its own room; the frames after it move right - Tidy (U) closes it up'] : []),
    ...(lines.some((l) => !/ --(after|before|at) /.test(l)) ? ['  a frame pinned with no place comes back at the end - drag it or tidy'] : [])]
}

/** What follows the board's write, for both verbs: the put-back commands, and where a run's own request went. */
interface After { putBack: string[]; moved?: string }

/** Both verbs' options for `unpinFrames`, and what its `off` fills in. A run's own request thread on a frame that left
 *  goes to one that stays, so the owner sees the reply there (spec 46 D4): the neighbour that frame's put-back line
 *  names, else the first in reading order. The board is written by then: a move that fails is said, never thrown. */
async function takingOff(root: string, manifest: Manifest, run: UnpinRun | undefined): Promise<{ o: UnpinOpts; after: After }> {
  const { viewports, heights } = await writeContext(root, manifest)
  const { marverAuthor } = await import('./comments.ts')
  const byId = new Map(manifest.frames.map((f) => [f.id, f]))
  const live = (f: string) => byId.has(f)
  const after: After = { putBack: [] }
  const off = ({ board, was, json, removed, own }: Unpinned) => {
    const { lines, beside } = putBack(board, was, json, removed, manifest.frames, viewports, heights)
    after.putBack = lines
    if (!own) return
    const dir = join(root, 'design', 'comments'), first = staying(json, removed, live)[0]
    const keys = boardNodeKeys(board, frameNodes(json)), on = frameNodes(json).map((n) => n.frame)
    for (const t of own.threads) {
      let to = t.frame
      while (removed.includes(to)) to = beside.get(to) ?? first
      try {
        appendEvents(dir, board, [{ id: `${offId(own.batchId)}${randomUUID()}`, ts: tsAfter(readLog(dir, board), t.id, Date.now()), type: 'reanchor', commentId: t.id, board, frame: to, nodeKey: keys[on.indexOf(to)], ...marverAuthor(root) }])
        after.moved = `this run's request is on ${to} now - the owner reads the reply there`
      } catch (e) { after.moved = `this run's request could not be moved to ${to} (${(e as Error).message}) - the board is changed all the same` }
    }
  }
  return { o: { ...(run ? { run } : {}), groupOf: (f) => byId.get(f)?.variantGroup, live, off }, after }
}

export interface UnpinReport extends After { board: string; removed: string[]; unplaced: string[] }

/** `marver boards unpin <board> <scene/frame | scene ...> [--run <handle>]` (spec 46 D3): frames off a board - their
 *  nodes and their names in its recipe - and never their files. A scene names its frames on that board. Refused, nothing
 *  written: a frame not on it, a device view, an auto board, a frame with an open thread there (D4, but a run's own
 *  request, which moves to a frame that stays); for a Live Jam run, an archive board, a frame another run or your chat agent has, a run not working now. */
export async function boardsUnpin(root: string, board: string, targets: string[], opts: { run?: unknown; as?: unknown } = {}): Promise<UnpinReport> {
  if (!targets.length) throw new Error('name the frames: boards unpin <board> <scene/frame | scene ...>')
  const manifest = scanFrames(root)
  const live = manifest.frames.map((f) => f.id)
  // each target on the board as read under its lock: a frame, or a scene's frames there - one with none there is named
  // as it is, so the board's own refusal (auto, device view) comes first, then "not on"
  const pick = (b: unknown): string[] => {
    const on = frameNodes(b).map((n) => n.frame), known = [...new Set([...live, ...on])]
    return [...new Set(targets.flatMap((t) => {
      const r = resolveTargets(known, [t])
      const fs = r.exact.length ? r.exact : r.all.filter((f) => on.includes(f))
      return fs.length ? fs : [t]
    }))]
  }
  const run = await runGuard(root, opts, pick(boardNow(root, board)))
  const { o, after } = await takingOff(root, manifest, run)
  const r = await unpinFrames(root, board, pick, o)
  return { board, removed: r.removed, unplaced: readMembership(root, r.removed.filter((f) => live.includes(f))).unplaced, ...after }
}

/** `marver boards archive <board> <scene ...> [--run <handle>]` (spec 46 D3): each whole scene moved from a live board to
 *  its archive board as a band of its own (server/versions.ts `archiveScenes`); files never move. */
export async function boardsArchive(root: string, board: string, scenes: string[], opts: { run?: unknown; as?: unknown } = {}): Promise<After & { archived: ArchivedScene[] }> {
  if (!scenes.length) throw new Error('name the scenes: boards archive <board> <scene ...>')
  const names = scenes.map((s) => s.replace(/^design\/scenes\//, '').replace(/\/+$/, ''))
  const manifest = scanFrames(root)
  const run = await runGuard(root, opts, frameNodes(boardNow(root, board)).map((n) => n.frame).filter((f) => names.includes(f.split('/')[0])))
  const { o, after } = await takingOff(root, manifest, run)
  const { archiveScenes } = await import('../server/versions.ts')
  return { archived: await archiveScenes(root, board, names, o), ...after }
}

/** `marver folders add <module...>` - the shared sidebar's typed folders (spec 20): start, features,
 *  surfaces, projects, feedback, context, decks, archive. Appended; never renames or moves one. */
export function foldersAdd(root: string, modules: string[]): { added: string[]; existing: string[] } {
  const unknown = modules.filter((m) => !FOLDER_MODULES[m])
  if (unknown.length) throw new Error(`unknown folder module: ${unknown.join(', ')} - use ${Object.keys(FOLDER_MODULES).join(', ')}`)
  if (!modules.length) throw new Error(`name a module: ${Object.keys(FOLDER_MODULES).join(', ')} (e.g. \`npx ${NAME} folders add decks\`)`)
  return addFolders(root, modules.map((m) => FOLDER_MODULES[m]))
}
