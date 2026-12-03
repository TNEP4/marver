import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'
import { FILES_CAP_QUERY } from '../src/shared/files.ts'

/**
 * 0.42 package J (plan specs/42-files-build-plan.md section 9; spec 41 section 6, frames live-jam-v2/32-36): Jam's
 * composers in a real browser.
 *  - The gallery (test/fixtures/jam-gallery/scenes-files-j.tsx), light and dark: the notes card's composer with its chips
 *    and the teal veil, the read-back's note chips and "1 file could not be kept" and Add a note at the bottom, Quick fix
 *    with @marver first and a file chip, an answer's composer. Shots with MARVER_SHOT_DIR.
 *  - A real `marver dev`: a Jam note with a pasted PNG (a synthetic ClipboardEvent carrying a File) is stored under the
 *    capture's board and goes into the record through Stop; the read-back shows its chip. Runs only once the server
 *    announces `files` (package S merged), else it skips.
 * Skips without Chrome.
 */

// ---- the gallery ---------------------------------------------------------------------------------------------------

const GALLERY = join(import.meta.dirname, 'fixtures', 'jam-gallery')
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let origin = ''
let g = ''

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const shotOf = async (tab: string, name: string) => {
  if (!process.env.MARVER_SHOT_DIR) return
  await sleep(200)
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, tab)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `files-jam-${name}.png`), Buffer.from(out.data, 'base64'))
}

beforeAll(async () => {
  vite = await createServer({
    root: GALLERY, configFile: false, logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1', fs: { allow: [join(import.meta.dirname, '..')] } },
    plugins: [react(), {
      name: 'jam-gallery-virtuals',
      resolveId: (id) => (id === 'virtual:sh-config' || id === 'virtual:sh-data' ? `\0${id}` : null),
      load: (id) => id === '\0virtual:sh-config' ? 'export default { viewports: {}, themes: ["light", "dark"], noTheme: false }'
        : id === '\0virtual:sh-data' ? 'export default null' : null,
    }, {
      // the store's GET for the scenes' files (hex ids 1-4): the PNG a picture, text as text, and avatar-stack.tsx (3) not
      // on this machine - a clone without its blobs answers 404
      name: 'files-stand-in',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const m = /^\/__mv\/api\/files\/([a-z0-9-]+)\/f-0{63}([0-9a-f])/.exec(req.url ?? '')
          if (!m) return next()
          res.setHeader('cache-control', 'no-store')
          if (m[2] === '3') { res.statusCode = 404; res.setHeader('content-type', 'application/json'); res.end('{"error":"no such file"}'); return }
          if (m[2] === '4') { res.setHeader('content-type', 'image/svg+xml'); res.end('<svg xmlns="http://www.w3.org/2000/svg" width="64" height="40"><rect width="64" height="40" fill="#34c759"/></svg>'); return }
          res.setHeader('content-type', 'text/plain; charset=utf-8')
          res.end(`the words of file ${m[2]}`)
        })
      },
    }],
  })
  await vite.listen()
  const addr = vite.httpServer!.address()
  origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  browser = await Browser.launch()
  if (browser) {
    g = await browser.tab({ width: 1280, height: 800 })
    await browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `window.__errs = []; window.addEventListener('error', (e) => window.__errs.push(String(e.message))); const ce = console.error; console.error = (...a) => { window.__errs.push(a.map(String).join(' ').slice(0, 400)); ce(...a) }` }, g)
  }
}, 60_000)

afterAll(async () => { browser?.close(); await vite?.close() })

const skippable = (name: string, fn: () => Promise<void>, ms = 60_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const ev = (expr: string) => browser!.eval(g, expr)
const open = async (q: string) => {
  await browser!.go(g, `${origin}/?${q}`)
  try { await browser!.until(g, `!!document.querySelector('.sh-app') && document.fonts.status === 'loaded'`, 15_000) } catch (e) { throw new Error(`${q}: ${JSON.stringify(await ev('window.__errs'))}`) }
  await sleep(250)
}
const boxOf = (sel: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
const mouse = async (sel: string, press = true) => {
  const b = await boxOf(sel)
  if (!b) throw new Error(`no ${sel}`)
  const at = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at }, g)
  if (press) for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 }, g)
  await sleep(200)
}
/** The page's clipboard and downloads, recorded - never the machine's own. */
const recordFileActions = () => ev(`(() => {
  window.__clip = []; window.__downloads = []
  navigator.clipboard.writeText = async (t) => { window.__clip.push({ text: t }) }
  navigator.clipboard.write = async (items) => { for (const it of items) window.__clip.push({ types: [...it.types] }) }
  const click = HTMLAnchorElement.prototype.click
  HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push(this.download); else click.call(this) }
  return 1
})()`)
/** Would leaving now ask first? (the one beforeunload guard, unsaved.ts) */
const asksToLeave = () => ev(`(() => { const e = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(e); return e.defaultPrevented })()`)
const enterIn = async (tab: string) => {
  const base = { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 }
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, tab)
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, tab)
}

describe('files-jam gallery: the Jam composers (frames 32-36)', () => {
  skippable('the notes card: the composer with its words and two chips, an earlier note\'s chip in the list, the + on; the teal veil over the whole card; ⏎ adds words and files', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=files-note&theme=${theme}`)
      expect(await ev(`[...document.querySelectorAll('[data-jam-notes] [data-composer="note"] [data-chip]')].map((e) => e.dataset.state)`)).toEqual(['stored', 'stored'])
      expect(await ev(`!!document.querySelector('[data-jam-notes] [data-composer="note"] [data-file-plus]')`)).toBe(true)
      expect(await ev(`document.querySelectorAll('[data-jam-notes] .jm-notelist [data-jam-note-files] [data-sent-chip]').length`)).toBe(1)
      expect(await ev(`document.querySelector('[data-jam-notes] textarea').placeholder`)).toBe('Write a note…')
      await shotOf(g, `note-${theme}`)
      await open(`scene=files-note&theme=${theme}&veil=1`)
      expect(await ev(`!!document.querySelector('[data-jam-notes] [data-drop-veil].teal')`)).toBe(true)
      // the veil covers the whole card
      const [card, veil] = await ev(`[document.querySelector('[data-jam-notes]'), document.querySelector('[data-drop-veil]')].map((e) => { const r = e.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })`)
      expect(Math.abs(veil[0] - card[0]) <= 2 && Math.abs(veil[1] - card[1]) <= 2).toBe(true)   // inside its 1 px edge
      await shotOf(g, `note-veil-${theme}`)
    }
    await open('scene=files-note')
    await ev(`document.querySelector('[data-jam-notes] textarea').focus(), 1`)
    await enterIn(g)
    await browser!.until(g, `window.__jf?.adds.length === 1`, 3000)
    expect(await ev(`window.__jf.adds[0]`)).toEqual({ text: "Like this - tighter, and the logo the size of the brand guide's", files: [`f-${'0'.repeat(63)}4`, `f-${'0'.repeat(63)}1`] })
  })

  skippable('the read-back: a note line\'s chips, "1 file could not be kept", Added after with its chip, and Add a note at the bottom - the composer, no Add note button', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=files-readback&theme=${theme}`)
      expect(await ev(`[...document.querySelectorAll('.jm-lines [data-kind="note"]')].map((e) => e.querySelectorAll('[data-sent-chip]').length)`)).toEqual([2, 1])
      expect(await ev(`document.querySelector('[data-jam-files-dropped]')?.textContent`)).toBe('1 file could not be kept')
      expect(await ev(`document.querySelectorAll('[data-jam-added-note] [data-sent-chip]').length`)).toBe(1)
      expect(await ev(`!!document.querySelector('[data-jam-readback] [data-composer="readback"] [data-file-plus]')`)).toBe(true)
      expect(await ev(`document.querySelector('[data-jam-addnote]')?.placeholder`)).toBe('Add a note…')
      expect(await ev(`[...document.querySelectorAll('[data-jam-readback] .jm-btn')].some((b) => b.textContent === 'Add note')`)).toBe(false)
      // Add a note sits at the bottom, just above the rule and the footer
      expect(await ev(`(() => { const c = document.querySelector('[data-composer="readback"]').getBoundingClientRect(), a = document.querySelector('[data-jam-readback] .actions').getBoundingClientRect(); return c.bottom <= a.top && a.top - c.bottom < 40 })()`)).toBe(true)
      await shotOf(g, `readback-${theme}`)
    }
    await ev(`(() => { const t = document.querySelector('[data-jam-addnote]'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'one more'); t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); return 1 })()`)
    await enterIn(g)
    await browser!.until(g, `window.__jf?.adds.length === 1`, 3000)
    expect(await ev(`window.__jf.adds[0].text`)).toBe('one more')
  })

  skippable('the read-back\'s note chips are the sent files\' compact chips with ⋯: a picture Opens (the lightbox), Downloads, Copies; text copies its words; a file not on this machine says so', async () => {
    const png = `[data-sent-chip="f-${'0'.repeat(63)}4"]`, pdf = `[data-sent-chip="f-${'0'.repeat(63)}1"]`, md = `[data-sent-chip="f-${'0'.repeat(63)}2"]`, tsx = `[data-sent-chip="f-${'0'.repeat(63)}3"]`
    for (const theme of ['light', 'dark']) {
      await open(`scene=files-readback&theme=${theme}`)
      await recordFileActions()
      // 28 px compact chips on one row, like the composer's (frame 33)
      expect(await ev(`Math.round(document.querySelector('${pdf}').getBoundingClientRect().height)`)).toBe(28)
      // the picture: Open, Download, Copy
      await mouse(`${png} .dots`)
      expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Open', 'Download', 'Copy'])
      await mouse(`[data-file-menu] button:first-child`)
      await browser!.until(g, `!!document.querySelector('[data-lightbox]')`, 3000)
      expect(await ev(`document.querySelector('[data-lightbox] .bar b').textContent`)).toBe('Screenshot 15.03.png')
      await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, g)
      await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 }, g)
      await browser!.until(g, `!document.querySelector('[data-lightbox]')`, 3000)
      // the PDF: Download, Copy - Download saves it under its own name
      await mouse(`${pdf} .dots`)
      expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Download', 'Copy'])
      await shotOf(g, `fix-readback-menu-${theme}`)
      await mouse(`[data-file-menu] button:first-child`)
      await browser!.until(g, `window.__downloads.length === 1`, 3000)
      expect(await ev(`window.__downloads[0]`)).toBe('Brand guide v3.pdf')
      // text: its words on the clipboard
      await mouse(`${md} .dots`)
      await mouse(`[data-file-menu] button:last-child`)
      await browser!.until(g, `window.__clip.length === 1`, 3000)
      expect(await ev(`window.__clip[0]`)).toEqual({ text: 'the words of file 2' })
      // under Added after: not on this machine - nothing copied, the chip says so
      await mouse(`${tsx} .dots`)
      await mouse(`[data-file-menu] button:last-child`)
      await browser!.until(g, `!!document.querySelector('${tsx}[data-absent]')`, 3000)
      expect(await ev(`document.querySelector('${tsx} .on').textContent`)).toBe('Not on this machine')
      expect(await ev(`window.__clip.length`)).toBe(1)
      // none of it was a click on the timeline: the words are not open for editing
      expect(await ev(`!!document.querySelector('[data-jam-readback] textarea.jm-edit')`)).toBe(false)
      await mouse('[data-jam-readback] h3', false)
      await shotOf(g, `fix-readback-chips-${theme}`)
    }
  })

  skippable('an answer: the question, then the composer with @marver first and the +', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=files-answer&theme=${theme}`)
      expect(await ev(`!!document.querySelector('[data-jam-asks] [data-composer="answer"] [data-file-plus]')`)).toBe(true)
      expect(await ev(`document.querySelector('[data-jam-asks] .cm-tag')?.textContent`)).toBe('@marver')
      await shotOf(g, `answer-${theme}`)
    }
    await ev(`(() => { const t = document.querySelector('[data-jam-asks] textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'above the total'); t.dispatchEvent(new Event('input', { bubbles: true })); t.focus(); return 1 })()`)
    await enterIn(g)
    await browser!.until(g, `window.__jf?.answers.length === 1`, 3000)
    expect(await ev(`window.__jf.answers[0]`)).toEqual({ text: 'above the total', files: [] })
  })
  skippable('Quick fix: the frame chip, @marver first, the draft\'s file chip and the +; ⏎ sends words, frames and files once', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=files-quick&theme=${theme}`)
      await browser!.until(g, `!!document.querySelector('[data-jam-quickfix] [data-composer="quick"]')`, 5000)
      expect(await ev(`[...document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]')].map((e) => e.dataset.jamChip)`)).toEqual(['votes/03-votes-view'])
      expect(await ev(`document.querySelector('[data-jam-quickfix] .cm-tag')?.textContent`)).toBe('@marver')
      expect(await ev(`document.querySelectorAll('[data-jam-quickfix] [data-composer="quick"] [data-chip]').length`)).toBe(1)
      expect(await ev(`!!document.querySelector('[data-jam-quickfix] [data-file-plus]')`)).toBe(true)
      await shotOf(g, `quick-${theme}`)
    }
    await ev(`document.querySelector('[data-jam-quickfix] textarea').focus(), 1`)
    await enterIn(g)
    await browser!.until(g, `window.__jf?.sends.length === 1`, 3000)
    expect(await ev(`window.__jf.sends[0]`)).toEqual({ v: 'more', text: 'tighter, like the screenshot', frames: ['votes/03-votes-view'], files: [`f-${'0'.repeat(63)}2`] })
    // the draft went with the send (a draft left would hold the page: leaving asks first)
    expect(await asksToLeave()).toBe(false)
    await open('scene=files-readback')
  })

  skippable('a files-only Quick fix draft is work: leaving asks first; its stored chip is kept under the card and comes back after a reload; sent, it goes and nothing asks', async () => {
    await open('scene=files-quick&draft=none')
    await ev(`localStorage.clear(), 1`)
    expect(await asksToLeave()).toBe(false)
    await open('scene=files-quick&draft=files')
    await browser!.until(g, `document.querySelectorAll('[data-jam-quickfix] [data-composer="quick"] [data-chip]').length === 1`, 5000)
    expect(await ev(`document.querySelector('[data-jam-quickfix] textarea').value`)).toBe('')
    // no words, one file: still work this page holds
    expect(await asksToLeave()).toBe(true)
    const kept = await ev(`JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.startsWith('mv-draft-files:q:cap-q'))) ?? 'null')`)
    expect(kept).toMatchObject({ v: 1, account: 'local', board: 'votes', files: [{ id: `f-${'0'.repeat(63)}2`, name: 'votes-copy.md' }] })
    // a reload (nothing seeded): the kept chip is back in the card's Quick fix
    await open('scene=files-quick&draft=none')
    await browser!.until(g, `document.querySelectorAll('[data-jam-quickfix] [data-composer="quick"] [data-chip][data-state="stored"]').length === 1`, 5000)
    // sent files-only: words empty, the file goes; the draft with it
    await ev(`document.querySelector('[data-jam-quickfix] textarea').focus(), 1`)
    await enterIn(g)
    await browser!.until(g, `window.__jf?.sends.length === 1`, 3000)
    expect(await ev(`window.__jf.sends[0]`)).toEqual({ v: 'more', text: '', frames: ['votes/03-votes-view'], files: [`f-${'0'.repeat(63)}2`] })
    expect(await ev(`Object.keys(localStorage).some((k) => k.startsWith('mv-draft-files:q:'))`)).toBe(false)
    expect(await asksToLeave()).toBe(false)
  })

})

// ---- a real marver dev: a Jam note with a pasted PNG, through Stop ---------------------------------------------------

const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
let root = ''
let bin = ''
let server: ChildProcess | null = null
let devOrigin = ''
let d = ''
let log = ''
let files = false

const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs')
const goal = process.argv[process.argv.indexOf('-p') + 1] || ''
const file = (/design\\/\\.local\\/jam\\/packets\\/[\\w-]+\\.json/.exec(goal) || [])[0]
if (!file) process.exit(1)
const p = JSON.parse(fs.readFileSync(file, 'utf8'))
fs.appendFileSync('packets-seen.jsonl', JSON.stringify(p) + '\\n')
const F = '\`\`\`'
process.stdout.write(JSON.stringify({ type: 'result', result: p.members.map((m) => F + 'marver-reply ' + m.id + '\\nDone\\n' + F).join('\\n') }) + '\\n')
`
// a 2 x 2 PNG
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFElEQVR4nGP4z8DAAMIM/////w8AH+4F+7C4l8kAAAAASUVORK5CYII='

describe('files-jam real dev: a Jam note with a pasted PNG', () => {
  beforeAll(async () => {
    if (!browser) return
    root = mkdtempSync(join(tmpdir(), 'mv-files-jam-'))
    bin = mkdtempSync(join(tmpdir(), 'mv-files-jam-bin-'))
    writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
    chmodSync(join(bin, 'claude'), 0o755)
    const put = (rel: string, body: string | object) => { const f = join(root, rel); mkdirSync(dirname(f), { recursive: true }); writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n') }
    put('package.json', { name: 'jam-files-fixture', private: true, type: 'module' })
    const repoRoot = join(import.meta.dirname, '..'), repoNm = join(repoRoot, 'node_modules')
    mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
    for (const e of readdirSync(repoNm)) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoNm, e), join(root, 'node_modules', e)) }
    symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
    put('design/config.ts', "export default { jam: { agent: 'claude', concurrency: 1 } }\n")
    put('design/scenes/spec/alpha.tsx', 'export default () => <main><h1>alpha</h1></main>\n')
    put('design/boards/main.json', { version: 1, name: 'main', auto: false, order: 0, nodes: [{ frame: 'spec/alpha' }] })
    const port = 7800 + Math.floor(Math.random() * 300)
    devOrigin = `http://localhost:${port}`
    server = spawn(process.execPath, [CLI, 'dev', '--root', root, '--port', String(port)], { cwd: root, stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BROWSER: 'none', CI: '1' } })
    server.stdout?.on('data', (x) => { log += x; const m = log.match(/→ (http:\/\/localhost:\d+)\//); if (m) devOrigin = m[1] })
    server.stderr?.on('data', (x) => { log += x })
    const t0 = Date.now()
    while (Date.now() - t0 < 60_000 && !/→ http:\/\/localhost:\d+\//.test(log)) await sleep(100)
    while (Date.now() - t0 < 60_000) { if (await fetch(`${devOrigin}/`).then((r) => r.ok, () => false)) break; await sleep(200) }
    const caps = await fetch(`${devOrigin}/__mv/api/capabilities?${FILES_CAP_QUERY}`).then((r) => r.json(), () => ({})) as { files?: unknown }
    files = !!caps.files
    if (!files) return
    d = await browser.tab({ width: 1400, height: 900 })
    await browser.go(d, `${devOrigin}/#/b/main`)
    await browser.until(d, `window.__mvStore?.getState().nodes.length === 1 && !!window.__mvComments && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvComments.getState().caps.files`, 45_000)
  }, 120_000)

  afterAll(async () => {
    if (server && server.exitCode === null) {
      const gone = new Promise((r) => server!.once('exit', r))
      try { server.kill('SIGTERM') } catch { /* gone */ }
      await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))])
    }
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
    if (bin) rmSync(bin, { recursive: true, force: true })
  })

  it('the note\'s PNG is stored under the capture\'s board and kept in its record through Stop; the read-back shows its chip', async (ctx) => {
    if (!browser || !files) return ctx.skip()
    const de = (expr: string) => browser!.eval(d, expr)
    await browser!.press(d, 's')
    await browser!.until(d, `!!window.__mvJamCapture.getState().current`, 10_000)
    const id = await de(`window.__mvJamCapture.getState().current`)
    await browser!.press(d, 'n')
    await browser!.until(d, `!!document.querySelector('[data-jam-notes] textarea')`, 5000)
    // a pasted screenshot: a File on a synthetic ClipboardEvent
    await de(`(() => { const t = document.querySelector('[data-jam-notes] textarea'); t.focus(); const bytes = Uint8Array.from(atob(${JSON.stringify(PNG_B64)}), (c) => c.charCodeAt(0)); const dt = new DataTransfer(); dt.items.add(new File([bytes], 'Screenshot.png', { type: 'image/png' })); t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true })); return 1 })()`)
    await browser!.until(d, `[...document.querySelectorAll('[data-jam-notes] [data-composer="note"] [data-chip]')].map((e) => e.dataset.state).join() === 'stored'`, 15_000)
    await de(`(() => { const t = document.querySelector('[data-jam-notes] textarea'); const set = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; set.call(t, 'like this'); t.dispatchEvent(new Event('input', { bubbles: true })); return 1 })()`)
    // Stop to review with the note still open: its words and its stored file are the last note
    await de(`document.activeElement?.blur?.(), 1`)
    await browser!.press(d, 'e', { shift: true })
    await browser!.until(d, `(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)} && c.state === 'draft')`, 30_000)
    const rec = JSON.parse(readFileSync(join(root, 'design', '.local', 'jam', 'captures', `${id}.json`), 'utf8'))
    const note = rec.timeline.find((x: any) => x.event === 'note')
    expect(note.text).toBe('like this')
    expect(note.files).toHaveLength(1)
    expect(note.files[0]).toMatchObject({ name: 'Screenshot.png', type: 'image/png', w: 2, h: 2 })
    expect(note.filesDropped).toBeUndefined()
    expect(existsSync(join(root, 'design', '.local', 'files', 'main', `${note.files[0].id}.png`))).toBe(true)
    await browser!.until(d, `window.__mvJamUi.getState().panel?.id === ${JSON.stringify(id)} && !!document.querySelector('.jm-lines [data-kind="note"] [data-sent-chip]')`, 15_000)
    // the chip's ⋯ menu owns Esc: it closes, the draft is not dropped and the read-back stays open (the real App's keys)
    const dots = '.jm-lines [data-kind="note"] [data-sent-chip] [data-file-dots]'
    const r = await de(`(() => { const r = document.querySelector('${dots}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
    await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x, y: r.y }, d)
    for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x: r.x, y: r.y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, d)
    await browser!.until(d, `!!document.querySelector('[data-file-menu]')`, 3000)
    for (const type of ['rawKeyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 }, d)
    await browser!.until(d, `!document.querySelector('[data-file-menu]')`, 3000)
    await sleep(400)
    expect(await de(`(window.__mvJamQueue.getState().cards ?? []).find((c) => c.id === ${JSON.stringify(id)})?.state`)).toBe('draft')
    expect(await de(`window.__mvJamUi.getState().panel?.id`)).toBe(id)
    // the keyboard: Enter on ⋯ opens the menu (its first item focused), never a confirm of the draft; Enter on an item is
    // that item; Esc puts the focus back on ⋯
    const key = async (k: string, code: string, vk: number, text?: string) => {
      await browser!.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...(text ? { text } : {}) }, d)
      await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, d)
      await sleep(200)
    }
    await de(`document.querySelector('${dots}').focus(), 1`)
    await key('Enter', 'Enter', 13, '\r')
    await browser!.until(d, `!!document.querySelector('[data-file-menu]')`, 3000)
    expect(await de(`document.activeElement === document.querySelector('[data-file-menu] button:first-child')`)).toBe(true)
    await key('Escape', 'Escape', 27)
    await browser!.until(d, `!document.querySelector('[data-file-menu]')`, 3000)
    expect(await de(`document.activeElement === document.querySelector('${dots}')`)).toBe(true)
    await sleep(400)
    expect(await de(`(window.__mvJamQueue.getState().cards ?? []).find((c) => c.id === ${JSON.stringify(id)})?.state`)).toBe('draft')
    expect(await de(`window.__mvJamUi.getState().panel?.id`)).toBe(id)
  }, 120_000)
})
