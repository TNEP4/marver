/**
 * Agent drive (spec 47): what an agent's `ui` step shows and hides. ONE temporary layer over the person's own settings:
 * `all: false` is the frame alone, a part named in the same or a later step wins over it, and `clear()` gives back exactly
 * what the person had. Nothing of it is kept for the next load - except the folders, folded as a person folds them.
 *
 * Each setting stays where it lives, and the shell keeps reading it there: the mask writes into it and remembers the
 * person's value. So the person can always take a part back: a change that is not the mask's own is theirs, and is the
 * setting from then on.
 */
import type { UiState } from '../../../shared/drive.ts'
import type { UiOps } from './contract.ts'
import { useComments } from '../comments-store.ts'
import { foldFolders, foldersOpen, useBars, useFolders } from '../folded.ts'
import { notesShown, useNotes } from '../notes.ts'
import { useStore } from '../store.ts'
import { isHideUI, onHideUI, setHideUI } from '../Toolbar.tsx'

type Part = Exclude<keyof UiState, 'folders'>
interface Setting { part: Part; get: () => unknown; put: (v: unknown) => void; show: (on: boolean) => void }

const bar = (where: 'canvas' | 'play'): Setting => ({
  part: 'toolbar', get: () => useBars.getState()[where], put: (v) => useBars.setState({ [where]: v as boolean }), show: (on) => useBars.setState({ [where]: on }),
})
const all: Setting = { part: 'all', get: () => !isHideUI(), put: (v) => setHideUI(!v), show: (on) => setHideUI(!on) }
const sidebar: Setting = { part: 'sidebar', get: () => useStore.getState().panelOpen, put: (v) => useStore.setState({ panelOpen: v as boolean }), show: (on) => useStore.setState({ panelOpen: on }) }
const bars = { canvas: bar('canvas'), play: bar('play') }
const pins: Setting = { part: 'pins', get: () => useComments.getState().show, put: (v) => useComments.getState().setShow(v as boolean), show: (on) => useComments.getState().setShow(on) }
// set past the store's own toggles: those keep the choice for the next load
const notes: Setting = {
  part: 'notes', get: () => { const { all, hidden } = useNotes.getState(); return { all, hidden } }, put: (v) => useNotes.setState(v as object),
  show: (on) => useNotes.setState(on ? { all: true, hidden: [] } : { all: false }),
}
const SETTINGS = [all, sidebar, bars.canvas, bars.play, pins, notes]

/** What the agent asked for, part by part - and the parts the person has taken back since. */
let mask: Partial<Record<Part, boolean>> = {}
const theirs = new Set<Part>()
/** The person's own value of each setting the mask covers now. */
const own = new Map<Setting, unknown>()
let writing = false
const write = (f: () => void): void => { writing = true; try { f() } finally { writing = false } }

const hides = (part: Part): boolean => mask.all === false && mask[part] !== true && !theirs.has(part)
/** What the mask wants of a setting; undefined: the person's own. The bars under `all: false` are only hidden (CSS), not
 *  folded - so they come back as they were, with no morph. */
const wants = ({ part }: Setting): boolean | undefined =>
  theirs.has(part) ? undefined : mask[part] ?? (hides(part) && (part === 'pins' || part === 'notes') ? false : undefined)

const apply = (): void => write(() => {
  for (const s of SETTINGS) {
    const on = wants(s)
    if (on === undefined) { if (own.has(s)) { s.put(own.get(s)); own.delete(s) } continue }
    if (!own.has(s)) own.set(s, s.get())
    s.show(on)
  }
  // the rest of the chrome, which Hide UI leaves - and the bars that stay though the UI is hidden
  const b = document.body.classList
  b.toggle('sh-bare', mask.all === false)
  b.toggle('sh-keep-panel', mask.sidebar === true || theirs.has('sidebar'))
  b.toggle('sh-keep-bar', mask.toolbar === true || theirs.has('toolbar'))
  // pins named on, though the UI is hidden: the board's own pins too (spec 48 C) - a frame's never hide with it
  b.toggle('sh-keep-pins', mask.pins === true)
})

/** Told when the person brings back what the layer hid. */
const takers = new Set<() => void>()

/** The person changed a setting themselves: theirs from now on. */
function taken(s: Setting, on = true): void {
  if (writing) return
  if (s === all) {
    // Hide UI is the whole chrome's: the bars are theirs again with it, and what `all` hid beside them
    const back = mask.all === false && !isHideUI()
    own.delete(all)
    mask = { pins: mask.pins, notes: mask.notes }
    theirs.delete('sidebar'); theirs.delete('toolbar')
    apply()
    if (back) for (const fn of [...takers]) fn()
    return
  }
  const unseen = hides(s.part), back = unseen || wants(s) === false
  if (!unseen && wants(s) === undefined) return
  own.delete(s)
  theirs.add(s.part)
  // a bar that was out of their sight answers their key by showing, whichever way its fold went
  if (unseen && !on) write(() => s.show(true))
  apply()
  if (back) for (const fn of [...takers]) fn()
}
/** An agent on its way out of play (`keepWhile`): play shows the UI there as it does for a person, and it is hidden again in
 *  the same turn - nothing of it is drawn. */
let keeping: (() => boolean) | null = null
onHideUI(() => {
  if (!writing && mask.all === false && !isHideUI() && keeping?.()) write(() => setHideUI(true))
  else taken(all)
})
useStore.subscribe((s, p) => { if (s.panelOpen !== p.panelOpen) taken(sidebar, s.panelOpen) })
useBars.subscribe((s, p) => { for (const w of ['canvas', 'play'] as const) if (s[w] !== p[w]) taken(bars[w], s[w]) })
useComments.subscribe((s, p) => { if (s.show !== p.show) taken(pins) })
useNotes.subscribe((s, p) => { if (s.all !== p.all || s.hidden !== p.hidden) taken(notes) })

export const ui: UiOps = {
  /** As the person sees it. (The sidebar is said as on the canvas: play covers it.) */
  read() {
    const hidden = isHideUI(), kept = (c: string) => !hidden || document.body.classList.contains(c)
    return {
      all: !hidden,
      sidebar: useStore.getState().panelOpen && kept('sh-keep-panel'),
      toolbar: useBars.getState()[useStore.getState().play ? 'play' : 'canvas'] && kept('sh-keep-bar'),
      pins: useComments.getState().show,
      notes: notesShown(),
      folders: foldersOpen(),
    }
  },
  set({ folders, ...parts }) {
    if (folders !== undefined) foldFolders(useFolders.getState().names, folders)
    const named = Object.fromEntries(Object.entries(parts).filter(([, v]) => typeof v === 'boolean'))
    if (!Object.keys(named).length) return
    // `all` starts over: the parts named before it, or taken back, give way
    // `all` starts over: the parts named before it, or taken back, give way. Shown again, it is the person's own: what
    // they had hidden themselves stays hidden
    if ('all' in named) { mask = {}; theirs.clear() }
    if (named.all === true) delete named.all
    for (const part of Object.keys(named) as Part[]) theirs.delete(part)
    mask = { ...mask, ...named }
    apply()
  },
  keepWhile: (alive) => { keeping = alive },
  onTaken(fn) { takers.add(fn); return () => { takers.delete(fn) } },
  hides: () => (Object.keys(mask) as Part[]).some((part) => mask[part] === false && !theirs.has(part)),
  clear(parts) {
    // one caller's parts given back: what the person took back since stays theirs
    if (!parts) { mask = {}; theirs.clear() } else for (const p of parts) delete mask[p as Part]
    apply()
  },
}
