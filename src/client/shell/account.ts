/**
 * The account this page writes as (plan specs/43 section 8, r1 #3, r2 #24, #33): what the drafts (words and files),
 * their in-memory copies and subscriptions, every upload job and every `blob:` preview are keyed by - so a sign-in in
 * another tab, a sign-out or a profile change never shows one person's unsent words or chips to another, and an upload
 * started as one person is never sent as another.
 *
 * `'local'` on a dev server (one person: this machine's); on a published canvas the opaque id `/me` answers (never the
 * email: the page never learns another's); `null` while it is unknown - signed out, or `/me` not answered yet - and then
 * no draft is read or written and no upload starts. Set by comments-store.ts from what it learns; read here by drafts.ts
 * and file-upload.ts, which must not import the store (it imports them).
 *
 * The store derives it from its `me`, which it only ever takes whole from one answer - the email and the id together,
 * from the newest answer about who is in (audit C): a slow /me about the account that was in, or a profile answer after
 * another account signed in, is never taken, so this is never one person's id under another's name.
 */
import { useSyncExternalStore } from 'react'
import { WS } from './api.ts'

/** The dev server's one account. */
export const LOCAL = 'local'

// a dev page knows it is local before /me answers: its workspace says so (a published page names none)
let account: string | null = WS ? LOCAL : null
const subs = new Set<(next: string | null, prev: string | null) => void>()

/** Who this page writes as now: `'local'`, an opaque id, or null (unknown). */
export const currentAccount = (): string | null => account
/** Is this account a published canvas's (it then names itself on every file write, `x-mv-as`)? */
export const publishedAccount = (a: string | null): a is string => !!a && a !== LOCAL

/** The store's word: who is in now. A change tells every listener (the drafts re-read, the old account's jobs stop). */
export function setAccount(next: string | null) {
  if (next === account) return
  const prev = account
  account = next
  for (const f of [...subs]) { try { f(next, prev) } catch { /* the rest still hear */ } }
}
export const onAccount = (fn: (next: string | null, prev: string | null) => void) => { subs.add(fn); return () => { subs.delete(fn) } }

/** The account, for a component: it renders again when it changes. */
export const useAccount = (): string | null => useSyncExternalStore((cb) => onAccount(cb), currentAccount, currentAccount)
