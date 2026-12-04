// Shared by the server (a capture's frames: what its run reserves and shoots before and after, jam/capture.ts)
// and the page (what a capture pictures as it ends, shell/jam-capture.ts): one rule for which frames a capture
// is about.

type Step = { at: number; frame?: string; event: string; [k: string]: unknown }

/** The frames a capture is about: the ones you touched - selected, pointed at, clicked, typed in, scrolled,
 *  resized, copied, pictured with I, laser-drawn over or commented on, a screen you went to in play - and a frame you brought into view alone
 *  (zoomed or panned to it). A frame that was merely on screen beside them is not one of them: it costs a
 *  picture before and after the run, and holds the frame for nothing.
 *
 *  The selection and view as it began (the steps marked `start`, 0.44 fix D) are where you were when you pressed S,
 *  not what it is about: three captures begun on one selected frame and each pointing at another frame must not all
 *  hold the frame they began on. They count only when nothing else was touched (the focus), even with `fallback` off -
 *  a resumed part that touched nothing still names the frame chosen in the pause.
 *
 *  A hover is the pointer resting - it counts only when nothing else was touched, nor a focus (trial 4: a pointer
 *  resting on a frame as a capture began held that frame, and the next capture, about it, waited for a run that
 *  never meant to change it). With none of these, the frame most on screen as it began (the page orders a view
 *  largest first) - the agent still has the place you were talking about. A record sealed by an older page has no
 *  `start` marks: its first steps count as touches, and its fallback keeps three frames, as it always did. */
export function touchedFrames(timeline: readonly Step[], view?: { frames?: string[] }, fallback = true, resumedAt?: number): string[] {
  // a resumed capture is two recordings: each keeps the frames it was about (the first part's, as they were
  // before the resume, and the new part's) - the run must still reach what the first part asked for
  if (resumedAt !== undefined) {
    const before = touchedFrames(timeline.filter((s) => s.at < resumedAt), view, fallback)
    const after = touchedFrames(timeline.filter((s) => s.at >= resumedAt), undefined, false)
    return [...new Set([...before, ...after])]
  }
  const out: string[] = []
  const hovered: string[] = []
  const focus: string[] = []
  const add = (f?: unknown, to = out) => { if (typeof f === 'string' && f && !to.includes(f)) to.push(f) }
  const viewFrames = (s: Step) => (s.view as { frames?: string[] } | undefined)?.frames
  // the focus: the selection it began with; else a start view of exactly one frame (play, a drawing in play, a canvas
  // zoomed to one frame)
  const startSelect = timeline.find((s) => s.event === 'select' && s.start === true)
  const startView = timeline.find((s) => s.event === 'view' && s.start === true && viewFrames(s)?.length === 1)
  if (startSelect) (startSelect.frames as string[] | undefined)?.forEach((f) => add(f, focus))
  if (!focus.length && startView) add(viewFrames(startView)![0], focus)
  for (const s of timeline) {
    if (s.start === true) continue
    switch (s.event) {
      case 'select': (s.frames as string[] | undefined)?.forEach((f) => add(f)); break
      case 'pick': case 'click': case 'field': case 'scroll': case 'device': case 'copied': add(s.frame); break
      // a laser stroke touches every frame it went over, a comment its thread's frame (spec 40 10.9); a `place` on the
      // empty canvas touches nothing - the frames around it are context
      case 'laser': add(s.frame); (s.frames as { frame?: string }[] | undefined)?.forEach((f) => add(f?.frame)); break
      case 'comment': add(s.frame); break
      case 'hover': add(s.frame, hovered); break
      // a picture you asked for (I); the automatic ones follow the frames, they never make one
      case 'picture': if (s.why === 'key') add(s.frame); break
      case 'screen': add(s.to); break
      case 'view': { const f = viewFrames(s); if (f?.length === 1) add(f[0]); break }
    }
  }
  if (out.length) return out
  if (focus.length) return focus
  if (hovered.length || !fallback) return hovered
  // none touched: the first view that showed any frame (it may have begun over empty canvas) - its first frame, the
  // one most on screen; a record from an older page (no `start` marks, its view in no such order) three at most
  const marked = timeline.some((s) => s.start === true)
  const firstView = timeline.flatMap((s) => (s.event === 'view' ? [viewFrames(s) ?? []] : [])).find((f) => f.length)
  return (firstView ?? view?.frames ?? []).slice(0, marked ? 1 : 3)
}

/** The steps a capture begins with (0.44 fix D), both marked `start`: what is on screen, and - on the canvas only -
 *  the frames selected. In play, and with a drawing opened in play, the stage covers the canvas: its selection is
 *  hidden there, so it is not where the owner was (Codex r1 #2 - a words-only capture in a drawing's play held the
 *  drawings selected behind it, never the one playing). `on`: the shell's play, and the drawing open in play. */
export function startSteps<V extends { frames?: string[] }>(at: number, view: V, selected: readonly string[], on: { play: boolean; drawPlay: string | null }): ({ at: number; event: 'view'; view: V; start: true } | { at: number; event: 'select'; frames: string[]; start: true })[] {
  const frames = [...new Set(selected)]
  const canvas = !on.play && !on.drawPlay
  return [{ at, event: 'view', view, start: true }, ...(canvas && frames.length ? [{ at, event: 'select' as const, frames, start: true as const }] : [])]
}
