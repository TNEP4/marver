/**
 * The layout lint (spec 45, appendix checks 1-7): what `boards check` reports, what `jam done` checks on a run's own
 * frames, and what the spawn-mode Layout check note says. Pure, over a `GeoInput` (board-geometry.ts) and the frame
 * titles; src/server/board-geometry.ts reads the files.
 *
 * Each finding is for the session (`who: 'session'` - the recipe and the geometry, which `boards tidy` can fix) or for
 * the owner (`who: 'owner'` - choices only the owner makes: held frames, alternatives, numbering, archive problems).
 * The words are plain English: the owner's are what the Layout check note says.
 */
import { effectiveFlow, layoutBoard, NODE_HEADER, nodeSize, type GeoFrame, type GeoInput } from './board-geometry.ts'

export type LintCheck = 'held' | 'recipe' | 'drift' | 'band-gap' | 'variant-space' | 'notes' | 'alternatives' | 'deck' | 'shape' | 'archive'
export interface LayoutFinding {
  check: LintCheck
  who: 'session' | 'owner'
  text: string
  /** the frames it is about, when it is about frames */
  frames?: string[]
  /** a session finding the owner sees on the board and a tidy never fixes: the same thing in the owner's words */
  say?: string
}

export interface LintContext {
  board: string
  /** frame id -> its title (manifest `title`) */
  titles: Record<string, string>
  /** the board's resolved type (`deck`, `archive`, ...) */
  type?: string
  /** an archive board (`archive` itself, or of type archive by itself or its folder) */
  archive?: boolean
  /** the owner arranged it by hand (`arranged: true`): the layout checks do not apply */
  arranged?: boolean
  /** a live scene -> the archive boards that hold its `<scene>-vN` versions */
  versionHomes?: Record<string, string[]>
  /** `--run` and `jam done`: only the frame checks, on these frames */
  frames?: readonly string[]
}

/** The checks about a run's own frames (`boards check --run`, `jam done`). */
export const FRAME_CHECKS: readonly LintCheck[] = ['alternatives', 'notes', 'deck']

/** A Doc or note column taller than this many times its card counts as crammed (D6). */
export const NOTE_TALL = 1.3
/** A scene where at least this share of the frames on the board have a note expects one on every frame (D6). */
export const NOTE_COVERAGE = 0.75
/** The most gutters a `{space}` should be: spaces count gutters, not pixels (Calepin's `space:600`). */
export const SPACE_MAX = 8

const VERSION_SCENE = /^(.+)-v(\d+)$/
const RETIRED = /^\s*Retired\s*·/i
const OPTION = /\((A|B|C):/
/** A title's leading number: "13 · How a campaign runs", "04. Summary", "7) Close". */
export const titleNumber = (title: string | undefined): number | null => {
  const m = title ? /^\s*(\d{1,3})(?=\s*(?:·|\.|:|\)|-|\s|$))/.exec(title) : null
  return m ? Number(m[1]) : null
}
const base = (id: string) => id.slice(id.lastIndexOf('/') + 1)
const list = (xs: readonly string[], max = 6) => xs.length <= max ? xs.join(', ') : `${xs.slice(0, max).join(', ')} and ${xs.length - max} more`
const isSpace = (x: unknown): x is { space: unknown } => !!x && typeof x === 'object' && !Array.isArray(x)
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`

export function lintBoard(g: GeoInput, ctx: LintContext): LayoutFinding[] {
  const out: LayoutFinding[] = []
  const byId = new Map<string, GeoFrame>()
  for (const f of g.frames) if (!byId.has(f.id)) byId.set(f.id, f)
  const sceneOf = (id: string) => byId.get(id)?.scene ?? id.split('/')[0]
  const nodes = g.auto ? g.nodes.filter((n) => byId.has(n.frame)) : g.nodes
  const live = nodes.filter((n) => byId.has(n.frame))
  const lo = g.layout && typeof g.layout === 'object' && !Array.isArray(g.layout) ? g.layout as Record<string, unknown> : null
  const rowsRaw = lo && Array.isArray(lo.rows) ? lo.rows as unknown[] : null
  const colsRaw = lo && Array.isArray(lo.columns) ? lo.columns as unknown[] : null
  const flow = effectiveFlow(g.layout, g.sceneRows)
  const composed = !!flow || g.auto === true
  const laid = layoutBoard(g)
  const size = (n: (typeof nodes)[number]) => nodeSize(n, byId.get(n.frame), g.viewports, g.heights)
  // where each node is now: its own position, else where the layout would put it
  const at = (n: (typeof nodes)[number]) => (num(n.x) && num(n.y) ? { x: n.x, y: n.y } : laid.positions.get(n.key) ?? { x: 0, y: 0 })
  const scenesHere = [...new Set(live.map((n) => sceneOf(n.frame)))]
  const sceneRecipe = (s: string): Record<string, unknown> | null => {
    const sc = lo?.scenes
    const r = sc && typeof sc === 'object' && !Array.isArray(sc) ? (sc as Record<string, unknown>)[s] : null
    return r && typeof r === 'object' && !Array.isArray(r) ? r as Record<string, unknown> : null
  }

  // ---- 1. held nodes (D1) ----
  const held = nodes.filter((n) => n.placed === true)
  if (composed && held.length) {
    const scenes = [...new Set(held.map((n) => sceneOf(n.frame)))]
    out.push({ check: 'held', who: 'owner', frames: held.map((n) => n.frame),
      text: `${plural(held.length, 'frame')} on this board ${held.length === 1 ? 'is' : 'are'} held where ${held.length === 1 ? 'it was' : 'they were'} dropped, so its layout cannot keep ${list(scenes, 3)} in order. Tag @marver "free the held frames" to put them back in the layout.` })
  }
  if (laid.heldOverlaps.length) {
    const n = new Set(laid.heldOverlaps.map((o) => o.held)).size
    out.push({ check: 'held', who: 'session', text: `a tidy would overlap ${plural(n, 'held frame')} - the owner has to free them first` })
  }

  // ---- 2. recipe coverage and grammar ----
  if (rowsRaw && colsRaw) out.push({ check: 'recipe', who: 'session', text: 'the recipe has rows and columns together, so the canvas ignores it - keep one of the two' })
  const boardLanes = rowsRaw ?? colsRaw
  if (boardLanes && !(rowsRaw && colsRaw)) {
    const named = new Set(boardLanes.flatMap((e) => (Array.isArray(e) ? e.filter((a): a is string => typeof a === 'string') : [])))
    // an empty board flow (`rows: []`) is the implicit one: every scene in a lane of its own, none missing
    const missing = boardLanes.length ? scenesHere.filter((s) => !named.has(s)) : []
    if (missing.length) out.push({ check: 'recipe', who: 'session', text: `scenes missing from the board's recipe: ${list(missing)}` })
    const known = new Set(g.scenes.map((s) => s.name))
    const unknown = [...named].filter((s) => !known.has(s))
    if (unknown.length) out.push({ check: 'recipe', who: 'session', text: `the board's recipe names scenes that do not exist: ${list(unknown)}` })
  }
  const grammar = (lanes: unknown[] | null, where: string) => {
    if (!lanes) return
    for (const e of lanes) {
      if (Array.isArray(e) && e.length && e.every(isSpace)) out.push({ check: 'recipe', who: 'session', text: `${where} has a lane holding only a spacer, which the canvas drops - put {space:n} between lanes, not inside one` })
      for (const s of Array.isArray(e) ? e : [e]) {
        if (isSpace(s) && num(s.space) && s.space > SPACE_MAX) out.push({ check: 'recipe', who: 'session', text: `${where} has {space:${s.space}} - a space counts gutters (1 to ${SPACE_MAX}), not pixels` })
      }
    }
  }
  grammar(rowsRaw, "the board's recipe")
  grammar(colsRaw, "the board's recipe")
  for (const s of scenesHere) {
    const r = sceneRecipe(s)
    if (!r) continue
    const lanes = Array.isArray(r.rows) ? r.rows as unknown[] : Array.isArray(r.columns) ? r.columns as unknown[] : null
    if (Array.isArray(r.rows) && Array.isArray(r.columns)) out.push({ check: 'recipe', who: 'session', text: `${s}'s recipe has rows and columns together, so the canvas lays the scene out in list order` })
    grammar(Array.isArray(r.rows) ? r.rows as unknown[] : null, `${s}'s recipe`)
    grammar(Array.isArray(r.columns) ? r.columns as unknown[] : null, `${s}'s recipe`)
    if (!lanes) continue
    const atoms = new Set(lanes.flatMap((e) => (Array.isArray(e) ? e.filter((a): a is string => typeof a === 'string') : [])))
    const members = live.filter((n) => sceneOf(n.frame) === s)
    const rel = (id: string) => (id.startsWith(`${s}/`) ? id.slice(s.length + 1) : id)
    const covered = (f: GeoFrame) => atoms.has(rel(f.id)) || (!!f.variantGroup && atoms.has(rel(f.variantGroup)))
    const unnamed = [...new Set(members.map((n) => n.frame))].filter((id) => !covered(byId.get(id)!))
    if (unnamed.length) out.push({ check: 'recipe', who: 'session', frames: unnamed, text: `frames missing from ${s}'s recipe: ${list(unnamed.map(base))}` })
    const onBoard = new Set(members.flatMap((n) => [rel(n.frame), ...(byId.get(n.frame)?.variantGroup ? [rel(byId.get(n.frame)!.variantGroup!)] : [])]))
    const stray = [...atoms].filter((a) => !onBoard.has(a))
    if (stray.length) out.push({ check: 'recipe', who: 'session', text: `${s}'s recipe names frames that are not on the board: ${list(stray)}` })
  }

  // ---- 3. drift and band breaks (D2, D3) ----
  if (composed && !ctx.arranged) {
    if (laid.moved) out.push({ check: 'drift', who: 'session', text: `a tidy would move ${plural(laid.moved, 'frame')}` })
    const drifted = live.filter((n) => {
      const p = laid.positions.get(n.key)
      if (!p || !num(n.x) || !num(n.y)) return false
      const gutter = Math.max(140, size(n).w * 0.12)
      return Math.hypot(p.x - n.x, p.y - n.y) > gutter
    })
    if (drifted.length) out.push({ check: 'drift', who: 'session', frames: drifted.map((n) => n.frame), text: `drift after tidy: ${plural(drifted.length, 'frame')} ${drifted.length === 1 ? 'is' : 'are'} more than a gutter from where the recipe puts ${drifted.length === 1 ? 'it' : 'them'}: ${list(drifted.map((n) => base(n.frame)))}` })
    // a band break: a {space:n>=2} between two board lanes must read as "below", not "next" - at least twice the
    // median in-row gap (note reserves included), measured where the layout puts the frames
    if (rowsRaw && !colsRaw) {
      const pos = (n: (typeof nodes)[number]) => laid.positions.get(n.key) ?? at(n)
      const gaps: number[] = []
      const rowsOf = new Map<number, { x: number; w: number }[]>()
      for (const n of live) { const p = pos(n); const r = rowsOf.get(Math.round(p.y)) ?? []; r.push({ x: p.x, w: size(n).w }); rowsOf.set(Math.round(p.y), r) }
      for (const r of rowsOf.values()) { r.sort((a, b) => a.x - b.x); for (let i = 1; i < r.length; i++) gaps.push(r[i].x - (r[i - 1].x + r[i - 1].w)) }
      gaps.sort((a, b) => a - b)
      const median = gaps.length ? gaps[Math.floor(gaps.length / 2)] : 0
      const extentOf = (scenes: string[]) => {
        const ms = live.filter((n) => scenes.includes(sceneOf(n.frame)))
        if (!ms.length) return null
        return { top: Math.min(...ms.map((n) => pos(n).y)), bottom: Math.max(...ms.map((n) => pos(n).y + size(n).h + NODE_HEADER + 0)) }
      }
      for (let i = 1; i < rowsRaw.length - 1; i++) {
        const s = rowsRaw[i]
        if (!isSpace(s) || !num(s.space) || s.space < 2 || !Array.isArray(rowsRaw[i - 1]) || !Array.isArray(rowsRaw[i + 1])) continue
        const above = extentOf((rowsRaw[i - 1] as unknown[]).filter((a): a is string => typeof a === 'string'))
        const below = extentOf((rowsRaw[i + 1] as unknown[]).filter((a): a is string => typeof a === 'string'))
        if (!above || !below || !median) continue
        const gap = below.top - above.bottom
        if (gap < 2 * median) out.push({ check: 'band-gap', who: 'session', text: `the band break before ${list((rowsRaw[i + 1] as unknown[]).filter((a): a is string => typeof a === 'string'), 2)} is ${Math.round(gap)} px, under twice the ${Math.round(median)} px between frames in a row - it reads as "next", not "below"; raise its {space}`,
          say: `${list((rowsRaw[i + 1] as unknown[]).filter((a): a is string => typeof a === 'string'), 2)} sits so close to the row above that it reads as the same part of the board. Ask your agent in chat to give it more room.` })
      }
    }
  }
  // a variant run sits apart from the sequence: a space on each side in its scene's lane
  if (composed) {
    for (const s of scenesHere) {
      const members = live.filter((n) => sceneOf(n.frame) === s)
      const groups = [...new Set(members.map((n) => byId.get(n.frame)?.variantGroup).filter((x): x is string => !!x))]
        .filter((gr) => members.filter((n) => byId.get(n.frame)?.variantGroup === gr).length >= 2)
      if (!groups.length) continue
      const r = sceneRecipe(s)
      const lanes = r && !(Array.isArray(r.rows) && Array.isArray(r.columns)) ? (Array.isArray(r.rows) ? r.rows : Array.isArray(r.columns) ? r.columns : null) as unknown[] | null : null
      const rel = (id: string) => (id.startsWith(`${s}/`) ? id.slice(s.length + 1) : id)
      for (const gr of groups) {
        const others = members.some((n) => byId.get(n.frame)?.variantGroup !== gr)
        if (!others) continue
        let isolated = false
        if (lanes) {
          for (const lane of lanes) {
            if (!Array.isArray(lane)) continue
            const names = new Set([rel(gr), ...members.filter((n) => byId.get(n.frame)?.variantGroup === gr).map((n) => rel(n.frame))])
            const idx = lane.map((a, i) => (typeof a === 'string' && names.has(a) ? i : -1)).filter((i) => i >= 0)
            if (!idx.length) continue
            const first = Math.min(...idx), last = Math.max(...idx)
            const before = first === 0 || isSpace(lane[first - 1])
            const after = last === lane.length - 1 || isSpace(lane[last + 1])
            const alone = lane.filter((a) => typeof a === 'string').length === idx.length
            isolated = alone || (before && after)
          }
        }
        if (!isolated) out.push({ check: 'variant-space', who: 'session', frames: members.filter((n) => byId.get(n.frame)?.variantGroup === gr).map((n) => n.frame), text: `the variant run ${rel(gr)} in ${s} has no space around it - give it {space:2} on each side in ${s}'s recipe`,
          say: `The variants of ${rel(gr)} in ${s} sit as close to the frames beside them as to each other, so they do not read as a group. Ask your agent in chat to give them more room.` })
      }
    }
  }

  // ---- 4. note room and coverage (D6) ----
  const tall = live.filter((n) => { const h = g.noteH(n.key, n.frame); return h > 0 && h > NOTE_TALL * (size(n).h + NODE_HEADER) })
  if (tall.length) out.push({ check: 'notes', who: 'owner', frames: tall.map((n) => n.frame), text: `${plural(tall.length, 'note')} ${tall.length === 1 ? 'runs' : 'run'} well below ${tall.length === 1 ? 'its frame' : 'their frames'}: ${list(tall.map((n) => base(n.frame)))}. Shorten ${tall.length === 1 ? 'it' : 'them'}, or move the detail into the frame.` })
  for (const s of scenesHere) {
    const ids = [...new Set(live.filter((n) => sceneOf(n.frame) === s).map((n) => n.frame))]
    if (ids.length < 3) continue
    const noted = ids.filter((id) => !!byId.get(id)?.note)
    const bare = ids.filter((id) => !byId.get(id)?.note)
    if (bare.length && noted.length / ids.length >= NOTE_COVERAGE) out.push({ check: 'notes', who: 'owner', frames: bare, text: `${plural(bare.length, 'frame')} in ${s} ${bare.length === 1 ? 'has' : 'have'} no note while the rest do: ${list(bare.map(base))}` })
  }

  // ---- 5. inline alternatives (D4) ----
  for (const s of scenesHere) {
    const ids = [...new Set(live.filter((n) => sceneOf(n.frame) === s).map((n) => n.frame))]
    const byNum = new Map<number, string[]>()
    for (const id of ids) { const k = titleNumber(ctx.titles[id]); if (k !== null) byNum.set(k, [...(byNum.get(k) ?? []), id]) }
    const said = new Set<string>()
    for (const [k, same] of byNum) {
      if (same.length < 2) continue
      const groups = new Set(same.map((id) => byId.get(id)?.variantGroup ?? `#${id}`))
      if (groups.size < 2) continue   // one variant group (a meta.of pair): options shown as options
      for (const id of same) said.add(id)
      out.push({ check: 'alternatives', who: 'owner', frames: same, text: `${list(same.map(base), 3)} look like ${same.length === 2 ? 'two' : same.length} options for ${ctx.type === 'deck' ? 'slide' : 'frame'} ${k}, but they play one after the other. Tag them to make them variants, or retire one.` })
    }
    for (const id of ids) {
      if (said.has(id) || byId.get(id)?.variantGroup || !OPTION.test(ctx.titles[id] ?? '')) continue
      out.push({ check: 'alternatives', who: 'owner', frames: [id], text: `${base(id)} is titled as an option ("${(OPTION.exec(ctx.titles[id] ?? '')?.[0] ?? '').trim()}") but plays in the sequence. Tag it to make it a variant, or retire it.` })
    }
  }

  // ---- 6. deck sequence and non-slide frames (D5, D8), board shape (D7) ----
  if (ctx.type === 'deck') {
    for (const s of scenesHere) {
      const ms = live.filter((n) => sceneOf(n.frame) === s && !RETIRED.test(ctx.titles[n.frame] ?? ''))
        .sort((a, b) => at(a).y - at(b).y || at(a).x - at(b).x)
      const places: { ids: string[] }[] = []
      const seenGroup = new Map<string, number>()
      for (const n of ms) {
        const gr = byId.get(n.frame)?.variantGroup
        if (gr && seenGroup.has(gr)) { places[seenGroup.get(gr)!].ids.push(n.frame); continue }
        if (gr) seenGroup.set(gr, places.length)
        places.push({ ids: [n.frame] })
      }
      const off: { id: string; k: number; place: number }[] = []
      places.forEach((p, i) => { for (const id of p.ids) { const k = titleNumber(ctx.titles[id]); if (k !== null && k !== i + 1) off.push({ id, k, place: i + 1 }) } })
      if (off.length) out.push({ check: 'deck', who: 'owner', frames: off.map((o) => o.id), text: `${off.length} of ${places.length} slides in ${s} have a number that differs from their place (${base(off[0].id)} is numbered ${off[0].k} at place ${off[0].place}). Renumber them, or say the order you want.` })
    }
    const notSlides = [...new Set(live.filter((n) => !byId.get(n.frame)?.slide).map((n) => n.frame))]
    for (const id of notSlides) out.push({ check: 'deck', who: 'owner', frames: [id], text: `${base(id)} is not a slide but sits on this deck, so it can end up in the deck's play and PDF. Move it to a board of its own?` })
  }
  if (live.length) {
    const xs = live.map((n) => at(n).x), x1 = live.map((n) => at(n).x + size(n).w)
    const ys = live.map((n) => at(n).y), y1 = live.map((n) => at(n).y + size(n).h + NODE_HEADER)
    const W = Math.max(...x1) - Math.min(...xs), H = Math.max(...y1) - Math.min(...ys)
    const about = (v: number) => (Math.round(v / 1000) * 1000).toLocaleString('en-US')
    const decks = scenesHere.filter((s) => !VERSION_SCENE.test(s)).length
    if (ctx.type === 'deck' && decks > 3) out.push({ check: 'shape', who: 'owner', text: `This board holds ${decks} decks (about ${about(W)} px wide). Move the superseded ones to the archive or onto boards of their own?` })
    else {
      const crowded = scenesHere.filter((s) => live.filter((n) => sceneOf(n.frame) === s).length > 15)
      if (crowded.length && H > 0 && W / H > 4) out.push({ check: 'shape', who: 'owner', text: `This board is about ${about(W)} px wide, with more than 15 frames in ${list(crowded, 3)}. Split it, or move the superseded frames to the archive?` })
    }
  }

  // ---- 7. archive integrity (A1-A4) ----
  const versionScenes = scenesHere.filter((s) => VERSION_SCENE.test(s))
  if (ctx.archive) {
    if (boardLanes) {
      const named = new Set(boardLanes.flatMap((e) => (Array.isArray(e) ? e.filter((a): a is string => typeof a === 'string') : [])))
      const unlisted = versionScenes.filter((s) => !named.has(s))
      if (unlisted.length) out.push({ check: 'archive', who: 'owner', text: `${plural(unlisted.length, 'version')} on ${ctx.board} ${unlisted.length === 1 ? 'has' : 'have'} no band of ${unlisted.length === 1 ? 'its' : 'their'} own: ${list(unlisted)}.` })
      // a version beside another deck's versions: its base has nothing listed here while another base does
      const bases = new Map<string, string[]>()
      for (const s of versionScenes) { const b = VERSION_SCENE.exec(s)![1]; bases.set(b, [...(bases.get(b) ?? []), s]) }
      if (bases.size > 1) {
        const listed = [...bases].filter(([, ss]) => ss.some((s) => named.has(s)))
        if (listed.length) for (const [, ss] of bases) if (!ss.some((s) => named.has(s))) for (const s of ss) out.push({ check: 'archive', who: 'owner', text: `${s} is on ${ctx.board}, beside another deck's versions.` })
      }
    }
    const noRecipe = versionScenes.filter((s) => !sceneRecipe(s) && live.filter((n) => sceneOf(n.frame) === s).length > 1)
    if (noRecipe.length) out.push({ check: 'archive', who: 'owner', text: `${list(noRecipe)} ${noRecipe.length === 1 ? 'has' : 'have'} no order of ${noRecipe.length === 1 ? 'its' : 'their'} own on ${ctx.board}, so ${noRecipe.length === 1 ? 'its' : 'their'} frames lay out by name, not as the deck played.` })
  } else {
    for (const s of versionScenes) out.push({ check: 'archive', who: 'owner', text: `${s} is a kept version but sits on ${ctx.board}, not on an archive board. Move it to the archive?` })
    const retired = live.filter((n) => !VERSION_SCENE.test(sceneOf(n.frame)) && RETIRED.test(ctx.titles[n.frame] ?? ''))
    if (retired.length) out.push({ check: 'archive', who: 'owner', frames: retired.map((n) => n.frame), text: `${list(retired.map((n) => base(n.frame)))} ${retired.length === 1 ? 'is' : 'are'} retired but still in a live scene. Move ${retired.length === 1 ? 'it' : 'them'} to the archive?` })
  }
  for (const s of versionScenes) {
    const retired = live.filter((n) => sceneOf(n.frame) === s && RETIRED.test(ctx.titles[n.frame] ?? ''))
    if (retired.length) out.push({ check: 'archive', who: 'owner', frames: retired.map((n) => n.frame), text: `${s} holds a retired frame (${list(retired.map((n) => base(n.frame)), 2)}), so it plays inside the version. Was this version made by hand?` })
  }
  for (const [scene, homes] of Object.entries(ctx.versionHomes ?? {})) {
    if (homes.length > 1 && homes.includes(ctx.board)) out.push({ check: 'archive', who: 'owner', text: `The versions of ${scene} are split across ${list(homes)}. Keep them on one archive board?` })
  }

  if (ctx.frames) {
    const mine = new Set(ctx.frames)
    return out.filter((f) => FRAME_CHECKS.includes(f.check) && f.frames?.some((id) => mine.has(id)))
  }
  return out
}

/** `boards tidy --recipe`'s dry run (spec 45 Part 2 step 4): why a replacement `layout` is refused - an unknown scene,
 *  a lane holding only a spacer, a space over SPACE_MAX, rows and columns together (at the board or a scene), or a
 *  shape the canvas cannot read. Empty when it may be written. */
export function recipeProblems(recipe: unknown, knownScenes: ReadonlySet<string>): string[] {
  const out: string[] = []
  if (!recipe || typeof recipe !== 'object' || Array.isArray(recipe)) return ['a recipe is an object with rows or columns, and scenes']
  const r = recipe as Record<string, unknown>
  const lanesOf = (o: Record<string, unknown>, where: string): unknown[] | null => {
    if (o.rows !== undefined && !Array.isArray(o.rows)) out.push(`${where}: rows must be a list of lanes`)
    if (o.columns !== undefined && !Array.isArray(o.columns)) out.push(`${where}: columns must be a list of lanes`)
    if (Array.isArray(o.rows) && Array.isArray(o.columns)) { out.push(`${where} has rows and columns together`); return null }
    return Array.isArray(o.rows) ? o.rows : Array.isArray(o.columns) ? o.columns : null
  }
  const grammar = (lanes: unknown[], where: string) => {
    for (const e of lanes) {
      if (Array.isArray(e) && e.length && e.every(isSpace)) out.push(`${where} has a lane holding only a spacer`)
      for (const a of Array.isArray(e) ? e : [e]) {
        if (isSpace(a) && !(num(a.space) && Number.isInteger(a.space) && a.space >= 1 && a.space <= SPACE_MAX)) out.push(`${where} has {space:${JSON.stringify(a.space)}} - a space is 1 to ${SPACE_MAX} gutters`)
        else if (!isSpace(a) && typeof a !== 'string') out.push(`${where} has an entry that is neither a name nor a {space}`)
      }
    }
  }
  const board = lanesOf(r, 'the recipe')
  if (board) {
    grammar(board, 'the recipe')
    const unknown = [...new Set(board.flatMap((e) => (Array.isArray(e) ? e.filter((a): a is string => typeof a === 'string') : [])))].filter((s) => !knownScenes.has(s))
    if (unknown.length) out.push(`the recipe names scenes that do not exist: ${list(unknown)}`)
  }
  if (r.scenes !== undefined) {
    if (!r.scenes || typeof r.scenes !== 'object' || Array.isArray(r.scenes)) out.push('the recipe\'s scenes must be an object, by scene name')
    else for (const [name, v] of Object.entries(r.scenes as Record<string, unknown>)) {
      if (!knownScenes.has(name)) { out.push(`the recipe has a recipe for a scene that does not exist: ${name}`); continue }
      if (!v || typeof v !== 'object' || Array.isArray(v)) { out.push(`${name}'s recipe is not rows or columns`); continue }
      const lanes = lanesOf(v as Record<string, unknown>, `${name}'s recipe`)
      if (lanes) grammar(lanes, `${name}'s recipe`)
    }
  }
  return out
}

/** The owner findings as the Layout check note says them: at most 5, numbered, one line each. "" when there are none. */
export function noteText(findings: readonly LayoutFinding[]): string {
  const owner = findings.filter((f) => f.who === 'owner')
  return owner.slice(0, 5).map((f, i) => `${i + 1}. ${f.text}`).join('\n')
}
