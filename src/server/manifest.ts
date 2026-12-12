import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomBytes } from 'node:crypto'
import { join, relative, sep } from 'node:path'
import { CONTENT_WIDTH, PKG } from '../client/const.ts'
import { buildTree, flatten, folderEntries, isBoardName, readDescription, readTitle } from '../shared/board-tree.ts'
import { boardFields, checkBoardsDir, checkRealDirs, listBoardFiles, readRegistry } from './boards.ts'
import { annotateBoards } from './board-status.ts'
import type { Phase, Status } from '../shared/status.ts'
import type { Audience } from '../shared/context.ts'
import { hash } from './hash.ts'

export interface FrameMeta { title?: string; viewport?: string; theme?: string; of?: string; variant?: string; intent?: string; slide?: boolean; preview?: boolean; description?: string }
export interface FrameEntry {
  id: string
  file: string
  /** `draw` (spec 38): an Excalidraw drawing, `<name>.excalidraw` - the file is the frame, its header the meta */
  kind: 'tsx' | 'html' | 'draw'
  scene: string
  /** A drawing's size on the board (spec 38: `marver.size` in its file, default 960x640). Present only on draw frames. */
  size?: { w: number; h: number }
  title?: string
  viewport?: string
  theme?: string
  /** A deck slide: an ordinary frame at its stage size (the declared viewport,
   *  else 1280×720), the slideshow badge, and a place in the board's deck -
   *  slides mode plays it scaled to the screen. Literal-only. */
  slide?: boolean
  /** `meta.preview: false` (spec 35): the frame opts out of search's live preview - search shows its shape and says so.
   *  Present only when false. Literal-only. */
  preview?: false
  /** Variant group id: inferred from 2+ letter-prefixed siblings in one
   *  directory, or declared via meta.of. Present only on grouped frames. */
  variantGroup?: string
  /** This frame's variant key within the group ("a", "b", ...). */
  variant?: string
  /** Content-frame purpose: declared meta.intent wins; a usage-count
   *  heuristic fills the gap. Present ONLY on content frames - absence means UI. */
  intent?: string
  /** Content-frame natural width from Doc layout (document 760 / wide 1280). */
  contentWidth?: number
  /** One sentence of purpose (meta.description, literal): what the frame is for, its state. */
  description?: string
  /** Sticky note (spec 18): the markdown of `<frame>.note.md` beside the frame file, trimmed,
   *  capped. Shown left of the frame on the canvas. Absent = no note. */
  note?: string
}
/** The orientation file: what is on the canvas AND what each thing is for. `frames` and
 *  `scenes` are what the shell consumes; `project`, `folders`, `boards` and every
 *  `description` are for the agent that reads it at the start of a session. */
export interface Manifest {
  frames: FrameEntry[]
  /** `title` = what humans see (the brief's front matter); `name` = the directory */
  scenes: { name: string; frames: number; title?: string; description?: string; brief?: string; note?: string }[]
  project?: { name?: string; description?: string }
  folders?: { name: string; parent?: string; title?: string; description?: string; type?: string }[]
  /** boards in sidebar order (folders flattened). `type` is resolved
   *  (spec 20: its own, else its folder's); `status` is read from context/ for feature and
   *  project boards - the evidence lines stay out of this committed file (`marver boards` and
   *  the sidebar's tooltip carry them) */
  boards?: { name: string; folder?: string; title?: string; description?: string; type?: string; status?: { status: Status; fill?: Phase; reason?: string; audience?: Audience } }[]
}
/** What a project says about itself - from design/config.ts, handed in by whoever loaded it. */
export interface ProjectInfo { name?: string; description?: string }

const FRAME_EXT = /\.(tsx|jsx|html|excalidraw)$/
const RESERVED_SCENES = new Set(['components', 'screens'])

/** Sticky notes (spec 18): the longest note the manifest carries - a note is an aside, not a spec. */
export const NOTE_MAX = 20_000
/** The note file beside a frame file: `cart.tsx` -> `cart.note.md`; a scene's is `_note.md`. */
export const noteFileFor = (frameFile: string): string => frameFile.replace(FRAME_EXT, '.note.md')
/** Is this path a note file - the dev watcher's "regenerate on change" predicate. */
export const isNoteFile = (file: string): boolean => /(^|[\\/])(_note|[^\\/]+\.note)\.md$/.test(file)
/** A note's text: BOM stripped, trimmed, capped at NOTE_MAX. Undefined when the file is missing,
 *  empty, or not a regular file (a symlink is never followed - the `_brief.md` rule). */
export function readNote(abs: string): string | undefined {
  try {
    if (!lstatSync(abs).isFile()) return undefined
    const text = readFileSync(abs, 'utf8').replace(/^﻿/, '').trim()
    return text ? text.slice(0, NOTE_MAX) : undefined
  } catch { return undefined }
}

/** A JS string literal's escapes, read: a backslash before a quote, a backtick or a backslash; \n \t \r; \xHH,
 *  \uHHHH, \u{H...}; any other escaped character is itself (\$ is $). */
export function unescapeJs(s: string): string {
  return s.replace(/\\(u\{([0-9a-fA-F]{1,6})\}|u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2})|[\s\S])/g, (_m, e: string, cp?: string, u?: string, x?: string) => {
    const hex = cp ?? u ?? x
    if (hex) { const n = parseInt(hex, 16); return n <= 0x10ffff ? String.fromCodePoint(n) : '' }
    return e === 'n' ? '\n' : e === 't' ? '\t' : e === 'r' ? '\r' : e === 'b' ? '\b' : e === 'f' ? '\f' : e === 'v' ? '\v' : e === '0' ? '\0' : e === '\n' ? '' : e
  })
}

/** One token of the code a `meta` object is written in: a string or template literal (`text` its raw inside; `holes`
 *  for a template with an unescaped `${...}`), a regex literal, a word or number, or one punctuator. */
type Tok = { k: 'str'; raw: string } | { k: 'tpl'; raw: string; holes: boolean } | { k: 're' }
  | { k: 'word'; v: string; prop?: boolean } | { k: 'punct'; v: string; ctrl?: boolean }

/** Can a `/` here start a regex literal? After a value it divides: a literal, a name (a keyword after `.` is a
 *  property's name: `values.in / 2`), `]`, `}`, a postfix `++`/`--` (`count++ / 2`), a `)` - unless that `)` closes
 *  an `if`/`while`/`for`/`with` condition (`if (ready) /'/.test(t)`). After an operator or a keyword it starts one. */
const REGEX_AFTER_WORD = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await'])
const CONTROL = new Set(['if', 'while', 'for', 'with'])
const regexCan = (prev: Tok | undefined): boolean => !prev
  || (prev.k === 'punct' && (prev.v === ')' ? !!prev.ctrl : ![']', '}', '++', '--'].includes(prev.v)))
  || (prev.k === 'word' && !prev.prop && REGEX_AFTER_WORD.has(prev.v))

/**
 * The JS tokens from `i` to the `}` that closes an already-open `{` (spec 31 H.1, review rounds 1-3): strings, template
 * literals (their `${...}` holes tokenized as code of their own), regex literals and comments are read whole, so a
 * brace, a quote or a slash inside one is text. `emit` hears each token at this object's own level (depth 0) and the
 * `}` that ends it; the index of that `}`, or -1 when the code never closes or a literal is unterminated.
 */
function tokens(src: string, i: number, emit?: (t: Tok, depth: number) => void): number {
  let depth = 0
  let prev: Tok | undefined
  /** each open `(`: whether it opens a control statement's condition */
  const parens: boolean[] = []
  const out = (t: Tok) => { prev = t; if (emit) emit(t, depth) }
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) { i++; continue }
    if (ch === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl < 0 ? src.length : nl; continue }
    if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); if (e < 0) return -1; i = e + 2; continue }
    if (ch === "'" || ch === '"') {
      let j = i + 1
      for (; j < src.length && src[j] !== ch; j++) { if (src[j] === '\n') return -1; if (src[j] === '\\') j++ }
      if (j >= src.length) return -1
      out({ k: 'str', raw: src.slice(i + 1, j) }); i = j + 1; continue
    }
    if (ch === '`') {
      let j = i + 1, holes = false
      for (; j < src.length && src[j] !== '`'; j++) {
        if (src[j] === '\\') j++
        else if (src[j] === '$' && src[j + 1] === '{') { holes = true; j = tokens(src, j + 2); if (j < 0) return -1 }
      }
      if (j >= src.length) return -1
      out({ k: 'tpl', raw: src.slice(i + 1, j), holes }); i = j + 1; continue
    }
    if (ch === '/' && regexCan(prev)) {
      let j = i + 1, cls = false
      for (; j < src.length; j++) {
        const c = src[j]
        if (c === '\n') return -1
        if (c === '\\') { j++; continue }
        if (cls) { if (c === ']') cls = false } else if (c === '[') cls = true; else if (c === '/') break
      }
      if (j >= src.length) return -1
      j++
      while (j < src.length && /[A-Za-z]/.test(src[j])) j++
      out({ k: 're' }); i = j; continue
    }
    // a name is any JS identifier, Unicode ones too (`π / 2` divides)
    const w = /^(?:[\p{ID_Start}_$][\p{ID_Continue}$\u200c\u200d]*|\d[\w.]*)/u.exec(src.slice(i, i + 256))
    if (w) { out({ k: 'word', v: w[0], prop: prev?.k === 'punct' && (prev.v === '.' || prev.v === '?.') }); i += w[0].length; continue }
    if (ch === '}' && depth === 0) { if (emit) emit({ k: 'punct', v: '}' }, 0); return i }
    if (ch === '(') { parens.push(prev?.k === 'word' && !prev.prop && CONTROL.has(prev.v)); out({ k: 'punct', v: ch }); depth++; i++; continue }
    if (ch === '{' || ch === '[') { out({ k: 'punct', v: ch }); depth++; i++; continue }
    if (ch === ')') { depth--; out({ k: 'punct', v: ch, ctrl: parens.pop() === true }); i++; continue }
    if (ch === '}' || ch === ']') { depth--; out({ k: 'punct', v: ch }); i++; continue }
    const op = /^(?:\+\+|--|\?\.(?!\d)|=>|\.\.\.)/.exec(src.slice(i, i + 3))
    if (op) { out({ k: 'punct', v: op[0] }); i += op[0].length; continue }
    out({ k: 'punct', v: ch }); i++
  }
  return -1
}

/** The lenient reading, for a meta the tokenizer cannot follow: r31's - the body to its first `}`, each key's literal
 *  found where a property starts - with its quotes read escape-aware (spec 31 H.1). Never worse than r31 was. */
function lenientMeta(src: string): FrameMeta {
  const m = /export\s+const\s+meta\s*=\s*\{([\s\S]*?)\}/.exec(src)
  if (!m) return {}
  const body = m[1]
  const strings = new Map<string, string>()
  for (const key of ['title', 'viewport', 'theme', 'of', 'variant', 'intent', 'description']) {
    const r = new RegExp(`(?:^|[{,])\\s*${key}\\s*:\\s*(?:'((?:[^'\\\\\\n]|\\\\.)*)'|"((?:[^"\\\\\\n]|\\\\.)*)"|\`((?:[^\`\\\\\\n]|\\\\.)*)\`)\\s*(?=[,}\\n]|$)`).exec(body)
    if (r && !(r[3] !== undefined && /(^|[^\\])(\\\\)*\$\{/.test(r[3]))) strings.set(key, unescapeJs(r[1] ?? r[2] ?? r[3]))
  }
  const bools = new Map<string, boolean>()
  for (const key of ['slide', 'preview']) { const b = new RegExp(`(?:^|[{,])\\s*${key}\\s*:\\s*(true|false)\\b`).exec(body); if (b) bools.set(key, b[1] === 'true') }
  return metaOf(strings, bools)
}

/** The meta from its literal properties. */
function metaOf(strings: Map<string, string>, bools: Map<string, boolean>): FrameMeta {
  const pick = (key: string) => strings.get(key)
  const out: FrameMeta = {}
  const title = pick('title'); if (title) out.title = title
  const viewport = pick('viewport'); if (viewport) out.viewport = viewport
  const theme = pick('theme'); if (theme) out.theme = theme
  const of = pick('of'); if (of) out.of = of
  const variant = pick('variant'); if (variant) out.variant = variant
  const intent = pick('intent'); if (intent) out.intent = intent
  const slide = bools.get('slide'); if (slide !== undefined) out.slide = slide
  const preview = bools.get('preview'); if (preview !== undefined) out.preview = preview
  const description = readDescription(pick('description')); if (description) out.description = description
  return out
}

/** Extract `export const meta = {...}` with literal string values only. Anything else is silently omitted.
 *  Only the object's own top-level properties count, each value a lone literal: `title: "Draft" + phase` is computed,
 *  a template with a `${...}` too, and words inside a string (`"... slide: true ..."`) are only words. */
export function extractMeta(src: string): FrameMeta {
  const m = /export\s+const\s+meta\s*=\s*\{/.exec(src)
  if (!m) return {}
  // each top-level property as its tokens: `key : value...`, split on the commas at depth 0
  const props: Tok[][] = [[]]
  const end = tokens(src, m.index + m[0].length, (t, depth) => {
    if (depth > 0) { props[props.length - 1].push({ k: 'punct', v: 'nested' }); return }
    if (t.k === 'punct' && t.v === ',') props.push([])
    else if (!(t.k === 'punct' && t.v === '}')) props[props.length - 1].push(t)
  })
  // code it cannot follow (an unterminated literal, a slash it read the wrong way): the lenient reading
  if (end < 0) return lenientMeta(src)
  const strings = new Map<string, string>()
  const bools = new Map<string, boolean>()
  for (const p of props) {
    if (p.length !== 3 || p[1].k !== 'punct' || p[1].v !== ':') continue
    const [k, , v] = p
    const key = k.k === 'word' ? k.v : k.k === 'str' ? unescapeJs(k.raw) : null
    if (key === null) continue
    if (v.k === 'str' || (v.k === 'tpl' && !v.holes)) strings.set(key, unescapeJs(v.raw))
    else if (v.k === 'word' && (v.v === 'true' || v.v === 'false')) bools.set(key, v.v === 'true')
  }
  return metaOf(strings, bools)
}

/** Content-frame detection: LEXICAL by convention - the frame file itself imports
 *  PKG/content (an import specifier scan, so "<Diagram" inside a string in a UI frame can
 *  never misbadge it; barrels/re-exports are not detected - meta.intent is the taught path
 *  and always works) AND renders a DOCUMENT primitive: Doc, Md, Diagram or Img (reference
 *  imagery - a moodboard is Rows of Img). The import alone is not enough - Chart, Video, Row,
 *  Col and Space are shared blocks a UI screen or a slide uses too, and a dashboard with one
 *  <Chart> is still a screen (device height, no document measuring), never a spec. Returns
 *  the inferred intent + natural width, or null for UI frames. */
const CONTENT_IMPORT = new RegExp(`from\\s+['"]${PKG}/content['"]`)
/** The JSX names a Doc renders under in this source: `Doc`, an alias (`import { Doc as Page }`),
 *  a namespace's member (`import * as C` -> `C.Doc`). Read from the code only (codeOnly). */
export function docTags(code: string): string[] {
  const tags = ['Doc']
  for (const m of code.matchAll(/\bDoc\s+as\s+([A-Za-z_$][\w$]*)/g)) tags.push(m[1])
  for (const m of code.matchAll(/import\s+\*\s+as\s+([A-Za-z_$][\w$]*)\s+from/g)) tags.push(`${m[1]}.Doc`)
  return tags
}
export const tagPattern = (tag: string): string => tag.replace(/[.$]/g, '\\$&')
/** Does this source render a `<Doc>` - the one primitive that measures (content/index.tsx)? Lexical
 *  on the code (comments and strings blanked), through an aliased or namespace import too. */
export function rendersDoc(src: string): boolean {
  const code = codeOnly(src)
  return docTags(code).some((t) => new RegExp(`<${tagPattern(t)}[\\s>/]`).test(code))
}
/** The source of the nearest `_layout.tsx|jsx` around a frame that renders a Doc - the frame host
 *  wraps a frame in every `_layout` from its directory up to `scenes/` or `components/` - or null.
 *  `file` is the frame's path from the root; `memo` caches per directory across one scan. */
export function layoutDocSource(root: string, file: string, memo: Map<string, string | null>): string | null {
  const parts = file.split('/').slice(0, -1)
  if (parts.includes('..')) return null
  for (let i = parts.length; i >= 2; i--) {
    const dir = parts.slice(0, i).join('/')
    let found = memo.get(dir)
    if (found === undefined) {
      found = null
      for (const ext of ['tsx', 'jsx']) {
        try { const src = readFileSync(join(root, dir, `_layout.${ext}`), 'utf8'); if (rendersDoc(src)) { found = src; break } } catch { /* none here */ }
      }
      memo.set(dir, found)
    }
    if (found !== null) return found
  }
  return null
}
export const contentWidthOf = (src: string): number =>
  docTags(codeOnly(src)).some((t) => new RegExp(`<${tagPattern(t)}\\b[^>]*\\blayout\\s*=\\s*["']wide["']`).test(src))
    ? CONTENT_WIDTH.wide : CONTENT_WIDTH.document
/** The source with comments, template literals and CODE-shaped strings blanked (a JSX
 *  expression string `{'<Diagram>'}`, an attribute value), so a tag name quoted in an example
 *  or a comment never counts as a rendered element. Prose is left alone: JSX text has
 *  apostrophes ("it's"), and a blanket quote match would swallow real tags between two of them. */
export const codeOnly = (src: string): string =>
  src
    .replace(/`(?:[^`\\]|\\[\s\S])*`/g, '``')
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1')
    .replace(/\{\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')\s*\}/g, '{""}')
    // a string or a regex literal in CODE position - after an operator, a bracket, a comma, a
    // colon or `return` - is data, not markup; prose quotes (no such prefix) stay untouched
    .replace(/([=(,:[{?+|&!]|\breturn)\s*(?:"(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*')/g, '$1""')
    .replace(/([=(,:[{?+|&!]|\breturn)\s*\/(?:[^/\\\n[]|\\.|\[(?:[^\]\\\n]|\\.)*\])+\/[gimsuy]*/g, '$1/re/')
export function contentScan(src: string): { intent: string; width: number } | null {
  if (!CONTENT_IMPORT.test(src)) return null
  const code = codeOnly(src)
  const count = (re: RegExp) => (code.match(re) ?? []).length
  const docs = count(/<Doc[\s>/]/g)
  const diagrams = count(/<Diagram[\s>/]/g)
  const imgs = count(/<Img[\s>/]/g)
  const mds = count(/<Md[\s>/]/g)
  if (docs + diagrams + mds + imgs === 0) return null
  const intent = diagrams > 0 ? 'diagram' : imgs > mds ? 'moodboard' : 'spec'
  return { intent, width: contentWidthOf(src) }
}

/** A drawing's meta (spec 38), from the `marver` header of its `.excalidraw` file: title, description and size on
 *  the board. A file that does not parse still lists (an empty drawing at the default size) - the host says why. */
export const DRAW_SIZE = { w: 960, h: 640 }
export function drawMeta(abs: string): Pick<FrameEntry, 'title' | 'description' | 'size'> {
  const out: Pick<FrameEntry, 'title' | 'description' | 'size'> = { size: { ...DRAW_SIZE } }
  try {
    const mv = JSON.parse(readFileSync(abs, 'utf8'))?.marver
    if (mv && typeof mv === 'object') {
      if (typeof mv.title === 'string' && mv.title.trim()) out.title = mv.title.trim().slice(0, 200)
      if (typeof mv.description === 'string' && mv.description.trim()) out.description = mv.description.trim().slice(0, 500)
      const w = Number(mv.size?.w), h = Number(mv.size?.h)
      if (Number.isFinite(w) && Number.isFinite(h) && w >= 120 && h >= 80 && w <= 8000 && h <= 8000) out.size = { w: Math.round(w), h: Math.round(h) }
    }
  } catch { /* unreadable or not JSON yet (an agent mid-write): listed at the default size */ }
  return out
}

/** id = path relative to design/, extension dropped, `scenes/` prefix dropped. Always `/`-separated. */
export function toFrameId(designRelPath: string): string {
  const posix = designRelPath.split(sep).join('/')
  const noExt = posix.replace(FRAME_EXT, '')
  return noExt.startsWith('scenes/') ? noExt.slice('scenes/'.length) : noExt
}

/**
 * A7: which frames does a changed `design/**` file affect? Manifest + directory conventions,
 * NOT a module-graph walk (deterministic, cheap, may over-reload but never misses a
 * conventionally-affected frame). Returns:
 *   null  -> uncontrolled: leave to default Vite HMR (src/** deps, theme.css, config, assets)
 *   []    -> controlled but affects no current frame (e.g. a layout in an empty dir)
 *   [ids] -> controlled: the shell drives a rev-stamped reload of these frames
 */
export function affectedFrameIds(absFile: string, root: string, manifest: Manifest): string[] | null {
  const design = join(root, 'design')
  if (absFile !== design && !absFile.startsWith(design + sep)) return null
  const rel = relative(design, absFile).split(sep).join('/')     // e.g. scenes/foo/bar.tsx, providers.tsx, theme.css
  const name = rel.split('/').pop() ?? rel
  const designRel = `design/${rel}`
  const tsxFrames = manifest.frames.filter((f) => f.kind === 'tsx')

  if (name === 'theme.css') return null                          // CSS HMR owns this
  // providers.{tsx,jsx}: every TSX frame wraps in it
  if (rel === 'providers.tsx' || rel === 'providers.jsx') return tsxFrames.map((f) => f.id)
  // _layout / _fixtures: fan out to TSX frames in the same directory subtree
  const dirFanout = /(^|\/)(_layout\.(tsx|jsx)|_fixtures\.(ts|tsx|js|jsx|json))$/.test(rel)
  if (dirFanout) {
    const prefix = `design/${rel.slice(0, rel.length - name.length)}`   // 'design/scenes/foo/' or 'design/'
    return tsxFrames.filter((f) => f.file.startsWith(prefix)).map((f) => f.id)
  }
  // a direct frame file (tsx/jsx/html) present in the manifest
  const direct = manifest.frames.find((f) => f.file === designRel)
  if (direct) return [direct.id]
  // an underscore/helper file we don't recognise, or a non-frame under design/: uncontrolled
  return null
}

function walk(dir: string, out: string[] = []): string[] {
  let entries
  // a folder removed while it is read (an agent deleting a scene) is a folder that is not there
  try { entries = readdirSync(dir, { withFileTypes: true }) } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return out; throw e }
  for (const e of entries) {
    if (e.name.startsWith('.')) continue
    const p = join(dir, e.name)
    if (e.isDirectory()) walk(p, out)
    else out.push(p)
  }
  return out
}

/** The YAML front matter at the top of a markdown file, read flat: `key: value` scalars,
 *  quoted (JSON-style double quotes, or single quotes with '' for one) or bare. `end` is the
 *  line the body starts at (0 = no block; an unclosed block swallows the file). */
export function frontMatter(lines: string[]): { fields: Record<string, string>; end: number } {
  const fields: Record<string, string> = {}
  if (lines[0]?.trim() !== '---') return { fields, end: 0 }
  let close = lines.findIndex((l, i) => i > 0 && l.trim() === '---')
  if (close < 0) close = lines.length
  for (const l of lines.slice(1, close)) {
    const m = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(l.trim())
    if (!m) continue
    let v = m[2]!.trim()
    if (v.startsWith('"')) { try { v = String(JSON.parse(v)) } catch { v = v.replace(/^"|"$/g, '') } }
    else if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) v = v.slice(1, -1).replace(/''/g, "'")
    fields[m[1]!] = v
  }
  return { fields, end: Math.min(close + 1, lines.length) }
}

/** A scene's title is `title` in its `_brief.md` front matter; its description is the first
 *  non-blank line after the block (a leading `#` stripped) - no new file. */
export function sceneBrief(root: string, scene: string): { title?: string; description?: string; brief?: string } {
  if (!scene) return {}
  const rel = `design/scenes/${scene}/_brief.md`
  const abs = join(root, ...rel.split('/'))
  if (!existsSync(abs)) return {}
  let title: string | undefined, description: string | undefined
  try {
    const lines = readFileSync(abs, 'utf8').replace(/^\uFEFF/, '').split(/\r?\n/)
    const fm = frontMatter(lines)
    title = readTitle(fm.fields.title)
    const line = lines.slice(fm.end).map((l) => l.trim()).find((l) => l)
    description = readDescription(line?.replace(/^#+\s*/, ''))
  } catch { /* unreadable: the path still tells the agent where to look */ }
  return { brief: rel, ...(title ? { title } : {}), ...(description ? { description } : {}) }
}

/** A scene's sticky note: `design/scenes/<scene>/_note.md` (spec 18). */
export function sceneNote(root: string, scene: string): string | undefined {
  return scene ? readNote(join(root, 'design', 'scenes', scene, '_note.md')) : undefined
}

/** Write a scene's title into its brief's front matter - only that line changes; the body,
 *  every other field and the file's own line endings are kept. No brief yet = a front-matter-only
 *  brief. An empty title removes the line, and the file when nothing else is in it. The write
 *  is atomic (temp + rename); a symlinked scene directory or brief, or a front matter block
 *  that never closes, is refused untouched - the brief is the agent's document, never rewritten
 *  from a guess. Returns the error, or null. */
export function setSceneTitle(root: string, scene: string, title: string): string | null {
  const design = join(root, 'design'), scenes = join(design, 'scenes'), dir = join(scenes, scene)
  // design, design/scenes and the scene itself must be real directories inside the project -
  // a symlinked design/scenes would land this write outside it
  const de = checkRealDirs(root, [[design, 'design'], [scenes, 'design/scenes'], [dir, `design/scenes/${scene}`]])
  if (de) return de
  try { if (!lstatSync(dir).isDirectory()) return `"${scene}" is not a scene directory` } catch { return `scene "${scene}" does not exist` }
  const file = join(dir, '_brief.md')
  let had = false
  try { const st = lstatSync(file); if (!st.isFile()) return `design/scenes/${scene}/_brief.md is not a regular file - refusing to write it`; had = true } catch { /* no brief yet */ }
  const text = had ? readFileSync(file, 'utf8') : ''
  const bom = text.startsWith('\uFEFF') ? '\uFEFF' : ''     // a BOM is kept where it was, never counted as text
  const raw = text.slice(bom.length)
  const eol = raw.includes('\r\n') ? '\r\n' : '\n'
  const lines = raw.split(/\r?\n/)
  const fm = frontMatter(lines)
  if (fm.end === lines.length && lines[0]?.trim() === '---' && !lines.slice(1).some((l) => l.trim() === '---')) return `design/scenes/${scene}/_brief.md: the front matter never closes - fix the file`
  const line = title ? [`title: ${JSON.stringify(title)}`] : []
  let out: string[]
  if (fm.end === 0) {
    if (!title) return null                                            // nothing to remove
    out = ['---', ...line, '---', ...(raw.trim() ? ['', ...lines] : [''])]
  } else {
    const close = Math.max(1, fm.end - 1)
    const kept = lines.slice(1, close).filter((l) => !/^title\s*:/.test(l.trim()))
    const body = lines.slice(fm.end)
    out = kept.length || title ? ['---', ...line, ...kept, '---', ...body] : body
  }
  if (!out.join('').trim()) { if (had) rmSync(file); return null }
  const tmp = join(dir, `.brief-${randomBytes(6).toString('hex')}.tmp`)
  try { writeFileSync(tmp, bom + out.join(eol)); renameSync(tmp, file) }
  catch (err) { rmSync(tmp, { force: true }); throw err }   // never a stray temp file beside the brief
  return null
}

/** The sidebar as files say it is, for the manifest: folders in reading order (a sub-folder
 *  after its parent, with `parent`), boards in reading order with the folder they sit in
 *  directly and their description. A boards dir we may not read (symlink)
 *  or a malformed registry yields nothing here - the API and the build say why; the
 *  orientation file must never fail to write. */
function scanBoards(root: string): Pick<Manifest, 'folders' | 'boards'> {
  const dir = join(root, 'design', 'boards')
  if (checkBoardsDir(root, dir)) return {}
  const reg = readRegistry(dir)
  if (reg.state === 'malformed') return {}
  const files = listBoardFiles(dir).boards
  const rows = files.map((b) => ({ name: b.name, ...boardFields(b.json, isBoardName) }))
  const tree = buildTree(rows, reg.folders)
  const entries = folderEntries(tree)
  const folderOf = new Map<string, string>()
  for (const { folder } of entries) for (const k of folder.items) if (k.kind === 'board') folderOf.set(k.name, folder.name)
  const folders = entries.map(({ folder: it, parent }) => ({ name: it.name, ...(parent ? { parent } : {}), ...(it.title ? { title: it.title } : {}), ...(it.description ? { description: it.description } : {}), ...(it.type ? { type: it.type } : {}) }))
  const notes = annotateBoards(root, files, reg.folders, (n) => folderOf.get(n) ?? null)
  const boards = flatten(tree).map((name) => {
    const r = rows.find((x) => x.name === name)
    const n = notes.get(name)
    const st = n?.status
    return {
      name, ...(folderOf.has(name) ? { folder: folderOf.get(name) } : {}), ...(r?.title ? { title: r.title } : {}), ...(r?.description ? { description: r.description } : {}),
      ...(n && n.type !== 'plain' ? { type: n.type } : {}),
      ...(st ? { status: { status: st.status, ...(st.fill ? { fill: st.fill } : {}), ...(st.reason ? { reason: st.reason } : {}), audience: st.audience } } : {}),
    }
  })
  return { ...(folders.length ? { folders } : {}), ...(boards.length ? { boards } : {}) }
}

/** The boards that wear a status (feature and project, by their resolved type) - for the dev
 *  server's word at boot when there is no context/ to read it from. */
export const statusBoards = (root: string): string[] =>
  (scanBoards(root).boards ?? []).filter((b) => b.type === 'feature' || b.type === 'project').map((b) => b.name)

/** The folders of design/ whose files are frames (an isolated shot renders an HTML frame only from these). */
export const FRAME_ROOTS = ['scenes', 'components'] as const

export function scanFrames(root: string, project?: ProjectInfo): Manifest {
  const design = join(root, 'design')
  const frames: FrameEntry[] = []
  const layoutDocs = new Map<string, string | null>()
  for (const base of FRAME_ROOTS) {
    for (const abs of walk(join(design, base))) {
      const name = abs.split(sep).pop()!
      const rel = relative(design, abs).split(sep).join('/')
      // `_` marks infrastructure: an underscore FILE, or anything in an underscore folder below a
      // scene's own (`_snapshot/`, `_parts/` - #8), is never a frame. A scene's folder name is free
      const folders = rel.split('/').slice(base === 'scenes' ? 2 : 1, -1)
      if (!FRAME_EXT.test(name) || name.startsWith('_') || folders.some((s) => s.startsWith('_'))) continue
      const id = toFrameId(rel)
      const scene = id.includes('/') ? id.split('/')[0] : ''
      if (base === 'scenes' && RESERVED_SCENES.has(scene)) {
        console.error(`[marver] scene "${scene}" is a reserved name - "${rel}" skipped. Rename the scene.`)
        continue
      }
      const kind = name.endsWith('.html') ? 'html' as const : name.endsWith('.excalidraw') ? 'draw' as const : 'tsx' as const
      const entry: FrameEntry = { id, file: `design/${rel}`, kind, scene }
      const note = readNote(noteFileFor(abs))
      if (note) entry.note = note
      if (kind === 'draw') Object.assign(entry, drawMeta(abs))
      if (kind === 'tsx') {
        let src: string
        // a frame deleted between the folder's read and its own is no frame: the next scan, which the delete starts, agrees
        try { src = readFileSync(abs, 'utf8') } catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') continue; throw e }
        const meta = extractMeta(src)
        if (meta.title) entry.title = meta.title
        if (meta.viewport) entry.viewport = meta.viewport
        if (meta.theme) entry.theme = meta.theme
        // declared membership; a bare name is the frame of that name in this frame's own scene - so a kept version's
        // copy groups inside the version, and the live pair beside it stays grouped (the scene's own name is its folder's group)
        if (meta.of) entry.variantGroup = meta.of.includes('/') || !scene || meta.of === scene ? meta.of : `${scene}/${meta.of}`
        if (meta.variant) entry.variant = meta.variant
        if (meta.slide) entry.slide = true
        if (meta.preview === false) entry.preview = false
        if (meta.description) entry.description = meta.description
        const content = contentScan(src)
        // declared meta.intent DECLARES a content frame even when the primitives
        // arrive through a barrel the lexical scan can't see - the taught path
        // must always work
        if (content || meta.intent) {
          entry.intent = meta.intent ?? content!.intent   // declared purpose wins
          // a frame with no Doc of its own measures in the Doc of a _layout around it, at ITS width
          const layout = rendersDoc(src) ? null : layoutDocSource(root, entry.file, layoutDocs)
          entry.contentWidth = layout !== null ? contentWidthOf(layout) : content?.width ?? contentWidthOf(src)
        }
      }
      frames.push(entry)
    }
  }
  // sort: id, then extension rank matching frame-host resolution (tsx > jsx > html),
  // then path - so the dedup winner below is fully deterministic and loadable
  const extRank = (file: string) => (file.endsWith('.tsx') ? 0 : file.endsWith('.jsx') ? 1 : file.endsWith('.html') ? 2 : 3)
  frames.sort((a, b) => a.id.localeCompare(b.id) || extRank(a.file) - extRank(b.file) || a.file.localeCompare(b.file))
  // duplicate ids (e.g. foo.tsx + foo.html): keep the first (deterministic after sort),
  // drop the rest - duplicate React keys downstream are worse than a hidden file
  const seen = new Map<string, string>()
  const deduped = frames.filter((f) => {
    const prev = seen.get(f.id)
    if (prev) {
      console.error(`[marver] duplicate frame id "${f.id}" (${prev} vs ${f.file}) - keeping ${prev}.`)
      return false
    }
    seen.set(f.id, f.file)
    return true
  })
  frames.length = 0
  frames.push(...deduped)

  inferVariantGroups(frames)

  const sceneCounts = new Map<string, number>()
  for (const f of frames) sceneCounts.set(f.scene, (sceneCounts.get(f.scene) ?? 0) + 1)
  // #18: a scene with a brief but no frame yet (a feature board's empty phase scenes) is still
  // a scene - listed with 0 frames, so a layout naming it waits quietly instead of warning
  const scenesDir = join(design, 'scenes')
  if (existsSync(scenesDir)) for (const e of readdirSync(scenesDir, { withFileTypes: true })) {
    if (e.isDirectory() && !e.name.startsWith('.') && !RESERVED_SCENES.has(e.name) && !sceneCounts.has(e.name)
      && existsSync(join(scenesDir, e.name, '_brief.md'))) sceneCounts.set(e.name, 0)
  }
  const scenes = [...sceneCounts.entries()].map(([name, n]) => {
    const note = sceneNote(root, name)
    return { name, frames: n, ...sceneBrief(root, name), ...(note ? { note } : {}) }
  }).sort((a, b) => a.name.localeCompare(b.name))

  const info = project && (project.name || project.description) ? { project: { ...(project.name ? { name: project.name } : {}), ...(project.description ? { description: project.description } : {}) } } : {}
  return { ...info, ...scanBoards(root), scenes, frames }
}

/** Variant groups. A group = 2+ frames in one DIRECTORY whose basenames
 *  are letter-prefixed (`a-terminal`), or frames declaring `meta.of`. Group id = the
 *  directory's id prefix (or meta.of); variant key = the letter (or meta.variant).
 *  Nested directories scope alternatives inside a busy scene (checkout/payment/a-card).
 *  States (empty.tsx, error.tsx) never letter-prefix, so they never misgroup.
 *  Mutates entries in place: only frames whose group materializes keep the fields. */
function inferVariantGroups(frames: FrameEntry[]) {
  const dirOf = (id: string) => { const i = id.lastIndexOf('/'); return i >= 0 ? id.slice(0, i) : '' }
  const candidates = new Map<string, FrameEntry[]>()
  for (const f of frames) {
    if (f.kind !== 'tsx') {                           // play switching is tsx-only; a group
      delete f.variantGroup; delete f.variant         // the stage can't switch must not form
      continue
    }
    let group = f.variantGroup                        // meta.of, already copied
    let key = f.variant
    if (!group) {
      const base = f.id.slice(f.id.lastIndexOf('/') + 1)
      const m = /^([a-z])-.+$/.exec(base)
      if (!m) continue
      group = dirOf(f.id)
      if (!group) continue                            // root-level frames don't group
      key = key ?? m[1]
    } else if (!key) {
      // meta.of without a derivable key: take the letter prefix if present, else refuse -
      // an invented key would collide with the next member that also invented one
      const m = /^([a-z])-.+$/.exec(f.id.slice(f.id.lastIndexOf('/') + 1))
      if (!m) { console.warn(`[marver] ${f.file} declares of:"${group}" but no variant key (add meta.variant or a letter prefix) - not grouped.`); delete f.variantGroup; delete f.variant; continue }
      key = m[1]
    }
    f.variantGroup = group
    f.variant = key
    candidates.set(group, [...(candidates.get(group) ?? []), f])
  }
  for (const [group, members] of candidates) {
    // variants are LOCAL comparisons: one directory per group, no cross-scene lanes
    if (new Set(members.map((m) => dirOf(m.id))).size > 1) {
      console.warn(`[marver] group "${group}" spans directories - variants must be siblings; not grouped.`)
      for (const m of members) { delete m.variantGroup; delete m.variant }
      continue
    }
    const seen = new Set<string>()
    const kept: FrameEntry[] = []
    for (const m of members.sort((a, b) => (a.variant ?? '').localeCompare(b.variant ?? ''))) {
      if (seen.has(m.variant!)) {
        console.warn(`[marver] duplicate variant "${m.variant}" in group "${group}" (${m.file}) - not grouped.`)
        delete m.variantGroup; delete m.variant
        continue
      }
      seen.add(m.variant!)
      kept.push(m)
    }
    if (kept.length < 2) for (const m of kept) { delete m.variantGroup; delete m.variant }
  }
  // a stray meta.variant with no materialized group is noise, not data
  for (const f of frames) if (f.variant && !f.variantGroup) delete f.variant
}

/** Write design/manifest.json only when content changed. Returns the manifest either way. */
export function writeManifest(root: string, manifest: Manifest): boolean {
  const file = join(root, 'design', 'manifest.json')
  const next = JSON.stringify(manifest, null, 2) + '\n'
  const prev = existsSync(file) ? readFileSync(file, 'utf8') : ''
  if (hash(prev) === hash(next)) return false
  mkdirSync(join(root, 'design'), { recursive: true })
  writeFileSync(file, next)
  return true
}

export { hash } from './hash.ts'   // re-exported for the many callers that import it from here
