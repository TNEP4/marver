/**
 * `marver comments <action>` - the collaboration CLI.
 *
 * connect <url>   sign in against a published canvas and store the device credential
 *                 in ~/.marver/canvases/ (outside the repo - `dev` serves the repo).
 *                 Three ways in: --token <t>, the
 *                 canvas's MARVER_CLI_TOKEN (the only one an identity-mode canvas
 *                 has), --invite <t> to claim an invite, or email + password.
 * sync            one full exchange with the publish target (agent/CI path)
 * list            threads from design/comments/ (--open, --board, --json)
 * new <frame>    pin a note on an element of a frame (--body, --on "<words it shows>" or --at
 *                 "<selector or data-testid>") - Marver's voice, the owner's pill: what an agent
 *                 leaves where it needs the human's eyes. Checked against the rendered frame when
 *                 `dev` runs; it asks (--fyi: it does not). --thread <id> adds it to an open thread.
 *                 --board <b> --point <x,y> (no frame): a note on the board itself, at that point (spec 48 C).
 * reply <thread>  append a reply (--body, --file <path> repeatable: words, files or both) - the agent's voice in the
 *                 loop: Marver's on a thread started here; on a collaborator's, Marver when the canvas accepts agent
 *                 events, else the owner's; --ask when the reply asks the human something. Files are stored in
 *                 design/.local/files/<board>/ (0.42, local canvases; published canvases take them from 0.43)
 * move <thread>   re-pin with --on / --at (screens), --element / --paper (drawings)
 * resolve <thread>  mark addressed (--addressed-in <frame> records WHICH variant)
 * resolve --all   every open thread in one scope (--board | --folder | --scene | --frame | --canvas; --dry-run counts) -
 *                 never what Jam is at work on; --undo <op> reopens what it resolved. Only on the human's yes.
 * invite <email>  mint a single-use invite link (owner only, needs connect first)
 * revoke <email>  revoke an account and its sessions (owner only)
 */
import { listedAnchor, anchorDescription, checkDrawingAnchor, drawingFile, readDrawing, targetOnFrame } from '../server/draw/comments.ts'
import { ownsMessage } from '../server/own.ts'
import { createInterface } from 'node:readline'
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { NAME } from './name.ts'
import { appendEvents, listBoards, readLog, replay, type Thread } from '../server/comments.ts'
import { connect, connectClaim, connectToken, identityBindings, loadCollab, serverCapabilities, syncOnce } from '../server/sync.ts'
import { localProfile } from '../server/profile.ts'
import { runningAgent } from '../server/jam/agent.ts'
import { readDevInfo } from '../server/work.ts'
import { boardAnchor, isDrawAnchor, readTarget, uncheckedAnchor, validBoardAnchor, type Anchor, type AnchorCheck, type AnchorTarget } from '../shared/anchor.ts'
import { readPoint, relationTo } from '../shared/where.ts'
import { FILE_LIMITS, filesPath, type FileRef } from '../shared/files.ts'
import { checkMessageFiles, localStore, storeFile, verifyRef } from '../server/files.ts'

const ask = (q: string, hide = false): Promise<string> => new Promise((done) => {
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  if (hide) {
    // mute the echo: rewrite the line with the prompt only, on every keystroke
    const out = process.stdout
    const orig = (rl as any)._writeToOutput?.bind(rl)
    ;(rl as any)._writeToOutput = (s: string) => { if (s.includes('\n')) orig?.(s); else { out.clearLine?.(0); out.cursorTo?.(0); out.write(q) } }
  }
  rl.question(q, (a) => { rl.close(); if (hide) process.stdout.write('\n'); done(a.trim()) })
})

const allThreads = (root: string, board?: string): (Thread & { board: string })[] => {
  const dir = join(root, 'design', 'comments')
  const boards = board ? [board] : listBoards(dir)
  return boards.flatMap((b) => replay(readLog(dir, b)).map((t) => ({ ...t, board: b })))
}

export async function commentsCommand(root: string, action: string, value: string | undefined, opts: any) {
  // files go on a reply only (0.42): a new note, a move or a resolve takes none - said, never dropped silently
  if (opts.file !== undefined && action !== 'reply') throw new Error(`--file attaches files to a reply only - \`${NAME} comments reply <thread-id> --file <path>\``)
  switch (action) {
    case 'connect': {
      if (!value) throw new Error('usage: comments connect <published-url>')
      // A token is its own gate passage, so it skips the canvas-password prompt
      // entirely - asking for a shared secret that an identity-mode canvas does
      // not even have was the confusing part of this flow.
      const cliToken = opts.token ?? process.env.MARVER_CLI_TOKEN
      if (cliToken) {
        await connectToken(root, value, String(cliToken))
        console.log(`[${NAME}] connected - the device credential is in ~/.marver/canvases/, outside this repo`)
        console.log(`[${NAME}] \`${NAME} dev\` now syncs comments every 30s; \`${NAME} comments sync\` does one exchange`)
        return
      }
      // the canvas gate comes first: MARVER_PASSWORD env, --canvas-password, or prompt
      const canvasPassword = opts.canvasPassword ?? process.env.MARVER_PASSWORD ??
        await ask('canvas password (blank if the canvas is ungated): ', true)
      if (opts.invite) {
        const name = opts.name ?? await ask('display name: ')
        const password = opts.password ?? await ask('choose a password: ', true)
        await connectClaim(root, value, String(opts.invite), { password, name }, canvasPassword || undefined)
      } else {
        const email = opts.email ?? await ask('email: ')
        const password = opts.password ?? await ask('password: ', true)
        await connect(root, value, email, password, canvasPassword || undefined)
      }
      console.log(`[${NAME}] connected - the device credential is in ~/.marver/canvases/, outside this repo`)
      console.log(`[${NAME}] \`${NAME} dev\` now syncs comments every 30s; \`${NAME} comments sync\` does one exchange`)
      return
    }
    case 'sync': {
      const collab = loadCollab(root)
      if (!collab) throw new Error(`not connected - run \`${NAME} comments connect <url>\` first`)
      const out = await syncOnce(root, collab)
      const { readHeld, heldWords, notSentWords } = await import('../server/sync.ts')
      const held = readHeld(root)
      // files (0.43): the blobs that came and went beside the events, every reason one is kept here (heldWords), and the
      // files of comments already on the canvas that could not be sent to it (notSentWords)
      const blobs = (f?: { pulled: number; sent: number }) => (f ? `, files ${f.pulled} in and ${f.sent} out` : '')
      for (const [b, n] of Object.entries(out)) {
        const words = [...heldWords(held[b] ?? []), ...notSentWords(n.files?.notSent ?? [])]
        console.log(`  ${b}: pulled ${n.pulled}, pushed ${n.pushed}${blobs(n.files)}${words.length ? ` - ${words.join('; ')}` : ''}`)
      }
      if (!Object.keys(out).length) console.log('  nothing to sync')
      return
    }
    case 'list': {
      let threads = allThreads(root, opts.board)
      if (opts.open) threads = threads.filter((t) => !t.resolved)
      if (opts.json) {
        // files (0.42): each with its repo-relative path when the blob is on this machine and matches, else null
        const listed = (t: Thread & { board: string }) => (files?: FileRef[]) => (files?.length ? { files: listedFiles(root, t.board, files) } : {})
        return void console.log(JSON.stringify(threads.map((t) => ({
          ...t, ...listed(t)(t.files), replies: t.replies.map((r) => ({ ...r, ...listed(t)(r.files) })),
          ...(t.anchor ? { anchor: listedAnchor(root, t.frame, t.anchor) } : {}), element: anchorDescription(root, t.frame, t.anchor),
        })), null, 2))
      }
      if (!threads.length) return void console.log(`  no ${opts.open ? 'open ' : ''}comments`)
      for (const t of threads) {
        const element = anchorDescription(root, t.frame, t.anchor)
        const anchor = validBoardAnchor(t.anchor) ? ` ${element}` : `${t.frame ? ` on ${t.frame}` : ''}${element ? ` · ${element}` : ''}`
        console.log(`  ${t.resolved ? '✓' : '○'} ${t.id}${anchor} - ${t.deleted ? '(comment deleted)' : `${t.agent ? 'Marver' : t.author?.name ?? '?'}: ${t.body ?? ''}${filesNote(t.files)}`}${t.replies.length ? ` (+${t.replies.length})` : ''}${t.addressedIn ? ` → ${t.addressedIn}` : ''}`)
        // a reply's files are named under its thread - its words are in --json, as before
        for (const r of t.replies) if (r.files?.length) console.log(`      ↳ ${r.id} - ${r.agent ? 'Marver' : r.author?.name ?? '?'}:${filesNote(r.files)}`)
      }
      return
    }
    case 'reply': {
      const paths: string[] = opts.file === undefined ? [] : (Array.isArray(opts.file) ? opts.file : [opts.file]).map(String)
      const body = opts.body === undefined || opts.body === true ? '' : String(opts.body)
      if (!value || (!body.trim() && !paths.length)) throw new Error('usage: comments reply <thread-id> --body "..." [--file <path>]... (words, files or both)')
      const t = allThreads(root).find((t) => t.id === value)
      if (!t) throw new Error(`no thread ${value} in design/comments/`)
      const dir = join(root, 'design', 'comments')
      // every file stored (and checked) before anything is written to the log: a refusal stops here, nothing appended
      const files = paths.length ? await storeAll(root, t.board, paths) : undefined
      const local = ownerThread(root, t)
      const collab = loadCollab(root)
      const asMarver = local || !!(collab && (await serverCapabilities(collab.url, { authorization: `Bearer ${collab.token}` })).agentEvents)
      const event = {
        id: randomUUID(), ts: Date.now(), type: 'reply' as const, commentId: randomUUID(), parentId: t.id, board: t.board,
        ...(asMarver ? marverAuthor(root) : { author: localAuthor(root) }), body: plainDashes(body), asks: !!opts.ask,
        ...(files ? { files } : {}),
      }
      if (files) {
        // the same checks the dev server's comment write runs: each ref a stored blob on THIS board, matching its sidecar
        const refused = checkMessageFiles(localStore(root), t.board, [event], readLog(dir, t.board))
        if (refused) throw new Error(`the reply was not written - ${refused.error}`)
      }
      appendEvents(dir, t.board, [event])
      await pushIfConnected(root)
      const withFiles = files ? ` with ${files.length} file${files.length === 1 ? '' : 's'}` : ''
      console.log(asMarver ? `  replied to ${t.id} as Marver${withFiles}` : `  replied to ${t.id} in your voice${withFiles} - ${t.author?.name ?? 'its author'} sees it on the published canvas`)
      // files wait on this machine until the published canvas takes them (0.43): said where the push left them
      if (files && collab) {
        const { readHeld, heldWords } = await import('../server/sync.ts')
        const mine = (readHeld(root)[t.board] ?? []).filter((h) => h.id === event.id)
        if (mine.length) console.log(`  ${heldWords(mine).join('; ')}`)
      }
      return
    }
    case 'new': {
      if (opts.thread !== undefined) return addToThread(root, String(opts.thread), value, opts)
      if (opts.point !== undefined) return boardNote(root, value, opts)
      if (!value || !opts.body) throw new Error('usage: comments new <scene/frame> --body "..." --on "<words it shows>" | --at "<selector or data-testid>" [--nth <n>] [--fyi] [--board <board>]')
      const { resolveLink, devOrigin, linkFor } = await import('./link.ts')
      const r = resolveLink(root, [value], opts.board)
      if (r.exact.length !== 1) throw new Error(`"${value}" is a folder of frames - pin a note on one frame: comments new <scene/frame>`)
      // a note lives on a board: a frame on none gets the hint first (spec 26, Part 7) - then its element
      if (!r.board) throw new Error(`a note needs a board to live on - ${r.hints.join('\n')}`)
      const frame = r.exact[0]
      let target: AnchorTarget
      try { target = commentTarget(root, frame, opts) } catch (err) { throw new Error(`a note goes on an element - ${(err as Error).message}`) }
      const nodeKey = r.nodesOf(r.board).find((n) => n.frame === frame && typeof n.key === 'string')?.key
      const open = allThreads(root).filter((t) => !t.resolved && t.frame === frame && !isNoteThread(t))
      const { anchor, holders } = await pinOn(root, frame, target, opts, open)
      const threadId = randomUUID()
      appendEvents(join(root, 'design', 'comments'), r.board, [{
        id: randomUUID(), ts: Date.now(), type: 'create', commentId: threadId, board: r.board, frame,
        ...(nodeKey ? { nodeKey } : {}), anchor,
        ...marverAuthor(root), body: plainDashes(String(opts.body)), asks: !opts.fyi,
      }])
      const origin = await devOrigin(root)
      console.log(`  pinned a note on ${frame} (board ${r.board})${origin ? `: ${linkFor(root, origin, `#/b/${r.board}?c=${threadId}`)}` : ''}`)
      // one thread per topic: the note is written, and the next one about this element is a reply
      for (const t of open.filter((t) => holders.includes(t.id))) {
        const next = ownerThread(root, t) ? `comments new --thread ${t.id} --body "..."` : `comments reply ${t.id} --body "..."`
        console.log(`  that element already holds thread ${t.id} (${t.agent ? 'Marver' : t.author?.name ?? 'someone'}: "${(t.body ?? '').slice(0, 60)}") - a follow-up on it is \`${NAME} ${next}\``)
      }
      return
    }
    case 'move': {
      if (!value) throw new Error('usage: comments move <thread-id> --on "<words it shows>" | --at "<selector or data-testid>" [--nth <n>]')
      const t = allThreads(root).find((t) => t.id === value)
      if (!t) throw new Error(`no thread ${value} in design/comments/`)
      if (validBoardAnchor(t.anchor)) throw new Error(`thread ${value} is on the board itself - it stays at its point`)
      if (!t.frame || isNoteThread(t)) throw new Error(`thread ${value} is not pinned in a frame - move it on the canvas`)
      const target = commentTarget(root, t.frame, opts)
      const draw = target.element !== undefined || target.paper !== undefined
      if (!draw && !ownerThread(root, t)) throw new Error(`thread ${value} is ${t.author?.name ?? 'a collaborator'}'s - only its author can move it`)
      const others = allThreads(root).filter((o) => !o.resolved && o.frame === t.frame && o.id !== t.id && !isNoteThread(o))
      const { anchor, holders } = await pinOn(root, t.frame, target, opts, others)
      if (isDrawAnchor(t.anchor) && isDrawAnchor(anchor) && 'id' in t.anchor.el.draw && 'id' in anchor.el.draw && t.anchor.el.draw.id === anchor.el.draw.id && t.anchor.pos) anchor.pos = t.anchor.pos
      appendEvents(join(root, 'design', 'comments'), t.board, [{
        id: randomUUID(), ts: Date.now(), type: 'reanchor', commentId: t.id, board: t.board, anchor,
        ...(draw || t.agent ? marverAuthor(root) : { author: localAuthor(root) }),
      }])
      await pushIfConnected(root)
      for (const id of holders) console.log(`  that element already holds thread ${id} - a follow-up is comments reply ${id} --body "..."`)
      return void console.log(`  moved ${t.id} on ${t.frame}`)
    }
    case 'resolve': {
      if (opts.undo !== undefined) return resolveUndo(root, String(opts.undo))
      if (opts.all) return resolveAllCli(root, value, opts)
      if (!value) throw new Error('usage: comments resolve <thread-id> [--addressed-in <frame>] | --all (--board b | --folder f | --scene s | --frame scene/frame | --canvas) [--dry-run]')
      const t = allThreads(root).find((t) => t.id === value)
      if (!t) throw new Error(`no thread ${value} in design/comments/`)
      appendEvents(join(root, 'design', 'comments'), t.board, [{
        id: randomUUID(), ts: Date.now(), type: 'resolve', commentId: t.id,
        ...(opts.addressedIn ? { addressedIn: String(opts.addressedIn) } : {}),
      }])
      await pushIfConnected(root)
      return void console.log(`  resolved ${t.id}${opts.addressedIn ? ` - addressed in ${opts.addressedIn}` : ''}`)
    }
    case 'invite': {
      if (!value || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) throw new Error('usage: comments invite <email>')
      const { token, idMode } = await ownerApi(root, 'invite', { email: value })
      const url = loadCollab(root)!.url.replace(/\/+$/, '')
      console.log(`  invite for ${value} (single-use, 7 days):`)
      // On an identity canvas there is no link to send and no canvas password
      // to send with it: the address IS the invitation, spent the first time
      // that address signs in through Marver ID. Printing the claim link there
      // sends people to a door that is deliberately bolted shut.
      if (idMode) {
        console.log(`    ${url}`)
        console.log(`  send them that address - they sign in with ${value} and they are in.`)
        console.log(`  no link to forward, no password: the invitation IS the email address.`)
      } else {
        console.log(`    ${url}/#/i/${token}`)
        console.log(`  send them that link (plus the canvas password) - it opens straight into`)
        console.log(`  "pick your name and password".`)
      }
      return
    }
    case 'revoke': {
      if (!value) throw new Error('usage: comments revoke <email>')
      await ownerApi(root, 'revoke', { email: value })
      return void console.log(`  revoked ${value} - their sessions are dead`)
    }
    default:
      throw new Error(`unknown action "${action}" - connect | sync | list | new | reply | move | resolve (--all) | invite | revoke`)
  }
}

/** `comments resolve --all` (spec 31 B.5): every open thread in one scope - through the running \`dev\` (its Jam queue in
 *  memory is the one checked, in the same step as the writes), else here, against the journal on disk. Never decided by
 *  an agent alone: the guide says to ask, with the counts \`--dry-run\` prints. */
const resolveAllCli = async (root: string, value: string | undefined, opts: any) => {
  if (value) throw new Error(`resolve --all takes no thread id - name a scope: --board, --folder, --scene, --frame or --canvas`)
  const ca = await import('../server/comment-actions.ts')
  // a name as typed: the parser makes `--frame 001` the number 1 (and `--scene 007` 7), which String() cannot undo -
  // read it back from the arguments (`--frame 001` or `--frame=001`)
  const typed = (flag: string): string => {
    // named twice: refused - a bulk resolve never guesses which one was meant
    if (Array.isArray(opts[flag])) throw new Error(`resolve --all names one --${flag}, not ${opts[flag].length}`)
    const argv = process.argv, i = argv.indexOf(`--${flag}`)
    const raw = i >= 0 ? argv[i + 1] : argv.find((t) => t.startsWith(`--${flag}=`))?.slice(flag.length + 3)
    return raw !== undefined && !raw.startsWith('--') ? raw : String(opts[flag])
  }
  const named = [opts.board !== undefined && { board: typed('board') }, opts.folder !== undefined && { folder: typed('folder') },
    opts.scene !== undefined && { scene: typed('scene') }, opts.frame !== undefined && { frame: typed('frame') },
    opts.canvas && { canvas: true }].filter(Boolean)
  if (named.length !== 1) throw new Error('resolve --all needs exactly one scope: --board <b> | --folder <f> | --scene <s> | --frame <scene/frame> | --canvas')
  const scope = ca.parseScope(named[0])
  if (typeof scope === 'string') throw new Error(scope)
  const op = randomUUID()
  const dryRun = !!opts.dryRun
  // with `dev` running, only through it: its Jam queue in memory is checked in the same step as the writes - a write from
  // here could slip between its ingest and its cards. Without it, the same core here, the queue read from its journal
  const r = readDevInfo(root) ? await viaDev(root, 'resolve-all', { op, scope, dryRun }) : ca.resolveAll(root, op, scope, { dryRun })
  if ('error' in r) throw new Error(r.error)
  if (dryRun) {
    const per = new Map<string, number>()
    for (const t of r.resolved) per.set(t.board, (per.get(t.board) ?? 0) + 1)
    console.log(`  ${ca.scopeLabel(scope)}: ${r.resolved.length} open conversation${r.resolved.length === 1 ? '' : 's'} would be resolved${r.skipped.length ? `, ${r.skipped.length} left open (work in progress)` : ''}`)
    for (const [b, n] of per) console.log(`    ${b}: ${n}`)
    return
  }
  console.log(`  ${ca.resolveSummary(r)} (${ca.scopeLabel(scope)})`)
  if (r.resolved.length) console.log(`  undo: ${NAME} comments resolve --undo ${op}`)
  if (r.resolved.length) await pushIfConnected(root)
  if (r.failed.length) process.exitCode = 1
}

/** A comment action through the running \`dev\` - tried twice with the same op (a retry returns the same receipt); a
 *  \`dev\` that cannot answer is said, never worked around. */
const viaDev = async (root: string, action: 'resolve-all' | 'undo', body: Record<string, unknown>): Promise<any> => {
  const info = readDevInfo(root)!
  let last = ''
  for (let i = 0; i < 2; i++) {
    try {
      const res = await fetch(`http://localhost:${info.port}/__mv/api/comment-actions/${action}`, {
        method: 'POST', headers: { 'x-mv-work': info.token, 'content-type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(30_000),
      })
      const data = await res.json().catch(() => null) as any
      if (res.ok || res.status === 207) return data
      if (/unknown endpoint/.test(data?.error ?? '')) throw new Error(`the running \`${NAME} dev\` is older than 0.31 and cannot resolve all - restart it, then run this again`)
      if (res.status < 500) return { error: data?.error ?? `dev answered ${res.status}` }
      last = data?.error ?? `dev answered ${res.status}`
    } catch (err) {
      if ((err as Error).message.includes('older than 0.31')) throw err
      last = (err as Error).message
    }
  }
  throw new Error(`\`${NAME} dev\` is running but did not answer (${last}) - run it again (what it already did stays done)`)
}

const resolveUndo = async (root: string, op: string) => {
  const ca = await import('../server/comment-actions.ts')
  const u = readDevInfo(root) ? await viaDev(root, 'undo', { op }) : ca.undoResolveAll(root, op)
  if ('error' in u) throw new Error(u.error)
  console.log(`  ${ca.undoSummary(u)}`)
  if (u.reopened.length) await pushIfConnected(root)
  if (u.failed.length) process.exitCode = 1
}

/** `comments new --thread <id>`: one thread per topic - a follow-up joins the open thread, as
 *  Marver, and asks unless --fyi. A collaborator's thread is answered with `comments reply`, which
 *  keeps its voice and sync rules. */
const addToThread = (root: string, id: string, frame: string | undefined, opts: any) => {
  if (!id || !opts.body) throw new Error('usage: comments new --thread <thread-id> --body "..." [--fyi]')
  if ([opts.on, opts.at, opts.element, opts.paper].some((v) => v !== undefined)) throw new Error(`--thread adds to a thread already pinned - leave out --on/--at/--element/--paper (\`${NAME} comments move\` re-pins it)`)
  const t = allThreads(root).find((t) => t.id === id)
  if (!t) throw new Error(`no thread ${id} in design/comments/`)
  if (frame && frame !== t.frame) throw new Error(`thread ${id} is on ${t.frame}, not ${frame}`)
  if (t.resolved) throw new Error(`thread ${id} is resolved - start a new note on its element instead`)
  if (!ownerThread(root, t)) throw new Error(`thread ${id} is ${t.author?.name ?? 'a collaborator'}'s - answer it with \`${NAME} comments reply ${id} --body "..."\``)
  appendEvents(join(root, 'design', 'comments'), t.board, [{
    id: randomUUID(), ts: Date.now(), type: 'reply', commentId: randomUUID(), parentId: t.id, board: t.board,
    ...marverAuthor(root), body: plainDashes(String(opts.body)), asks: !opts.fyi,
  }])
  console.log(`  added to ${t.id} on ${t.frame} as Marver`)
}

/** A thread pinned on a sticky note (spec 18), not in the frame document. */
/** `comments new --board <b> --point <x,y>` (spec 48 C): a note on the board itself, at a point - no frame. Its relation
 *  words come from the board as it is now; a copied Target text naming another board than --board is refused. */
async function boardNote(root: string, value: string | undefined, opts: any) {
  const usage = 'usage: comments new --board <board> --point <x,y | "[board] canvas (x, y)"> --body "..." [--fyi]'
  if (value !== undefined) throw new Error(`a note on the board itself names no frame - drop "${value}" or --point\n${usage}`)
  if (!opts.body) throw new Error(usage)
  const p = readPoint(opts.point)
  if (typeof p === 'string') throw new Error(p)
  const board = opts.board === undefined ? p.board : String(opts.board)
  if (p.board && board !== p.board) throw new Error(`--point is on board ${p.board}, not ${board} - name one board`)
  if (!board) throw new Error(`name the board: --board <board> (or paste the Target's copied "[board] canvas (x, y)")\n${usage}`)
  const { loadGeoContext, boardBoxes, readGeoBoard } = await import('../server/board-geometry.ts')
  const ctx = await loadGeoContext(root)
  const anchor = boardAnchor(p.at, relationTo(p.at, boardBoxes(ctx, readGeoBoard(ctx, board))))
  const threadId = randomUUID()
  appendEvents(join(root, 'design', 'comments'), board, [{
    id: randomUUID(), ts: Date.now(), type: 'create', commentId: threadId, board, anchor,
    ...marverAuthor(root), body: plainDashes(String(opts.body)), asks: !opts.fyi,
  }])
  const { devOrigin, linkFor } = await import('./link.ts')
  const origin = await devOrigin(root)
  console.log(`  pinned a note ${anchorDescription(root, undefined, anchor)} (board ${board})${origin ? `: ${linkFor(root, origin, `#/b/${board}?c=${threadId}`)}` : ''}`)
}

const isNoteThread = (t: Thread) => !!(t.anchor as { el?: { note?: unknown } } | undefined)?.el?.note

/** The anchor for a target: checked against the rendered frame when `dev` runs (the full element
 *  bundle, and which open threads already sit on that element), unchecked with a warning when the
 *  check cannot run, refused only when the frame rendered with no match or several. */
const pinOn = async (root: string, frame: string, target: AnchorTarget, opts: any, open: Thread[]): Promise<{ anchor: Anchor; holders: string[] }> => {
  const drawing = readDrawing(root, frame)
  const check = drawing ? checkDrawingAnchor(drawing.doc, target, open.map((t) => ({ key: t.id, anchor: t.anchor }))) : await askDev(root, frame, target, opts, open)
  if (drawing && !check.ok) throw new Error(`no element ${JSON.stringify(target.element)} in drawing ${frame} - use --element <id> from draw describe, or --paper x,y`)
  if (check.ok) {
    console.log(drawing ? `  found ${anchorDescription(root, frame, check.anchor)} on ${frame}` : `  found it on ${frame} at ${check.viewport}, ${check.theme} theme`)
    return { anchor: check.anchor, holders: check.holders }
  }
  const named = target.on ? `"${target.on}"` : `--at "${target.at}"`
  if ('refused' in check && check.refused === 'none') {
    const shows = check.visible.length ? ` It shows:\n${check.visible.map((v) => `    ${v}`).join('\n')}\n ` : ''
    throw new Error(`no visible element on ${frame} matches ${named} (checked at ${check.viewport}, ${check.theme} theme).${shows} Use words one of them shows (--on), --at for an element without words, or --viewport / --theme if only another one shows it.`)
  }
  if ('refused' in check) {
    const past = target.nth ? ` (--nth ${target.nth} is past them)` : ''
    throw new Error(`${named} matches ${check.matches.length} visible elements on ${frame}${past}:\n${check.matches.map((m, i) => `    ${i + 1}. ${m}`).join('\n')}\n  add --nth <n> to pick one`)
  }
  console.error(`  (not checked - ${check.unchecked}. Pinned as named; if it does not resolve on the canvas it shows in the frame's column, and \`${NAME} comments move\` fixes it)`)
  // without the frame, the best guess at "already holds a thread": the same words or selector
  const anchor = uncheckedAnchor(target)
  const sameKey = (a: unknown) => (a as Anchor | undefined)?.el?.semantics?.quote?.toLowerCase() ?? (a as Anchor | undefined)?.el?.at
  return { anchor, holders: open.filter((t) => sameKey(t.anchor) === sameKey(anchor)).map((t) => t.id) }
}

/** Ask the running dev server to find the target in the frame - within 20 s, else unchecked. */
const askDev = async (root: string, frame: string, target: AnchorTarget, opts: any, open: Thread[]): Promise<AnchorCheck> => {
  const info = readDevInfo(root)
  if (!info) return { ok: false, unchecked: `\`${NAME} dev\` is not running` }
  let res: Response
  try {
    res = await fetch(`http://localhost:${info.port}/__mv/api/anchor`, {
      method: 'POST', headers: { 'x-mv-work': info.token, 'content-type': 'application/json' },
      body: JSON.stringify({ frame, ...target, viewport: opts.viewport, theme: opts.theme, others: open.map((t) => ({ key: t.id, anchor: t.anchor })) }),
      signal: AbortSignal.timeout(20_000),
    })
  } catch (err) {
    return { ok: false, unchecked: (err as Error).name === 'TimeoutError' ? 'the check passed its 20 s deadline' : `could not reach \`${NAME} dev\` on port ${info.port}` }
  }
  const data = await res.json().catch(() => null) as (AnchorCheck & { error?: string }) | null
  if (res.status === 400 && data?.error) throw new Error(data.error)
  if (!res.ok || !data) return { ok: false, unchecked: `the dev server answered ${res.status}` }
  return data
}

/** Owner-only account call against the connected canvas, via the device credential. */
const ownerApi = async (root: string, path: string, body: unknown): Promise<any> => {
  const collab = loadCollab(root)
  if (!collab) throw new Error(`not connected - run \`${NAME} comments connect <url>\` first`)
  const res = await fetch(`${collab.url.replace(/\/+$/, '')}/__mv/api/${path}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${collab.token}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({})) as any
  if (!res.ok) throw new Error(data.error ?? `canvas answered ${res.status}`)
  return data
}

const pushIfConnected = async (root: string) => {
  const collab = loadCollab(root)
  if (collab) await syncOnce(root, collab).catch((e) => console.log(`  (push deferred: ${(e as Error).message})`))
}

/** Did this thread start on this machine - by the owner, or by Marver? A thread a collaborator
 *  started carries their address; one with no address was written here before a profile existed. */
const ownerThread = (root: string, t: Thread & { board?: string }): boolean => {
  if (t.agent || t.board && ownsMessage(root, t.board, t.id)) return true
  const theirs = t.author?.email?.toLowerCase(), mine = localProfile(root).email?.toLowerCase()
  if (theirs) return !!mine && theirs === mine
  if (!t.author?.id) return true
  const collab = loadCollab(root)
  return !!mine && !!collab && identityBindings(root, collab.url)[mine] === t.author.id
}

/** Validate surface flags before trying Chrome or writing an event. */
export function commentTarget(root: string, frame: string, opts: any): AnchorTarget {
  targetOnFrame(!!drawingFile(root, frame), opts, opts)
  const target = readTarget(opts)
  if (typeof target === 'string') throw new Error(target)
  return target
}

/** Marver's voice for CLI-born events, the way Live Jam writes it (daemon.ts): the owner's identity
 *  (attributable), `agent: true` (renders as Marver, raises the owner's pill, never triggers a jam
 *  job), and the harness that ran the command when its marker says so. */
export const marverAuthor = (root: string) => {
  const me = localProfile(root)
  const harness = runningAgent()
  return { author: me, agent: true as const, agentMeta: { devUser: me.name, ...(harness ? { harness } : {}) } }
}

/** `[2 files: hero.png, notes.md]` after a message's words - empty when it has none. */
const filesNote = (files?: FileRef[]) => (files?.length ? ` [${files.length} file${files.length === 1 ? '' : 's'}: ${files.map((f) => f.name).join(', ')}]` : '')

/** A message's files for `list --json`: each `FileRef` with `path`, repo-relative, when the blob is stored on that board
 *  and matches the ref - null when it is missing (a clone of the repo has the comments, not their files) or changed. */
const listedFiles = (root: string, board: string, files: FileRef[]) => files.map((f) => ({ ...f, path: verifyRef(localStore(root), board, f) ? filesPath(board, f) : null }))

/** `reply --file`: each path stored through the store's own write path (size, hash, type, pixels - files.ts), in order;
 *  the first refusal stops the command with its words and the file's name. Nothing is appended by this step. */
const storeAll = async (root: string, board: string, paths: string[]): Promise<FileRef[]> => {
  const max = FILE_LIMITS.local.perMessage
  if (paths.length > max) throw new Error(`Over ${max} files - a reply takes ${max} at most`)
  const out: FileRef[] = []
  for (const p of paths) {
    if (!p || p === 'true') throw new Error('--file needs a path')
    const abs = resolve(p), name = basename(abs)
    let size: number
    try { const st = statSync(abs); if (!st.isFile()) throw new Error('not a file'); size = st.size } catch { throw new Error(`${p}: no file there`) }
    if (size === 0) throw new Error(`${name}: the file is empty`)
    if (size > FILE_LIMITS.local.max) throw new Error(`${name}: Over 25 MB`)
    let ref: FileRef
    try { ref = await storeFile(localStore(root), board, abs, name) } catch (err) { throw new Error(`${name}: ${(err as Error).message}`) }
    if (out.some((f) => f.id === ref.id)) throw new Error(`${name}: the same file is named twice`)
    out.push(ref)
  }
  return out
}

/** House style: never an em/en dash in a reply - a plain dash reads human (as Live Jam). */
const plainDashes = (s: string) => s.replace(/\s*[—–]\s*/g, ' - ')

/** Author snapshot for CLI-born events: the connected account (the server validates
 *  authors against the session - an authorless push would be rejected), else the
 *  local dev profile. */
const localAuthor = (root: string): { email: string; name?: string } | undefined => {
  const p = localProfile(root)
  return p.email ? { email: p.email, name: p.name } : undefined
}
