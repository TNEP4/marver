/**
 * Sticky notes (spec 18): the pure half. Widths the layout reserves, which node hosts a
 * scene's note, the per-viewer hide state, and the comment anchor a note builds and resolves
 * in the shell (a note is shell DOM - inspect.js never sees it, so the shell plays its part).
 * No React, no store import: unit tests read this straight.
 */
import { create } from 'zustand'
import {
  NODE_HEADER, NOTE_GAP, NOTE_W, SCENE_NOTE_W, noteReserve, sceneNoteHost,
  notesCramped as notesCrampedPure, tidyNodes as tidyNodesPure, type NoteManifest,
} from '../../shared/board-geometry.ts'

// The pure note geometry lives in src/shared/board-geometry.ts (spec 45 L13), so the server reads it without zustand.
export { NODE_HEADER, NOTE_GAP, NOTE_W, SCENE_NOTE_W, noteReserve, sceneNoteHost }
/** Pin and card tint for anchors on a note - the paper's own hue. */
export const NOTE_HUE = 48

export type NoteKind = 'frame' | 'scene'
export const noteId = (kind: NoteKind, name: string): string => `${kind}:${name}`

/** The measured extent of a node's note column: world px from the node's top to the bottom of
 *  its last sticky (0 = no column, or not rendered yet). A note's height is its content's, known
 *  only once it is drawn - so, like a content frame's height, it is measured, transient (never
 *  serialized, a reload remeasures), and fed back to the layout when it lands. */
const noteHeights = new Map<string, number>()
export const noteHeight = (key: string): number => noteHeights.get(key) ?? 0
/** Record a column's extent; true when it changed (the caller asks the layout for room then). */
export function setNoteHeight(key: string, h: number): boolean {
  const H = Number.isFinite(h) && h > 0 ? Math.round(h) : 0
  if ((noteHeights.get(key) ?? 0) === H) return false
  if (H) noteHeights.set(key, H)
  else noteHeights.delete(key)
  return true
}
/** A board load starts from no heights: node keys are per board file, and a key another board
 *  also uses must not bring its column's height along (the old board unmounts after the load). */
export const clearNoteHeights = (): void => { noteHeights.clear() }

/** board-geometry.ts notesCramped, reading this page's measured column heights unless told otherwise. Room is the
 *  layout's job, never the author's - a board the shell composes re-applies its layout when this is true. */
export const notesCramped = (
  nodes: Parameters<typeof notesCrampedPure>[0],
  manifest: Parameters<typeof notesCrampedPure>[1],
  noteH: (key: string) => number = noteHeight,
): boolean => notesCrampedPure(nodes, manifest, noteH)

/** board-geometry.ts tidyNodes, reading this page's measured column heights unless told otherwise. */
export const tidyNodes = (
  nodes: readonly { key: string; frame: string; w: number; h: number }[],
  manifest: NoteManifest | null,
  noteH: (key: string) => number = noteHeight,
): ReturnType<typeof tidyNodesPure> => tidyNodesPure(nodes, manifest, noteH)

// ---- per-viewer visibility -------------------------------------------------------------

/** The viewer's choice is kept per canvas (spec 28 A1.6): the shell names the key at boot (store.ts),
 *  so this module stays importable without the plugin's virtual modules (test/notes.test.ts). */
let STORAGE = 'mv-notes'
interface NotesState {
  /** the N toggle: false hides every note on the canvas */
  all: boolean
  /** note ids folded by their own corner */
  hidden: string[]
  /** fold or unfold one column (its ids together) */
  toggle(ids: string[]): void
  /** N: any note visible -> hide all; none -> show all (and unfold every column) */
  toggleAll(anyVisible: boolean): void
}
const load = (): { all: boolean; hidden: string[] } => {
  try {
    const raw = JSON.parse(localStorage.getItem(STORAGE) ?? 'null')
    if (raw && typeof raw === 'object') return { all: raw.all !== false, hidden: Array.isArray(raw.hidden) ? raw.hidden.filter((x: unknown) => typeof x === 'string') : [] }
  } catch { /* storage unavailable or junk: shown by default */ }
  return { all: true, hidden: [] }
}
const save = (s: { all: boolean; hidden: string[] }) => { try { localStorage.setItem(STORAGE, JSON.stringify(s)) } catch { /* private mode */ } }

export const useNotes = create<NotesState>((set, get) => ({
  ...load(),
  toggle(ids) {
    const { all, hidden } = get()
    const off = !all || ids.some((id) => hidden.includes(id))
    // unfolding a column while N hid everything shows that column alone: N flips back on and
    // every OTHER column is folded, so the one asked for is the one that appears
    const next = off
      ? { all: true, hidden: all ? hidden.filter((id) => !ids.includes(id)) : [...new Set([...allIds(), ...hidden].filter((id) => !ids.includes(id)))] }
      : { all, hidden: [...new Set([...hidden, ...ids])] }
    set(next); save(next)
  },
  toggleAll(anyVisible) {
    const next = anyVisible ? { all: false, hidden: get().hidden } : { all: true, hidden: [] }
    set(next); save(next)
  },
}))
/** Keep the notes' visibility under this canvas's key (`mv-notes:<workspace>`), read from it now. */
export function scopeNotes(key: string) {
  STORAGE = key
  useNotes.setState(load())
}
/** Every note id currently on the canvas - read from the DOM, the one place that knows. */
const allIds = (): string[] => (typeof document === 'undefined' ? [] : [...document.querySelectorAll('[data-note]')].map((el) => el.getAttribute('data-note')!))

/** Does any note show - or, on a canvas with none drawn, would one? */
export function notesShown(): boolean {
  const s = useNotes.getState(), ids = allIds()
  return s.all && (!ids.length || ids.some((id) => !s.hidden.includes(id)))
}

export const noteVisible = (s: { all: boolean; hidden: string[] }, ids: string[]): boolean => s.all && !ids.some((id) => s.hidden.includes(id))

// ---- comment anchors on a note ------------------------------------------------------------

/** The same bundle inspect.js posts for a frame element, plus `note` so the shell resolves it
 *  itself. `rect` and `pos` are in node-body coordinates (the CommentLayer's), so a pin on a note
 *  sits at a negative x - left of the frame. */
export interface NoteAnchor {
  el: { semantics: { tag: string; quote?: string }; cssPath: string; note: NoteKind; hue: number }
  pos: { fx: number; fy: number }
  rect: { x: number; y: number; w: number; h: number }
}

/** An nth-of-type chain from the sticky body to the element - stable across re-renders of the
 *  same markdown, honest when it changes (the quote fallback then decides). */
export function cssPathWithin(el: Element, root: Element): string {
  const parts: string[] = []
  let cur: Element | null = el
  while (cur && cur !== root) {
    const tag = cur.tagName.toLowerCase()
    const parent: Element | null = cur.parentElement
    if (!parent) break
    const same = [...parent.children].filter((c) => c.tagName === cur!.tagName)
    parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag)
    cur = parent
  }
  return parts.join(' > ')
}

const quoteOf = (el: Element) => (el.textContent ?? '').trim().replace(/\s+/g, ' ')

/** Build the anchor for a click at (clientX, clientY) on `el` inside a sticky whose body is
 *  `root`; `toBody` maps a screen rect to node-body coordinates. */
export function noteAnchor(el: Element, root: Element, kind: NoteKind, at: { clientX: number; clientY: number }, toBody: (r: DOMRect) => { x: number; y: number; w: number; h: number }): NoteAnchor {
  const r = el.getBoundingClientRect()
  const quote = quoteOf(el).slice(0, 200)
  return {
    el: { semantics: { tag: el.tagName.toLowerCase(), ...(quote ? { quote } : {}) }, cssPath: cssPathWithin(el, root), note: kind, hue: NOTE_HUE },
    pos: {
      fx: r.width ? Math.min(1, Math.max(0, (at.clientX - r.left) / r.width)) : .5,
      fy: r.height ? Math.min(1, Math.max(0, (at.clientY - r.top) / r.height)) : .5,
    },
    rect: toBody(r),
  }
}

/** The block of a note's body nearest a click's height (the click on its padding, between blocks); the body itself when
 *  it has none. */
export function nearestBlock(root: Element, clientY: number): Element {
  let best: Element = root, d = Infinity
  for (const el of root.children) {
    const r = el.getBoundingClientRect()
    const away = Math.max(r.top - clientY, 0, clientY - r.bottom)
    if (away < d) { d = away; best = el }
  }
  return best
}

/** inspect.js's resolve, for a note: the path when it still matches, else tag + quote. An empty path is the note itself. */
export function resolveNoteAnchor(anchor: unknown, root: Element): Element | null {
  const a = anchor as Partial<NoteAnchor> | null
  if (a?.el?.cssPath === '') return root
  const want = a?.el?.semantics ?? { tag: '' }
  const match = (el: Element) => {
    if (want.tag && el.tagName.toLowerCase() !== want.tag) return false
    if (want.quote) { const t = quoteOf(el); if (!(t.startsWith(want.quote.slice(0, 60)) || t.includes(want.quote.slice(0, 40)))) return false }
    return true
  }
  try {
    const byPath = a?.el?.cssPath ? root.querySelector(a.el.cssPath) : null
    if (byPath && match(byPath)) return byPath
  } catch { /* stale selector */ }
  if (want.quote && /^[a-z][a-z0-9-]*$/.test(want.tag)) for (const el of root.querySelectorAll(want.tag)) if (match(el)) return el
  return null
}

export const isNoteAnchor = (anchor: unknown): anchor is NoteAnchor => {
  const n = (anchor as any)?.el?.note
  return n === 'frame' || n === 'scene'
}
