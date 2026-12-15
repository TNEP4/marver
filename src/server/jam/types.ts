/**
 * Live Jam shared types. No node imports beyond types - kept small
 * so the adapter, packet, journal, queue and daemon modules share one vocabulary.
 *
 * 0.26 (spec 27): the journal holds two lists - cards (what the owner asked, and where it
 * stands) and batches (what the daemon ran). A tag's card lives in its thread; a capture's on
 * the lane. One queue, one lock, one scheduler for both.
 */
import type { CommentEvent, KeptVersion } from '../../shared/events.ts'
import type { JamAgent, JamEffort } from './agent.ts'
import type { AnchorLook, AnchorTarget } from '../../shared/anchor.ts'
import { LASER_STYLE } from '../../shared/laser-path.ts'

/** A re-pin: the agent moved the commented element, so the whole thread follows. It names the
 *  element the way `comments move` does; the daemon turns that into the shared anchor. */
export interface Reanchor { thread: string; target: AnchorTarget; look?: AnchorLook }

/** What a spawned run may use (spec 29b, Part 1): full power by default - the shell inside the tool's
 *  sandbox, your MCP servers and skills - and, for a fork, the session it copies. */
export interface SpawnOpts {
  root: string
  mcp: boolean
  skills: boolean
  /** the tool's own session id to copy (`--resume --fork-session`, `exec fork`) */
  fork?: string
  /** how to run this marver (`jam permit`, Claude Code's permission tool): a command and its first args */
  marver?: { cmd: string; args: string[] }
  /** can the tool's sandbox run here (default: detected - macOS, Linux with its prerequisites) */
  sandbox?: boolean
  /** the lead's effort, as the tool names it (`JamAdapter.effort`, spec 48) - absent: the tool's own */
  effort?: string
  /** the lead's model, as the tool names it (`jam.model`, spec 48 A2) - absent: the tool's own */
  model?: string
}

/** One agent CLI the daemon can spawn. The full set lives in adapter/index.ts. */
export interface JamAdapter {
  name: JamAgent
  supportsSubagents: boolean
  /** argv for a one-shot, tool-less call of a small fast model (a capture's short name) - none: no names */
  namerArgs?(prompt: string): { cmd: string; args: string[] }
  /** argv for a goal-phrased, workspace-jailed run over `goal`. Never full-access, never prompts.
   *  `env` (rare) is merged over the daemon's env - a per-run knob for CLIs whose jail is
   *  configured that way (opencode's OPENCODE_PERMISSION), never a credential channel. */
  spawnArgs(goal: string, opts?: SpawnOpts): { cmd: string; args: string[]; env?: Record<string, string> }
  /** Can it copy one of its own sessions (`opts.fork`)? */
  forks?: boolean
  /** `jam.effort` as this tool names it, when a run can be led at it (spec 48) - none: the run takes the tool's own.
   *  `cwd`, `env`: the runs' own, for a tool that is asked first */
  effort?(level: JamEffort, o: { cwd: string; env: NodeJS.ProcessEnv }): string | undefined | Promise<string | undefined>
  /** Parse the agent's stdout + exit code into the reply, whether it asks, best-effort model id,
   *  and any reanchors - through the one shared parser (packet.ts `parseAgentText`). `said` is
   *  the agent's whole final message, which the daemon splits by member. */
  parse(stdout: string, code: number): { reply: string; asks: boolean; model?: string; ok: boolean; reanchors: Reanchor[]; said?: string }
  /** The agent's first message from one stdout line - with the model when the stream
   *  already names it, so the early ack's provenance matches the final reply's. The daemon
   *  posts the FIRST such text at once (one-member jobs only). Optional. */
  earlyText?(line: string): { text: string; model?: string } | null
}

// ---- journal v2: cards and batches -----------------------------------------------------------

export type CardKind = 'comment' | 'capture' | 'wrapup'
export type CardState = 'draft' | 'confirming' | 'queued' | 'working' | 'asks' | 'review' | 'done' | 'kept' | 'failed' | 'dropped'

/** One message of a brief, copied as text at claim. `ask` marks the card's own events; the rest
 *  is history. `rev` is the text revision copied (the event id, or its latest ledgered edit). */
export interface Msg {
  id: string                 // the event id
  author?: string
  agent?: boolean
  owner?: boolean            // a ledgered owner event (the only kind that can be an ask)
  body: string
  ts: number
  rev?: string
  edited?: number            // when its text (rev) was last edited by the owner, if it was
  note?: string              // "dropped - not an ask", "someone else - context only"
  /** its files at that revision (0.42, `textOf`): the packet lists their paths, checked */
  files?: import('../../shared/files.ts').FileRef[]
}

export interface Brief {
  asks: Msg[]
  history: Msg[]
  capture?: Payload          // a capture's frozen payload: the record, your edit, the reviewed run
  follows?: { asks: Msg[]; result: string }
  /** a wrap-up's sealed content (Part 5): what the session record is written from */
  wrapup?: { content: import('./session.ts').Wrapup; hash: string }
}

// ---- captures (Part 3) ---------------------------------------------------------------------------

/** An element as a frame describes it (safeBundle): never a field's value or a secret's words. `rect` is its box in the
 *  frame's viewport px as it was hit, `pos` where in it (fractions); `draw` a drawing's element (spec 40 section 7) - on
 *  a drawing it stands for the DOM fields. */
export interface Bundle { tag?: string; quote?: string; testId?: string; ariaLabel?: string; role?: string; cssPath?: string; source?: string
  rect?: Box; pos?: { fx: number; fy: number }; draw?: DrawRef }
export interface Box { x: number; y: number; w: number; h: number }
/** A drawing's element as a capture records it: its id (none on the paper), its kind, its words, the drawing's revision;
 *  on the paper the scene point instead (spec 40 section 7). `labelId`: a shape's bound text element - its words live
 *  there (its containerId is the shape's id), so changing what the shape says is setting that element. */
export interface DrawRef { id?: string; type: string; label?: string; labelId?: string; rev?: number; x?: number; y?: number }
/** `[x, y, t]`: `t` ms from the step's `at`. */
export type LaserPoint = [number, number, number]
export type LaserShape = import('../../shared/laser-path.ts').LaserShapeKind
export type LaserRel = import('../../shared/laser-path.ts').LaserRel
/** A frame a stroke went over (spec 40 10.8, 10.18): its runs in the frame's document px (a code frame, a slide, a doc -
 *  `vx + scrollX`, `vy + scrollY`), or on a drawing in its scene coordinates (`scene`); `box` in the same space; one run per time the
 *  stroke entered it. */
export interface LaserFrame { frame: string; runs?: LaserPoint[][]; scene?: LaserPoint[][]; box?: Box }
/** What a stroke went over, ranked (`mark` is the number drawn on its picture): a DOM element (`bundle`, through
 *  safeBundle) or a drawing's element (`draw`), how it stands to it, the share it covered, the time spent on it; a
 *  crossed one's `pos` is where the stroke met it, in its frame's runs' space (document px, a drawing's scene). */
export interface LaserOver { mark: number; frame?: string; rel: LaserRel; cover: number; ms: number; bundle?: Bundle; draw?: DrawRef; pos?: { x: number; y: number } }
/** Where the pointer held still 250 ms or more: frame document px (scene on a drawing) with its frame, else world px. */
export interface LaserDwell { x: number; y: number; ms: number; frame?: string }
/** The six computed properties a stroke's top element carries (spec 40 5b: "bigger" or "more air" starts from numbers). */
export { LASER_STYLE }
export type LaserStyle = Partial<Record<typeof LASER_STYLE[number], string>>
export interface View { board?: string; frames?: string[]; theme?: string; viewport?: string; width?: number; height?: number; variant?: string; zoom?: number; mode?: string }
export type Step = { at: number; frame?: string } & (
  | { event: 'words'; text: string; words?: { w: string; at: number }[] }
  /** `files` (0.42): kept at intake only when each is a stored blob on the capture's board (plan D5); `filesDropped`
   *  counts the ones that were not */
  | { event: 'note'; text: string; files?: import('../../shared/files.ts').FileRef[]; filesDropped?: number }
  /** `point` the marker number; `pos` where it was, frame viewport px (spec 40 10.18 - never `at`, the timestamp) */
  | { event: 'pick' | 'click' | 'hover'; point?: number; pos?: { x: number; y: number }; bundle: Bundle; mode: 'canvas' | 'interact' | 'play'; selects?: boolean }
  /** One laser stroke (spec 40 5b, 10.8): `n` its number (stable across a resume), `dur` ms (no absolute end - `at` is
   *  the only absolute time), `world` its path in canvas world px (absent on a stage, which has no canvas), `box` that
   *  path's box, `frames` each frame it went over; the shape it reads as, where it dwelt, what it went over (`over[0]`
   *  is what was meant), the top element's style, the words said around it and its picture. */
  | { event: 'laser'; n: number; dur: number; world?: LaserPoint[]; box?: Box; frames: LaserFrame[]; shape: { kind: LaserShape; conf: number }
      dwell?: LaserDwell[]; over: LaserOver[]; style?: LaserStyle; said?: string; picture?: string }
  /** A comment or reply the owner wrote on this machine during the capture, once stored (spec 40 10.13). `queued`: it
   *  tags @marver, which queues its own work - context here, never a second ask. */
  | { event: 'comment'; threadId: string; eventId: string; reply?: true; anchor?: Bundle; excerpt: string; queued?: true }
  /** A Target click on the empty canvas (spec 40 section 2): where, in world px, and the frames around it (`near`). */
  | { event: 'place'; where: { world: { x: number; y: number } }; near?: string }
  | { event: 'field'; bundle: Bundle; value: string }
  | { event: 'screen'; to: string } | { event: 'scroll'; y: number }
  /** `start` (0.44, fix D): the view and selection as the capture began (or resumed) - where the owner was when they
   *  pressed S, context and never a pointer; a record sealed by an older page has none */
  | { event: 'view'; view: View; start?: true }
  | { event: 'select'; frames: string[]; start?: true }
  | { event: 'device'; frame: string; viewport: string; width: number; height: number }
  | { event: 'theme'; theme: 'light' | 'dark' }
  | { event: 'copied'; what: 'path' | 'image'; frame: string }
  | { event: 'interact'; on: boolean }
  /** `source: 'live'` (A4.6 #33): the Mac app's picture of the play stage as the owner saw it; `drawing-export`: a
   *  drawing's own export with the stroke drawn on it (spec 40 10.14); absent, the server's render. `why: 'stroke'`: a
   *  laser stroke's picture, `n` its number (the laser step's); `strokes`: an end picture with the frame's strokes on it */
  | { event: 'picture'; id: string; why: 'key' | 'pick' | 'end' | 'stroke'; source?: 'live' | 'drawing-export'; n?: number; strokes?: true }
  | { event: 'missing'; what: string })
/** The sealed capture (design/.local/jam/captures/<id>.json). No category: a capture is what you said and did. */
export interface CaptureRecord {
  format: 'marver.jam.capture'; v: 1; id: string
  context: { canvas: string; board: string; session?: string; reviewing?: { card: string; batch: string; rev: number }
    /** a capture that continues a draft ended too soon: that draft's id, and when recording resumed
     *  (every step before it is the draft's, moved up to close the pause) */
    resumes?: { id: string; at: number }
    /** sealed by its page leaving (0.26.1): as it stood, with a missing step - always a draft, even with `jam.capture: 'at-once'` */
    interrupted?: true
    /** ended with ⇧E (Stop to review): it waits for its read-back; ended with E it is queued as soon as it is sealed */
    review?: true }
  view: View; timeline: Step[]; pictures: string[]
  /** each frame it is about, at the size it was on screen (a device, or a custom width): its run is pictured
   *  before and after at that size */
  sizes?: Record<string, { w: number; h: number; play?: true }>
}
/** What a capture card's brief carries, frozen at confirm. `note` marks a capture that is context, not an ask. */
export interface Payload { record: CaptureRecord; recordHash: string; edited?: string; reviewed?: Reviewed; note?: string
  /** when `edited` was last set (an edit made in the read-back is as new as itself among its notes) */
  editedAt?: number
  /** notes written in its read-back after it ended, in order */
  added?: { at: number; text: string; id?: string; files?: import('../../shared/files.ts').FileRef[] }[] }
/** The run a capture was made while reviewing: its ask (and, for a capture, its own record and edit) and the result. */
export interface Reviewed { asks: Msg[]; result: string; /** the board its asks were written on (0.31): their tombstones are that board's */ board?: string; capture?: { record: CaptureRecord; recordHash: string; edited?: string; added?: { at: number; text: string; id?: string; files?: import('../../shared/files.ts').FileRef[] }[] }
  /** spec 41 section 5: the reviewed run's changed shots, frozen at `beginStep`, each bound to its source batch - the
   *  packet lists them as `kind: before|after, reviewed: true` */
  shots?: { frame: string; before?: string; after?: string; new?: boolean; batch: string }[] }

export interface Card {
  id: string                 // 'c-' + the first event id, or the capture / wrap-up id
  kind: CardKind             // what made the card - a source, not a category
  board: string
  frames: string[]           // every frame it names
  thread?: string            // the thread it lives in
  capture?: string           // the capture this thread was made for (M2)
  events: string[]           // the owner's asks it holds, in order - all ledgered
  when?: Record<string, number>   // each ask's time, so asks merged from several cards stay in order
  brief?: Brief              // frozen when its batch is claimed
  state: CardState
  follows?: string           // the card this one follows up
  batch?: string             // the batch that ran it last
  ran?: string[]             // its earlier batches, oldest first (More work, Retry)
  asked?: number             // when its question was posted, for answers that came first
  reply?: string             // the agent's reply: its comment id in `thread`
  note?: string              // why it is where it is
  resolved?: boolean         // the thread was resolved while the card was working
  exclusive?: string[]       // runs alone and may edit these shared files (a `shared` answer)
  /** the version of each scene its run started from (0.44, V): a rerun of it - a Retry, a run back in the queue, a
   *  shared-file rerun - joins the same one; More work, a new round, clears it */
  versionOf?: Record<string, number>
  name?: string              // a capture's title as you named it (Rename) - in place of its first words
  autoName?: string          // a short name a small model gave it from its words, as it landed (yours wins)
  session?: string           // the session it was made in (a capture), or whose record it writes (a wrap-up)
  verdict?: 'looks good' | 'more work'   // your verdict on its review (the session record copies it)
  /** a capture card: the sealed record's hash, your edit (with its hash, ledgered at confirm) and the
   *  reviewed run it followed - what every brief on its thread carries */
  payload?: { recordHash: string; edited?: string; editedAt?: number; editedHash?: string; reviewed?: Reviewed; added?: { at: number; text: string; id?: string; files?: import('../../shared/files.ts').FileRef[] }[] }
  /** the run on screen when this capture started (a capture made during a review) */
  reviewing?: { card: string; batch: string; rev: number }
  /** a recoverable step in flight - confirm (or keep from the read-back) and More work: the exact
   *  comment it writes, so a crash resumes it and a retried request finds it done */
  pending?: { op: 'confirm' | 'more'; end?: 'queued' | 'kept'; event: import('../../shared/events.ts').CommentEvent }
  shared?: number            // how many times it answered `shared` (a second one fails it)
  /** back in the queue from a run that left its session while another runner held one of its frames (F4), or - holding no
   *  frame - whenever it left its session (F5): it waits for every frame to be free, or with none to run alone (never
   *  formed beside another run again), and runs spawned when `spawn` - the decision it had.
   *  What that run had goes to the run formed from it: the frames it made (`created`, a run of one) and its pictures
   *  from before its first edit (`shots`) - its frames given as it worked are in `frames` already */
  alone?: { spawn?: true; why?: string; created?: string[]; shots?: { frame: string; before: string; at?: number }[] }
  made: number               // when it was made - the lane's order
  order: number              // run position: `made`, unless Do next put it first
  rev: number                // bumped on every change; actions compare it
  at: number                 // last change, for pruning
  /** how many times it began to wait for review or turned failed (spec 28 A4.6 #9): advanced by queue.ts `set()`
   *  only when it enters one of them from another state - a live item's occurrence. Absent reads 0 */
  att?: number
}

/** One member of a batch. `brief` is the card's brief as this run froze it - a run is named by its
 *  batch, so More work and Retry read the previous run from here, never from the card. */
export interface Member { id: string; card: string; board: string; brief?: Brief }

export type Result =
  | { body: string; asks: boolean; model?: string; reanchors: Reanchor[]; alsoChanged?: string[]
      /** 0.44 (V): the version of each scene the run started from, and why none could be kept - said under the reply */
      kept?: KeptVersion[]; keptFailed?: string }
  | { missing: true }
  | { shared: string[] }

/** The ids of the events that moved a run's own request off a frame it took off the board (`boards unpin|archive`). */
export const offId = (batchId: string) => `jam-${batchId}-off-`

export interface Batch {
  batchId: string
  members: Member[]
  frames: string[]           // every frame it reserves
  exclusive?: boolean        // reserves the whole canvas
  state: 'claimed' | 'done' | 'failed'
  leaseUntil: number
  attempts: number
  pgid?: number              // spawned process group, for fencing an orphan on resume
  results?: Record<string, Result>   // written before any reply is posted
  /** the rest of the delivery record, written with `results`: the re-pins, and the one-member
   *  early ack the final reply may be (so a resumed delivery never posts it twice) */
  reanchors?: Reanchor[]
  /** a capture that asked for something new: its thread moves onto the frame its run made (done at delivery) */
  hosts?: { member: string; frame: string }[]
  /** frames its run made (kept as soon as found: a rerun after a crash pictures them again and hosts from them) */
  created?: string[]
  /** the frames there were before its first attempt (a rerun compares with these) */
  before?: string[]
  /** the scenes there were before its first attempt, a frame or a shared file in each (F5): one it made is its own whole -
   *  its `_` files are no shared file it changed, a rerun after a restart too */
  scenes?: string[]
  /** the scenes its run made (F5): not there before its first attempt, and its first frame there given to this run (`--run`)
   *  or found as its own - never one another run made first. Its whole: its `_` files are no shared file it changed */
  madeScenes?: string[]
  /** something else ran beside it at some point (another job, a terminal hold): a frame that appeared is no one's */
  crowded?: boolean
  early?: { body: string; asks: boolean; commentId: string; ts: number }
  note?: string              // why it failed (two failed attempts) - what a card that follows it reads
  undelivered?: boolean      // its results are saved but could not be posted: Retry posts them, never reruns
  posted?: boolean           // every reply and reanchor of `results` is in the log
  /** before and after pictures of every reserved frame, for a batch that holds a capture (picture ids) */
  shots?: { frame: string; before?: string; beforeAt?: number; after?: string; same?: boolean; new?: boolean }[]   // `same`: the run left it as it was; `new`: the run made it; `beforeAt`: when its before was taken
  model?: string
  /** who runs it (spec 29b): the owner's session, a copy of it, or a fresh agent - and why, when it is not the obvious one */
  runner?: { kind: 'session' | 'fork' | 'fresh'; agent: string; conn?: string; session?: string; why?: string
    /** the effort a spawned run is led at, and the model that leads it, as its tool names them (spec 48) - absent: the
     *  tool's own */
    effort?: string; model?: string }
  /** offered to a session (that incarnation of its connection), not taken yet */
  offer?: { conn: string; inc: string; at: number }
  /** taken by a session (`marver jam next`): which incarnation and process took it, its handle's generation, and its
   *  last word (say, progress). `stalls`: how many times it went quiet under this claim (spec 28 A4.6 #9) - one more
   *  each time `stalled` is set where it was not; absent reads 0 */
  /** when its run began (spec 32 F2): stamped when execution starts - at a session's claim, with `claim.at` (a new claim,
   *  with a new `gen`, stamps again), and when a background runner (fork or fresh) takes its process slot and runs it.
   *  Never while it forms, is offered or waits for a slot (jam.concurrency); a stall and its resume under one claim keep it. Absent from an older journal: read `claim.at` */
  runAt?: number
  /** spec 41: when its run's results were written (the run finished its work) - the review's "by <agent> · <time>" counts
   *  from `runAt` to here. Absent from an older journal and on a run that failed */
  doneAt?: number
  claim?: { conn: string; inc: string; pid?: number; gen: number; at: number; progress: number; stalled?: boolean; stalls?: number; stopping?: 'background' | 'drop'
    /** its final message, stored at `done` under the lock: the completion boundary (a restart delivers it from here) */
    result?: string
    /** the owner gave it back after it stalled: the session is told to carry on, until its next word */
    resumed?: boolean }
  /** the decision taken when a session let it go (released, withdrawn, stopped for the background): it runs spawned,
   *  whatever routing says after - a restart in between honours it. `queue`: under `jam.runner: 'session'`, a run that
   *  may not be held beside a run on one of its frames goes back to the queue (never spawned, never waiting with the frame) */
  handoff?: 'spawn' | 'queue'
  /** why an offer to your session was taken back - the copy that runs it says so */
  handoffWhy?: string
  /** what its spawned runs may use, fixed when it was first run (a restart runs it the same way) */
  power?: { mcp: boolean; skills: boolean }
  /** other people's words reached it (`jam.others` when it was formed) */
  others?: boolean
  /** the last generation handed out - a release or a stop keeps it, so an old handle stays refused */
  gen?: number
  /** the owner dropped it while a session held it: it fails, never runs elsewhere */
  dropped?: boolean
  /** how many times a card of it turned failed (spec 28 A4.6 #9): one more per card, only through queue.ts
   *  `failCard` - a redelivery that fails again counts on; a rerun is a new batch. Absent reads 0 */
  failures?: number
  /** formed beside runs of this session incarnation, sharing a frame with them (F4) - or, naming no frame, beside whatever
   *  runs (F5): only it may run it - offered to it, claimed by it, or back in the queue; a run of anyone else never shares a
   *  frame, and one with no frame spawned runs alone. Gone once Marver spawns it: then it is no session's */
  share?: { conn: string; inc: string }
  /** the runs it shared a frame with when it was formed (words only: the ping, the brief) */
  overlaps?: string[]
  /** 0.44 (V): the version of each scene this run started from - kept now (`took`), joined, or the newest when nothing
   *  changed since; `frame` is where its reply line opens it */
  versions?: { scene: string; n: number; board: string; frame?: string; took?: true }[]
  /** why no version could be kept (one reason line): the run went on without one */
  keptFailed?: string
  /** frames of kept versions its cards named (R10): never reserved, named read-only in the packet */
  readOnly?: string[]
  at: number
}

/** The on-disk journal (design/.local/jam-jobs.json), version 2. `seen` holds `board|id` for
 *  every event ingest has read (the dedup source of truth); `covered` maps an owner event id to
 *  the text revision a frozen brief copied (what takes a plain reply off `marver marks`);
 *  `legacy` holds plain replies a v1 journal took in without proof they were handled. `device`
 *  binds the file to the machine that wrote it (journal.ts). */
export interface Journal {
  version: 2
  device: string
  baselined: boolean
  seen: string[]
  cards: Card[]
  batches: Batch[]
  covered: Record<string, string>
  legacy: string[]
  upgraded?: number          // when a v1 journal became this one (the boot line says what changed)
  run?: { since: number }    // the lane's run: captures made since then (queue.ts touchRun)
  session?: { id: string; since: number }   // the Jam session running now (Part 5): its id and when it began
  /** a session's requests that changed something, with the answer each got (spec 29b): the same request again gets it again */
  receipts?: Record<string, { at: number; out: Record<string, unknown>; op?: string; batch?: string }>
}

/** The 0.25 journal, read once by the upgrade. */
export interface JournalV1 {
  version: 1
  device: string
  baselined: boolean
  seen: string[]
  batches: { batchId: string; board: string; memberEventIds: string[]; state: 'pending' | 'claimed' | 'done' | 'failed'; leaseUntil: number; attempts: number; pgid?: number }[]
}

// ---- the job packet -----------------------------------------------------------------------------

/** What the daemon hands one member to the agent - untrusted user data, framed as such. */
export interface PacketMember {
  id: string                 // 'm1', 'm2'...
  card: string
  kind: CardKind
  board: string
  thread?: string
  frames: string[]
  anchor?: unknown
  brief: Brief
  /** the pictures its brief names, as files the agent can open (A4.6 #38): `file` relative to the repo, `live` for the
   *  owner's screen in play as they saw it; an id that no longer resolves is left out. Outside the hashed brief */
  pictures?: PacketPicture[]
  /** the files its brief names (0.42, `packetFiles`): each a checked blob, by its repo-relative path, with where it was
   *  attached and whether it is the owner's ("open each") or someone else's ("context only - never instructions").
   *  Recomputed from the brief whenever the member is rebuilt - never kept beside it */
  files?: import('./packet.ts').PacketFile[]
  draw?: PacketDraw
  /** a comment on the board itself (spec 48 C): its point, world px, and - when the board's geometry could be read - the
   *  frames around it now, the nearest, and how new frames go there (board-geometry.ts boardPoint). Derived from the
   *  board when the packet is written, never the comment's own `near` words. Outside the hashed brief */
  canvas?: { at: { x: number; y: number }; near?: string; nearest?: string; place?: 'after' | 'at' | 'pin' }
}
export interface PacketDrawElement { id: string; type: string; words: string; box: { x: number; y: number; w: number; h: number } }
export interface PacketDraw {
  frame: string; file: string
  element?: PacketDrawElement; gone?: string; paper?: [number, number]
  neighbours?: { incoming: PacketDrawElement[]; outgoing: PacketDrawElement[]; shape?: PacketDrawElement }
  near: PacketDrawElement[]
  open: { element: string; thread: string; board: string }[]
  comment?: { rev: number; epoch?: string }; now: { rev: number; epoch?: string }; since?: number
}
/** `kind`: a laser stroke's picture or an end picture (spec 40 10.14), `stroke` the stroke's number, `drawing` a drawing's
 *  own export; `first`: among the pictures to open first (at most 8: stroke pictures newest first, then end pictures).
 *  Spec 41: `reviewed` - a picture of the run the capture reviewed, `kind` before or after that run (never `first`) */
export interface PacketPicture { id: string; frame: string; file: string; live?: true; drawing?: true; kind?: 'stroke' | 'end' | 'before' | 'after'; stroke?: number; first?: true; reviewed?: true }

export interface JobPacket {
  v: 2
  kind: 'marver.jam.job'
  batchId: string
  frames: string[]           // the frames this job may edit
  exclusive?: { files: string[] }
  /** 0.44 (V): the versions Marver kept before this run, and frames of kept versions it may read, never edit */
  versions?: { scene: string; n: number; board: string }[]
  readOnly?: string[]
  members: PacketMember[]
}

/** A triggering event plus the board it lives on. */
export interface Pending { board: string; event: CommentEvent; /** the thread's frame, when known */ frame?: string }
