/**
 * Agent drive (spec 47): what the packages promise each other inside the shell. Types only - frozen before the build.
 *
 *  - package 2 (Play.tsx, the stage) gives `PlayOps` as `playOps`: every way to move play, each cancellable.
 *  - package 3 gives `drive/elements.ts` (`ElementOps`), `drive/spotlight.ts` (`Spotlight`), the camera's `fitRect`
 *    (canvas/ctl.ts) and the UI mask (`ui-mask.ts`, `UiOps`).
 *  - package 4 (`drive/run.ts`, `drive/doors.ts`) runs commands with them and owns admission, order and answers.
 */
import type { Align, Code, DriveElement, DriveState, El, Option, PlayAs, UiState } from '../../../shared/drive.ts'

/** `detail`: the frame's own words for it (an error it threw) - told to the dev token's holder alone, since they may hold
 *  what the person typed */
export type Fail = { ok: false; code: Code; message: string; options?: Option[]; detail?: string }
export type Done<T = object> = ({ ok: true } & T) | Fail

/** Carried by every effect of a command. `alive()` is read right before each visible effect; false: do nothing more. */
export interface Ctx {
  alive: () => boolean
  /** no flight, no transition, no entrance */
  still: boolean
  /** aborts when the command ends for any reason: call off a posted swap, a pending import, a timer */
  signal: AbortSignal
  /** the command's absolute deadline (`Date.now()` ms): checked where the effect happens - in the stage's own commit too -
   *  so a renderer that slept through the deadline commits nothing when it wakes, whatever timer has not fired yet */
  by?: number
}

/** The stage the person sees now - never a candidate. `boot`, `seq`, `at` are its own record (`__mvStage`). */
export interface Surface { iframe: HTMLIFrameElement; win: Window; doc: Document; at: string; boot: string; seq: number }

/** A navigation an agent's press started in the stage (opaque). */
export type Went = { readonly went: unknown }

export interface PlayOps {
  surface(): Surface | null
  /** the frozen deck or the prototype's order, and where the surface is in it (0-based, -1: not in it) */
  list(): { frames: string[]; i: number } | null
  /** From any state. The open stage swaps when it plays that board that way; else a candidate replaces it, or the canvas,
   *  in one commit - with `board` (the open one by default), so never switch board first. `beforeReveal` runs on a candidate at its final size, before it is seen (the spotlight). Resolves once
   *  the surface shows the frame: committed, its on-screen images decoded (300 ms at most), two frames painted if visible. */
  enter(o: { board?: string; frame?: string; as?: PlayAs; device?: string; theme?: string; beforeReveal?: (s: Surface) => void }, ctx: Ctx): Promise<Done<{ surface: Surface }>>
  /** as the arrows: `edge` when there was nowhere to go */
  step(dir: 1 | -1, ctx: Ctx): Promise<Done<{ surface: Surface; edge?: true }>>
  /** false where there is no way out (a locked board). `fit`: back at the frame it ended on, as Esc does */
  leave(o: { fit: boolean }, ctx: Ctx): Promise<Done>
  /** Runs one dispatch of an agent's press inside the stage - a click, an Enter, a form sent - and gives the navigation that
   *  very dispatch started, or null. That navigation commits before `ctx.by`, or never. Nothing else is ever taken for it:
   *  not a person's link, clicked a moment before or after. */
  press(ctx: Ctx, dispatch: () => void): Went | null
  /** That navigation: resolves once its frame is on screen, or with its error. If the ctx ends first it alone is called
   *  off: the old frame stays. */
  followed(went: Went, ctx: Ctx): Promise<Done<{ surface: Surface }>>
  /** imports a frame's modules ahead - in the open stage, or a stage parked at it when nothing plays; never throws, shows
   *  nothing. True once it is warm; false at once when it cannot be (unknown, the canvas not up, a stage loading for
   *  something else) */
  prepare(frame: string, as?: PlayAs): Promise<boolean>
}

export interface ElementOps {
  /** `hands`: labels and better only, and it must be enabled. One match, or why not (already redacted) */
  find(doc: Document, el: El, o?: { hands?: boolean }): Done<{ el: Element; name: string }>
  list(doc: Document, find?: string): DriveElement[]
  /** is the person able to see it now: laid out, not transparent, inside the viewport and its scrollers */
  seen(el: Element): boolean
  /** resolves when it is seen (entrances done) or the signal aborts */
  untilSeen(el: Element, ctx: Ctx): Promise<boolean>
  /** spec 48 `settle`: true once a playing frame's document is still - its view transition over, its entrances armed (a
   *  deck's `data-sl-entered`), no finite animation running in it for a moment; `ctx.still` finishes them at once. False
   *  at `by` (Date.now), when `same()` no longer holds (another showing, a page nobody sees), or the command ended */
  untilStill(doc: Document, ctx: Ctx, o: { by: number; same: () => boolean }): Promise<boolean>
  /** Fails when nothing can move toward what was asked; `edge`: already at that end */
  scroll(doc: Document, o: { to: Element | 'top' | 'bottom'; align?: Align } | { by: number; in?: Element }, ctx: Ctx): Promise<Done<{ edge?: true }>>
  /** spec 48 Part F: what the viewer sees of the frame - its main scroller */
  view(doc: Document): NonNullable<DriveState['view']>
  /** Where a press on it lands (frame px) - the one point the shell's own hit-test and the press itself use; null: covered */
  pointOf(el: Element, act: 'click' | 'type'): { x: number; y: number } | null
  /** `at`: the point `pointOf` gave - pressed there, and nowhere else. `dispatch`: wraps each event that may act (the
   *  press, the Enter, a form sent), so the caller knows what that very event started */
  click(el: Element, ctx: Ctx, at?: { x: number; y: number }, dispatch?: (fn: () => void) => void): Promise<Done>
  type(el: Element, text: string, o: { enter?: boolean; at?: { x: number; y: number }; dispatch?: (fn: () => void) => void }, ctx: Ctx): Promise<Done>
}

export interface Spotlight {
  /** `iframe`: the frame's own, on the canvas or the stage (a candidate's too). Replaces the one before */
  on(o: { iframe: HTMLIFrameElement; el: Element; name: string; still?: boolean }): void
  /** `still`: at once, with no fade - as for `on` */
  off(o?: { still?: boolean }): void
  name(): string | null
}

export interface UiOps {
  read(): UiState
  /** the layer hides something now that the person has not taken back */
  hides(): boolean
  /** an agent's command leaves play, and play shows the UI as it goes: not over the layer, while this answers true. Null: over */
  keepWhile(alive: (() => boolean) | null): void
  /** the temporary layer; `folders` is kept as a person's folds are */
  set(part: Partial<Omit<UiState, 'folders'>> & { folders?: boolean }): void
  /** the layer goes, the person's own settings show again - for these parts alone, when named */
  clear(parts?: (keyof UiState)[]): void
  /** told when the person themselves brings back a part the layer hid (H, the toolbar, the sidebar's button, a menu) */
  onTaken(fn: () => void): () => void
}
