// Spec 41 package A (lane and edge): its gallery scenes, by `?scene=` name - only package A edits this file.
// `edge-browser` / `edge-app-corners` / `edge-reduced`: the ring alone over a recording tile - `state=between|recording`
//   (recording by default), `app=1` (the Mac app without corners: four faded corners); `window.__voice(n)` sets the voice
//   step, `window.__corners(c)` sends corners as the app would, `window.__focus(on)` opens focus review.
// `caption-two-lines`: the recording tile with its words over it - `words=one|two`, `notes=1` (the notes card open),
//   `counts=1` (a wider tile); `window.__words(text)` changes them.
// `fold-open`: the lane with its Done fold opened. `feedback`: a feedback capture recording, and the pair it leaves.
import { useEffect, useState, type ReactNode } from 'react'
import { Lane, type LaneRecording, type LaneTile } from '../../../src/client/shell/jam-lane.tsx'
import { EdgeRing } from '../../../src/client/shell/jam-panel.tsx'
import { CaptureLaneRow } from '../../../src/client/shell/jam-surface-parts.tsx'
import { setVoiceLevel, voiceStep, type VoiceStep } from '../../../src/client/shell/jam-voice.ts'
import { applyCorners } from '../../../src/client/shell/corners.ts'
import { useJamUi } from '../../../src/client/shell/jam-state.ts'

const q = new URLSearchParams(location.search)
const w = window as any
w.__voice = (n: VoiceStep) => { setVoiceLevel(n); return voiceStep() }
w.__corners = (c: unknown) => applyCorners(c)
w.__focus = (on: boolean) => { useJamUi.getState().setFocus(on); return 1 }

const rec = (o: Partial<LaneRecording> = {}): LaneRecording => ({ time: '0:12', notes: 0, noteOn: false, onNote() {}, onStop() {}, onStopReview() {}, ...o })

function Edge({ app }: { app?: boolean }) {
  const state = q.get('state') === 'between' ? 'between' : 'recording'
  return (
    <>
      <EdgeRing state={state} app={app ?? q.get('app') === '1'} />
      <Lane tiles={[]} {...(state === 'recording' ? { recording: rec() } : { between: { since: Date.now() - 65_000, mic: true, onCapture: (h) => h.done() } })} onOpen={() => {}} />
    </>
  )
}

const ONE = 'Make the header tighter'
const TWO = 'um like company. Logos on the right of the name but being handpicked by the agent, and the rows a little tighter.'
function Words() {
  const [words, setWords] = useState(q.get('words') === 'two' ? TWO : ONE)
  const [noteOn, setNoteOn] = useState(q.get('notes') === '1')
  useEffect(() => { w.__words = (t: string) => { setWords(t); return 1 }; w.__notes = (on: boolean) => { setNoteOn(on); return 1 } }, [])
  const counts = q.get('counts') === '1' ? { laser: 2, target: 1, pictures: 3, clicks: 4 } : {}
  return (
    <CaptureLaneRow tiles={[{ id: 'a', state: 'working', title: 'Vote section compaction', line: 'Claude Code is working · 0:47' }]}
      recording={rec({ ...counts, noteOn, notes: noteOn ? 1 : 0 })} onOpen={() => {}}
      caption={{ old: '', live: words }}
      notes={noteOn ? { notes: [{ t: '0:05', text: 'The avatars overlap on a phone' }], draft: '', onDraft() {}, onAdd() {}, onClose() {} } : undefined} />
  )
}

const DONE: LaneTile[] = [
  { id: 'd1', state: 'done', title: 'Starting design review', line: 'Done · 3 frames', frames: ['a', 'b', 'c'] },
  { id: 'd2', state: 'done', title: 'Session record', line: 'Done', record: true },
  { id: 'r', state: 'review', title: 'Calibration export design', line: 'Ready to review' },
]
function FoldOpen() {
  const [open, setOpen] = useState(q.get('done') !== 'folded')
  return <Lane tiles={DONE} doneOpen={open} onDoneOpen={setOpen} onOpen={() => {}} />
}

function Feedback() {
  return (
    <>
      <Lane tiles={[
        { id: 'run', state: 'done', title: 'Vote section compaction', line: 'Done · feedback in "Avatars overlap"' },
        { id: 'fb', state: 'queued', title: 'Avatars overlap', line: 'Feedback on "Vote section compaction"' },
      ]} recording={rec({ feedbackOn: q.get('long') === '1' ? 'Vote section compaction with every avatar on the row' : 'Vote section compaction', laser: 1 })} onOpen={() => {}} />
    </>
  )
}

export const scenes: Record<string, () => ReactNode> = {
  'edge-browser': () => <Edge />,
  'edge-app-corners': () => <Edge app />,
  'edge-reduced': () => <Edge />,
  'caption-two-lines': () => <Words />,
  'fold-open': () => <FoldOpen />,
  feedback: () => <Feedback />,
}
