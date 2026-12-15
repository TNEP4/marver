/**
 * Agent drive (spec 47): what an agent may ask an OPEN canvas to do, the same JSON over three doors - postMessage (a page
 * that embeds the canvas), HTTP on the dev server, and `npx marver drive`. Types, the step table and the one validator.
 * No imports: the server, the CLI and the shell read it as it is. The types are frozen.
 */

export const DRIVE_V = 1
export const STEPS_MAX = 12
export const TIMEOUT_MAX = 12_000
export const ELEMENTS_MAX = 60
/** An element's name, or one of several with that name (from 1). */
export type El = string | { name: string; nth: number }

export type Step =
  | { do: 'open'; board?: string; scene?: string; frame?: string; node?: string }
  | { do: 'zoom'; to: 'all' | 'selection' | number }
  | { do: 'zoom'; on: El; frame?: string; node?: string }
  | { do: 'pan'; x?: number; y?: number }
  | { do: 'play'; frame?: string; board?: string; as?: PlayAs; device?: string; theme?: string }
  | { do: 'next' } | { do: 'back' } | { do: 'exit' }
  | { do: 'go'; n: number } | { do: 'go'; label: string } | { do: 'go'; frame: string }
  | { do: 'prepare'; frame: string }
  | { do: 'scroll'; to: El | 'top' | 'bottom'; align?: Align }
  | { do: 'scroll'; by: number; in?: El }
  | { do: 'click'; on: El }
  | { do: 'type'; on: El; text: string; enter?: boolean }
  | { do: 'spotlight'; on: El; frame?: string; node?: string } | { do: 'spotlight'; off: true }
  | { do: 'ui'; all?: boolean; sidebar?: boolean; toolbar?: boolean; pins?: boolean; notes?: boolean; folders?: boolean }
  | { do: 'reset' }
  | { do: 'state' }
  | { do: 'elements'; frame?: string; node?: string; find?: string }

export type PlayAs = 'slides' | 'prototype' | 'focus'
/** spec 48 Part F: where `scroll {to}` puts it - the smallest move that shows it whole, its middle in the middle, or its
 *  top at the top */
export type Align = 'nearest' | 'center' | 'top'
export type StepName = Step['do']
/** read: alone in its command, changes and supersedes nothing (`prepare` too, beside others). hands: acts inside a frame. */
export const STEPS: Record<StepName, 'move' | 'ui' | 'read' | 'hands' | 'prepare'> = {
  open: 'move', zoom: 'move', pan: 'move', play: 'move', next: 'move', back: 'move', go: 'move', exit: 'move', scroll: 'move',
  spotlight: 'ui', ui: 'ui', reset: 'move', click: 'hands', type: 'hands', prepare: 'prepare', state: 'read', elements: 'read',
}
export const STEP_NAMES = Object.keys(STEPS) as StepName[]

export interface Command {
  marver: 'drive'; v: 1; id: string; steps: Step[]
  if?: { page: string; place?: number; input?: number }
  motion?: 'none'
  timeout?: number
  /** spec 48: a command that leaves a slide or screen playing answers once its entrances are over too (`settled`) */
  settle?: true
}

/** `esc`: their Escape, while an agent's `ui` hides something or in play - they want out */
export type Input = 'press' | 'key' | 'wheel' | 'go' | 'esc'
export type Code = 'bad' | 'unknown-step' | 'missing' | 'several' | 'held' | 'moved' | 'interrupted' | 'superseded' | 'not-here'
  | 'no-hands' | 'locked' | 'failed' | 'stopped' | 'timeout' | 'no-page' | 'which-page'
/** A choice the refusal offers: sent back as it is, it is not ambiguous. */
export interface Option { name: string; nth?: number; node?: string; text?: string }
export interface DriveError { code: Code; message: string; step?: number; options?: Option[]; input?: Input }

export interface NodeRef { node: string; frame: string }
export interface UiState { all: boolean; sidebar: boolean; toolbar: boolean; pins: boolean; notes: boolean; folders: boolean | 'some' }
export interface DriveState {
  page: string; place: number; input: number
  board: string
  mode: 'canvas' | 'slides' | 'prototype' | 'focus' | 'drawing'
  frame: string | null; title: string | null
  slide: { n: number; of: number; label: string } | null
  selected: NodeRef[]; visible: NodeRef[]
  zoom: number; spotlight: string | null
  /** the play device in use - a viewport's name, `fill` (the full window) or `slide` (a deck's fitted stage); null on the canvas */
  device: string | null
  /** spec 48 Part F: what the viewer sees of what plays - its main scroller's visible size, where it is scrolled to and its
   *  whole height (px); null on the canvas */
  view: { w: number; h: number; top: number; height: number } | null
  ui: UiState
  over: string | null
  held: 'words' | 'capture' | null
  hand: number | null
}
/** `nth`: which of several with this name, as `{name, nth}` takes it. `seen` (spec 48 Part F): all of it in view, some,
 *  or none; `box` where it is, in px from the view's top left (`onScreen` is `seen !== 'out'`). A picture with no words
 *  of its own is `figure <n>`, by `figure`. */
export interface DriveElement { name: string; nth?: number; by: 'part' | 'testid' | 'label' | 'figure' | 'words'; role: string; text: string; onScreen: boolean
  seen: 'full' | 'part' | 'out'; box: { x: number; y: number; w: number; h: number } }

export type Answer =
  | { marver: 'answer'; v: 1; id: string; ok: true; done: number; ms: number; visible: boolean; state: DriveState; edge?: true; elements?: DriveElement[]
      /** a command of `prepare` alone: the frame is loaded, or could not be (nothing moved) */
      warm?: boolean
      /** `settle` asked, and its last step left a frame playing in a page the person sees: true once the frame's finite
       *  entrances (its view transition, its CSS and Web Animations) are over; false when they still ran at the cap. A
       *  script's own motion and an endless animation are not seen */
      settled?: boolean }
  | { marver: 'answer'; v: 1; id: string; ok: false; done: number; ms: number; state?: DriveState; error: DriveError }

/** The embedding page's side (postMessage). */
export type ToParent =
  | { marver: 'ready'; v: 1; version: string; steps: StepName[]; events: string[]; hands: boolean; state: DriveState
      /** spec 48: this canvas reads `settle` (an older one drops it: no `settled` in its answers) */
      settle: true
      /** spec 48 Part E: hidden by its page (`display: none` on the iframe), it sleeps as a tab in the background does -
       *  `visibility` says it - and wakes as it was once displayed again */
      sleeps: true }
  | { marver: 'refused'; v: 1; why: 'origin' }
  | { marver: 'hand'; v: 1; kind: Input; state: DriveState }
  /** the page is about to load again (Vite's full reload): best effort, a reload by hand says nothing */
  | { marver: 'reloading'; v: 1 }
  /** what `visible` in an answer says, changed by itself */
  | { marver: 'visibility'; v: 1; visible: boolean; state: DriveState }
  /** the person brought back what an agent hid */
  | { marver: 'ui'; v: 1; by: 'person'; state: DriveState }
  /** what holds every move (`state.held`), changed */
  | { marver: 'held'; v: 1; held: DriveState['held']; state: DriveState }
  | Answer
/** What this canvas may send its embedding page: a page tests `ready.events.includes('visibility')`, never the version. */
export const EVENTS: ToParent['marver'][] = ['ready', 'refused', 'answer', 'hand', 'reloading', 'visibility', 'ui', 'held']

/** An open canvas page, as the server knows it. `#<id>` or a label picks one. */
export interface PageInfo { id: string; label: string; visible: boolean }

/** A slide's label: the number its file name starts with ("06b-answer" is "6b"), else its place in the deck. */
export const slideLabel = (frame: string, n: number): string => {
  const m = /^0*(\d+[a-z]?)(?:[-_.]|$)/i.exec(frame.slice(frame.lastIndexOf('/') + 1))
  return m ? m[1]!.toLowerCase() : String(n)
}

// ---- the one validator -----------------------------------------------------------------------

/** How long a command may take: its own `timeout`, else the most. */
export const timeoutOf = (c: Pick<Command, 'timeout'>): number => c.timeout ?? TIMEOUT_MAX

/** An answer that says no before, or instead of, the page's. */
export const refusal = (id: string, error: DriveError, ms = 0): Answer => ({ marver: 'answer', v: 1, id, ok: false, done: 0, ms, error })

export type Checked = { ok: true; command: Command } | { ok: false; error: DriveError; id?: string }

/** Anything off its shape; `checkCommand` alone catches it, and adds the step. */
class Bad extends Error {
  code: Code
  constructor(message: string, code: Code = 'bad') { super(message); this.code = code }
}
const bad = (message: string): never => { throw new Bad(message) }

type Raw = Record<string, unknown>
const isObject = (v: unknown): v is Raw => !!v && typeof v === 'object' && !Array.isArray(v)
// what a name may not hold: control characters, which no board, frame or label has
const CONTROL = /[\u0000-\u001f\u007f]/

/** A field's readers: undefined when it is absent, its value when it is right, else `Bad`. */
const name = (r: Raw, k: string): string | undefined => {
  const v = r[k]
  if (v === undefined) return undefined
  return typeof v === 'string' && v.trim() && v.length <= 200 && !CONTROL.test(v) ? v : bad(`"${k}" takes a name: text, 1 to 200 characters`)
}
const bool = (r: Raw, k: string): boolean | undefined => {
  const v = r[k]
  return v === undefined || typeof v === 'boolean' ? v : bad(`"${k}" takes true or false`)
}
const number = (r: Raw, k: string, min: number, max: number): number | undefined => {
  const v = r[k]
  if (v === undefined) return undefined
  return typeof v === 'number' && v >= min && v <= max ? v : bad(`"${k}" takes a number from ${min} to ${max}`)
}
const whole = (r: Raw, k: string, min: number): number | undefined => {
  const v = r[k]
  return v === undefined || (Number.isSafeInteger(v) && (v as number) >= min) ? v as number | undefined : bad(`"${k}" takes a whole number from ${min}`)
}
const element = (r: Raw, k: string): El | undefined => {
  const v = r[k]
  if (!isObject(v)) return name(r, k)
  const n = name(v, 'name'), nth = whole(v, 'nth', 1)
  return n !== undefined && nth !== undefined ? { name: n, nth } : bad(`"${k}" takes a name, or {name, nth} with nth from 1`)
}

/** The fields given, without the absent ones: two commands that mean the same compare the same. */
const given = <T extends object>(o: T): T => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)) as T
/** Exactly one of these fields - the step reads it, and never guesses between two. */
const oneOf = (r: Raw, ...keys: string[]): string => {
  const has = keys.filter((k) => r[k] !== undefined)
  return has.length === 1 ? has[0]! : bad(`takes one of ${keys.map((k) => `"${k}"`).join(', ')}${has.length ? ', not several' : ''}`)
}
const someOf = <T extends object>(o: T): T => {
  const g = given(o)
  return Object.keys(g).length ? g : bad(`takes at least one of ${Object.keys(o).map((k) => `"${k}"`).join(', ')}`)
}

const AS: readonly PlayAs[] = ['slides', 'prototype', 'focus']
const ALIGN: readonly Align[] = ['nearest', 'center', 'top']
/** spec 48 Part F: a scroll `by` is in screens - a number like 25 is a percent misread, refused in plain words */
const SCREENS = 3
export const BY_SCREENS = '"by" is in screens: 0.25 is a quarter screen down, -1 a screen up'
/** the text `type` puts in a field, at most; and a distance, in views or screens */
export const TEXT_MAX = 10_000
const FAR = 100

/** Each step's fields, read one by one: what is not named here is dropped, what is wrong is said. */
const READ: { [K in StepName]: (r: Raw) => Omit<Extract<Step, { do: K }>, 'do'> } = {
  open: (r) => someOf({ board: name(r, 'board'), scene: name(r, 'scene'), frame: name(r, 'frame'), node: name(r, 'node') }),
  zoom: (r) => {
    if (oneOf(r, 'to', 'on') === 'on') return given({ on: element(r, 'on')!, frame: name(r, 'frame'), node: name(r, 'node') })
    if (r.to === 'all' || r.to === 'selection') return { to: r.to }
    return typeof r.to === 'number' ? { to: number(r, 'to', 0.1, 4)! } : bad('"to" takes "all", "selection" or a number from 0.1 to 4 - an element goes in "on"')
  },
  pan: (r) => someOf({ x: number(r, 'x', -FAR, FAR), y: number(r, 'y', -FAR, FAR) }),
  play: (r) => {
    if (r.as !== undefined && !AS.includes(r.as as PlayAs)) bad(`"as" takes ${AS.join(', ')}`)
    return given({ frame: name(r, 'frame'), board: name(r, 'board'), as: r.as as PlayAs | undefined, device: name(r, 'device'), theme: name(r, 'theme') })
  },
  next: () => ({}), back: () => ({}), exit: () => ({}), reset: () => ({}), state: () => ({}),
  go: (r) => {
    const by = oneOf(r, 'n', 'label', 'frame')
    return by === 'n' ? { n: whole(r, 'n', 1)! } : by === 'label' ? { label: name(r, 'label')! } : { frame: name(r, 'frame')! }
  },
  prepare: (r) => ({ frame: name(r, 'frame') ?? bad('needs "frame"') }),
  scroll: (r) => {
    if (oneOf(r, 'to', 'by') === 'to') {
      if (r.align !== undefined && !ALIGN.includes(r.align as Align)) bad(`"align" takes ${ALIGN.join(', ')}`)
      return given({ to: element(r, 'to')!, align: r.align as Align | undefined })
    }
    if (typeof r.by !== 'number' || !(Math.abs(r.by) <= SCREENS)) bad(BY_SCREENS)
    return given({ by: r.by as number, in: element(r, 'in') })
  },
  click: (r) => ({ on: element(r, 'on') ?? bad('needs "on": the element') }),
  type: (r) => {
    const on = element(r, 'on') ?? bad('needs "on": the field')
    if (typeof r.text !== 'string' || r.text.length > TEXT_MAX) bad(`"text" takes text, ${TEXT_MAX} characters at most`)
    return given({ on, text: r.text as string, enter: bool(r, 'enter') })
  },
  spotlight: (r) => {
    if (oneOf(r, 'on', 'off') === 'on') return given({ on: element(r, 'on')!, frame: name(r, 'frame'), node: name(r, 'node') })
    return r.off === true ? { off: true } : bad('"off" takes true')
  },
  ui: (r) => someOf({ all: bool(r, 'all'), sidebar: bool(r, 'sidebar'), toolbar: bool(r, 'toolbar'), pins: bool(r, 'pins'), notes: bool(r, 'notes'), folders: bool(r, 'folders') }),
  elements: (r) => given({ frame: name(r, 'frame'), node: name(r, 'node'), find: name(r, 'find') }),
}

function readStep(raw: unknown): Step {
  if (!isObject(raw) || typeof raw.do !== 'string') return bad('a step is {do: "<name>", ...}')
  if (!Object.hasOwn(STEPS, raw.do)) throw new Bad(`no step "${raw.do.slice(0, 40)}" - the steps: ${STEP_NAMES.join(', ')}`, 'unknown-step')
  const which = raw.do as StepName
  try { return { do: which, ...READ[which](raw) } as Step } catch (e) { throw e instanceof Bad ? new Bad(`${which}: ${e.message}`) : e }
}

function readIf(v: unknown): Command['if'] {
  if (v === undefined) return undefined
  if (!isObject(v)) return bad('"if" takes {page, place?, input?}')
  return given({ page: name(v, 'page') ?? bad('"if" needs "page"'), place: whole(v, 'place', 0), input: whole(v, 'input', 0) })
}

/**
 * A command off any door (pure): its whole shape is checked before anything moves. Unknown fields are dropped, so the
 * command given back holds only what this version reads; the first thing wrong is the answer, with its step.
 */
export function checkCommand(raw: unknown): Checked {
  let id: string | undefined, step: number | undefined
  try {
    if (!isObject(raw)) return bad('a command is {marver: "drive", v: 1, id, steps}')
    id = typeof raw.id === 'string' ? raw.id.slice(0, 200) : undefined
    if (raw.marver !== 'drive' || raw.v !== DRIVE_V) return bad(`a command starts with marver: "drive", v: ${DRIVE_V}`)
    name(raw, 'id') ?? bad('needs "id": a new one for each command')
    if (raw.motion !== undefined && raw.motion !== 'none') return bad('"motion" takes "none", or nothing')
    if (raw.settle !== undefined && raw.settle !== true) return bad('"settle" takes true, or nothing')
    const cond = readIf(raw.if), timeout = number(raw, 'timeout', 100, TIMEOUT_MAX)
    if (!Array.isArray(raw.steps) || !raw.steps.length || raw.steps.length > STEPS_MAX) return bad(`"steps" takes a list of 1 to ${STEPS_MAX} steps`)
    const steps = raw.steps.map((s, i) => { step = i; return readStep(s) })
    step = steps.findIndex((s) => STEPS[s.do] === 'read')
    if (step >= 0 && steps.length > 1) return bad(`${steps[step]!.do}: a read goes alone in its command`)
    return { ok: true, command: given({ marver: 'drive', v: DRIVE_V, id: id!, steps, if: cond, motion: raw.motion as 'none' | undefined, timeout, settle: raw.settle as true | undefined }) }
  } catch (e) {
    if (!(e instanceof Bad)) throw e
    return { ok: false, error: given({ code: e.code, message: e.message, step: step === -1 ? undefined : step }), ...(id !== undefined ? { id } : {}) }
  }
}
