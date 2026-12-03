import { describe, expect, it } from 'vitest'
import { cleanName, extOfType, FILE_ID, filesPath, glyphOf, hasContent, imageSize, previewable, sameFiles, sameStored, sniffType, tooLarge, validFileRef, validFileRefs, validName, type FileRef } from '../src/shared/files.ts'
import { replay, withoutDeletedWords, type CommentEvent } from '../src/shared/events.ts'
import { validateEvents } from '../src/server/collab.ts'

/**
 * 0.42 P0 (plan specs/42-files-build-plan.md sections 2-3): the shared FileRef module and the event model - sniffing
 * every row of spec 41 section 6's MIME table with plan D2, image headers, names, refs, and replay of files.
 */
const bytes = (...parts: (string | number[])[]) => {
  const out: number[] = []
  for (const p of parts) if (typeof p === 'string') for (const c of p) out.push(c.charCodeAt(0)); else out.push(...p)
  return new Uint8Array(out)
}
const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const png = (w: number, h: number) => bytes([0x89], 'PNG\r\n\x1a\n', be32(13), 'IHDR', be32(w), be32(h), [8, 6, 0, 0, 0])
const gif = (w: number, h: number) => bytes('GIF89a', [w & 255, w >> 8, h & 255, h >> 8], [0, 0, 0])
const jpeg = (w: number, h: number) => bytes([0xff, 0xd8], [0xff, 0xe0, 0, 16], 'JFIF\0', new Array(9).fill(0), [0xff, 0xc0, 0, 17, 8, h >> 8, h & 255, w >> 8, w & 255, 3], new Array(9).fill(0), [0xff, 0xd9])
const webpX = (w: number, h: number) => bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0], [0, 0, 0, 0], [(w - 1) & 255, ((w - 1) >> 8) & 255, (w - 1) >> 16, (h - 1) & 255, ((h - 1) >> 8) & 255, (h - 1) >> 16])
const webpLossy = (w: number, h: number) => bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8 ', [0, 0, 0, 0], [0, 0, 0], [0x9d, 0x01, 0x2a], [w & 255, w >> 8, h & 255, h >> 8])
const webpLossless = (w: number, h: number) => {
  const a = w - 1, b = h - 1
  return bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8L', [0, 0, 0, 0], [0x2f, a & 255, ((a >> 8) & 0x3f) | ((b & 3) << 6), (b >> 2) & 255, (b >> 10) & 0x0f])
}
const id = (c: string) => `f-${c.repeat(64)}`
const ref = (o: Partial<FileRef> = {}): FileRef => ({ id: id('a'), name: 'hero.png', type: 'image/png', size: 1200, w: 640, h: 400, ...o })

describe('sniffType (spec 41 section 6 MIME table, plan D2)', () => {
  it('names each kind by its magic bytes, whatever the name says', () => {
    expect(sniffType(png(1, 1), 'x.png')).toBe('image/png')
    expect(sniffType(png(1, 1), 'x.md')).toBe('image/png')                       // magic wins over the name
    expect(sniffType(jpeg(2, 2), 'photo')).toBe('image/jpeg')
    expect(sniffType(gif(1, 1), 'a.gif')).toBe('image/gif')
    expect(sniffType(webpX(3, 3), 'a.webp')).toBe('image/webp')
    expect(sniffType(bytes('%PDF-1.7\n'), 'doc.html')).toBe('application/pdf')
    expect(sniffType(bytes([0, 0, 0, 24], 'ftypisom', [0, 0, 0, 0]), 'clip.mp4')).toBe('video/mp4')
    expect(sniffType(bytes([0, 0, 0, 20], 'ftypqt  ', [0, 0, 0, 0]), 'clip.mov')).toBe('video/quicktime')
  })
  it('takes ZIP magic only under a listed name: a .jar, .apk or unnamed zip is refused', () => {
    const zip = bytes('PK', [3, 4], new Array(26).fill(0))
    for (const n of ['a.zip', 'b.docx', 'c.XLSX', 'd.pptx', 'e.key', 'f.sketch']) expect(sniffType(zip, n), n).toBe('application/zip')
    for (const n of ['a.jar', 'b.apk', 'c.xpi', 'd', 'e.zip.exe']) expect(sniffType(zip, n), n).toBeNull()
  })
  it('takes text only under a listed extension, valid UTF-8, no NUL - stored as text/plain', () => {
    const t = new TextEncoder()
    for (const n of ['a.md', 'b.txt', 'c.csv', 'd.json', 'e.ts', 'f.tsx', 'g.js', 'h.jsx', 'i.css', 'j.html', 'k.svg']) expect(sniffType(t.encode('héllo <b>x</b>'), n), n).toBe('text/plain')
    expect(sniffType(t.encode('<svg onload=alert(1)>'), 'x.svg')).toBe('text/plain')   // never an image
    expect(sniffType(t.encode('hello'), 'run.sh')).toBeNull()
    expect(sniffType(t.encode('hello'), 'noext')).toBeNull()
    expect(sniffType(bytes('a', [0], 'b'), 'a.txt')).toBeNull()
    expect(sniffType(bytes([0xc3, 0x28]), 'a.txt')).toBeNull()                     // invalid UTF-8
  })
  it('refuses executables, unknown binaries and empty files', () => {
    expect(sniffType(bytes('MZ', [0x90, 0, 3, 0]), 'setup.exe')).toBeNull()
    expect(sniffType(bytes([0x7f], 'ELF', [2, 1, 1]), 'a.png')).toBeNull()
    expect(sniffType(bytes([0xcf, 0xfa, 0xed, 0xfe]), 'a.txt')).toBeNull()       // Mach-O: not UTF-8
    expect(sniffType(new Uint8Array(0), 'a.txt')).toBeNull()
  })
  it('a polyglot is what its magic says, never HTML', () => {
    expect(sniffType(new Uint8Array([...png(1, 1), ...new TextEncoder().encode('<html><script>alert(1)</script>')]), 'x.html')).toBe('image/png')
    expect(sniffType(bytes('GIF89a/*', '*/=alert(1)'), 'x.js')).toBe('image/gif')
  })
})

describe('imageSize - headers only', () => {
  it('reads PNG, GIF, JPEG and the three WebP kinds', () => {
    expect(imageSize(png(640, 400), 'image/png')).toEqual({ w: 640, h: 400 })
    expect(imageSize(gif(33, 17), 'image/gif')).toEqual({ w: 33, h: 17 })
    expect(imageSize(jpeg(1024, 768), 'image/jpeg')).toEqual({ w: 1024, h: 768 })
    // a frame header past 1 MB of metadata is still found (the walk skips whole segments)
    const big = new Uint8Array(2 + 20 * 0x10001 + 10)
    big.set([0xff, 0xd8])
    for (let k = 0; k < 20; k++) big.set([0xff, 0xe1, 0xff, 0xff], 2 + k * 0x10001)
    big.set([0xff, 0xc2, 0, 17, 8, 0, 50, 0, 70, 3], 2 + 20 * 0x10001)
    expect(imageSize(big, 'image/jpeg')).toEqual({ w: 70, h: 50 })
    expect(imageSize(webpX(4000, 3000), 'image/webp')).toEqual({ w: 4000, h: 3000 })
    expect(imageSize(webpLossy(300, 200), 'image/webp')).toEqual({ w: 300, h: 200 })
    expect(imageSize(webpLossless(123, 456), 'image/webp')).toEqual({ w: 123, h: 456 })
  })
  it('fails closed: truncated, zero, a segment length under 2, a scan before any frame header', () => {
    expect(imageSize(png(640, 400).slice(0, 20), 'image/png')).toBeNull()
    expect(imageSize(png(0, 400), 'image/png')).toBeNull()
    expect(imageSize(bytes([0xff, 0xd8, 0xff, 0xe0, 0, 1]), 'image/jpeg')).toBeNull()
    expect(imageSize(bytes([0xff, 0xd8, 0xff, 0xda, 0, 8, 0, 0, 0, 0, 0, 0]), 'image/jpeg')).toBeNull()
    expect(imageSize(bytes([0xff, 0xd8], new Array(64).fill(0xff)), 'image/jpeg')).toBeNull()
  })
  it('a small file claiming a huge picture is over the limit', () => {
    const s = imageSize(png(100_000, 100_000), 'image/png')!
    expect(tooLarge(s)).toBe(true)
    expect(tooLarge({ w: 12_000, h: 4_000 })).toBe(false)
    expect(tooLarge({ w: 12_001, h: 10 })).toBe(true)
    expect(tooLarge({ w: 8_000, h: 7_000 })).toBe(true)                            // 56 MP
  })
})

describe('names (plan D6)', () => {
  it('validName refuses control characters, slashes, direction overrides, dot names and over 200', () => {
    expect(validName('hero.png')).toBe(true)
    expect(validName('Écran d’accueil (v2).png')).toBe(true)
    for (const n of ['', '.', '..', 'a/b.png', 'a\\b.png', 'a\nb', 'x‮gnp.exe', ' lead.png', 'x'.repeat(201)]) expect(validName(n), JSON.stringify(n)).toBe(false)
    expect(validName('x'.repeat(200))).toBe(true)
  })
  it('cleanName makes any input a valid name, keeping the extension when it cuts', () => {
    expect(cleanName('../../etc/passwd', 'text/plain')).toBe('.._.._etc_passwd.txt')
    expect(cleanName('a\\b\u0000c.png', 'image/png')).toBe('a_b_c.png')
    expect(cleanName('', 'image/jpeg')).toBe('file.jpg')
    expect(cleanName('..', 'application/pdf')).toBe('file.pdf')
    const long = cleanName('x'.repeat(300) + '.tsx', 'text/plain')
    expect(long.length).toBe(200)
    expect(long.endsWith('.tsx')).toBe(true)
    const emoji = cleanName('😀'.repeat(150) + '.md', 'text/plain')
    expect(validName(emoji)).toBe(true)
    expect(emoji.endsWith('.md')).toBe(true)
    for (const n of ['a/b', '‮', ' . ', 'x'.repeat(999)]) expect(validName(cleanName(n, 'text/plain')), n).toBe(true)
  })
  it('glyphOf and nameless helpers', () => {
    expect(glyphOf('spec.pdf')).toBe('PDF')
    expect(glyphOf('Button.tsx')).toBe('TSX')
    expect(glyphOf('notes')).toBe('FILE')
    expect(glyphOf('a.sketch')).toBe('FILE')
    expect(extOfType('text/plain')).toBe('txt')
    expect(extOfType('image/jpeg')).toBe('jpg')
    expect(previewable('image/webp')).toBe(true)
    expect(previewable('application/pdf')).toBe(false)
    expect(previewable('image/svg+xml')).toBe(false)
    expect(filesPath('pricing', ref())).toBe(`design/.local/files/pricing/${id('a')}.png`)
  })
})

describe('FileRef checks', () => {
  it('validFileRef: exact keys, each by its grammar', () => {
    expect(validFileRef(ref())).toBe(true)
    expect(validFileRef(ref({ type: 'application/pdf', w: undefined, h: undefined }))).toBe(false)   // keys present, undefined
    const { w: _w, h: _h, ...pdf } = ref({ type: 'application/pdf', name: 'a.pdf' })
    expect(validFileRef(pdf)).toBe(true)
    expect(validFileRef({ ...pdf, w: 10, h: 10 })).toBe(false)                      // w/h only on images
    expect(validFileRef({ ...ref(), url: 'x' })).toBe(false)
    expect(validFileRef(ref({ id: id('A') }))).toBe(false)
    expect(validFileRef(ref({ id: 'f-' + 'a'.repeat(63) }))).toBe(false)
    expect(validFileRef(ref({ type: 'text/html' as any }))).toBe(false)
    expect(validFileRef(ref({ size: 0 }))).toBe(false)
    expect(validFileRef(ref({ size: 1.5 }))).toBe(false)
    expect(validFileRef(ref({ name: 'a/b.png' }))).toBe(false)
    const { h: _x, ...halfSized } = ref()
    expect(validFileRef(halfSized)).toBe(false)
    const { w: _w2, h: _h2, ...unsized } = ref()
    expect(validFileRef(unsized)).toBe(false)                                         // an image always carries its size (D11)
    expect(validFileRef(ref({ w: 20_000, h: 10 }))).toBe(false)                      // over the pixel limit
    expect(validFileRef(null)).toBe(false)
    expect(validFileRef([ref()])).toBe(false)
    expect(FILE_ID.test(id('0'))).toBe(true)
  })
  it('validFileRefs: at most max, no id twice', () => {
    const many = Array.from({ length: 11 }, (_, i) => ref({ id: id(i.toString(16)) }))
    expect(validFileRefs(many.slice(0, 10), 10)).toBe(true)
    expect(validFileRefs(many, 10)).toBe(false)
    expect(validFileRefs([ref(), ref()], 10)).toBe(false)
    expect(validFileRefs('x', 10)).toBe(false)
  })
  it('sameStored, hasContent and sameFiles', () => {
    expect(sameStored(ref(), { type: 'image/png', size: 1200, w: 640, h: 400 })).toBe(true)
    expect(sameStored(ref(), { type: 'image/png', size: 1201, w: 640, h: 400 })).toBe(false)
    expect(sameStored(ref(), { type: 'image/png', size: 1200 })).toBe(false)
    expect(hasContent({ body: '  ' })).toBe(false)
    expect(hasContent({ body: '', files: [ref()] })).toBe(true)
    expect(hasContent({ body: 'hi', files: [] })).toBe(true)
    expect(sameFiles([ref()], [ref()])).toBe(true)
    expect(sameFiles([ref()], [ref({ name: 'other.png' })])).toBe(false)
    expect(sameFiles(undefined, [])).toBe(true)
  })
})

describe('the event model with files (plan section 3)', () => {
  const t0 = 1_800_000_000_000
  const create = (o: Partial<CommentEvent> = {}): CommentEvent => ({ id: 'e1', ts: t0, type: 'create', commentId: 'c1', board: 'b', body: 'look', ...o })
  it('a create and a reply carry their files; a files-only message has no words', () => {
    const [t] = replay([create({ files: [ref()] }), { id: 'e2', ts: t0 + 1, type: 'reply', commentId: 'r1', parentId: 'c1', body: '', files: [ref({ id: id('b') })] }])
    expect(t.files).toEqual([ref()])
    expect(t.replies[0].files?.[0].id).toBe(id('b'))
    expect(t.replies[0].body).toBe('')
  })
  it('an edit with files replaces them and marks the message edited; absent keeps; empty clears', () => {
    const base = create({ files: [ref()] })
    const replaced = replay([base, { id: 'e2', ts: t0 + 5, type: 'edit', commentId: 'c1', files: [ref({ id: id('c') })] }])[0]
    expect(replaced.files?.map((f) => f.id)).toEqual([id('c')])
    expect(replaced.edited).toBe(t0 + 5)
    expect(replaced.body).toBe('look')
    const kept = replay([base, { id: 'e2', ts: t0 + 5, type: 'edit', commentId: 'c1', body: 'look again' }])[0]
    expect(kept.files).toEqual([ref()])
    const cleared = replay([base, { id: 'e2', ts: t0 + 5, type: 'edit', commentId: 'c1', body: 'look', files: [] }])[0]
    expect(cleared.files).toBeUndefined()
    expect(cleared.edited).toBe(t0 + 5)
    const same = replay([base, { id: 'e2', ts: t0 + 5, type: 'edit', commentId: 'c1', files: [ref()] }])[0]
    expect(same.edited).toBeUndefined()
  })
  it('replay ignores malformed files (an old or hand-edited log never breaks a reader)', () => {
    const [t] = replay([create({ files: [{ id: '../x', name: 'a', type: 'text/html', size: 1 } as any, ref()] })])
    expect(t.files).toEqual([ref()])
    expect(replay([create({ files: 'nope' as any })])[0].files).toBeUndefined()
  })
  it('a deleted message drops its files - in replay and in what a page is sent', () => {
    const del: CommentEvent = { id: 'e9', ts: t0 + 9, type: 'delete', commentId: 'c1' }
    const reply: CommentEvent = { id: 'e2', ts: t0 + 1, type: 'reply', commentId: 'r1', parentId: 'c1', body: 'ok' }
    const [t] = replay([create({ files: [ref()] }), reply, del])
    expect(t.deleted).toBe(true)
    expect(t.files).toBeUndefined()
    const shown = withoutDeletedWords(create({ files: [ref()] }), new Set(['c1']))
    expect(shown.files).toBeUndefined()
    expect(JSON.parse(JSON.stringify(shown)).files).toBeUndefined()
  })
})

describe('a published server takes files from 0.43 (plan specs/43 section 4)', () => {
  it('validateEvents: files on a comment, a reply or an edit, at most 10; words or files on every message', () => {
    const u = { email: 'a@b.co' } as any
    const ev = { id: 'ev-12345678', ts: Date.now(), type: 'create', commentId: 'cm-12345678', board: 'b', body: 'hi', author: { email: 'a@b.co' }, files: [ref()] } as CommentEvent
    expect(validateEvents([ev], [], u, 'b')).toBeNull()
    expect(validateEvents([{ ...ev, body: undefined }], [], u, 'b')).toBeNull()
    expect(validateEvents([{ ...ev, body: ' ', files: [] }], [], u, 'b')).toBe('a comment needs words or files')
    expect(validateEvents([{ ...ev, files: Array.from({ length: 11 }, (_, i) => ref({ id: 'f-' + String(i).padStart(64, '0') })) }], [], u, 'b')).toBe('Over 10 files')
    expect(validateEvents([{ ...ev, files: [{ ...ref(), type: 'text/html' } as any] }], [], u, 'b')).toMatch(/not one this canvas stored/)
    expect(validateEvents([ev, { id: 'ev-22345678', ts: Date.now(), type: 'resolve', commentId: 'cm-12345678', files: [ref()] } as CommentEvent], [], u, 'b')).toBe('files ride only on a comment, a reply or an edit')
    const { files: _f, ...plain } = ev
    expect(validateEvents([plain], [], u, 'b')).toBeNull()
  })
})

describe('0.43 contract: the files capability and the app download marker (plan specs/43)', () => {
  it('parseFilesCap keeps uploads, gen and mineFull only when well-formed', async () => {
    const { parseFilesCap } = await import('../src/shared/files.ts')
    expect(parseFilesCap({ max: 10, perMessage: 10, uploads: 2, gen: 'ab-12', full: true, mineFull: true })).toEqual({ max: 10, perMessage: 10, uploads: 2, gen: 'ab-12', full: true, mineFull: true })
    expect(parseFilesCap({ max: 10, perMessage: 10, uploads: 0, gen: 'a/b', full: 'yes', mineFull: 1 })).toEqual({ max: 10, perMessage: 10 })
    expect(parseFilesCap({ max: 0, perMessage: 10 })).toBeUndefined()
    expect(parseFilesCap([1])).toBeUndefined()
    expect(parseFilesCap(null)).toBeUndefined()
  })
  it('downloadMode: the marker means direct, an older app hidden, a browser fetch', async () => {
    const { downloadMode } = await import('../src/shared/files.ts')
    const app = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Marver/1.3.1 Chrome/140.0.0.0 Electron/45.0.0 Safari/537.36'
    expect(downloadMode(app)).toBe('hidden')
    expect(downloadMode(app.replace('Marver/', 'MarverDev/'))).toBe('hidden')
    expect(downloadMode(app + ' MarverFiles/1')).toBe('direct')
    expect(downloadMode(app.replace('Marver/1.3.1', 'Marver/0.92.0') + ' MarverFiles/1')).toBe('direct')
    expect(downloadMode(app + ' MarverFiles/12')).toBe('hidden')
    expect(downloadMode('Mozilla/5.0 (Macintosh) AppleWebKit/537.36 Chrome/140.0.0.0 Safari/537.36')).toBe('fetch')
    expect(downloadMode('Mozilla/5.0 Marver/1.0.0 Safari/537.36')).toBe('fetch')
  })
})

describe('0.43 security review F1: a saved name follows its stored type', () => {
  it('a script that sniffs as a PDF or a video never saves under its own extension', async () => {
    const { cleanName, savedName, sniffType } = await import('../src/shared/files.ts')
    const enc = (s: string) => new TextEncoder().encode(s)
    const mp4 = sniffType(enc(':;  ftyp\necho pwned\n'), 'Open me.command')!
    expect(mp4).toBe('video/mp4')
    expect(cleanName('Open me.command', mp4)).toBe('Open me.command.mp4')
    expect(cleanName('fix.bat', sniffType(enc('%PDF-\r\necho hi'), 'fix.bat')!)).toBe('fix.bat.pdf')
    expect(cleanName('x.html', 'image/png')).toBe('x.html.png')
    expect(cleanName('notes.md', 'text/plain')).toBe('notes.md')
    expect(cleanName('Photo.JPEG', 'image/jpeg')).toBe('Photo.JPEG')
    expect(cleanName('deck.key', 'application/zip')).toBe('deck.key')
    expect(cleanName('clip.m4v', 'video/mp4')).toBe('clip.m4v')
    expect(savedName('shot', 'image/png')).toBe('shot.png')
    // the cut keeps the extension the type gave
    const long = cleanName('a'.repeat(250) + '.command', 'video/mp4')
    expect(long.endsWith('.mp4')).toBe(true)
    expect(long.length).toBeLessThanOrEqual(200)
  })
})
