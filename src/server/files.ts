/**
 * The local file store (spec 41 section 6, plan specs/42-files-build-plan.md sections 4-5): blobs by content hash under
 * `design/.local/files/<board>/<id>.<ext>` with a sidecar `<id>.json` `{ type, size, w?, h? }`, the dev server's
 * `PUT`/`GET /__mv/api/files/<board>/<id>`, and the checks a comment write with files must pass.
 *
 * P0 (the contract commit): signatures only, each stub refusing safely - no route answers (`filesRoute` hands every
 * request to the 404), no capability is announced (so no shell shows a +), every event carrying `files` is refused.
 * Package S builds the bodies; nothing else edits this file.
 */
import { join } from 'node:path'
import type { CommentEvent } from '../shared/events.ts'
import type { FileRef, FilesCap } from '../shared/files.ts'

/** The store's root: gitignored with the rest of design/.local, never built, never synced (plan D1). */
export const filesDir = (root: string): string => join(root, 'design', '.local', 'files')

/** What `GET /__mv/api/capabilities` adds: `{ files: { max, perMessage, full? } }` once the route works - `{}` until
 *  then, and a shell that reads no `files` offers no +. */
export function filesCapability(_root: string): { files?: FilesCap } {
  return {}
}

export interface FilesRouteOpts {
  /** the whole body's deadline (plan section 4, step 3: 30 s; shorter in tests) */
  bodyMs?: number
  /** the canvas's cap in bytes (2 GB; smaller in tests) */
  canvasMax?: number
  /** the dev token's check, for the CLI's `x-mv-work` */
  workToken?: () => string | undefined
}

/** `PUT`, `GET` and `HEAD` on `files/<board>/<id>` (`path` is the part after `/__mv/api/`, `url` the parsed request
 *  URL). True when it answered; false hands the request on (the API's 404). */
export async function filesRoute(_root: string, _req: any, _res: any, _path: string, _url: URL, _opts: FilesRouteOpts = {}): Promise<boolean> {
  return false
}

/** The comment-write checks (plan section 4): every `files` a valid list of at most 10, every id a stored blob on THIS
 *  board whose sidecar matches the ref, and words or files on every create, reply and edit (plan D7). Null = take
 *  them; else the answer to send (`missing` with 409). `log` is the board's log before these events. */
export function checkMessageFiles(_root: string, _board: string, incoming: CommentEvent[], _log: CommentEvent[]): { status: number; error: string; missing?: string[] } | null {
  if (incoming.some((e) => e && typeof e === 'object' && 'files' in e)) return { status: 400, error: 'files are not available yet' }
  return null
}

/** Is this ref a stored blob on that board, its sidecar matching? (packets and `comments list --json` list only these)
 *  `hash`: re-hash the bytes too (the packet does - a Codex run can write the store, plan D1). */
export function verifyRef(_root: string, _board: string, _ref: FileRef, _opts: { hash?: boolean } = {}): boolean {
  return false
}

/** The blob's absolute path when `verifyRef` holds, else null. */
export function blobPath(_root: string, _board: string, _ref: FileRef): string | null {
  return null
}

/** Store a file from disk through the same write path minus HTTP (`marver comments reply --file`): read, size-checked,
 *  hashed, sniffed, committed under the board. Throws with the refusal's words ("Over 25 MB", "Can't attach"). */
export async function storeFile(_root: string, _board: string, _absPath: string, _name: string): Promise<FileRef> {
  throw new Error('files are not available yet')
}

/** Remove temp files (`*.part`) older than an hour under the store (the dev server's start, then hourly). */
export function sweepFileTemps(_root: string): void {
  /* P0: nothing stored yet */
}
