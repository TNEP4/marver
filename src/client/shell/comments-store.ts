/**
 * Comment state for the shell - its own small store beside the canvas
 * store. One API client for both worlds: `marver dev` (api.ts mirror, local profile,
 * poll) and the published serve (collab.ts, sessions, SSE). The shell never branches
 * on which one it is beyond capability flags the endpoints themselves report.
 */
import { FILES_CAP_QUERY, hasContent, parseFilesCap, type FileRef, type FilesCap } from '../../shared/files.ts'
import { create } from 'zustand'
import { asks, asSentBy, replay, type CommentEvent, type Thread } from '../../shared/events.ts'
import { boardPlace, validBoardAnchor, type BoardAnchor } from '../../shared/anchor.ts'
import { COMMENT_FRESH_MS, commentNotice } from '../../shared/comment-notices.ts'
import { mentionPeople, mentionsIn } from './mentions.ts'
import { playPing } from './sound.ts'
import { ROUTE } from '../const.ts'
import { ALL_SCENES, labelOf } from '../../shared/board-tree.ts'
import { UNPLACED } from './hash.ts'
import { api as request, canvasStopped, scoped, stoppedLink, useLink, WS } from './api.ts'
import type { CmdHandle } from './commands.ts'
import { clearSent, clearSentFiles, draftsVolatile } from './drafts.ts'
import * as outbox from './outbox.ts'
import { commentsStored } from './comment-stored.ts'
import { LOCAL, setAccount } from './account.ts'
import { onStorageFull, onWrongAccount, setUploadLimit } from './file-upload.ts'
import type { Pending } from './outbox.ts'
export type { Pending } from './outbox.ts'

/** What the Not on a board view says when asked for a comment: a note needs a board to live on. */
export const NO_COMMENTS_HERE = 'pin it on a board to comment'

/** A first comment being written: on an element of a frame, or on the board itself at a point (spec 48 C). */
export type Draft =
  | { kind: 'frame'; nodeKey: string; frame: string; anchor: unknown; board?: string }
  | { kind: 'board'; board: string; anchor: BoardAnchor; nodeKey?: undefined; frame?: undefined }

export interface Me {
  email: string
  name: string
  avatar?: string
  /** The viewer's own opaque author id on a published canvas - what projected
   *  events carry instead of an email. "Is this mine" compares ids first. */
  id?: string
}

/** The author snapshot a POST carries: the canonical profile, never the opaque
 *  id - that field is server-assigned, and the server refuses it in writes. */
const postAuthor = (me: Me | null): { email: string; name?: string; avatar?: string } | undefined =>
  me ? { email: me.email, name: me.name, ...(me.avatar ? { avatar: me.avatar } : {}) } : undefined

interface CommentsState {
  events: CommentEvent[]              // EVERY board's log, unioned - comments are frame-scoped
  threads: Thread[]                   // derived on every change; each carries its origin board
  board: string | null
  me: Me | null                       // null on published until signed in
  /** The viewer's effective role per board (published) - what makes a locked
   *  capability honest: `view` on a comment board = "not available for you YET". */
  myBoards: Record<string, string> | null
  owner: boolean                      // published owner; only they answer Marver
  local: boolean                      // dev mirror (identity is the local profile)
  connected: boolean                  // dev only: a connect account provides name/email (read-only here)
  commentMode: boolean                // C - picking + composing
  show: boolean                       // Shift+C - pins visible at all
  showAnchor: boolean                 // Shift+T (comment outlines) - light the tagged ELEMENT while its thread is open
  active: string | null               // open thread id
  /** threadId -> when I last opened it; feeds the mention-alert pulse. This
   *  browser only (localStorage) - a per-person server mark is v1.2 territory. */
  mentionSeen: Record<string, number>
  // picked, composing. `board` is captured at pick time - the write must land in the
  // log of the board the user was LOOKING at, however long the composer stays open
  draft: Draft | null
  needsIdentity: boolean              // published viewer tried to comment while signed out
  inviteToken: string | null          // arrived via an invite link - claim flow, token known
  /** dev (spec 31 C.2): the messages this machine's human wrote, per board - the server's record (own.json), never
   *  the email. null until read (or on a published canvas, where the opaque author id decides) */
  ownership: Record<string, Set<string>> | null
  /** what this server's comment API takes (spec 31 C.6): an older published server has no `delete` - the shell hides it;
   *  `files` (0.42): the server stores files - no `files`, no +. 0.43: `uploads` at once, and storage full - the canvas's
   *  (`full`) or this person's (`mineFull`) - set at once by a 507 and read again on focus, after a sign-in and every
   *  10 minutes, so the + comes back when space does */
  caps: { delete: boolean; files?: FilesCap }
  /** Spec 36: every write not yet stored by the server - kept in this browser until it is, shown where it will be. */
  pending: Pending[]
  /** Spec 36: the server said this viewer's session is gone (a 401) - set until a request proves it is back. */
  signedOut: boolean
  /** How this canvas lets a person back in, as the server says: Marver ID or a password (null: dev, or not told yet). */
  signInMode: 'marver-id' | 'password' | null
  /** The comment logs have been read once this visit (or could not be): until then a thread a waiting write belongs to
   *  may still arrive, so nothing may yet call it gone (the outbox bar waits before offering its in-place choices). */
  threadsRead: boolean
  /** Take the signed-out viewer back in: Marver ID through its own pages (nothing is lost - the outbox is on disk), a
   *  password canvas through the dialog, a guest through the gate. */
  signInAgain(): void
  /** Send what waits now (after a sign-in, back online, a Retry). */
  flush(): Promise<void>
  /** Try a refused write again, or let it go - the only way a person's words leave the outbox unsent. */
  retry(key: string): void
  discard(key: string): void

  load(board: string): Promise<void>
  live(board: string): () => void
  /** Fetch a board's log NOW (Live Jam: the daemon just wrote a reply THERE) - same union
   *  path as the poll, so dedup + the reply notification behave identically. ANY board:
   *  notifications must reach the user wherever they are on the canvas. */
  poke(board?: string): void
  /** Read a board's log now and answer whether the read succeeded (spec 28 A4.6 #30): `poke`'s read, awaited, its
   *  events merged - the board, the open thread and a draft stay as they are (never `load`, which clears them first). */
  refresh(board: string): Promise<boolean>
  /** A thread by id, from any board's log - one sweep first when it is not loaded yet. */
  findThread(id: string): Promise<Thread | null>
  /** `board` routes the write to a thread's ORIGIN log; default = the active board. `h` (spec 30): the command behind the
   *  write, ended here on its answer - `done`, `failed signed-out` on a 401, else `failed send-failed`. */
  send(events: CommentEvent[], board?: string, h?: CmdHandle, draftKey?: string, opts?: SendOpts): Promise<boolean>
  /** `files` (0.42): the stored FileRefs to attach - sent only to a server whose capabilities say `files`; words or
   *  files are needed (plan D7). `opts.onRefused`: a local refusal's status, words and `missing` ids (409). */
  create(body: string, h?: CmdHandle, files?: FileRef[], opts?: SendOpts): Promise<void>
  reply(threadId: string, body: string): Promise<void>
  replyOk(threadId: string, body: string, h?: CmdHandle, files?: FileRef[], opts?: SendOpts): Promise<boolean>
  resolve(threadId: string, reopen?: boolean, h?: CmdHandle): Promise<void>
  /** Is this message mine to edit or delete (spec 31 C.2)? Never an agent's; locally the server's record decides, on a
   *  published canvas the original message's opaque author id against /me's. */
  isMine(board: string | undefined, msg: { id: string; author?: { id?: string }; agent?: boolean }): boolean
  /** Edit one of my messages (spec 31 C.3): an `edit` event with the new words, to the thread's own log. */
  /** `files` (0.42): present replaces the message's files (an empty array clears them), absent keeps them */
  edit(threadId: string, msgId: string, body: string, h?: CmdHandle, files?: FileRef[], opts?: SendOpts): Promise<boolean>
  /** Delete one of my messages (spec 31 C.4): a `delete` tombstone, to the thread's own log. */
  remove(threadId: string, msgId: string, h?: CmdHandle): Promise<boolean>
  /** One sweep of every board's log now (after a resolve-all or its Undo). */
  sweep(): Promise<void>
  setMode(on: boolean): void
  setShow(show: boolean): void
  setShowAnchor(on: boolean): void
  setActive(id: string | null): void
  setDraft(d: CommentsState['draft']): void
  signIn(email: string, password: string, h?: CmdHandle): Promise<string | null>
  claim(token: string, password: string, name: string, avatar?: string, h?: CmdHandle): Promise<string | null>
  saveProfile(patch: Partial<Me>, h?: CmdHandle): Promise<string | null>
  dismissIdentity(): void
  /** The admitted viewer's "Ask to comment" - one request into the owner's queue. */
  askToComment(): Promise<boolean>
}

const uuid = () => crypto.randomUUID()
const loadMentionSeen = (): Record<string, number> => {
  try { return JSON.parse(localStorage.getItem(scoped('mv-mention-seen')) ?? '{}') } catch { return {} }
}
const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
/** The order of what this page hears about who is in (plan specs/43 section 8, audit C): every call to the comment API
 *  takes the next tick when it is sent, and a sign-in's or a claim's answer takes one when it arrives (its cookie is set
 *  then). An answer that says who is in - /me, a 401, a sign-in - is taken only if nothing newer has been taken, so a
 *  slow answer about the account that was in never overwrites the one in now. */
let tick = 0
/** One call to the comment API. Only JSON is an answer (spec 36): a page - an old server's sign-in page with its 200,
 *  a proxy's error page - or a body that will not parse is status 0, never `ok`. That 200 page once made a reviewer's
 *  comments look sent (#31). A call with no answer in 20 s is abandoned (thrown) - the outbox sends a write again. `at`: its tick (above). */
const api = async (path: string, body?: unknown, at = ++tick) => {
  const res = await request(path, body === undefined ? { signal: AbortSignal.timeout(20_000) } : {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() },
    body: JSON.stringify(body), signal: AbortSignal.timeout(20_000),
  })
  const data = /json/.test(res.headers.get('content-type') ?? '') ? await res.json().catch(() => null) : null
  return { ok: res.ok && data !== null, status: data === null && res.ok ? 0 : res.status, data: (data ?? {}) as any, at }
}

/** What a refused write said (0.42): the composer marks a chip failed "Upload again" for each `missing` id (409). */
export interface SendRefusal { status: number; error: string; missing?: string[] }
export interface SendOpts {
  onRefused?(r: SendRefusal): void
  /** The account the words were written as (account.ts; a composer's, taken when its send began): the write is queued
   *  or posted only while that account is still the one signed in - another (or none) and nothing is sent, the words
   *  stay in that account's draft (plan specs/43 section 8, Codex code r1 #1). Absent: whoever is in now. */
  as?: string | null
}

/** What the outbox says under a message the server refused for a file it does not have (409 `{ missing }`, D13) when
 *  the server gave no words of its own: the send was touched first, so only a lost volume gets here. */
export const FILE_GONE = 'a file is not on this canvas any more - upload it again'

/** Who this page writes as (account.ts, plan specs/43 section 8): the dev server's one account, a published canvas's
 *  opaque id from `/me` - or nobody known yet (no one signed in, `/me` not answered). A session that ended (`signedOut`)
 *  is still that person's: their words wait for them (spec 36). */
const accountOf = (s: { local: boolean; me: Me | null }): string | null => (s.local || WS ? LOCAL : s.me?.id ?? null)

/** A comment on the board itself named for a notice (spec 48 C): its board, then where on it. */
const onTheCanvas = (t: Thread | undefined, titles: Record<string, string>): string | undefined =>
  t?.board && validBoardAnchor(t.anchor) ? `${labelOf(t.board, titles[t.board])} · ${boardPlace(t.anchor)}` : undefined

/** The drafts' keys (spec 36): a reply per thread; a first comment per board, frame, node and the element picked - or,
 *  on the board itself, per board and point in whole board units (spec 48 C). */
export const replyDraftKey = (threadId: string) => `r:${threadId}`
export const boardDraftPrefix = (board: string) => `board:${board}:`
export const newDraftKey = (d: Draft) => {
  if (d.kind === 'board') return `${boardDraftPrefix(d.board)}${Math.round(d.anchor.at.x)},${Math.round(d.anchor.at.y)}`
  // the element, not the click: where in it, and its measured box, change with every pick of the same element
  // (a note's scope too: a scene note and a frame note on one node can hold the same paragraph)
  const a = (d.anchor ?? null) as { el?: { cssPath?: string; source?: string; note?: string; draw?: { id?: string; at?: unknown } }; pos?: unknown; rect?: unknown } | null
  // a drawing's element by its id; its paper is one draft per drawing node (spec 39 B3) - never one key for the whole canvas
  const draw = a?.el?.draw ? (a.el.draw.id ? `draw:${a.el.draw.id}` : 'draw:paper') : ''
  const id = a?.el ? `${a.el.note ?? ''}|${a.el.cssPath ?? ''}|${a.el.source ?? ''}${draw ? `|${draw}` : ''}` : JSON.stringify(a && typeof a === 'object' ? { ...a, pos: undefined, rect: undefined } : a)
  let h = 0
  for (const c of id) h = (h * 31 + c.charCodeAt(0)) | 0
  return `n:${d.board ?? ''}:${d.frame}:${d.nodeKey}:${(h >>> 0).toString(36)}`
}
const sameAccount = (a: string, b?: string) => !!b && a.trim().toLowerCase() === b.trim().toLowerCase()
/** One person in both: the same email and the same opaque id. */
const sameMe = (a: Me | null, b: Me | null) =>
  !!a && !!b && typeof a.email === 'string' && typeof b.email === 'string' && sameAccount(a.email, b.email) && a.id === b.id
/** The server's clock less this browser's (from /me, spec 36): events are stamped on the server's time, so a reviewer
 *  whose clock runs fast is not refused ("timestamp out of bounds") on every write. */
let skew = 0
const now = () => Date.now() + skew
/** A composer's kept words go when the write that carried them is taken - those words only (drafts.ts clearSent). */
const clearDraftIf = (key: string | undefined, events: CommentEvent[]) => {
  const body = events.find((e) => e.body !== undefined)?.body?.trim()
  if (key && body !== undefined) clearSent(key, body)
  // ...and its files beside them (0.42), only if they are still these files
  const files = events.find((e) => e.files !== undefined)?.files
  if (key && files) clearSentFiles(key, files)
}
/** An identity write and the command behind it (spec 30's `sign-in`, `claim`, `profile-save`): ok → done, the answer
 *  said no → `rejected`, no answer → `api`. */
const identityWrite = async (path: string, body: unknown, h?: CmdHandle) => {
  try {
    const res = await api(path, body)
    if (res.ok) h?.done(); else h?.fail(res.status < 500 ? 'rejected' : 'api')
    return res
  } catch (e) { h?.fail('api'); throw e }
}

export const useComments = create<CommentsState>((set, get) => {
  // replay PER BOARD, then concatenate: replay keys threads by commentId alone, so a
  // (copied, malicious, or just colliding) id in two logs must not merge across boards
  const derive = (events: CommentEvent[], pending: Pending[] = get()?.pending ?? []) => {
    const byBoard = new Map<string, CommentEvent[]>()
    // what waits in the outbox shows where it will be (spec 36): as mine, beside what is stored - never twice
    const stored = new Set(events.map((e) => `${e.board ?? ''}|${e.id}`))
    // (another account's waiting words are shown as theirs - only the signed-in account's carry my id)
    // Words show at once - a comment, a reply, an edit, each marked not sent yet. A resolve, a reopen or a delete
    // waits to be applied until it is stored: a thread that looked resolved, or a message that looked gone, would hide
    // the very mark that says it did not happen (and its Retry).
    const waiting = pending.flatMap((p) => asSentBy(p.events, p.id ?? (sameAccount(p.account, get()?.me?.email) ? get()?.me?.id : undefined)))
      .filter((e) => (e.type === 'create' || e.type === 'reply' || e.type === 'edit') && !stored.has(`${e.board ?? ''}|${e.id}`))
    for (const e of [...events, ...waiting]) {
      const k = e.board ?? ''
      const arr = byBoard.get(k) ?? []
      arr.push(e)
      byBoard.set(k, arr)
    }
    return { events, threads: [...byBoard.values()].flatMap((evs) => replay(evs)) }
  }
  // a static 0.8.1 serve answers every /api/* with 404 - comments simply do not exist
  // there. Latch off after detection so N boards are not swept into 404s every 30s.
  let apiOff = false
  // the boot instant: an event younger than the page can never be "history", so it may
  // notify even before its board's baseline sweep lands (the poke/SSE-beats-load race)
  const bootTs = Date.now()
  // Marver - a Live Jam reply, or a note or reply an agent left from the CLI - that ASKS, arriving
  // AFTER the baseline, raises a persistent bottom-right pill - from ANY board (the store holds
  // every log), keyed on the event id via `union`'s fresh filter so it fires exactly once. The
  // pill's board is the THREAD's origin board, so View can navigate there. One ping per batch. A
  // reply that does not ask raises nothing (spec 27): it is read in its thread. A jam job whose
  // final block asks what its opening line already said re-flags that line (an edit carrying
  // `asks`): the question gets its notice.
  const notice = (e: CommentEvent) => {
    const s = get()
    if (!s.local && s.signedOut) return null
    const t = s.threads.find((t) => t.board === e.board && (t.id === (e.parentId ?? e.commentId) || t.replies.some((r) => r.id === e.commentId)))
    return commentNotice(e, t, s.me, s.local, s.owner)
  }
  const notifyAgent = (fresh: CommentEvent[]) => {
    const news = fresh.flatMap((e) => {
      if (notice(e) !== 'question') return []
      if (e.type === 'reply' || e.type === 'create') return [{ e, threadId: e.parentId ?? e.commentId ?? '', body: e.body, ask: asks(e, e.type === 'create') }]
      if (e.type !== 'edit' || e.asks !== true) return []
      const t = get().threads.find((t) => t.id === e.commentId || t.replies.some((r) => r.id === e.commentId))
      return t ? [{ e, threadId: t.id, body: (t.id === e.commentId ? t : t.replies.find((r) => r.id === e.commentId))?.body, ask: true }] : []
    })
    // only a question interrupts (spec 27): a reply that says it is done is read in its thread, and
    // the sidebar marks its frame - no notice, no ping
    // one notice per batch: a jam job's questions (`jam-<batch>-m<n>`) fold into one, the rest under it
    const questions = news.filter((n) => n.ask)
    if (!questions.length) return
    const groups = new Map<string, typeof questions>()
    for (const n of questions) { const k = /^jam-(.+)-m\d+$/.exec(n.e.id)?.[1] ?? n.e.id; groups.set(k, [...(groups.get(k) ?? []), n]) }
    const asking = [...groups].map(([batch, g]) => ({ ...g[g.length - 1], batch, rest: g.slice(0, -1) }))
    void import('./store.ts').then(({ useStore }) => {
      const s = useStore.getState()
      // a batch whose notice is already up folds in quietly: one ping per batch, like one notice
      if (asking.some((n) => !s.toasts.some((t) => t.jam?.batch === n.batch))) playPing()
      // the FRAME is the news: resolve the reply's thread -> frame -> manifest title + intent
      const noteOf = ({ e, threadId, body }: { e: CommentEvent; threadId: string; body?: string }) => {
        const t = get().threads.find((t) => t.id === threadId)
        const entry = t?.frame ? s.manifest?.frames.find((f) => f.id === t.frame) : undefined
        return {
          threadId, board: t?.board ?? e.board ?? get().board ?? '', ts: e.ts,
          preview: (body ?? '').replace(/\s+/g, ' ').slice(0, 90),
          frame: t?.frame, frameTitle: entry?.title ?? t?.frame ?? onTheCanvas(t, s.boardTitles), intent: entry?.intent,
        }
      }
      // a batch's other questions ride under its notice - View walks through them
      for (const n of asking) s.jamToast({ ...noteOf(n), batch: n.batch, ...(n.rest.length ? { stack: n.rest.map((r) => ({ ...noteOf(r), batch: n.batch })) } : {}) })
    })
  }
  // A HUMAN's fresh comment that concerns me raises the same pill the agent
  // gets, person-first: a mention of me anywhere, or a reply in a thread I am
  // part of. Same freshness rules as notifyAgent; one ping per batch, not per
  // event - a burst must not become a drum roll.
  const notifyHuman = (fresh: CommentEvent[]) => {
    const notes = fresh.flatMap((e) => {
      const kind = notice(e)
      return kind === 'reply' || kind === 'mention' ? [{ e, kind }] : []
    })
    if (!notes.length) return
    playPing()
    void import('./store.ts').then(({ useStore }) => {
      const s = useStore.getState()
      for (const { e, kind } of notes) {
        const threadId = e.type === 'reply' ? e.parentId! : e.commentId!
        const t = get().threads.find((t) => t.id === threadId)
        const entry = t?.frame ? s.manifest?.frames.find((f) => f.id === t.frame) : undefined
        s.jamToast({
          threadId, board: t?.board ?? e.board ?? get().board ?? '', ts: e.ts, kind, author: e.agent ? { name: 'Marver' } : e.author,
          preview: (e.body ?? '').replace(/\s+/g, ' ').slice(0, 90),
          frame: t?.frame, frameTitle: entry?.title ?? t?.frame ?? onTheCanvas(t, s.boardTitles), intent: entry?.intent,
        })
      }
    })
  }
  // events are append-only everywhere, so union is ALWAYS safe - the one rule is the
  // baseline, PER BOARD: a board's first successful read must never replay its history
  // as notifications (the switcher list can arrive after the first sweep, so a global
  // flag would announce a late board's whole past as news)
  const baselinedBoards = new Set<string>()
  // dedup by (board, id): the same id in two DIFFERENT logs is two events, never one
  const key = (e: CommentEvent) => `${e.board ?? ''}|${e.id}`
  const union = (events: CommentEvent[]) => {
    const have = new Set(get().events.map(key))
    // dedupe within the batch too - a union-merged log can carry a duplicated line
    const fresh = events.filter((e) => !have.has(key(e)) && (have.add(key(e)), true))
    if (!fresh.length) return
    set(derive([...get().events, ...fresh]))
    const news = fresh.filter((e) => (get().local || Math.abs(now() - e.ts) <= COMMENT_FRESH_MS) && ((e.board && baselinedBoards.has(e.board)) || e.ts > bootTs))
    notifyAgent(news)
    notifyHuman(news)
  }
  /** Legacy logs (0.8.0 clients never sent `board`) get it from the endpoint they came
   *  from - without it, replies to their threads would route to whatever board is open. */
  const stamped = (events: CommentEvent[] | undefined, board: string): CommentEvent[] =>
    (events ?? []).map((e) => (e.board ? e : { ...e, board }))
  /** Every board that could hold a log: the switcher list plus the active board -
   *  the sum of what this client can navigate to - and the old all-scenes log, whose threads
   *  outlive their board (spec 26) until a published canvas says it has none. Transport
   *  failure = just the active board; the next sweep widens again. */
  let allScenesOff = false
  const watchNames = async (): Promise<string[]> => {
    const names = new Set<string>(allScenesOff ? [] : [ALL_SCENES])
    try {
      const { fetchBoardNames } = await import('./store.ts')
      for (const n of await fetchBoardNames()) names.add(n)
    } catch { /* keep what we have */ }
    const b = get().board
    if (b && b !== UNPLACED) names.add(b)
    return [...names]
  }
  /** One sweep across every board's log - the notification feed and the frame-scoped
   *  thread state are the same fetch. Boards baseline AFTER their events land. */
  const fetchAll = async () => {
    if (apiOff) return
    const names = await watchNames()
    const results = await Promise.all(names.map((n) =>
      api(`comments/${n}`).then((r) => {
        if (n === ALL_SCENES && r.status === 404) allScenesOff = true   // a canvas published before 0.25 serves none
        heard(r)
        return r.ok ? stamped(r.data.events as CommentEvent[] | undefined, n) : null
      }, () => null)))
    union(results.flatMap((evs) => evs ?? []))
    names.forEach((n, i) => { if (results[i] !== null) baselinedBoards.add(n) })
    if (get().local) await readOwnership()
  }
  /** dev: the messages this machine's human wrote (spec 31 C.2) - read with each sweep; a 404 (an older server) leaves
   *  none mine, so nothing offers an edit the server would refuse */
  const readOwnership = async () => {
    try {
      const r = await request('comment-ownership', { headers: { 'x-mv-c': csrf() } })
      if (!r.ok) return
      const b = await r.json() as { boards?: Record<string, string[]> }
      // (no prototype: a board may be called `constructor`)
      const next: Record<string, Set<string>> = Object.create(null)
      for (const [k, ids] of Object.entries(b.boards ?? {})) if (Array.isArray(ids)) next[k] = new Set(ids)
      // what this page wrote since stays mine (its sweep may have read the file a moment before the write)
      for (const [k, ids] of Object.entries(get().ownership ?? {})) for (const id of ids) (Object.hasOwn(next, k) ? next[k] : (next[k] = new Set())).add(id)
      set({ ownership: next })
    } catch { /* the next sweep */ }
  }
  /** The server's capabilities (spec 31 C.6): only a JSON answer that says `delete` counts - an older server's 404 or
   *  gate page is an older server. Asked with `FILES_CAP_QUERY` (0.43, Codex code r1 #7): a server offers files only to
   *  a shell that says it names its account on every file write - a 0.42 shell, which does not, is never offered them. */
  const readCaps = async () => {
    try {
      const r = await request(`capabilities?${FILES_CAP_QUERY}`)
      const b = r.ok && (r.headers.get('content-type') ?? '').includes('application/json') ? await r.json() as { delete?: unknown; files?: unknown } : null
      const files = parseFilesCap(b?.files)
      setUploadLimit(files?.uploads)
      set({ caps: { delete: b?.delete === true, ...(files ? { files } : {}) } })
    } catch { /* keep what we have */ }
  }

  /** The tick (above) of the answer this page's `me` and `signedOut` come from, and of the latest /me sent. */
  let held = 0
  let meAsked = 0
  /** May an answer sent (a sign-in's: arrived) at `at` say who is in? Only if nothing newer was taken - then it is. */
  const fresher = (at: number) => { if (at < held) return false; held = at; return true }
  /** What every answer says about the session (spec 36 §4): a 401 is signed out, said at once - by the poll, the live
   *  stream, a send - so a reviewer learns it before writing, not after. Only /me or a stored write says it is back. */
  const heard = (r: { status: number; data: any; at: number }) => {
    if (r.status !== 401 || get().local) return
    // a 401 for a call sent before a newer answer was taken (a sign-in since) says nothing about now
    if (!fresher(r.at)) return
    const mode = r.data?.signIn === 'marver-id' || r.data?.signIn === 'password' ? r.data.signIn : get().signInMode
    if (!get().signedOut || mode !== get().signInMode) set({ signedOut: true, signInMode: mode ?? 'password' })
  }
  /** The outbox as this page shows it: what storage and this page hold, re-read after every change. */
  const showOutbox = () => { const list = outbox.list(); set({ pending: list, ...derive(get().events, list) }) }
  /** Post one waiting write - the one dispatcher, for a first send and every retry alike. `stored`: the server answered
   *  200 with JSON `accepted` (a resend it already holds answers 0: ids are idempotent). `wait`: signed out, down, a
   *  page, no answer, another account signed in - kept, sent again. `refused`: a 4xx that will not change on retry -
   *  kept with its reason, under its message, until the person retries or lets it go. */
  const post = async (p: Pending): Promise<'stored' | 'wait' | 'refused'> => {
    let r: Awaited<ReturnType<typeof api>>
    // `as`: the account that wrote it - the server refuses it under any other session (another tab may have signed in
    // as someone else; this one's `me` would not know)
    try { r = await api(`comments/${p.board}`, { events: p.events, as: p.account }) } catch { return 'wait' }
    heard(r)
    if (r.status === 200 && r.ok && typeof r.data?.accepted === 'number') {
      // stored first, then out of the outbox: the message never blinks. Mine only if I am still the one who wrote it
      // (an answer can arrive after another account signed in).
      union(asSentBy(p.events, p.id ?? (sameAccount(p.account, get().me?.email) ? get().me?.id : undefined)))
      outbox.drop(p.key)
      showOutbox()
      // back in - unless something newer than this write's call has said otherwise since (a 401, another sign-in)
      if (get().signedOut && r.at >= held) set({ signedOut: false })
      return 'stored'
    }
    if (r.status === 403 && r.data?.code === 'csrf') { void api('me').catch(() => {}); return 'wait' }   // /me mends mv_c
    if (r.status === 409 && r.data?.code === 'account') { void identify(); return 'wait' }               // who is in, now?
    if (r.status >= 400 && r.status < 500 && r.status !== 401 && r.status !== 408 && r.status !== 429) {
      // a late answer for an entry already stored or let go (here or in another tab) changes nothing
      if (!outbox.list().some((x) => x.key === p.key)) return 'stored'
      // a file the canvas does not have (D13): refused as any other write - kept here with its words, Retry and Discard;
      // nothing moves back into a composer
      outbox.put({ ...p, refused: String(r.data?.error ?? (Array.isArray(r.data?.missing) ? FILE_GONE : 'refused')) })
      showOutbox()
      return 'refused'
    }
    return 'wait'
  }
  /** Send what waits, oldest first, for the account signed in now. A `wait` ends the round: the next comes on the
   *  timer, on focus, on `online`, after a sign-in, at the next load. */
  // One round at a time, in order: a first send and a retry go through the same queue, so a reply never overtakes
  // the thread it answers, and no entry is posted twice at once. A call while a round runs waits for one more round.
  let round: Promise<void> = Promise.resolve()
  let queued = false
  const runRound = async () => {
    queued = false
    if (get().local || apiOff) return
    for (const p of outbox.list()) {
      if (p.refused || !sameAccount(p.account, get().me?.email)) continue
      if (!outbox.list().some((x) => x.key === p.key)) continue   // stored or let go in another tab meanwhile
      if (await post(p) === 'wait') break
    }
  }
  const flush = (): Promise<void> => {
    if (!queued) { queued = true; round = round.then(runRound, runRound) }
    return round
  }
  /** Ask the server who this is - until it has answered once (an outage at load must not leave the tab unknown for
   *  the visit), and while signed out (a sign-in in another tab is noticed here). */
  let known = false
  const identify = async () => {
    const at = ++tick
    meAsked = at
    const me = await api('me', undefined, at).catch(() => null)
    if (!me) return
    if (me.status === 404) { apiOff = true; known = true; return }   // static serve: no comments API at all
    // stale (audit C): another /me was sent since - its answer is the one to take - or a newer answer was taken (a
    // sign-in here, a 401): this one would make the page someone it no longer is
    if (at !== meAsked || !fresher(at)) return
    if (me.ok) { known = true; adoptMe(me.data); return }
    if (me.status >= 400 && me.status < 500) known = true
    if (me.status === 401) {
      if (me.data?.signIn === 'marver-id' || me.data?.signIn === 'password') set({ signInMode: me.data.signIn })
      // a guest on a password canvas is signed out by nature; it is NEWS for someone who was in, or left words waiting
      if (get().me || get().pending.length) heard(me)
    }
  }
  const probe = async () => {
    if (get().local || apiOff) return
    // while a write waits for another account than mine, ask who is in: that account may be back (another tab)
    const forOther = get().pending.some((p) => !p.refused && !sameAccount(p.account, get().me?.email))
    if (!known || get().signedOut || forOther) await identify()
    if (get().pending.some((p) => !p.refused)) await flush()
  }
  /** /me's answer, taken in: who I am, my boards, the server's clock and how this canvas signs people in. Another account
   *  than before (a sign-in in another tab) reads the capabilities again: storage full is per person. Only ever the
   *  newest answer (identify): `me` is taken whole from it, its email and id together. */
  const adoptMe = (d: any) => {
    if (typeof d.now === 'number') skew = d.now - Date.now()
    const was = get().me?.id
    if (was && typeof d.id === 'string' && d.id !== was) { capsAt = 0; queueMicrotask(() => { void refreshCaps() }) }
    set({
      me: d.user ? { ...d.user, ...(d.id ? { id: d.id } : {}) } : null,
      myBoards: d.boards && typeof d.boards === 'object' ? d.boards : null,
      local: !!d.local, owner: d.role === 'owner', connected: !!d.connected,
      ...(d.signIn === 'marver-id' || d.signIn === 'password' ? { signInMode: d.signIn } : {}),
      ...(d.user ? { signedOut: false } : {}),
    })
    set(derive(get().events))   // waiting words become mine once I am known
  }
  /** A sign-in's (or a claim's) answer: the session its cookie set is the newest word on who is in - a /me or a 401 sent
   *  before it is stale (audit C). `me` whole from it; then /me again for what it does not carry (the boards). */
  const signedIn = (d: any, also: Partial<CommentsState> = {}) => {
    fresher(++tick)
    set({ me: { ...d.user, ...(d.id ? { id: d.id } : {}) }, owner: d.role === 'owner', needsIdentity: false, signedOut: false, ...also })
    set(derive(get().events))   // waiting words of this account become mine
    void get().flush()
    capsAt = 0; void refreshCaps(true)
  }
  /** Into the outbox, and its composer's words out of the drafts - in one synchronous step, so no reload, redirect or
   *  unmount can leave the same words both waiting and in a composer (sent twice), or in neither. */
  const keep = (board: string, events: CommentEvent[], draftKey?: string, as?: string | null): Pending | null => {
    // written as another account than the one in now (it changed while the send was on its way): never queued as this one
    if (as !== undefined && as !== accountOf(get())) return null
    // the writer's opaque id rides along: an answer that comes after another account signed in still marks it theirs
    const p: Pending = { key: uuid(), board, events, account: get().me?.email ?? '', ...(get().me?.id ? { id: get().me!.id } : {}), at: Date.now() }
    outbox.put(p)
    clearDraftIf(draftKey, events)
    showOutbox()
    return p
  }
  /** The capabilities asked again (0.43): storage full - the canvas's or this person's - is per person and changes as
   *  space is used and freed, so the + follows it. On focus (with who is in: another tab may have signed in as someone
   *  else), after a sign-in and every 10 minutes - a published canvas only (a dev server's are read with each load). */
  let capsAt = 0
  const refreshCaps = async (who = false) => {
    if (get().local || apiOff || !known || Date.now() - capsAt < 3_000) return
    capsAt = Date.now()
    if (who) await identify()
    await readCaps()
  }
  if (typeof window !== 'undefined') {
    setInterval(() => { void probe() }, 10_000)
    setInterval(() => { capsAt = 0; void refreshCaps() }, 10 * 60_000)
    window.addEventListener('online', () => { void probe() })
    window.addEventListener('focus', () => { void probe(); void refreshCaps(true) })
    // a file write refused as another account's: who is in now? (the drafts and composers follow the answer)
    onWrongAccount(() => { void identify() })
    // another tab of this canvas sent, kept or discarded something: this one shows the same outbox
    window.addEventListener('storage', (e) => { if (outbox.isOutboxKey(e.key)) showOutbox() })
    // A published canvas asks before the tab closes only when leaving would LOSE words: what storage would not take
    // (a full quota, a private window). Everything else - the outbox, the drafts - is on disk and comes back at the next
    // visit, so asking would only be in the way: in the Mac app a page's refusal has no "Leave" answer at all, and a
    // tab holding one unsent comment could not be closed, nor the app quit or updated (spec 36, app check 25 Nov).
    // Dev has its own guard.
    window.addEventListener('beforeunload', (e) => {
      if (get().local || !(outbox.volatile() || draftsVolatile())) return
      e.preventDefault(); e.returnValue = ''
    })
  }

  const restored = outbox.list()
  return {
    // what waits from an earlier visit shows at once - before any server answer (a pending-only thread included)
    pending: restored, ...derive([], restored), signedOut: false, signInMode: null, threadsRead: false,
    board: null, me: null, myBoards: null, owner: false, local: false, connected: false,
    mentionSeen: loadMentionSeen(),
    commentMode: false, show: true, showAnchor: true, active: null, draft: null, needsIdentity: false, inviteToken: null,
    ownership: null, caps: { delete: false },

    poke(board) {
      const b = board ?? get().board
      if (!b || apiOff || b === UNPLACED) return
      void api(`comments/${b}`).then((r) => {
        if (!r.ok) return
        union(stamped(r.data.events, b))   // brand-new events still notify via the bootTs rule
        baselinedBoards.add(b)
      })
    },

    async refresh(board) {
      if (!board || apiOff || board === UNPLACED) return false
      try {
        const r = await api(`comments/${board}`)
        if (!r.ok) return false
        union(stamped(r.data.events, board))
        baselinedBoards.add(board)
        return true
      } catch { return false }
    },

    async load(board) {
      // threads are frame-scoped and global - a board switch keeps them all (the same
      // frame on another board keeps its pins); only the open card and a draft reset
      if (get().board !== board) set({ board, active: null, draft: null, ...(board === UNPLACED ? { commentMode: false } : {}) })
      else set({ board })
      // /me is asked again while it has no answer (a redeploy's 502, no network) - here a few times, then by the 10 s
      // probe until it answers: one bad moment at load must not leave the tab signed out for the visit (spec 36 §4)
      for (const wait of [0, 2_000, 5_000]) {
        if (wait) await new Promise((r) => setTimeout(r, wait))
        await identify()
        if (known) break
      }
      if (apiOff) { set({ threadsRead: true }); return }
      try { await readCaps(); await fetchAll() } finally { set({ threadsRead: true }) }
      void flush()
      // mark-seen: the board was actually PRESENTED (load runs on open, never
      // from the background poll), so the viewer's unread mark advances - the
      // front door's counter moves on this and nothing else (02-home §4)
      if (!get().local && get().me) void api('seen', { board }).catch(() => {})
    },

    /** Liveness: SSE on the published serve; dev has no event rail (its sync loop
     *  writes files) so it polls only - an EventSource there would 404-retry forever. */
    live(board) {
      const stops: (() => void)[] = []
      let es: EventSource | null = null
      const wantSSE = () => {
        if (es || get().local || apiOff) return
        es = new EventSource(`${ROUTE}/api/events`)
        es.addEventListener('comment', (e) => {
          try {
            const { board: b, ev } = JSON.parse((e as MessageEvent).data)
            // every board: notifications reach the viewer anywhere (envelope names the log)
            union(stamped([ev], typeof b === 'string' ? b : ''))
          } catch { /* ignore */ }
        })
        es.addEventListener('resync', () => { void get().load(board) })
        // EventSource retries itself - until an answer that is not a stream (a 401 once the session is gone) closes it
        // for good. Then it is opened again in 30 s, so a viewer back in gets live comments again (spec 36 §4).
        es.onerror = () => {
          if (es?.readyState !== EventSource.CLOSED) return
          es = null
          const t = setTimeout(wantSSE, 30_000)
          stops.push(() => clearTimeout(t))
        }
      }
      // `local` is only known once load() has answered - defer the SSE decision past it
      const t = setTimeout(wantSSE, 1500)
      stops.push(() => { clearTimeout(t); es?.close() })
      const poll = () => { if (get().board === board) void fetchAll() }
      const iv = setInterval(poll, 30_000)
      const onFocus = () => poll()
      window.addEventListener('focus', onFocus)
      stops.push(() => { clearInterval(iv); window.removeEventListener('focus', onFocus) })
      return () => stops.forEach((f) => f())
    },

    async send(events, board, h, draftKey, opts) {
      const target = board ?? get().board
      if (!target) { h?.fail('send-failed'); return false }
      // files go only to a server that said it stores them (0.42): an older server would drop them or refuse the batch
      if (events.some((e) => e.files !== undefined) && !get().caps.files) { h?.fail('send-failed'); return false }
      // stamp the origin board BEFORE the POST: the dev server fills it at origin, but
      // the published server stores events as sent - an unstamped event would come back
      // board-less on the next load and its replies could then route to the wrong log.
      // Stamping client-side keeps the stored bytes and the optimistic copy identical.
      const stamped = events.map((e) => ({ ...e, board: e.board ?? target }))
      // published (spec 36 §3): into the outbox, then posted by the one dispatcher. Taken = true: the words left the
      // composer and wait under their message ("Sending…", "Not sent yet", or refused with Retry and Discard).
      if (!get().local && !apiOff) {
        if (!get().me) { h?.fail('signed-out'); get().signInAgain(); return false }   // no account to write as: sign in first
        const p = keep(target, stamped, draftKey, opts?.as)
        if (!p) { h?.cancel('account'); return false }
        await flush()
        const left = outbox.list().find((x) => x.key === p.key)
        if (!left) h?.done(); else h?.fail(left.refused ? 'send-failed' : 'queued')
        return true
      }
      if (opts?.as !== undefined && opts.as !== accountOf(get())) { h?.cancel('account'); return false }
      const res = await api(`comments/${target}`, { events: stamped }).catch((e: unknown) => { h?.fail('send-failed'); throw e })
      if (res.status === 401) { h?.fail('signed-out'); set({ needsIdentity: true }); return false }
      // any other refusal gets said out loud - a silent dead Enter key reads as a bug
      // (the canonical case: a signed-in viewer on a read-only board)
      if (!res.ok) {
        h?.fail('send-failed')
        const d = res.data as { error?: unknown; missing?: unknown }
        opts?.onRefused?.({ status: res.status, error: String(d?.error ?? 'comment rejected'), ...(Array.isArray(d?.missing) ? { missing: d.missing.filter((x): x is string => typeof x === 'string') } : {}) })
        const { useStore } = await import('./store.ts')
        useStore.getState().toast(String((res.data as any)?.error ?? 'comment rejected'))
      }
      // union only what the server took - a rejected send must not leave phantoms; the
      // store is global now, so an accepted write lands regardless of the viewed board
      // (client ids keep the eventual SSE/poll echo idempotent)
      if (res.ok) {
        // published: the copy kept here wears my opaque id, as the server's projection of it will (spec 31 C.2, Codex
        // r2) - the echo is a duplicate by id and dropped, so without it this message would not be mine until a reload
        union(get().local ? stamped : asSentBy(stamped, get().me?.id))
        // a message this page just wrote is mine (spec 31 C.2) - the server recorded it with the write
        if (get().local) {
          const mine = stamped.filter((e) => (e.type === 'create' || e.type === 'reply') && e.commentId)
          if (mine.length) {
            const own: Record<string, Set<string>> = Object.assign(Object.create(null), get().ownership ?? {})
            own[target] = new Set([...(Object.hasOwn(own, target) ? own[target] : []), ...mine.map((e) => e.commentId!)])
            set({ ownership: own })
          }
        }
        // a capture recording now keeps what was written meanwhile (spec 40 10.13) - stored, so told now
        commentsStored(stamped, target)
        // dev: stored, so its composer's kept words go - only if they are still these words (a newer comment may be
        // being written in the same place by now)
        clearDraftIf(draftKey, stamped)
        h?.done()
      }
      return res.ok
    },

    async create(body, h, files, opts) {
      const { draft, me } = get()
      if (!draft || !hasContent({ body, files })) { h?.fail('send-failed'); return }
      const id = uuid()
      const mentions = mentionsIn(body.trim(), mentionPeople(get().events, me ?? undefined))
      // a comment on the board names no frame and no node (the server refuses one that does)
      const ok = await get().send([{
        id: uuid(), ts: now(), type: 'create', commentId: id,
        ...(draft.kind === 'frame' ? { nodeKey: draft.nodeKey, frame: draft.frame } : {}), anchor: draft.anchor,
        author: postAuthor(me), body: body.trim(), ...(mentions ? { mentions } : {}), ...(files?.length ? { files } : {}),
      }], draft.board, h, newDraftKey(draft), opts)
      // only the composer that sent it closes: another opened since (on the same element) keeps its words
      if (ok && get().draft === draft) set({ draft: null, active: id, commentMode: false })
    },

    async reply(threadId, body) { await get().replyOk(threadId, body) },
    async replyOk(threadId, body, h, files, opts) {
      if (!hasContent({ body, files })) { h?.fail('send-failed'); return false }
      // route to the thread's ORIGIN log - the viewer may be reading it from another
      // board (frame-scoped display); a reply landing in the wrong log would fork it
      const origin = get().threads.find((t) => t.id === threadId)?.board
      const mentions = mentionsIn(body.trim(), mentionPeople(get().events, get().me ?? undefined))
      return get().send([{
        id: uuid(), ts: now(), type: 'reply', commentId: uuid(), parentId: threadId,
        author: postAuthor(get().me), body: body.trim(), ...(mentions ? { mentions } : {}), ...(files?.length ? { files } : {}),
      }], origin, h, replyDraftKey(threadId), opts)
    },

    async resolve(threadId, reopen = false, h) {
      const origin = get().threads.find((t) => t.id === threadId)?.board
      // `comment-resolve`'s one code: a resolve refused for any reason did not send
      const sent = await get().send([{ id: uuid(), ts: now(), type: reopen ? 'reopen' : 'resolve', commentId: threadId }], origin)
        .catch((e: unknown) => { h?.fail('send-failed'); throw e })
      if (sent) h?.done(); else h?.fail('send-failed')
    },

    isMine(board, msg) {
      if (msg.agent) return false
      const { local, ownership, me } = get()
      if (local) return !!board && !!ownership && Object.hasOwn(ownership, board) && ownership[board].has(msg.id)
      return !!me?.id && !!msg.author?.id && msg.author.id === me.id
    },

    async edit(threadId, msgId, body, h, files, opts) {
      const words = body.trim()
      // words, files or both (plan D7): files absent keeps the message's own
      const t = get().threads.find((x) => x.id === threadId)
      const kept = files ?? (t?.id === msgId ? t.files : t?.replies.find((r) => r.id === msgId)?.files)
      if (!hasContent({ body: words, files: kept })) { h?.fail('send-failed'); return false }
      const origin = t?.board
      return get().send([{ id: uuid(), ts: now(), type: 'edit', commentId: msgId, author: postAuthor(get().me), body: words, ...(files !== undefined ? { files } : {}) }], origin, h, undefined, opts)
    },

    async remove(threadId, msgId, h) {
      const origin = get().threads.find((t) => t.id === threadId)?.board
      const ok = await get().send([{ id: uuid(), ts: now(), type: 'delete', commentId: msgId, author: postAuthor(get().me) }], origin, h)
      // a deleted first comment with nothing under it is gone: its card closes
      if (ok && get().active === threadId && !get().threads.some((t) => t.id === threadId)) set({ active: null })
      return ok
    },

    async sweep() { await fetchAll() },

    async findThread(id) {
      if (!get().threads.some((t) => t.id === id)) await fetchAll()
      return get().threads.find((t) => t.id === id) ?? null
    },

    // the Not on a board view shows threads but takes no new ones (spec 26): a note needs a board
    // never on while the canvas is stopped (spec 28 A1.11): a comment picked could not be sent
    setMode(on) {
      if (on && (get().board === UNPLACED || canvasStopped())) return
      // a published viewer with no account has nobody to write as: sign in first, not a composer whose words could
      // never be sent (spec 36)
      if (on && !get().local && !apiOff && known && !get().me) { get().signInAgain(); return }
      set({ commentMode: on, ...(on ? { show: true } : { draft: null }) })
    },
    setShow(show) { set({ show }) },
    setShowAnchor(showAnchor) { set({ showAnchor }) },
    setActive(active) {
      // opening a thread is SEEING it - the mention pulse for it stops here
      if (active) {
        const mentionSeen = { ...get().mentionSeen, [active]: Date.now() }
        try { localStorage.setItem(scoped('mv-mention-seen'), JSON.stringify(mentionSeen)) } catch { /* private mode */ }
        set({ active, mentionSeen })
      } else set({ active })
    },
    setDraft(draft) {
      const board = draft ? draft.board ?? get().board ?? undefined : undefined
      if (board === UNPLACED || (draft?.kind === 'board' && !board)) return
      set({ draft: draft ? { ...draft, board } as Draft : null })
    },
    dismissIdentity() { set({ needsIdentity: false }) },   // inviteToken survives dismissal - commenting later reopens the claim

    async signIn(email, password, h) {
      const res = await identityWrite('auth/signin', { email, password }, h)
      if (!res.ok || !res.data?.user) return res.data?.error ?? 'sign-in failed'
      signedIn(res.data)
      return null
    },
    async claim(token, password, name, avatar, h) {
      const res = await identityWrite('auth/claim', { token, password, name, avatar }, h)
      if (!res.ok || !res.data?.user) return res.data?.error ?? 'claim failed'
      signedIn(res.data, { inviteToken: null })
      return null
    },
    async saveProfile(patch, h) {
      const was = get().me
      const res = await identityWrite('profile', patch, h)
      if (!res.ok) return res.data?.error ?? 'could not save - try again'
      // the answer (`publicUser`) carries no opaque id: the account stays the one it was (r2 #33) - a profile change
      // never makes this page someone else, nor unknown. Taken only for the person it was written as, still the one in
      // (audit C): another account signed in meanwhile - here, or in another tab, so the write went as theirs - and the
      // answer is not this page's; who is in is asked instead. (A dev server has one person.)
      const user = res.data?.user as Me | undefined
      if (!get().local && (!was || !user || !sameMe(get().me, was) || !sameMe({ ...user, id: was.id }, was))) {
        void identify()
        return 'signed in as someone else now - check who is in and try again'
      }
      // a /me sent before this write would bring the old profile back: it is older than this answer
      held = Math.max(held, res.at)
      set({ me: { ...res.data.user, ...(was?.id ? { id: was.id } : {}) } })
      return null
    },
    signInAgain() {
      const { signInMode } = get()
      if (signInMode === 'marver-id') {
        // Marver ID signs in through its own pages: the tab leaves and comes back to this board. Nothing is lost on the
        // way - the outbox and the drafts are on disk, and the canvas sends them when it is back.
        location.assign(`${ROUTE}/id/start${location.hash ? `?next=${encodeURIComponent(location.hash)}` : ''}`)
        return
      }
      // a password canvas: the dialog, here - it works for a member whose session ended and for a guest alike
      set({ needsIdentity: true })
    },
    flush,
    retry(key) {
      const p = outbox.list().find((x) => x.key === key)
      if (!p) return
      outbox.put({ ...p, refused: undefined })
      showOutbox()
      void flush()
    },
    discard(key) { outbox.drop(key); showOutbox() },

    async askToComment() {
      const res = await api('request-access', { requestedRole: 'comment' })
      return res.ok
    },
  }
})

// who this page writes as (account.ts): told on every change, so the drafts, the uploads and every composer follow it
setAccount(accountOf(useComments.getState()))
useComments.subscribe((s) => setAccount(accountOf(s)))
// a 507 (plan specs/43 section 8): the + goes off at once - the canvas's storage, or this person's own space
onStorageFull((code) => {
  const { caps } = useComments.getState()
  if (!caps.files || caps.files[code === 'mine' ? 'mineFull' : 'full']) return
  useComments.setState({ caps: { ...caps, files: { ...caps.files, ...(code === 'mine' ? { mineFull: true } : { full: true }) } } })
})

// the canvas stopped (spec 28 A1.11): comment mode goes off - a pick could open only a comment that cannot be
// sent. A comment being written stays, words and all.
useLink.subscribe((l, p) => {
  if (stoppedLink(l.link) && !stoppedLink(p.link) && useComments.getState().commentMode && !useComments.getState().draft) useComments.getState().setMode(false)
})

// dev-only debug handle - the canvas store exposes the same
if (typeof window !== 'undefined' && (import.meta as any).env?.DEV) (window as any).__mvComments = useComments

/** Initials + deterministic hue for avatarless authors - the whole fallback ladder.
 *  Hue keys on the stable identity: email locally, the opaque id when projected. */
export const avatarFallback = (author?: { email?: string; id?: string; name?: string }) => {
  const name = author?.name || author?.email || '?'
  // the unset dev default ("You", no account) renders in the COMMENT green - it's the mode's
  // own hue, not a fake identity color, until a real profile is set
  if (name === 'You' && !author?.email && !author?.id) return { initials: 'Y', hue: 131 }
  const initials = name.split(/\s+/).map((w) => w[0]).slice(0, 2).join('').toUpperCase()
  let h = 0
  for (const c of (author?.email || author?.id || name)) h = (h * 31 + c.charCodeAt(0)) % 360
  return { initials, hue: h }
}
