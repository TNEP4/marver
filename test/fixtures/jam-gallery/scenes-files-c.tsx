// 0.42 package C (plan specs/42-files-build-plan.md section 8): its gallery scenes, by `?scene=` name - only package C
// edits this file. Light and dark through `&theme=dark`, as every scene.
// `files-states` (frame 30: every composer state), `files-thread` (31: a thread with sent files and a reply uploading),
// `files-sent` (30 right: one image, 2, 3, 4+, chips; `&menu=1` a chip's menu open), `files-edit` (35: Edit opens the
// message's files as chips), `files-lightbox` (37: a message's three pictures), `files-published` (38: View only, storage
// full, a server without files, Not on this canvas), `files-drop` (a reply composer in a card, for a synthetic drag),
// `files-long` (a thread that scrolls, a chip under every message: where the ⋯ menu opens).
// 0.43 (plan specs/43 section 8): `files-states` gains a ring that fills ("Uploading 40 %"); `files-published&mode=mine`
// (this person's space used up); `files-account` (a published reviewer, `&as=<id>`, empty for nobody known yet: a thread
// whose reply box keeps its draft per account, a sent PDF with ⋯ for the download modes, u-a's own reply); `files-legacy` (a thread on the all-scenes log, D12).
// Stored files are read from `/__mv/api/files/<board>/<id>` - test/composer-browser.test.ts serves pictures there.
import { useState, type ReactNode } from 'react'
import { Composer, type ComposerFile } from '../../../src/client/shell/composer.tsx'
import { SentFiles } from '../../../src/client/shell/file-chips.tsx'
import { noteProgress } from '../../../src/client/shell/file-upload.ts'
import { ALL_SCENES } from '../../../src/shared/board-tree.ts'
import { ThreadCard } from '../../../src/client/shell/Comments.tsx'
import { useComments } from '../../../src/client/shell/comments-store.ts'
import type { FileRef, FileType } from '../../../src/shared/files.ts'
import type { Thread } from '../../../src/shared/events.ts'

const q = new URLSearchParams(location.search)
const BOARD = 'main'
const MB = 2 ** 20
let n = 0
const id = () => 'f-' + (++n).toString(16).padStart(64, '0')
const ref = (name: string, type: FileType, size: number, w?: number, h?: number): FileRef => ({ id: id(), name, type, size, ...(w && h ? { w, h } : {}) })
const shot = (name: string, w = 1280, h = 800, size = 388 * 1024) => ref(name, 'image/png', size, w, h)
const PDF = () => ref('Brand guide v3.pdf', 'application/pdf', Math.round(6.1 * MB))
const TSX = () => ref('stack.tsx', 'text/plain', 3 * 1024)
const MD = () => ref('copy.md', 'text/plain', 2 * 1024)
/** a file this machine does not have (a clone without its blobs): the stand-in answers its GET 404 */
const GONE: FileRef = { id: 'f-' + 'dead'.padStart(64, '0'), name: 'notes.md', type: 'text/plain', size: 1024 }
const stored = (r: FileRef): ComposerFile => ({ key: `k-${r.id}`, state: 'stored', ref: r })
/** a local preview, as the page makes one for a picture it sniffed and sized (a data URL stands in for the blob) */
const LOCAL = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="40"><rect width="64" height="40" fill="#0f2a24"/><rect x="8" y="8" width="14" height="14" rx="4" fill="#5ee0b4"/><rect x="28" y="10" width="28" height="6" rx="3" fill="#fff" opacity=".8"/></svg>')}`

/** the canvas's comment state for a scene: a local owner, and a server that stores files (or not, or full) */
function useCaps(files: 'on' | 'off' | 'full' | 'mine' = 'on', extra: Record<string, unknown> = {}) {
  useState(() => {
    useComments.setState({
      local: true, me: { name: 'Nic', email: '' } as never, caps: { delete: true, ...(files === 'off' ? {} : { files: { max: 25 * MB, perMessage: 10, ...(files === 'full' ? { full: true } : files === 'mine' ? { mineFull: true } : {}) } }) },
      ownership: { [BOARD]: new Set(['m-nic', 'm-nic-2']) }, ...extra,
    } as never)
    return 1
  })
}

/** A composer with its own words and chips, as a place holds them. */
function Live({ place = 'note', text = '', files = [], placeholder, board = BOARD, label, focus, save, tag, width = 372 }: {
  place?: 'note' | 'reply' | 'comment' | 'edit' | 'quick' | 'answer'; text?: string; files?: ComposerFile[]; placeholder?: string; board?: string | null; label?: ReactNode; focus?: boolean
  save?: boolean; tag?: boolean; width?: number
}) {
  const [v, setV] = useState(text)
  const [fs, setFs] = useState(files)
  const ph = placeholder ?? { note: 'Write a note…', reply: 'Reply…', comment: 'Comment on this element…', edit: 'Edit your comment…', quick: 'What should change?', answer: 'Answer Claude Code…' }[place]
  return (
    <div className="st" data-state-of={typeof label === 'string' ? label : undefined}>
      {label && <span className="lb">{label}</span>}
      <div style={{ width, display: 'flex' }}>
        <Composer place={place} value={v} onChange={setV} files={fs} onFiles={setFs} board={board} placeholder={ph} sendLabel={save ? 'Save' : 'Send'} save={save} tag={tag}
          sendCmd="comment-reply" owner autoFocus={focus} onSubmit={(h) => { h.done(); setV(''); setFs([]) }} onCancel={() => {}} />
      </div>
    </div>
  )
}

const CSS = `
.c30 { position: absolute; inset: 0; padding: 26px 32px; box-sizing: border-box; display: grid; grid-template-columns: 372px 372px 1fr; gap: 0 40px; font-family: -apple-system, system-ui, sans-serif; overflow: auto }
.c30 .col { display: flex; flex-direction: column; gap: 14px; min-width: 0 }
.c30 .st, .gal .st { display: flex; flex-direction: column; gap: 6px }
.c30 .lb, .gal .lb { font: 600 11px -apple-system, system-ui, sans-serif; letter-spacing: .02em; color: var(--glass-ink-3) }
.gal { position: absolute; inset: 0; padding: 26px 32px; box-sizing: border-box; font-family: -apple-system, system-ui, sans-serif }
.gal .cm-card { position: relative; transform: none }
.gal .row { display: flex; gap: 40px; align-items: flex-start }
.gal .ins { position: relative; width: 300px; padding: 12px; border-radius: 20px; background: var(--glass); border: 1px solid var(--glass-brd) }
`

const many = (): ComposerFile[] => [
  ...['Votes 1.png', 'Votes 2.png', 'Votes 3.png', 'Votes 4.png', 'Votes 5.png', 'Votes 6.png', 'Votes 7.png'].map((x) => stored(shot(x))),
  stored(ref('Spec.pdf', 'application/pdf', 900 * 1024)), stored(TSX()), stored(MD()),
  { key: 'r-11', state: 'refused', name: 'Votes 8.png', size: 400 * 1024, why: 'Over 10 files' },
]

function States() {
  useCaps()
  // a file whose bytes are 40 % sent (mvXhr's progress, 0.43): its ring fills instead of spinning
  useState(() => { noteProgress('u40', 0.4); return 1 })
  const SHOT = shot('Screenshot 15.03.png')
  return (
    <div className="c30"><style>{CSS}</style>
      <div className="col">
        <Live label="Empty" />
        <Live label="Typing" text="The avatars still overlap too much, tighter like" focus />
        <Live label="Pasted screenshot" text="Like this one" files={[stored(SHOT)]} />
        <Live label="Uploading" text="Like this one" files={[{ key: 'u1', state: 'uploading', name: 'Screenshot 15.03.png', size: 388 * 1024, preview: LOCAL }]} />
        <Live label="Uploading 40 %" text="Like this one" files={[{ key: 'u40', state: 'uploading', name: 'Screenshot 15.03.png', size: 388 * 1024, preview: LOCAL }]} />
        <Live label="Failed" text="Like this one" files={[{ key: 'f1', state: 'failed', name: 'Screenshot 15.03.png', size: 388 * 1024, preview: LOCAL, why: 'Retry' }]} />
        <Live label="Refused" text="Recording of the bug" files={[{ key: 'r1', state: 'refused', name: 'Recording 15.10.mov', size: 31 * MB, why: 'Over 25 MB' }, { key: 'r2', state: 'refused', name: 'setup.exe', size: 2 * MB, why: "Can't attach" }]} />
        <Live label="Files only" files={[stored(shot('Screenshot 15.03.png')), stored(PDF())]} />
      </div>
      <div className="col">
        <Live label="Upload again" text="The server lost this one" files={[{ key: 'f2', state: 'failed', name: 'Logo sizes.png', size: 840 * 1024, why: 'Upload again' }]} />
        <Live label="Many files" files={many()} />
        <Live label="Hover a chip" text="This is the stack I mean" files={[stored(shot('Screenshot 15.03.png')), stored(PDF())]} />
        <Live label="Edit" place="edit" save text="Closer - but keep our logo size" files={[stored(shot('Stack reference.png', 640, 400)), stored(ref('Brand guide v2.pdf', 'application/pdf', Math.round(5.4 * MB)))]} />
        <Live label="Quick fix" place="quick" tag files={[stored(shot('Votes view.png'))]} />
      </div>
    </div>
  )
}

const T0 = Date.now() - 2 * 3600_000
const thread = (over: Partial<Thread> = {}): Thread => ({
  id: 't-1', board: BOARD, frame: 'votes/03-votes-view', nodeKey: 'n1', ts: T0, resolved: false, reactions: {},
  author: { name: 'Nic' }, body: 'The avatars overlap too much here - the faces get lost.',
  replies: [], ...over,
})
const MAYA = { name: 'Maya', email: 'maya@example.com' }

/** A real ThreadCard, parked as on the canvas (its left edge at the scene's), at the gallery's own place. */
function Card({ t, x = 40, y = 40 }: { t: Thread; x?: number; y?: number }) {
  return (
    <div style={{ position: 'absolute', left: x, top: y, width: 0, height: 760 }}>
      <ThreadCard thread={t} at={{ x: 0, y: 36 }} bounds={{ w: 0, h: 760 }} nodeKey="n1" />
    </div>
  )
}

function ThreadScene() {
  useCaps()
  const t = thread({
    replies: [{ id: 'm-maya', author: MAYA, ts: Date.now() - 12 * 60_000, body: "Agree. Here's a tighter stack, and the sizes from the brand guide:", files: [shot('Stack reference.png', 640, 400, 512 * 1024), PDF()] }],
  })
  return <><style>{CSS}</style><Card t={t} /></>
}

function SentScene() {
  useCaps()
  const t = thread({
    files: [shot('Screenshot 15.03.png')],
    body: "One image - up to the card's width, 240 tall at most",
    replies: [
      { id: 'm-2', author: MAYA, ts: Date.now() - 9 * 60_000, body: 'Two', files: [shot('a.png'), shot('b.png', 390, 844)] },
      { id: 'm-3', author: MAYA, ts: Date.now() - 8 * 60_000, body: 'Three - three squares', files: [shot('a.png'), shot('b.png'), shot('c.png')] },
      { id: 'm-6', author: MAYA, ts: Date.now() - 7 * 60_000, body: 'Six - +N on the 4th', files: [shot('a.png'), shot('b.png'), shot('c.png'), shot('d.png'), shot('e.png'), shot('f.png')] },
    ],
  })
  const t2 = thread({
    id: 't-2', body: 'Four - two columns at 4:3', files: [shot('a.png'), shot('b.png'), shot('c.png'), shot('d.png')],
    replies: [
      { id: 'm-chips', author: { name: 'Nic' }, ts: Date.now() - 60_000, body: 'Other files - chips; hover shows ⋯', files: [PDF(), TSX()] },
      { id: 'm-gone', author: { name: 'Nic' }, ts: Date.now() - 30_000, body: 'A file this machine does not have', files: [GONE] },
    ],
  })
  return (
    <><style>{CSS}</style>
      <div style={{ position: 'absolute', left: 40, top: 40, width: 360, height: 1400 }}>
        <ThreadCard thread={t} at={{ x: 0, y: 36 }} bounds={{ w: 0, h: 1400 }} nodeKey="n1" />
      </div>
      <Card t={t2} x={440} />
    </>
  )
}

/** A thread long enough to scroll, a PDF chip under every reply (the ⋯ menu's room: above at the foot, below at the top). */
function LongScene() {
  useCaps()
  const t = thread({
    body: 'The menu must show whole wherever its chip is',
    files: [PDF()],
    replies: Array.from({ length: 9 }, (_, i) => ({ id: `m-l${i}`, author: i % 2 ? { name: 'Nic' } : MAYA, ts: Date.now() - (20 - i) * 60_000, body: `Reply ${i + 1} - its file under it`, files: [i % 3 === 2 ? TSX() : PDF()] })),
  })
  return (
    <><style>{CSS}</style>
      <div style={{ position: 'absolute', left: 40, top: 40, width: 0, height: 560 }}>
        <ThreadCard thread={t} at={{ x: 0, y: 36 }} bounds={{ w: 0, h: 560 }} nodeKey="n1" />
      </div>
    </>
  )
}

function EditScene() {
  useCaps()
  const t = thread({
    author: MAYA,
    replies: [{ id: 'm-nic', author: { name: 'Nic' }, ts: Date.now() - 12 * 60_000, body: 'Closer - but keep our logo size. The stack, and the sizes:', files: [shot('Stack reference.png', 640, 400, 512 * 1024), ref('Brand guide v2.pdf', 'application/pdf', Math.round(5.4 * MB))] }],
  })
  return <><style>{CSS}</style><Card t={t} /></>
}

function LightboxScene() {
  useCaps()
  const t = thread({
    replies: [{ id: 'm-maya', author: MAYA, ts: Date.now() - 12 * 60_000, body: 'Three takes on a tighter stack:', files: [shot('Logo sizes.png', 640, 400, 840 * 1024), shot('Stack reference.png', 640, 400, 512 * 1024), shot('Phone stack.png', 390, 844, 1100 * 1024)] }],
  })
  return <><style>{CSS}</style><Card t={t} /></>
}

function PublishedScene() {
  const mode = q.get('mode') ?? 'view'
  // a published reader (no local owner): read rights only on this board, files on a server that has none
  useCaps(mode === 'full' ? 'full' : mode === 'mine' ? 'mine' : 'off', mode === 'view' ? { local: false, me: { name: 'Sam', email: 'sam@example.com', id: 'u-sam' }, myBoards: { [BOARD]: 'view' } } : {})
  const t = thread({
    replies: [{ id: 'm-maya', author: MAYA, ts: Date.now() - 12 * 60_000, body: 'Agree. A tighter stack, and the sizes from the brand guide:', files: [shot('Stack reference.png', 640, 400, 512 * 1024), PDF()] }],
  })
  return (
    <div className="gal"><style>{CSS}</style>
      <Card t={t} x={40} />
      <div className="row" style={{ position: 'absolute', left: 420, top: 40, flexDirection: 'column', gap: 22 }}>
        <div className="st"><span className="lb">Storage full</span><div className="ins" data-inset="full"><FullInset /></div></div>
        <div className="st"><span className="lb">A server without files</span><div className="ins" data-inset="none"><Live place="reply" board={null} width={276} /></div></div>
        <div className="st"><span className="lb">Not on this canvas</span><div className="ins" data-inset="absent"><SentFiles files={[shot('Stack reference.png'), PDF()]} board={BOARD} width={276} absent /></div></div>
      </div>
    </div>
  )
}
/** the + off: a server that stores files, but this canvas's storage is full (its own caps, apart from the card's) */
function FullInset() {
  const [v, setV] = useState('Closer - but keep our logo size')
  const [fs, setFs] = useState<ComposerFile[]>([])
  return (
    <div style={{ display: 'flex', width: 276 }} data-full="">
      <Composer place="reply" value={v} onChange={setV} files={fs} onFiles={setFs} board={BOARD} placeholder="Reply…" sendLabel="Send" sendCmd="comment-reply" owner onSubmit={(h) => h.done()} onCancel={() => {}} />
    </div>
  )
}

function DropScene() {
  useCaps()
  const t = thread({ author: MAYA, body: 'The avatars should overlap less' })
  return <><style>{CSS}</style><Card t={t} /></>
}

/** A published reviewer (0.43): `&as=` names their opaque id (u-a by default). The reply box keeps its draft per account;
 *  the stand-in answers a touch of an id ending `dead` 404. */
function AccountScene() {
  useState(() => {
    useComments.setState({
      // `&as=` empty: nobody known yet (the card opens before /me answers)
      local: false, me: q.get('as') === '' ? null : { name: 'Sam', email: 'sam@example.com', id: q.get('as') ?? 'u-a' }, myBoards: { [BOARD]: 'comment' }, ownership: null,
      caps: { delete: true, files: { max: 10 * MB, perMessage: 10, uploads: 2 } },
    } as never)
    return 1
  })
  // `m-mine`: u-a's own reply (its Edit and Delete for u-a only)
  const t = thread({ author: MAYA, replies: [
    { id: 'm-maya', author: MAYA, ts: Date.now() - 12 * 60_000, body: 'The guide:', files: [PDF()] },
    { id: 'm-mine', author: { name: 'Sam', email: 'sam@example.com', id: 'u-a' }, ts: Date.now() - 6 * 60_000, body: 'My own words' },
  ] })
  return <><style>{CSS}</style><Card t={t} /></>
}

/** A thread on the legacy all-scenes log (D12): no + on a server that stores files, its files "Not on this canvas". */
function LegacyScene() {
  useCaps()
  const t = thread({ board: ALL_SCENES, replies: [{ id: 'm-maya', author: MAYA, ts: Date.now() - 12 * 60_000, body: 'From before boards:', files: [PDF()] }] })
  return <><style>{CSS}</style><Card t={t} /></>
}

export const scenes: Record<string, () => ReactNode> = {
  'files-account': AccountScene,
  'files-legacy': LegacyScene,
  'files-states': States,
  'files-thread': ThreadScene,
  'files-sent': SentScene,
  'files-edit': EditScene,
  'files-long': LongScene,
  'files-lightbox': LightboxScene,
  'files-published': PublishedScene,
  'files-drop': DropScene,
}
