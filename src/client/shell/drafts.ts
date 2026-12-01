/**
 * The words in a composer, kept (spec 36 §3). A reply typed into a thread, or a first comment on an element, survives
 * whatever closes its composer before it is sent - a click outside, a board switch, a reload, the sign-in pages - and
 * comes back when that composer opens again. Per canvas, in localStorage; storage that throws keeps them in memory.
 */
import { useCallback, useEffect, useState } from 'react'
import { scoped } from './api.ts'
import { FILE_LIMITS, validFileRef, type FileRef } from '../../shared/files.ts'
import { workChanged } from './unsaved.ts'
import type { ComposerFile } from './composer.tsx'

const PREFIX = 'mv-draft:'
const mem = new Map<string, string>()
const storageKey = (key: string) => scoped(PREFIX + key)

/** Drafts storage would not take: only this page holds them, so leaving would lose them. */
const unsaved = new Set<string>()

export function readDraft(key: string): string {
  // storage is the record - another tab may have written newer words there; only words storage would not take are
  // newer in this page
  if (unsaved.has(key)) return mem.get(key) ?? ''
  // storage answered: its answer is the record, nothing there included (memory only when storage cannot be read)
  try { return localStorage.getItem(storageKey(key)) ?? '' } catch { return mem.get(key) ?? '' }
}
export function writeDraft(key: string, words: string) {
  // on disk when storage takes them; this page keeps its own copy only of words storage refused
  try {
    if (words.trim()) localStorage.setItem(storageKey(key), words); else localStorage.removeItem(storageKey(key))
    mem.delete(key); unsaved.delete(key)
  } catch {
    if (words.trim()) { mem.set(key, words); unsaved.add(key) } else { mem.delete(key); unsaved.delete(key) }
  }
}
/** These words were sent: every copy of them goes - on disk and in this page - and only of them. Newer words in
 *  the same place (another tab's, or typed here while storage refused them) stay. */
export function clearSent(key: string, words: string) {
  if (mem.get(key)?.trim() === words) { mem.delete(key); unsaved.delete(key) }
  try { if (localStorage.getItem(storageKey(key))?.trim() === words) localStorage.removeItem(storageKey(key)) } catch { /* nothing on disk */ }
}
/** Does this page hold a draft storage would not take? Then leaving would lose it - the only draft the leave question asks about. */
export const draftsVolatile = () => unsaved.size > 0

/** A composer's text, kept under `key` as it is typed. The setter takes a value or an update, like useState's. */
export function useDraft(key: string): [string, (next: string | ((cur: string) => string)) => void] {
  const [text, setText] = useState(() => readDraft(key))
  useEffect(() => { setText(readDraft(key)) }, [key])   // the same composer, another thread: its own words
  const set = useCallback((next: string | ((cur: string) => string)) => {
    setText((cur) => {
      const v = typeof next === 'function' ? next(cur) : next
      writeDraft(key, v)
      return v
    })
  }, [key])
  return [text, set]
}

// ---- the files beside the words (0.42, plan specs/42-files-build-plan.md section 8 package C) -----------------------
// `mv-draft-files:<key>` beside `mv-draft:<key>`: `{ v: 1, account: 'local', board, files }` - the stored files only (a
// file still on its way lives in this page alone, with its upload). A record for another board or account is dropped
// when read. Published accounts come with 0.43 (the field is already there).

const FILES_PREFIX = 'mv-draft-files:'
const filesKey = (key: string) => scoped(FILES_PREFIX + key)
/** This page's chips per draft, every state (an upload's chip included) - the record while the page lives. */
const chipsMem = new Map<string, ComposerFile[]>()
const chipsSubs = new Map<string, Set<() => void>>()
const told = (key: string) => { for (const f of chipsSubs.get(key) ?? []) f() }
const ACCOUNT = 'local'

/** The chips kept for `key`: this page's own, else the stored files on disk - only a record of this board and account.
 *  A record that is ours keeps every good entry: a bad one, or a file named twice, goes alone (the rest stay, and the
 *  cleaned list is written back). */
export function readDraftFiles(key: string, board: string | null | undefined): ComposerFile[] {
  if (chipsMem.has(key)) return chipsMem.get(key)!
  let raw: string | null = null
  try { raw = localStorage.getItem(filesKey(key)) } catch { return [] }
  if (!raw) return []
  try {
    const d = JSON.parse(raw) as { v?: unknown; account?: unknown; board?: unknown; files?: unknown }
    if (d?.v !== 1 || d.account !== ACCOUNT || !board || d.board !== board || !Array.isArray(d.files)) throw new Error('not ours')
    const seen = new Set<string>()
    const good = d.files.filter((r): r is FileRef => {
      if (!validFileRef(r) || seen.has(r.id)) return false
      seen.add(r.id)
      return true
    }).slice(0, FILE_LIMITS.local.perMessage)
    if (!good.length) throw new Error('nothing good')
    if (good.length !== d.files.length) {
      try { localStorage.setItem(filesKey(key), JSON.stringify({ v: 1, account: ACCOUNT, board, files: good })) } catch { /* read again next time */ }
    }
    return good.map((ref, i) => ({ key: `d:${i}:${ref.id}`, state: 'stored' as const, ref }))
  } catch {
    try { localStorage.removeItem(filesKey(key)) } catch { /* nothing to drop */ }
    return []
  }
}
/** Keep `files` as `key`'s chips: all of them in this page, the stored ones on disk under `board`. */
export function writeDraftFiles(key: string, board: string | null | undefined, files: ComposerFile[]) {
  if (files.length) chipsMem.set(key, files); else chipsMem.delete(key)
  const refs = files.flatMap((f) => (f.state === 'stored' ? [f.ref] : []))
  try {
    if (refs.length && board) localStorage.setItem(filesKey(key), JSON.stringify({ v: 1, account: ACCOUNT, board, files: refs }))
    else localStorage.removeItem(filesKey(key))
  } catch { /* this page keeps them */ }
  told(key)
  workChanged()
}
/** Change `key`'s chips by `fn`, from whatever they are now - whether or not a composer shows them (an upload that
 *  ends after its composer closed still lands in its draft). `fn` answering null changes nothing. The chips written,
 *  or null. */
export function patchDraftFiles(key: string, board: string | null | undefined, fn: (cur: ComposerFile[]) => ComposerFile[] | null): ComposerFile[] | null {
  const next = fn(readDraftFiles(key, board))
  if (!next) return null
  writeDraftFiles(key, board, next)
  return next
}
/** The chips of `key` that hold these files now - taken when a send starts, so its answer clears those chips only: a chip
 *  removed while the send was on its way and the same file attached again is a new chip, and stays. */
export function sentChips(key: string, sent: readonly FileRef[]): Set<string> | undefined {
  const cur = chipsMem.get(key)
  if (!cur) return undefined
  const ids = new Set(sent.map((r) => `${r.id}|${r.name}`))
  return new Set(cur.filter((f) => f.state === 'stored' && ids.has(`${f.ref.id}|${f.ref.name}`)).map((f) => f.key))
}
/** These files were sent: they leave the draft - those files only. A chip added while the send was on its way (stored,
 *  uploading, failed or refused) stays, and so does everything on disk but the files sent. With `chips` (sentChips, taken
 *  when the send started) this page's chips go by their own key - a file removed and attached again meanwhile stays -
 *  and the record on disk is written again from what is left. Without (the page was reloaded, or the outbox), a stored
 *  file is known by its file (id and name): unique in a draft, and the only identity that survives a reload. */
export function clearSentFiles(key: string, sent: readonly FileRef[], chips?: ReadonlySet<string>) {
  const ids = new Set(sent.map((r) => `${r.id}|${r.name}`))
  const was = (r: FileRef) => ids.has(`${r.id}|${r.name}`)
  const cur = chipsMem.get(key)
  let kept: FileRef[] | null = null
  if (cur) {
    const left = cur.filter((f) => f.state !== 'stored' || (chips ? !chips.has(f.key) : !was(f.ref)))
    if (left.length) chipsMem.set(key, left); else chipsMem.delete(key)
    if (chips) kept = left.flatMap((f) => (f.state === 'stored' ? [f.ref] : []))
  }
  try {
    const raw = localStorage.getItem(filesKey(key))
    const d = raw ? JSON.parse(raw) as { files?: FileRef[] } : null
    if (d && Array.isArray(d.files)) {
      const left = kept ?? d.files.filter((r) => !(r && typeof r === 'object' && was(r)))
      if (!left.length) localStorage.removeItem(filesKey(key))
      else if (kept || left.length !== d.files.length) localStorage.setItem(filesKey(key), JSON.stringify({ ...d, files: left }))
    }
  } catch { /* nothing on disk */ }
  told(key)
  workChanged()
}
/** Does this page hold chips under a key starting with `prefix` that are work (anything but a refusal)? */
export const draftFilesWork = (prefix: string): boolean =>
  [...chipsMem].some(([k, fs]) => k.startsWith(prefix) && fs.some((f) => f.state !== 'refused'))
/** The drafts under `prefix` whose rest of the key `keep` refuses go - in this page and on disk. */
export function dropDraftFiles(prefix: string, keep: (rest: string) => boolean) {
  let dropped = false
  for (const k of [...chipsMem.keys()]) if (k.startsWith(prefix) && !keep(k.slice(prefix.length))) { chipsMem.delete(k); told(k); dropped = true }
  try {
    // a key on disk is `scoped(FILES_PREFIX + prefix + rest)`: this canvas's own suffix (if any) after the rest
    const head = FILES_PREFIX + prefix, tail = scoped('')
    const gone: string[] = []
    for (let i = 0; i < localStorage.length; i++) {
      const k = localStorage.key(i)
      if (!k || !k.startsWith(head) || !k.endsWith(tail) || k.length <= head.length + tail.length) continue
      const rest = k.slice(head.length, k.length - tail.length)
      if (filesKey(prefix + rest) === k && !keep(rest)) gone.push(k)
    }
    for (const k of gone) localStorage.removeItem(k)
  } catch { /* nothing on disk */ }
  if (dropped) workChanged()
}

/** A composer's chips, kept under `key` beside its words. The setter takes a list or an update, like useState's. */
export function useDraftFiles(key: string, board: string | null | undefined): [ComposerFile[], (next: ComposerFile[] | ((cur: ComposerFile[]) => ComposerFile[])) => void] {
  const [files, setFiles] = useState(() => readDraftFiles(key, board))
  useEffect(() => {
    setFiles(readDraftFiles(key, board))
    const subs = chipsSubs.get(key) ?? new Set()
    const re = () => setFiles(readDraftFiles(key, board))
    subs.add(re); chipsSubs.set(key, subs)
    return () => { subs.delete(re) }
  }, [key, board])
  const set = useCallback((next: ComposerFile[] | ((cur: ComposerFile[]) => ComposerFile[])) => {
    const v = typeof next === 'function' ? next(readDraftFiles(key, board)) : next
    writeDraftFiles(key, board, v)
  }, [key, board])
  return [files, set]
}
