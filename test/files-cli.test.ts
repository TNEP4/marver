import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { appendEvents, readLog, type CommentEvent } from '../src/server/comments.ts'
import { filesPath, type FileRef } from '../src/shared/files.ts'
import { CLI } from './dev-server.ts'

// 0.42 files (plan specs/42-files-build-plan.md section 6, package A): the REAL CLI from dist/ - `marver comments reply
// <thread> --file a.png --file b.md` stores each file through the store's write path and appends one reply carrying
// their FileRefs; a refused file stops the command before anything is written; `list` names the files and `--json`
// gives each one's path (null once the blob is gone).

const THREAD = 'thread-files-0001'
let root: string
const dir = () => join(root, 'design', 'comments')
const log = () => readLog(dir(), 'main')
const marver = (...args: string[]) => {
  const r = spawnSync(process.execPath, [CLI, 'comments', ...args, '--root', root], { cwd: root, encoding: 'utf8', timeout: 60_000, env: { ...process.env, MARVER_NO_TEXTURES: '1' } })
  return { code: r.status, out: r.stdout, err: r.stderr }
}

/** A real 3 x 2 PNG: signature, IHDR, one IDAT, IEND - CRCs included. */
function png(w = 3, h = 2): Buffer {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0 })
  const crc = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = crcTable[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
  const chunk = (type: string, data: Buffer) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]) }
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.alloc((w * 3 + 1) * h, 0x7f); for (let y = 0; y < h; y++) raw[y * (w * 3 + 1)] = 0
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
const idOf = (b: Buffer) => `f-${createHash('sha256').update(b).digest('hex')}`

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mv-files-cli-'))
  for (const p of ['design/boards', 'design/.local', 'design/scenes/demo']) mkdirSync(join(root, p), { recursive: true })
  writeFileSync(join(root, 'design/.local/profile.json'), JSON.stringify({ name: 'Nic', email: 'nic@test.dev' }))
  writeFileSync(join(root, 'design/boards/main.json'), JSON.stringify({ version: 1, nodes: [{ key: 'hero', frame: 'demo/hero' }] }))
  writeFileSync(join(root, 'design/scenes/demo/hero.tsx'), 'export default () => <h1>Hero</h1>')
  appendEvents(dir(), 'main', [{ id: 'ev-thread-files-0001', ts: Date.now() - 1000, type: 'create', commentId: THREAD, board: 'main', frame: 'demo/hero', author: { email: 'nic@test.dev', name: 'Nic' }, body: 'The hero needs a better picture' }])
  writeFileSync(join(root, 'a.png'), png())
  writeFileSync(join(root, 'b.md'), '# Notes\n\nUse the warmer crop.\n')
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('marver comments reply --file', () => {
  it('stores both files (blobs and sidecars) and appends one reply carrying exactly their refs - no --body needed', () => {
    const r = marver('reply', THREAD, '--file', 'a.png', '--file', 'b.md')
    expect(r.err).toBe('')
    expect(r.code).toBe(0)
    expect(r.out).toContain(`replied to ${THREAD}`)
    expect(r.out).toContain('with 2 files')
    const ev = log().at(-1)!
    expect(ev).toMatchObject({ type: 'reply', parentId: THREAD, board: 'main', body: '' })
    const files = ev.files as FileRef[]
    const pngBytes = readFileSync(join(root, 'a.png')), mdBytes = readFileSync(join(root, 'b.md'))
    expect(files).toEqual([
      { id: idOf(pngBytes), name: 'a.png', type: 'image/png', size: pngBytes.length, w: 3, h: 2 },
      { id: idOf(mdBytes), name: 'b.md', type: 'text/plain', size: mdBytes.length },
    ])
    // each blob under the board by its hash, the stored extension from the sniffed type, its sidecar beside it
    expect(readFileSync(join(root, filesPath('main', files[0])))).toEqual(pngBytes)
    expect(filesPath('main', files[1])).toBe(`design/.local/files/main/${files[1].id}.txt`)
    expect(readFileSync(join(root, filesPath('main', files[1])))).toEqual(mdBytes)
    expect(JSON.parse(readFileSync(join(root, 'design/.local/files/main', `${files[0].id}.json`), 'utf8'))).toEqual({ type: 'image/png', size: pngBytes.length, w: 3, h: 2 })
    expect(JSON.parse(readFileSync(join(root, 'design/.local/files/main', `${files[1].id}.json`), 'utf8'))).toEqual({ type: 'text/plain', size: mdBytes.length })
  })

  it('a refused file stops the command with its reason and nothing is appended (an .exe, a sparse file over 25 MB)', () => {
    const before = JSON.stringify(log())
    writeFileSync(join(root, 'tool.exe'), Buffer.concat([Buffer.from('MZ'), Buffer.alloc(200, 0x90)]))
    const exe = marver('reply', THREAD, '--body', 'see the tool', '--file', 'a.png', '--file', 'tool.exe')
    expect(exe.code).not.toBe(0)
    expect(exe.err).toContain("tool.exe: Can't attach")
    expect(JSON.stringify(log())).toBe(before)

    const big = join(root, 'huge.png')
    // sparse: 26 MB on paper, a few blocks on disk
    writeFileSync(big, png()); truncateSync(big, 26 * 2 ** 20)
    const over = marver('reply', THREAD, '--file', 'huge.png')
    expect(over.code).not.toBe(0)
    expect(over.err).toContain('huge.png: Over 25 MB')
    expect(JSON.stringify(log())).toBe(before)

    const none = marver('reply', THREAD, '--file', 'nowhere.png')
    expect(none.code).not.toBe(0)
    expect(none.err).toContain('nowhere.png: no file there')
    expect(JSON.stringify(log())).toBe(before)
  })

  it('--file with any other action is refused, with nothing written', () => {
    const before = JSON.stringify(log())
    for (const args of [['new', 'demo/hero', '--body', 'look', '--on', 'Hero', '--file', 'a.png'], ['new', '--thread', THREAD, '--body', 'more', '--file', 'a.png'], ['resolve', THREAD, '--file', 'a.png']]) {
      const r = marver(...args)
      expect(r.code).not.toBe(0)
      expect(r.err).toContain('--file attaches files to a reply only')
    }
    expect(JSON.stringify(log())).toBe(before)
    expect(existsSync(join(root, 'design/.local/files'))).toBe(false)
  })

  it('a reply with neither words nor files is refused with its usage', () => {
    const r = marver('reply', THREAD)
    expect(r.code).not.toBe(0)
    expect(r.err).toContain('--file <path>')
  })
})

describe('marver comments list: files', () => {
  it('names each message\'s files in the text and gives files[].path in --json - null once the blob is gone', () => {
    const pngBytes = png(), mdBytes = readFileSync(join(root, 'b.md'))
    expect(marver('reply', THREAD, '--body', 'two takes', '--file', 'a.png', '--file', 'b.md').code).toBe(0)
    const text = marver('list')
    expect(text.code).toBe(0)
    expect(text.out).toContain('[2 files: a.png, b.md]')

    const listed = () => JSON.parse(marver('list', '--json').out) as { id: string; files?: unknown; replies: { files?: (FileRef & { path: string | null })[] }[] }[]
    const [t] = listed()
    expect(t.id).toBe(THREAD)
    expect(t.files).toBeUndefined()
    const [a, b] = t.replies[0].files!
    expect(a).toEqual({ id: idOf(pngBytes), name: 'a.png', type: 'image/png', size: pngBytes.length, w: 3, h: 2, path: `design/.local/files/main/${idOf(pngBytes)}.png` })
    expect(b).toEqual({ id: idOf(mdBytes), name: 'b.md', type: 'text/plain', size: mdBytes.length, path: `design/.local/files/main/${idOf(mdBytes)}.txt` })

    // a clone of the repo has the comments, not their files: the path is null, the ref still listed
    unlinkSync(join(root, a.path!))
    const [again] = listed()
    expect(again.replies[0].files!.map((f) => f.path)).toEqual([null, b.path])
  })

  it('a thread whose first message has files names them after its words', () => {
    const ref: FileRef = { id: `f-${'1'.repeat(64)}`, name: 'hero.png', type: 'image/png', size: 10, w: 2, h: 2 }
    const ev: CommentEvent = { id: 'ev-thread-files-0002', ts: Date.now(), type: 'create', commentId: 'thread-files-0002', board: 'main', frame: 'demo/hero', author: { email: 'nic@test.dev', name: 'Nic' }, body: 'this one', files: [ref] }
    appendEvents(dir(), 'main', [ev])
    const text = marver('list')
    expect(text.out).toMatch(/thread-files-0002 on demo\/hero.* - Nic: this one \[1 file: hero\.png\]/)
    const t = (JSON.parse(marver('list', '--json').out) as { id: string; files?: { path: string | null }[] }[]).find((x) => x.id === 'thread-files-0002')!
    expect(t.files).toEqual([{ ...ref, path: null }])   // no blob on this machine
  })
})
