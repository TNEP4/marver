/**
 * The collaboration API - mounted by serve under /__mv/api/* when
 * MARVER_DATA_DIR is set. Everything sits BEHIND the gate (the password stays the
 * outer READ boundary); accounts subdivide rights within it.
 *
 * Mutation protection (isolation path b): double-submit cookie. The shell
 * gets a JS-readable random cookie (mv_c) and must echo it in the x-mv-c header on
 * every POST; cross-origin pages and opaque-origin frames cannot read it. This stops
 * third-party pages cold; a frame in the user's own repo is trusted v1 - stated
 * plainly in the docs, replaced by real frame isolation in v1.1 without route changes.
 *
 * Live rail: SSE with a per-boot monotonic seq as the event id and a replay ring; a
 * reconnect inside the ring resumes seamlessly, anything else gets `resync` (client
 * refetches - logs are tiny). Heartbeat every 240s clears proxy idle cuts.
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { appendEvents, contentless, legacyExposure, listBoards, liveFileIds, readLog, type CommentEvent } from './comments.ts'
import { checkMessageFiles, MISSING, parseFilesTarget, publishedStore, putFile, refuse, Refusal, removeOrphans, serveFile, sweepFileTemps, touchFile, touchPut, uploadedBy, filesCapability, withLockAsync, type Store } from './files.ts'
import { AS_HEADER, asksFiles, FILE_LIMITS, hasContent, TOUCH_HEADER, validFileRefs } from '../shared/files.ts'
import { claimInvite, createInvite, inviteInfo, issueDeviceSession, loadStore, normEmail, opaqueId, ownerName, publicUser, revokeUser, sessionIsOperator, sessionUser, signIn, signOut, updateProfile, type User } from './auth.ts'
import { ceilingsFromRights, commentAllowed, entryAllowed, loadRequests, loadShare, operativeMode, provisionVerdict, putRequest, reconfirmGrant, removeGrant, resolveAccess, resolveRequest, rosterEtag, setBlocked, setGeneralMode, shareState, upsertGrant } from './share.ts'
import { canvasIdentity, deriveThreads, loadSeen, markSeen, signCanvasJws, unreadCount, verifyCanvasJws, type BoardThreads } from './summary.ts'
import { notifyCommentActivity, relayNotify, transitionId, type NotifyCtx } from './notify.ts'
import { deletedMessages, withoutDeletedWords, type Mention } from '../shared/events.ts'
import { ALL_SCENES } from '../shared/board-tree.ts'
import { secureSuffix } from './secure-cookie.ts'
import { isDrawAnchor, validDrawAnchor } from '../shared/anchor.ts'
import { isThreadMove, operatorId, publicCommentEvent, publishableAgentEvent, reservedMarverName } from '../shared/agent-events.ts'

const MONTH = 30 * 24 * 3600
const MAX_BODY = 256 * 1024

type Rights = Record<string, 'read' | 'comment'>

/** The permission seam, per-person since the sharing release: `read` stays
 *  board-level (is it published - no read-privacy claim in v1), `admin` stays
 *  the owner role, and `comment` (which resolve/reopen ride, 01-sharing §7.4)
 *  asks the resolver - blocklist, grants, expiry, ceiling - freshly on every
 *  call, so a revocation or an expiry crossing bites on the next request.
 *  `dataDir` is what connects the seam to the roster; without a roster the
 *  legacy rule (any signed-in user on a comment board) is exactly what runs. */
export function can(user: User | null, rights: Rights, board: string, action: 'read' | 'comment' | 'resolve' | 'admin', dataDir?: string): boolean {
  // own keys only (Codex code r1 #10): `constructor` passes the board grammar and is in every plain object
  if (action === 'read') return Object.hasOwn(rights, board)
  if (action === 'admin') return user?.role === 'owner'
  if (!user || !Object.hasOwn(rights, board) || rights[board] !== 'comment') return false
  if (!dataDir) return true
  return commentAllowed(dataDir, user, board, ceilingsFromRights(rights))
}

/** The in-process half of a board's write section: one queue per lock path (so two handlers on one data dir in one
 *  process queue too). */
const sections = new Map<string, Promise<void>>()
/** Enter a board's write section (Codex code r1 #5): this process's queue for the board first, then the cross-process
 *  lock file `<comments>/<board>.lock` (files.ts `withLockAsync`: its holder's pid in it, reclaimed only from a dead or
 *  ten-minute holder, a 503 Refusal after 5 s). Resolves to the release, which the caller must call exactly once. */
export async function boardSection(commentsDir: string, board: string): Promise<() => void> {
  mkdirSync(commentsDir, { recursive: true })
  const p = join(commentsDir, `${board}.lock`)
  const before = sections.get(p) ?? Promise.resolve()
  let leave!: () => void
  const mine = new Promise<void>((r) => { leave = r })
  const tail = before.then(() => mine)
  sections.set(p, tail)
  void tail.then(() => { if (sections.get(p) === tail) sections.delete(p) })
  await before
  return new Promise<() => void>((entered, refused) => {
    // the next in this process goes once the lock file is gone, not merely released
    withLockAsync(p, () => new Promise<void>((out) => entered(out)))
      .then(() => leave(), (e) => { leave(); refused(e) })
  })
}

const EVENT_TYPES = new Set(['create', 'reply', 'edit', 'resolve', 'reopen', 'react', 'profile', 'reanchor', 'delete'])
const ID_RE = /^[\w-]{8,64}$/
const MAX_BODY_TEXT = 10_000
const PER_MESSAGE = FILE_LIMITS.published.perMessage

/** An avatar the server will store: a raster data-URI whose ACTUAL decoded bytes
 *  match the declared type. The declared MIME alone is a lie an attacker controls
 *  (base64 SVG labelled image/png); the magic bytes are the truth. Capped small -
 *  the client downscales to a 128px jpeg (~15KB), 64KB is generous headroom. */
export function validAvatar(s: unknown): s is string {
  if (typeof s !== 'string' || s.length > 65536) return false
  const m = /^data:image\/(jpeg|png|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/.exec(s)
  if (!m) return false
  let head: Buffer
  try { head = Buffer.from(m[2].slice(0, 24), 'base64') } catch { return false }
  const magic: Record<string, (b: Buffer) => boolean> = {
    jpeg: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff,
    png: (b) => b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47,
    gif: (b) => b.toString('latin1', 0, 4) === 'GIF8',
    webp: (b) => b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP',
  }
  return magic[m[1]]?.(head) ?? false
}

const EMAIL_SHAPE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/
const OPAQUE_ID = /^[0-9a-f]{24}$/

/** Mention shape rules (07-v1.1 §B). One generic refusal for every violation -
 *  no per-cause oracle. The browser form carries the opaque `id` and NEVER an
 *  email (a browser-supplied email is a membership probe); the operator form
 *  (CLI sync - canonical bytes) carries `email` and never an id. */
function badMentions(ev: CommentEvent, operator: boolean): boolean {
  if (ev.mentions === undefined) return false
  if (ev.type !== 'create' && ev.type !== 'reply') return true
  if (!Array.isArray(ev.mentions) || ev.mentions.length > 8) return true
  const seen = new Set<string>()
  for (const m of ev.mentions) {
    if (!m || typeof m !== 'object' || Object.keys(m).some((k) => k !== 'id' && k !== 'email' && k !== 'label')) return true
    // the whole marver-prefixed namespace is reserved: the Live Jam watcher sees
    // `@marver` inside `@Marver Team` and would run the agent on a person mention
    if (typeof m.label !== 'string' || !m.label.trim() || m.label.length > 80 || /^@?marver\b/i.test(m.label.trim())) return true
    const who = operator ? m.email : m.id
    if (operator ? (typeof m.email !== 'string' || !EMAIL_SHAPE.test(m.email) || m.email.length > 254 || m.id !== undefined)
                 : (typeof m.id !== 'string' || !OPAQUE_ID.test(m.id) || m.email !== undefined)) return true
    const key = who!.toLowerCase()
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

/** Reject anything the log must not absorb. Returns an error string or null.
 *  Events are append-only and synced by id, so acceptance is forever - validate hard. */
export function validateEvents(incoming: CommentEvent[], log: CommentEvent[], u: User, board: string, opts: { operator?: boolean } = {}): string | null {
  const now = Date.now()
  const creates = new Map<string, CommentEvent>()
  const comments = new Set<string>()                      // every create + reply commentId in the log
  const authors = new Map<string, string>()               // commentId -> author email (create + reply)
  const deleted = new Set<string>()                       // messages a tombstone names (0.31)
  for (const ev of log) {
    if (ev.type === 'delete' && ev.commentId) deleted.add(ev.commentId)
    if (ev.type === 'create' && ev.commentId && !creates.has(ev.commentId)) creates.set(ev.commentId, ev)
    if ((ev.type === 'create' || ev.type === 'reply') && ev.commentId) {
      comments.add(ev.commentId)
      if (ev.author?.email && !authors.has(ev.commentId)) authors.set(ev.commentId, ev.author.email.toLowerCase())
    }
  }
  const me = u.email.toLowerCase()
  const context = [...log, ...incoming]
  for (const ev of incoming) {
    if (!ev || typeof ev !== 'object') return 'malformed event'
    if (typeof ev.id !== 'string' || !ID_RE.test(ev.id)) return 'event id must be an 8-64 char token'
    if (!EVENT_TYPES.has(ev.type as string)) return `unknown event type "${ev.type}"`
    if (!opts.operator && (operatorId(ev.id) || operatorId(ev.commentId))) return 'jam- ids are reserved for the operator'
    if (!opts.operator && reservedMarverName(ev.author?.name)) return 'Marver is a reserved name'
    if (ev.author && 'agent' in ev.author) return 'agent provenance belongs on the event'
    if ((ev.agent !== undefined || ev.agentMeta !== undefined) && (!opts.operator || !publishableAgentEvent(ev, context)))
      return 'agent provenance is daemon-only'
    if ((ev.type === 'create' || ev.type === 'reanchor') && isDrawAnchor(ev.anchor) && !validDrawAnchor(ev.anchor)) return 'invalid drawing anchor'
    // the opaque author id is a SERVER-projected field - a client-sent one would
    // land in the canonical log and fork it from every other copy
    if (ev.author && (ev.author as { id?: unknown }).id !== undefined)
      return 'author id is server-assigned'
    // past timestamps are legitimate (sync carries repo history); the FUTURE is the
    // attack surface - a far-future edit would win replay forever
    if (typeof ev.ts !== 'number' || ev.ts < 1_577_836_800_000 || ev.ts > now + 60_000)
      return 'event timestamp out of bounds'
    if (ev.board !== undefined && ev.board !== board) return 'event board does not match the endpoint'
    if (ev.body !== undefined && (typeof ev.body !== 'string' || ev.body.length > MAX_BODY_TEXT)) return 'body too long'
    // files (0.43, plan specs/43 section 4): on a comment, a reply or an edit only, a list of at most 10 valid refs -
    // whether each is stored here and the caller may name it is the POST's (the attach rule, then checkMessageFiles)
    const files = (ev as { files?: unknown }).files
    if (files !== undefined) {
      if (ev.type !== 'create' && ev.type !== 'reply' && ev.type !== 'edit') return 'files ride only on a comment, a reply or an edit'
      if (Array.isArray(files) && files.length > PER_MESSAGE) return `Over ${PER_MESSAGE} files`
      if (!validFileRefs(files, PER_MESSAGE)) return 'a file in this message is not one this canvas stored'
    }
    // a mail trigger must never fire for an event replay would shrug at - and a blank
    // comment is not a comment (the UI already refuses to send one): words, or files (D7)
    if ((ev.type === 'create' || ev.type === 'reply') && !hasContent(ev)) return 'a comment needs words or files'
    if (badMentions(ev, !!opts.operator)) return 'invalid mentions'
    if (ev.asks !== undefined && (typeof ev.asks !== 'boolean' || !['create', 'reply', 'edit'].includes(ev.type))) return 'asks is a flag on a comment'
    // a resolve-all's operation id (0.31, spec 31 B.3) rides its resolves and their Undo's reopens only
    if (ev.op !== undefined && (typeof ev.op !== 'string' || !ID_RE.test(ev.op) || (ev.type !== 'resolve' && ev.type !== 'reopen'))) return 'op is a resolve-all\'s id on a resolve or reopen'
    // `profile` is in this set deliberately: an unbound author on a profile event let a
    // browser submit arbitrary emails and read their opaque ids off the projection
    const needsAuthor = ev.type === 'create' || ev.type === 'reply' || ev.type === 'react' || ev.type === 'edit' || ev.type === 'reanchor' || ev.type === 'profile' || ev.type === 'delete'
    if (needsAuthor && !ev.agent && ev.author?.email?.toLowerCase() !== me)
      return 'event author must be the signed-in account'
    if (typeof ev.commentId !== 'string' || !ID_RE.test(ev.commentId)) {
      if (ev.type !== 'profile') return 'event needs a commentId'
    }
    switch (ev.type) {
      case 'create':
        if (creates.has(ev.commentId!)) return 'a thread with that id already exists'
        // a message id is unique across threads AND replies (spec 31, Codex r1): a create reusing a reply's id would
        // claim that reply's authorship - and with it the right to edit or delete it
        if (comments.has(ev.commentId!)) return 'a comment with that id already exists'
        creates.set(ev.commentId!, ev)
        comments.add(ev.commentId!)
        if (ev.author?.email) authors.set(ev.commentId!, ev.author.email.toLowerCase())
        break
      case 'reply':
        if (typeof ev.parentId !== 'string' || (!creates.has(ev.parentId) && !incoming.some((x) => x.type === 'create' && x.commentId === ev.parentId)))
          return 'reply parent does not exist'
        // replay silently ignores a duplicate reply id - the validator must agree, or
        // a discarded event could still trigger mail
        if (comments.has(ev.commentId!)) return 'a comment with that id already exists'
        comments.add(ev.commentId!)
        if (ev.author?.email) authors.set(ev.commentId!, ev.author.email.toLowerCase())
        break
      case 'edit': {
        const original = context.find((e) => (e.type === 'create' || e.type === 'reply') && e.commentId === ev.commentId)
        if (original?.agent && !(opts.operator && ev.agent === true)) return 'only an operator agent event can edit a Marver message'
        const owner = authors.get(ev.commentId!)
        if (!owner && !ev.agent) return 'cannot edit a comment that does not exist'
        if (owner !== me && !ev.agent) return 'only the author can edit a comment'
        // a tombstone is terminal (spec 31 C.4): replay would ignore the edit, so the log never takes it
        if (deleted.has(ev.commentId!)) return 'that comment was deleted'
        break
      }
      case 'delete': {
        const original = context.find((e) => (e.type === 'create' || e.type === 'reply') && e.commentId === ev.commentId)
        if (original?.agent && !(opts.operator && ev.agent === true)) return 'only an operator agent event can delete a Marver message'
        // the author of the original create or reply, as for an edit - the canonical email decides
        const owner = authors.get(ev.commentId!)
        if (!owner && !ev.agent) return 'cannot delete a comment that does not exist'
        if (owner !== me && !ev.agent) return 'only the author can delete a comment'
        if (ev.body !== undefined || ev.mentions !== undefined) return 'a delete carries no words'
        deleted.add(ev.commentId!)
        break
      }
      case 'resolve':
      case 'reopen':
        if (!creates.has(ev.commentId!) && !incoming.some((x) => x.type === 'create' && x.commentId === ev.commentId))
          return 'cannot resolve a thread that does not exist'
        break
      case 'reanchor': {
        // Live Jam: re-pin a thread (root) to a new element. Must target a real root, carry a
        // non-null anchor (but for a thread move), and only the thread's author may move its pin (not any commenter).
        if (!creates.has(ev.commentId!) && !incoming.some((x) => x.type === 'create' && x.commentId === ev.commentId))
          return 'cannot reanchor a thread that does not exist'
        // the operator's agent alone (the provenance check above) moves a thread to another frame of this board: its
        // frame left the board (0.46). Any other move to a frame is refused
        if (isThreadMove(ev)) break
        if (ev.anchor == null) return 'reanchor needs a new anchor'
        if (ev.frame !== undefined) return 'a thread cannot move to another frame here'
        const owner = authors.get(ev.commentId!)
        if (owner && owner !== me && !ev.agent) return 'only the thread author can reanchor'
        break
      }
    }
  }
  // the content invariant (D7): every message the batch touches keeps words or files as the whole batch leaves it -
  // an edit emptying the words of a message with no files is refused; an `asks`-only edit (Jam) keeps its words
  if (contentless(log, incoming).size) return 'a comment needs words or files - delete it instead'
  return null
}

/** What of a push may be mailed (spec 31 C.4, Codex r8): never a message deleted by then - an offline create and its
 *  delete arriving together mail nothing. */
export function mailable(fresh: CommentEvent[], log: CommentEvent[]): CommentEvent[] {
  const gone = deletedMessages([...log, ...fresh])
  return fresh.filter((e) => !((e.type === 'create' || e.type === 'reply' || e.type === 'edit') && e.commentId && gone.has(e.commentId)))
}

export function collabHandler(dataDir: string, distDir: string) {
  let rights: Rights = {}
  let meta: { name?: string; boards?: Record<string, { type?: string; nodes?: Record<string, { frame?: string }> }>; frontDoor?: boolean } = {}
  try {
    meta = JSON.parse(readFileSync(join(distDir, 'meta.json'), 'utf8'))
    rights = (meta as any).rights ?? {}
  } catch { /* no policy = no boards */ }
  const commentsDir = join(dataDir, 'comments')
  // the old all-scenes log, served for the threads whose frame ships (legacyExposure) - a canvas
  // built before 0.25 carries no `shows`, and its log stays as it was until it is published again
  const shows = (meta as { shows?: Record<string, string[]> }).shows ?? null
  const isLegacy = (board: string) => board === ALL_SCENES && !!shows

  // ---- the front door's summary machinery (04-solution §9.1-9.2) ----
  // On only when the canvas already trusts an identity issuer, and not opted
  // out. The thread counters are MAINTAINED - built once here (boot reads the
  // logs anyway) and updated on each append - never rescanned per probe.
  const idIssuer = (process.env.MARVER_ID_ISSUER ?? '').trim() || null
  const publicOrigin = (process.env.MARVER_PUBLIC_ORIGIN ?? '').trim() || null
  const appOrigin = (process.env.MARVER_APP_ORIGIN ?? '').trim() || 'https://app.marver.design'
  const frontDoorOn = !!idIssuer && !!publicOrigin && meta.frontDoor !== false
  const notifyCtx: NotifyCtx = {
    dataDir, issuer: idIssuer, origin: publicOrigin,
    enabled: (meta as { notify?: boolean }).notify !== false,
  }
  const threads = new Map<string, BoardThreads>()
  for (const b of Object.keys(rights)) threads.set(b, deriveThreads(readLog(commentsDir, b)))
  const summaryJtis = new Map<string, number>()
  const boardType = (b: string) => meta.boards?.[b]?.type ?? 'mix'
  const cors = (res: ServerResponse) => {
    res.setHeader('access-control-allow-origin', appOrigin)
    res.setHeader('vary', 'origin')
    res.setHeader('access-control-allow-methods', 'GET, OPTIONS')
    res.setHeader('access-control-allow-headers', 'authorization')
    res.setHeader('access-control-max-age', '600')
  }

  // ---- SSE hub ----
  // ids are `<bootEpoch>-<seq>`: a reconnect from a previous boot cannot silently
  // miss the gap (its Last-Event-ID carries the old epoch → resync)
  const bootEpoch = randomBytes(4).toString('hex')
  let seq = 0
  const ring: { seq: number; data: string; board: string; ev: CommentEvent }[] = []          // last 500 broadcast frames
  // each client keeps the token it connected with, so the stream can be
  // re-authorized long after the gate let it in
  const clients = new Map<ServerResponse, { tok: string | null }>()
  const frameOf = (s: number, board: string, ev: CommentEvent) => `id: ${bootEpoch}-${s}\nevent: comment\ndata: ${JSON.stringify({ board, ev })}\n\n`
  /** `gone` (spec 31 C.4): the board's deleted messages - their words never go out, and a frame the replay ring still
   *  holds for one is made again without them, so a reconnect cannot read what was deleted since */
  const broadcast = (board: string, events: CommentEvent[], gone: ReadonlySet<string> = new Set()) => {
    if (gone.size && events.some((e) => e.type === 'delete')) for (const r of ring) {
      if (r.board !== board) continue
      const ev = withoutDeletedWords(r.ev, gone)
      if (ev !== r.ev) { r.ev = ev; r.data = frameOf(r.seq, board, ev) }
    }
    for (const raw of events) {
      const ev = withoutDeletedWords(raw, gone)
      const frame = frameOf(++seq, board, ev)
      ring.push({ seq, data: frame, board, ev })
      if (ring.length > 500) ring.shift()
      for (const res of clients.keys()) res.write(frame)
    }
  }
  setInterval(() => { for (const res of clients.keys()) res.write(': keepalive\n\n') }, 240_000).unref()

  // ---- SSE re-authorization (04-solution §2.2.1, acceptance 2) ----
  // A stream is admitted once and would otherwise outlive every revocation: a
  // blocked or expired member kept receiving each board's events for as long as
  // the socket held. So the resolver's answer is re-checked on a timer, and a
  // refused stream is CLOSED - the client's reconnect then faces the gate.
  // Anonymous streams (past a password gate / public canvas) stay only while
  // general access still says anyone may read.
  const ceilings = ceilingsFromRights(rights)
  const streamAllowed = (tok: string | null): boolean => {
    const store = shareState(dataDir)
    if (!store) return true                                 // pre-migration: legacy behaviour
    if (!tok) return store.general.mode !== 'private'
    const u = sessionUser(dataDir, tok)
    return !!u && entryAllowed(dataDir, u, ceilings)
  }
  setInterval(() => {
    for (const [res, c] of clients) {
      // a store this cannot read (spec 36): the stream ends, the process does not - it was outside any request
      let ok = false
      try { ok = streamAllowed(c.tok) } catch { /* closed below */ }
      if (ok) continue
      clients.delete(res)
      try { res.end() } catch { /* already gone */ }
    }
  }, 60_000).unref()

  // ---- rate limit on auth attempts, keyed by BOTH network peer and target email.
  // X-Forwarded-For is client-controlled; trust it only when the deployer says the
  // proxy in front is trusted (MARVER_TRUSTED_PROXY=1 - true on Railway/Fly).
  // The map is capped so header rotation cannot grow it without bound.
  const attempts = new Map<string, { n: number; reset: number }>()
  const limited = (...keys: string[]): boolean => {
    const now = Date.now()
    if (attempts.size > 10_000) for (const [k, a] of attempts) { if (a.reset < now) attempts.delete(k) }
    if (attempts.size > 20_000) return true                 // under active flooding, fail closed
    let hit = false
    for (const key of keys) {
      const a = attempts.get(key)
      if (!a || a.reset < now) attempts.set(key, { n: 1, reset: now + 60_000 })
      else if (++a.n > 10) hit = true
    }
    return hit
  }

  // ---- the identity-minimised projection (01-sharing §7.5, acceptance 4) ----
  // Canonical JSONL is untouched everywhere; the BROWSER transport replaces
  // author.email with an opaque per-canvas id. One serialization per event for
  // every SSE subscriber - nothing per-viewer is ever fanned out. Only the
  // operator's own sessions (the CLI sync) receive canonical bytes.
  const project = (ev: CommentEvent): CommentEvent => {
    let out = publicCommentEvent(ev)
    if (out.author?.email) {
      const { email, ...rest } = out.author
      out = { ...out, author: { ...rest, id: opaqueId(dataDir, email) } }
    }
    // the mention leg is independent of the author leg on purpose, and FAIL-CLOSED:
    // readLog never validates historical lines, so a malformed mentions value (a bare
    // string, a primitive entry, an unexpected field) must never carry a canonical
    // email past this line. Only the two known shapes survive, reduced to {id, label}.
    if (ev.mentions !== undefined) {
      const safe = Array.isArray(ev.mentions)
        ? ev.mentions.flatMap((m) => {
            if (!m || typeof m !== 'object') return []
            const label = typeof m.label === 'string' ? m.label : ''
            if (typeof m.email === 'string') return [{ id: opaqueId(dataDir, m.email), label }]
            if (typeof m.id === 'string') return [{ id: m.id, label }]
            return []
          })
        : []
      out = { ...out, mentions: safe.length ? safe : undefined }
    }
    return out
  }
  /** Every opaque id the canvas can resolve back to an address: accounts, plus
   *  every author and mention across the boards' logs. Broader than any one
   *  composer can see, and safely so - ids are HMACs under the canvas secret,
   *  so a valid id for an unseen person cannot be manufactured to probe with. */
  const mentionTargets = (): Map<string, string> => {
    const map = new Map<string, string>()
    const add = (email?: string) => { if (email) map.set(opaqueId(dataDir, email), normEmail(email)) }
    for (const usr of loadStore(dataDir).users) add(usr.email)
    // the old all-scenes log's people too, where its threads are exposed - the mention picker offers them
    const old = shows ? readLog(commentsDir, ALL_SCENES) : []
    const exposed = shows ? legacyExposure(old, rights, shows) : () => []
    for (const ev of [...[...threads.values()].flatMap((st) => st.events), ...old.filter((e) => exposed(e).length)]) {
      add(ev.author?.email)
      for (const mn of ev.mentions ?? []) add(mn.email)
    }
    return map
  }
  /** May this address still read this board - the activity-mail eligibility
   *  filter, asked at enqueue time (delivery cannot re-check; 07-v1.1 §A). */
  const mailAllowed = (board: string, email: string): boolean => {
    const store = shareState(dataDir)
    if (!store) return true                               // pre-migration: legacy behaviour
    const owner = loadStore(dataDir).users.find((x) => x.role === 'owner')
    const userRole = owner && normEmail(owner.email) === normEmail(email) ? 'owner' as const : 'member' as const
    return (resolveAccess({ email, userRole, store, ceilings }).boards[board] ?? 'none') !== 'none'
  }
  const rawTransport = (req: IncomingMessage): boolean => {
    const tok = /^Bearer ([\w-]+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
    return tok ? sessionIsOperator(dataDir, tok) : false
  }

  const cookie = (req: IncomingMessage, name: string): string | undefined =>
    new RegExp(`(?:^|;\\s*)${name}=([\\w-]+)`).exec(String(req.headers.cookie ?? ''))?.[1]
  /** browser session cookie, or a bearer token (the dev proxy / agent CLI path -
   *  same session store, held server-side by the Vite process, never by a page) - the event stream's re-check */
  const sessionToken = (req: IncomingMessage): string | null =>
    /^Bearer ([\w-]+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? cookie(req, 'mv_s') ?? null
  /** Who an ordinary request is, resolved once (plan specs/43 section 3, r1 #16, r2 #29-30): `bearer` only when the
   *  Authorization header is a well-formed `Bearer <token>` with no dot (a JWS - request access, the owner API, the
   *  summary - keeps its own route's verification and is never a session here) AND that token is a live session;
   *  otherwise the cookie is the session. So a malformed or dead Bearer beside a cookie is a cookie request, and pays
   *  the cookie's CSRF toll. */
  const authOf = (req: IncomingMessage): { user: User | null; via: 'bearer' | 'cookie' | null } => {
    const tok = /^Bearer ([\w-]+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
    const bu = tok ? sessionUser(dataDir, tok) : null
    if (bu) return { user: bu, via: 'bearer' }
    const c = cookie(req, 'mv_s')
    const cu = c ? sessionUser(dataDir, c) : null
    return cu ? { user: cu, via: 'cookie' } : { user: null, via: null }
  }
  const currentUser = (req: IncomingMessage): User | null => authOf(req).user
  /** A cookie-authenticated write from another site (D14): the browser's `Sec-Fetch-Site`, present and not
   *  `same-origin`. Only the two routes that take files ask it (PUT files, POST comments). */
  const crossSite = (req: IncomingMessage): boolean => {
    const site = req.headers['sec-fetch-site']
    return site !== undefined && site !== 'same-origin'
  }
  const json = (res: ServerResponse, code: number, body: unknown) => {
    res.statusCode = code
    res.setHeader('content-type', 'application/json')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify(body))
  }
  const readBody = (req: IncomingMessage): Promise<any> => new Promise((resolve, reject) => {
    // JSON only, declared as such: a cross-site <form> can post text/plain with a
    // JSON-shaped body, and content-type is the one thing it cannot forge
    if (!/^application\/json\b/.test(String(req.headers['content-type'] ?? '')))
      return reject(new Error('content-type must be application/json'))
    let body = ''
    let done = false
    const settle = (fn: () => void) => { if (done) return; done = true; clearTimeout(timer); fn() }

    // A deadline as well as a size limit.
    //
    // The size limit bounds memory and says nothing about time. A caller can
    // open a chunked POST and dribble bytes: it stays under the cap for ever
    // while holding a socket until Node's much longer server timeout. Bounded
    // memory and unbounded sockets is still a server nobody can reach.
    //
    // Kept after the device flow that motivated it was removed, because it was
    // never really about those two routes - auth/signin and auth/claim also
    // answer in front of the gate, and every route here is reachable by
    // somebody with a session who wants to be a nuisance.
    const timer = setTimeout(() => settle(() => {
      req.destroy()
      reject(new Error('body timed out'))
    }), 10_000)
    if (typeof timer.unref === 'function') timer.unref()

    req.on('data', (c) => {
      body += c
      if (body.length > MAX_BODY) settle(() => { req.destroy(); reject(new Error('body too large')) })
    })
    req.on('end', () => settle(() => {
      try { resolve(body ? JSON.parse(body) : {}) } catch { reject(new Error('bad json')) }
    }))
    req.on('error', () => settle(() => reject(new Error('request failed'))))
  })
  const setSession = (req: IncomingMessage, res: ServerResponse, token: string) => {
    const secure = secureSuffix(req)
    res.setHeader('set-cookie', [
      `mv_s=${token}; Path=/; Max-Age=${MONTH}; HttpOnly; SameSite=Lax${secure}`,
      // the double-submit half: JS-readable, echoed as x-mv-c on every mutation
      `mv_c=${randomBytes(16).toString('base64url')}; Path=/; Max-Age=${MONTH}; SameSite=Lax${secure}`,
    ])
  }
  // mutations: double-submit check. Bearer requests skip it (a token IS the proof -
  // headers cannot be set cross-origin without CORS consent, which we never grant),
  // and so do sessionless requests: CSRF defends the SESSION cookie, and with no
  // mv_s there is nothing to ride - those requests fall through to a clean 401,
  // which is what tells the client to open the sign-in dialog.
  /** How a signed-out viewer gets back in - told with every 401, so the shell offers the door this canvas has. */
  const signInMode = process.env.MARVER_ID_ISSUER ? 'marver-id' : 'password'
  // Only an AUTHENTICATED bearer skips it (plan specs/43 r2 #29): `Bearer x.y` or a dead token beside a cookie used to.
  const csrfOk = (req: IncomingMessage): boolean =>
    authOf(req).via === 'bearer' ||
    !cookie(req, 'mv_s') ||
    (!!cookie(req, 'mv_c') && req.headers['x-mv-c'] === cookie(req, 'mv_c'))

  // ---- files on the published canvas (plan specs/43 sections 2-5) ----
  const fstore: Store = publishedStore(dataDir)
  /** D1: a board's live file set, from its log ON DISK, rebuilt whenever the log file's size or mtime moved (another
   *  writer, a restore) - a GET never trusts a stale copy and never replays more than its own board. */
  const liveSets = new Map<string, { size: number; mtimeMs: number; ino: number; ids: Set<string> }>()
  const liveSet = (board: string): Set<string> => {
    let st: { size: number; mtimeMs: number; ino: number } = { size: -1, mtimeMs: 0, ino: 0 }
    try { const x = statSync(join(commentsDir, `${board}.jsonl`)); st = { size: x.size, mtimeMs: x.mtimeMs, ino: x.ino } } catch { /* no log: none */ }
    const hit = liveSets.get(board)
    if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs && hit.ino === st.ino) return hit.ids
    const ids = st.size < 0 ? new Set<string>() : liveFileIds(readLog(commentsDir, board))
    liveSets.set(board, { ...st, ids })
    return ids
  }
  /** Section 5: at boot and hourly - what an interrupted write left, then the blobs no live message has named for 7 days
   *  (the references from every board's log on disk, published or not). Never overlapping itself. */
  let sweeping = false
  const sweepFiles = async () => {
    if (sweeping) return
    sweeping = true
    try {
      sweepFileTemps(fstore)
      await removeOrphans(fstore, (b) => liveFileIds(readLog(commentsDir, b)))
    } catch { /* the next hour's */ } finally { sweeping = false }
  }
  setTimeout(() => { void sweepFiles() }, 0).unref()
  setInterval(() => { void sweepFiles() }, 3_600_000).unref()

  /** Returns true when the request was handled. Mounted behind the gate by serve. */
  return async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> => {
    if (!url.pathname.startsWith('/__mv/api/')) return false
    const path = url.pathname.slice('/__mv/api/'.length)
    const ip = process.env.MARVER_TRUSTED_PROXY
      ? String(req.headers['x-forwarded-for'] ?? req.socket.remoteAddress ?? '?').split(',')[0].trim()
      : String(req.socket.remoteAddress ?? '?')
    try {
      // ---- the front door (pre-gate; each route carries its own auth) ----
      if (frontDoorOn && path === 'summary' && req.method === 'OPTIONS') {
        cors(res)
        res.statusCode = 204
        return res.end(), true
      }
      if (frontDoorOn && path === 'identity' && req.method === 'GET') {
        // key discovery: public by design (02-home §2) - the browser pins the
        // kid at first consent and verifies every summary against it. CORS,
        // because the pinning READER is the app's cross-origin JavaScript.
        cors(res)
        const id = canvasIdentity(dataDir)
        return json(res, 200, { kid: id.kid, jwk: id.publicJwk }), true
      }
      if (frontDoorOn && path === 'summary' && req.method === 'GET') {
        cors(res)
        // Bearer-only, by profile: ANY cookie-bearing request is refused before
        // anything else - the pairing (summary never accepts cookies, cookie
        // routes never receive CORS) is the whole CSRF invariant (04 §2.5)
        if (String(req.headers.cookie ?? '').trim()) return json(res, 401, { error: 'not authorized' }), true
        if (limited(`sum:${ip}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
        const tok = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
        const { verifyBearerJwt } = await import('./marver-id.ts')
        const v = await verifyBearerJwt({ token: tok, origin: publicOrigin!, issuer: idIssuer!, typ: 'marver-summary+jwt', azp: appOrigin, maxAgeS: 120 })
        if (!v.ok) return json(res, 401, { error: 'not authorized' }), true
        // jti replay rejection (02-home §3): REQUIRED - the id service always
        // mints one, so a token without one was not minted by it; a captured
        // token is dead after its first use. The set stays tiny (120s lives),
        // and a restart forgets at most one lifetime's worth - bounded by the
        // same 120s the token itself is.
        const jti = typeof v.claims.jti === 'string' ? v.claims.jti : ''
        if (!jti) return json(res, 401, { error: 'not authorized' }), true
        {
          const now = Date.now()
          for (const [k, e] of summaryJtis) if (e < now) summaryJtis.delete(k)
          if (summaryJtis.has(jti)) return json(res, 401, { error: 'not authorized' }), true
          summaryJtis.set(jti, now + 150_000)
        }
        // authorize BEFORE computing anything; no grant = an opaque 404 - a
        // valid token for an origin is not a right to learn a canvas is there
        const share = shareState(dataDir)
        const ceilings = ceilingsFromRights(rights)
        const account = loadStore(dataDir).users.find((u) => normEmail(u.email) === normEmail(v.email))
        const role = account?.role === 'owner' ? 'owner' as const : 'member' as const
        const resolution = share ? resolveAccess({ email: v.email, userRole: account?.role, store: share, ceilings }) : null
        const admitted = share ? (role === 'owner' || resolution!.entry) : !!account
        if (!admitted) return json(res, 404, { error: 'not found' }), true
        // totals from the maintained counters + this caller's seen marks
        const marks = loadSeen(dataDir)[normEmail(v.email)] ?? {}
        let open = 0, unread = 0
        for (const [b, st] of threads) { open += st.open.size; unread += unreadCount(st, marks[b], v.email) }
        const boardNames = Object.keys(rights)
        const payload = {
          v: 1,
          name: meta.name ?? 'Marver',
          role: resolution?.role ?? (account ? 'comment' : 'view'),
          type: boardType(boardNames[0] ?? ''),
          boards: boardNames.map((b) => ({ name: b, role: resolution?.boards[b] ?? (rights[b] === 'comment' ? 'comment' : 'view'), type: boardType(b) })),
          threads: { open, unread },
          owner: role === 'owner',
          ...(role === 'owner' ? { people: loadStore(dataDir).users.length } : {}),
          kid: canvasIdentity(dataDir).kid,
        }
        res.statusCode = 200
        res.setHeader('content-type', 'application/jose')
        res.setHeader('cache-control', 'no-store')
        return res.end(signCanvasJws(dataDir, payload)), true
      }
      // ---- request access (01-sharing §7.6, 04-solution §9.3) ----
      // Two callers, one shape: a verified-but-refused identity presenting the
      // request token the gate minted, and an admitted viewer asking to
      // comment over their ordinary session. 202 for every well-formed call -
      // whether anything was stored is not the caller's to learn.
      if (idIssuer && publicOrigin && path === 'request-access' && req.method === 'POST') {
        if (limited(`req:${ip}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
        // the uniform-202 contract (§9.3): a malformed body is answered exactly
        // like a well-formed one nothing was stored for
        const b = await readBody(req).catch(() => null)
        const requestedRole = b?.requestedRole === 'comment' ? 'comment' as const : 'view' as const
        const note = typeof b?.note === 'string' ? b.note.slice(0, 500) : undefined
        // the blocklist beats request-access eligibility too (04 §2.2.1): a
        // block landing AFTER a token was minted - or on a live session - must
        // close this door as silently as every other
        const share = shareState(dataDir)
        const notBlocked = (email: string) => !share || provisionVerdict(share, email) !== 'blocked'
        // a request token is a JWS (it has dots); a session token never does -
        // the admitted viewer's upgrade ask arrives over the ordinary session,
        // Bearer or cookie alike
        const tok0 = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1]
        const tok = tok0?.includes('.') ? tok0 : undefined
        const sessionCaller = tok || !b ? null : currentUser(req)
        // "someone asked for access" - to the owner, carrying only "someone";
        // the transition id is the asker alone, so a note-replacing repeat
        // request sends nothing
        const tellOwner = (asker: string, put: { fresh: boolean; at: string }) => {
          // only a FRESH ask is a transition - a note-replacing repeat request
          // sends nothing; a request resolved and asked again mails again
          if (!put.fresh) return
          const owner = loadStore(dataDir).users.find((u) => u.role === 'owner')
          if (owner) relayNotify(notifyCtx, 'access-requested', owner.email, transitionId('asked', asker, put.at))
        }
        if (b && tok) {
          const v = verifyCanvasJws(dataDir, tok, 'marver-reqaccess+jwt', publicOrigin)
          if (v.ok && typeof v.claims.email === 'string' && notBlocked(v.claims.email)) {
            const put = putRequest(dataDir, {
              email: v.claims.email,
              name: typeof v.claims.name === 'string' ? v.claims.name : undefined,
              picture: typeof v.claims.picture === 'string' ? v.claims.picture : undefined,
              requestedRole,
              target: typeof v.claims.target === 'string' && v.claims.target ? v.claims.target.slice(0, 300) : undefined,
              note,
            })
            tellOwner(v.claims.email, put)
          }
        } else if (sessionCaller && csrfOk(req) && notBlocked(sessionCaller.email)) {
          // the admitted viewer's "Ask to comment" - same queue, same shape
          tellOwner(sessionCaller.email, putRequest(dataDir, { email: sessionCaller.email, name: sessionCaller.name, requestedRole, note }))
        }
        return json(res, 202, { ok: true }), true
      }

      // ---- the owner API (01-sharing §9.1, 04-solution §9.4) ----
      // Bearer only, two credentials: an owner-mapped session (the CLI's device
      // path - marver share calls these same routes) or the per-mutation
      // owner-api token the ID service mints for the app. Cookies never open
      // this - an authored frame holding the viewer's session gains nothing.
      if (path.startsWith('share/')) {
        if (req.method === 'OPTIONS') {
          cors(res)
          res.setHeader('access-control-allow-methods', 'GET, PUT, POST, DELETE, OPTIONS')
          // x-mv-salt is the digest-blinding salt the app sends with every
          // mutation - absent from the preflight allowance, every browser
          // mutation dies at CORS before the server ever sees it
          res.setHeader('access-control-allow-headers', 'authorization, content-type, x-mv-salt')
          res.statusCode = 204
          return res.end(), true
        }
        // the CORS/cookie pairing (04 §2.5): a route that receives CORS refuses
        // cookie authentication OUTRIGHT - ANY cookie riding in, not just ours
        if (String(req.headers.cookie ?? '').trim()) { cors(res); return json(res, 403, { error: 'owner only' }), true }
        // raw BYTES, concatenated as buffers: the digest is over the exact
        // UTF-8 the app hashed, and a multibyte character split across chunks
        // must not become replacement characters
        // an oversized body is a schema refusal like any other (422, never the
        // outer 400 - the owner API's refusals are 403/409/422, closed set).
        // The 422 must actually REACH the caller: destroying the socket before
        // responding reads as a connection reset, so the stream is stopped by
        // dropping the listeners, the refusal is written, and only then does
        // the socket close (the request stays unconsumed, so node ends it).
        let bodyBuf: Buffer
        try {
          bodyBuf = req.method === 'GET' ? Buffer.alloc(0) : await new Promise<Buffer>((resolve, reject) => {
            const chunks: Buffer[] = []
            let size = 0
            const onData = (c: Buffer) => {
              chunks.push(c)
              size += c.length
              if (size > MAX_BODY) {
                req.removeListener('data', onData)
                req.pause()
                reject(new Error('body too large'))
              }
            }
            req.on('data', onData)
            req.on('end', () => resolve(Buffer.concat(chunks)))
            req.on('error', () => reject(new Error('request failed')))
          })
        } catch (err) {
          cors(res)
          res.setHeader('connection', 'close')
          return json(res, 422, { error: (err as Error).message }), true
        }
        const body = bodyBuf.toString('utf8')
        const tok = /^Bearer (\S+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
        const owner = loadStore(dataDir).users.find((u) => u.role === 'owner')
        let allowed = false
        // (a) an owner session - the CLI device credential resolves to the owner
        const su = tok ? sessionUser(dataDir, tok) : null
        if (su && su.role === 'owner') allowed = true
        // (b) the app's owner-api token: verified against the issuer, mapped to
        // the LOCAL owner, and (mutations) digest-bound to this exact request
        // against the roster state it was computed on - replay is defused by
        // construction, not by state
        if (!allowed && tok && idIssuer && publicOrigin) {
          const { verifyBearerJwt } = await import('./marver-id.ts')
          const v = await verifyBearerJwt({ token: tok, origin: publicOrigin, issuer: idIssuer, typ: 'marver-owner-api+jwt', azp: appOrigin, maxAgeS: 300 })
          // mapped to the local owner by the STABLE subject when one is bound -
          // the address is a label people change; the subject is who they are.
          // Email alone identifies only an owner that never signed in via id.
          const subjectOk = owner?.idSubject ? owner.idSubject === `${idIssuer}#${v.ok ? v.sub : ''}` : true
          if (v.ok && owner && subjectOk && normEmail(v.email) === normEmail(owner.email)) {
            if (req.method === 'GET') allowed = true
            else {
              const etag = rosterEtag(dataDir)
              const claimedEtag = typeof v.claims.etag === 'string' ? v.claims.etag : ''
              if (claimedEtag && claimedEtag !== etag) { cors(res); return json(res, 409, { error: 'roster changed - re-read and retry' }), true }
              // the digest is BLINDED by a salt the app sends only HERE (the
              // x-mv-salt header) - the id service holds the digest it signed
              // but not the salt, so a low-entropy body (three general-access
              // modes) cannot be recovered by enumeration at the minting side
              const salt = String(req.headers['x-mv-salt'] ?? '')
              const bodyHash = createHash('sha256').update(bodyBuf).digest('hex')
              const want = createHash('sha256').update(`${req.method}\n${url.pathname}\n${bodyHash}\n${etag}${salt ? `\n${salt}` : ''}`).digest('hex')
              if (v.claims.digest === want) allowed = true
            }
          }
        }
        cors(res)
        if (!allowed) return json(res, 403, { error: 'owner only' }), true
        const b = body ? (() => { try { return JSON.parse(body) } catch { return null } })() : {}
        if (b === null) return json(res, 422, { error: 'bad json' }), true
        const ceilings = ceilingsFromRights(rights)
        const roster = () => {
          const s = loadShare(dataDir)
          // distinct historical authors per board AND across the canvas - what
          // the dialog's history warning needs to be honest (resolved threads
          // still carry emails; one author on three boards is ONE address)
          const history: Record<string, number> = {}
          const allAuthors = new Set<string>()
          for (const [b, st] of threads) {
            const authors = new Set<string>()
            for (const e of st.events) if (e.author?.email) { authors.add(e.author.email.toLowerCase()); allAuthors.add(e.author.email.toLowerCase()) }
            if (authors.size) history[b] = authors.size
          }
          return {
            general: s?.general ?? { mode: 'private', role: 'view' },
            blocked: s?.blocked ?? [],
            grants: s?.grants ?? [],
            requests: loadRequests(dataDir).map(({ exp, ...r }) => r),
            etag: rosterEtag(dataDir),
            ceilings,
            history,
            historyAuthors: allAuthors.size,
            gate: idIssuer ? 'identity' as const : process.env.MARVER_PASSWORD ? 'password' as const : 'open' as const,
          }
        }
        const withEtag = (r: ReturnType<typeof roster>) => { res.setHeader('etag', `"${r.etag}"`); return r }
        try {
          const sub = path.slice('share/'.length)
          if (sub === 'roster' && req.method === 'GET') {
            return json(res, 200, withEtag(roster())), true
          }
          if (sub === 'explain' && req.method === 'GET') {
            // the resolver's trace, from the SAME pure function every door
            // enforces with - what the dialog's Who-sees-what renders, so the
            // terminal and the dialog can never disagree (acceptance 9).
            // Explaining a DOMAIN means explaining a member of it: a synthetic
            // address at the domain, which the domain grants match - email:null
            // would explain anonymous access and miss the grant entirely. The
            // local part is random so it can never collide with a real exact
            // grant, block or account someone actually holds at that domain.
            const who = String(url.searchParams.get('who') ?? '')
            if (!who) return json(res, 422, { error: 'who is required' }), true
            const s = loadShare(dataDir)
            if (!s) return json(res, 422, { error: 'no roster yet' }), true
            const asEmail = who.startsWith('@') ? `probe-${randomBytes(8).toString('hex')}${who}` : who
            const account = loadStore(dataDir).users.find((u) => normEmail(u.email) === normEmail(asEmail))
            const r = resolveAccess({ email: asEmail, userRole: account?.role, store: s, ceilings })
            return json(res, 200, { who, entry: r.entry, role: r.role, boards: r.boards, trace: r.trace }), true
          }
          if (sub === 'grant' && req.method === 'PUT') {
            const g = upsertGrant(dataDir, ceilings, {
              principal: String(b.principal ?? ''), scope: b.scope === 'canvas' ? 'canvas' : String(b.scope ?? ''),
              assigned: b.assigned === 'comment' ? 'comment' : 'view',
              expires: typeof b.expires === 'string' ? b.expires : null,
              by: owner?.email ?? 'owner',
            } as any, { identityMode: !!idIssuer })
            // "you were invited" - sent the moment a grant lands on an
            // address, and ONLY on a real state transition: a same-role
            // re-invite changed nothing and sends nothing, while revoke and
            // re-invite is a new transition and mails again (the instance id
            // carries the grant's own timestamp)
            if (g.changed) relayNotify(notifyCtx, 'invited', g.principal, transitionId('invited', g.principal, g.assigned, g.at))
            return json(res, 200, withEtag(roster())), true
          }
          if (sub === 'grant' && req.method === 'DELETE') {
            removeGrant(dataDir, String(b.principal ?? ''), b.scope === 'canvas' ? 'canvas' : String(b.scope ?? '') as any)
            return json(res, 200, withEtag(roster())), true
          }
          if (sub === 'reconfirm' && req.method === 'POST') {
            reconfirmGrant(dataDir, ceilings, String(b.principal ?? ''), b.scope === 'canvas' ? 'canvas' : String(b.scope ?? '') as any, String(b.board ?? ''))
            return json(res, 200, withEtag(roster())), true
          }
          if (sub === 'general' && req.method === 'PUT') {
            const mode = String(b.mode ?? '')
            if (mode !== 'private' && mode !== 'password' && mode !== 'public') return json(res, 422, { error: 'mode must be private | password | public' }), true
            // what the environment can actually enforce clamps what is stored -
            // a roster must never claim Private on a canvas whose gate is open,
            // or Public behind an identity gate (04-solution §2.1's honesty rule)
            const operative = operativeMode(mode, { password: !!process.env.MARVER_PASSWORD && !idIssuer, issuer: !!idIssuer })
            setGeneralMode(dataDir, operative)
            const r = withEtag(roster())
            return json(res, 200, operative === mode ? r : { ...r, clamped: { asked: mode, operative } }), true
          }
          if (sub === 'block' && (req.method === 'PUT' || req.method === 'DELETE')) {
            const address = String(b.address ?? '')
            if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(address)) return json(res, 422, { error: 'a valid address is required' }), true
            setBlocked(dataDir, address, req.method === 'PUT')
            return json(res, 200, withEtag(roster())), true
          }
          const rm = /^request\/(.+)$/.exec(sub)
          if (rm && req.method === 'POST') {
            const email = decodeURIComponent(rm[1])
            const approved = b.approve === true ? { assigned: (b.assigned === 'comment' ? 'comment' : 'view') as 'view' | 'comment', by: owner?.email ?? 'owner' } : null
            const hit = resolveRequest(dataDir, ceilings, email, approved)
            if (!hit) return json(res, 422, { error: 'no pending request for that address' }), true
            // "your request was approved" - on approval; declines stay
            // silent; each approval is its own transition instance
            if (approved) relayNotify(notifyCtx, 'request-approved', email, transitionId('approved', email, approved.assigned, new Date().toISOString()))
            return json(res, 200, withEtag(roster())), true
          }
        } catch (err) {
          // the owner API's normative refusals are 403/409/422 - anything a
          // route threw is a schema-or-state problem, never a new status
          return json(res, 422, { error: (err as Error).message }), true
        }
        return json(res, 422, { error: 'no such share route' }), true
      }

      // ---- files/<board>/<id> (plan specs/43 section 3): before the method split; a target that does not parse RAW is
      // a 400 whatever the method. Behind the gate, always (serve.ts answers an ungated call 401 JSON).
      if (path.startsWith('files/')) {
        // a refusal before the body is read drains at most a published file's worth of it
        const fail = (status: number, body: unknown) => refuse(req, res, status, body, { max: fstore.limits.max })
        const t = parseFilesTarget(String(req.url ?? ''))
        if (!t) return fail(400, { error: 'bad file address' }), true
        const nope = () => fail(404, { error: 'no such file' })
        if (req.method === 'GET' || req.method === 'HEAD') {
          // whoever may read the board's comments, and only a file a live message there names (D1) - one 404 (D2)
          if (isLegacy(t.board) || !can(currentUser(req), rights, t.board, 'read') || !liveSet(t.board).has(t.id)) return nope(), true
          return serveFile(fstore, req, res, t.board, t.id, url), true
        }
        if (req.method !== 'PUT') { res.setHeader('allow', 'GET, HEAD, PUT'); return fail(405, { error: 'method not allowed' }), true }
        // the old all-scenes log takes no files (D12)
        if (isLegacy(t.board)) return nope(), true
        const a = authOf(req)
        if (!a.user) return fail(401, { error: 'signed out', signIn: signInMode }), true
        const key = opaqueId(dataDir, a.user.email)
        if (a.via === 'cookie') {
          if (!csrfOk(req)) return fail(403, { error: 'missing or stale request token - reload the page', code: 'csrf' }), true
          if (crossSite(req)) return fail(403, { error: 'a write from another site' }), true
          // the account the page wrote this as (r2 #24): another tab may have signed this browser in as someone else
          if (req.headers[AS_HEADER] !== key) return fail(409, { error: 'written as another account - signed in as someone else now', code: 'account' }), true
        }
        // a commenter on that board; or the operator on any published board (r1 #11: restoring blobs on read-only ones)
        const operator = rawTransport(req)
        if (!can(a.user, rights, t.board, 'comment', dataDir) && !(operator && Object.hasOwn(rights, t.board)))
          return fail(403, { error: `this board is read-only - ask ${ownerName(dataDir) ?? 'the canvas owner'} for commenting access` }), true
        if (req.headers[TOUCH_HEADER] !== undefined) {
          // D10, D2: a touch answers only for a blob this caller may name - uploaded by them, or named by a live message
          await touchPut(fstore, req, res, t.board, t.id, () => operator || liveSet(t.board).has(t.id) || uploadedBy(fstore, t.board, t.id, key))
          return true
        }
        await putFile(fstore, req, res, t.board, t.id, { key, exempt: operator || a.user.role === 'owner' })
        return true
      }

      if (path === 'seen' && req.method === 'POST') {
        // the canvas's own client calling home: ordinary session, no CORS -
        // and a cookie session pays the same double-submit toll as every
        // other mutation (this route sits above the shared POST gate)
        if (!csrfOk(req)) return json(res, 403, { error: 'missing or stale request token - reload the page', code: 'csrf' }), true
        const u = currentUser(req)
        if (!u) return json(res, 401, { error: 'sign in first' }), true
        const b = await readBody(req)
        const board = String(b.board ?? '')
        const st = threads.get(board)
        if (!st) return json(res, 422, { error: 'unknown board' }), true
        const latest = st.events[st.events.length - 1]?.id
        if (latest) markSeen(dataDir, normEmail(u.email), board, latest)
        res.statusCode = 204
        return res.end(), true
      }

      if (req.method === 'GET') {
        // what this server's comment API takes (spec 31 C.6) - a client that finds no `delete` (an older server) holds
        // its deletes back. Resolve-all is the dev server's alone: here a thread is resolved one at a time
        if (path === 'capabilities') {
          // files (0.43): the canvas's room, and this caller's own (`mineFull`, never the owner's or the operator's) -
          // only to a caller that asks with `FILES_CAP_QUERY` (Codex code r1 #7): a 0.42 shell names no account on its
          // uploads and would be refused every one (409 account), so it is never offered the +
          const u = currentUser(req), operator = rawTransport(req)
          const who = u ? { key: opaqueId(dataDir, u.email), exempt: operator || u.role === 'owner' } : undefined
          return json(res, 200, { delete: true, ...(operator ? { agentEvents: true, drawAnchors: true, threadMoves: true } : {}), ...(asksFiles(url) ? filesCapability(fstore, who) : {}) }), true
        }
        if (path === 'me') {
          // the session response carries the viewer's OWN opaque id once -
          // "is this mine" is a client-side id comparison from then on - plus
          // their effective per-board roles, so the client can render locked
          // capabilities honestly ("commenting is not available for you yet")
          const u = currentUser(req)
          if (!u) return json(res, 401, { error: 'signed out', signIn: signInMode }), true
          // a session without its double-submit half could never write again, and a reload did not mend it: /me does
          if (cookie(req, 'mv_s') && !cookie(req, 'mv_c')) {
            const prev = res.getHeader('set-cookie')
            res.setHeader('set-cookie', [...(Array.isArray(prev) ? prev : prev ? [String(prev)] : []),
              `mv_c=${randomBytes(16).toString('base64url')}; Path=/; Max-Age=${MONTH}; SameSite=Lax${secureSuffix(req)}`])
          }
          const share = shareState(dataDir)
          const boards = share
            ? resolveAccess({ email: u.email, userRole: u.role, store: share, ceilings: ceilingsFromRights(rights) }).boards
            : Object.fromEntries(Object.entries(rights).map(([b, r]) => [b, r === 'comment' ? 'comment' : 'view']))
          // `now`: the server's clock - the shell stamps its events with it, so a reviewer's fast clock is not refused (spec 36 §3)
          return json(res, 200, { user: publicUser(u), role: u.role, operator: rawTransport(req), id: opaqueId(dataDir, u.email), boards, now: Date.now(), signIn: signInMode }), true
        }
        if (path === 'boards') {
          const name = ownerName(dataDir)
          // sync's map of the old all-scenes log: the frames whose threads it may push - those a commentable board shows
          const legacy = shows ? { board: ALL_SCENES, frames: [...new Set(Object.keys(rights).filter((b) => rights[b] === 'comment').flatMap((b) => shows[b] ?? []))] } : null
          return json(res, 200, { rights, stored: listBoards(commentsDir), ...(legacy ? { legacy } : {}), ...(name ? { owner: { name } } : {}) }), true
        }
        const m = /^comments\/([a-z0-9][a-z0-9-]*)$/.exec(path)
        if (m) {
          const legacy = isLegacy(m[1])
          if (!legacy && !can(currentUser(req), rights, m[1], 'read')) return json(res, 404, { error: 'no such board' }), true
          let events = readLog(commentsDir, m[1])
          if (legacy) { const exposed = legacyExposure(events, rights, shows!); events = events.filter((e) => exposed(e).length) }
          if (rawTransport(req)) return json(res, 200, { events }), true
          // a deleted message's words never travel to a browser again (spec 31 C.4): the log keeps the event (sync is
          // by id), the transport carries it without its body or mentions - as replay would show it anyway
          const gone = deletedMessages(events)
          return json(res, 200, { events: events.map((e) => project(withoutDeletedWords(e, gone))) }), true
        }
        if (path === 'invite-info') {
          if (limited(`ip:${ip}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
          const info = inviteInfo(dataDir, String(url.searchParams.get('token') ?? ''))
          return json(res, info ? 200 : 404, info ?? { error: 'this invite link is invalid, expired, or already used' }), true
        }
        if (path === 'events') {
          // the same answer the periodic re-check gives, asked at the door
          const tok = sessionToken(req)
          if (!streamAllowed(tok)) return json(res, 401, { error: 'not authorized' }), true
          res.statusCode = 200
          res.setHeader('content-type', 'text/event-stream')
          res.setHeader('cache-control', 'no-store')
          res.setHeader('x-accel-buffering', 'no')
          res.write(': connected\n\n')
          // resume ids are `<bootEpoch>-<seq>`; a different epoch (restart) or a gap
          // the ring cannot cover = resync (the client refetches - logs are tiny)
          const lastRaw = String(req.headers['last-event-id'] ?? '')
          const lm = /^([0-9a-f]{8})-(\d+)$/.exec(lastRaw)
          if (lastRaw) {
            const last = lm && lm[1] === bootEpoch ? Number(lm[2]) : NaN
            if (!Number.isFinite(last)) res.write('event: resync\ndata: {}\n\n')
            else {
              const missed = ring.filter((r) => r.seq > last)
              if (missed.length && missed[0].seq !== last + 1) res.write('event: resync\ndata: {}\n\n')
              else for (const r of missed) res.write(r.data)
            }
          }
          clients.set(res, { tok })
          req.on('close', () => clients.delete(res))
          return true
        }
        return false
      }

      if (req.method !== 'POST') return false
      // claim/signin run BEFORE a session exists, so the double-submit pair cannot -
      // and need not - be present: CSRF protects authenticated state, and these have
      // none to ride (the scrypt cost + rate limit carry the abuse load)
      const preAuth = path === 'auth/claim' || path === 'auth/signin'
      if (!preAuth && !csrfOk(req))
        return json(res, 403, { error: 'missing or stale request token - reload the page', code: 'csrf' }), true

      if (path === 'auth/claim') {
        if (limited(`ip:${ip}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
        const b = await readBody(req)
        if (reservedMarverName(b.name)) return json(res, 400, { error: 'Marver is a reserved name' }), true
        const { user, session } = claimInvite(dataDir, String(b.token ?? ''), {
          password: String(b.password ?? ''), name: String(b.name ?? ''),
          avatar: validAvatar(b.avatar) ? b.avatar : undefined,
        }, ceilings)
        setSession(req, res, session)
        return json(res, 200, { user: publicUser(user), role: user.role, id: opaqueId(dataDir, user.email) }), true
      }
      if (path === 'auth/signin') {
        const b = await readBody(req)
        const email = String(b.email ?? '').trim().toLowerCase()
        if (limited(`ip:${ip}`, `em:${email}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
        const hit = signIn(dataDir, email, String(b.password ?? ''), ceilings)
        if (!hit) return json(res, 401, { error: 'wrong email or password' }), true
        setSession(req, res, hit.session)
        // with the viewer's own opaque id, as /me gives it: without it a dialog sign-in left "mine" unknown (spec 36)
        return json(res, 200, { user: publicUser(hit.user), role: hit.user.role, id: opaqueId(dataDir, hit.user.email) }), true
      }
      if (path === 'auth/signout') {
        const tok = cookie(req, 'mv_s')
        if (tok) signOut(dataDir, tok)
        res.setHeader('set-cookie', ['mv_s=; Path=/; Max-Age=0; HttpOnly', 'mv_c=; Path=/; Max-Age=0'])
        return json(res, 200, {}), true
      }
      if (path === 'profile') {
        const u = currentUser(req)
        if (!u) return json(res, 401, { error: 'sign in first' }), true
        const b = await readBody(req)
        if (!rawTransport(req) && reservedMarverName(b.name)) return json(res, 400, { error: 'Marver is a reserved name' }), true
        const next = updateProfile(dataDir, u.email, {
          name: typeof b.name === 'string' ? b.name : undefined,
          avatar: b.avatar === '' ? '' : validAvatar(b.avatar) ? b.avatar : undefined,
        })
        return json(res, 200, { user: publicUser(next) }), true
      }
      if (path === 'cli-session') {
        // The operator secret, and nothing else, opens this - not a signed-in
        // session, because a frame rides those. It is read from the Authorization
        // header ONLY: a cookie is ambient, and this is the one route where being
        // reachable by something the browser sends automatically would matter.
        const bearer = /^Bearer ([\w-]+)$/.exec(String(req.headers.authorization ?? ''))?.[1] ?? ''
        if (limited(`ip:${ip}`)) return json(res, 429, { error: 'too many attempts - wait a minute' }), true
        const issued = issueDeviceSession(dataDir, bearer)
        // One refusal for a wrong secret and for a canvas nobody owns yet. The
        // second is the common setup mistake, so it is named in the text without
        // the status telling a guesser which of the two they hit.
        if (!issued) return json(res, 401, { error: 'MARVER_CLI_TOKEN was refused, or nobody owns this canvas yet' }), true
        return json(res, 200, { token: issued.token, exp: issued.exp, user: publicUser(issued.user) }), true
      }
      if (path === 'invite') {
        const u = currentUser(req)
        if (!can(u, rights, '', 'admin')) return json(res, 403, { error: 'owner only' }), true
        const b = await readBody(req)
        const email = String(b.email ?? '')
        if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json(res, 400, { error: 'a valid email is required' }), true
        // How the invite gets SPENT differs by gate mode, and only the server
        // knows which mode it is running in - so it says, rather than leaving
        // the CLI to print instructions that are wrong half the time. On an
        // identity canvas the link is inert (serve.ts keeps auth/claim behind
        // `!idIssuer`); the address itself is the invitation, matched at
        // sign-in. Reported from the pilot, where the printed advice named a
        // canvas password that does not exist in identity mode.
        const idMode = !!process.env.MARVER_ID_ISSUER
        return json(res, 200, { ...createInvite(dataDir, email), idMode }), true
      }
      if (path === 'revoke') {
        const u = currentUser(req)
        if (!can(u, rights, '', 'admin')) return json(res, 403, { error: 'owner only' }), true
        const b = await readBody(req)
        revokeUser(dataDir, String(b.email ?? ''))
        return json(res, 200, {}), true
      }
      const m = /^comments\/([a-z0-9][a-z0-9-]*)$/.exec(path)
      if (m) {
        const u = currentUser(req)
        const legacy = isLegacy(m[1])
        if (legacy ? !u : !can(u, rights, m[1], 'comment', dataDir))
          return json(res, u ? 403 : 401, u ? { error: `this board is read-only - ask ${ownerName(dataDir) ?? 'the canvas owner'} for commenting access` } : { error: 'signed out', signIn: signInMode }), true
        // D14: a cookie write from another site never lands (the CSRF check above already ran)
        if (authOf(req).via === 'cookie' && crossSite(req)) return json(res, 403, { error: 'a write from another site' }), true
        const b = await readBody(req)
        // `as` (spec 36): the account the browser wrote these as. Another tab may have signed this browser in as
        // someone else since; their session must not carry the first person's words, or resolve as them.
        if (typeof b.as === 'string' && b.as && normEmail(b.as) !== normEmail(u!.email))
          return json(res, 409, { error: `written as ${b.as} - signed in as someone else now`, code: 'account' }), true
        const posted: CommentEvent[] = Array.isArray(b.events) ? b.events : []
        if (posted.length > 100) return json(res, 400, { error: 'too many events in one push' }), true
        // VALIDATE, never rewrite: an accepted event must be byte-identical everywhere
        // (sync compares ids only - a server that mutates content forks the stores).
        // The author claim must match the session; ownership gates edits; timestamps
        // are bounded so nobody time-travels over someone else's thread.
        // The ONE exception is the inverse projection below, which is convergence-safe:
        // projecting the stored form returns byte-for-value what the browser sent.
        const operator = rawTransport(req)
        // Authentication applies to retries too: a byte-identical resend is not an agent transport.
        if (!operator && posted.some((e) => e && (e.agent !== undefined || e.agentMeta !== undefined || operatorId(e.id) || operatorId(e.commentId) || reservedMarverName(e.author?.name))))
          return json(res, 400, { error: 'agent provenance, jam- ids and the Marver name are reserved for the operator' }), true
        // Read, validate, touch and append are ONE section per board (Codex code r1 #5): the touches await blob locks,
        // and two writes validated against the same log could each pass while together leaving a message empty (D7).
        // In this process a queue per board; across processes on one volume (a deploy overlap) a lock file beside the
        // board's log, under the store's lock rules (a pid-named O_EXCL file, never taken from a live holder, 503 after
        // 5 s). The log is read inside it, so every check below judges what the append will extend.
        let release: () => void
        try { release = await boardSection(commentsDir, m[1]) } catch (e) {
          return json(res, e instanceof Refusal ? e.status : 503, { error: e instanceof Refusal ? e.message : 'the comments are busy - try again' }), true
        }
        try {
          const log = readLog(commentsDir, m[1])
          // A resend of what is stored (spec 36): the browser keeps a write until it hears 200, so a 200 lost on the way
          // brings the same event again. It is stored - say so (accepted 0), never "that id already exists", which
          // would leave it refused for ever. Only the SAME event counts: one id reused for other words is refused below.
          // Two guards keep this from answering anything a probe could use: the stored event must be the caller's OWN
          // (its author is this session's account - else it falls to the validator, which answers the same whatever
          // was guessed), and it must be the WHOLE event, byte for byte (mentions aside: the browser sends ids, the log
          // holds addresses).
          const held = new Map(log.map((e) => [e.id, e]))
          const me = normEmail(u!.email)
          const canon = (e: CommentEvent) => JSON.stringify({ ...e, mentions: undefined })
          const resent = (e: CommentEvent) => {
            if (!e || typeof e !== 'object' || typeof e.id !== 'string') return false
            const h = held.get(e.id)
            if (!h || (h.author?.email ? normEmail(h.author.email) !== me : !operator && !!e.author)) return false
            return canon(h) === canon(e)
          }
          const incoming = posted.filter((e) => !resent(e))
          if (posted.length && !incoming.length) return json(res, 200, { accepted: 0 }), true
          // the old all-scenes log takes no files (D12)
          if (legacy && incoming.some((e) => !!e && typeof e === 'object' && (e as { files?: unknown }).files !== undefined))
            return json(res, 400, { error: 'the old All Scenes log takes no files' }), true
          // the old all-scenes log: every event needs comment rights on a published board showing its
          // thread's frame; a new thread arrives only by sync (the owner's repo carried it all along)
          if (legacy) {
            const events = incoming.filter((e) => !!e && typeof e === 'object')   // the validator below refuses the rest
            const exposed = legacyExposure([...log, ...events], rights, shows!)
            for (const ev of events) {
              if (ev.type === 'create' && !operator) return json(res, 403, { error: 'pin it on a board to comment - this is the old All Scenes log' }), true
              if (!exposed(ev).some((board) => can(u, rights, board, 'comment', dataDir)))
                return json(res, 403, { error: `this thread is on no board you may comment on - ask ${ownerName(dataDir) ?? 'the canvas owner'} for commenting access` }), true
            }
          }
          const bad = validateEvents(incoming, log, u!, m[1], { operator })
          if (bad) return json(res, 400, { error: bad }), true
          // files (plan specs/43 section 4). The attach rule (D10): each id must be one a live message on this board names
          // already, or one this account uploaded here; the operator may name any blob stored on the board. Anything else
          // answers exactly as a missing blob - a content hash is not a permission. Then the store's own check.
          const named = [...new Set(incoming.flatMap((e) => (Array.isArray((e as { files?: unknown }).files) ? (e.files ?? []).map((f) => f.id) : [])))]
          if (named.length) {
            if (!operator) {
              const live = liveFileIds(log), key = opaqueId(dataDir, u!.email)
              const refused = named.filter((id) => !live.has(id) && !uploadedBy(fstore, m[1], id, key))
              if (refused.length) return json(res, 409, { error: MISSING, missing: refused }), true
            }
            const fileBad = checkMessageFiles(fstore, m[1], incoming, log)
            if (fileBad) return json(res, fileBad.status, { error: fileBad.error, ...(fileBad.missing ? { missing: fileBad.missing } : {}) }), true
          }
          // the board binding holds a reviewer (spec 39 B3): the owner's own sync - a drawing or a node made since the last
          // publish - is never refused for it, so it can never hold back the rest of a batch (review r2 #2)
          for (const e of incoming) {
            if (operator || u?.role === 'owner') break
            if (e.type !== 'create' || !isDrawAnchor(e.anchor)) continue
            const frame = e.frame
            let published = false
            if (frame && shows?.[m[1]]?.includes(frame) && !frame.split('/').some((p) => p === '..' || p === '.')) {
              try { published = statSync(join(distDir, '__mv', 'draw-data', `${frame}.excalidraw`)).isFile() } catch { /* no published copy */ }
            }
            if (!published)
              return json(res, 400, { error: 'drawing anchor needs a published drawing on this board' }), true
            // the build's node map (review r1 #1: real builds write it - an `auto` board has none and is checked by its frames)
            const nodes = (meta as any).nodes?.[m[1]] ?? meta.boards?.[m[1]]?.nodes
            if (nodes && (!e.nodeKey || !Object.hasOwn(nodes, e.nodeKey) || nodes[e.nodeKey].frame !== frame))
              return json(res, 400, { error: 'drawing anchor needs a node of this board showing its frame' }), true
          }
          // the inverse projection (07-v1.1 §B): browser mentions arrive as opaque ids
          // and are stored canonically as emails - the exact mirror of `project`. An
          // unknown or self id is REFUSED with the same generic error as every other
          // mention violation: a silent drop would fork the client's copy, and ids are
          // unforgeable, so the refusal discloses nothing a probe could use.
          if (!operator && incoming.some((ev) => ev.mentions?.length)) {
            const targets = mentionTargets()
            for (const ev of incoming) {
              if (!ev.mentions?.length) continue
              const mapped: Mention[] = []
              for (const mn of ev.mentions) {
                const email = targets.get(mn.id!)
                if (!email || email === normEmail(u!.email)) return json(res, 400, { error: 'invalid mentions' }), true
                mapped.push({ email, label: mn.label })
              }
              ev.mentions = mapped
            }
          }
          // section 5's race: each blob an accepted message names is touched, under its lock, before the append - a sweep
          // that already took it answers as a missing blob, and one that comes after finds it fresh
          // a store that is busy or failing answers 503, retryable - never the 409 `missing` that refuses for good (r1 #6)
          if (named.length) {
            const lost: string[] = []
            try { for (const id of named) if (!(await touchFile(fstore, m[1], id))) lost.push(id) } catch (e) {
              return json(res, e instanceof Refusal ? e.status : 503, { error: e instanceof Refusal ? e.message : 'the file store is busy - try again' }), true
            }
            if (lost.length) return json(res, 409, { error: MISSING, missing: lost }), true
          }
          const fresh = appendEvents(commentsDir, m[1], incoming)
          // the maintained thread counters follow every append (02-home §3) - a published board's only
          if (fresh.length && !legacy) {
            const st = threads.get(m[1])
            threads.set(m[1], deriveThreads([...(st?.events ?? []), ...fresh]))
          }
          broadcast(m[1], fresh.map(project), deletedMessages([...log, ...fresh]))   // the stream is a browser transport
          // activity mail (07-v1.1 §A/§B): a fresh reply pulls its thread back, a
          // mention pulls its person - history imports never mail (freshness gate)
          // (the old all-scenes log: its threads' readers are everyone a published board admits)
          // nothing deleted in the same push (an offline create, then its delete) is ever mailed (Codex r8)
          const mail = mailable(fresh, log)
          if (mail.length) notifyCommentActivity(notifyCtx, m[1], mail, legacy ? [...log, ...fresh] : threads.get(m[1])?.events ?? [],
            (email) => (legacy ? Object.keys(rights).some((b) => mailAllowed(b, email)) : mailAllowed(m[1], email)))
          return json(res, 200, { accepted: fresh.length }), true
        } finally { release() }
      }
      return false
    } catch (err) {
      return json(res, 400, { error: (err as Error).message }), true
    }
  }
}
