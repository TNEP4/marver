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
import { chmodSync, closeSync, constants, existsSync, fstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { createHash, randomBytes } from 'node:crypto'
import { join } from 'node:path'
import { appendEvents, diffEvents, listBoards, readLog, shareable, type CommentEvent } from './comments.ts'
import { blobPath, LocalStoreError, localStore, storeExpected, validBoard, verifyRef, type Store } from './files.ts'
import { deletedMessages, replay } from '../shared/events.ts'
import { AS_HEADER, FILE_ID, FILES_CAP_QUERY, FILE_LIMITS, hasContent, parseFilesCap, sameStored, TOUCH_HEADER, validFileRef, validFileRefs, type FileRef, type FilesCap } from '../shared/files.ts'
import { anchorProblems, isDrawAnchor } from '../shared/anchor.ts'
import { isThreadMove, operatorId, publicCommentEvent, publishableAgentEvent, reservedMarverName } from '../shared/agent-events.ts'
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

/** What one exchange did on a board: events in and out, events kept here, and (0.43) blobs in and out - with
 *  `notSent`, the files of messages already on the canvas that it could not be given (`FileSync.backfill`). */
export interface BoardSync { pulled: number; pushed: number; held?: number; files?: { pulled: number; sent: number; notSent?: FileNotSent[] } }
/** A file of a message already on the canvas (a build seeds the event, never the blob - D6) that this machine has and
 *  could not send it: larger than the canvas takes, refused by it (413, 415, 507, or another file under that id), or
 *  this machine's copy is not the file named. No event of this push carries it, so nothing is held for it - said here,
 *  kept in `sync-held.json`, tried again on later runs (a refusal after an hour). */
export interface FileNotSent { id: string; name: string; why: 'too-big-for-canvas' | 'file-refused' | 'file-missing-here' }
/** Knobs for tests: the pull's deadline (60 s) and the clock. */
export interface SyncOpts { pullMs?: number; now?: () => number }

/**
 * One full exchange. Returns per-board counts, or throws on auth/network failure.
 *
 * With a canvas that stores files (0.43, plan specs/43 section 7), each board also: pulls the blobs its live messages
 * name that this machine lacks (verified, bounded - `FileSync.pull`); sends the blobs of its live messages the canvas
 * does not serve (the build seeds events, never blobs - D6, read-only boards too for the operator); and before every
 * request, sends the blobs its events name (a touch, then the bytes). Requests are cut where the canvas is left valid
 * (`chunkEvents`); a file not on this machine, a file the canvas refused, an event no request can carry are held, with
 * what depends on them. A transient failure (429, 5xx, the network) leaves its events for the next run and fails this
 * one, as before.
 *
 * A blob leaves this machine only for one of this repo's own events (0.43 security audit, finding B): never for an
 * event pulled into its log (`readPulled`, noted before it is appended), and a backfill only for an own event the canvas
 * holds as the same event (`backfillRefs`) - a message only the canvas has never sends a file from here.
 */
/** One sync at a time per repo (security verification r1, audit B): a run reads which events were pulled
 *  (`sync-pulled.json`) before it awaits the canvas, so two runs at once - the dev server's loop and a `comments sync`,
 *  or two loops - could each see the other's pulled event as this repo's own, and rewrite each other's record. In this
 *  process the runs queue; across processes `design/.local/sync.lock` names its holder, and a run that finds a live
 *  holder stops at once ("another sync is running") - the dev loop tries again on its next tick. */
const syncChains = new Map<string, Promise<unknown>>()
export function syncOnce(root: string, collab: Collab, opts: SyncOpts = {}): Promise<Record<string, BoardSync>> {
  const prev = syncChains.get(root) ?? Promise.resolve()
  const run = prev.then(() => withSyncLock(root, () => syncOnceHeld(root, collab, opts)))
  const tail = run.catch(() => {})
  syncChains.set(root, tail)
  void tail.then(() => { if (syncChains.get(root) === tail) syncChains.delete(root) })
  return run
}
export const SYNC_BUSY = 'another comments sync is running on this repo - try again in a moment'
const pidAlive = (pid: number): boolean => { try { process.kill(pid, 0); return true } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM' } }
async function withSyncLock<T>(root: string, fn: () => Promise<T>): Promise<T> {
  const dir = join(root, 'design', '.local')
  mkdirSync(dir, { recursive: true })
  const p = join(dir, 'sync.lock')
  const mine = `${process.pid} ${randomBytes(8).toString('hex')}`
  for (let tries = 0; ; tries++) {
    try {
      const fd = openSync(p, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600)
      try { writeSync(fd, mine) } finally { closeSync(fd) }
      break
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST' || tries > 0) throw tries > 0 ? new Error(SYNC_BUSY) : e
      let pid = NaN
      try { pid = Number(readFileSync(p, 'utf8').split(' ')[0]) } catch { /* gone meanwhile: try again */ }
      // a holder that is alive keeps it, however long its pulls take; one that died left it - taken back once
      if (Number.isSafeInteger(pid) && pid > 0 && pidAlive(pid)) throw new Error(SYNC_BUSY)
      try { unlinkSync(p) } catch { /* someone else took it back first */ }
    }
  }
  try { return await fn() } finally {
    try { if (readFileSync(p, 'utf8') === mine) unlinkSync(p) } catch { /* already gone */ }
  }
}

async function syncOnceHeld(root: string, collab: Collab, opts: SyncOpts): Promise<Record<string, BoardSync>> {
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
  const operator = session?.operator ?? collab.operator ?? (caps.agentEvents ? true : undefined)
  // blobs (0.43): only with a canvas that says it stores them
  const blobs = caps.files ? new FileSync(root, base, auth, caps.files, typeof myId === 'string' && /^[0-9a-f]{24}$/.test(myId) ? myId : undefined, opts) : null

  const boards = [...new Set([...Object.keys(rights), ...listBoards(dir), ...(legacy ? [legacy.board] : [])])]
  const out: Record<string, BoardSync> = {}
  const failures: string[] = []
  const held: Record<string, Held[]> = {}
  const filesNotSent: Record<string, FileNotSent[]> = {}
  // the events naming files this log took from a canvas (finding B): never this repo's own, never a reason to send a
  // blob. Unreadable: nothing naming files is taken, and no blob is sent - said, the run failed
  const pulledHere = readPulled(root)
  if (!pulledHere) failures.push('design/.local/sync-pulled.json cannot be read - no file is sent, and no comment with files taken, until it can')
  try {
    for (const board of boards) {
      const old = legacy?.board === board
      if (!(board in rights) && !old) continue  // local-only board: nothing published to sync with
      const res = await fetch(`${base}/__mv/api/comments/${board}`, { headers: auth })
      if (!res.ok) { failures.push(`${board}: pull ${res.status}`); continue }
      const { events: remote } = await res.json() as { events: CommentEvent[] }
      const before = readLog(dir, board)
      let incoming = admitted(before, remote, bindings)
      // what of it names files and is new here: noted as pulled BEFORE it joins the log, or not taken this run
      const had = new Set(before.map((e) => e.id))
      const filed = incoming.filter((e) => e && typeof e.id === 'string' && !had.has(e.id) && e.files !== undefined).map((e) => e.id)
      if (filed.length) {
        let noted = !!pulledHere
        if (pulledHere) try { notePulled(root, pulledHere, board, filed) } catch { noted = false; failures.push(`${board}: ${filed.length} comment${filed.length === 1 ? '' : 's'} with files not taken - design/.local/sync-pulled.json could not be written`) }
        if (!noted) { const skip = new Set(filed); incoming = incoming.filter((e) => !skip.has(e?.id)) }
      }
      const pulled = appendEvents(dir, board, incoming).length
      // never this repo's own: pulled into the log (or not known, the ledger unreadable) - its files are asked for, never sent
      const foreign = (e: CommentEvent) => !pulledHere || !!pulledHere[board]?.has(e.id)
      let pushed = 0
      const moved = { pulled: 0, sent: 0 }
      let notSent: FileNotSent[] = []
      // the blobs of what is live there (never on the legacy board, D12): pulled when missing here, sent when missing there
      if (blobs && !old) {
        moved.pulled += await blobs.pull(board, remote)
        if (rights[board] === 'comment' || operator === true) {
          // only the files of this repo's own events the canvas holds as the same events (finding B)
          const back = await blobs.backfill(board, remote, backfillRefs(readLog(dir, board), remote, pulledHere ? pulledHere[board] ?? new Set() : null))
          if (back.failed) failures.push(`${board}: ${back.failed} file${back.failed === 1 ? '' : 's'} could not be sent`)
          // what can never go as it is (Codex code r1 #8): no event of this push carries it to be held, so it is said
          notSent = back.notSent
        }
      }
      if (rights[board] === 'comment' || old) {
        // Agent replies share the ordinary thread log; notes and captures stay on this machine.
        const local = readLog(dir, board)
        const marverThreads = localOnlyThreads(local, remote)
        const shipped = old ? threadIds(local, (e) => legacy!.frames.includes(e.frame ?? '')) : null
        // an edit of a message deleted since (here or there) is never sent: the server refuses it, and with it the batch
        const gone = deletedMessages([...local, ...remote])
        const candidates = diffEvents(local, remote.map((e) => e.id)).filter((e) => (!e.agent || publishableAgentEvent(e, local)) && !marverThreads.has(threadOf(e)) && (!shipped || shipped.has(threadOf(e))) && (caps.delete || e.type !== 'delete') && !(e.type === 'edit' && gone.has(e.commentId ?? '')))
        // the legacy board takes no files (D12): judged as a canvas without them
        const boardCaps = { ...caps, files: old ? undefined : caps.files, operator }
        const account = { email: collab.email, id: myId }
        const context = [...local, ...remote]
        // what the server would refuse - and with it the whole request, every exchange - is kept here, said, never sent.
        // Holds decided by the blobs and by the cuts join `pre` and are judged again, so what depends on them follows
        const pre = new Map<string, Held['why']>()
        const unsentHere = new Set<string>()
        let keptHere: Held[] = [], plan: { chunks: CommentEvent[][]; held: string[]; big: string[] } = { chunks: [], held: [], big: [] }
        for (;;) {
          keptHere = unauthorized(candidates, context, account, boardCaps, remote, pre)
          const keep = new Set(keptHere.map((h) => h.id))
          // blobs first (plan section 7): every file an event to be sent names, on the canvas before the request
          if (blobs && !old) {
            let grew = false
            for (const e of candidates) {
              if (keep.has(e.id) || unsentHere.has(e.id) || !Array.isArray(e.files)) continue
              // the candidate's own refs only; an event pulled here (the canvas has since dropped it) never sends its
              // files from this machine (finding B) - asked for, and held when the canvas lacks them
              for (const ref of e.files) {
                const got = await blobs.ensure(board, ref, !foreign(e))
                if (got === 'present') continue
                if (got === 'transient') unsentHere.add(e.id)
                else { pre.set(e.id, got === 'refused' ? 'file-refused' : 'file-missing-here'); grew = true }
                break
              }
            }
            if (grew) continue
          }
          // a transient failure is not a hold (nothing is said about it, the next run tries again) - but what depends on
          // it waits with it, by the same rules
          const unsent = unsentHere.size
            ? new Set(unauthorized(candidates, context, account, boardCaps, remote, new Map([...pre, ...[...unsentHere].map((id) => [id, 'file-refused'] as const)])).map((h) => h.id))
            : keep
          plan = chunkEvents(candidates.filter((e) => !unsent.has(e.id)), remote)
          if (!plan.held.length) break
          for (const id of plan.held) pre.set(id, plan.big.includes(id) ? 'too-big-to-send' : 'needs-held-change')
        }
        if (keptHere.length) held[board] = keptHere
        if (unsentHere.size) failures.push(`${board}: ${unsentHere.size} event${unsentHere.size === 1 ? '' : 's'} wait for a file the canvas could not take now`)
        for (const chunk of plan.chunks) {
          const post = () => fetch(`${base}/__mv/api/comments/${board}`, {
            method: 'POST', headers: { ...auth, 'content-type': 'application/json' },
            body: JSON.stringify({ events: chunk.map(publicCommentEvent) }),
          })
          let r = await post()
          let answer = await r.json().catch(() => null) as { accepted?: number; error?: string; missing?: unknown } | null
          // a blob the canvas no longer has (a new volume, a cache that was wrong): forgotten, sent again, and the request
          // tried once more
          if (r.status === 409 && blobs && Array.isArray(answer?.missing) && answer.missing.length) {
            const ids = new Set(answer.missing.filter((x): x is string => typeof x === 'string'))
            blobs.forget(board, ids)
            // each named by an event of this request; sent only for one of this repo's own (finding B), as that event names it
            const refs = new Map<string, { ref: FileRef; send: boolean }>()
            for (const e of chunk) for (const f of Array.isArray(e.files) ? e.files : []) {
              if (!ids.has(f.id)) continue
              const send = !foreign(e), had = refs.get(f.id)
              if (!had || (send && !had.send)) refs.set(f.id, { ref: f, send })
            }
            let again = refs.size === ids.size
            for (const { ref, send } of refs.values()) if ((await blobs.ensure(board, ref, send)) !== 'present') again = false
            if (again) { r = await post(); answer = await r.json().catch(() => null) as typeof answer }
          }
          if (r.ok) { pushed += answer?.accepted ?? 0; blobs?.named(board, chunk); continue }
          failures.push(`${board}: push ${r.status} ${answer?.error ?? ''}`.trim())
          // the cuts were judged one after another: a later request may count on this one, so none is sent after it
          break
        }
      }
      if (blobs) moved.sent += blobs.sentOn(board)
      if (notSent.length) filesNotSent[board] = notSent
      const files = { ...moved, ...(notSent.length ? { notSent } : {}) }
      out[board] = { pulled, pushed, ...(held[board]?.length ? { held: held[board].length } : {}), ...(moved.pulled || moved.sent || notSent.length ? { files } : {}) }
    }
  } finally {
    // what was learned about the canvas's blobs is kept even when a board failed half way
    blobs?.save()
  }
  saveHeld(root, held, filesNotSent)
  // a partial exchange must never read as a clean one - the caller decides retry vs surface
  if (failures.length) throw new Error(`sync incomplete - ${failures.join(' · ')}`)
  return out
}

/** Why an event stays on this machine (Codex r6): the published server checks every author against the signed-in
 *  account and every edit, delete or re-pin against the original message's author. After connecting under another
 *  address, an event written under the old one - or a change to a message the old one wrote, which this machine still
 *  lets you make (own.json) - would be refused there, and with it every comment in its batch, every 30 s. */
export interface Held { id: string; type: string; why: 'another-account' | 'message-of-another-account' | 'thread-kept-here' | 'before-connect' | 'anchor-refused' | 'body-refused' | 'needs-operator' | 'old-canvas' | 'agent-refused' | 'name-refused' | 'no-files' | 'too-big-for-canvas' | 'depends-on-held' | 'needs-held-change' | 'file-missing-here' | 'file-refused' | 'too-big-to-send' }
/** `caps.files` (0.42): what the server says it stores - without it (every published canvas before 0.43, the legacy
 *  all-scenes board (plan specs/43 D12), and a caller that passes no caps) every event carrying a `files` key stays here,
 *  since that validator refuses it and with it the whole request.
 *  `remote` (0.42): the events the server already holds, for the prospective replay there (default: `log` less `events`).
 *  `pre` (0.43, plan specs/43 section 7): holds decided outside this pure judgement - a file not on this machine, a file
 *  the canvas refused, a run no request can carry - so that what depends on them follows by the same rules. */
export function unauthorized(events: CommentEvent[], log: CommentEvent[], account?: string | { email?: string; id?: string }, caps?: { operator?: boolean; agentEvents?: boolean; drawAnchors?: boolean; threadMoves?: boolean; files?: FilesCap }, remote?: CommentEvent[], pre?: ReadonlyMap<string, Held['why']>): Held[] {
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
  // the anchor rules the canvas checks (spec 48 C): against what it holds before these
  const sending = new Set(events.map((e) => e.id))
  const anchorWhy = new Map(anchorProblems(events, log.filter((e) => !sending.has(e.id))).map((w, i) => [events[i], w]))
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
    // a ref the validator cannot take (a hand-edited log): refused there, and with it the request - past what it takes
    else if (e.files !== undefined && !validFileRefs(e.files, caps!.files!.perMessage)) why = 'too-big-for-canvas'
    // one event no request can carry (0.43): the server reads at most 256 KB a request, sync cuts at 200 KB
    else if (eventBytes(e) + BODY_OVERHEAD > POST_BYTES) why = 'too-big-to-send'
    else if (pre?.has(e.id)) why = pre.get(e.id)!
    else if (anchorWhy.get(e)) why = 'anchor-refused'
    else if (e.body !== undefined && (typeof e.body !== 'string' || e.body.length > 10_000)) why = 'body-refused'
    else if ((e.agent || draw) && caps && caps.operator === false) why = 'needs-operator'
    else if ((e.agent && caps && !caps.agentEvents) || (draw && caps && !caps.drawAnchors) || (caps && !caps.threadMoves && isThreadMove(e))) why = 'old-canvas'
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
/** The last exchange's kept events, per board - what `marver comments sync` says, and what stays until you change it -
 *  and (0.43) the files of messages already on the canvas it could not send (`files`, per board). */
function saveHeld(root: string, held: Record<string, Held[]>, files: Record<string, FileNotSent[]> = {}): void {
  try {
    if (!Object.keys(held).length && !Object.keys(files).length) { if (existsSync(heldFile(root))) unlinkSync(heldFile(root)); return }
    mkdirSync(join(root, 'design', '.local'), { recursive: true })
    writeFileSync(heldFile(root), JSON.stringify({ at: Date.now(), boards: held, ...(Object.keys(files).length ? { files } : {}) }, null, 1) + '\n')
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
    'no-files': 'this canvas takes no files here - publish it with marver 0.43 or later (the old all-scenes threads take none)',
    'too-big-for-canvas': 'a file is larger than this canvas takes',
    'depends-on-held': 'an earlier change to this comment is kept local',
    'needs-held-change': 'without a later change kept local it would leave the comment empty',
    'file-missing-here': 'a file of this comment is not on this machine - kept local',
    'file-refused': 'a file was refused by this canvas - kept local',
    'too-big-to-send': 'it is too large to send to the canvas',
  }
  return [...by].map(([why, hs]) => `${what(hs)} kept local: ${words[why as Held['why']]}`)
}
export function readHeld(root: string): Record<string, Held[]> {
  try { return JSON.parse(readFileSync(heldFile(root), 'utf8')).boards ?? {} } catch { return {} }
}
/** The last exchange's files that could not be sent, per board (`FileNotSent`). */
export function readHeldFiles(root: string): Record<string, FileNotSent[]> {
  try { const f = JSON.parse(readFileSync(heldFile(root), 'utf8')).files; return isObj(f) ? f as Record<string, FileNotSent[]> : {} } catch { return {} }
}
/** "2 files of comments already on the canvas could not be sent: refused by this canvas (...) - a.png, b.pdf" - one
 *  line per reason, beside `heldWords`. */
export function notSentWords(files: FileNotSent[]): string[] {
  const by = new Map<FileNotSent['why'], FileNotSent[]>()
  for (const f of files) by.set(f.why, [...(by.get(f.why) ?? []), f])
  const words: Record<FileNotSent['why'], string> = {
    'too-big-for-canvas': 'larger than this canvas takes',
    'file-refused': 'refused by this canvas (too large, a type it does not take, or its storage full)',
    'file-missing-here': 'the copy on this machine is not the file named',
  }
  const names = (fs: FileNotSent[]) => fs.slice(0, 3).map((f) => f.name).join(', ') + (fs.length > 3 ? ` and ${fs.length - 3} more` : '')
  return [...by].map(([why, fs]) => `${fs.length} file${fs.length === 1 ? ' of a comment' : 's of comments'} already on the canvas could not be sent: ${words[why]} - ${names(fs)}`)
}


/** What a server's comment API takes (`GET /__mv/api/capabilities`, 0.31): anything but a JSON answer that says so
 *  (an older server's 404, its gate page) is an older server - nothing new is sent to it. */
export async function serverCapabilities(base: string, headers: Record<string, string> = {}): Promise<{ delete: boolean; agentEvents?: true; drawAnchors?: true; threadMoves?: true; files?: FilesCap }> {
  try {
    const r = await fetch(`${base.replace(/\/+$/, '')}/__mv/api/capabilities?${FILES_CAP_QUERY}`, { headers })
    if (!r.ok || !(r.headers.get('content-type') ?? '').includes('application/json')) return { delete: false }
    const b = await r.json() as { delete?: unknown; agentEvents?: unknown; drawAnchors?: unknown; threadMoves?: unknown; files?: unknown }
    // the one parser the shell uses too (0.43): `uploads` and `gen` kept, anything malformed is a server without files
    const files = parseFilesCap(b?.files)
    return { delete: b?.delete === true, ...(b?.agentEvents === true ? { agentEvents: true } : {}), ...(b?.drawAnchors === true ? { drawAnchors: true } : {}), ...(b?.threadMoves === true ? { threadMoves: true } : {}), ...(files ? { files } : {}) }
  } catch { return { delete: false } }
}

// ---- files on a published canvas (0.43, plan specs/43 section 7) ----------------------------------------------------

/** A request's limits: the server takes at most 100 events and reads at most 256 KB; sync cuts at 200 KB of the whole
 *  serialized body, so a request always fits with room to spare. */
export const POST_EVENTS = 100
export const POST_BYTES = 200 * 1024
const BODY_OVERHEAD = Buffer.byteLength('{"events":[]}')
/** An event's bytes as a request carries it. */
const eventBytes = (e: CommentEvent): number => { try { return Buffer.byteLength(JSON.stringify(publicCommentEvent(e))) } catch { return Infinity } }

/** A message's events as the server's replay takes them (by time, then id; the first create or reply; each later edit
 *  replacing what it carries) - does it end with words or files? Deleted, or no message at all: nothing to judge. */
function leftWithContent(events: CommentEvent[]): boolean {
  const ordered = [...events].sort((a, b) => a.ts - b.ts || (a.id < b.id ? -1 : 1))
  if (ordered.some((e) => e.type === 'delete')) return true
  const first = ordered.find((e) => e.type === 'create' || e.type === 'reply')
  if (!first) return true
  const filesIn = (e: CommentEvent) => (Array.isArray(e.files) ? e.files.filter(validFileRef) : undefined)
  let state: { body?: unknown; files?: unknown } = { body: first.body, files: filesIn(first) }
  // replay applies a reply in its second pass, in order: an edit before it finds nothing; a create is there for all
  let on = first.type === 'create'
  for (const e of ordered) {
    if (e === first) { on = true; continue }
    if (!on || e.type !== 'edit') continue
    state = { body: e.body !== undefined ? e.body : state.body, files: filesIn(e) ?? state.files }
  }
  return hasContent(state)
}

/** The message an event needs on the canvas before it (Codex code r1 #9): a reply its thread; an edit, a delete, a
 *  reaction, a re-pin, a resolve or a reopen the message or thread it names. A create (and a profile) needs none. */
function prerequisite(e: CommentEvent): string | null {
  const id = e.type === 'reply' ? e.parentId : e.type === 'create' || e.type === 'profile' ? undefined : e.commentId
  return typeof id === 'string' && id ? id : null
}
const makes = (e: CommentEvent): string | null => ((e.type === 'create' || e.type === 'reply') && typeof e.commentId === 'string' && e.commentId ? e.commentId : null)

/**
 * A push's events with every prerequisite before what depends on it (Codex code r1 #9), the order kept otherwise - a
 * stable topological sort: walking the events as given, an event whose message this push makes later brings that event
 * (and, in turn, its own prerequisite) up just before it. A log merged by sync is in no particular order - a reply can
 * be appended before the create of its thread - and the server judges each request alone, an edit or a delete against
 * what comes before it in the same request. `providers`: the event that makes each message the canvas does not hold yet.
 */
export function inDependencyOrder(send: CommentEvent[], remote: CommentEvent[]): CommentEvent[] {
  const providers = providersOf(send, messagesIn(remote))
  const out: CommentEvent[] = []
  const placed = new Set<CommentEvent>(), placing = new Set<CommentEvent>()
  const place = (e: CommentEvent) => {
    // `placing`: a malformed log's cycle (a reply to a reply that replies to it) is left where it stands
    if (placed.has(e) || placing.has(e)) return
    placing.add(e)
    const need = prerequisite(e), first = need ? providers.get(need) : undefined
    if (first && first !== e) place(first)
    placing.delete(e)
    placed.add(e)
    out.push(e)
  }
  for (const e of send) place(e)
  return out
}
const messagesIn = (events: CommentEvent[]): Set<string> => {
  const out = new Set<string>()
  for (const e of events) if (e && typeof e === 'object' && typeof e.id === 'string') { const m = makes(e); if (m) out.add(m) }
  return out
}
const providersOf = (send: CommentEvent[], there: Set<string>): Map<string, CommentEvent> => {
  const out = new Map<string, CommentEvent>()
  for (const e of send) { const m = makes(e); if (m && !there.has(m) && !out.has(m)) out.set(m, e) }
  return out
}

/**
 * The requests a push makes (plan section 7, r1 #9, r2 #28): the events in dependency order (`inDependencyOrder`: a
 * parent before what hangs on it, as given otherwise), cut at most every 100 events and 200 KB - and only where the
 * server is left valid: every event's prerequisite is on the canvas already or earlier in this request or an earlier
 * one (Codex code r1 #9), and every message touched so far, as the remote log plus everything sent up to the cut leaves
 * it, has words or files (deleted ones excepted). The server judges each request alone (`leavesContent`), so a cut
 * between an edit that clears the words and the one that adds the files would be refused, and with it the request.
 *
 * Where no valid cut lies inside the limits, `held` names the smallest run from there that makes one (or everything
 * left, when nothing does) - the caller holds it `needs-held-change` with its dependents and plans again; `big` an event
 * that alone is over 200 KB (`unauthorized` holds those first; this is the guard). An event whose prerequisite this push
 * makes only after it (a malformed log's cycle - the sort leaves none otherwise) is held alone the same way. A
 * prerequisite neither there nor in this push is the server's to judge.
 */
export function chunkEvents(input: CommentEvent[], remote: CommentEvent[]): { chunks: CommentEvent[][]; held: string[]; big: string[] } {
  const msgOf = (e: CommentEvent) => ((e.type === 'create' || e.type === 'reply' || e.type === 'edit' || e.type === 'delete') && typeof e.commentId === 'string' && e.commentId ? e.commentId : null)
  const add = (m: Map<string, CommentEvent[]>, e: CommentEvent) => { const id = msgOf(e); if (id) m.set(id, [...(m.get(id) ?? []), e]) }
  const there = new Map<string, CommentEvent[]>()
  for (const e of remote) if (e && typeof e === 'object' && typeof e.id === 'string' && typeof e.ts === 'number') add(there, e)
  const send = inDependencyOrder(input, remote)
  // the messages on the canvas (grows with each request), and the event of this push that makes each of the others
  const onCanvas = messagesIn(remote)
  const providers = providersOf(send, onCanvas)
  const sizes = send.map(eventBytes)
  const chunks: CommentEvent[][] = []
  for (let i = 0; i < send.length;) {
    // what this request would add, the messages it would leave empty, and the ones it makes so far
    const added = new Map<string, CommentEvent[]>()
    const empty = new Set<string>()
    const made = new Set<string>()
    const apply = (e: CommentEvent) => {
      const m = makes(e)
      if (m) made.add(m)
      const id = msgOf(e)
      if (!id) return
      add(added, e)
      if (leftWithContent([...(there.get(id) ?? []), ...added.get(id)!])) empty.delete(id)
      else empty.add(id)
    }
    const unmet = (e: CommentEvent) => { const need = prerequisite(e); return !!need && providers.has(need) && !onCanvas.has(need) && !made.has(need) }
    let bytes = BODY_OVERHEAD, k = i, cut = i, blocked = false
    for (; k < send.length; k++) {
      const more = sizes[k] + (k > i ? 1 : 0)
      if (k - i >= POST_EVENTS || bytes + more > POST_BYTES) break
      // its prerequisite is not on the canvas by then: no cut at or after it in this request
      if (unmet(send[k])) { blocked = true; break }
      bytes += more
      apply(send[k])
      if (!empty.size) cut = k + 1
    }
    if (cut > i) {
      const chunk = send.slice(i, cut)
      for (const e of chunk) { add(there, e); const m = makes(e); if (m) onCanvas.add(m) }
      chunks.push(chunk)
      i = cut
      continue
    }
    if (k === i) return blocked ? { chunks, held: [send[i].id], big: [] } : { chunks, held: [send[i].id], big: [send[i].id] }
    while (k < send.length && empty.size) apply(send[k++])
    return { chunks, held: send.slice(i, k).map((e) => e.id), big: [] }
  }
  return { chunks, held: [], big: [] }
}

/** The files a board's live messages name, from its events as the server sent them: each id once, deleted messages'
 *  files gone with their words, only valid refs (replay's own filter). */
export function liveRefs(events: CommentEvent[]): FileRef[] {
  const ok = events.filter((e) => e && typeof e === 'object' && typeof e.id === 'string' && typeof e.ts === 'number')
  const out = new Map<string, FileRef>()
  const take = (files?: FileRef[]) => { for (const f of files ?? []) if (!out.has(f.id)) out.set(f.id, f) }
  for (const t of replay(ok)) { take(t.files); for (const r of t.replies) take(r.files) }
  return [...out.values()]
}

/** How long sync trusts that a canvas holds a blob it sent or saw (the canvas keeps a touched blob 7 days). */
export const PRESENT_MS = 24 * 3_600_000
/** A pull: its whole deadline, and a run's bounds (the rest waits for the next run). */
export const PULL_MS = 60_000
export const PULL_FILES = 40
export const PULL_BYTES = 200 * 2 ** 20
/** A pull cut short is tried again after 1 min, doubling to 1 h; one whose bytes are not the file named, after 24 h. */
const BACKOFF_MS = 60_000, BACKOFF_MAX_MS = 3_600_000, QUARANTINE_MS = 24 * 3_600_000
/** A blob the canvas refused (too large, a type it does not take, its storage full) is not sent again for an hour -
 *  sync runs every 30 s, and each try would carry up to 10 MB to be refused again. */
const REFUSED_MS = 3_600_000
/** The refusals that hold an event (`file-refused`); anything else that is not a success is transient. */
const REFUSALS = new Set([400, 413, 415, 507])

interface PullMark { next: number; fails: number; why: 'transport' | 'mismatch' }
/** What this machine knows of one canvas's blobs: per board, when each was last known present there, pulls that failed
 *  and when to try them again, blobs it refused. Valid only for one `gen` (the canvas's store; a new volume is a new
 *  one). */
interface CanvasFiles { gen?: string; present: Record<string, Record<string, number>>; pulls: Record<string, Record<string, PullMark>>; refused: Record<string, Record<string, number>> }

const syncFilesFile = (root: string) => join(root, 'design', '.local', 'sync-files.json')
const isObj = (x: unknown): x is Record<string, unknown> => !!x && typeof x === 'object' && !Array.isArray(x)
/** `{ board: { id: value } }` read back from disk: only board names, file ids and values that parse. */
function table<T>(x: unknown, each: (v: unknown) => T | undefined): Record<string, Record<string, T>> {
  const out: Record<string, Record<string, T>> = {}
  if (!isObj(x)) return out
  for (const [b, ids] of Object.entries(x)) {
    if (!validBoard(b) || !isObj(ids)) continue
    const row: Record<string, T> = {}
    for (const [id, v] of Object.entries(ids)) { const t = each(v); if (FILE_ID.test(id) && t !== undefined) row[id] = t }
    out[b] = row
  }
  return out
}
const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)
const pullMark = (v: unknown): PullMark | undefined =>
  isObj(v) && num(v.next) !== undefined && num(v.fails) !== undefined && (v.why === 'transport' || v.why === 'mismatch') ? { next: v.next as number, fails: v.fails as number, why: v.why } : undefined

/** `design/.local/sync-files.json`, by canvas origin (never synced; a convenience - lost, sync touches again). */
export function readSyncFiles(root: string): Record<string, CanvasFiles> {
  const out: Record<string, CanvasFiles> = Object.create(null)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(syncFilesFile(root), 'utf8')) } catch { return out }
  if (!isObj(raw)) return out
  for (const [origin, v] of Object.entries(raw)) {
    if (!isObj(v)) continue
    out[origin] = { ...(typeof v.gen === 'string' ? { gen: v.gen } : {}), present: table(v.present, num), pulls: table(v.pulls, pullMark), refused: table(v.refused, num) }
  }
  return out
}

const pulledFile = (root: string) => join(root, 'design', '.local', 'sync-pulled.json')
/** The events naming files that sync took INTO this repo's log from a canvas, per board (0.43 security audit, finding
 *  B): `design/.local/sync-pulled.json`, `{ <board>: [<event id>, ...] }`. A pulled event sits in the log beside this
 *  repo's own and carries the same ids there and here, so the log alone cannot tell them apart - this can. Never a
 *  reason to send a blob from this machine. Kept for every canvas (an event is the log's, whichever canvas it came
 *  from). `null` when the file is there and cannot be read: then nothing is taken that would have to be noted, and no
 *  blob is sent - forgetting would make what was pulled read as this repo's own. */
export function readPulled(root: string): Record<string, Set<string>> | null {
  const out: Record<string, Set<string>> = Object.create(null)
  let raw: string
  try { raw = readFileSync(pulledFile(root), 'utf8') } catch (e) { return (e as NodeJS.ErrnoException)?.code === 'ENOENT' ? out : null }
  let v: unknown
  try { v = JSON.parse(raw) } catch { return null }
  if (!isObj(v)) return null
  for (const [b, ids] of Object.entries(v)) if (Array.isArray(ids)) out[b] = new Set(ids.filter((x): x is string => typeof x === 'string'))
  return out
}
/** `ids` pulled into `board`'s log: noted (in `pulled` and on disk, atomically) BEFORE they are appended. Throws when
 *  it cannot be kept - the caller then appends nothing that needed it. */
function notePulled(root: string, pulled: Record<string, Set<string>>, board: string, ids: string[]): void {
  const next: Record<string, string[]> = Object.create(null)
  for (const [b, s] of Object.entries(pulled)) next[b] = [...s]
  next[board] = [...new Set([...(next[board] ?? []), ...ids])]
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  const file = pulledFile(root), tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
  try { writeFileSync(tmp, JSON.stringify(next) + '\n'); renameSync(tmp, file) } catch (e) { try { unlinkSync(tmp) } catch { /* never written */ } throw e }
  pulled[board] = new Set(next[board])
}

/** The blobs backfill may send on a board (0.43 security audit, finding B): only a file that one of this repo's OWN
 *  events names - in its log and never pulled into it (`pulled`, `readPulled`) - where that event is one sync may
 *  publish (the build's `shareable` rule, which the push's candidates follow: no Marver note or capture and nothing in
 *  their threads, judged on this log alone whatever the canvas holds; a Marver event only when publishable) and the
 *  canvas holds the SAME event (its id) naming the same file. That is what a build seeds (D6). A message only the canvas
 *  holds - whoever posted it, whatever file id it names - never sends a file from this machine. By file id, the ref as
 *  this repo's event names it. */
export function backfillRefs(local: CommentEvent[], remote: CommentEvent[], pulled: ReadonlySet<string> | null): Map<string, FileRef> {
  const out = new Map<string, FileRef>()
  if (!pulled) return out
  const seeds = new Set(shareable(local).map((e) => e.id))
  const kept = localOnlyThreads(local)
  const there = new Map<string, CommentEvent>()
  for (const e of remote) if (e && typeof e === 'object' && typeof e.id === 'string') there.set(e.id, e)
  for (const e of local) {
    if (!Array.isArray(e.files) || pulled.has(e.id) || !seeds.has(e.id) || kept.has(threadOf(e)) || (e.agent && !publishableAgentEvent(e, local))) continue
    const r = there.get(e.id)
    if (!r || !Array.isArray(r.files)) continue
    for (const f of e.files) if (validFileRef(f) && !out.has(f.id) && r.files.some((g) => validFileRef(g) && g.id === f.id && sameStored(f, g))) out.set(f.id, f)
  }
  return out
}

/** A stored blob's bytes, re-hashed as read (a Codex run can write the store, 0.42 plan D1): null unless they are the
 *  file the ref names. Opened `O_NOFOLLOW`, a regular file of the ref's size. */
function readBlob(store: Store, board: string, ref: FileRef): Buffer | null {
  const p = blobPath(store, board, ref)
  if (!p) return null
  let fd: number
  try { fd = openSync(p, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)) } catch { return null }
  try {
    const st = fstatSync(fd)
    if (!st.isFile() || st.size !== ref.size) return null
    const b = Buffer.alloc(ref.size)
    let n = 0
    while (n < b.length) { const r = readSync(fd, b, n, b.length - n, n); if (r <= 0) break; n += r }
    if (n !== b.length || `f-${createHash('sha256').update(b).digest('hex')}` !== ref.id) return null
    return b
  } catch { return null } finally { closeSync(fd) }
}

type BlobState = 'present' | 'missing-here' | 'refused' | 'transient'

/** The blob half of one exchange with one canvas: what it holds (the presence cache), what it lacks (sent), what this
 *  machine lacks (pulled, verified). One per `syncOnce`; `save` keeps what it learned. */
class FileSync {
  private all: Record<string, CanvasFiles>
  private state: CanvasFiles
  private readonly origin: string
  private readonly memo = new Map<string, Promise<BlobState>>()
  private readonly sent = new Map<string, number>()
  private budget = { files: PULL_FILES, bytes: PULL_BYTES }
  /** this repo's own file store (package S): what is read, verified and written here goes through it alone */
  private readonly store: Store
  // plain fields, assigned below: Node's strip-only TypeScript (the CLI runs src as is) has no parameter properties
  private readonly root: string
  private readonly base: string
  private readonly auth: Record<string, string>
  private readonly cap: FilesCap
  private readonly as: string | undefined
  private readonly opts: SyncOpts

  constructor(root: string, base: string, auth: Record<string, string>, cap: FilesCap, as: string | undefined, opts: SyncOpts) {
    this.root = root; this.base = base; this.auth = auth; this.cap = cap; this.as = as; this.opts = opts
    this.store = localStore(root)
    this.all = readSyncFiles(root)
    this.origin = originOf(base)
    const had = Object.hasOwn(this.all, this.origin) ? this.all[this.origin] : undefined
    // a different `gen` is a new store there (a new volume): nothing known of the old one holds
    this.state = had && had.gen === cap.gen ? had : { ...(cap.gen ? { gen: cap.gen } : {}), present: {}, pulls: {}, refused: {} }
  }

  private now(): number { return (this.opts.now ?? Date.now)() }
  /** Known present there: seen or sent under this same `gen`, within 24 h. A canvas that names no `gen` is never trusted. */
  private isPresent(board: string, id: string): boolean {
    const at = this.cap.gen && this.state.gen === this.cap.gen ? this.state.present[board]?.[id] : undefined
    return at !== undefined && this.now() - at < PRESENT_MS && at <= this.now()
  }
  private mark(board: string, id: string): void { (this.state.present[board] ??= {})[id] = this.now() }
  private wasRefused(board: string, id: string): boolean { const at = this.state.refused[board]?.[id]; return at !== undefined && this.now() - at < REFUSED_MS && at <= this.now() }

  /** Every blob a request's accepted events name: the canvas touched each as it took them. */
  named(board: string, events: CommentEvent[]): void {
    for (const e of events) for (const f of Array.isArray(e.files) ? e.files : []) if (validFileRef(f)) this.mark(board, f.id)
  }
  /** A `409 { missing }`: what the cache said is wrong - dropped, and asked again. */
  forget(board: string, ids: Iterable<string>): void {
    for (const id of ids) { delete this.state.present[board]?.[id]; this.memo.delete(`${board}/${id}`) }
  }
  /** How many blobs this run sent to that board. */
  sentOn(board: string): number { return this.sent.get(board) ?? 0 }

  /** The blob there, for an event about to be sent (plan section 7): known present, or a touch says so; else its bytes
   *  from the local store, verified. `missing-here`: not there and not on this machine; `refused`: the canvas said no
   *  (413, 415, 507, or bytes it took for others); `transient`: 429, 5xx, the network - this run only. Once per run.
   *  `send: false` (finding B, an event this repo did not write - pulled into its log): asked, never sent - not there
   *  is `missing-here`, and that answer is not kept for the run, so this repo's own event naming the file still sends. */
  ensure(board: string, ref: FileRef, send = true): Promise<BlobState> {
    if (!validBoard(board) || !validFileRef(ref)) return Promise.resolve('refused')
    const key = `${board}/${ref.id}`
    let p = this.memo.get(key)
    if (!p && !send) return this.ensureOnce(board, ref, false)
    if (!p) { p = this.ensureOnce(board, ref, true); this.memo.set(key, p) }
    return p
  }
  private async ensureOnce(board: string, ref: FileRef, send: boolean): Promise<BlobState> {
    if (this.isPresent(board, ref.id)) return 'present'
    if (this.wasRefused(board, ref.id)) return 'refused'
    const touch = await this.put(board, ref)
    if (touch.status === 200) return this.took(board, ref, touch.body)
    if (touch.status !== 404) return 'transient'
    if (!send) return 'missing-here'
    if (!verifyRef(this.store, board, ref, { hash: true })) return 'missing-here'
    const bytes = readBlob(this.store, board, ref)
    if (!bytes) return 'missing-here'
    const full = await this.put(board, ref, bytes)
    if (full.status === 200 || full.status === 201) {
      const got = this.took(board, ref, full.body)
      if (got === 'present') this.sent.set(board, this.sentOn(board) + 1)
      return got
    }
    if (REFUSALS.has(full.status)) { (this.state.refused[board] ??= {})[ref.id] = this.now(); return 'refused' }
    return 'transient'
  }
  /** The canvas's answer is the blob this ref names (its type, size and picture size): else it holds another under that
   *  id - the request would be refused 400, so the event is kept. */
  private took(board: string, ref: FileRef, body: unknown): BlobState {
    const ok = isObj(body) && body.id === ref.id && sameStored(ref, body as never)
    if (!ok) { (this.state.refused[board] ??= {})[ref.id] = this.now(); return 'refused' }
    this.mark(board, ref.id)
    return 'present'
  }
  /** A touch (no body) or the bytes. Never follows a redirect; the status, 0 when nothing came back. */
  private async put(board: string, ref: FileRef, bytes?: Buffer): Promise<{ status: number; body?: unknown }> {
    try {
      const r = await fetch(`${this.base}/__mv/api/files/${board}/${ref.id}`, {
        method: 'PUT', redirect: 'error',
        signal: AbortSignal.timeout(bytes ? FILE_LIMITS.published.bodyMs + 30_000 : 30_000),
        headers: { ...this.auth, 'x-mv-name': encodeURIComponent(ref.name), ...(this.as ? { [AS_HEADER]: this.as } : {}), ...(bytes ? { 'content-type': 'application/octet-stream' } : { [TOUCH_HEADER]: '1' }) },
        body: bytes ? new Uint8Array(bytes.buffer as ArrayBuffer, bytes.byteOffset, bytes.byteLength) : new Uint8Array(0),
      })
      const body = r.status === 200 || r.status === 201 ? await r.json().catch(() => undefined) : await r.arrayBuffer().then(() => undefined, () => undefined)
      return { status: r.status, body }
    } catch { return { status: 0 } }
  }

  /** Backfill (D6, r1 #11): the blobs of live messages there that this machine has and the canvas does not serve - a
   *  build seeds events, never blobs. Touched, then sent. Returns how many failed for now (the run fails, as for events),
   *  and (Codex code r1 #8) every one that cannot go as it is - larger than the canvas takes, refused by it, or this
   *  machine's copy not the file named: no event of this push names it to be held, so it is said instead of dropped.
   *  `mine` (finding B, `backfillRefs`): the only files it may send - each named by this repo's own event that the canvas
   *  holds as the same event. A live file there that no such event names is never sent, whatever this store holds. */
  async backfill(board: string, remote: CommentEvent[], mine: ReadonlyMap<string, FileRef>): Promise<{ failed: number; notSent: FileNotSent[] }> {
    let failed = 0
    const notSent: FileNotSent[] = []
    if (!validBoard(board)) return { failed, notSent }
    for (const live of liveRefs(remote)) {
      const ref = mine.get(live.id)
      if (!ref || this.isPresent(board, ref.id) || !verifyRef(this.store, board, ref)) continue
      // never sent: the canvas's validator refuses it (and a 25 MB body only to hear 413 again)
      if (ref.size > this.cap.max) { notSent.push({ id: ref.id, name: ref.name, why: 'too-big-for-canvas' }); continue }
      const got = await this.ensure(board, ref)
      if (got === 'transient') failed++
      else if (got !== 'present') notSent.push({ id: ref.id, name: ref.name, why: got === 'refused' ? 'file-refused' : 'file-missing-here' })
    }
    return { failed, notSent }
  }

  /** The pull (plan section 7, r1 #4, r2 #31): each live blob there that is not in the local store, at most 40 files and
   *  200 MB a run (the rest next run), each a GET that never follows a redirect, under a 60 s deadline, committed only
   *  when it is exactly the ref named (`pullInto`). A transport failure waits 1 min, doubling to 1 h; bytes that are not
   *  the file wait 24 h. Never fails the run: the events are here either way, and the chip says the file is not. */
  async pull(board: string, remote: CommentEvent[]): Promise<number> {
    if (!validBoard(board)) return 0
    const live = liveRefs(remote)
    const ids = new Set(live.map((r) => r.id))
    const marks = this.state.pulls[board] ?? {}
    for (const id of Object.keys(marks)) if (!ids.has(id)) delete marks[id]
    let n = 0
    for (const ref of live) {
      if (ref.size > FILE_LIMITS.local.max || verifyRef(this.store, board, ref)) continue
      const mark = marks[ref.id]
      if (mark && mark.next > this.now()) continue
      if (this.budget.files <= 0 || ref.size > this.budget.bytes) continue
      this.budget.files--
      this.budget.bytes -= ref.size
      const got = await this.pullOne(board, ref)
      if (got === 'stored') { delete marks[ref.id]; this.mark(board, ref.id); n++; continue }
      const fails = mark?.why === got ? mark.fails + 1 : 1
      marks[ref.id] = { why: got, fails, next: this.now() + (got === 'mismatch' ? QUARANTINE_MS : Math.min(BACKOFF_MS * 2 ** (fails - 1), BACKOFF_MAX_MS)) }
    }
    if (Object.keys(marks).length) this.state.pulls[board] = marks
    else delete this.state.pulls[board]
    return n
  }
  private async pullOne(board: string, ref: FileRef): Promise<'stored' | 'mismatch' | 'transport'> {
    const signal = AbortSignal.timeout(this.opts.pullMs ?? PULL_MS)
    let res: Response
    try { res = await fetch(`${this.base}/__mv/api/files/${board}/${ref.id}`, { headers: this.auth, redirect: 'error', signal }) } catch { return 'transport' }
    if (res.status !== 200) { await res.body?.cancel().catch(() => undefined); return 'transport' }
    try { return await pullInto(this.store, board, ref, res, { signal, ms: this.opts.pullMs ?? PULL_MS }) } catch { return 'transport' }
  }

  /** Keep what was learned: presence older than 24 h and refusals older than an hour are dropped. */
  save(): void {
    const now = this.now()
    const prune = <T>(t: Record<string, Record<string, T>>, keep: (v: T) => boolean) => {
      for (const b of Object.keys(t)) { for (const id of Object.keys(t[b])) if (!keep(t[b][id])) delete t[b][id]; if (!Object.keys(t[b]).length) delete t[b] }
    }
    prune(this.state.present, (at) => now - at < PRESENT_MS)
    prune(this.state.refused, (at) => now - at < REFUSED_MS)
    prune(this.state.pulls, () => true)
    this.all[this.origin] = this.state
    try {
      mkdirSync(join(this.root, 'design', '.local'), { recursive: true })
      const file = syncFilesFile(this.root), tmp = `${file}.${randomBytes(6).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(this.all, null, 1) + '\n')
      renameSync(tmp, file)
    } catch { /* a cache: without it, the next run touches again */ }
  }
}

/** What `storeExpected` throws when the bytes themselves are wrong though their hash is the ref's id: the ref lies about
 *  its own file (its type, or its picture size) - asking again will never help. Every other refusal of bytes whose hash
 *  is right is this machine's (a full disk, a lock, too many writes at once): asked again later. */
const REF_LIES = /not one a canvas takes|not what its reference says/

/**
 * A pulled blob into the local store (plan section 7, D11: pulls trust nothing). `res` is the canvas's 200; its body is
 * handed to the store's `storeExpected` (package S) as it arrives, which counts, cuts, hashes and sniffs it and commits
 * it only when it is exactly the ref. `'stored'` only when the store then holds the ref; `'mismatch'` when the bytes
 * are not the file named (more of them, fewer, another hash, a ref that lies about its type); throws - a transport
 * failure, tried again sooner - when the transfer was cut or ran out of time, or when the bytes were right and this
 * machine could not keep them (its store full, its lock held). Which is which is read from the stream as seen here (its
 * size and hash), never from the words of the error alone, so a local store failure is never a 24 h quarantine.
 */
export async function pullInto(store: Store, board: string, ref: FileRef, res: Response, opts: { signal?: AbortSignal; ms?: number } = {}): Promise<'stored' | 'mismatch'> {
  const stream = res.body
  if (!stream) return 'mismatch'
  let cut = false, ended = false, size = 0
  const hash = createHash('sha256')
  async function* body(): AsyncGenerator<Uint8Array> {
    const reader = stream!.getReader()
    try {
      for (;;) {
        let r: ReadableStreamReadResult<Uint8Array>
        try { r = await reader.read() } catch (e) { cut = true; throw e }
        if (r.done) { ended = true; return }
        size += r.value.length
        hash.update(r.value)
        yield r.value
      }
    } finally { reader.cancel().catch(() => undefined) }
  }
  try { await storeExpected(store, board, ref, body(), { ms: opts.ms ?? PULL_MS }) } catch (e) {
    const why = (e as Error)?.message ?? String(e)
    if (cut || opts.signal?.aborted || /took too long/.test(why)) throw new Error(`the pull was cut: ${why}`)
    // this machine's store refused (full, busy, a turn) - possibly before a byte was read: never "not the file"
    if (e instanceof LocalStoreError) throw new Error(`the file could not be kept here: ${why}`)
    // stopped before the end: more bytes than the ref says - not the file
    if (!ended) return 'mismatch'
    if (size !== ref.size || `f-${hash.digest('hex')}` !== ref.id || REF_LIES.test(why)) return 'mismatch'
    throw new Error(`the file could not be kept here: ${why}`)
  }
  return verifyRef(store, board, ref) ? 'stored' : 'mismatch'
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
