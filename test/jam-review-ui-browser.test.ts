import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'

/**
 * Spec 41's review card in a real browser (package B): the gallery's `scenes-b.tsx` scenes - page 0, a frame page, one
 * changed frame, Quick fix, the folded head, a narrow window - in light and dark, with the shell's own styles.css. With
 * MARVER_SHOT_DIR set, every scene is shot in both themes. Skips without Chrome.
 */

const ROOT = join(import.meta.dirname, 'fixtures', 'jam-gallery')
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let origin = ''
let s = ''
const W = 1440, H = 900

beforeAll(async () => {
  vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent',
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
  if (browser) s = await browser.tab({ width: W, height: H })
}, 60_000)

afterAll(async () => { browser?.close(); await vite?.close() })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const skippable = (name: string, fn: () => Promise<void>, ms = 60_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const ev = (x: string, tab = s) => browser!.eval(tab, x)
const until = (x: string, ms = 10_000, tab = s) => browser!.until(tab, x, ms)
const open = async (q: string, tab = s) => {
  await browser!.go(tab, `${origin}/?${q}`)
  await browser!.until(tab, `!!document.querySelector('.sh-app') && document.fonts.status === 'loaded'`, 30_000)
  await sleep(300)
}
const shot = async (name: string, tab = s) => {
  if (!process.env.MARVER_SHOT_DIR) return
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, tab)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `jam-review-${name}.png`), Buffer.from(out.data, 'base64'))
}
/** Every scene in light and dark, shot both ways; ends on light. */
const both = async (q: string, name: string, tab = s) => {
  for (const theme of ['dark', 'light']) { await open(`${q}&theme=${theme}`, tab); await shot(`${name}-${theme}`, tab) }
}
const box = (sel: string, tab = s) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } })()`, tab)
const KEYS: Record<string, { code: string; vk: number }> = {
  Tab: { code: 'Tab', vk: 9 }, Escape: { code: 'Escape', vk: 27 }, Enter: { code: 'Enter', vk: 13 }, ArrowRight: { code: 'ArrowRight', vk: 39 }, ArrowLeft: { code: 'ArrowLeft', vk: 37 },
}
const key = async (k: string, mods: { alt?: boolean; shift?: boolean } = {}, tab = s) => {
  const m = (mods.alt ? 1 : 0) | (mods.shift ? 8 : 0)
  const d = KEYS[k] ?? { code: `Key${k.toUpperCase()}`, vk: k.toUpperCase().charCodeAt(0) }
  await browser!.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: k, code: d.code, windowsVirtualKeyCode: d.vk, modifiers: m }, tab)
  if (k.length === 1) await browser!.send('Input.dispatchKeyEvent', { type: 'char', text: k, key: k, modifiers: m }, tab)
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: d.code, windowsVirtualKeyCode: d.vk, modifiers: m }, tab)
}
const typeText = async (text: string, tab = s) => { await browser!.send('Input.insertText', { text }, tab) }
const hover = async (sel: string, tab = s) => {
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 2, y: 2 }, tab)
  const b = await box(sel, tab)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.w / 2, y: b.y + b.h / 2 }, tab)
}
const verdictText = (tab = s) => ev(`[...document.querySelectorAll('[data-jam-verdicts] button')].map((b) => [b.dataset.verdict, b.textContent.trim()])`, tab)

describe('the review card (spec 41 section 3)', () => {
  skippable('page 0: 560 px and full height at a 1440 window, the reply in full with "by", 7 frames 3 across in the black well, one verdict row with no key on a button', async () => {
    await both('scene=review-answer', 'answer')
    const panel = await box('.jm-focus')
    expect(panel.w).toBe(560)
    expect(panel.y).toBe(10)
    expect(panel.bottom).toBe(H - 10 - 56 - 2)
    const inner = await box('.jm-focus > .jm-panel')
    expect(inner.h).toBe(panel.h)
    expect(await ev(`document.querySelectorAll('[data-jam-overview] .jm-rv-thumb').length`)).toBe(7)
    const xs: number[] = await ev(`[...new Set([...document.querySelectorAll('[data-jam-overview] .jm-rv-thumb')].map((e) => Math.round(e.getBoundingClientRect().x)))]`)
    expect(xs.length).toBe(3)
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-overview]')).backgroundColor`)).toBe('rgb(10, 10, 11)')
    expect(await ev(`document.querySelector('[data-jam-answer] .who').textContent`)).toBe('by Claude Code · 0:47')
    expect(await verdictText()).toEqual([['feedback', 'Give feedback'], ['quick', 'Quick fix'], ['later', 'Keep for later'], ['good', 'Approve all changes']])
    expect(await ev(`document.querySelectorAll('.jm-review button kbd').length`)).toBe(0)
    // the head: the review stepper, ⋯, × in the row
    expect(await ev(`document.querySelector('[data-jam-reviews] .lb').textContent`)).toBe('2 of 3')
    expect(await ev(`!!document.querySelector('.jm-rv > .top [data-jam-menu-btn]') && !!document.querySelector('.jm-rv > .top [aria-label="Close"]')`)).toBe(true)
    // the well never shrinks under 140 px, the words never past 40 %
    const words = await box('[data-jam-answer]'), well = await box('[data-jam-overview]')
    expect(words.h).toBeLessThanOrEqual(inner.h * 0.4 + 1)
    expect(well.h).toBeGreaterThanOrEqual(140)
  })

  skippable('a long hover (700 ms) on Approve all changes shows "Approve all changes ⏎" - not at 300 ms', async () => {
    await open('scene=review-answer')
    await hover('[data-verdict="good"]')
    await sleep(300)
    expect(await ev(`!!document.querySelector('.sh-tip')`)).toBe(false)
    await until(`!!document.querySelector('.sh-tip')`, 2000)
    expect(await ev(`document.querySelector('.sh-tip').textContent`)).toBe('Approve all changes⏎')
    expect(await ev(`getComputedStyle(document.querySelector('.sh-tip .sh-tip-keys')).opacity`)).toBe('0.55')
    await shot('tip')
  })

  skippable('a thumbnail opens its frame page; the frame bar: the stepper with the name, New and 2/7, Both / Before / After, expand; a desktop frame stacks Before over After', async () => {
    await open('scene=review-answer')
    await ev(`document.querySelectorAll('[data-jam-overview] .jm-rv-thumb')[0].click(), 1`)
    await until(`!!document.querySelector('[data-jam-bar="frame"]')`)
    await both('scene=review-frame&page=1', 'frame')
    expect(await ev(`document.querySelector('[data-jam-frame-name] .nm').textContent`)).toBe('01-rows')
    expect(await ev(`document.querySelector('[data-jam-frame-name] .of').textContent`)).toBe('1/7')
    expect(await ev(`[...document.querySelectorAll('[data-jam-flip] button')].map((b) => b.textContent)`)).toEqual(['Both', 'Before', 'After'])
    await until(`document.querySelector('[data-jam-pair]')?.dataset.jamPair === 'stack'`)
    const shots = await ev(`[...document.querySelectorAll('.jm-rv-well .jm-shot')].map((e) => { const r = e.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) } })`)
    expect(shots.length).toBe(2)
    expect(shots[1].y).toBeGreaterThan(shots[0].y)
    expect(Math.abs(shots[0].w - shots[1].w)).toBeLessThan(2)
    expect(await ev(`[...document.querySelectorAll('.jm-rv-well .cap')].map((e) => e.textContent)`)).toEqual(['Before', 'After'])
    // the bar is 32 px
    expect((await box('.jm-rv-bar')).h).toBe(32)
  })

  skippable('page 0: the frame bar sits between the answer and the overview - "Overview 7 frames", ‹ off, no Both / Before / After, expand; same height, place and expand as on a frame page', async () => {
    await both('scene=review-answer', 'overview')
    const words = await box('[data-jam-answer]'), bar = await box('[data-jam-bar="overview"]'), well = await box('[data-jam-overview]')
    expect(bar).not.toBeNull()
    expect(bar.h).toBe(32)
    expect(bar.y).toBeGreaterThanOrEqual(words.bottom)
    expect(well.y).toBeGreaterThanOrEqual(bar.bottom)
    // the order in the card: the words, the bar, the well
    expect(await ev(`[...document.querySelector('.jm-rv').children].map((e) => e.matches('[data-jam-answer]') ? 'words' : e.matches('.jm-rv-bar') ? 'bar' : e.matches('[data-jam-overview]') ? 'well' : null).filter(Boolean)`)).toEqual(['words', 'bar', 'well'])
    expect(await ev(`document.querySelector('[data-jam-frame-name] .nm').textContent`)).toBe('Overview')
    expect(await ev(`document.querySelector('[data-jam-frame-name] .of').textContent`)).toBe('7 frames')
    expect(await ev(`!!document.querySelector('.jm-rv-bar [data-jam-new]')`)).toBe(false)
    expect(await ev(`document.querySelector('.jm-rv-bar [aria-label="Previous frame"]').disabled`)).toBe(true)
    expect(await ev(`document.querySelector('.jm-rv-bar [aria-label="Next frame"]').disabled`)).toBe(false)
    expect(await ev(`!!document.querySelector('[data-jam-flip]')`)).toBe(false)
    const expand = await box('.jm-rv-bar .jm-rv-expand')
    expect(expand).not.toBeNull()
    // the dim count reads like a frame page's 2/7
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-frame-name] .of')).color === getComputedStyle(document.querySelector('[data-jam-frame-name] .cr')).color`)).toBe(true)
    // expand: focus review, as F
    await hover('.jm-rv-bar .jm-rv-expand')
    await until(`document.querySelector('.sh-tip')?.textContent === 'Focus reviewF'`, 2000)
    await ev(`document.querySelector('.jm-rv-bar .jm-rv-expand').click(), 1`)
    expect(await ev(`window.__b.focus`)).toBe(1)
    // a frame page's bar: the same height, left and width, expand in the same place
    await open('scene=review-answer&page=1')
    const fbar = await box('[data-jam-bar="frame"]'), fexpand = await box('.jm-rv-bar .jm-rv-expand')
    expect([fbar.x, fbar.w, fbar.h]).toEqual([bar.x, bar.w, bar.h])
    expect([fexpand.x, fexpand.w]).toEqual([expand.x, expand.w])
  })

  skippable('page 0\'s stepper: › opens the first frame, whose ‹ goes back to the overview; the last frame\'s › is off', async () => {
    await open('scene=review-answer')
    await ev(`document.querySelector('.jm-rv-bar [aria-label="Next frame"]').click(), 1`)
    await until(`document.querySelector('[data-jam-bar="frame"] [data-jam-frame-name] .nm')?.textContent === '01-rows'`)
    expect(await ev(`document.querySelector('[data-jam-frame-name] .of').textContent`)).toBe('1/7')
    expect(await ev(`[...document.querySelectorAll('[data-jam-flip] button')].map((b) => b.textContent)`)).toEqual(['Both', 'Before', 'After'])
    expect(await ev(`document.querySelector('.jm-rv-bar [aria-label="Previous frame"]').disabled`)).toBe(false)
    await ev(`document.querySelector('.jm-rv-bar [aria-label="Previous frame"]').click(), 1`)
    await until(`!!document.querySelector('[data-jam-bar="overview"]') && !!document.querySelector('[data-jam-overview]')`)
    expect(await ev(`window.__b.pages`)).toEqual([1, 0])
    await open('scene=review-answer&page=7')
    expect(await ev(`document.querySelector('[data-jam-frame-name] .nm').textContent`)).toBe('08-no-votes')
    expect(await ev(`document.querySelector('[data-jam-frame-name] .of').textContent`)).toBe('7/7')
    expect(await ev(`document.querySelector('.jm-rv-bar [aria-label="Next frame"]').disabled`)).toBe(true)
  })

  skippable('page 0\'s label opens the name popover - every frame, none ringed; a tile opens that frame and closes it', async () => {
    await open('scene=review-answer')
    await ev(`document.querySelector('[data-jam-frame-name]').click(), 1`)
    await until(`!!document.querySelector('[data-jam-pop]')`)
    await shot('overview-popover')
    const bar = await box('.jm-rv-bar'), pop = await box('[data-jam-pop]')
    expect(Math.round(pop.w)).toBe(Math.round(bar.w))
    expect(Math.round(pop.y - bar.bottom)).toBe(6)
    expect(await ev(`document.querySelectorAll('[data-jam-pop] .jm-rv-thumb').length`)).toBe(7)
    expect(await ev(`document.querySelectorAll('[data-jam-pop] .jm-rv-thumb.on').length`)).toBe(0)
    await ev(`document.querySelectorAll('[data-jam-pop] .jm-rv-thumb')[2].click(), 1`)
    await until(`!document.querySelector('[data-jam-pop]') && document.querySelector('[data-jam-frame-name] .nm')?.textContent === '04-agent-reads'`)
    expect(await ev(`document.querySelector('[data-jam-frame-name] .of').textContent`)).toBe('3/7')
  })

  skippable('the name popover: as wide as the bar, 6 px under it, 4 columns, the current frame ringed; a click opens that frame and closes it', async () => {
    await both('scene=review-frame&page=1&pop=1', 'popover')
    const bar = await box('.jm-rv-bar'), pop = await box('[data-jam-pop]')
    expect(Math.round(pop.w)).toBe(Math.round(bar.w))
    expect(Math.round(pop.y - bar.bottom)).toBe(6)
    expect(await ev(`document.querySelectorAll('[data-jam-pop] .jm-rv-thumb.on').length`)).toBe(1)
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-pop]')).backgroundColor`)).toBe('rgb(20, 20, 24)')
    await ev(`document.querySelectorAll('[data-jam-pop] .jm-rv-thumb')[3].click(), 1`)
    await until(`!document.querySelector('[data-jam-pop]') && document.querySelector('[data-jam-frame-name] .nm')?.textContent === '05-team-avatars'`)
    // a new frame: its After alone, the switch dimmed and inert
    expect(await ev(`document.querySelectorAll('.jm-rv-well .jm-shot').length`)).toBe(1)
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-flip]')).opacity`)).toBe('0.3')
    expect(await ev(`!!document.querySelector('.jm-rv-bar [data-jam-new]')`)).toBe(true)
  })

  skippable('the name popover follows the bar: kept open from frame 1 to the overview and back, it stays 6 px under the bar each time', async () => {
    // the gallery keeps the popover open across pages (the shell closes it); a script click presses nothing outside it
    await open('scene=review-frame&page=1&pop=1')
    const under = async () => Math.round((await box('[data-jam-pop]')).y - (await box('.jm-rv-bar')).bottom)
    expect(await under()).toBe(6)
    const frameY = (await box('.jm-rv-bar')).y
    await ev(`document.querySelector('.jm-rv-bar [aria-label="Previous frame"]').click(), 1`)
    await until(`document.querySelector('.jm-rv-bar')?.dataset.jamBar === 'overview' && !!document.querySelector('[data-jam-pop]')`)
    expect((await box('.jm-rv-bar')).y).toBeGreaterThan(frameY)
    expect(await under()).toBe(6)
    await ev(`document.querySelector('.jm-rv-bar [aria-label="Next frame"]').click(), 1`)
    await until(`document.querySelector('.jm-rv-bar')?.dataset.jamBar === 'frame' && !!document.querySelector('[data-jam-pop]')`)
    expect(await under()).toBe(6)
  })

  skippable('a short window: the overview\'s popover ends inside the panel and scrolls to its last row', async () => {
    const t = await browser!.tab()
    try {
      await browser!.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 440, deviceScaleFactor: 1, mobile: false }, t)
      await open('scene=review-answer', t)
      await ev(`document.querySelector('[data-jam-frame-name]').click(), 1`, t)
      await until(`!!document.querySelector('[data-jam-pop]')`, 10_000, t)
      await sleep(200)
      await shot('overview-popover-short', t)
      const panel = await box('.jm-rv', t), pop = await box('[data-jam-pop]', t), bar = await box('.jm-rv-bar', t)
      expect(Math.round(pop.y - bar.bottom)).toBe(6)
      expect(pop.bottom).toBeLessThanOrEqual(panel.bottom)
      expect(await ev(`(() => { const p = document.querySelector('[data-jam-pop]'); return p.scrollHeight > p.clientHeight })()`, t)).toBe(true)
      await ev(`(() => { const p = document.querySelector('[data-jam-pop]'); p.scrollTop = p.scrollHeight; return 1 })()`, t)
      const last = await ev(`(() => { const a = [...document.querySelectorAll('[data-jam-pop] .jm-rv-thumb')]; const r = a[a.length - 1].getBoundingClientRect(); return r.bottom })()`, t)
      expect(last).toBeLessThanOrEqual(pop.bottom)
    } finally { await browser!.closeTab(t) }
  })

  skippable('one changed frame: no page 0, the reply on 2 lines with "more", the bar names the frame only, a phone pair side by side', async () => {
    await both('scene=review-one', 'one')
    expect(await ev(`!!document.querySelector('[data-jam-overview]')`)).toBe(false)
    const p = await box('.jm-rv-short p')
    expect(p.h).toBeLessThanOrEqual(13 * 1.5 * 2 + 1)
    expect(await ev(`document.querySelector('.jm-rv-short .more').textContent`)).toBe('more')
    expect(await ev(`!!document.querySelector('.jm-rv-step.one') && !document.querySelector('.jm-rv-bar .ar')`)).toBe(true)
    // no page 0, so no Overview: the one bar is the frame's
    expect(await ev(`document.querySelectorAll('.jm-rv-bar').length === 1 && !document.querySelector('[data-jam-bar="overview"]') && !!document.querySelector('[data-jam-bar="frame"] [data-jam-flip]')`)).toBe(true)
    await until(`document.querySelector('[data-jam-pair]')?.dataset.jamPair === 'side'`)
    const shots = await ev(`[...document.querySelectorAll('.jm-rv-well .jm-shot')].map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, right: r.right, y: r.y } })`)
    expect(Math.round(shots[1].x - shots[0].right)).toBe(32)
    // "more" unclamps in place
    await ev(`document.querySelector('.jm-rv-short .more').click(), 1`)
    await until(`(document.querySelector('.jm-rv-short p')?.getBoundingClientRect().height ?? 0) > 40`)
    // the panel stays full height
    expect((await box('.jm-focus > .jm-panel')).bottom).toBe(H - 10 - 56 - 2)
  })

  skippable('a run with only unchanged shots: no frame pages - the reply, then the verdict row', async () => {
    await both('scene=review-none', 'none')
    expect(await ev(`!!document.querySelector('.jm-rv-bar') || !!document.querySelector('.jm-big')`)).toBe(false)
    expect(await ev(`document.querySelectorAll('[data-jam-verdicts] button').length`)).toBe(4)
  })

  skippable('a shot with no After shows "No picture"; one with no Before (not new) "No before picture", the switch live', async () => {
    await both('scene=review-missing', 'missing')
    expect(await ev(`[...document.querySelectorAll('.jm-rv-well .jm-shot')].map((e) => e.textContent)`)).toEqual(['Before', 'No pictureAfter'])
    await ev(`document.querySelector('.jm-rv-bar .ar[aria-label="Next frame"]').click(), 1`)
    await until(`document.querySelector('[data-jam-frame-name] .nm')?.textContent === 'b'`)
    expect(await ev(`[...document.querySelectorAll('.jm-rv-well .jm-shot')].map((e) => e.textContent)`)).toEqual(['No before pictureBefore', 'After'])
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-flip]')).opacity`)).toBe('1')
  })

  skippable('Quick fix: the composer replaces the verdicts with the frame\'s chip; ⌥→ at the end of the words steps a frame and adds its chip; send names both frames; Esc keeps the draft', async () => {
    await both('scene=review-quickfix&page=1', 'quickfix')
    await until(`document.activeElement?.matches('[data-jam-quickfix] textarea')`)
    expect(await ev(`[...document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]')].map((e) => e.dataset.jamChip)`)).toEqual(['votes/01-rows'])
    // 0.42 (frame 34): the composer - @marver leads the words (no placeholder behind a tag)
    expect(await ev(`document.querySelector('[data-jam-quickfix] [data-composer="quick"] .cm-tag')?.textContent`)).toBe('@marver')
    // the well shows the After alone while it is open
    expect(await ev(`document.querySelectorAll('.jm-rv-well .jm-shot').length`)).toBe(1)
    await typeText('tighter rows')
    await key('ArrowRight', { alt: true })
    await until(`document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]').length === 2`)
    expect(await ev(`document.querySelector('[data-jam-frame-name] .nm').textContent`)).toBe('03-votes-view')
    await shot('quickfix-two-chips')
    // Esc: the composer closes, the draft stays
    await key('Escape')
    await until(`!document.querySelector('[data-jam-quickfix]') && !!document.querySelector('[data-jam-verdicts]')`)
    await ev(`document.querySelector('[data-verdict="quick"]').click(), 1`)
    await until(`document.querySelector('[data-jam-quickfix] textarea')?.value === 'tighter rows' && document.querySelectorAll('[data-jam-quickfix] [data-jam-chip]').length === 2`)
    await ev(`document.querySelector('[data-jam-quickfix] textarea').focus(), 1`)
    await key('Enter')
    await until(`window.__b.more.length === 1`)
    expect(await ev(`(({ text, frames }) => ({ text, frames }))(window.__b.more[0])`)).toEqual({ text: 'tighter rows', frames: ['votes/01-rows', 'votes/03-votes-view'] })   // (0.42: beside the composer's handle and refusal)
    expect(await ev(`window.__b.more[0].text.includes('@marver')`)).toBe(false)
  })

  skippable('the ⋯ menu: Show capture, Open thread, a divider, Feedback capture S, Focus review F', async () => {
    await both('scene=review-answer&menu=1', 'menu')
    expect(await ev(`[...document.querySelectorAll('[data-jam-menu] button')].map((b) => b.textContent)`)).toEqual(['Show capture', 'Open thread', 'Feedback captureS', 'Focus reviewF'])
    const m = await box('[data-jam-menu]')
    expect(m.w).toBeGreaterThanOrEqual(196)
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-menu]')).borderRadius`)).toBe('18px')
  })

  skippable('the folded head: Reviewing <run> · 7 changed frames, Capture feedback, Back to review, ×; recording, one line: Recording feedback on <run>, ×', async () => {
    await both('scene=folded-head', 'head')
    expect(await ev(`document.querySelector('.jm-fold').textContent`)).toBe('Reviewing Vote section compaction · 7 changed frames')
    expect(await ev(`[...document.querySelectorAll('.jm-head .jm-fbtn')].map((b) => b.textContent)`)).toEqual(['Capture feedback', 'Back to review'])
    const head = await box('.jm-focus.folded')
    expect(head.h).toBeLessThan(60)
    await both('scene=folded-head&rec=1', 'head-recording')
    expect(await ev(`document.querySelector('.jm-fold.live').textContent`)).toBe('Recording feedback on Vote section compaction')
    expect(await ev(`document.querySelectorAll('.jm-head .jm-fbtn').length`)).toBe(0)
    await both('scene=folded-head&pending=1', 'head-pending')
    expect(await ev(`document.querySelector('[data-jam-head-act="capture"]').disabled`)).toBe(true)
  })
})

describe('the review card in a small window (spec 41: 360 x 520)', () => {
  let t = ''
  skippable('360 x 520: the ghosts show their glyph only, Give feedback keeps its label, the overview goes to 2 columns, and Tab reaches every verdict', async () => {
    t = await browser!.tab()
    await browser!.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 520, deviceScaleFactor: 1, mobile: false }, t)
    await both('scene=review-narrow', 'narrow', t)
    expect((await box('.jm-focus', t)).w).toBe(360)
    expect(await verdictText(t)).toEqual([['feedback', 'Give feedback'], ['quick', ''], ['later', ''], ['good', '']])
    const xs: number[] = await ev(`[...new Set([...document.querySelectorAll('[data-jam-overview] .jm-rv-thumb')].map((e) => Math.round(e.getBoundingClientRect().x)))]`, t)
    expect(xs.length).toBe(2)
    // every verdict inside the window and reachable by Tab
    for (const v of ['feedback', 'quick', 'later', 'good']) expect((await box(`[data-verdict="${v}"]`, t)).right).toBeLessThanOrEqual(360)
    const reached = new Set<string>()
    for (let i = 0; i < 40 && reached.size < 4; i++) {
      await key('Tab', {}, t)
      const v = await ev(`document.activeElement?.dataset?.verdict ?? null`, t)
      if (v) reached.add(v)
    }
    expect([...reached].sort()).toEqual(['feedback', 'good', 'later', 'quick'])
    await browser!.closeTab(t)
  })
})

describe('a session record under review: the review card\'s verdict row (spec 41)', () => {
  /** A real press and release at an element's middle (a disabled button takes none). */
  const clickAt = async (sel: string, tab = s) => {
    const b = await box(sel, tab)
    const at = { x: b.x + b.w / 2, y: b.y + b.h / 2 }
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount: 1 }, tab)
  }
  const labels = (tab = s) => ev(`[...document.querySelectorAll('[data-jam-record] [data-jam-verdicts] button')].map((b) => b.getAttribute('aria-label'))`, tab)
  const NAMES = ['Quick fix', 'Keep for later', 'Approve all changes']

  skippable('wide: Quick fix, Keep for later, Approve all changes with their words and no key; 360 px: the glyphs only, each named, all inside the panel - in a 360 x 520 window too', async () => {
    await both('scene=record', 'record')
    expect(await verdictText()).toEqual([['quick', 'Quick fix'], ['later', 'Keep for later'], ['good', 'Approve all changes']])
    expect(await ev(`document.querySelectorAll('[data-jam-record] button kbd').length`)).toBe(0)
    await both('scene=record&w=360', 'record-360')
    const panel = await box('.jm-focus')
    expect(panel.w).toBe(360)
    expect(await ev(`document.querySelector('[data-jam-record]').classList.contains('narrow')`)).toBe(true)
    expect(await verdictText()).toEqual([['quick', ''], ['later', ''], ['good', '']])
    expect(await labels()).toEqual(NAMES)
    for (const v of ['quick', 'later', 'good']) expect((await box(`[data-jam-record] [data-verdict="${v}"]`)).right).toBeLessThanOrEqual(panel.right)
    expect(await ev(`(() => { const r = document.querySelector('[data-jam-record] [data-jam-verdicts]'); return r.scrollWidth <= r.clientWidth })()`)).toBe(true)
    // the name and its key stay in the tooltip
    await hover('[data-jam-record] [data-verdict="quick"]')
    await until(`!!document.querySelector('.sh-tip')`, 2000)
    expect(await ev(`document.querySelector('.sh-tip').textContent`)).toBe('Quick fix⇧⏎')
    // a 360 x 520 window: the panel fits the window, the verdicts inside it
    const t = await browser!.tab()
    try {
      await browser!.send('Emulation.setDeviceMetricsOverride', { width: 360, height: 520, deviceScaleFactor: 1, mobile: false }, t)
      await both('scene=record', 'record-window-360', t)
      expect((await box('.jm-focus', t)).right).toBeLessThanOrEqual(360)
      expect(await verdictText(t)).toEqual([['quick', ''], ['later', ''], ['good', '']])
      expect(await labels(t)).toEqual(NAMES)
      for (const v of ['quick', 'later', 'good']) expect((await box(`[data-jam-record] [data-verdict="${v}"]`, t)).right).toBeLessThanOrEqual(360)
    } finally { await browser!.closeTab(t) }
  })

  skippable('clicks: Quick fix opens the composer, Esc keeps the words; closed and reopened, the record opens on its verdicts and Quick fix brings the words back; Send, Keep for later and Approve all changes each decide once', async () => {
    await open('scene=record')
    await clickAt('[data-jam-record] [data-verdict="quick"]')
    await until(`document.activeElement?.matches('[data-jam-record] [data-jam-quickfix] textarea')`)
    expect(await ev(`window.__b.moreOpen`)).toEqual([true])
    await typeText('add the open questions')
    await key('Escape')
    await until(`!document.querySelector('[data-jam-quickfix]') && !!document.querySelector('[data-jam-record] [data-jam-verdicts]')`)
    // closed (a click elsewhere) and opened again: the verdicts, never the composer by itself
    await ev(`window.__rec.close(), 1`)
    await until(`!document.querySelector('[data-jam-record]')`)
    await ev(`window.__rec.open(), 1`)
    await until(`!!document.querySelector('[data-jam-record] [data-jam-verdicts]')`)
    await sleep(200)
    expect(await ev(`!!document.querySelector('[data-jam-quickfix]')`)).toBe(false)
    expect(await ev(`window.__b.moreOpen`)).toEqual([true, false])
    // Quick fix opened on purpose: the words are there; ⏎ sends them, once
    await clickAt('[data-jam-record] [data-verdict="quick"]')
    await until(`document.querySelector('[data-jam-record] [data-jam-quickfix] textarea')?.value === 'add the open questions'`)
    await key('Enter')
    await until(`window.__b.decide.length === 1`)
    expect(await ev(`[window.__b.decide, window.__b.more]`)).toEqual([['more'], ['add the open questions']])
    await until(`!!document.querySelector('[data-jam-record] [data-jam-verdicts]')`)
    await clickAt('[data-jam-record] [data-verdict="later"]')
    await clickAt('[data-jam-record] [data-verdict="good"]')
    await until(`window.__b.decide.length === 3`)
    expect(await ev(`window.__b.decide`)).toEqual(['more', 'later', 'good'])
  })

  skippable('busy (a decision with the server): every verdict disabled and the row aria-busy - clicks do nothing, Quick fix never opens; its Send and ⏎ wait too; free again, a click decides', async () => {
    await open('scene=record&busy=1')
    expect(await ev(`document.querySelector('[data-jam-record] [data-jam-verdicts]').getAttribute('aria-busy')`)).toBe('true')
    expect(await ev(`[...document.querySelectorAll('[data-jam-record] [data-jam-verdicts] button')].map((b) => b.disabled)`)).toEqual([true, true, true])
    for (const v of ['quick', 'later', 'good']) await clickAt(`[data-jam-record] [data-verdict="${v}"]`)
    await sleep(200)
    expect(await ev(`[window.__b.decide, window.__b.moreOpen, !!document.querySelector('[data-jam-quickfix]')]`)).toEqual([[], [], false])
    // free: Quick fix opens; busy again with words in it: Send disabled, ⏎ sends nothing
    await ev(`window.__rec.setBusy(false), 1`)
    await until(`!document.querySelector('[data-jam-record] [data-jam-verdicts]')?.hasAttribute('aria-busy')`)
    await clickAt('[data-jam-record] [data-verdict="quick"]')
    await until(`document.activeElement?.matches('[data-jam-record] [data-jam-quickfix] textarea')`)
    await typeText('one more line')
    await ev(`window.__rec.setBusy(true), 1`)
    await until(`document.querySelector('[data-jam-record] .jm-send')?.disabled === true`)
    await key('Enter')
    await sleep(200)
    expect(await ev(`window.__b.decide`)).toEqual([])
    await key('Escape')
    await ev(`window.__rec.setBusy(false), 1`)
    await until(`document.querySelector('[data-jam-record] [data-verdict="later"]')?.disabled === false`)
    await clickAt('[data-jam-record] [data-verdict="later"]')
    await until(`window.__b.decide.length === 1`)
    expect(await ev(`window.__b.decide`)).toEqual(['later'])
  })
})
