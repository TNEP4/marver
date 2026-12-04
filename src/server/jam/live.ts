/**
 * The running daemon's door for the dev server's routes (one per process, like workActivity):
 * the page's comment route pokes it right after it appends, and the jam routes read the queue and
 * act on cards through it. Empty when jam is off or another server holds the repo lock.
 */
import type { Card } from './types.ts'

export interface QueueView {
  agent: string
  cards: (Pick<Card, 'id' | 'kind' | 'board' | 'thread' | 'frames' | 'events' | 'state' | 'note' | 'rev' | 'made' | 'order' | 'at' | 'follows' | 'reply'> & {
    position?: number    // 1 = next, counting every queued card - tags and captures share one queue
    /** a queued card that waits for more than its place: it runs alone once the other work is done, one that runs alone
     *  goes first, or - with no frame - your session holds all the runs it can (F5) */
    waiting?: 'alone' | 'behind' | 'session'
    /** a queued card whose frame another run (or your agent in chat) holds: that frame, and who holds it - the
     *  holding run's title, or 'chat' for a `marver work` hold. It has no position: it starts when the frame is free */
    waitsFor?: { frame: string; by?: string }
    exclusive?: boolean
    batch?: string       // the batch that ran it last - a page folds one batch's failures into one notice
    // captures (the lane, the review): its first words, the run it is in, the run's shots, its reply
    title?: string
    inRun?: boolean
    shots?: { frame: string; before?: string; after?: string }[]
    reviewing?: { card: string; batch: string; rev: number }
    edited?: string
    /** notes written in its read-back after it ended */
    added?: { at: number; text: string; id?: string; files?: import('../../shared/files.ts').FileRef[] }[]
    notes?: number
    session?: string     // the session it was made in, or whose record it writes
    file?: string        // a session record: the file it writes
    /** who runs it now (spec 29b): the owner's session, a copy of it, or a fresh agent - and where it stands.
     *  `stalls`: how many times its claim went quiet (spec 28 A4.6 #9; absent reads 0) */
    runner?: { kind: 'session' | 'fork' | 'fresh'; agent: string; state?: 'offered' | 'claimed' | 'stalled' | 'stopping' | 'waiting'; why?: string; batch: string; gen?: number; stalls?: number }
    /** the occurrence counters (spec 28 A4.6 #9), what a live item's id hashes and a click compares: `att` - how
     *  many times it entered review or failed; `fails` - its batch's `failures`. Absent reads 0 */
    att?: number
    fails?: number
    /** spec 32 F2: a working card's run began then (its batch's `runAt`, else its claim's `at`); absent when unknown */
    startedAt?: number
    /** spec 41: who ran its last run (its batch's `runner.agent`) and its working time (`doneAt` minus `runAt`, or the
     *  claim's time), on a card in review or done; `ms` absent when unknown */
    ran?: { agent: string; ms?: number }
    /** spec 32 F2: a working card whose run has not begun yet - its batch forms, takes its pictures before, chooses a
     *  runner or waits for a process slot (a session's claim begins it). Never at work; absent once it runs */
    unstarted?: true
  })[]
  /** the sessions connected to this repo now, and the one that takes the work */
  sessions?: { id: string; agent: 'claude' | 'codex' | 'cursor'; busy: boolean; selected: boolean; since: number; mode?: string }[]
  /** no session takes the work, and the newest one open is in plan mode or muted (the start sheet says so) */
  away?: { agent: 'claude' | 'codex' | 'cursor'; why: 'plan' | 'muted' }
  /** what Jam does now on this machine: the config with the start sheet's switches over it */
  settings?: { runner: 'auto' | 'session' | 'background'; session: boolean; context: 'fork' | 'fresh'; mcp: boolean; skills: boolean; others: boolean; sessionMax: number }
  /** the lane's run, while one lasts (captures made since then) */
  run?: { since: number }
  /** the Jam session running now */
  session?: { id: string; since: number }
  /** this view's place in order (per server run): a page never applies one older than what it shows */
  seq?: { boot: string; n: number }
}

/** spec 41: a Quick fix naming a frame outside the run it follows up (the route answers 400) */
export const FRAME_NOT_IN_RUN = 'that frame is not in this run'

export const jamLive: {
  poke?: () => void
  view?: () => QueueView
  /** the threads Jam is at work on now, `board\tthread` (queue.ts liveThreads) - synchronous, from the journal in memory */
  busy?: () => Set<string>
  /** a capture whose own comment was deleted (spec 31 C.5): its record is no page's to read any more */
  withdrawn?: (id: string) => boolean
  act?: (id: string, rev: number, action: string, body?: string, extra?: { frames?: string[]; files?: import('../../shared/files.ts').FileRef[] }) => Promise<{ ok: boolean; card?: unknown; error?: string; /** 0.42: the answer's status when it is not 200/409 (a file refused: 400) */ status?: number; /** 0.42: file ids not stored on the card's board (409) */ missing?: string[] }>
  capture?: (record: unknown) => Promise<{ ok: boolean; card?: unknown; error?: string; held?: string }>
  sealed?: (id: string) => boolean
  session?: (op: any) => Promise<{ ok: boolean; session?: unknown; card?: unknown; error?: string }>
  record?: (id: string) => { file: string; text: string | null; reply?: string } | null
  canWrap?: (id: string) => string | null
  captureOpen?: (capture: string, session: string, on: boolean) => 'ok' | 'ended'
  /** spec 45 (Codex r4-2): a capture registration arrived - call the result once it is answered */
  captureSeen?: () => () => void
  tags?: (session: string) => number
  /** a session run's choice (spec 29b): by batch and its claim's generation */
  runAct?: (batch: string, gen: number, action: 'again' | 'background' | 'drop') => Promise<{ ok: boolean; error?: string }>
  /** push the queue to pages now (a switch changed what it shows) */
  refresh?: () => void
  /** what a run Marver spawns would be now (runs.ts `fallback`): the start sheet's Who works row - read by the owner's
   *  prefs GET only, as it reads transcripts */
  fallback?: () => import('./runs.ts').Fallback
  /** what the connectors did last (spec 29b): at boot, at a session's start, at a switch in the sheet */
  connectors?: import('./connectors.ts').ConnectorResult[]
} = {}
