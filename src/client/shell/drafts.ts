/**
 * The words in a composer, kept (spec 36 §3). A reply typed into a thread, or a first comment on an element, survives
 * whatever closes its composer before it is sent - a click outside, a board switch, a reload, the sign-in pages - and
 * comes back when that composer opens again. Per canvas, in localStorage; storage that throws keeps them in memory.
 *
 * Per account too (0.43, plan specs/43 section 8, r1 #3): every draft - its words, its files, this page's copies and
 * who listens to them - belongs to the account it was written as (account.ts). A dev server's one account keeps the
 * keys 0.42 wrote; a published canvas's are `@<opaque id>:<key>`. While the account is unknown (signed out, `/me` not
 * answered) nothing is read or written: a sign-in in another tab never shows one person's draft to another.
 */
import { useCallback, useEffect, useState } from 'react'
import { scoped } from './api.ts'
import { FILE_LIMITS, validFileRef, type FileRef } from '../../shared/files.ts'
import { workChanged } from './unsaved.ts'
import { currentAccount, LOCAL, onAccount, useAccount } from './account.ts'
import type { ComposerFile } from './composer.tsx'

const PREFIX = 'mv-draft:'
/** A draft's key as kept for an account: the dev server's as 0.42 kept it, a published account's under its id. */
const acctKey = (key: string, a: string) => (a === LOCAL ? key : `@${a}:${key}`)
/** This page's copies, by account then key (the account first, so one account's can be let go together). */
const memKey = (key: string, a: string) => `${a}\u0000${key}`
const mem = new Map<string, string>()
const storageKey = (key: string, a: string) => scoped(PREFIX + acctKey(key, a))

/** Drafts storage would not take: only this page holds them, so leaving would lose them. */
const unsaved = new Set<string>()

export function readDraft(key: string, a: string | null = currentAccount()): string {
  if (!a) return ''
  const m = memKey(key, a)
  // storage is the record - another tab may have written newer words there; only words storage would not take are
  // newer in this page
  if (unsaved.has(m)) return mem.get(m) ?? ''
  // storage answered: its answer is the record, nothing there included (memory only when storage cannot be read)
  try { return localStorage.getItem(storageKey(key, a)) ?? '' } catch { return mem.get(m) ?? '' }
}
export function writeDraft(key: string, words: string, a: string | null = currentAccount()) {
  if (!a) return
  queueMicrotask(() => keyChanged(key))
  const m = memKey(key, a)
  // on disk when storage takes them; this page keeps its own copy only of words storage refused
  try {
    if (words.trim()) localStorage.setItem(storageKey(key, a), words); else localStorage.removeItem(storageKey(key, a))
    mem.delete(m); unsaved.delete(m)
  } catch {
    if (words.trim()) { mem.set(m, words); unsaved.add(m) } else { mem.delete(m); unsaved.delete(m) }
  }
}
/** These words were sent: every copy of them goes - on disk and in this page - and only of them. Newer words in
 *  the same place (another tab's, or typed here while storage refused them) stay. */
export function clearSent(key: string, words: string, a: string | null = currentAccount()) {
  if (!a) return
  queueMicrotask(() => keyChanged(key))
  const m = memKey(key, a)
  if (mem.get(m)?.trim() === words) { mem.delete(m); unsaved.delete(m) }
  try { if (localStorage.getItem(storageKey(key, a))?.trim() === words) localStorage.removeItem(storageKey(key, a)) } catch { /* nothing on disk */ }
}
/** Does this page hold a draft storage would not take? Then leaving would lose it - the only draft the leave question asks about. */
export const draftsVolatile = () => unsaved.size > 0

/** A composer's text, kept under `key` (for the account signed in) as it is typed. The setter takes a value or an
 *  update, like useState's. Another account signed in: that account's words, or none. */
export function useDraft(key: string): [string, (next: string | ((cur: string) => string)) => void] {
  const a = useAccount()
  // the words held are those of one key and account: another's are never shown, not even for the render before the
  // effect reads them (Codex code r1 #4: a composer mounted for the new account must start with its own draft)
  const id = memKey(key, a ?? '')
  const [held, setHeld] = useState(() => ({ id, text: readDraft(key, a) }))
  const text = held.id === id ? held.text : readDraft(key, a)
  useEffect(() => { setHeld({ id, text: readDraft(key, a) }) }, [key, a])   // the same composer, another thread or account: its own words
  const set = useCallback((next: string | ((cur: string) => string)) => {
    setHeld((cur) => {
      const was = cur.id === id ? cur.text : readDraft(key, a)
      const v = typeof next === 'function' ? next(was) : next
      writeDraft(key, v, a)
      return { id, text: v }
    })
  }, [key, a])
  return [text, set]
}

// ---- the files beside the words (0.42, plan specs/42-files-build-plan.md section 8 package C) -----------------------
// `mv-draft-files:<key>` beside `mv-draft:<key>`: `{ v: 1, account, board, files, at }` - the stored files only (a file
// still on its way lives in this page alone, with its upload). A record for another board or account is dropped when
// read. `at` (0.43, plan specs/43 section 8 r1 #15): each stored file's last upload or touch, by id - a published canvas
// removes a file no message names after 7 days, so a composer opening with files older than 6 days touches them first.
// A record without it (0.42) counts as old.

const FILES_PREFIX = 'mv-draft-files:'
const filesKey = (key: string, a: string) => scoped(FILES_PREFIX + acctKey(key, a))
/** This page's chips per draft (by `memKey`), every state (an upload's chip included) - the record while the page lives. */
const chipsMem = new Map<string, ComposerFile[]>()
const chipsSubs = new Map<string, Set<() => void>>()
const told = (m: string) => { for (const f of [...(chipsSubs.get(m) ?? [])]) f() }
type Rec = { v: 1; account: string; board: string; files: FileRef[]; at?: Record<string, number> }
const record = (a: string, board: string, files: ComposerFile[]): Rec => {
  const stored = files.flatMap((f) => (f.state === 'stored' ? [f] : []))
  const at = Object.fromEntries(stored.flatMap((f) => (f.at ? [[f.ref.id, f.at]] : [])))
  return { v: 1, account: a, board, files: stored.map((f) => f.ref), ...(Object.keys(at).length ? { at } : {}) }
}

// another account signed in (or out): what this page held of the old one goes from memory - its chips on their way are
// cancelled with their jobs (file-upload.ts); its stored chips stay on disk under its own key, for its next visit
onAccount((_next, prev) => {
  if (!prev) return
  for (const k of [...chipsMem.keys()]) if (k.startsWith(`${prev}\u0000`)) { chipsMem.delete(k); told(k) }
})

/** The chips kept for `key`: this page's own, else the stored files on disk - only a record of this board and account.
 *  A record that is ours keeps every good entry: a bad one, or a file named twice, goes alone (the rest stay, and the
 *  cleaned list is written back). Each stored chip carries its `at` (0 when the record has none: old). */
export function readDraftFiles(key: string, board: string | null | undefined, a: string | null = currentAccount()): ComposerFile[] {
  if (!a) return []
  const m = memKey(key, a)
  if (chipsMem.has(m)) return chipsMem.get(m)!
  let raw: string | null = null
  try { raw = localStorage.getItem(filesKey(key, a)) } catch { return [] }
  if (!raw) return []
  try {
    const d = JSON.parse(raw) as { v?: unknown; account?: unknown; board?: unknown; files?: unknown; at?: unknown }
    if (d?.v !== 1 || d.account !== a || !board || d.board !== board || !Array.isArray(d.files)) throw new Error('not ours')
    const seen = new Set<string>()
    const good = d.files.filter((r): r is FileRef => {
      if (!validFileRef(r) || seen.has(r.id)) return false
      seen.add(r.id)
      return true
    }).slice(0, FILE_LIMITS.local.perMessage)
    if (!good.length) throw new Error('nothing good')
    const ats = d.at && typeof d.at === 'object' && !Array.isArray(d.at) ? d.at as Record<string, unknown> : {}
    const atOf = (id: string) => { const v = Object.hasOwn(ats, id) ? ats[id] : undefined; return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0 }
    const chips = good.map((ref, i) => ({ key: `d:${i}:${ref.id}`, state: 'stored' as const, ref, at: atOf(ref.id) }))
    if (good.length !== d.files.length) {
      try { localStorage.setItem(filesKey(key, a), JSON.stringify(record(a, board, chips))) } catch { /* read again next time */ }
    }
    return chips
  } catch {
    try { localStorage.removeItem(filesKey(key, a)) } catch { /* nothing to drop */ }
    return []
  }
}
/** Keep `files` as `key`'s chips: all of them in this page, the stored ones on disk under `board` - as account `a` (the
 *  one signed in, unless the caller started under another: an upload's answer lands in its own account's draft). */
export function writeDraftFiles(key: string, board: string | null | undefined, files: ComposerFile[], a: string | null = currentAccount()) {
  if (!a) return
  const m = memKey(key, a)
  if (files.length) chipsMem.set(m, files); else chipsMem.delete(m)
  const rec = board ? record(a, board, files) : null
  try {
    if (rec?.files.length) localStorage.setItem(filesKey(key, a), JSON.stringify(rec))
    else localStorage.removeItem(filesKey(key, a))
  } catch { /* this page keeps them */ }
  told(m)
  keyChanged(key)
  workChanged()
}
/** Change `key`'s chips by `fn`, from whatever they are now - whether or not a composer shows them (an upload that
 *  ends after its composer closed still lands in its draft). `fn` answering null changes nothing. The chips written,
 *  or null. `a`: the account the change belongs to (an upload's, taken when it started). */
export function patchDraftFiles(key: string, board: string | null | undefined, fn: (cur: ComposerFile[]) => ComposerFile[] | null, a: string | null = currentAccount()): ComposerFile[] | null {
  if (!a) return null
  const next = fn(readDraftFiles(key, board, a))
  if (!next) return null
  writeDraftFiles(key, board, next, a)
  return next
}
/** These files were sent: they leave the draft - those files only. A chip added while the send was on its way (stored,
 *  uploading, failed or refused) stays, and so does everything on disk but the files sent. A stored chip is known by
 *  its file (id and name): unique in a draft, and the only identity that survives a reload or the outbox. */
export function clearSentFiles(key: string, sent: readonly FileRef[], a: string | null = currentAccount()) {
  if (!a) return
  const m = memKey(key, a)
  const ids = new Set(sent.map((r) => `${r.id}|${r.name}`))
  const was = (r: FileRef) => ids.has(`${r.id}|${r.name}`)
  const cur = chipsMem.get(m)
  if (cur) {
    const left = cur.filter((f) => f.state !== 'stored' || !was(f.ref))
    if (left.length) chipsMem.set(m, left); else chipsMem.delete(m)
  }
  try {
    const raw = localStorage.getItem(filesKey(key, a))
    const d = raw ? JSON.parse(raw) as { files?: FileRef[]; at?: Record<string, number> } : null
    if (d && Array.isArray(d.files)) {
      const left = d.files.filter((r) => !(r && typeof r === 'object' && was(r)))
      if (!left.length) localStorage.removeItem(filesKey(key, a))
      else if (left.length !== d.files.length) {
        const keep = new Set(left.map((r) => r?.id))
        const at = d.at && typeof d.at === 'object' ? Object.fromEntries(Object.entries(d.at).filter(([id]) => keep.has(id))) : undefined
        localStorage.setItem(filesKey(key, a), JSON.stringify({ ...d, files: left, ...(at ? { at } : {}) }))
      }
    }
  } catch { /* nothing on disk */ }
  told(m)
  keyChanged(key)
  workChanged()
}
/** Does this page hold chips under a key starting with `prefix` that are work (anything but a refusal) - the account
 *  signed in's? */
export const draftFilesWork = (prefix: string): boolean => {
  const a = currentAccount()
  if (!a) return false
  const head = memKey(prefix, a)
  return [...chipsMem].some(([k, fs]) => k.startsWith(head) && fs.some((f) => f.state !== 'refused'))
}
/** The drafts under `prefix` whose rest of the key `keep` refuses go - in this page and on disk (the account signed in's). */
export function dropDraftFiles(prefix: string, keep: (rest: string) => boolean) {
  const a = currentAccount()
  if (!a) return
  let dropped = false
  const mhead = memKey(prefix, a)
  for (const k of [...chipsMem.keys()]) if (k.startsWith(mhead) && !keep(k.slice(mhead.length))) { chipsMem.delete(k); told(k); dropped = true }
  try {
    // a key on disk is `scoped(FILES_PREFIX + acctKey(prefix + rest))`: this canvas's own suffix (if any) after the rest
    const head = FILES_PREFIX + acctKey(prefix, a), tail = scoped('')
    const gone: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith(head) || !k.endsWith(tail) || k.length <= head.length + tail.length) continue
      const rest = k.slice(head.length, k.length - tail.length)
      if (filesKey(prefix + rest, a) === k && !keep(rest)) gone.push(k)
    }
    for (const k of gone) localStorage.removeItem(k)
  } catch { /* nothing on disk */ }
  if (dropped) workChanged()
  keyChanged('')
}

// ---- the drafts kept under a prefix (spec 48 C: a board's first comments, kept by their point) ---------------------

const keySubs = new Set<(key: string) => void>()
/** A draft's words or files changed (`''`: maybe many) - the listings below follow. */
const keyChanged = (key: string) => { for (const f of [...keySubs]) f(key) }
/** Does `key` hold a draft - words, or files - for account `a`? */
const holds = (key: string, board: string, a: string) => !!readDraft(key, a).trim() || readDraftFiles(key, board, a).length > 0

/** The drafts kept under `prefix` with words or files, account `a`'s - the rest of each key. This page's, and on disk. */
export function draftKeys(prefix: string, board: string, a: string | null = currentAccount()): string[] {
  if (!a) return []
  const found = new Set<string>()
  const mhead = memKey(prefix, a)
  for (const k of [...mem.keys(), ...chipsMem.keys()]) if (k.startsWith(mhead)) found.add(k.slice(mhead.length))
  try {
    // a key on disk is `scoped(<words or files prefix> + acctKey(prefix + rest))`: this canvas's suffix (if any) last
    const tail = scoped('')
    for (const head of [PREFIX + acctKey(prefix, a), FILES_PREFIX + acctKey(prefix, a)]) {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i)
        if (k && k.startsWith(head) && k.endsWith(tail) && k.length > head.length + tail.length) found.add(k.slice(head.length, k.length - tail.length))
      }
    }
  } catch { /* this page's alone */ }
  return [...found].filter((rest) => holds(prefix + rest, board, a))
}

/** `draftKeys`, kept current: read once, then changed key by key as drafts change - here, and in another tab. */
export function useDraftKeys(prefix: string, board: string): string[] {
  const a = useAccount()
  const [keys, setKeys] = useState<string[]>([])
  useEffect(() => {
    if (!a) { setKeys([]); return }
    const scan = () => setKeys(draftKeys(prefix, board, a))
    scan()
    const onKey = (key: string) => {
      if (!key) return scan()
      if (!key.startsWith(prefix)) return
      const rest = key.slice(prefix.length), has = holds(key, board, a)
      setKeys((cur) => (cur.includes(rest) === has ? cur : has ? [...cur, rest] : cur.filter((x) => x !== rest)))
    }
    const onStorage = (e: StorageEvent) => { if (!e.key || e.key.startsWith(PREFIX) || e.key.startsWith(FILES_PREFIX)) scan() }
    keySubs.add(onKey)
    addEventListener('storage', onStorage)
    return () => { keySubs.delete(onKey); removeEventListener('storage', onStorage) }
  }, [prefix, board, a])
  return keys
}

/** A composer's chips, kept under `key` beside its words (for the account signed in). The setter takes a list or an
 *  update, like useState's. */
export function useDraftFiles(key: string, board: string | null | undefined): [ComposerFile[], (next: ComposerFile[] | ((cur: ComposerFile[]) => ComposerFile[])) => void] {
  const a = useAccount()
  // the chips held are those of one key, board and account: another's are never shown (nor touched as this account's),
  // not even for the render before the effect reads them (Codex code r1 #4)
  const id = `${memKey(key, a ?? '')}\u0000${board ?? ''}`
  const [held, setHeld] = useState(() => ({ id, files: readDraftFiles(key, board, a) }))
  const files = held.id === id ? held.files : readDraftFiles(key, board, a)
  useEffect(() => {
    setHeld({ id, files: readDraftFiles(key, board, a) })
    if (!a) return
    const m = memKey(key, a)
    const subs = chipsSubs.get(m) ?? new Set()
    const re = () => setHeld({ id, files: readDraftFiles(key, board, a) })
    subs.add(re); chipsSubs.set(m, subs)
    return () => { subs.delete(re); if (!subs.size) chipsSubs.delete(m) }
  }, [key, board, a])
  const set = useCallback((next: ComposerFile[] | ((cur: ComposerFile[]) => ComposerFile[])) => {
    if (!a) return
    const v = typeof next === 'function' ? next(readDraftFiles(key, board, a)) : next
    writeDraftFiles(key, board, v, a)
  }, [key, board, a])
  return [files, set]
}
