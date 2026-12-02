import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * Spec 41 focus review (package C) on a REAL `marver dev` with jam on, a fake `claude` that changes every frame it is
 * given, and a REAL Chrome: a 15-frame run and two one-frame runs. F on the card opens it on the same page and Esc (or F)
 * goes back to the card on the page you were on; the shell behind it is inert and Tab stays inside; the filmstrip
 * shows about nine, centring the active tile as ⌥→ steps; G opens All frames and a frame closes it on its page; Space
 * held shows the Befores, let go (or the window blurred) the Afters; one ⏎ decides exactly one review - from the window
 * and from a key a frame forwards - and the next opens in focus review; after the last, All reviewed with the round's
 * line, and Esc lands on the canvas. Skips without Chrome.
 */

const PORT = 8200 + Math.floor(Math.random() * 400)
const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
let ORIGIN = `http://localhost:${PORT}`
let root = '', bin = '', log = '', s = ''
let server: ChildProcess | null = null
let browser: Browser | null = null

const put = (rel: string, body: string | object) => {
  const f = join(root, rel)
  mkdirSync(dirname(f), { recursive: true })
  writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const until = (expr: string, ms = 20_000) => browser!.until(s, expr, ms)
const ev = (expr: string) => browser!.eval(s, expr)
const pic = async (name: string) => {
  if (!process.env.MARVER_SHOT_DIR) return
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, s)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `focus-${name}.png`), Buffer.from(out.data, 'base64'))
}

// the fake agent: every frame file it can find gets a new background, so every frame the run pictures changed
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const goal = process.argv[process.argv.indexOf('-p') + 1] || ''
const file = (/design\\/\\.local\\/jam\\/packets\\/[\\w-]+\\.json/.exec(goal) || [])[0]
if (!file) process.exit(1)
const p = JSON.parse(fs.readFileSync(file, 'utf8'))
const dir = 'design/scenes/f'
const hue = Math.floor(Math.random() * 360)
for (const f of fs.readdirSync(dir)) {
  const at = path.join(dir, f)
  fs.writeFileSync(at, fs.readFileSync(at, 'utf8').replace(/const BG = '[^']*'/, "const BG = 'hsl(" + hue + " 70% 60%)'"))
}
const F = '\`\`\`'
process.stdout.write(JSON.stringify({ type: 'result', result: p.members.map((m) => F + 'marver-reply ' + m.id + '\\nChanged the backgrounds of every frame in the run.\\n' + F).join('\\n') }) + '\\n')
`
const frame = (name: string) => `export const meta = { title: '${name}', viewport: 'laptop' }
const BG = '#eef'
export default () => <main style={{ minHeight: '100vh', background: BG }}><h1>${name}</h1><button id="b">Go</button></main>
`
const FRAMES = Array.from({ length: 15 }, (_, i) => `f/f${String(i + 1).padStart(2, '0')}`)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-jam-focus-'))
  bin = mkdtempSync(join(tmpdir(), 'mv-jam-focus-bin-'))
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
  chmodSync(join(bin, 'claude'), 0o755)
  put('package.json', { name: 'jam-focus', private: true, type: 'module' })
  const repoRoot = join(import.meta.dirname, '..'), repoNm = join(repoRoot, 'node_modules')
  mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
  for (const e of readdirSync(repoNm)) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoNm, e), join(root, 'node_modules', e)) }
  symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
  put('design/config.ts', "export default { jam: { agent: 'claude', concurrency: 1 } }\n")
  for (const f of FRAMES) put(`design/scenes/${f}.tsx`, frame(f.split('/')[1]))
  put('design/boards/main.json', { version: 1, name: 'main', auto: false, order: 0, nodes: FRAMES.map((f, i) => ({ frame: f, x: (i % 5) * 1400, y: Math.floor(i / 5) * 900 })) })
  server = spawn(process.execPath, [CLI, 'dev', '--root', root, '--port', String(PORT)], { cwd: root, stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BROWSER: 'none', CI: '1', MARVER_MODELS: join(root, 'no-models') } })
  server.stdout?.on('data', (d) => { log += d; const m = log.match(/→ (http:\/\/localhost:\d+)\//); if (m) ORIGIN = m[1] })
  server.stderr?.on('data', (d) => { log += d })
  const t0 = Date.now()
  while (Date.now() - t0 < 60_000 && !/→ http:\/\/localhost:\d+\//.test(log)) await sleep(100)
  while (Date.now() - t0 < 60_000) { if (await fetch(`${ORIGIN}/`).then((r) => r.ok, () => false)) break; await sleep(200) }
  browser = await Browser.launch()
  if (!browser) return
  s = await browser.tab({ width: 1440, height: 900 })
  await browser.go(s, `${ORIGIN}/#/b/main`)
  await until(`window.__mvStore?.getState().nodes.length === 15 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvJamQueue && !!window.__mvJamVoice`, 60_000)
  await ev(`window.__mvJamVoice.getState().setChoice('no'), 1`)
}, 120_000)

afterAll(async () => {
  browser?.close()
  if (server && server.exitCode === null) {
    const gone = new Promise((r) => server!.once('exit', r))
    try { server.kill('SIGTERM') } catch { /* gone */ }
    await Promise.race([gone, new Promise((r) => setTimeout(r, 5000))])
  }
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  rmSync(bin, { recursive: true, force: true })
})

const skippable = (name: string, fn: () => Promise<void>, ms = 240_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const keyEvent = async (base: Record<string, unknown>, up = true) => {
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', ...base }, s)
  if (up) await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s)
}
const press = (k: string) => browser!.press(s, k)
const enter = () => keyEvent({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
const escape = () => keyEvent({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
const tab = () => keyEvent({ key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 })
const optRight = () => keyEvent({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, modifiers: 1 })
const spaceDown = () => keyEvent({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' }, false)
const spaceUp = () => browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }, s)
const mouseClick = async (sel: string) => {
  const b = await ev(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 } })()`)
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x: b.x, y: b.y, button: 'left', clickCount: 1 }, s)
}
const ui = (k: string) => ev(`window.__mvJamUi.getState().${k}`)
const labels = () => ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent)`)

/** A capture of `frames` (selected before it starts), confirmed, run by the fake agent, and in review. */
async function reviewOf(frames: string[]): Promise<string> {
  await ev(`(window.__mvJamUi.getState().close(), 1)`)
  await ev(`(() => { const st = window.__mvStore.getState(); st.selectMany(st.nodes.filter((n) => ${JSON.stringify(frames)}.includes(n.frame)).map((n) => n.key)); return 1 })()`)
  await press('s'); await until(`!!window.__mvJamCapture.getState().current`)
  const id = await ev(`window.__mvJamCapture.getState().current`)
  await sleep(300)
  await keyEvent({ key: 'E', code: 'KeyE', windowsVirtualKeyCode: 69, modifiers: 8 })
  await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)} && c.state === 'draft')`, 60_000)
  await ev(`(() => { const q = window.__mvJamQueue.getState(); return q.act(q.cards.find((c) => c.id === ${JSON.stringify(id)}), 'confirm') })()`)
  await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)} && c.state === 'review')`, 150_000)
  await ev(`(window.__mvJamUi.getState().close(), window.__mvStore.getState().selectMany([]), 1)`)
  return id
}
const openReview = async (id: string) => {
  await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(id)} }), 1`)
  await until(`!!document.querySelector('[data-jam-review]')`, 10_000)
  await sleep(200)
}

let many = '', one = '', two = ''

describe('focus review on a real canvas (spec 41 section 4)', () => {
  skippable('three runs reach review: fifteen changed frames, then two of one frame', async () => {
    many = await reviewOf(FRAMES)
    const shots = await ev(`window.__mvJamQueue.getState().cards.find((c) => c.id === ${JSON.stringify(many)}).shots`)
    expect(shots.filter((x: { same?: boolean }) => !x.same).length).toBe(15)
    one = await reviewOf([FRAMES[0]])
    two = await reviewOf([FRAMES[1]])
  }, 600_000)

  skippable('F on the card opens focus review on the same page; the shell behind it is inert and Tab stays inside; Esc goes back to the card on that page, the keys on its verdict row; F the same', async () => {
    await openReview(many)
    await ev(`window.__mvJamUi.getState().setPage(3), 1`)
    await sleep(100)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-review]')`, 5000)
    expect(await ui('page')).toBe(3)
    expect(await ev(`document.querySelector('[data-jam-focus-mid] .nm').textContent`)).toBe('f03')
    expect(await ev(`document.querySelector('.jf-at').contains(document.activeElement)`)).toBe(true)
    // everything behind it inert: the card, the lane, the canvas
    expect(await ev(`[...document.querySelector('.sh-app').children].filter((e) => !e.classList.contains('jf-at') && !e.classList.contains('sh-tip')).every((e) => e.inert)`)).toBe(true)
    for (let i = 0; i < 14; i++) {
      await tab()
      expect(await ev(`document.querySelector('.jf-at').contains(document.activeElement) || document.activeElement === document.body`), `tab ${i}`).toBe(true)
    }
    await pic('frame')
    // a page moved in focus review is the card's page too
    await keyEvent({ key: 'ArrowDown', code: 'ArrowDown', windowsVirtualKeyCode: 40 })
    expect(await ui('page')).toBe(4)
    await escape()
    await until(`!document.querySelector('[data-jam-focus-review]')`, 5000)
    expect([await ui('focus'), await ui('page'), await ui('panel.id')]).toEqual([false, 4, many])
    expect(await ev(`[...document.querySelector('.sh-app').children].some((e) => e.inert)`)).toBe(false)
    await until(`!!document.activeElement?.closest('[data-jam-review]')`, 3000)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-review]')`, 5000)
    await press('f')
    await until(`!document.querySelector('[data-jam-focus-review]')`, 5000)
    expect(await ui('page')).toBe(4)
  })

  skippable('fifteen frames: about nine tiles show, the active one centred after ⌥→ six times; G opens All frames · 15 changed; a frame closes it on that page', async () => {
    await openReview(many)
    await ev(`window.__mvJamUi.getState().setPage(1), 1`)
    await press('f')
    await until(`!!document.querySelector('.jf-strip')`, 5000)
    for (let i = 0; i < 6; i++) await optRight()
    expect(await ui('page')).toBe(7)
    await sleep(400)
    const centred = await ev(`(() => { const v = document.querySelector('.jf-strip').getBoundingClientRect(), a = document.querySelector('.jf-film.on').getBoundingClientRect(); return Math.abs((a.left + a.right) / 2 - (v.left + v.right) / 2) })()`)
    expect(centred).toBeLessThanOrEqual(2)
    const whole = await ev(`(() => { const v = document.querySelector('.jf-strip').getBoundingClientRect(); return [...document.querySelectorAll('.jf-film')].filter((t) => { const r = t.getBoundingClientRect(); return r.left >= v.left - 1 && r.right <= v.right + 1 }).length })()`)
    expect(whole).toBeGreaterThanOrEqual(8)
    expect(whole).toBeLessThanOrEqual(10)
    expect(await ev(`document.querySelector('[data-jam-focus-count]').textContent`)).toBe('7 / 15')
    await press('g')
    await until(`!!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    expect(await ev(`document.querySelector('[data-jam-focus-sheet] .hd').textContent`)).toBe('All frames15 changed')
    await pic('all-frames')
    await mouseClick('[data-jam-focus-sheet] .jf-thumb[data-frame="f/f12"]')
    await until(`!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    expect(await ui('page')).toBe(12)
    expect(await ev(`document.querySelector('[data-jam-focus-mid] .nm').textContent`)).toBe('f12')
    // G and Esc: the sheet first, then the card
    await press('g'); await until(`!!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    await escape(); await until(`!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    expect(await ui('focus')).toBe(true)
  })

  skippable('Space held shows the Befores, let go the Afters; held and the window blurred, the Afters come back', async () => {
    expect(await ui('focus')).toBe(true)
    expect(await labels()).toEqual(['Before', 'After'])
    await spaceDown()
    await until(`[...document.querySelectorAll('.jf-lab > b')].every((b) => b.textContent === 'Before')`, 3000)
    await spaceUp()
    await until(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent).join() === 'Before,After'`, 3000)
    await spaceDown()
    await until(`[...document.querySelectorAll('.jf-lab > b')].every((b) => b.textContent === 'Before')`, 3000)
    await ev(`(window.dispatchEvent(new Event('blur')), 1)`)
    await until(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent).join() === 'Before,After'`, 3000)
    await spaceUp()
    await escape()
    await until(`!document.querySelector('[data-jam-focus-review]')`, 5000)
  })

  skippable('page 0, the overview: the bar reads Overview · 15 frames with no Both / Before / After; B is a recorded no-op; ⌥← and ↑ stay, ⌥→ goes to frame 1 and back; the last frame\'s ⌥→ stays', async () => {
    await openReview(many)
    await ev(`window.__mvJamUi.getState().setPage(0), 1`)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-review]')`, 5000)
    expect(await ui('page')).toBe(0)
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').dataset.jamFocusMid`)).toBe('overview')
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('Overview15 frames')
    expect(await ev(`!!document.querySelector('.jf-seg')`)).toBe(false)
    await pic('overview')
    // B: nothing to switch - recorded as a no-op with the card's reason, never a failure; the view kept (B's records only:
    // the Space hold's from the case before may still be on their way)
    const view0 = await ui('view')
    const flips = () => { try { return readFileSync(join(root, 'design', '.local', 'perf', 'page.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'cmd' && r.cmd === 'jam-before-after' && r.keys === 'b') } catch { return [] } }
    const flips0 = flips().length
    await press('b')
    await sleep(200)
    expect(await ui('view')).toBe(view0)
    let rec: Record<string, unknown>[] = []
    for (let i = 0; i < 50 && !rec.length; i++) { await ev(`(window.__mvRecorder?.send(), 1)`); await sleep(100); rec = flips().slice(flips0) }
    expect(rec).toEqual([expect.objectContaining({ phase: 'once', outcome: 'noop', why: 'overview' })])
    // the start of the list: ⌥← and ↑ stay on the overview
    await keyEvent({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 1 })
    await keyEvent({ key: 'ArrowUp', code: 'ArrowUp', windowsVirtualKeyCode: 38 })
    await sleep(200)
    expect(await ui('page')).toBe(0)
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').dataset.jamFocusMid`)).toBe('overview')
    // ⌥→ to frame 1: its name and the switch; ⌥← back to the overview
    await optRight()
    await until(`window.__mvJamUi.getState().page === 1`, 3000)
    expect(await ev(`document.querySelector('[data-jam-focus-mid] .nm').textContent`)).toBe('f01')
    expect(await ev(`!!document.querySelector('.jf-seg')`)).toBe(true)
    await keyEvent({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 1 })
    await until(`window.__mvJamUi.getState().page === 0`, 3000)
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('Overview15 frames')
    // the last frame: ⌥→ stays
    await ev(`window.__mvJamUi.getState().setPage(15), 1`)
    await sleep(150)
    await optRight()
    await sleep(200)
    expect(await ui('page')).toBe(15)
    expect(await ev(`document.querySelector('[data-jam-focus-mid] .nm').textContent`)).toBe('f15')
    expect(await ui('focus')).toBe(true)
    await escape()
    await until(`!document.querySelector('[data-jam-focus-review]')`, 5000)
    await ev(`(window.__mvJamUi.getState().close(), 1)`)
  })

  skippable('a control reached by Tab owns ⏎ and Space: a filmstrip tile opens its page and nothing is decided (Codex P1); a held key\'s repeats do nothing behind it', async () => {
    await openReview(many)
    await ev(`window.__mvJamUi.getState().setPage(1), 1`)
    await press('f')
    await until(`!!document.querySelector('.jf-strip')`, 5000)
    let on = false
    for (let i = 0; i < 40 && !on; i++) { await tab(); on = await ev(`!!document.activeElement?.matches('.jf-film:not(.on):not(.ans)')`) }
    expect(on).toBe(true)
    const want = Number(await ev(`document.activeElement.dataset.page`))
    expect(want).not.toBe(1)
    await enter()
    await until(`window.__mvJamUi.getState().page === ${want}`, 3000)
    // Space on the next tile Tabbed to: pressed too, never the hold
    await tab()
    const next = Number(await ev(`document.activeElement?.dataset.page ?? -1`))
    if (next >= 0) {
      await keyEvent({ key: ' ', code: 'Space', windowsVirtualKeyCode: 32, text: ' ' })
      await until(`window.__mvJamUi.getState().page === ${next}`, 3000)
      expect(await ev(`window.__mvFocusUi.getState().hold`)).toBe(false)
    }
    await sleep(300)
    expect(await ui('deciding')).toBe(null)
    expect(await ev(`(window.__mvJamUi.getState().round?.items ?? []).length`)).toBe(0)
    expect(await ev(`window.__mvJamQueue.getState().cards.find((c) => c.id === ${JSON.stringify(many)}).state`)).toBe('review')
    // a held key's repeats stay in focus review too: a held P never enters play behind it (Codex P2)
    await keyEvent({ key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80, text: 'p' })
    await keyEvent({ key: 'p', code: 'KeyP', windowsVirtualKeyCode: 80, text: 'p', autoRepeat: true })
    await sleep(300)
    expect(await ev(`!!window.__mvStore.getState().play`)).toBe(false)
    expect(await ui('focus')).toBe(true)
    // the pointer: a click on ⋯ opens the menu and gives the keyboard back to the overlay (never left on the button);
    // ⏎ under the open menu decides nothing (Codex confirm, P1)
    await mouseClick('[data-jam-focus-more]')
    await until(`!!document.querySelector('[data-jam-focus-menu]')`, 3000)
    expect(await ev(`document.activeElement?.classList.contains('jf-at')`)).toBe(true)
    await enter()
    await sleep(300)
    expect(await ui('deciding')).toBe(null)
    expect(await ev(`(window.__mvJamUi.getState().round?.items ?? []).length`)).toBe(0)
    expect(await ev(`window.__mvJamQueue.getState().cards.find((c) => c.id === ${JSON.stringify(many)}).state`)).toBe('review')
    await escape()   // the menu first
    await until(`!document.querySelector('[data-jam-focus-menu]')`, 3000)
    expect(await ui('focus')).toBe(true)
    // a filmstrip tile clicked: the keyboard back on the overlay too, so ⏎ is Approve all changes again (the next case's ⏎)
    await mouseClick('.jf-film[data-page="2"]')
    await until(`window.__mvJamUi.getState().page === 2`, 3000)
    expect(await ev(`document.activeElement?.classList.contains('jf-at')`)).toBe(true)
    await escape()
    await until(`!document.querySelector('[data-jam-focus-review]')`, 5000)
    await ev(`(window.__mvJamUi.getState().close(), 1)`)
  })

  skippable('⌘K opens no search over focus review; ⇧⏎ goes back to the card with its composer focused - the words typed at once land in it (Codex P2)', async () => {
    await openReview(many)
    await ev(`window.__mvJamUi.getState().setPage(2), 1`)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-review]')`, 5000)
    await keyEvent({ key: 'k', code: 'KeyK', windowsVirtualKeyCode: 75, modifiers: 4 })
    await sleep(300)
    expect(await ev(`!!document.querySelector('.sr-scrim')`)).toBe(false)
    expect(await ui('focus')).toBe(true)
    await keyEvent({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 })
    await until(`!window.__mvJamUi.getState().focus && window.__mvJamUi.getState().moreOpen`, 5000)
    await sleep(400)   // past giveFocusBack's two frames
    expect(await ev(`!!document.activeElement?.matches('[data-jam-quickfix] textarea')`)).toBe(true)
    await browser!.send('Input.insertText', { text: 'x' }, s)
    expect(await ev(`document.querySelector('[data-jam-quickfix] textarea').value`)).toBe('x')
    await keyEvent({ key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 })
    expect(await ev(`document.querySelector('[data-jam-quickfix] textarea').value`)).toBe('')
    await escape()
    await until(`!window.__mvJamUi.getState().moreOpen`, 3000)
    await ev(`(window.__mvJamUi.getState().close(), 1)`)
  })

  skippable('one ⏎ decides exactly one review - from the window and from a key a frame forwards - and the next opens in focus review; after the last, All reviewed with the round\'s line; Esc lands on the canvas', async () => {
    await openReview(one)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-review]')`, 5000)
    // one changed frame: no page 0, no filmstrip
    expect(await ev(`!!document.querySelector('.jf-strip')`)).toBe(false)
    await enter()
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(two)} && !window.__mvJamUi.getState().deciding`, 20_000)
    expect(await ui('focus')).toBe(true)
    expect(await ev(`window.__mvJamUi.getState().round.items.map((i) => i.card + ':' + i.verdict)`)).toEqual([`${one}:good`])
    expect(await ev(`window.__mvJamQueue.getState().cards.find((c) => c.id === ${JSON.stringify(two)}).state`)).toBe('review')
    // a key a frame forwards (the frames are inert behind it, but their keys still come through jamKey)
    await ev(`(() => { const f = document.querySelector('.sh-node iframe'); f.contentWindow.eval("parent.postMessage({ type: 'sh:key', key: 'ArrowRight' }, '*')"); return 1 })()`)
    await until(`!!document.querySelector('[data-jam-focus-review="done"]')`, 20_000)
    expect(await ev(`window.__mvJamUi.getState().round.items.map((i) => i.card + ':' + i.verdict)`)).toEqual([`${one}:good`, `${two}:later`])
    expect(await ev(`document.querySelector('[data-jam-summary]').textContent`)).toBe('2 reviews · 1 approved · 1 kept for later')
    await pic('all-reviewed')
    await escape()
    await until(`!document.querySelector('.jf-at')`, 5000)
    expect([await ui('focus'), await ui('panel'), await ui('round')]).toEqual([false, null, null])
    expect(await ev(`!document.activeElement?.closest('.jf-at')`)).toBe(true)
  })

  skippable('a second ⏎ while a decision is in flight decides nothing more; View leaves for the canvas, the review folded to its head and its frame selected', async () => {
    await openReview(many)
    await press('f')
    await until(`!!document.querySelector('[data-jam-focus-verdicts]')`, 5000)
    expect(await ev(`[...document.querySelectorAll('[data-jam-focus-verdicts] button')].map((b) => b.textContent)`)).toEqual(['Give feedback', 'Quick fix', 'Keep for later', 'Approve all changes', 'View'])
    await enter()
    await enter()
    // a new round (the last one ended with the panel and focus closed): the run kept for later comes back
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(two)} && !window.__mvJamUi.getState().deciding`, 20_000)
    expect(await ev(`window.__mvJamUi.getState().round.items.map((i) => i.card + ':' + i.verdict)`)).toEqual([`${many}:good`])
    expect([await ui('focus'), await ev(`window.__mvJamQueue.getState().cards.find((c) => c.id === ${JSON.stringify(two)}).state`)]).toEqual([true, 'review'])
    await press('v')
    await until(`!window.__mvJamUi.getState().focus && window.__mvJamUi.getState().fold === 'head'`, 5000)
    await until(`window.__mvStore.getState().selection.length === 1`, 5000)
    expect(await ev(`window.__mvStore.getState().selection.map((k) => window.__mvStore.getState().nodes.find((n) => n.key === k).frame)`)).toEqual(['f/f02'])
    expect(await ev(`!!document.querySelector('.jf-at')`)).toBe(false)
    await ev(`(window.__mvJamUi.getState().close(), 1)`)
  })
})
