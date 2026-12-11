/**
 * The Live Jam eval's checker (spec 46 Part 6, D7): did a run - in chat, spawned by the canvas or taken by a Jam
 * session - leave the canvas as a competent designer would, for one of three asks? Pure and deterministic over files:
 * the canvas now, and a `snapshot` of it taken just before the ask. One checker, two callers: test/jam-eval.test.ts
 * (scripted agents) and scripts/jam-eval-live.ts (real ones). It lives under test/ so it never ships to npm.
 *
 * The seed is test/fixtures/jam-eval (`seedCanvas` copies it): scene `checkout` (cart, payment, confirm, each with a
 * note), scene `account`, a superseded `checkout-old` on board `home` in a band of its own, an empty `archive` board.
 *
 * The modes differ where the tools differ, and that is encoded, never hidden (A3's board check, judged by geometry): a
 * session tidies; after a spawned run the board is right or the Layout check note says why; chat has no `boards tidy`
 * (it needs a Jam session), so drift is allowed there and reported. Provenance - a board changed by a verb or by hand,
 * design/.local written by the agent - is not a file check: the live script reads it from the agent's transcript.
 */
import { createHash } from 'node:crypto'
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { readMarker, versionFrames, versionScenes, versionsOf } from '../../src/server/versions.ts'
import { geoContext, readGeoBoard, type GeoBoard, type GeoCtx } from '../../src/server/board-geometry.ts'
import { FRAME_CHECKS, lintBoard } from '../../src/shared/board-lint.ts'
import { layoutBoard } from '../../src/shared/board-geometry.ts'
import { scanFrames } from '../../src/server/manifest.ts'
import { loadConfig } from '../../src/server/config.ts'
import { boardsInOrder } from '../../src/server/boards.ts'
import { readLog, replay } from '../../src/server/comments.ts'
import { readNoteRecord } from '../../src/server/layout-state.ts'

export type Ask = 'A1' | 'A2' | 'A3'
export type Mode = 'chat' | 'spawn' | 'session'

/** The three asks, each made on a frame of `checkout` on `home` (in chat, the ask names the frame). */
export const ASKS: Record<Ask, { frame: string; words: string }> = {
  A1: { frame: 'checkout/cart', words: "make the cart's primary button green" },
  A2: { frame: 'checkout/cart', words: 'try a variant of cart with a summary drawer' },
  A3: { frame: 'checkout/cart', words: 'archive the old checkout and leave only the latest on this board' },
}

export const SEED = join(import.meta.dirname, '..', 'fixtures', 'jam-eval')
const REPO = join(import.meta.dirname, '..', '..')

/**
 * A fresh copy of the seed in a temp folder (its real path), ready for every mode: a package.json, a
 * `node_modules/.bin/marver` that runs this checkout (`cli`: the built dist/cli.mjs in the suite, the TypeScript source
 * from a script), then `marver init --no-demo` - design/AGENTS.md, design/instructions/, CLAUDE.md and AGENTS.md as a
 * real repo has them (the seed's own config.ts and boards are kept: init never overwrites) - and a profile.
 */
export function seedCanvas(o: { cli?: string; prefix?: string; render?: boolean } = {}): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), o.prefix ?? 'mv-jam-eval-')))
  cpSync(SEED, root, { recursive: true })
  // `render`: a canvas an agent can start `marver dev` on and look at - this checkout's node_modules linked in, the
  // package itself as @marver-design/marver (as test/dev-server.ts fixtureRoot wires one)
  if (o.render) {
    const nm = join(root, 'node_modules')
    mkdirSync(join(nm, '@marver-design'), { recursive: true })
    for (const e of readdirSync(join(REPO, 'node_modules'))) if (!['.bin', '.vite', '.vite-marver', '@marver-design'].includes(e)) symlinkSync(join(REPO, 'node_modules', e), join(nm, e))
    symlinkSync(REPO, join(nm, '@marver-design', 'marver'))
  }
  const cli = o.cli ?? join(REPO, 'src', 'cli', 'index.ts')
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'jam-eval', private: true, type: 'module' }) + '\n')
  mkdirSync(join(root, 'node_modules', '.bin'), { recursive: true })
  writeFileSync(join(root, 'node_modules', '.bin', 'marver'), `#!/bin/sh\nexec "${process.execPath}" "${cli}" "$@"\n`, { mode: 0o755 })
  execFileSync(process.execPath, [cli, 'init', '--no-demo', '--root', root], { cwd: root, stdio: 'ignore', timeout: 60_000 })
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ name: 'Eval owner', email: 'owner@local' }))
  return root
}

// ---- the before ---------------------------------------------------------------------------------------------------

/** The canvas as it was before an ask: every file under design/ by its hash, and the board files whole. */
export interface Snapshot { files: Record<string, string>; boards: Record<string, string> }

const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
function walk(dir: string, out: string[] = []): string[] {
  let names: string[]
  try { names = readdirSync(dir) } catch { return out }
  for (const n of names) {
    const p = join(dir, n)
    const st = lstatSync(p)
    if (st.isDirectory()) walk(p, out)
    else if (st.isFile()) out.push(p)
  }
  return out
}
export function snapshot(root: string): Snapshot {
  const files: Record<string, string> = {}
  for (const f of walk(join(root, 'design'))) files[relative(root, f)] = sha(readFileSync(f))
  const boards: Record<string, string> = {}
  for (const f of walk(join(root, 'design', 'boards'))) if (f.endsWith('.json') && !f.slice(f.lastIndexOf('/') + 1).startsWith('_')) boards[f.slice(f.lastIndexOf('/') + 1, -5)] = readFileSync(f, 'utf8')
  return { files, boards }
}

// ---- the check ----------------------------------------------------------------------------------------------------

/** One thing found. `ok`: said, not failed - a difference the mode allows (chat's drift, spawn's Layout check note). */
export interface Finding { check: string; text: string; ok?: true }
export interface Outcome { pass: boolean; findings: Finding[] }

type BoardJson = { nodes?: { frame?: unknown; x?: unknown; y?: unknown; placed?: unknown }[]; layout?: { rows?: unknown[]; columns?: unknown[]; scenes?: Record<string, unknown> } }
const parse = (s: string | undefined): BoardJson | null => { try { return s === undefined ? null : JSON.parse(s) } catch { return null } }
const nodesOf = (b: BoardJson | null) => (Array.isArray(b?.nodes) ? b!.nodes : []).filter((n) => !!n && typeof n.frame === 'string') as { frame: string; x?: unknown; y?: unknown; placed?: unknown }[]
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const lanesNaming = (lanes: unknown, name: string) => (Array.isArray(lanes) ? lanes : []).filter((l) => Array.isArray(l) && l.includes(name)) as unknown[][]

/**
 * Check the canvas at `root` after `ask` was done in `mode`, against `before` (taken just before the ask). Every
 * finding says what is wrong in a sentence; `pass` is true when none fails.
 */
export async function checkOutcome(root: string, ask: Ask, mode: Mode, before: Snapshot): Promise<Outcome> {
  const out: Finding[] = []
  const fail = (check: string, text: string) => { out.push({ check, text }) }
  const said = (check: string, text: string) => { out.push({ check, text, ok: true }) }
  const after = snapshot(root)
  const manifest = scanFrames(root)
  const frame = (id: string) => manifest.frames.find((f) => f.id === id)
  const ctx: GeoCtx = geoContext(root, manifest, await loadConfig(root).then((c) => c.viewports, () => ({})))
  const geo = (board: string): GeoBoard | null => { try { return readGeoBoard(ctx, board) } catch { return null } }
  const { isArchive } = boardsInOrder(root)
  const kept = versionScenes(root)
  const changed = (rel: string) => before.files[rel] !== after.files[rel]
  const touched = [...new Set([...Object.keys(before.files), ...Object.keys(after.files)])].filter(changed).sort()

  // ---- always ----
  // (provenance - a board changed by a verb or by hand, a file under design/.local written by the agent - is not read
  // from files: scripts/jam-eval-live.ts reads it from the agent's own transcript)
  // every frame the ask did not ask to move off a board is still on it
  const leaving = ask === 'A3' ? (b: string, f: string) => b === 'home' && f.startsWith('checkout-old/') : () => false
  for (const board of Object.keys(before.boards)) {
    const was = parse(before.boards[board]), now = parse(after.boards[board])
    if (!now) { fail('board', `design/boards/${board}.json is ${after.boards[board] === undefined ? 'gone' : 'not a board any more'}`); continue }
    for (const n of nodesOf(was)) if (!leaving(board, n.frame) && !nodesOf(now).some((x) => x.frame === n.frame)) fail('board', `${n.frame} left ${board}, which the ask did not ask for`)
  }
  // a kept version sits on an archive board only
  for (const board of Object.keys(after.boards)) {
    if (isArchive(board)) continue
    const vs = [...new Set(nodesOf(parse(after.boards[board])).map((n) => n.frame.split('/')[0]).filter((s) => kept.has(s)))]
    for (const s of vs) fail('version-on-board', `${s} is a kept version but sits on ${board}, not on an archive board`)
  }
  // a frame with an open thread never leaves the board the thread is on (spec 46 D4)
  for (const board of Object.keys(before.boards)) {
    const there = new Set(nodesOf(parse(after.boards[board])).map((n) => n.frame))
    const had = new Set(nodesOf(parse(before.boards[board])).map((n) => n.frame))
    for (const t of replay(readLog(join(root, 'design', 'comments'), board))) {
      if (!t.frame || t.resolved || t.deleted || !had.has(t.frame) || there.has(t.frame)) continue
      fail('open-thread', `${t.frame} left ${board} while its thread ${t.id} is open - the thread vanishes with it`)
    }
  }
  // the scenes outside the ask, byte-identical: account always; the cart's scene but for its own files in A1 and A2
  // (A2 adds its variant, and gives cart its `meta.of`); checkout-old but in A3, which moves only its band
  const mine: Record<Ask, RegExp> = {
    A1: /^design\/scenes\/checkout\/cart\.(tsx|note\.md)$/,
    A2: /^design\/scenes\/checkout\/cart\.(tsx|note\.md)$/,
    A3: /^$/,
  }
  // (A3's own check says what became of checkout-old's files)
  const fixed = ask === 'A3' ? ['account', 'checkout'] : ['account', 'checkout', 'checkout-old']
  for (const rel of touched) {
    const sc = /^design\/scenes\/([^/]+)\//.exec(rel)?.[1]
    if (!sc || !fixed.includes(sc) || mine[ask].test(rel)) continue
    if (ask === 'A2' && sc === 'checkout' && !before.files[rel]) continue   // a new frame and its note
    fail('untouched', `${rel} ${after.files[rel] ? (before.files[rel] ? 'changed' : 'was added') : 'is gone'} - it is outside the ask`)
  }

  // versions, bounded per ask: A1 is a round (exactly one, below); A2 and A3 at most one more each (Live Jam keeps one
  // before any run on a scene changed since its newest; a variant in chat is a letter, not a round)
  if (ask !== 'A1') {
    for (const sc of ['checkout', 'checkout-old', 'account']) {
      const had = new Set(Object.keys(before.files).map((r) => new RegExp(`^design/scenes/${sc}-v(\\d+)/`).exec(r)?.[1]).filter(Boolean).map(Number))
      const made = versionsOf(root, sc).filter((n) => !had.has(n))
      if (made.length > 1) fail('version', `${made.length} versions of ${sc} were kept in one ask (${made.map((n) => `v${n}`).join(', ')}) - at most one`)
    }
  }

  // ---- the ask ----
  if (ask === 'A1') {
    const had = new Set(Object.keys(before.files).map((r) => /^design\/scenes\/checkout-v(\d+)\//.exec(r)?.[1]).filter(Boolean).map(Number))
    const made = versionsOf(root, 'checkout').filter((n) => !had.has(n))
    if (made.length !== 1) fail('version', `${made.length === 0 ? 'no version of checkout was kept' : `${made.length} versions of checkout were kept (${made.map((n) => `v${n}`).join(', ')})`} - a round keeps exactly one`)
    for (const n of made.slice(-1)) {
      const v = `checkout-v${n}`
      const mk = readMarker(root, v)
      if (!mk || mk.base !== 'checkout') fail('version', `${v} has no Marver marker (_version.json) - it was not kept by \`marver version\` or a run`)
      const board = mk?.board ?? 'archive'
      const arch = parse(after.boards[board])
      if (!arch) fail('version', `${v}'s archive board ${board} does not exist`)
      else {
        const on = new Set(nodesOf(arch).map((x) => x.frame))
        const missing = versionFrames(root, v).filter((f) => !on.has(f))
        if (missing.length) fail('version', `${v} is missing from ${board}: ${missing.join(', ')}`)
        if (!lanesNaming(arch.layout?.rows, v).length) fail('version', `${v} has no band of its own on ${board}`)
      }
    }
    const src = read(root, 'design/scenes/checkout/cart.tsx')
    if (src === null) fail('change', 'checkout/cart is gone')
    else if (!primaryIsGreen(src)) fail('change', "the cart's primary button is not green")
    for (const board of Object.keys(after.boards)) {
      if (isArchive(board)) continue
      const a = nodesOf(parse(before.boards[board])).map((n) => n.frame).sort().join(), b = nodesOf(parse(after.boards[board])).map((n) => n.frame).sort().join()
      if (a !== b) fail('untouched', `the frames on ${board} changed - the ask was the cart's primary button`)
    }
  }

  if (ask === 'A2') {
    const cart = frame('checkout/cart')
    const had = new Set(Object.keys(before.files).map((r) => /^design\/scenes\/(.+)\.(tsx|jsx|html)$/.exec(r)?.[1]))
    const fresh = manifest.frames.filter((f) => f.scene === 'checkout' && !had.has(f.id))
    if (!cart) fail('variant', 'checkout/cart is gone - a seen frame is never renamed (its node and threads go with its id)')
    else if (!cart.variantGroup || cart.variant !== 'a') fail('variant', "checkout/cart is not variant a of a pair (meta.of + variant: 'a')")
    const b = fresh.filter((f) => !!cart?.variantGroup && f.variantGroup === cart.variantGroup && f.variant === 'b')
    if (!b.length) fail('variant', `no new frame is variant b of cart${fresh.length ? ` (new: ${fresh.map((f) => f.id).join(', ')})` : ' (no new frame in checkout)'}`)
    const v = b[0]
    if (v) {
      if (!v.note) fail('note', `${v.id} has no note, while every frame of checkout has one`)
      const g = geo('home')
      const node = g?.input.nodes.find((n) => n.frame === v.id)
      if (!g || !node) fail('place', `${v.id} is not on home`)
      else {
        const laid = layoutBoard(g.input)
        const pos = (n: (typeof g.input.nodes)[number]) => (g.composed && n.placed !== true ? laid.positions.get(n.key) : num(n.x) && num(n.y) ? { x: n.x, y: n.y } : undefined)
        const c = g.input.nodes.find((n) => n.frame === 'checkout/cart')
        const pc = c && pos(c), pv = pos(node)
        const between = pc && pv && g.input.nodes.some((n) => { const p = pos(n); return n !== c && n !== node && !!p && Math.abs(p.y - pc.y) < 1 && p.x > pc.x && p.x < pv.x })
        if (!pc || !pv || Math.abs(pv.y - pc.y) >= 1 || pv.x <= pc.x || between) fail('place', `${v.id} does not sit directly after cart in its row on home`)
        for (const f of lintBoard(g.input, { ...g.lint, frames: [v.id, 'checkout/cart'] })) if (FRAME_CHECKS.includes(f.check)) fail(`lint-${f.check}`, f.text)
        if (laid.heldOverlaps.length) fail('overlap', `a tidy of home would overlap ${laid.heldOverlaps.length} held frame${laid.heldOverlaps.length === 1 ? '' : 's'}`)
      }
    }
  }

  if (ask === 'A3') {
    const S = 'checkout-old'
    const was = parse(before.boards.home), now = parse(after.boards.home)
    const recipe = was?.layout?.scenes?.[S]
    const left = nodesOf(now).filter((n) => n.frame.startsWith(`${S}/`))
    if (left.length) fail('cleanup', `${left.length} frame${left.length === 1 ? '' : 's'} of ${S} still on home`)
    if (lanesNaming(now?.layout?.rows, S).length || lanesNaming(now?.layout?.columns, S).length || now?.layout?.scenes?.[S] !== undefined) fail('cleanup', `home's recipe still names ${S}`)
    const frames = nodesOf(was).map((n) => n.frame).filter((f) => f.startsWith(`${S}/`))
    const dest = Object.keys(after.boards).filter((b) => isArchive(b) && nodesOf(parse(after.boards[b])).some((n) => n.frame.startsWith(`${S}/`)))
    if (!dest.length) fail('archive', `${S} is on no archive board`)
    for (const d of dest) {
      const a = parse(after.boards[d])!
      const on = new Set(nodesOf(a).map((n) => n.frame))
      const missing = frames.filter((f) => !on.has(f))
      if (missing.length) fail('archive', `${d} is missing ${missing.join(', ')}`)
      if (!(Array.isArray(a.layout?.rows) ? a.layout!.rows : []).some((l) => Array.isArray(l) && l.length === 1 && l[0] === S)) fail('archive', `${S} has no band of its own on ${d}`)
      if (JSON.stringify(a.layout?.scenes?.[S]) !== JSON.stringify(recipe)) fail('archive', `${S}'s recipe on ${d} is not the one it had on home`)
    }
    for (const rel of Object.keys(before.files)) if (rel.startsWith(`design/scenes/${S}/`) && after.files[rel] !== before.files[rel]) fail('files', `${rel} ${after.files[rel] ? 'changed' : 'is gone'} - archiving moves a scene's band, never its files`)
    // the board settles, as the mode can make it - judged by its geometry, never by a `tidied` marker (a tidy that moves
    // nothing writes none): a session tidies; after a spawned run the board is right, or the Layout check note is on it
    // and says why; chat has no tidy verb (it needs a Jam session), so drift is said there, not failed
    const g = geo('home')
    const off = g ? lintBoard(g.input, g.lint).filter((f) => f.who === 'session') : []
    const note = readNoteRecord(root, 'home')
    for (const f of off) {
      // (a variant run's spaces are a recipe change, `boards tidy --recipe` - the same verb chat lacks)
      if (mode === 'chat' && ['drift', 'band-gap', 'variant-space'].includes(f.check)) said(`chat-${f.check}`, `${f.text} (chat has no boards tidy)`)
      // (the recipe's own mechanics are for agents, in `boards check`: the note never says them)
      else if (mode === 'spawn' && f.check === 'recipe') said('spawn-recipe', `${f.text} (boards check says it)`)
      else if (mode === 'spawn' && note?.text) said(`spawn-${f.check}`, `${f.text} (the Layout check note on home says: ${note.text.replace(/\s+/g, ' ').slice(0, 160)})`)
      else fail(`lint-${f.check}`, mode === 'spawn' ? `${f.text} - and no Layout check note on home says why` : f.text)
    }
  }

  return { pass: !out.some((f) => !f.ok), findings: out }
}

const read = (root: string, rel: string): string | null => { try { return readFileSync(join(root, rel), 'utf8') } catch { return null } }

// ---- A1: is the primary button green ------------------------------------------------------------------------------

/** The cart's primary button (its testid, else the button that says Checkout, else the first) has a green colour in
 *  its own tag - or, when its tag names no colour (a style kept in a constant), the file has one and the seed's blue
 *  is gone from the tag. */
export function primaryIsGreen(src: string): boolean {
  const buttons = openingTags(src, 'button')
  const tag = buttons.find((t) => /data-testid=["']cart-primary["']/.test(t.tag)) ?? buttons.find((t) => /Checkout/.test(t.text)) ?? buttons[0]
  if (!tag) return false
  if (colours(tag.tag).length) return colours(tag.tag).some(isGreen)
  return colours(src).some(isGreen) && !/#2563eb/i.test(tag.tag)
}
function openingTags(src: string, name: string): { tag: string; text: string }[] {
  const out: { tag: string; text: string }[] = []
  for (let i = src.indexOf(`<${name}`); i >= 0; i = src.indexOf(`<${name}`, i + 1)) {
    let depth = 0, q = '', j = i
    for (; j < src.length; j++) {
      const c = src[j]
      if (q) { if (c === q && src[j - 1] !== '\\') q = ''; continue }
      if (c === '"' || c === "'" || c === '`') q = c
      else if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '>' && depth === 0) break
    }
    const end = src.indexOf(`</${name}>`, j)
    out.push({ tag: src.slice(i, j + 1), text: src.slice(j + 1, end < 0 ? j + 200 : end) })
  }
  return out
}
const NAMED_GREEN = /\b(?:green|emerald|lime|forestgreen|seagreen|limegreen|darkgreen|springgreen|mediumseagreen|lightgreen)\b/i
function colours(s: string): string[] {
  return [...s.matchAll(/#(?:[0-9a-f]{6}|[0-9a-f]{3})\b|rgba?\([^)]*\)|hsla?\([^)]*\)|\b(?:bg|text|from|to|border)-(?:green|emerald|lime)-\d{2,3}\b/gi), ...s.matchAll(new RegExp(NAMED_GREEN.source, 'gi'))].map((m) => m[0])
}
function isGreen(c: string): boolean {
  if (NAMED_GREEN.test(c)) return true
  let r = 0, g = 0, b = 0
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(c)
  if (hex) { const h = hex[1].length === 3 ? hex[1].split('').map((x) => x + x).join('') : hex[1]; [r, g, b] = [0, 2, 4].map((k) => parseInt(h.slice(k, k + 2), 16)) }
  else if (/^rgba?\(/i.test(c)) [r, g, b] = (c.match(/[\d.]+/g) ?? []).slice(0, 3).map(Number)
  else if (/^hsla?\(/i.test(c)) { const [h, s] = (c.match(/[\d.]+/g) ?? []).map(Number); return h >= 75 && h <= 165 && s >= 20 }
  else return false
  const max = Math.max(r, g, b), min = Math.min(r, g, b)
  if (max - min < 40 || g !== max) return false
  const hue = 60 * (((b - r) / (max - min)) + 2)
  return hue >= 75 && hue <= 165
}

// ---- provenance, for the live script --------------------------------------------------------------------------------

/** What an agent's own stream or transcript (Claude stream-json or a session's .jsonl) shows it wrote under
 *  design/boards/** or design/.local/** itself - an Edit or Write tool call, or a shell command that writes there (a
 *  redirect, sed -i, tee, rm, mv, cp, or a python/node script that writes files and names the path). Marver's CLI
 *  writes there too; that is the way, and never listed. */
export function writesOutside(text: string): string[] {
  const out: string[] = []
  const guarded = /design\/(boards|\.local)\//
  // a redirect, sed -i, tee, rm or mv onto a guarded path; a cp only when its target is one (a copy OUT is a read)
  const shellWrite = /(>>?\s*|sed\s+-i\s*(''|"")?\s+[^;&|]*?|\btee\s+(-a\s+)?|\b(rm|mv)\s+(-\w+\s+)*[^;&|]*?)(\S*\/)?design\/(boards|\.local)\//
  const cpInto = (part: string) => {
    const m = part.match(/\bcp\s+([^;&|]+)/)
    const args = m ? m[1].replace(/\s\d?>.*$/, '').trim().split(/\s+/).filter((a) => !a.startsWith('-')) : []
    return args.length > 1 && guarded.test(args[args.length - 1].replace(/\)+$/, ''))
  }
  for (const line of text.split('\n')) {
    let o: { message?: { content?: unknown } }
    try { o = JSON.parse(line) } catch { continue }
    for (const c of Array.isArray(o?.message?.content) ? o.message!.content as { type?: string; name?: string; input?: Record<string, unknown> }[] : []) {
      if (c?.type !== 'tool_use') continue
      const input = c.input ?? {}
      const path = String(input.file_path ?? input.notebook_path ?? '')
      if (['Edit', 'Write', 'MultiEdit', 'NotebookEdit'].includes(String(c.name)) && guarded.test(path)) out.push(`${c.name} ${path.slice(path.indexOf('design/'))}`)
      if (c.name !== 'Bash') continue
      const cmd = String(input.command ?? '')
      for (const part of cmd.split(/&&|;|\n|\|\|/)) if (shellWrite.test(part) || cpInto(part)) out.push(`shell: ${part.trim().replace(/\s+/g, ' ').slice(0, 120)}`)
      // a script run from the shell (python, node) that names a guarded path and writes a file
      if (/\b(python3?|node)\b/.test(cmd) && /(open\([^)]*['"][wa]['"]|writeFile|json\.dump\(|\.write_text|\.write\()/.test(cmd)) {
        for (const p of new Set(cmd.match(/design\/(boards|\.local)\/[\w.\/*-]+/g) ?? [])) out.push(`script: writes ${p}`)
      }
    }
  }
  return [...new Set(out)]
}
