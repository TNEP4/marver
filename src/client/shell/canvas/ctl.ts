/**
 * The canvas control channel, in its own dependency-free module.
 *
 * Play, Comments and App steer the camera through this object; Canvas assigns
 * the real implementations when it mounts. Living here rather than inside
 * Canvas.tsx keeps the play/focus surfaces importable WITHOUT the canvas - a
 * locked-shell bundle mounts the stage chrome and the canvas code never enters
 * it (01-sharing §5.1's all-boards rule). Before Canvas mounts (or when it
 * never does), every call is a harmless no-op.
 */

/** B0.2: one wheel event, whatever its origin - a shell-document wheel over the canvas, or
 *  a wheel forwarded from a passive frame's iframe. clientX/Y are shell-viewport pixels. */
export interface CanvasWheelInput {
  deltaX: number; deltaY: number; deltaMode: number
  ctrlKey: boolean; metaKey: boolean; clientX: number; clientY: number
}

/** The board's first camera - its boot fit or restored camera (Canvas.tsx) - has been applied: a `marver show` that came
 *  during the boot waits for it (show.ts), so it never races the boot (spec 31 D3). */
let bootLandedNow: () => void = () => {}
export const bootLanded = new Promise<void>((r) => { bootLandedNow = r })
export function markBootLanded(): void { bootLandedNow() }

/**
 * A show applied (spec 31 D3): every boot reveal still to come gives way to it - the boot camera (Canvas.tsx), the boot
 * link's frame fallback (Canvas.tsx, App.tsx) and its thread (Comments.tsx) each read this before they act. One flag,
 * never reset: from here on the camera is the show's, and later board loads never restore the boot link's place - after
 * a failed boot too, even when the show's own board then fails (a failed board load like any other: accepted).
 */
let bootCancelledFlag = false
export function cancelBoot(): void { bootCancelledFlag = true }
export const bootCancelled = (): boolean => bootCancelledFlag

/** `of`: what the rect is in (the world by default). `max`: the closest the camera comes (1 by default). `pad`: screen px of
 *  air around it. */
export interface FitOpts { of?: 'world' | 'screen'; max?: number; pad?: number; still?: boolean; signal?: AbortSignal }

export const canvasCtl = {
  fitNode(_key: string) {},
  fitNodes(_keys: string[]) {},
  fitAll() {},
  zoomTo(_scale: number) {},
  zoom100() { canvasCtl.zoomTo(1) },
  wheel(_input: CanvasWheelInput) {},
  /** Call right BEFORE a layout change the human did not ask for (a content-driven reflow): the
   *  node they are looking at keeps its place on screen through it - scroll anchoring. */
  holdView() {},
  /** Is the camera mid-flight (a fit, a zoom)? A content-driven reflow waits for it to land: a fit
   *  aimed at the frames a link names must not land on where they were before the rows moved. */
  cameraBusy(): boolean { return false },
  /** Is a layout animation running (`animateLayout`)? The recorder's `tidy` and `device` end after it (spec 30). */
  layoutBusy(): boolean { return false },
  /** What the camera shows now, in world px (null with no canvas) - a load's visible cohort when no fit landed. */
  view(): { x: number; y: number; w: number; h: number } | null { return null },
  /** Where a rect on screen now will be once the camera lands from the flight it is on (a fit, a zoom) - itself while
   *  the camera rests: the boot queue ranks a board's first frame on the view the person will see (admission.ts). */
  landing(r: DOMRect): DOMRect { return r },
  /** The camera now, `{ x, y, s }` as the world is drawn (null with no canvas): the white-out probes' bracket (spec 28
   *  A3.8 #16) and a hide mid-flight (A3.8 #43). Assigned by Canvas.tsx from its camera. */
  transform(): { x: number; y: number; s: number } | null { return null },
  /** Move the camera by screen px, flown (a drawing opened beside the open sidebar makes room for its panel, spec 38). */
  panBy(_dx: number, _dy: number) {},
  // ---- agent drive (spec 47): moves a command can wait for, and call off
  /** Fly so that this rect - world px, or the screen's as it is now - fills the space the chrome leaves free. See `settled`. */
  fitRect(_r: { left: number; top: number; right: number; bottom: number }, _o?: FitOpts): Promise<boolean> { return Promise.resolve(false) },
  /** True once the flight now in the air (any fit or zoom) has landed. Aborted: the camera stops where it is, and false;
   *  false too when another move took the camera meanwhile. `still`: no flight, it is there at once. */
  settled(_o?: Pick<FitOpts, 'still' | 'signal'>): Promise<boolean> { return Promise.resolve(false) },
  /** The iframe of a node once its frame is ready, whatever the camera shows (a frame still in the boot queue is waited
   *  for; the camera never moves for it). Null: no such frame, it failed, or the signal aborted. `wake`: out of its sleep
   *  (sleep.ts), for what is about to scroll or light it - a read needs none. */
  frameReady(_key: string, _o?: { wake?: boolean; signal?: AbortSignal }): Promise<HTMLIFrameElement | null> { return Promise.resolve(null) },
}
