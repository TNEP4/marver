import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { portInUse } from '../src/server/exclusive.ts'
import { FILES_CAP_QUERY } from '../src/shared/files.ts'

/**
 * 0.42 files (plan specs/42-files-build-plan.md section 9, real dev and published rows) - package C's file; only package
 * C edits it. A real `marver dev` and a real Chrome: a PNG pasted (a synthetic ClipboardEvent carrying a File), a file
 * dropped on a thread (a synthetic DragEvent), files picked through the + (`DOM.setFileInputFiles`), a files-only
 * send, an edit that changes the files, a reload that keeps the draft's chips, a blob deleted on disk before the send
 * ("Upload again"), Backspace on a chip, the 11th file refused; stray drops on the canvas and on a frame never navigate
 * (a real drag, `Input.dispatchDragEvent`) and a drawing open for editing still takes its own drop (plan D9); the
 * lightbox's keys. Then one built and served (published) canvas whose comments name files it does not have: since 0.43
 * the + is there and those files read "Not on this canvas" once the server answers 404 (the whole published flow is
 * test/files-published-browser.test.ts). The upload cases need the store (package S): on a dev server that announces no
 * `files` they skip, saying so. Skips without Chrome.
 *
 * 0.43 (plan specs/43-files-published-build-plan.md section 8, part 1 - the dev server's half): uploads go through
 * `mvXhr` (an XHR, never a fetch) and name no account locally; `mvXhr` keeps `mvFetch`'s guards (a stopped canvas
 * answers itself and sends nothing; another canvas's `x-mv-elsewhere` stops the page) and reports the body's progress;
 * a real upload's ring fills under a slow uplink; a 507 `mine` turns the chip and the + at once.
 */

// ---- a real PNG, made here: the store sniffs and sizes the bytes ----------------------------------------------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type: string, data: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]) }
/** a w × h RGB PNG in one colour (`seed` changes the colour, so the bytes - and the id - differ) */
function png(w: number, h: number, seed = 0): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) { row[1 + x * 3] = (40 + seed * 37) & 255; row[2 + x * 3] = (120 + seed * 53) & 255; row[3 + x * 3] = (200 + seed * 71) & 255 }
  const raw = Buffer.concat(Array.from({ length: h }, () => row))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
}
/** a w × h RGB PNG of noise: incompressible, so its size is about w × h × 3 (a slow upload's bytes) */
function noisePng(w: number, h: number): Buffer {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  const raw = Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), randomBytes(w * 3)])))
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const el = (id: string, x: number, y: number, extra: Record<string, unknown> = {}) => ({
  id, type: 'rectangle', x, y, width: 180, height: 90, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, ...extra,
})
const DRAWING = {
  type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, title: 'Flow', size: { w: 960, h: 640 } },
  elements: [el('cart', 80, 200, { index: 'a0' })], appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {},
}
const PLAIN = `export const meta = { title: 'Plain', viewport: 'laptop' }
export default () => <main style={{ margin: 0, padding: 24, font: '16px system-ui' }}><h1 style={{ margin: 0 }}>Plain</h1><p>Pay now with card</p></main>
`
const seedThread = (id: string, body: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  id: `seed-${id}`, ts: Date.now() - 3_600_000, type: 'create', commentId: id, board: 'main', nodeKey: 'p1', frame: 'app/plain',
  anchor: { el: { semantics: { quote: 'Pay now with card' } } }, author: { name: 'Maya', email: 'maya@studio.test' }, body, ...extra,
})

describe('files in comments on a real marver dev (0.42)', () => {
  let root = '', dev: Dev | undefined, b: Browser | null = null, s = '', filesOn = false
  const requests: string[] = []
  const log = () => readFileSync(join(root, 'design/comments/main.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
  const blobDir = () => join(root, 'design/.local/files/main')

  beforeAll(async () => {
    root = fixtureRoot('mv-files-c-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/app/plain.tsx': PLAIN,
      'design/scenes/sketches/flow.excalidraw': JSON.stringify(DRAWING),
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [
        { key: 'p1', frame: 'app/plain', x: 0, y: 0, w: 640, h: 400 },
        { key: 'n_flow', frame: 'sketches/flow', x: 0, y: 520, w: 640, h: 427 },
      ] }),
      'design/comments/main.jsonl': [seedThread('thread-1', 'The avatars overlap too much'), seedThread('thread-2', 'A second thread'),
        seedThread('thread-3', 'Twice the same file'), seedThread('thread-4', 'Added while sending'), seedThread('thread-5', 'Closed while uploading'),
        seedThread('thread-6', 'A file with a menu')].join('\n') + '\n',
      'shot-a.png': '', 'shot-b.png': '',
    })
    writeFileSync(join(root, 'shot-a.png'), png(64, 40, 1))
    writeFileSync(join(root, 'shot-b.png'), png(48, 48, 2))
    dev = await startDev(root)
    const caps = await fetch(`${dev.origin}/__mv/api/capabilities?${FILES_CAP_QUERY}`).then((r) => r.json()).catch(() => ({}))
    filesOn = !!caps?.files
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
    await b.send('Network.enable', {}, s)
    await b.send('Page.enable', {}, s)
    b.on((m) => { if (m.method === 'Network.requestWillBeSent' && m.sessionId === s) requests.push(m.params.request.url) })
    // dev asks before a tab with unsent words leaves (its own guard): answered "leave", as a person might - the words
    // and the chips are kept in the drafts, which is what the reload case checks
    b.on((m) => { if (m.method === 'Page.javascriptDialogOpening' && m.sessionId === s) void b!.send('Page.handleJavaScriptDialog', { accept: true }, s) })
  }, 120_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    await dev?.stop()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // a page reload (Vite's first optimisation) can land mid-eval: retried
  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(150) } throw new Error(`timed out: ${x}`) }
  const key = async (k: string, code: string, vk: number, modifiers = 0) => {
    for (const type of ['rawKeyDown', 'keyUp']) await b!.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, s)
    await sleep(100)
  }
  const box = (sel: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
  const clickAt = async (x: number, y: number, count = 1) => {
    await b!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s)
    for (const type of ['mousePressed', 'mouseReleased']) await b!.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: count }, s)
    await sleep(150)
  }
  const click = async (sel: string) => { const r = await box(sel); await clickAt(r.x + r.w / 2, r.y + r.h / 2) }
  const skipUnlessFiles = (ctx: { skip(why?: string): void }) => { if (!b) return ctx.skip('no Chrome'); if (!filesOn) ctx.skip('this dev server stores no files yet (package S not merged): the capability is off') }

  /** Open a thread from a real load, its reply box ready; the page's File maker installed. */
  async function openThread(id: string) {
    await b!.go(s, 'about:blank')
    await b!.go(s, `${dev!.origin}/#/b/main?c=${id}`)
    await until(`!!document.querySelector('.cm-card[data-thread="${id}"] .cm-compose textarea')`, 45_000)
    await ev(`(window.__mkFile = (name, b64, type = '') => new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type }), 1)`)
  }
  const b64 = (buf: Buffer) => buf.toString('base64')
  /** paste files into the open card's reply box, as ⌘V with a screenshot on the clipboard does */
  const paste = (files: [string, Buffer][], sel = '.cm-card .cm-compose textarea') => ev(`(() => {
    const dt = new DataTransfer()
    for (const [n, d] of ${JSON.stringify(files.map(([n, d]) => [n, b64(d)]))}) dt.items.add(window.__mkFile(n, d, 'image/png'))
    const t = document.querySelector(${JSON.stringify(sel)}); t.focus()
    t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    return 1
  })()`)
  const chips = (sel = '.cm-card .cm-compose') => ev(`[...document.querySelectorAll('${sel} .cm-fchip')].map((c) => ({ state: c.dataset.state, why: c.querySelector('.why')?.textContent ?? null, name: c.querySelector('.nm')?.textContent }))`)
  const typeInto = async (words: string, sel = '.cm-card .cm-compose textarea') => { await ev(`document.querySelector(${JSON.stringify(sel)}).focus(), 1`); await b!.send('Input.insertText', { text: words }, s); await sleep(100) }

  it('a pasted PNG uploads at once (a chip, then stored), then sends files-only: the reply carries the server\'s FileRef and the blob is on disk', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-1')
    await paste([['Screenshot 15.03.png', png(64, 40, 1)]])
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    const put = requests.find((u) => /\/__mv\/api\/files\/main\/f-[0-9a-f]{64}/.test(u))
    expect(put).toBeTruthy()
    // send waits for nothing now: files only
    expect(await ev(`document.querySelector('.cm-card .cm-compose .cm-send').disabled`)).toBe(false)
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 0`)
    const reply = log().find((e) => e.type === 'reply' && e.parentId === 'thread-1' && e.files?.length)
    expect(reply.body).toBe('')
    const ref = reply.files[0]
    expect(ref).toMatchObject({ id: `f-${sha(png(64, 40, 1))}`, name: 'Screenshot 15.03.png', type: 'image/png', w: 64, h: 40 })
    expect(existsSync(join(blobDir(), `${ref.id}.png`))).toBe(true)
    // the sent picture shows under the message, at the card's width
    await until(`!!document.querySelector('.cm-card .cm-files .one img')`)
  }, 120_000)

  it('a file dropped on a thread card attaches there (the veil over the card, never the canvas); + picks files through the input', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-2')
    await ev(`(() => {
      const dt = new DataTransfer(); dt.items.add(window.__mkFile('drop.png', ${JSON.stringify(b64(png(32, 32, 3)))}, 'image/png'))
      const card = document.querySelector('.cm-card'); const r = card.getBoundingClientRect()
      for (const t of ['dragenter', 'dragover']) card.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.x + 40, clientY: r.y + 40 }))
      window.__dropDt = dt
      return 1
    })()`)
    await until(`!!document.querySelector('.cm-card [data-drop-veil]')`, 3000)
    await ev(`document.querySelector('.cm-card').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__dropDt })), 1`)
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    // the + : a real file input, files set as a person's choice would
    const doc = await b!.send('DOM.getDocument', { depth: 0 }, s)
    const { nodeId } = await b!.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.cm-card .cm-compose input[type=file]' }, s)
    await b!.send('DOM.setFileInputFiles', { nodeId, files: [join(root, 'shot-b.png')] }, s)
    await until(`[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')].filter((c) => c.dataset.state === 'stored').length === 2`, 15_000)
    // Backspace in the empty field removes the last chip
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Backspace', 'Backspace', 8)
    expect((await chips()).map((c: any) => c.name)).toEqual(['drop.png'])
  }, 120_000)

  it('a reload keeps the draft\'s stored chips beside its words; a blob deleted on disk before the send marks its chip "Upload again", words and other chips kept; a retry sends it', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-2')
    // thread-2's draft from the case before: drop.png
    await typeInto('With the logo sizes')
    await paste([['Logo sizes.png', png(40, 40, 4)]])
    await until(`[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')].every((c) => c.dataset.state === 'stored') && document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 2`, 15_000)
    await openThread('thread-2')
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 2`, 10_000)
    expect(await ev(`document.querySelector('.cm-card .cm-compose textarea').value`)).toBe('With the logo sizes')
    // Logo sizes.png came back from the draft (its bytes are not in this page any more): taken off, and pasted again
    await click('.cm-card .cm-compose .cm-fchip:nth-child(2) .x')
    await paste([['Logo sizes.png', png(40, 40, 4)]])
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 2`, 15_000)
    // the server loses Logo sizes.png before the message goes
    const id = `f-${sha(png(40, 40, 4))}`
    unlinkSync(join(blobDir(), `${id}.png`))
    try { unlinkSync(join(blobDir(), `${id}.json`)) } catch { /* sidecar kept or not: the blob is gone */ }
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await until(`[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')].some((c) => c.dataset.state === 'failed' && c.querySelector('.why')?.textContent === 'Upload again')`, 10_000)
    expect(await ev(`document.querySelector('.cm-card .cm-compose textarea').value`)).toBe('With the logo sizes')
    expect((await chips()).map((c: any) => c.state)).toEqual(['stored', 'failed'])
    expect(log().some((e) => e.body === 'With the logo sizes')).toBe(false)
    // a click on the chip sends its bytes again; then the message goes
    await click('.cm-card .cm-compose .cm-fchip[data-state="failed"]')
    await until(`[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')].every((c) => c.dataset.state === 'stored')`, 15_000)
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await until(`document.querySelector('.cm-card .cm-compose textarea').value === ''`)
    expect(log().find((e) => e.body === 'With the logo sizes').files.map((f: any) => f.name)).toEqual(['drop.png', 'Logo sizes.png'])
  }, 120_000)

  it('the 11th file in one message is refused "Over 10 files"; the ten upload', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-1')
    await paste(Array.from({ length: 11 }, (_, i) => [`Votes ${i + 1}.png`, png(16, 16, 10 + i)] as [string, Buffer]))
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 10`, 30_000)
    const c = await chips()
    expect(c.length).toBe(11)
    expect(c[10]).toMatchObject({ state: 'refused', why: 'Over 10 files' })
    // clear them for the cases after
    for (let i = 0; i < 11; i++) { await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`); await key('Backspace', 'Backspace', 8) }
    expect((await chips()).length).toBe(0)
  }, 120_000)

  it('editing my message opens its files as chips; removing one and saving sends an edit whose files replace the list; the message reads edited', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-1')
    await typeInto('Two pictures')
    await paste([['one.png', png(30, 20, 20)], ['two.png', png(20, 30, 21)]])
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 2`, 15_000)
    await key('Enter', 'Enter', 13)
    await until(`!![...document.querySelectorAll('.cm-card .cm-msg')].find((m) => m.textContent.includes('Two pictures'))?.querySelector('.grid')`)
    const msg = log().find((e) => e.body === 'Two pictures').commentId
    // the lightbox: a click on the second picture, ← → and esc
    await click(`[data-msg="${msg}"] .grid > button:nth-child(2)`)
    await until(`!!document.querySelector('[data-lightbox]')`, 3000)
    expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('2 / 2')
    await key('ArrowLeft', 'ArrowLeft', 37)
    expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('1 / 2')
    await key('Escape', 'Escape', 27)
    await until(`!document.querySelector('[data-lightbox]')`, 3000)
    expect(await ev(`!!document.querySelector('.cm-card[data-thread="thread-1"]')`)).toBe(true)   // esc closed the lightbox only
    // edit: remove two.png, save
    await ev(`document.querySelector('[data-edit="${msg}"]').click(), 1`)
    await until(`document.querySelectorAll('.cm-editing .cm-fchip').length === 2`)
    expect(await ev(`document.querySelector('.cm-editing .cm-send').disabled`)).toBe(true)
    await click('.cm-editing .cm-fchip:nth-child(2) .x')
    expect(await ev(`document.querySelector('.cm-editing .cm-send').disabled`)).toBe(false)
    await click('.cm-editing .cm-send')
    await until(`!document.querySelector('.cm-editing')`)
    const edit = log().filter((e) => e.type === 'edit' && e.commentId === msg).pop()
    expect(edit.files.map((f: any) => f.name)).toEqual(['one.png'])
    await until(`!![...document.querySelectorAll('.cm-card .cm-msg')].find((m) => m.textContent.includes('Two pictures'))?.querySelector('.cm-edited')`)
  }, 120_000)

  it('a sent file\'s ⋯ menu in the real app: Esc and an outside press close the menu, never the thread; the keyboard reaches its items (focus, arrows, Tab out, focus back on ⋯); Download fetches once', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-6')
    await ev(`(() => {
      const dt = new DataTransfer(); dt.items.add(window.__mkFile('notes.txt', ${JSON.stringify(b64(Buffer.from('the words of the notes\n')))}, 'text/plain'))
      const t = document.querySelector('.cm-card .cm-compose textarea'); t.focus()
      t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
      return 1
    })()`)
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await until(`!!document.querySelector('.cm-card[data-thread="thread-6"] .cm-msg [data-sent-chip]')`)
    const id = await ev(`document.querySelector('.cm-card .cm-msg [data-sent-chip]').dataset.sentChip`)
    const dots = `.cm-card .cm-msg [data-sent-chip="${id}"] [data-file-dots]`
    const card = `!!document.querySelector('.cm-card[data-thread="thread-6"]')`
    const focused = (sel: string) => ev(`document.activeElement === document.querySelector(${JSON.stringify(sel)})`)
    const press = async (k: string, code: string, vk: number, modifiers = 0, text?: string) => {
      await b!.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers, ...(text ? { text } : {}) }, s)
      await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, modifiers }, s)
      await sleep(150)
    }
    // Esc closes the menu only: the App's own Esc (close the thread) never sees it
    await click(dots)
    await until(`!!document.querySelector('[data-file-menu]')`, 3000)
    await press('Escape', 'Escape', 27)
    await until(`!document.querySelector('[data-file-menu]')`, 3000)
    await sleep(300)
    expect(await ev(card)).toBe(true)
    // a press outside the menu and its chip (the thread's words) closes the menu, the thread stays
    await click(dots)
    await until(`!!document.querySelector('[data-file-menu]')`, 3000)
    const words = await box('.cm-card[data-thread="thread-6"] .cm-body')
    await clickAt(words.x + 4, words.y + words.h / 2)
    await until(`!document.querySelector('[data-file-menu]')`, 3000)
    expect(await ev(card)).toBe(true)
    // the keyboard: Enter on ⋯ opens it with its first item focused; ↓ moves and wraps; ⇧Tab before the first is ⋯ again
    await ev(`document.querySelector(${JSON.stringify(dots)}).focus(), 1`)
    await press('Enter', 'Enter', 13, 0, '\r')
    await until(`!!document.querySelector('[data-file-menu]')`, 3000)
    expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Download', 'Copy'])
    expect(await focused('[data-file-menu] button:first-child')).toBe(true)
    await press('ArrowDown', 'ArrowDown', 40)
    expect(await focused('[data-file-menu] button:last-child')).toBe(true)
    await press('ArrowDown', 'ArrowDown', 40)
    expect(await focused('[data-file-menu] button:first-child')).toBe(true)
    await press('Tab', 'Tab', 9, 8)
    await until(`!document.querySelector('[data-file-menu]')`, 3000)
    expect(await focused(dots)).toBe(true)
    // Esc from inside the menu gives the focus back to ⋯, the thread open
    await press('Enter', 'Enter', 13, 0, '\r')
    await until(`!!document.querySelector('[data-file-menu]')`, 3000)
    await press('Escape', 'Escape', 27)
    await until(`!document.querySelector('[data-file-menu]')`, 3000)
    expect(await focused(dots)).toBe(true)
    expect(await ev(card)).toBe(true)
    // Enter on Download: the file fetched once, the focus back on ⋯, the thread open
    const gets = () => requests.filter((u) => u.includes(`/api/files/main/${id}`)).length
    const before = gets()
    await press('Enter', 'Enter', 13, 0, '\r')
    await until(`!!document.querySelector('[data-file-menu]')`, 3000)
    await press('Enter', 'Enter', 13, 0, '\r')
    await until(`!document.querySelector('[data-file-menu]')`, 3000)
    const t0 = Date.now()
    while (gets() === before && Date.now() - t0 < 5000) await sleep(100)
    await sleep(500)
    expect(gets() - before).toBe(1)
    expect(await focused(dots)).toBe(true)
    expect(await ev(card)).toBe(true)
  }, 120_000)

  /** The draft on disk for a composer key (`r:<thread>`): its storage key and its record. */
  const keptDraft = (key: string) => ev(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('mv-draft-files:${key}:') || x === 'mv-draft-files:${key}'); return k ? { key: k, rec: JSON.parse(localStorage.getItem(k)) } : null })()`)
  /** Hold the next `method` request matching `pattern` (the Fetch domain) until `release()`; the others go on. */
  const holdNext = async (pattern: string, method: string) => {
    let got: (id: string) => void = () => {}
    const paused = new Promise<string>((r) => { got = r })
    let held = ''
    const off = b!.on((m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== s) return
      if (!held && m.params.request.method === method) { held = m.params.requestId; got(held); return }
      void b!.send('Fetch.continueRequest', { requestId: m.params.requestId }, s).catch(() => {})
    })
    await b!.send('Fetch.enable', { patterns: [{ urlPattern: pattern, requestStage: 'Request' }] }, s)
    return {
      paused,
      release: async () => { await b!.send('Fetch.continueRequest', { requestId: await paused }, s); off(); await b!.send('Fetch.disable', {}, s) },
    }
  }

  it('the same bytes attached twice (under another name too) are one chip - in the field, in the draft on disk and in the message; a kept draft naming a file twice or holding a bad entry keeps its good files', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-3')
    const same = png(36, 24, 30)
    await paste([['same.png', same], ['same copy.png', same]])
    await until(`(() => { const c = [...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')]; return c.length === 1 && c[0].dataset.state === 'stored' })()`, 15_000)
    // once more, later: still one
    await paste([['again.png', same]])
    await sleep(1500)
    expect((await chips()).map((c: any) => c.state)).toEqual(['stored'])
    const kept = await keptDraft('r:thread-3')
    expect(kept.rec.files.length).toBe(1)
    expect(kept.rec.files[0].id).toBe(`f-${sha(same)}`)
    // it sends (the server would refuse one id twice)
    await typeInto('Once')
    await key('Enter', 'Enter', 13)
    await until(`document.querySelector('.cm-card .cm-compose textarea').value === ''`)
    const sent = log().find((e) => e.body === 'Once')
    expect(sent.files.map((f: any) => f.id)).toEqual([`f-${sha(same)}`])
    // a kept draft (an older page's, a hand-edited one) naming that file twice, and an entry that is no FileRef: only the
    // bad entries go - the good file comes back after a reload
    await ev(`localStorage.setItem(${JSON.stringify(kept.key)}, ${JSON.stringify(JSON.stringify({ ...kept.rec, files: [sent.files[0], sent.files[0], { id: 'f-nope', name: 'x' }] }))}), 1`)
    await openThread('thread-3')
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 1`, 10_000)
    expect((await chips()).length).toBe(1)
    expect((await keptDraft('r:thread-3')).rec.files.map((f: any) => f.id)).toEqual([`f-${sha(same)}`])
    // clear it for the cases after
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Backspace', 'Backspace', 8)
  }, 120_000)

  it('a send on its way locks its files: nothing attached or removed until the answer, which clears exactly the files it took', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-4')
    const first = png(26, 26, 40)
    await paste([['first.png', first]])
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    // the POST waits; meanwhile a file comes through the input, and the chip's × is looked for (Codex r3/r4)
    const post = await holdNext('*/__mv/api/comments/*', 'POST')
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await post.paused
    await until(`document.querySelector('.cm-card .cm-compose .cm-plus')?.getAttribute('aria-disabled') === 'true'`, 5000)
    expect(await ev(`!!document.querySelector('.cm-card .cm-compose .cm-fchip [data-chip-remove]')`)).toBe(false)
    writeFileSync(join(root, 'second.png'), png(22, 30, 41))
    const doc = await b!.send('DOM.getDocument', { depth: 0 }, s)
    const { nodeId } = await b!.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '.cm-card .cm-compose input[type=file]' }, s)
    await b!.send('DOM.setFileInputFiles', { nodeId, files: [join(root, 'second.png')] }, s)
    await sleep(600)
    expect((await chips()).map((c: any) => c.name)).toEqual(['first.png'])
    await post.release()
    const t = Date.now()
    while (!log().some((e) => e.type === 'reply' && e.parentId === 'thread-4') && Date.now() - t < 10_000) await sleep(150)
    const reply = log().find((e) => e.type === 'reply' && e.parentId === 'thread-4')
    expect(reply.files.map((f: any) => f.name)).toEqual(['first.png'])
    // the answer took first.png: the field and the draft are empty, and files attach again
    await until(`document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 0`, 5000)
    expect(await keptDraft('r:thread-4')).toBeFalsy()
    await b!.send('DOM.setFileInputFiles', { nodeId, files: [join(root, 'second.png')] }, s)
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    expect((await keptDraft('r:thread-4')).rec.files.map((f: any) => f.name)).toEqual(['second.png'])
    await ev(`document.querySelector('.cm-card .cm-compose [data-chip-remove]').click(), 1`)
  }, 120_000)

  it('an upload that ends after its card closed still lands in the draft: a reload before the card opens again finds the chip stored', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-5')
    const put = await holdNext('*/__mv/api/files/*', 'PUT')
    await paste([['late.png', png(30, 18, 50)]])
    await put.paused
    expect((await chips()).map((c: any) => c.state)).toEqual(['uploading'])
    // the card closes (its ×) while the PUT is on its way
    await ev(`[...document.querySelectorAll('.cm-card[data-thread="thread-5"] .cm-actions button')].pop().click(), 1`)
    await until(`!document.querySelector('.cm-card[data-thread="thread-5"]')`, 5000)
    await put.release()
    await until(`(() => { const k = Object.keys(localStorage).find((x) => x.startsWith('mv-draft-files:r:thread-5')); return !!k && JSON.parse(localStorage.getItem(k)).files.some((f) => f.name === 'late.png') })()`, 10_000)
    // a reload, then the card again: the chip is there, stored
    await openThread('thread-5')
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 10_000)
    expect((await chips()).map((c: any) => c.name)).toEqual(['late.png'])
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Backspace', 'Backspace', 8)
  }, 120_000)

  it('0.43: a file goes up as an XHR (its progress known), naming the workspace and no account locally; under a slow uplink its ring fills rather than spins', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-2')
    const sent: any[] = []
    const off = b!.on((m) => { if (m.method === 'Network.requestWillBeSent' && m.sessionId === s && m.params.request.method === 'PUT' && /\/__mv\/api\/files\//.test(m.params.request.url)) sent.push(m.params) })
    const big = noisePng(640, 640)
    await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 250_000 }, s)
    const rings: (string | null)[] = []
    try {
      await paste([['Noise.png', big]])
      const t0 = Date.now()
      while (Date.now() - t0 < 30_000) {
        const st = await ev(`(() => { const c = document.querySelector('.cm-card .cm-compose .cm-fchip'); return c ? [c.dataset.state, c.querySelector('.cm-ring')?.dataset.progress ?? null] : null })()`)
        if (st?.[0] === 'uploading') rings.push(st[1])
        if (st?.[0] === 'stored') break
        await sleep(100)
      }
    } finally {
      await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, s)
      off()
    }
    await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 30_000)
    expect(sent).toHaveLength(1)
    expect(sent[0].type).toBe('XHR')
    const h = Object.fromEntries(Object.entries(sent[0].request.headers).map(([k, v]) => [k.toLowerCase(), v]))
    expect(h['x-mv-ws']).toBeTruthy()
    expect(h['x-mv-as']).toBeUndefined()
    expect(h['x-mv-name']).toBe('Noise.png')
    // a determinate ring was seen on the way (a percent, below 100 at least once)
    const known = rings.filter((r): r is string => r !== null).map(Number)
    expect(known.length).toBeGreaterThan(0)
    expect(Math.min(...known)).toBeLessThan(100)
    // cleared for the cases after
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Backspace', 'Backspace', 8)
  }, 120_000)

  it('0.43: mvXhr keeps mvFetch\'s guards - its progress reaches the whole body; a stopped canvas answers itself and sends nothing; another canvas\'s x-mv-elsewhere stops the page', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-2')
    const body = png(24, 24, 77)
    const id = `f-${sha(body)}`
    // progress: (sent, total) heard, the last one the whole body
    const r1 = await ev(`(async () => {
      const bytes = Uint8Array.from(atob(${JSON.stringify(b64(body))}), (c) => c.charCodeAt(0))
      const seen = []
      const r = await window.__mvXhr('/__mv/api/files/main/${id}', { method: 'PUT', body: bytes, headers: { 'x-mv-c': (/mv_c=([\\w-]+)/.exec(document.cookie) || [])[1] || '', 'x-mv-name': 'xhr.png' } }, (a, t) => seen.push([a, t]))
      return { status: r.status, ref: await r.json(), seen }
    })()`)
    expect(r1.status).toBeLessThan(300)
    expect(r1.ref).toMatchObject({ id, name: 'xhr.png', type: 'image/png' })
    expect(r1.seen.at(-1)).toEqual([body.length, body.length])
    // a stopped canvas: answered here, 503 x-mv-stopped, and nothing reaches the network
    const before = requests.filter((u) => u.includes('stopped-probe')).length
    const r2 = await ev(`(async () => {
      window.__mvLink.setState({ link: 'down' })
      try { const r = await window.__mvXhr('/__mv/api/hello?stopped-probe=1'); return { status: r.status, stopped: r.headers.get('x-mv-stopped') } }
      finally { window.__mvLink.setState({ link: 'live' }) }
    })()`)
    expect(r2).toEqual({ status: 503, stopped: '1' })
    await sleep(200)
    expect(requests.filter((u) => u.includes('stopped-probe')).length).toBe(before)
    // another canvas on this port: its 409 x-mv-elsewhere is never a caller's 409 - the page stops (then finds its canvas back)
    const off = b!.on((m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== s) return
      void b!.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 409, responseHeaders: [{ name: 'x-mv-elsewhere', value: '1' }, { name: 'content-type', value: 'application/json' }], body: Buffer.from('{"error":"another canvas"}').toString('base64') }, s).catch(() => {})
    })
    await b!.send('Fetch.enable', { patterns: [{ urlPattern: '*elsewhere-probe*', requestStage: 'Request' }] }, s)
    try {
      const r3 = await ev(`(async () => { const r = await window.__mvXhr('/__mv/api/hello?elsewhere-probe=1'); return { status: r.status, stopped: r.headers.get('x-mv-stopped'), link: window.__mvLink.getState().link } })()`)
      expect(r3).toEqual({ status: 503, stopped: '1', link: 'elsewhere' })
    } finally { off(); await b!.send('Fetch.disable', {}, s) }
    // its own canvas answers the probe: live again
    await until(`window.__mvLink.getState().link === 'live'`, 15_000)
  }, 120_000)

  it('0.43: a 507 for this person\'s space ("mine") turns the chip "Space used up" and the + off at once, its tooltip saying why', async (ctx) => {
    skipUnlessFiles(ctx)
    await openThread('thread-2')
    const off = b!.on((m) => {
      if (m.method !== 'Fetch.requestPaused' || m.sessionId !== s) return
      if (m.params.request.method !== 'PUT') { void b!.send('Fetch.continueRequest', { requestId: m.params.requestId }, s).catch(() => {}); return }
      void b!.send('Fetch.fulfillRequest', { requestId: m.params.requestId, responseCode: 507, responseHeaders: [{ name: 'content-type', value: 'application/json' }], body: Buffer.from(JSON.stringify({ error: 'You have used your space on this canvas', code: 'mine' })).toString('base64') }, s).catch(() => {})
    })
    await b!.send('Fetch.enable', { patterns: [{ urlPattern: '*/__mv/api/files/*', requestStage: 'Request' }] }, s)
    try {
      await paste([['Full.png', png(26, 26, 88)]])
      await until(`document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'refused'`, 15_000)
    } finally { off(); await b!.send('Fetch.disable', {}, s) }
    expect((await chips())[0]).toMatchObject({ state: 'refused', why: 'Space used up' })
    expect(await ev(`window.__mvComments.getState().caps.files.mineFull`)).toBe(true)
    expect(await ev(`document.querySelector('.cm-card .cm-compose .cm-plus').getAttribute('aria-disabled')`)).toBe('true')
    const plus = await box('.cm-card .cm-compose .cm-plus')
    await b!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: plus.x + plus.w / 2, y: plus.y + plus.h / 2 }, s)
    await until(`document.querySelector('.sh-tip')?.textContent === 'You have used your space on this canvas'`, 3000)
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await key('Backspace', 'Backspace', 8)
  }, 120_000)

  it('stray file drops never navigate: on the canvas and on a frame (a real drag) every drop is cancelled, in the shell and in a frame\'s own document; the catcher lies over the canvas only while a file is dragged', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(s, 'about:blank')
    await b.go(s, `${dev!.origin}/#/b/main`)
    await until(`!!document.querySelector('iframe[data-kind="draw"]') && !!document.querySelector('.sh-node iframe')`, 45_000)
    await sleep(800)
    await ev(`(window.__stay = 'here', 1)`)
    // headless Chrome does not navigate on a file drop, so what is checked is the guard itself: every drop that reaches
    // the shell's window is cancelled (a listener added after the shell's sees defaultPrevented)
    await ev(`(window.__drops = [], addEventListener('drop', (e) => window.__drops.push(e.defaultPrevented)), 1)`)
    const href = await ev(`location.href`)
    const frameHref = await ev(`document.querySelector('.sh-node:not(.dk-draw) iframe').contentWindow.location.href`)
    const frame = await box('.sh-node:not(.dk-draw) iframe')
    const drag = async (x: number, y: number) => {
      const data = { items: [], files: [join(root, 'shot-a.png')], dragOperationsMask: 1 }
      await b!.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data }, s)
      await b!.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data }, s)
      await sleep(150)
      const catcher = await ev(`!!document.querySelector('[data-drop-catcher]')`)
      await b!.send('Input.dispatchDragEvent', { type: 'drop', x, y, data }, s)
      await sleep(600)
      return catcher
    }
    // on the canvas ground (under the frame), then on a frame's document
    const gx = frame.x + frame.w / 2, gy = frame.y + frame.h + 60
    expect(await ev(`document.elementFromPoint(${gx}, ${gy})?.closest('.sh-canvas') && !document.elementFromPoint(${gx}, ${gy}).closest('iframe, .sh-node')`)).toBeTruthy()
    expect(await drag(gx, gy)).toBe(true)
    expect(await ev(`location.href === ${JSON.stringify(href)} && window.__stay === 'here'`)).toBe(true)
    expect(await drag(frame.x + frame.w / 2, frame.y + frame.h / 2)).toBe(true)
    expect(await ev(`location.href === ${JSON.stringify(href)} && window.__stay === 'here'`)).toBe(true)
    // the frame's own document stayed where it was (a navigation to the file would change it)
    expect(await ev(`document.querySelector('.sh-node:not(.dk-draw) iframe').contentWindow.location.href`)).toBe(frameHref)
    // (over the catcher with no composer under it the drop is refused outright - dropEffect none, no drop event at all)
    expect((await ev(`window.__drops`)).every(Boolean)).toBe(true)
    // the guards with no catcher laid: a Files drop no page code takes is cancelled in the shell and in a frame's own
    // document (bridge.js) - a drop of something else is left alone
    const cancelled = (win: string, files: boolean) => ev(`(() => { const w = ${win}; const dt = new w.DataTransfer(); if (${files}) dt.items.add(new w.File(['x'], 'a.png', { type: 'image/png' })); else dt.setData('text/plain', 'words'); return !w.document.body.dispatchEvent(new w.DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })) })()`)
    const FRAME = `document.querySelector('.sh-node:not(.dk-draw) iframe').contentWindow`
    expect(await cancelled('window', true)).toBe(true)
    expect(await cancelled(FRAME, true)).toBe(true)
    expect(await cancelled('window', false)).toBe(false)
    expect(await cancelled(FRAME, false)).toBe(false)
    // nothing was attached anywhere, and the catcher is gone
    expect(await ev(`document.querySelectorAll('.cm-fchip').length`)).toBe(0)
    expect(await ev(`!!document.querySelector('[data-drop-catcher]')`)).toBe(false)
  }, 120_000)

  it('a drawing open for editing takes its own image drop (no catcher over it, plan D9)', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // the drawing in view: a link that names its node
    await b.go(s, 'about:blank')
    await b.go(s, `${dev!.origin}/#/b/main?n=n_flow`)
    await until(`(() => { try { return !!document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw?.ready } catch { return false } })()`, 60_000)
    await sleep(600)
    const r = await box('iframe[data-kind="draw"]')
    await clickAt(r.x + r.w / 2, r.y + r.h / 2)
    await clickAt(r.x + r.w / 2, r.y + r.h / 2, 2)
    await until(`document.querySelector('.sh-app').classList.contains('drawing')`, 10_000)
    await until(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.appState().viewModeEnabled === false`, 5000)
    const before = await ev(`document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.elements().length`)
    const at = await box('iframe[data-kind="draw"]')
    const data = { items: [], files: [join(root, 'shot-a.png')], dragOperationsMask: 1 }
    const x = at.x + at.w * 0.6, y = at.y + at.h * 0.6
    await b.send('Input.dispatchDragEvent', { type: 'dragEnter', x, y, data }, s)
    await b.send('Input.dispatchDragEvent', { type: 'dragOver', x, y, data }, s)
    await sleep(150)
    expect(await ev(`!!document.querySelector('[data-drop-catcher]')`)).toBe(false)
    await b.send('Input.dispatchDragEvent', { type: 'drop', x, y, data }, s)
    await until(`(() => { const e = document.querySelector('iframe[data-kind="draw"]').contentWindow.__mvDraw.engine.elements(); return e.length > ${before} && e.some((x) => x.type === 'image') })()`, 15_000)
    await key('Escape', 'Escape', 27)
  }, 120_000)
})

describe('a published canvas whose comments name files it does not have (0.42 had no files there; 0.43 does)', () => {
  let root = '', data = '', server: ChildProcess | null = null, out = '', b: Browser | null = null, tab = '', ORIGIN = ''
  const requests: string[] = []
  const REVIEWER = 'ana@client.test'
  const FILES = [
    { id: `f-${sha('one')}`, name: 'Stack reference.png', type: 'image/png', size: 524_288, w: 640, h: 400 },
    { id: `f-${sha('two')}`, name: 'Brand guide v3.pdf', type: 'application/pdf', size: 6_396_313 },
  ]
  const stored = () => { try { return readFileSync(join(data, 'comments', 'main.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }

  beforeAll(async () => {
    root = fixtureRoot('mv-files-pub-', {
      'design/scenes/app/plain.tsx': PLAIN,
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [{ key: 'p1', frame: 'app/plain', x: 0, y: 0, w: 1280, h: 800 }] }),
      'design/publish.json': JSON.stringify({ version: 2, boards: { main: 'comment' } }),
      'design/comments/main.jsonl': seedThread('thread-files', 'Agree. A tighter stack, and the sizes from the brand guide:', { files: FILES }) + '\n',
    })
    data = join(root, 'data')
    execFileSync('mkdir', ['-p', data])
    execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe', encoding: 'utf8' })
    writeFileSync(join(data, 'auth.json'), JSON.stringify({ users: [
      { email: 'owner@studio.test', name: 'Owner', role: 'owner', auth: 'marver-id', createdAt: Date.now() },
      { email: REVIEWER, name: 'Ana', role: 'member', auth: 'marver-id', createdAt: Date.now() },
    ], invites: [], sessions: [] }, null, 2), { mode: 0o600 })
    let port = 47_660
    while (await portInUse(port)) port++
    ORIGIN = `http://localhost:${port}`
    server = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], { cwd: root, stdio: 'pipe', env: {
      ...process.env, MARVER_DATA_DIR: data, MARVER_PASSWORD: '', MARVER_CLI_TOKEN: '', MARVER_ID_ISSUER: `http://localhost:${port + 1}`, MARVER_PUBLIC_ORIGIN: ORIGIN,
    } })
    server.stdout?.on('data', (d) => { out += d })
    server.stderr?.on('data', (d) => { out += d })
    for (let i = 0; i < 150 && !out.includes('serving design/.dist'); i++) await sleep(100)
    b = await Browser.launch()
    if (!b) return
    tab = await b.tab({ width: 1440, height: 900 })
    await b.send('Network.enable', {}, tab)
    b.on((m) => { if (m.method === 'Network.requestWillBeSent' && m.sessionId === tab) requests.push(m.params.request.url) })
    const tok = randomBytes(24).toString('base64url')
    const a = JSON.parse(readFileSync(join(data, 'auth.json'), 'utf8'))
    a.sessions.push({ tokenHash: sha(tok), emailNorm: REVIEWER, exp: Date.now() + 30 * 86_400_000 })
    writeFileSync(join(data, 'auth.json'), JSON.stringify(a, null, 2), { mode: 0o600 })
    await b.send('Network.setCookie', { name: 'mv_s', value: tok, url: ORIGIN, httpOnly: true }, tab)
    await b.send('Network.setCookie', { name: 'mv_c', value: randomBytes(12).toString('base64url'), url: ORIGIN }, tab)
  }, 300_000)
  afterAll(async () => {
    if (b && tab) await b.closeTab(tab).catch(() => {})
    if (server && server.exitCode === null) await new Promise<void>((r) => { server!.once('exit', () => r()); server!.kill('SIGTERM') })
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })
  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(tab, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(x).catch(() => false)) return true; await sleep(150) } throw new Error(`timed out: ${x}`) }

  it('0.43: files are announced (the + is there); the picture the canvas does not have reads "Not on this canvas" after its 404, the PDF is a chip whose Download says so and turns it; words still post', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await b.go(tab, `${ORIGIN}/#/b/main?c=thread-files`)
    await until(`!!document.querySelector('.cm-card[data-thread="thread-files"] .cm-compose textarea')`, 45_000)
    // the picture is asked for (0.42 asked for nothing): a 404, then a chip
    await until(`document.querySelector('.cm-card [data-sent-chip="${FILES[0].id}"] .on')?.textContent === 'Not on this canvas'`, 20_000)
    expect(requests.some((u) => u.includes(`/__mv/api/files/main/${FILES[0].id}`))).toBe(true)
    // the PDF is never fetched to be shown: a chip with its ⋯ - its Download gets the 404, says so, and the chip turns
    expect(await ev(`!!document.querySelector('.cm-card [data-sent-chip="${FILES[1].id}"] [data-file-dots]')`)).toBe(true)
    expect(requests.some((u) => u.includes(FILES[1].id))).toBe(false)
    await ev(`document.querySelector('.cm-card [data-sent-chip="${FILES[1].id}"] [data-file-dots]').click(), 1`)
    await until(`!!document.querySelector('[data-file-menu]')`, 5000)
    await ev(`[...document.querySelectorAll('[data-file-menu] button')].find((x) => x.textContent === 'Download').click(), 1`)
    await until(`[...document.querySelectorAll('.sh-toast')].some((t) => t.textContent.includes('could not download - the file is not on this canvas'))`, 10_000)
    await until(`document.querySelector('.cm-card [data-sent-chip="${FILES[1].id}"] .on')?.textContent === 'Not on this canvas'`, 5000)
    // the published server announces files now: the reply box has its +
    expect(await ev(`!!document.querySelector('.cm-card .cm-compose .cm-plus') && !!document.querySelector('.cm-card .cm-compose input[type=file]')`)).toBe(true)
    await ev(`document.querySelector('.cm-card .cm-compose textarea').focus(), 1`)
    await b.send('Input.insertText', { text: 'Words only here' }, tab)
    for (const type of ['rawKeyDown', 'keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13 }, tab)
    await until(`document.querySelector('.cm-card .cm-compose textarea').value === ''`, 20_000)
    for (let i = 0; i < 50 && !stored().some((e) => e.body === 'Words only here'); i++) await sleep(100)
    const reply = stored().find((e) => e.body === 'Words only here')
    expect(reply).toBeTruthy()
    expect('files' in reply).toBe(false)
  }, 180_000)
})
