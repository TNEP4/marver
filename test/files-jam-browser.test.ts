import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'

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
      expect(await ev(`document.querySelectorAll('[data-jam-notes] .jm-notelist [data-jam-note-files] [data-chip]').length`)).toBe(1)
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
      expect(await ev(`[...document.querySelectorAll('.jm-lines [data-kind="note"]')].map((e) => e.querySelectorAll('[data-chip]').length)`)).toEqual([2, 1])
      expect(await ev(`document.querySelector('[data-jam-files-dropped]')?.textContent`)).toBe('1 file could not be kept')
      expect(await ev(`document.querySelectorAll('[data-jam-added-note] [data-chip]').length`)).toBe(1)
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
    await open('scene=files-readback')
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
    const caps = await fetch(`${devOrigin}/__mv/api/capabilities`).then((r) => r.json(), () => ({})) as { files?: unknown }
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
    await browser!.until(d, `window.__mvJamUi.getState().panel?.id === ${JSON.stringify(id)} && !!document.querySelector('.jm-lines [data-kind="note"] [data-chip]')`, 15_000)
  }, 120_000)
})
