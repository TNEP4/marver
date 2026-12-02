import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcess } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * Spec 41's review, end to end (package B): a REAL dev server with jam on, a fake `claude` that changes the frames it is
 * asked about, a REAL browser. Decisions wait for the server and move on through the review round; B is kept across
 * reviews; Quick fix gathers frames and Esc keeps its draft; the folded head survives a click on the canvas and a comment;
 * Give feedback starts a session and a capture linked to the run, and refuses cleanly. Skips without Chrome.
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
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `review-e2e-${name}.png`), Buffer.from(out.data, 'base64'))
}

// the fake agent answers every member, and changes the words of every frame (so each run has a changed After)
const FAKE_CLAUDE = `#!/usr/bin/env node
const fs = require('fs')
const goal = process.argv[process.argv.indexOf('-p') + 1] || ''
const file = (/design\\/\\.local\\/jam\\/packets\\/[\\w-]+\\.json/.exec(goal) || [])[0]
if (!file) process.exit(1)
const p = JSON.parse(fs.readFileSync(file, 'utf8'))
for (const f of ['a', 'b', 'c']) { const t = 'design/scenes/spec/' + f + '.tsx'; try { fs.writeFileSync(t, fs.readFileSync(t, 'utf8').replace(/A line[^<]*/, 'A line ' + Date.now())) } catch {} }
const F = '\`\`\`'
process.stdout.write(JSON.stringify({ type: 'result', result: p.members.map((m) => F + 'marver-reply ' + m.id + '\\nDone - the rows are tighter.\\n' + F).join('\\n') }) + '\\n')
`
const frame = (name: string) => `export const meta = { title: '${name}', viewport: 'laptop' }
export default () => <main style={{ minHeight: '100vh', background: 'linear-gradient(135deg, #fde, #def)' }}><h1 id="h">${name}</h1><p id="p">A line</p><button id="b">Go</button></main>
`

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-jam-review-'))
  bin = mkdtempSync(join(tmpdir(), 'mv-jam-review-bin-'))
  writeFileSync(join(bin, 'claude'), FAKE_CLAUDE)
  chmodSync(join(bin, 'claude'), 0o755)
  put('package.json', { name: 'jam-review', private: true, type: 'module' })
  const repoRoot = join(import.meta.dirname, '..'), repoNm = join(repoRoot, 'node_modules')
  mkdirSync(join(root, 'node_modules', '@marver-design'), { recursive: true })
  for (const e of readdirSync(repoNm)) { if (e !== '.bin' && e !== '.vite' && e !== '.vite-marver' && e !== '@marver-design') symlinkSync(join(repoNm, e), join(root, 'node_modules', e)) }
  symlinkSync(repoRoot, join(root, 'node_modules', '@marver-design', 'marver'))
  put('design/config.ts', "export default { jam: { agent: 'claude', concurrency: 1 } }\n")
  for (const f of ['a', 'b', 'c']) put(`design/scenes/spec/${f}.tsx`, frame(f.toUpperCase()))
  put('design/boards/main.json', { version: 1, name: 'main', auto: false, order: 0, nodes: [{ frame: 'spec/a' }, { frame: 'spec/b' }, { frame: 'spec/c' }] })
  server = spawn(process.execPath, [CLI, 'dev', '--root', root, '--port', String(PORT)], { cwd: root, stdio: 'pipe', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, BROWSER: 'none', CI: '1', MARVER_MODELS: join(root, 'no-models') } })
  server.stdout?.on('data', (d) => { log += d; const m = log.match(/→ (http:\/\/localhost:\d+)\//); if (m) ORIGIN = m[1] })
  server.stderr?.on('data', (d) => { log += d })
  const t0 = Date.now()
  while (Date.now() - t0 < 60_000 && !/→ http:\/\/localhost:\d+\//.test(log)) await sleep(100)
  while (Date.now() - t0 < 60_000) { if (await fetch(`${ORIGIN}/`).then((r) => r.ok, () => false)) break; await sleep(200) }
  browser = await Browser.launch()
  if (!browser) return
  s = await browser.tab({ width: 1600, height: 1000 })
  await browser.go(s, `${ORIGIN}/#/b/main`)
  await until(`window.__mvStore?.getState().nodes.length === 3 && window.__mvStore.getState().nodes.every((n) => n.status === 'ready') && !!window.__mvJamQueue && !!window.__mvJamVoice`, 45_000)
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

const skippable = (name: string, fn: () => Promise<void>, ms = 180_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const key = (k: string, mods: { shift?: boolean } = {}) => browser!.press(s, k, mods)
const keyEvent = async (base: Record<string, unknown>) => {
  await browser!.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, s)
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', ...base }, s)
}
const enter = () => keyEvent({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 })
const shiftEnter = () => keyEvent({ key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, modifiers: 8 })
const escape = () => keyEvent({ key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 })
const right = (alt = false) => keyEvent({ key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39, ...(alt ? { modifiers: 1 } : {}) })
const ui = (x: string) => ev(`window.__mvJamUi.getState().${x}`)
const stateOf = (id: string) => ev(`(window.__mvJamQueue.getState().cards ?? []).find((c) => c.id === ${JSON.stringify(id)})?.state ?? null`)
const mouse = async (x: number, y: number) => {
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, s)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, s)
}
/** A frame's middle on screen, brought into view first. */
const frameAt = async (frameId: string) => {
  await ev(`(() => { const st = window.__mvStore.getState(); window.__mvJamCanvas.fitNodes([st.nodes.find((n) => n.frame === ${JSON.stringify(frameId)}).key]); return 1 })()`)
  await sleep(500)
  return ev(`(() => { const st = window.__mvStore.getState(); const k = st.nodes.find((n) => n.frame === ${JSON.stringify(frameId)}).key; const r = document.querySelector('.sh-node[data-node="' + k + '"]').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + Math.min(r.height / 2, 120) } })()`)
}

/** A capture about `frames` (a click on each while it records), sent straight to the queue (E): its run, in review. */
async function reviewOf(...frames: string[]): Promise<string> {
  await ev(`(window.__mvJamUi.getState().close(), window.__mvStore.getState().select(null), window.__mvStore.getState().selectMany([]), 1)`)
  // the pointer on the first frame before it starts: a hover over another frame would make it part of the capture
  const first = await frameAt(frames[0])
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: first.x, y: first.y }, s)
  await key('s'); await until(`!!window.__mvJamCapture.getState().current`)
  const id = await ev(`window.__mvJamCapture.getState().current`)
  for (const f of frames) {
    const at = f === frames[0] ? first : await frameAt(f)
    await mouse(at.x, at.y)
    await until(`(window.__mvJamCapture.getState().caps[${JSON.stringify(id)}]?.steps ?? []).some((x) => x.event === 'click' && x.frame === ${JSON.stringify(f)})`, 5000)
  }
  await ev(`window.__mvJamCapture.getState().note('tighter rows'), 1`)
  await key('e')
  try { await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(id)} && c.state === 'review')`, 90_000) } catch (e) {
    throw new Error(`${(e as Error).message}\ncard: ${JSON.stringify(await ev(`(window.__mvJamQueue.getState().cards ?? []).find((c) => c.id === ${JSON.stringify(id)}) ?? null`))}\nlog: ${log.slice(-1500)}`)
  }
  expect(await ev(`(window.__mvJamQueue.getState().cards ?? []).find((c) => c.id === ${JSON.stringify(id)}).shots.filter((x) => !x.same).map((x) => x.frame)`)).toEqual(frames)
  return id
}
const focusInPanel = () => ev(`!!document.activeElement?.closest('[data-jam-review]')`)

let r1 = '', r2 = '', r3 = ''

describe('decisions wait for the server and walk the review round (spec 41 section 3)', () => {
  skippable('→, a click on Keep for later: each opens the next review with the focus in the panel and B kept; after the third the panel closes; V shows them again', async () => {
    r1 = await reviewOf('spec/a'); r2 = await reviewOf('spec/b'); r3 = await reviewOf('spec/c')
    await ev(`window.__mvJamUi.getState().close(), 1`)
    await key('v')
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r1)} && !!document.querySelector('[data-jam-review] .jm-big img')`, 10_000)
    expect(await ui('round')).toEqual({ items: [] })
    await key('b'); await key('b')
    expect(await ui('view')).toBe('after')
    await pic('card-r1')
    await right()
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r2)}`, 10_000)
    await until(`!!document.activeElement?.closest('[data-jam-review]')`, 3000)
    expect(await ui('view')).toBe('after')
    expect(await ev(`document.querySelector('[data-jam-flip] [aria-pressed="true"]')?.textContent`)).toBe('After')
    // a click on Keep for later: the same, by click
    await ev(`document.querySelector('[data-verdict="later"]').click(), 1`)
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r3)}`, 10_000)
    await until(`!!document.activeElement?.closest('[data-jam-review]')`, 3000)
    expect(await focusInPanel()).toBe(true)
    // the third: no clamping on the last - the panel closes, the round ends
    await right()
    await until(`window.__mvJamUi.getState().panel === null && window.__mvJamUi.getState().round === null`, 10_000)
    for (const id of [r1, r2, r3]) expect(await stateOf(id)).toBe('review')
    // a new round shows the kept ones again
    await key('v')
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r1)}`, 5000)
    await ev(`window.__mvJamUi.getState().setView('both'), 1`)
  })

  skippable('a double ⏎ decides one review only, and the next opens', async () => {
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r1)}`, 5000)
    await Promise.all([enter(), enter()])
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r2)} && window.__mvJamUi.getState().deciding === null`, 10_000)
    await sleep(500)
    expect(await stateOf(r1)).toBe('done')
    expect(await stateOf(r2)).toBe('review')
    expect((await ui('round')).items.map((i: any) => [i.card, i.verdict])).toEqual([[r1, 'good']])
  })

  skippable('a refused Approve (a stale rev) keeps the review, records nothing and says so', async () => {
    await until(`window.__mvJamUi.getState().panel?.id === ${JSON.stringify(r2)}`, 5000)
    await ev(`(() => { const q = window.__mvJamQueue; q.setState({ cards: q.getState().cards.map((c) => c.id === ${JSON.stringify(r2)} ? { ...c, rev: c.rev + 50 } : c) }); return 1 })()`)
    await enter()
    await until(`/did not go through/.test(document.body.textContent ?? '')`, 10_000)
    expect(await ui('panel?.id')).toBe(r2)
    expect((await ui('round')).items.some((i: any) => i.card === r2)).toBe(false)
    expect(await stateOf(r2)).toBe('review')
  })

  skippable('moving to another review while a decision is in flight leaves you there', async () => {
    await ev(`(() => { const f = window.fetch; window.__slowFetch = f; window.fetch = async (u, init) => { if (String(u).includes('/api/jam/card')) await new Promise((r) => setTimeout(r, 900)); return f(u, init) }; return 1 })()`)
    try {
      await enter()   // r2, approved - slowly
      await until(`window.__mvJamUi.getState().deciding === ${JSON.stringify(r2)}`, 3000)
      // the verdicts are off while it is in flight
      expect(await ev(`document.querySelector('[data-verdict="good"]').disabled && document.querySelector('[data-jam-verdicts]').getAttribute('aria-busy') === 'true'`)).toBe(true)
      await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(r3)} }), 1`)
      await until(`window.__mvJamUi.getState().deciding === null`, 10_000)
      expect(await stateOf(r2)).toBe('done')
      expect(await ui('panel?.id')).toBe(r3)
    } finally { await ev(`(window.fetch = window.__slowFetch, 1)`) }
  })
})

describe('one verdict at a time, whichever its entry (Codex P1)', () => {
  skippable('S and ⇧⏎ while an Approve awaits the server do nothing: no capture, no session, no composer - and the refused Approve keeps the review', async () => {
    await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(r3)} }), 1`)
    await until(`!!document.querySelector('[data-verdict="feedback"]')`, 5000)
    expect(await ev(`!!window.__mvJamQueue.getState().session || !!window.__mvJamCapture.getState().current`)).toBe(false)
    // a stale rev, answered slowly: the Approve is in flight, then refused (r3 stays in review for the cases below)
    await ev(`(() => { const f = window.fetch; window.__slowFetch = f; window.fetch = async (u, init) => { if (String(u).includes('/api/jam/card')) await new Promise((r) => setTimeout(r, 900)); return f(u, init) }; return 1 })()`)
    try {
      await ev(`(() => { const q = window.__mvJamQueue; q.setState({ cards: q.getState().cards.map((c) => c.id === ${JSON.stringify(r3)} ? { ...c, rev: c.rev + 50 } : c) }); return 1 })()`)
      await enter()
      await until(`window.__mvJamUi.getState().deciding === ${JSON.stringify(r3)}`, 3000)
      await key('s')
      await shiftEnter()
      await sleep(200)
      expect(await ev(`[!!window.__mvJamCapture.getState().current, window.__mvJamUi.getState().fold, window.__mvJamUi.getState().moreOpen, window.__mvJamUi.getState().feedback]`)).toEqual([false, null, false, null])
      await until(`window.__mvJamUi.getState().deciding === null`, 10_000)
      await until(`/did not go through/.test(document.body.textContent ?? '')`, 5000)
      await sleep(300)
      expect(await ev(`[!!window.__mvJamQueue.getState().session, !!window.__mvJamCapture.getState().current, window.__mvJamUi.getState().panel?.id ?? null, window.__mvJamUi.getState().fold]`)).toEqual([false, false, r3, null])
      expect((await ui('round')).items.some((i: any) => i.card === r3)).toBe(false)
      expect(await stateOf(r3)).toBe('review')
    } finally { await ev(`(window.fetch = window.__slowFetch, 1)`) }
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(r3)} && c.state === 'review')`, 5000)
    await ev(`window.__mvJamUi.getState().close(), 1`)
  })
})

describe('Quick fix gathers frames; Esc keeps the draft (spec 41 section 3)', () => {
  skippable('opened on frame 1, ⌥→ to frame 2, send: one reply naming both frames, sent without @marver; Esc then ⇧⏎ brings the words and chips back', async () => {
    const r4 = await reviewOf('spec/a', 'spec/b')
    await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(r4)} }), 1`)
    await until(`!!document.querySelector('[data-jam-overview]')`, 10_000)
    // page 0: the bar reads Overview, no Both / Before / After - B there switches nothing (a no-op, the view kept)
    await until(`document.querySelector('[data-jam-bar="overview"] [data-jam-frame-name] .nm')?.textContent === 'Overview'`, 3000)
    const view0 = await ui('view')
    const flips = () => { try { return readFileSync(join(root, 'design', '.local', 'perf', 'page.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((r) => r.kind === 'cmd' && r.cmd === 'jam-before-after') } catch { return [] } }
    const flips0 = flips().length
    await key('b')
    await sleep(200)
    expect(await ui('view')).toBe(view0)
    // recorded as a no-op with its reason, never a failure or silence (Codex r1)
    let rec: Record<string, unknown>[] = []
    for (let i = 0; i < 50 && !rec.length; i++) { await ev(`(window.__mvRecorder?.send(), 1)`); await sleep(100); rec = flips().slice(flips0) }
    expect(rec).toEqual([expect.objectContaining({ phase: 'once', outcome: 'noop', why: 'overview' })])
    expect(await ev(`!!document.querySelector('[data-jam-flip]')`)).toBe(false)
    // ⌥← on the overview: nothing before it, the page stays 0
    await keyEvent({ key: 'ArrowLeft', code: 'ArrowLeft', windowsVirtualKeyCode: 37, modifiers: 1 })
    await sleep(200)
    expect(await ui('page')).toBe(0)
    expect(await ev(`!!document.querySelector('[data-jam-bar="overview"]')`)).toBe(true)
    // F on the overview: focus review opens on page 0; F again comes back to the card's overview
    await key('f')
    await until(`window.__mvJamUi.getState().focus === true`, 3000)
    expect(await ui('page')).toBe(0)
    await key('f')
    await until(`window.__mvJamUi.getState().focus === false && !!document.querySelector('[data-jam-bar="overview"]')`, 3000)
    // the name popover opened on the overview closes on a page change: it belongs to the bar it opened under, which moves
    await ev(`document.querySelector('[data-jam-bar="overview"] [data-jam-frame-name]').click(), 1`)
    await until(`!!document.querySelector('[data-jam-pop]')`, 3000)
    await right(true)    // page 0 -> frame 1
    await until(`!!document.querySelector('[data-jam-bar="frame"]')`, 3000)
    expect(await ev(`[window.__mvJamUi.getState().pop, !!document.querySelector('[data-jam-pop]')]`)).toEqual([false, false])
    const f1 = await ev(`document.querySelector('[data-jam-frame-name] .nm').textContent`)
    await shiftEnter()
    await until(`document.activeElement?.matches('[data-jam-quickfix] textarea')`, 3000)
    // typed at once as it opens: the frame's chip (added as it opens) and the words both stay
    await browser!.send('Input.insertText', { text: 'tighter, please' }, s)
    await until(`[...document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]')].map((e) => e.dataset.jamChip.split('/').pop()).join() === ${JSON.stringify(f1)}`, 3000)
    await right(true)    // at the end of the words: the next frame, its chip added
    try { await until(`document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]').length === 2`, 3000) } catch (e) {
      throw new Error(`${(e as Error).message} ${JSON.stringify(await ev(`({ page: window.__mvJamUi.getState().page, chips: [...document.querySelectorAll('[data-jam-chip]')].map((x) => x.dataset.jamChip), active: document.activeElement?.tagName, sel: document.activeElement?.selectionStart, len: document.activeElement?.value?.length, pages: document.querySelector('[data-jam-frame-name] .of')?.textContent })`))}`)
    }
    const chips: string[] = await ev(`[...document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]')].map((e) => e.dataset.jamChip)`)
    expect(chips.map((c) => c.split('/').pop())).toContain(f1)
    await pic('quickfix')
    await escape()
    await until(`!document.querySelector('[data-jam-quickfix]')`, 3000)
    await shiftEnter()
    await until(`document.querySelector('[data-jam-quickfix] textarea')?.value === 'tighter, please' && document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]').length === 2`, 3000)
    await ev(`(() => { const f = window.fetch; window.__plainFetch = f; window.__posts = []; window.fetch = (u, init) => { if (String(u).includes('/api/jam/card') && init?.body) window.__posts.push(JSON.parse(init.body)); return f(u, init) }; return 1 })()`)
    try {
      await enter()
      await until(`window.__posts.some((p) => p.action === 'more')`, 5000)
      const post = (await ev(`window.__posts`)).find((p: any) => p.action === 'more')
      expect(post.body).toBe('tighter, please')
      expect(post.body).not.toContain('@marver')
      expect([...post.frames].sort()).toEqual([...chips].sort())
      await until(`window.__mvJamUi.getState().round?.items.some((i) => i.card === ${JSON.stringify(r4)} && i.verdict === 'more') ?? window.__mvJamUi.getState().round === null`, 10_000)
    } finally { await ev(`(window.fetch = window.__plainFetch, 1)`) }
  })
})

describe('feedback on a run (spec 41 section 5)', () => {
  skippable('Give feedback with no session: a session and a capture linked to the run; the head reads "Recording feedback on" only once the capture exists; × drops it and keeps the head', async () => {
    await until(`(window.__mvJamQueue.getState().cards ?? []).some((c) => c.id === ${JSON.stringify(r3)} && c.state === 'review')`, 5000)
    expect(await ev(`!!window.__mvJamQueue.getState().session`)).toBe(false)
    await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(r3)} }), 1`)
    await until(`!!document.querySelector('[data-verdict="feedback"]')`, 5000)
    // every frame from here: a head that says recording always has the capture
    await ev(`(window.__lies = 0, window.__watch = true, (function f() { if (document.querySelector('[data-jam-head="recording"]') && !window.__mvJamCapture.getState().current) window.__lies++; if (window.__watch) requestAnimationFrame(f) })(), 1)`)
    await ev(`document.querySelector('[data-verdict="feedback"]').click(), 1`)
    await until(`!!window.__mvJamQueue.getState().session && !!window.__mvJamCapture.getState().current`, 15_000)
    const cur = await ev(`window.__mvJamCapture.getState().current`)
    expect(await ev(`window.__mvJamCapture.getState().caps[${JSON.stringify(cur)}].reviewing?.card`)).toBe(r3)
    await until(`!!document.querySelector('[data-jam-head="recording"]')`, 3000)
    expect(await ev(`document.querySelector('.jm-fold.live').textContent`)).toContain('Recording feedback on')
    await pic('head-recording')
    await ev(`(window.__watch = false, 1)`)
    expect(await ev(`window.__lies`)).toBe(0)
    // ×: the capture drops, the head stays folded
    await ev(`document.querySelector('[data-jam-head="recording"] .jm-rib').click(), 1`)
    await until(`!window.__mvJamCapture.getState().current && !!document.querySelector('[data-jam-head="folded"]')`, 5000)
    expect(await ui('fold')).toBe('head')
  })

  skippable('the guard: from the folded head a click on a frame and an opened comment leave it open; then S records a capture linked to the run - pressed twice, one capture', async () => {
    expect(await ui('fold')).toBe('head')
    const at = await frameAt('spec/c')
    await mouse(at.x, at.y)
    await sleep(300)
    expect(await ui('panel?.id')).toBe(r3)
    expect(await ui('fold')).toBe('head')
    // a comment opening (its thread) leaves it too
    const t = await ev(`window.__mvComments.getState().threads.find((x) => x.capture)?.id ?? window.__mvComments.getState().threads[0]?.id ?? null`)
    if (t) {
      await ev(`window.__mvComments.getState().setActive(${JSON.stringify(t)}), 1`)
      await sleep(300)
      expect(await ui('panel?.id')).toBe(r3)
      await ev(`window.__mvComments.getState().setActive(null), 1`)
    }
    const before = await ev(`Object.keys(window.__mvJamCapture.getState().caps).length`)
    await Promise.all([key('s'), key('s')])
    await until(`!!window.__mvJamCapture.getState().current`, 10_000)
    await sleep(500)
    const cur = await ev(`window.__mvJamCapture.getState().current`)
    expect(await ev(`window.__mvJamCapture.getState().caps[${JSON.stringify(cur)}].reviewing?.card`)).toBe(r3)
    expect(await ev(`Object.keys(window.__mvJamCapture.getState().caps).length`)).toBe(before + 1)
    expect((await ui('round')).items.some((i: any) => i.card === r3 && i.verdict === 'feedback')).toBe(true)
    await escape()   // drops it (the capture row's Esc)
    await until(`!window.__mvJamCapture.getState().current`, 5000)
    // and the run is undecided again, as the head's × leaves it (Codex P2)
    expect((await ui('round')).items.some((i: any) => i.card === r3 && i.verdict === 'feedback')).toBe(false)
  })

  skippable('with another capture recording, Give feedback says so and the head stays folded, not recording', async () => {
    await ev(`window.__mvJamUi.getState().close(), 1`)
    await key('s'); await until(`!!window.__mvJamCapture.getState().current`)
    const other = await ev(`window.__mvJamCapture.getState().current`)
    await ev(`window.__mvJamUi.getState().open({ kind: 'review', id: ${JSON.stringify(r3)} }), 1`)
    await until(`!!document.querySelector('[data-verdict="feedback"]')`, 5000)
    await ev(`document.querySelector('[data-verdict="feedback"]').click(), 1`)
    await until(`/a capture is recording/.test(document.body.textContent ?? '')`, 5000)
    expect(await ui('fold')).toBe('head')
    expect(await ev(`!!document.querySelector('[data-jam-head="folded"]')`)).toBe(true)
    expect(await ev(`window.__mvJamCapture.getState().current`)).toBe(other)
    expect(await ev(`window.__mvJamCapture.getState().caps[${JSON.stringify(other)}].reviewing ?? null`)).toBe(null)
    await escape()
    await until(`!window.__mvJamCapture.getState().current`, 5000)
    await ev(`window.__mvJamUi.getState().close(), 1`)
  })
})
