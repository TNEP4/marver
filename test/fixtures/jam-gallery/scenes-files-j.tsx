// 0.42 package J (plan specs/42-files-build-plan.md section 8): its gallery scenes, by `?scene=` name - only package J
// edits this file. Light and dark through `&theme=dark`, as every scene.
//   files-note      the notes card while a capture records (frame 32): an earlier note with its file, the composer with
//                   words and two chips; `&veil=1` the teal drop veil drawn over the card
//   files-readback  the read-back (frame 33): a note line with its chips, a note that lost a file, Added after with a
//                   file, and Add a note at the bottom (the composer)
//   files-quick     a review with Quick fix open (frame 34): the frame chip, @marver first, a pasted file; `&draft=files`
//                   a files-only draft (no words), kept under the card's board; `&draft=none` seeds nothing (what a
//                   reload finds is what the page kept)
//   files-answer    the read-back of a capture that asks (frame 36): the question and the answer composer, @marver first
// Every place's moves count into `window.__jf` (adds, sends, answers - each with its files).
import { useEffect, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useComments } from '../../../src/client/shell/comments-store.ts'
import { DropVeil, type ComposerFile } from '../../../src/client/shell/composer.tsx'
import { clearMoreDraft, FocusPanel, NotesCard, ReadBack, ReviewDetail } from '../../../src/client/shell/jam-panel.tsx'
import { timelineLines } from '../../../src/client/shell/jam-lines.ts'
import type { CaptureRecord } from '../../../src/server/jam/types.ts'
import type { FileRef } from '../../../src/shared/files.ts'

const q = new URLSearchParams(location.search)
const jf = (): { adds: unknown[]; sends: unknown[]; answers: unknown[] } => ((window as any).__jf ??= { adds: [], sends: [], answers: [] })

/** The server says it stores files (the composer shows its + only then) - a dev server's (`local`: Jam runs only there,
 *  and since 0.43 a page takes files only once it knows the account it writes as - the dev server's one). */
function useFilesCap() {
  const [ready, setReady] = useState(false)
  useEffect(() => { useComments.setState((s) => ({ local: true, caps: { ...s.caps, files: { max: 25 * 2 ** 20, perMessage: 10 } } })); setReady(true) }, [])
  return ready
}

const hex = (n: number) => `f-${n.toString(16).padStart(64, '0')}`
const PDF: FileRef = { id: hex(1), name: 'Brand guide v3.pdf', type: 'application/pdf', size: 6_400_000 }
const MD: FileRef = { id: hex(2), name: 'votes-copy.md', type: 'text/plain', size: 2_310 }
const TSX: FileRef = { id: hex(3), name: 'avatar-stack.tsx', type: 'text/plain', size: 4_812 }
const PNG: FileRef = { id: hex(4), name: 'Screenshot 15.03.png', type: 'image/png', size: 388_000, w: 1280, h: 800 }
const stored = (r: FileRef): ComposerFile => ({ key: `k-${r.id.slice(-4)}`, state: 'stored', ref: r })

const pic = (label: string, tone: string) => `data:image/svg+xml,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#fff"/><rect x="24" y="24" width="592" height="44" rx="8" fill="${tone}"/><rect x="24" y="92" width="380" height="16" rx="4" fill="#d4d6de"/><rect x="24" y="170" width="280" height="190" rx="12" fill="#f2f3f7"/><rect x="336" y="170" width="280" height="190" rx="12" fill="#f2f3f7"/><text x="320" y="390" font-family="sans-serif" font-size="13" fill="#9a9caa" text-anchor="middle">${label}</text></svg>`)}`

const t0 = 1_000_000
const REC: CaptureRecord = {
  format: 'marver.jam.capture', v: 1, id: 'cap-1792305059995-7f3a', context: { canvas: 'tidewell', board: 'votes' }, view: {}, pictures: [],
  timeline: [
    { at: t0, event: 'view', view: { board: 'Votes', frames: ['votes/03-votes-view'], viewport: 'laptop', theme: 'light' } },
    { at: t0 + 2000, event: 'words', text: 'the avatars still overlap too much, look at this one instead' },
    { at: t0 + 7000, frame: 'votes/03-votes-view', event: 'pick', point: 1, mode: 'canvas', bundle: { tag: 'div', quote: 'avatar stack', source: 'design/scenes/votes/03-votes-view.tsx:40:7' } },
    { at: t0 + 12000, event: 'note', text: "Like this - tighter, and the logo the size of the brand guide's", files: [PNG, PDF] },
    { at: t0 + 15000, event: 'note', text: 'and the copy from this file', files: [MD], filesDropped: 1 },
    { at: t0 + 19000, event: 'words', text: 'and keep the vote count on the right' },
  ],
}

function NoteScene() {
  useFilesCap()
  const [draft, setDraft] = useState(q.get('draft') ?? "Like this - tighter, and the logo the size of the brand guide's")
  const [files, setFiles] = useState<ComposerFile[]>([stored(PNG), stored(PDF)])
  return (
    <div style={{ position: 'absolute', left: 460, bottom: 'calc(var(--edge) + 64px)', zIndex: 32 }}>
      <NotesCard style={{ position: 'relative' }}
        notes={[{ t: '0:18', text: 'The avatars should overlap less' }, { t: '0:31', text: 'The reference we liked', files: [MD] }]}
        draft={draft} onDraft={setDraft} files={files} onFiles={setFiles} board="votes"
        onAdd={() => { jf().adds.push({ text: draft, files: files.flatMap((f) => (f.state === 'stored' ? [f.ref.id] : [])) }); setDraft(''); setFiles([]) }} onClose={() => {}} />
      {q.get('veil') === '1' && <VeilOver sel="[data-jam-notes]" />}
    </div>
  )
}

/** The drop veil as a drag over the card draws it (the gallery cannot drag a file): portalled into the card, teal. */
function VeilOver({ sel }: { sel: string }) {
  const [at, setAt] = useState<HTMLElement | null>(null)
  useEffect(() => { setAt(document.querySelector<HTMLElement>(sel)) }, [])
  return at ? createPortal(<DropVeil teal r={parseFloat(getComputedStyle(at).borderTopLeftRadius) || 20} />, at) : null
}

function ReadbackScene() {
  useFilesCap()
  return (
    <FocusPanel left={10} fixed={560}>
      <ReadBack title="Avatars overlap" of={[1, 1]} meta={['0:19', '1 frame', '1 point', '2 notes']} lines={timelineLines(REC)} pictures={[]} agent="Claude Code" board="votes"
        follows="Vote section compaction" added={[{ at: Date.UTC(2026, 11, 1, 14, 6), text: 'Use the stack from our design system', files: [TSX] }]}
        onAddNote={async (text, id, files) => { jf().adds.push({ text, id, files: files.map((f) => f.id) }); return true }}
        onConfirm={() => {}} onKeep={() => {}} onDrop={() => {}} onEdit={() => {}} />
    </FocusPanel>
  )
}

function QuickScene() {
  useFilesCap()
  const [more, setMore] = useState(true)
  useEffect(() => {
    // the draft as Quick fix keeps it: words and a pasted screenshot, by card (or files only, or nothing seeded)
    const seed = q.get('draft')
    if (seed === 'none') return
    import('../../../src/client/shell/jam-panel.tsx').then((m) => (seed === 'files'
      ? m.setMoreDraft('cap-q', '', [stored(MD)], 'votes')
      : m.setMoreDraft('cap-q', 'tighter, like the screenshot', [stored(MD)])))
  }, [])
  return (
    <FocusPanel left={10} fixed={560}>
      <QuickInner more={more} setMore={setMore} />
    </FocusPanel>
  )
}
function QuickInner({ more, setMore }: { more: boolean; setMore(on: boolean): void }) {
  const [shown, setShown] = useState(false)
  useEffect(() => { const t = setTimeout(() => setShown(true), 30); return () => clearTimeout(t) }, [])
  if (!shown) return null
  return (
    <ReviewDetail title="Vote section compaction" of={[3, 5]} onPrev={() => {}} onNext={() => {}} view="both" onFlip={() => {}} page={0}
      reply="Compacted the vote section: the cards sit three to a row and the results bar moved under the title."
      shots={[{ frame: 'votes/03-votes-view', before: pic('votes - before', '#c9cbd5'), after: pic('votes - after', '#34c759') }]}
      more={more} onMoreOpen={setMore} draftKey="cap-q" agent="Claude Code" runFrames={['votes/03-votes-view']} fileBoard="votes"
      onDecide={(v, _o, m) => { jf().sends.push({ v, text: m?.text, frames: m?.frames, files: m?.files?.map((f) => f.id) }); clearMoreDraft('cap-q'); m?.handle?.done() }} />
  )
}

function AnswerScene() {
  useFilesCap()
  return (
    <FocusPanel left={10} fixed={560}>
      <ReadBack title="Coupon field placement" meta={['0:12', '1 frame']} lines={timelineLines(REC).slice(0, 3)} pictures={[]} agent="Claude Code" board="votes" readOnly
        asks={{ question: 'Should the coupon field sit above the total, or fold under "Have a code?"', onAnswer: async (text, files) => { jf().answers.push({ text, files: files.map((f) => f.id) }); return true } }} />
    </FocusPanel>
  )
}

export const scenes: Record<string, () => ReactNode> = {
  'files-note': () => <NoteScene />,
  'files-readback': () => <ReadbackScene />,
  'files-quick': () => <QuickScene />,
  'files-answer': () => <AnswerScene />,
}
