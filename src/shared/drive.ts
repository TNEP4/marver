/**
 * Agent drive (spec 47): what an agent may ask an OPEN canvas to do, the same JSON over three doors - postMessage (a page
 * that embeds the canvas), HTTP on the dev server, and `npx marver drive`. Types, the step table and the one validator.
 * No imports: the server, the CLI and the shell read it as it is. Owner: package 1 (`checkCommand`); the types are frozen.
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
  | { do: 'scroll'; to: El | 'top' | 'bottom' }
  | { do: 'scroll'; by: number; in?: El }
  | { do: 'click'; on: El }
  | { do: 'type'; on: El; text: string; enter?: boolean }
  | { do: 'spotlight'; on: El; frame?: string; node?: string } | { do: 'spotlight'; off: true }
  | { do: 'ui'; all?: boolean; sidebar?: boolean; toolbar?: boolean; pins?: boolean; notes?: boolean; folders?: boolean }
  | { do: 'reset' }
  | { do: 'state' }
  | { do: 'elements'; frame?: string; node?: string; find?: string }

export type PlayAs = 'slides' | 'prototype' | 'focus'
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
}

export type Input = 'press' | 'key' | 'wheel' | 'go'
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
  ui: UiState
  over: string | null
  held: 'words' | 'capture' | null
  hand: number | null
}
export interface DriveElement { name: string; by: 'part' | 'testid' | 'label' | 'words'; role: string; text: string; onScreen: boolean }

export type Answer =
  | { marver: 'answer'; v: 1; id: string; ok: true; done: number; ms: number; visible: boolean; state: DriveState; edge?: true; elements?: DriveElement[] }
  | { marver: 'answer'; v: 1; id: string; ok: false; done: number; ms: number; state?: DriveState; error: DriveError }

/** The embedding page's side (postMessage). */
export type ToParent =
  | { marver: 'ready'; v: 1; version: string; steps: StepName[]; hands: boolean; state: DriveState }
  | { marver: 'refused'; v: 1; why: 'origin' }
  | { marver: 'hand'; v: 1; kind: Input; state: DriveState }
  | Answer

/** An open canvas page, as the server knows it. `#<id>` or a label picks one. */
export interface PageInfo { id: string; label: string; visible: boolean }

/** A slide's label: the number its file name starts with ("06b-answer" is "6b"), else its place in the deck. */
export const slideLabel = (frame: string, n: number): string => {
  const m = /^0*(\d+[a-z]?)(?:[-_.]|$)/i.exec(frame.slice(frame.lastIndexOf('/') + 1))
  return m ? m[1]!.toLowerCase() : String(n)
}
