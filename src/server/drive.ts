/**
 * Agent drive on the dev server (spec 47): which canvas pages are open, one command to one of them, and the origins that
 * may embed a canvas and drive it.
 *
 * Over Vite's own socket - the one each shell page already has:
 * - page -> server `sh:drive-hello { label, visible }`, at load and whenever either changes; back comes
 *   `sh:drive-page { id, label }`, the id this connection keeps;
 * - server -> page `sh:drive { req, command, hands, by }`, to that page alone; page -> server `sh:drive-answer { req, answer }`,
 *   heard from that page alone, once;
 * - page -> server `sh:drive-origin { origin, ask }`; back comes `sh:drive-origin { origin, ask, allowed, hands }`.
 * A page is its socket: it goes when the socket closes, and so does the command it was running. A Vite restart closes every
 * socket and makes a new server with its own pages; each page loads again and says hello to it.
 */
import { randomBytes, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { NAME } from '../cli/name.ts'
import { checkCommand, refusal, timeoutOf, type Answer, type Code, type DriveError, type PageInfo } from '../shared/drive.ts'
import { readJson, takeExclusive } from './exclusive.ts'
import { writeAtomic } from './jam/conn.ts'
import { marverHome } from './slots.ts'

// ---- the pages, and the way to one of them -----------------------------------------------------

/** What this needs of Vite's socket server and of one of its clients (the same object for the same socket). */
export interface DriveClient { send(event: string, data: unknown): void }
export interface DriveSocket {
  on(event: string, fn: (data: any, client: DriveClient) => void): void
  off(event: string, fn: (data: any, client: DriveClient) => void): void
}

export interface Drive {
  pages(): PageInfo[]
  /** a command as it came (`page` beside its fields picks the canvas): always an answer, never a throw */
  run(raw: unknown): Promise<Answer>
  stop(): void
}

/** How much longer than the command's own timeout the server waits: the page says `timeout` itself, with its state. */
const GRACE_MS = 2000

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v)
/** A label as it is shown and typed back: one line, short, never read as an id. */
const labelOf = (v: unknown): string => (typeof v === 'string' ? v.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/^[#\s]+/, '').trim().slice(0, 64) : '') || 'browser'

/** The one page a command goes to, or why not. `want`: `#<id>` or a label; none: the only one in sight, else the only one. */
export function pickPage<P extends PageInfo>(pages: P[], want: string | undefined, link: string): { page: P } | { error: DriveError } {
  const options = (list: P[]) => list.map((p) => ({ name: `#${p.id}`, text: `${p.label}, ${p.visible ? 'visible' : 'in the background'}` }))
  if (!pages.length) return { error: { code: 'no-page', message: `this canvas is not open anywhere - open ${link}` } }
  const named = want === undefined ? pages : pages.filter((p) => (want.startsWith('#') ? `#${p.id}` === want : p.label === want))
  if (!named.length) return { error: { code: 'no-page', message: `no open page "${want}"`, options: options(pages) } }
  if (named.length === 1) return { page: named[0]! }
  const inSight = named.filter((p) => p.visible)
  if (want === undefined && inSight.length === 1) return { page: inSight[0]! }
  return { error: { code: 'which-page', message: `${named.length} pages ${want === undefined ? 'of this canvas are open' : `are called "${want}"`} - name one`, options: options(named) } }
}

export function createDrive(ws: DriveSocket, o: { link: () => string; graceMs?: number }): Drive {
  const pages = new Map<DriveClient, PageInfo>()
  const running = new Map<string, { client: DriveClient; answer(a: unknown): void; lost(): void }>()

  const hello = (data: unknown, client: DriveClient) => {
    const d = isRecord(data) ? data : {}
    const id = pages.get(client)?.id ?? randomBytes(4).toString('hex'), label = labelOf(d.label)
    pages.set(client, { id, label, visible: d.visible === true })
    client.send('sh:drive-page', { id, label })
  }
  const answered = (data: unknown, client: DriveClient) => {
    const r = isRecord(data) && typeof data.req === 'string' ? running.get(data.req) : undefined
    if (r?.client === client) r.answer((data as { answer?: unknown }).answer)
  }
  const gone = (_: unknown, client: DriveClient) => {
    pages.delete(client)
    for (const r of running.values()) if (r.client === client) r.lost()
  }
  const origin = (data: unknown, client: DriveClient) => {
    if (isRecord(data)) client.send('sh:drive-origin', { origin: data.origin, ask: data.ask, ...originRights(data.origin) })
  }
  const heard = { 'sh:drive-hello': hello, 'sh:drive-answer': answered, 'sh:drive-origin': origin, 'vite:client:disconnect': gone }
  for (const [event, fn] of Object.entries(heard)) ws.on(event, fn)

  return {
    pages: () => [...pages.values()],
    async run(raw) {
      const from = Date.now()
      const checked = checkCommand(raw)
      const want = isRecord(raw) ? raw.page : undefined
      if (!checked.ok) return refusal(checked.id ?? '', checked.error)
      const { command } = checked
      if (want !== undefined && typeof want !== 'string') return refusal(command.id, { code: 'bad', message: '"page" takes "#<id>" or a label' })
      const picked = pickPage([...pages].map(([client, p]) => ({ ...p, client })), want, o.link())
      if ('error' in picked) return refusal(command.id, picked.error)
      const { client } = picked.page
      const req = randomUUID()
      return new Promise<Answer>((done) => {
        const finish = (a: Answer) => { clearTimeout(late); running.delete(req); done(a) }
        const no = (code: Code, message: string) => finish(refusal(command.id, { code, message }, Date.now() - from))
        const late = setTimeout(() => no('timeout', 'the page did not answer in time'), timeoutOf(command) + (o.graceMs ?? GRACE_MS))
        running.set(req, {
          client,
          answer: (a) => (isRecord(a) && a.marver === 'answer' && a.id === command.id ? finish(a as unknown as Answer) : no('failed', 'the page gave no answer that can be read')),
          lost: () => no('no-page', 'the page closed, or loaded again, before it answered'),
        })
        // `by`: past it nobody waits here - a page that slept meanwhile must not act on it when it wakes
        client.send('sh:drive', { req, command, hands: true, by: from + timeoutOf(command) })
      })
    },
    stop() {
      for (const [event, fn] of Object.entries(heard)) ws.off(event, fn)
      pages.clear()
      for (const r of running.values()) r.lost()
    },
  }
}

// ---- who may embed a canvas and drive it ---------------------------------------------------------

/** `~/.marver/drive.json`: each origin the owner has decided on, for every canvas of this Mac. `allow: false` is a no that
 *  stays: a page that allows itself at each start does not undo it. A grant for a while (`allow --for`) is kept apart, in
 *  `drive-timed.json`, which 0.47.0 neither reads nor writes: it never takes one for a grant that lasts, and its `allow`
 *  never drops one. One that ended is no decision at all - not a no - and is dropped at the next write. Both are written
 *  under one lock. */
interface Decision { allow: boolean; hands: boolean }
interface Timed { hands: boolean; until: number }
interface Decisions { origins: Record<string, Decision>; timed: Record<string, Timed> }
/** `until`: when a grant for a while ends (Date.now ms) - the page ends it by its own clock too */
export interface OriginRights { allowed: boolean; hands: boolean; until?: number }
/** The longest grant for a while. */
export const TIMED_MAX = 30 * 24 * 3600_000

const allowFile = () => join(marverHome(), 'drive.json')
const timedFile = () => join(marverHome(), 'drive-timed.json')

/** An origin as a browser writes it - scheme, host, port - or null: "null", a path, another scheme, a pattern. */
export function cleanOrigin(v: unknown): string | null {
  if (typeof v !== 'string' || v.length > 300 || v.includes('*')) return null
  try {
    const u = new URL(v)
    return /^https?:$/.test(u.protocol) && (v === u.origin || v === `${u.origin}/`) ? u.origin : null
  } catch { return null }
}

/** The decisions on file, the grants that ended left out: none when there is no file, null when it is there and cannot be
 *  read whole. */
function readDecisions(): Decisions | null {
  // no file is nothing decided; one that is there and cannot be parsed (null) is not
  const none = { v: 1, origins: {} }, read = (f: string) => { const x = readJson(f); return x === undefined ? none : x }
  const v = read(allowFile()), w = read(timedFile())
  if (!isRecord(v) || v.v !== 1 || !isRecord(v.origins) || !isRecord(w) || w.v !== 1 || !isRecord(w.origins)) return null
  const origins = Object.entries(v.origins), timed = Object.entries(w.origins)
  if (!origins.every(([k, d]) => cleanOrigin(k) === k && isRecord(d) && typeof d.allow === 'boolean' && typeof d.hands === 'boolean')) return null
  if (!timed.every(([k, d]) => cleanOrigin(k) === k && isRecord(d) && typeof d.hands === 'boolean' && Number.isFinite(d.until))) return null
  const now = Date.now()
  return { origins: Object.fromEntries(origins) as Decisions['origins'], timed: Object.fromEntries(timed.filter(([, d]) => (d as Timed).until > now)) as Decisions['timed'] }
}

/** What one origin may do, as decided: a no first, then a grant that lasts, then one for a while. */
function rightsIn(all: Decisions, origin: string): OriginRights {
  const d = all.origins[origin], t = all.timed[origin]
  if (d) return { allowed: d.allow, hands: d.allow && d.hands }
  return t ? { allowed: true, hands: t.hands, until: t.until } : { allowed: false, hands: false }
}

/** What an origin may do now, read from the file each time: nothing, unless the owner said so. */
export function originRights(origin: unknown): OriginRights {
  const known = cleanOrigin(origin), all = known !== null && known === origin ? readDecisions() : null
  return all ? rightsIn(all, known!) : { allowed: false, hands: false }
}

export function listOrigins(): ({ origin: string } & OriginRights)[] {
  const all = readDecisions()
  if (!all) throw new Error(unreadable())
  return [...new Set([...Object.keys(all.origins), ...Object.keys(all.timed)])].map((origin) => ({ origin, ...rightsIn(all, origin) }))
}

const unreadable = () => `${allowFile()} or ${timedFile()} cannot be read, so no page is allowed - correct it, or delete it to start again`

/** The owner's word on one origin, written whole; two at once take their turn. `again`: undoes an earlier no. `until`: a
 *  grant for a while, in place of one that lasts. `forget`: nothing on file for it, a no included. */
export async function decideOrigin(origin: string, say: 'allow' | 'disallow' | 'forget', o: { hands?: boolean; again?: boolean; until?: number } = {}): Promise<'done' | 'refused-before'> {
  mkdirSync(marverHome(), { recursive: true, mode: 0o700 })
  const release = await turn(`${allowFile()}.lock`)
  try {
    const all = readDecisions()
    if (!all) throw new Error(unreadable())
    if (say === 'allow' && all.origins[origin]?.allow === false && !o.again) return 'refused-before'
    delete all.origins[origin]
    delete all.timed[origin]
    if (say === 'allow' && o.until !== undefined) all.timed[origin] = { hands: !!o.hands, until: o.until }
    else if (say !== 'forget') all.origins[origin] = { allow: say === 'allow', hands: say === 'allow' && !!o.hands }
    writeAtomic(allowFile(), JSON.stringify({ v: 1, origins: all.origins }, null, 2) + '\n')
    if (Object.keys(all.timed).length || existsSync(timedFile())) writeAtomic(timedFile(), JSON.stringify({ v: 1, origins: all.timed }, null, 2) + '\n')
    return 'done'
  } finally { release() }
}

/** The lock, waited for: another edit holds it for a few milliseconds (and one released between two looks reads `stuck`). */
async function turn(lock: string): Promise<() => void> {
  const me = { pid: process.pid, instance: randomUUID(), at: Date.now() }
  for (const by = Date.now() + 3000; ;) {
    const t = await takeExclusive(lock, me, JSON.stringify(me))
    if (t.ok) return t.release
    if (Date.now() > by) throw new Error(`${lock} stays in the way (${t.why}) - with no other \`${NAME} drive\` running, delete it (and ${lock}.reclaim), then run this again`)
    await new Promise((r) => setTimeout(r, 20))
  }
}
