/**
 * Dev ↔ published comment sync - one merge rule, run from the dev side.
 *
 * The published serve is the canonical home; the repo's design/comments/ is the
 * mirror the agent reads. Each exchange is: pull remote events → union into local
 * files; push the local events the remote lacks (chunked - the server unions too).
 * Idempotent and retry-safe by construction, so a dropped exchange costs nothing.
 *
 * Credentials: ~/.marver/canvases/<hash-of-project-path>.json {url, token},
 * written by `comments connect`. Deliberately OUTSIDE the repository - a dev
 * server serves the repository, and no amount of path guarding makes a secret
 * inside a published tree safe. The token is always a server SESSION - expiring,
 * and ended by rotating MARVER_CLI_TOKEN - never the operator's secret itself,
 * which is traded for one and then forgotten.
 */
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { appendEvents, diffEvents, listBoards, readLog, type CommentEvent } from './comments.ts'
import { deletedMessages, replay } from '../shared/events.ts'
import { hasContent, type FilesCap } from '../shared/files.ts'
import { isDrawAnchor, validDrawAnchor } from '../shared/anchor.ts'
import { operatorId, publicCommentEvent, publishableAgentEvent, reservedMarverName } from '../shared/agent-events.ts'
import { CLI_TOKEN_CHARS, MIN_CLI_TOKEN } from './auth.ts'
import { marverHome } from './slots.ts'

export interface Collab { url: string; token: string; email?: string; name?: string; avatar?: string; operator?: boolean }

/**
 * The credential does not live in the repository.
 *
 * It used to, at `design/.local/collab.json`, and `marver dev` puts the
 * repository on the web so frames can import from it. Two rounds of guards -
 * a deny list, then a realpath check - each closed a way to read it and each was
 * followed by another: a symlink, then `public/`, then Vite's derived
 * `index`/`.html` candidates. Enumerating every path a bundler might resolve is
 * not a thing anyone can finish.
 *
 * So the file moved out of reach instead. Under the user's home, keyed by the
 * absolute path of the project it belongs to, one file per canvas per machine.
 * Nothing serves that directory, so there is no path to guard. (MARVER_HOME moves
 * it with the registry: the test suite's, so no test writes the owner's.)
 *
 * The old location is still read once, moved, and removed - a credential left
 * behind in a repo is exactly the thing being fixed.
 */
const legacyCollabFile = (root: string) => join(root, 'design', '.local', 'collab.json')

const collabDir = () => join(marverHome(), 'canvases')

export const collabFileFor = (root: string) => collabFile(root)

const collabFile = (root: string) => {
  // The project's own path, resolved and then hashed: two checkouts of the same
  // repo are two canvases, and the name gives away nothing about where they live.
  // Resolved first so that reaching the same project through a symlink, or from a
  // different working directory, does not silently select a different credential.
  let canonical = root
  try { canonical = realpathSync(root) } catch { /* not yet on disk: the raw path is the key */ }
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 32)
  return join(collabDir(), `${key}.json`)
}

/** Move a credential written by an older marver out of the repository. Best
 *  effort in one direction only: if anything here fails the old file is left
 *  alone and `loadCollab` still reads it, so nobody is locked out by a tidy-up. */
function migrateLegacy(root: string): void {
  const from = legacyCollabFile(root)
  if (!existsSync(from)) return
  // A USABLE credential at the destination means the move already happened and
  // this is a leftover; remove it, because leaving it is the exposure this whole
  // change is about. A destination that merely EXISTS is not enough - a truncated
  // or half-written file there would turn the tidy-up into a lockout.
  if (readCollab(collabFile(root))) { try { unlinkSync(from) } catch { /* not ours to remove */ } ; return }
  const collab = readCollab(from)
  if (!collab) return
  // Copy through saveCollab rather than rename: /tmp and $HOME are routinely on
  // different filesystems, and renameSync answers EXDEV there - which, swallowed,
  // left the credential in the repository for ever.
  try { saveCollab(root, collab) } catch { /* a home we cannot write: leave it where it is */ }
}

/** A credential file, or null if it is missing, unreadable or not one. */
function readCollab(file: string): Collab | null {
  try {
    const c = JSON.parse(readFileSync(file, 'utf8'))
    return typeof c?.url === 'string' && typeof c?.token === 'string' ? c : null
  } catch { return null }
}

export function loadCollab(root: string): Collab | null {
  migrateLegacy(root)
  return readCollab(collabFile(root)) ?? readCollab(legacyCollabFile(root))
}

export function saveCollab(root: string, collab: Collab) {
  const dir = collabDir()
  const file = collabFile(root)
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  // An existing directory keeps whatever mode it was created with - `mode` on
  // mkdirSync applies to creation only, exactly like writeFileSync's.
  try { chmodSync(dir, 0o700) } catch { /* not POSIX, or not ours: the file mode still holds */ }

  /**
   * Written through a temp file created O_EXCL at 0600, then renamed.
   *
   * Writing in place and fixing the mode afterwards leaves a window - and, after
   * a crash, no window at all but a token sitting under the previous file's
   * permissions. Creating the temp file with the mode means the credential is
   * never on disk readable, not even briefly, and rename is atomic so a reader
   * sees the old file or the new one.
   */
  const tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  const fd = openSync(tmp, 'wx', 0o600)
  try { writeSync(fd, JSON.stringify(collab, null, 2) + '\n') } finally { closeSync(fd) }
  try { renameSync(tmp, file) } catch (err) {
    try { unlinkSync(tmp) } catch { /* nothing more to do */ }
    throw err
  }

  // ONLY now: the new credential exists and is readable. Removing the old copy
  // before proving that could have destroyed the only usable one - a home
  // directory that is read-only, or full, turns a tidy-up into a lockout.
  try { unlinkSync(legacyCollabFile(root)) } catch { /* nothing there */ }
}

/** One full exchange. Returns per-board counts, or throws on auth/network failure. */
export async function syncOnce(root: string, collab: Collab): Promise<Record<string, { pulled: number; pushed: number; held?: number }>> {
  const dir = join(root, 'design', 'comments')
  const auth = { authorization: `Bearer ${collab.token}` }
  const base = collab.url.replace(/\/+$/, '')

  const bres = await fetch(`${base}/__mv/api/boards`, { headers: auth })
  // a canvas before 0.37 answers an ended session with its sign-in PAGE and a 200 - that is signed out too, not data
  if (bres.status === 401 || (bres.ok && !/json/.test(bres.headers.get('content-type') ?? '')))
    throw new Error('the canvas session ended - run `marver comments connect <url>` again')
  if (!bres.ok) throw new Error(`published canvas answered ${bres.status} - is it up?`)
  // `legacy`: the old all-scenes log (spec 26), served for the threads on frames a commentable
  // published board shows - a canvas built before 0.25 names none
  const { rights, legacy } = await bres.json() as { rights: Record<string, 'read' | 'comment'>; legacy?: { board: string; frames: string[] } }

  // who this session is there - its opaque id, which a password or invite session's events carry instead of emails
  const session = await fetch(`${base}/__mv/api/me`, { headers: auth }).then(async (r) => (r.ok ? await r.json() as { id?: string; operator?: boolean } : undefined), () => undefined)
  const myId = session?.id
  // what this canvas has told us, signed in, about who each address is there - kept across reconnects (Codex r9)
  if (myId && collab.email) bindIdentity(root, base, collab.email, myId)
  const bindings = identityBindings(root, base)
  // what the server takes (spec 31 C.6): an older one has no `delete` - its validator refuses the type and with it the
  // whole batch, so a delete is held back here (never sent) until the server says it takes them
  const caps = await serverCapabilities(base, auth)

  const boards = [...new Set([...Object.keys(rights), ...listBoards(dir), ...(legacy ? [legacy.board] : [])])]
  const out: Record<string, { pulled: number; pushed: number; held?: number }> = {}
  const failures: string[] = []
  const held: Record<string, Held[]> = {}
  for (const board of boards) {
    const old = legacy?.board === board
    if (!(board in rights) && !old) continue  // local-only board: nothing published to sync with
    const res = await fetch(`${base}/__mv/api/comments/${board}`, { headers: auth })
    if (!res.ok) { failures.push(`${board}: pull ${res.status}`); continue }
    const { events: remote } = await res.json() as { events: CommentEvent[] }
    const pulled = appendEvents(dir, board, admitted(readLog(dir, board), remote, bindings)).length
    let pushed = 0
    if (rights[board] === 'comment' || old) {
      // Agent replies share the ordinary thread log; notes and captures stay on this machine.
      const local = readLog(dir, board)
      const marverThreads = localOnlyThreads(local, remote)
      const shipped = old ? threadIds(local, (e) => legacy!.frames.includes(e.frame ?? '')) : null
      // an edit of a message deleted since (here or there) is never sent: the server refuses it, and with it the batch
      const gone = deletedMessages([...local, ...remote])
      const candidates = diffEvents(local, remote.map((e) => e.id)).filter((e) => (!e.agent || publishableAgentEvent(e, local)) && !marverThreads.has(threadOf(e)) && (!shipped || shipped.has(threadOf(e))) && (caps.delete || e.type !== 'delete') && !(e.type === 'edit' && gone.has(e.commentId ?? '')))
      // what the server would refuse - and with it the whole batch, every exchange - is kept here, said, never sent
      const keptHere = unauthorized(candidates, [...local, ...remote], { email: collab.email, id: myId }, { ...caps, operator: session?.operator ?? collab.operator ?? (caps.agentEvents ? true : undefined) }, remote)
      if (keptHere.length) held[board] = keptHere
      const keep = new Set(keptHere.map((h) => h.id))
      const missing = candidates.filter((e) => !keep.has(e.id))
      for (let i = 0; i < missing.length; i += 100) {
        const r = await fetch(`${base}/__mv/api/comments/${board}`, {
          method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
          body: JSON.stringify({ events: missing.slice(i, i + 100).map(publicCommentEvent) }),
        })
        if (r.ok) pushed += (await r.json() as any).accepted ?? 0
        else failures.push(`${board}: push ${r.status} ${((await r.json().catch(() => null)) as any)?.error ?? ''}`.trim())
      }
    }
    out[board] = { pulled, pushed, ...(held[board]?.length ? { held: held[board].length } : {}) }
  }
  saveHeld(root, held)
  // a partial exchange must never read as a clean one - the caller decides retry vs surface
  if (failures.length) throw new Error(`sync incomplete - ${failures.join(' · ')}`)
  return out
}

/** Why an event stays on this machine (Codex r6): the published server checks every author against the signed-in
 *  account and every edit, delete or re-pin against the original message's author. After connecting under another
 *  address, an event written under the old one - or a change to a message the old one wrote, which this machine still
 *  lets you make (own.json) - would be refused there, and with it every comment in its batch, every 30 s. */
export interface Held { id: string; type: string; why: 'another-account' | 'message-of-another-account' | 'thread-kept-here' | 'before-connect' | 'anchor-refused' | 'body-refused' | 'needs-operator' | 'old-canvas' | 'agent-refused' | 'name-refused' | 'no-files' | 'too-big-for-canvas' | 'depends-on-held' | 'needs-held-change' }
/** `caps.files` (0.42): what the server says it stores - without it (every published canvas before 0.43, and a caller
 *  that passes no caps) every event carrying a `files` key stays here, since an older validator refuses it and with it
 *  the whole chunk of 100.
 *  `remote` (0.42): the events the server already holds, for the prospective replay there (default: `log` less `events`). */
export function unauthorized(events: CommentEvent[], log: CommentEvent[], account?: string | { email?: string; id?: string }, caps?: { operator?: boolean; agentEvents?: boolean; drawAnchors?: boolean; files?: FilesCap }, remote?: CommentEvent[]): Held[] {
  const acct = typeof account === 'string' ? { email: account } : account ?? {}
  const myEmail = (acct.email ?? '').toLowerCase(), myId = acct.id ?? ''
  // mine: my address, or - where this transport carries opaque ids (a password or invite session) - my id; unknown
  // (an id, and mine unknown) is the server's to decide
  const mine = (a?: { email?: string; id?: string }): boolean | null =>
    a?.email ? (myEmail ? a.email.toLowerCase() === myEmail : null) : a?.id ? (myId ? a.id === myId : null) : false
  const context = [...log, ...events]
  const authorOf = new Map<string, CommentEvent['author']>()
  const rootOf = new Map<string, string>()
  for (const e of [...log, ...events]) {
    if ((e.type === 'create' || e.type === 'reply') && e.commentId && !authorOf.has(e.commentId)) authorOf.set(e.commentId, e.author)
    if (e.type === 'reply' && e.commentId && e.parentId) rootOf.set(e.commentId, e.parentId)
    if (e.type === 'create' && e.commentId) rootOf.set(e.commentId, e.commentId)
  }
  // no address and no id: written on `marver dev` before this repo was connected (the dev profile's "You", or a name).
  // The published validator takes no author but the session's account, and neither side may change the words to fit
  // (sync compares ids - a rewritten copy forks the stores), so they stay here; the build seeds them as they are (#25)
  const unsigned = (a?: { email?: string; id?: string }) => !a?.email && !a?.id
  const byAuthor = new Set(['create', 'reply', 'react', 'edit', 'reanchor', 'profile', 'delete'])
  const held = new Map<string, Held>()
  // the log's order: by time, then as written
  const at = new Map(events.map((e, i) => [e, i]))
  const before = (a: CommentEvent, b: CommentEvent) => a.ts < b.ts || (a.ts === b.ts && at.get(a)! < at.get(b)!)
  for (const e of events) {
    let why: Held['why'] | null = null
    const target = e.commentId ?? ''
    const draw = (e.type === 'create' || e.type === 'reanchor') && isDrawAnchor(e.anchor)
    const original = context.find((m) => (m.type === 'create' || m.type === 'reply') && m.commentId === target)
    // files first (0.42): no author rule below may wave an event with files through to a server that cannot take them
    if (e.files !== undefined && !caps?.files) why = 'no-files'
    // past what this canvas takes - a file over its max, more files than a message takes there, or no list at all
    // (a hand-edited log): its validator would refuse the event, and with it the chunk
    else if (e.files !== undefined && (!Array.isArray(e.files) || e.files.length > caps!.files!.perMessage || e.files.some((f) => !(typeof f?.size === 'number' && f.size <= caps!.files!.max)))) why = 'too-big-for-canvas'
    else if (draw && !validDrawAnchor(e.anchor)) why = 'anchor-refused'
    else if (e.body !== undefined && (typeof e.body !== 'string' || e.body.length > 10_000)) why = 'body-refused'
    else if ((e.agent || draw) && caps && caps.operator === false) why = 'needs-operator'
    else if ((e.agent && caps && !caps.agentEvents) || (draw && caps && !caps.drawAnchors)) why = 'old-canvas'
    else if ((e.agent !== undefined || e.agentMeta !== undefined) && !publishableAgentEvent(e, context)) why = 'agent-refused'
    else if ((e.type === 'edit' || e.type === 'delete') && original?.agent && !e.agent) why = 'agent-refused'
    else if (caps?.operator === false && (operatorId(e.id) || operatorId(e.commentId))) why = 'needs-operator'
    else if (caps?.operator !== true && reservedMarverName(e.author?.name)) why = 'name-refused'
    else if (e.agent && publishableAgentEvent(e, context)) continue
    else if (!myEmail && !myId) continue
    else if (byAuthor.has(e.type) && unsigned(e.author)) why = 'before-connect'
    else if (byAuthor.has(e.type) && mine(e.author) === false) why = 'another-account'
    else if ((e.type === 'edit' || e.type === 'delete' || e.type === 'reanchor') && authorOf.has(target) && unsigned(authorOf.get(target))) why = 'before-connect'
    else if ((e.type === 'edit' || e.type === 'delete' || e.type === 'reanchor') && mine(authorOf.get(target)) === false) why = 'message-of-another-account'
    if (why) held.set(e.id, { id: e.id, type: e.type, why })
  }
  // what depends on a kept message stays too, whatever the order: a reply to a kept thread, an edit or a reaction of a
  // kept reply - every event whose message, or whose message's thread, is kept. One written before connecting carries
  // its reason on to what hangs on it, so the board says one thing about them.
  const dependents = () => { for (let grew = true; grew;) {
    grew = false
    const keptMsgs = new Map(events.filter((e) => held.has(e.id) && (e.type === 'create' || e.type === 'reply') && e.commentId).map((e) => [e.commentId!, held.get(e.id)!.why]))
    const keptThreads = new Set([...keptMsgs.keys()].map((m) => rootOf.get(m) ?? m).filter((m) => keptMsgs.has(m)))
    for (const e of events) {
      if (held.has(e.id)) continue
      const target = e.type === 'reply' ? e.parentId : e.commentId
      const root = target ? rootOf.get(target) ?? target : ''
      const on = target && keptMsgs.has(target) ? target : root && keptThreads.has(root) ? root : ''
      if (on) { held.set(e.id, { id: e.id, type: e.type, why: keptMsgs.get(on) === 'before-connect' ? 'before-connect' : 'thread-kept-here' }); grew = true; continue }
      // an edit after a held edit of the same message (0.42): sent alone it would land on the message without the held
      // change - an edit `{ body: '' }` after a held files edit would empty the published message
      if (e.type === 'edit' && e.commentId && events.some((h) => h !== e && h.type === 'edit' && h.commentId === e.commentId && held.has(h.id) && before(h, e))) {
        held.set(e.id, { id: e.id, type: e.type, why: 'depends-on-held' }); grew = true
      }
    }
  } }
  dependents()
  // what the server ends with (0.42, Codex #7): the batch was judged locally as a whole, but the server replays only what
  // is sent - an edit clearing the words, sent, with the later edit that adds the files held, would leave the published
  // message empty. Replayed as the server will (what it holds plus what is sent, by time): a message left with no words
  // and no files keeps back the sent edit that emptied it for good - and, by the rule above, every later edit of it -
  // until nothing sent empties a message
  const sentIds = new Set(events.map((e) => e.id))
  const there = remote ?? log.filter((e) => !sentIds.has(e.id))
  const order = (a: CommentEvent, b: CommentEvent) => a.ts - b.ts || (a.id < b.id ? -1 : 1)
  for (let grew = true; grew;) {
    grew = false
    const sent = events.filter((e) => !held.has(e.id))
    const all = [...there, ...sent]
    const threads = replay(all)
    const messageOf = (id: string) => { for (const t of threads) { if (t.id === id) return t; const r = t.replies.find((x) => x.id === id); if (r) return r } return undefined }
    const touched = new Set(sent.filter((e) => e.type === 'edit' && e.commentId).map((e) => e.commentId!))
    for (const id of touched) {
      const now = messageOf(id)
      // deleted there (or not there at all): nothing to empty
      if (!now || hasContent(now)) continue
      const original = all.filter((e) => (e.type === 'create' || e.type === 'reply') && e.commentId === id).sort(order)[0]
      if (!original) continue
      // the edit after which it stays empty: words and files as each edit leaves them (one that leaves either out keeps it)
      let state: { body?: unknown; files?: unknown } = { body: original.body, files: original.files }, culprit: CommentEvent | null = null
      for (const e of all.filter((x) => x.type === 'edit' && x.commentId === id).sort(order)) {
        const was = hasContent(state)
        state = { body: e.body !== undefined ? e.body : state.body, files: Array.isArray(e.files) ? e.files : state.files }
        if (hasContent(state)) culprit = null
        else if (was) culprit = e
      }
      if (culprit && sentIds.has(culprit.id) && !held.has(culprit.id)) { held.set(culprit.id, { id: culprit.id, type: culprit.type, why: 'needs-held-change' }); grew = true }
    }
    if (grew) dependents()
  }
  return events.filter((e) => held.has(e.id)).map((e) => held.get(e.id)!)
}
/**
 * Identity bindings (Codex r9): an address and the opaque id a published canvas gives it, learned only from that canvas's
 * own `/me`, signed in as that address - never from an event, whose ids anyone may choose. Per canvas origin, kept in
 * `design/.local/identity-bindings.json` (never synced) so a reconnect under another address still recognises the first
 * one's messages as the server projects them.
 */
const bindingsFile = (root: string) => join(root, 'design', '.local', 'identity-bindings.json')
const readBindings = (root: string): Record<string, Record<string, string>> => {
  try { const v = JSON.parse(readFileSync(bindingsFile(root), 'utf8')); return v && typeof v === 'object' && !Array.isArray(v) ? v : {} } catch { return {} }
}
const originOf = (base: string) => { try { return new URL(base).origin } catch { return base.replace(/\/+$/, '') } }
export function identityBindings(root: string, base: string): Record<string, string> {
  const all = readBindings(root)
  const here = Object.hasOwn(all, originOf(base)) ? all[originOf(base)] : {}
  const out: Record<string, string> = Object.create(null)
  for (const [email, id] of Object.entries(here ?? {})) if (typeof id === 'string' && /^[0-9a-f]{24}$/.test(id)) out[email.toLowerCase()] = id
  return out
}
export function bindIdentity(root: string, base: string, email: string, id: string): void {
  if (!/^[0-9a-f]{24}$/.test(id) || !email) return
  const all = readBindings(root)
  const o = originOf(base)
  const here: Record<string, string> = Object.assign(Object.create(null), Object.hasOwn(all, o) ? all[o] : {})
  if (here[email.toLowerCase()] === id) return
  here[email.toLowerCase()] = id
  try {
    mkdirSync(join(root, 'design', '.local'), { recursive: true })
    writeFileSync(bindingsFile(root), JSON.stringify({ ...all, [o]: here }, null, 1) + '\n', { mode: 0o600 })
  } catch { /* without it, an earlier account's projected messages are left as they are - never wrongly changed */ }
}

const heldFile = (root: string) => join(root, 'design', '.local', 'sync-held.json')
/** The last exchange's kept events, per board - what `marver comments sync` says, and what stays until you change it. */
function saveHeld(root: string, held: Record<string, Held[]>): void {
  try {
    if (!Object.keys(held).length) { if (existsSync(heldFile(root))) unlinkSync(heldFile(root)); return }
    mkdirSync(join(root, 'design', '.local'), { recursive: true })
    writeFileSync(heldFile(root), JSON.stringify({ at: Date.now(), boards: held }, null, 1) + '\n')
  } catch { /* the status is a convenience; the events stay in the log either way */ }
}
/** "1 edit kept local: written under another account" - one line per board and reason. */
export function heldWords(held: Held[]): string[] {
  const by = new Map<string, Held[]>()
  for (const h of held) by.set(h.why, [...(by.get(h.why) ?? []), h])
  const what = (hs: Held[]) => { const types = [...new Set(hs.map((h) => h.type))]; const n = hs.length; return types.length === 1 ? `${n} ${types[0]}${n === 1 ? '' : 's'}` : `${n} events` }
  const words: Record<Held['why'], string> = {
    'another-account': 'written under another account',
    'message-of-another-account': 'its comment was written under another account',
    'thread-kept-here': 'its thread is kept local',
    'before-connect': 'written on marver dev before this repo was connected - the next publish carries them',
    'anchor-refused': 'the drawing anchor is invalid',
    'body-refused': 'the body exceeds 10,000 characters',
    'needs-operator': "connect with --token to publish Marver's replies and drawing anchors",
    'old-canvas': 'the canvas runs an older marver - publish it again',
    'agent-refused': 'this Marver event cannot be published',
    'name-refused': 'Marver is a reserved name',
    'no-files': 'files reach published canvases with marver 0.43 - kept local',
    'too-big-for-canvas': 'a file is larger than this canvas takes',
    'depends-on-held': 'an earlier change to this comment is kept local',
    'needs-held-change': 'without a later change kept local it would leave the comment empty',
  }
  return [...by].map(([why, hs]) => `${what(hs)} kept local: ${words[why as Held['why']]}`)
}
export function readHeld(root: string): Record<string, Held[]> {
  try { return JSON.parse(readFileSync(heldFile(root), 'utf8')).boards ?? {} } catch { return {} }
}

/** What a server's comment API takes (`GET /__mv/api/capabilities`, 0.31): anything but a JSON answer that says so
 *  (an older server's 404, its gate page) is an older server - nothing new is sent to it. */
export async function serverCapabilities(base: string, headers: Record<string, string> = {}): Promise<{ delete: boolean; agentEvents?: true; drawAnchors?: true; files?: FilesCap }> {
  try {
    const r = await fetch(`${base.replace(/\/+$/, '')}/__mv/api/capabilities`, { headers })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return { delete: false }
    const b = await r.json() as { delete?: unknown; agentEvents?: unknown; drawAnchors?: unknown; files?: unknown }
    const files = filesCapOf(b?.files)
    return { delete: b?.delete === true, ...(b?.agentEvents === true ? { agentEvents: true } : {}), ...(b?.drawAnchors === true ? { drawAnchors: true } : {}), ...(files ? { files } : {}) }
  } catch { return { delete: false } }
}

/** A server's `files` capability (0.42): only an object whose `max` and `perMessage` are positive safe integers counts
 *  (`full` only when `true`); anything else is a server without files. */
export function filesCapOf(f: unknown): FilesCap | undefined {
  if (!f || typeof f !== 'object' || Array.isArray(f)) return undefined
  const { max, perMessage, full } = f as Record<string, unknown>
  const n = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
  if (!n(max) || !n(perMessage)) return undefined
  return { max, perMessage, ...(full === true ? { full: true } : {}) }
}

/** What of a pull may join the local log (spec 31, Codex r4): the server validated each event against ITS log, which
 *  never held this machine's own messages (Marver's notes, captures - never pushed). So a message id already here is
 *  one message's: another event claiming it as a new message is refused, and an edit or a delete of it must come from
 *  its original author. Agent corrections require agent provenance too; local-only messages stay untouched. */
export function admitted(local: CommentEvent[], remote: CommentEvent[], bindings: Readonly<Record<string, string>> = {}): CommentEvent[] {
  const msgs = new Map<string, CommentEvent>()
  for (const e of local) if ((e.type === 'create' || e.type === 'reply') && e.commentId && !msgs.has(e.commentId)) msgs.set(e.commentId, e)
  // the server's own copy of each message: its author as THIS transport carries it - an email for the operator's
  // session, an opaque id for a password or invite one (Codex r7) - compared with the mutation's in the same terms
  const theirs = new Map<string, CommentEvent>()
  for (const e of remote) if (e && (e.type === 'create' || e.type === 'reply') && e.commentId && !theirs.has(e.commentId)) theirs.set(e.commentId, e)
  const key = (a?: { email?: string; id?: string }) => (a?.email ?? a?.id ?? '').toLowerCase()
  const localIds = new Set(local.map((e) => e.id))
  const offLimits = localOnlyThreads(local, remote)
  const out: CommentEvent[] = []
  for (const e of remote) {
    if (e && !e.agent && (operatorId(e.id) || operatorId(e.commentId))) continue
    if (!e || typeof e.id !== 'string' || localIds.has(e.id)) { out.push(e); continue }   // already here: appendEvents keeps one
    if ((e.type === 'create' || e.type === 'reply') && e.commentId) {
      if (msgs.has(e.commentId)) continue
      msgs.set(e.commentId, e)
    } else if ((e.type === 'edit' || e.type === 'delete') && e.commentId) {
      const orig = msgs.get(e.commentId), there = theirs.get(e.commentId)
      // The message here must be the very one the server holds; Marver mutations must carry agent provenance.
      if (!orig || !there || there.id !== orig.id || !!orig.agent !== !!there.agent || ((e.agent || orig.agent) && !publishableAgentEvent(e, remote)) || offLimits.has(e.commentId)) continue
      // ids are a client's to choose (Codex r8): the server's copy must be written by whoever wrote the one here - the
      // same address, the same opaque id, or an address here and the opaque id this canvas told us, signed in as that
      // address, is its (a binding - any account this machine has connected as). Otherwise someone reused the ids of a
      // message this machine never pushed
      const sameAuthor = (orig.author?.email && there.author?.email) ? key(orig.author) === key(there.author)
        : (orig.author?.id && there.author?.id) ? orig.author.id === there.author.id
        : !!orig.author?.email && !!there.author?.id ? Object.hasOwn(bindings, key(orig.author)) && bindings[key(orig.author)] === there.author.id
        // ...and the other way (Codex r10): an id here (pulled through a password session), an address there (the
        // operator's canonical transport) - the same binding, read backwards
        : !!orig.author?.id && !!there.author?.email && Object.hasOwn(bindings, key(there.author)) && bindings[key(there.author)] === orig.author.id
      if (!sameAuthor) continue
      if (!key(e.author) || key(e.author) !== key(there.author)) continue
    }
    out.push(e)
  }
  return out
}

/** The account endpoints live BEHIND the canvas gate (the outer READ boundary), so
 *  connecting passes the gate first when a canvas password is set. */
async function gateCookie(base: string, canvasPassword?: string): Promise<string> {
  if (!canvasPassword) return ''
  const res = await fetch(`${base}/__mv/auth`, {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: `password=${encodeURIComponent(canvasPassword)}&next=`,
  })
  const cookie = res.headers.getSetCookie?.().find((c) => c.startsWith('mv_a=')) ?? ''
  const tok = /^mv_a=([^;]+)/.exec(cookie)?.[1]
  if (!tok) throw new Error('the canvas password was not accepted')
  return `mv_a=${tok}`
}

async function sessionFrom(res: Response, ctx: string): Promise<string> {
  if (!res.ok) {
    const err = (await res.json().catch(() => null) as any)?.error
    throw new Error(err ?? `${ctx} failed (${res.status})`)
  }
  const cookie = res.headers.getSetCookie?.().find((c) => c.startsWith('mv_s=')) ?? ''
  const token = /^mv_s=([\w-]+)/.exec(cookie)?.[1]
  if (!token) throw new Error('the canvas did not issue a session - is collaboration enabled on it (MARVER_DATA_DIR)?')
  return token
}

/** Sign in against a published canvas and persist the device credential. The account's
 *  identity rides along: locally-born events carry it as their author snapshot (the
 *  server validates the claim against the session - it never rewrites events). */
export async function connect(root: string, url: string, email: string, password: string, canvasPassword?: string): Promise<void> {
  const base = url.replace(/\/+$/, '')
  const gate = await gateCookie(base, canvasPassword)
  const res = await fetch(`${base}/__mv/api/auth/signin`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(gate ? { cookie: gate } : {}) },
    body: JSON.stringify({ email, password }),
  })
  // An identity-mode canvas does not let this endpoint through its gate at all,
  // so what comes back is the gate PAGE. Read that for what it is rather than
  // reporting "sign-in failed" at somebody whose password was never the problem.
  if ((res.headers.get('content-type') ?? '').includes('text/html'))
    throw new Error(
      'this canvas signs people in with Marver ID, so there is no password to use here.\n' +
      '  Set MARVER_CLI_TOKEN=$(openssl rand -hex 24) on the canvas, then run:\n' +
      `    npx marver comments connect ${base} --token <that same value>`)
  const token = await sessionFrom(res, 'sign-in')
  const user = (await res.clone().json().catch(() => null) as any)?.user
  saveCollab(root, { url: base, token, email: user?.email ?? email, name: user?.name, avatar: user?.avatar, operator: false })
}

/** Claim an invite from the CLI (the dev-first path - no published UI needed). */
export async function connectClaim(root: string, url: string, invite: string, profile: { password: string; name: string }, canvasPassword?: string): Promise<void> {
  const base = url.replace(/\/+$/, '')
  const gate = await gateCookie(base, canvasPassword)
  const res = await fetch(`${base}/__mv/api/auth/claim`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(gate ? { cookie: gate } : {}) },
    body: JSON.stringify({ token: invite, ...profile }),
  })
  const token = await sessionFrom(res, 'claim')
  const user = (await res.clone().json().catch(() => null) as any)?.user
  saveCollab(root, { url: base, token, email: user?.email, name: user?.name ?? profile.name, avatar: user?.avatar, operator: false })
}

/**
 * Connect with the canvas's `MARVER_CLI_TOKEN` - the operator's own credential.
 *
 * The path that works whatever the canvas gates on, and the only one that works
 * when it gates on Marver ID: an identity account has no password for `connect`
 * to present, and the session its sign-in produced lives in an HttpOnly cookie
 * the terminal cannot read. The token is set in the deployment environment
 * rather than handed out by a page, because a page that mints CLI credentials is
 * a page an authored frame can drive - see the note on `operatorUser`.
 *
 * Checked before it is written, so a mistyped token fails here, once, in front
 * of somebody - rather than being persisted and failing on every sync from now
 * on. No canvas password is needed: the token IS gate passage.
 */
export async function connectToken(root: string, url: string, token: string): Promise<void> {
  const base = url.replace(/\/+$/, '')
  if (!token.trim()) throw new Error('that token is empty - is MARVER_CLI_TOKEN set in your shell?')
  // The same floor the canvas enforces at boot, applied here so a too-short value
  // is a sentence rather than a 401 that reads like the canvas is misconfigured.
  if (token.length < MIN_CLI_TOKEN)
    throw new Error(
      `that token is ${token.length} characters and the canvas will not honour anything under ${MIN_CLI_TOKEN}.\n` +
      '  Generate one: MARVER_CLI_TOKEN=$(openssl rand -hex 24), set it on the canvas, and use the same value here.')
  // Refused here rather than sent, because a token the header grammar cannot
  // carry produces an opaque TypeError from `fetch` and, on the canvas, nothing
  // at all. `openssl rand -base64` output lands here often enough to name it.
  if (!CLI_TOKEN_CHARS.test(token))
    throw new Error(
      'that token has characters an Authorization header cannot carry (letters, digits, _ and - only).\n' +
      "  If it came from `openssl rand -base64`, regenerate it with `openssl rand -hex 24`\n" +
      '  and set the same value as MARVER_CLI_TOKEN on the canvas.')

  const res = await fetch(`${base}/__mv/api/cli-session`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: '{}',
  })
  // The gate answers HTML to anything it does not recognise, and a REFUSED
  // operator token is exactly that - it never becomes a caller the gate knows.
  // So an html body here is the ordinary wrong-token case, not a broken canvas,
  // and saying "is collaboration enabled?" at somebody who mistyped a secret
  // sends them to check the wrong thing entirely.
  const html = (res.headers.get('content-type') ?? '').includes('text/html')
  if (res.status === 404)
    throw new Error(`${base} has no CLI sign-in - it is running a marver older than 0.11.0`)
  if (res.status === 401 || html)
    // A gate page and a 401 are the same answer wearing different clothes, and an
    // OLDER identity-gated canvas produces the gate page too - it has no such
    // route, so its gate simply does not recognise the caller and answers with
    // HTML and a 200. Nothing in the response distinguishes the three, so the
    // message owns all of them rather than guessing one and sending somebody to
    // check the wrong thing.
    throw new Error(
      'the canvas would not accept that token.\n' +
      `  - is it the same value as MARVER_CLI_TOKEN on ${base}?\n` +
      '  - has the owner signed in yet? the token acts as the owner, so it does nothing until one exists\n' +
      '  - is MARVER_DATA_DIR set on the canvas? without it there are no accounts at all\n' +
      '  - is the canvas running marver 0.11.0 or newer? older ones have no CLI sign-in at all')
  if (!res.ok) throw new Error(`the canvas answered ${res.status} - is it up?`)

  // What gets persisted is the SESSION, never the operator secret: this file
  // lives in a repo for the life of the project, and a credential that cannot be
  // revoked or expired is the wrong thing to leave lying in one.
  const body = await res.json().catch(() => null) as any
  if (!body?.token || !body?.user?.email)
    throw new Error('the canvas accepted the token but issued nothing - is it running a current marver?')
  saveCollab(root, { url: base, token: body.token, email: body.user.email, name: body.user.name, avatar: body.user.avatar, operator: true })
}

/** The thread an event belongs to: a reply names its root; everything else names its comment. */
const threadOf = (e: CommentEvent): string => e.parentId ?? e.commentId ?? ''

/** Threads that live on this machine only: started by Marver (an agent's `comments new`) or by a Jam
 *  capture (its words, spoken or typed - 0.26). Every id that resolves to one - the thread, and each reply
 *  in it (an edit or reaction names the reply) - is in the set, so `threadOf` of any event in such a
 *  thread hits it.
 *
 *  `remote`, the published canvas's events (#30): a thread whose very create event is there - a build
 *  before 0.26 seeded Marver's notes - is not this machine's alone, so it leaves the set; Marver's own
 *  messages the canvas lacks (its reply in such a thread) stay in it, and with them what names them. The
 *  same EVENT, never just its comment id: anyone commenting there chooses comment ids, and a guessed one
 *  must not open a local thread to the canvas. */
export function localOnlyThreads(events: CommentEvent[], remote: CommentEvent[] = []): Set<string> {
  const there = new Set(remote.flatMap((e) => (e && typeof e.id === 'string' ? [e.id] : [])))
  const out = threadIds(events, (e) => (!!e.agent || !!e.capture) && !there.has(e.id))
  const shipped = threadIds(events, (e) => (!!e.agent || !!e.capture) && there.has(e.id))
  for (const e of events) if (e.type === 'reply' && e.agent && e.commentId && shipped.has(e.commentId) && !publishableAgentEvent(e, events) && !there.has(e.id)) out.add(e.commentId)
  return out
}

/** Every id that resolves to a thread whose root passes `root` - the thread, and each reply in it. */
function threadIds(events: CommentEvent[], root: (create: CommentEvent) => boolean): Set<string> {
  const roots = new Set(events.filter((e) => e.type === 'create' && e.commentId && root(e)).map((e) => e.commentId!))
  const out = new Set(roots)
  for (const e of events) if (e.type === 'reply' && e.parentId && roots.has(e.parentId) && e.commentId) out.add(e.commentId)
  return out
}
