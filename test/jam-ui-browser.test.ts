import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'

/**
 * Jam V2's presentational pieces (spec 27) in a real browser: the lane, the capture tile, the focus
 * panel with the read-back and the review, the notes card, a capture in its thread, the edge ring and
 * points - each from test/fixtures/jam-gallery, in a real `.sh-app` with the shell's own styles.css.
 * With MARVER_SHOT_DIR set, every scene is shot light and dark. Skips without Chrome.
 */

const ROOT = join(import.meta.dirname, 'fixtures', 'jam-gallery')
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let origin = ''
let s = ''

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
  if (browser) s = await browser.tab({ width: 1280, height: 800 })
}, 60_000)

afterAll(async () => { browser?.close(); await vite?.close() })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const skippable = (name: string, fn: () => Promise<void>, ms = 60_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const open = async (q: string) => {
  await browser!.go(s, `${origin}/?${q}`)
  await browser!.until(s, `!!document.querySelector('.sh-app') && document.fonts.status === 'loaded'`, 30_000)
  await new Promise((r) => setTimeout(r, 250))
}
const shot = async (name: string) => {
  if (!process.env.MARVER_SHOT_DIR) return
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, s)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `jam-ui-${name}.png`), Buffer.from(out.data, 'base64'))
}
const box = (sel: string) => browser!.eval(s, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } })()`)

describe('Jam V2 gallery: the lane', () => {
  skippable('tiles are two lines, 44 px, in time order; the recording tile is last and never cut; only the selected tile wears the ring; no folds', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=lane&theme=${theme}`)
      await shot(`lane-${theme}`)
    }
    const tiles = await browser!.eval(s, `[...document.querySelectorAll('.jm-lane .jm-card')].map((e) => ({ id: e.dataset.tile, h: e.getBoundingClientRect().height, lines: e.querySelectorAll('.tx > span').length, ring: getComputedStyle(e).boxShadow.includes('0px 0px 0px 2px') }))`)
    expect(tiles.map((t: any) => t.id)).toEqual(['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i'])
    expect(tiles.every((t: any) => t.h === 44 && t.lines === 2)).toBe(true)
    expect(tiles.filter((t: any) => t.ring).map((t: any) => t.id)).toEqual(['b'])
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-fold').length`)).toBe(0)
    // the recording tile: the last child, inside the viewport, whole
    expect(await browser!.eval(s, `document.querySelector('.jm-lane-in').lastElementChild.dataset.tile`)).toBe('capturing')
    const chip = await box('.jm-chip')
    expect(chip.h).toBe(44)
    expect(chip.right).toBeLessThanOrEqual(1280 - 10 + 0.5)
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-live-dot')).backgroundColor`)).toBe('rgb(0, 210, 224)')   // teal (dark)
  })

  // Nic, 29 Oct: "Your session" said nothing - the tile says the tool at work, and whose run it is shows on hover: "a tooltip
  // ... dark in light mode and light in dark mode"
  skippable('a working tile\'s status line says whose run it is on hover, in the shell\'s tooltip - dark in light, light in dark; a tile that is not working has none', async () => {
    // the lane keeps its newest tile in view: the one hovered is scrolled in first
    const hover = async (sel: string) => {
      await browser!.eval(s, `(document.querySelector(${JSON.stringify(sel)}).closest('.jm-card').scrollIntoView({ inline: 'center', block: 'nearest' }), 1)`)
      await new Promise((r) => setTimeout(r, 200))
      const b = await box(sel); await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.w / 2, y: b.y + b.h / 2 }, s)
    }
    for (const [theme, bg, ink] of [['light', 'rgb(24, 24, 27)', 'rgb(250, 250, 250)'], ['dark', 'rgb(244, 244, 245)', 'rgb(24, 24, 27)']]) {
      await open(`scene=lane&theme=${theme}`)
      expect(await browser!.eval(s, `document.querySelector('.jm-card[data-tile="c"] .m').textContent`)).toBe('Claude Code is working · 1:12')
      await hover('.jm-card[data-tile="c"] .m')
      await browser!.until(s, `!!document.querySelector('.sh-tip')`, 3000)
      expect(await browser!.eval(s, `document.querySelector('.sh-tip').textContent`)).toBe('In your Claude Code session - a background subagent of it does the work')
      expect(await browser!.eval(s, `(() => { const c = getComputedStyle(document.querySelector('.sh-tip')); return [c.backgroundColor, c.color] })()`)).toEqual([bg, ink])
      await shot(`lane-tip-${theme}`)
      await hover('.jm-card[data-tile="d"] .m')
      await browser!.until(s, `!document.querySelector('.sh-tip')`, 3000)
      await new Promise((r) => setTimeout(r, 300))
      expect(await browser!.eval(s, `!!document.querySelector('.sh-tip')`)).toBe(false)
    }
  })

  skippable('past its width the lane scrolls to keep the newest in view - the earlier tiles go under the left edge', async () => {
    // nine done tiles fold into one: the lane fits
    await open('scene=lane&many=1')
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-lane [data-jam-done=folded]').length`)).toBe(1)
    // open, they overflow
    await open('scene=lane&many=1&done=open')
    const st = await browser!.eval(s, `(() => { const e = document.querySelector('.jm-lane-in'); return { overflow: e.scrollWidth > e.clientWidth, atEnd: Math.abs(e.scrollLeft + e.clientWidth - e.scrollWidth) < 2, l: !!document.querySelector('.jm-lane-edge.l'), r: !!document.querySelector('.jm-lane-edge.r') } })()`)
    expect(st.overflow).toBe(true)
    expect(st.atEnd).toBe(true)
    expect(st.l).toBe(true)
    expect(st.r).toBe(false)
    await browser!.eval(s, `(() => { const e = document.querySelector('.jm-lane-in'); e.scrollLeft = 200; e.dispatchEvent(new Event('scroll')); return 1 })()`)
    await browser!.until(s, `!!document.querySelector('.jm-lane-edge.r')`)
    await shot('lane-scrolled')
    // the recording tile is still whole at the right end once back at the end
    await open('scene=lane&many=1')
    const chip = await box('.jm-chip')
    expect(chip.right).toBeLessThanOrEqual(1280 - 10 + 0.5)
  })
})

describe('Jam V2 gallery: the panels', () => {
  skippable('the read-back fills the focus panel from the top edge to just above the lane; its timeline scrolls inside and the footer stays in view', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=readback&theme=${theme}`)
      await shot(`readback-${theme}`)
    }
    const panel = await box('.jm-focus')
    expect(panel.y).toBe(10)
    expect(panel.bottom).toBe(800 - 10 - 56 - 2)
    expect(panel.w).toBeGreaterThanOrEqual(520)
    const foot = await box('.jm-readback .actions')
    expect(foot.bottom).toBeLessThanOrEqual(panel.bottom)
    expect(await browser!.eval(s, `[...document.querySelectorAll('.jm-readback .actions button')].map((b) => b.textContent)`)).toEqual(['Drop esc', 'Keep K', 'Add to queue ⏎'])
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-lines > div').length`)).toBe(14)
    // click the words to edit them
    await browser!.eval(s, `document.querySelector('.jm-editable').click(), 1`)
    expect(await browser!.until(s, `document.querySelector('textarea.jm-edit')?.value`)).toContain('this card field never says which cards we take')
  })

  skippable('the review shows before and after at once - Both first, Before and After alone, tabs step the frames, a missing After reads "No picture" beside its Before; More work becomes a composer', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=review&theme=${theme}`)
      await shot(`review-${theme}`)
    }
    const pics = () => browser!.eval(s, `[...document.querySelectorAll('.jm-big img, .jm-big .pic.none')].map((e) => e.getAttribute('alt') ?? e.textContent)`)
    const choose = (i: number) => browser!.eval(s, `[...document.querySelectorAll('.jm-fbar .jm-ftabs')].pop().querySelectorAll('button')[${i}].click(), 1`)
    expect(await pics()).toEqual(['confirm before', 'confirm after'])
    await choose(1)   // Before
    await browser!.until(s, `document.querySelectorAll('.jm-big img').length === 1 && document.querySelector('.jm-big img').getAttribute('alt') === 'confirm before'`)
    await browser!.eval(s, `document.querySelector('.jm-fbar [role=tab]:nth-child(2)').click(), 1`)
    await browser!.until(s, `document.querySelector('.jm-big img')?.getAttribute('alt') === 'plans before'`)
    await choose(2)   // After: plans has none
    await browser!.until(s, `document.querySelector('.jm-big .pic.none')?.textContent === 'No picture'`)
    // Both: the Before still shows, the missing After beside it says so
    await choose(0)
    await browser!.until(s, `document.querySelectorAll('.jm-big img').length === 1 && document.querySelectorAll('.jm-big .pic.none').length === 1`)
    expect(await pics()).toEqual(['plans before', 'No picture'])
    await shot('review-nopicture')
    await browser!.eval(s, `[...document.querySelectorAll('.jm-review .actions button')].find((b) => b.textContent.startsWith('More work')).click(), 1`)
    await browser!.until(s, `document.activeElement?.matches('.jm-more textarea')`)
    await shot('review-more')
    const panel = await box('.jm-focus')
    const foot = await box('.jm-more')
    expect(foot.bottom).toBeLessThanOrEqual(panel.bottom)
  })

  skippable('the notes card: its field takes the keys (E, S, L, I type letters), Enter adds, Escape closes', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=notes&theme=${theme}&draft=${encodeURIComponent('say which cards')}`)
      await shot(`notes-${theme}`)
    }
    // a key in the field never reaches the page
    const leaked = await browser!.eval(s, `(() => { let n = 0; window.addEventListener('keydown', () => n++); const f = document.querySelector('textarea.jm-notefield'); f.focus(); f.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true })); return n })()`)
    expect(leaked).toBe(0)
    expect(await browser!.eval(s, `document.activeElement?.className`)).toBe('jm-notefield')
  })

  skippable('a capture in its thread reads as a capture block; the edge ring and points are teal', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=thread&theme=${theme}`)
      await shot(`thread-${theme}`)
      await open(`scene=marks&theme=${theme}`)
      await shot(`marks-${theme}`)
    }
    // spec 41: the line is the ring's own layer (its faded spans in a browser), teal in dark too
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-edge .e.t')).backgroundColor`)).toBe('rgb(0, 210, 224)')
    await open('scene=thread')
    expect(await browser!.eval(s, `document.querySelector('.jm-capcm .hd').textContent`)).toBe('Capture 7f3a· 0:19 · 2 points · 2 notes')
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-capcm .hd svg')).color`)).toBe('rgb(0, 195, 208)')
  })
})

// spec 40 5c, 10.15 and Nic's decision 9 (frames 05, 05b, 05c "Picked", 05d): one line, 44 px, fully round; the dot and
// the time; counts only when not zero, laser first; Note, Review (⇧E) and Send (E); no keys on the tile, each in its tooltip
describe('the capture tile (spec 40 5c)', () => {
  const tile = (props: Record<string, unknown>) => browser!.eval(s, `window.__tile(${JSON.stringify(props)})`)
  const counts = () => browser!.eval(s, `[...document.querySelectorAll('.jm-chip.rec .counts .stat')].map((e) => [e.dataset.count, e.querySelector('.is')?.textContent ?? e.textContent])`)
  const hoverOn = async (sel: string) => {
    await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 5, y: 5 }, s)
    await browser!.until(s, `!document.querySelector('.sh-tip')`, 3000)
    const b = await box(sel)
    await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.w / 2, y: b.y + b.h / 2 }, s)
    await browser!.until(s, `!!document.querySelector('.sh-tip')`, 3000)
    return browser!.eval(s, `[...document.querySelector('.sh-tip').children].map((e) => e.textContent)`)
  }
  const clickOn = async (sel: string) => {
    const b = await box(sel)
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x: b.x + b.w / 2, y: b.y + b.h / 2, button: 'left', clickCount: 1 }, s)
  }

  skippable('just started: the dot and the time, Note, Review and Send - no counts, no "Capturing", no mic while it hears you, no keys', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=tile&theme=${theme}&mic=on`)
      await shot(`tile-start-${theme}`)
    }
    const chip = await box('.jm-chip.rec')
    expect(chip.h).toBe(44)
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-chip.rec')).borderRadius`)).toBe('22px')
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .clock').textContent`)).toBe('0:02')
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec').textContent`)).toBe('0:02NoteReviewSend')
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-chip.rec .counts, .jm-chip.rec .sep[data-sep="counts"], .jm-chip.rec .mic, .jm-chip.rec kbd').length`)).toBe(0)
    // the mic is on: the live group says so to a screen reader, and no button shows
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .live').getAttribute('data-jam-mic')`)).toBe('on')
    // two short dividers: live | Note | the end
    expect(await browser!.eval(s, `[...document.querySelectorAll('.jm-chip.rec .sep')].map((e) => e.getBoundingClientRect().height)`)).toEqual([24, 24])
    // Send is last: round, filled in the Jam turquoise (dark: #00d2e0), white; Review wears the turquoise stop square
    const send = await browser!.eval(s, `(() => { const b = document.querySelector('.jm-chip.rec .ends').lastElementChild; const c = getComputedStyle(b); return { send: b.matches('.send'), bg: c.backgroundColor, ink: c.color, r: c.borderRadius, h: b.getBoundingClientRect().height } })()`)
    expect(send).toEqual({ send: true, bg: 'rgb(0, 210, 224)', ink: 'rgb(255, 255, 255)', r: '999px', h: 30 })
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-chip.rec .stop.review .sq')).backgroundColor`)).toBe('rgb(0, 210, 224)')
  })

  skippable('between captures: one line like the recording tile - 44 px, fully round, the same glass, short dividers; its words, its clock and Capture S kept', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=between&theme=${theme}`)
      await shot(`between-${theme}`)
      const look = (sel: string) => browser!.eval(s, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); const c = getComputedStyle(e); return { h: e.getBoundingClientRect().height, r: c.borderRadius, bg: c.backgroundColor, img: c.backgroundImage, shadow: c.boxShadow, blur: c.backdropFilter } })()`)
      const rec = await look('[data-compare] .jm-chip.rec')
      expect(await look('.jm-chip.between')).toEqual(rec)
      expect(rec).toMatchObject({ h: 44, r: '22px' })
    }
    // its content: the dot, "Jam on" and the clock, Capture with its key - no words for what it hears (spec 41)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.between').textContent`)).toBe('Jam on1mCaptureS')
    expect(await browser!.eval(s, `!!document.querySelector('.jm-chip.between .live .jm-live-dot')`)).toBe(true)
    // one line: every part on the tile's middle
    const mids = await browser!.eval(s, `[...document.querySelector('.jm-chip.between').children].map((e) => { const r = e.getBoundingClientRect(); return Math.round(r.y + r.height / 2) })`)
    expect(new Set(mids).size).toBe(1)
    expect(await browser!.eval(s, `[...document.querySelectorAll('.jm-chip.between .sep')].map((e) => e.getBoundingClientRect().height)`)).toEqual([24])
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-chip.between .mic').length`)).toBe(0)
    await clickOn('.jm-chip.between .go')
    expect(await browser!.eval(s, `window.__ended.capture`)).toBe(1)
    // the microphone off: a crossed mic alone after the clock, its tooltip says so
    await open('scene=between&mic=off')
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.between').textContent`)).toBe('Jam on1mCaptureS')
    expect(await browser!.eval(s, `!!document.querySelector('.jm-chip.between .live > .time + .mic[data-jam-mic="off"] svg')`)).toBe(true)
    expect(await hoverOn('.jm-chip.between .mic')).toEqual(['Microphone off - click to use it'])
  })

  skippable('counts appear only once they are not zero, each in its fixed place - laser, target, clicks, comments, pictures - and "12 · max" at the cap', async () => {
    await open('scene=tile')
    await tile({ clicks: 1 })
    await browser!.until(s, `!!document.querySelector('.jm-chip.rec .counts')`, 3000)
    expect(await counts()).toEqual([['clicks', '1']])
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-chip.rec .sep').length`)).toBe(3)   // the group brings its divider
    await tile({ laser: 1 })
    await browser!.until(s, `document.querySelectorAll('.jm-chip.rec .counts .stat').length === 2`, 3000)
    expect(await counts()).toEqual([['laser', '1'], ['clicks', '1']])
    await tile({ pictures: 2, target: 3 })
    await browser!.until(s, `document.querySelectorAll('.jm-chip.rec .counts .stat').length === 4`, 3000)
    expect(await counts()).toEqual([['laser', '1'], ['target', '3'], ['clicks', '1'], ['pictures', '2']])
    await tile({ comments: 1, notes: 2 })
    await browser!.until(s, `document.querySelectorAll('.jm-chip.rec .counts .stat').length === 5`, 3000)
    expect(await counts()).toEqual([['laser', '1'], ['target', '3'], ['clicks', '1'], ['comments', '1'], ['pictures', '2']])
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .notebtn b').textContent`)).toBe('2')
    // the 9/3 rule (spec 40 10.18): at 9 picks and I take no more, 3 are kept for the end pictures
    await tile({ pictures: 9, picturesMax: true })
    await browser!.until(s, `document.querySelector('.jm-chip.rec [data-count="pictures"] .is')?.textContent === '9 · max'`, 3000)
    expect(await hoverOn('.jm-chip.rec [data-count="pictures"]')).toEqual(['9 pictures - no more from picks or I; 3 kept for the end'])
    await tile({ pictures: 12, picturesMax: true })
    await browser!.until(s, `document.querySelector('.jm-chip.rec [data-count="pictures"]').classList.contains('warn')`, 3000)
    await sleep(700)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec [data-count="pictures"] .is').textContent`)).toBe('12 · max')
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-chip.rec [data-count="pictures"]')).color`)).toBe('rgb(122, 74, 0)')
    // every count says what it counts on hover
    expect(await hoverOn('.jm-chip.rec [data-count="laser"]')).toEqual(['1 laser stroke'])
    expect(await hoverOn('.jm-chip.rec [data-count="target"]')).toEqual(['3 Target picks'])
    expect(await hoverOn('.jm-chip.rec [data-count="pictures"]')).toEqual(['12 pictures - the most a capture takes'])
    await shot('tile-busy')
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-chip.rec kbd').length`)).toBe(0)
  })

  skippable('the tile only grows: a new count eases its width open, a moved count rolls and wears the wash, and Send stays in view', async () => {
    await open('scene=tile')
    const w0 = (await box('.jm-chip.rec')).w
    // sample the width every frame while the first count comes in
    await browser!.eval(s, `(() => { const el = document.querySelector('.jm-chip.rec'); const ws = window.__ws = []; const t = performance.now(); const f = () => { ws.push(el.getBoundingClientRect().width); if (performance.now() - t < 400) requestAnimationFrame(f) }; requestAnimationFrame(f); return 1 })()`)
    await tile({ laser: 1 })
    await sleep(500)
    const ws: number[] = await browser!.eval(s, `window.__ws`)
    const w1 = (await box('.jm-chip.rec')).w
    expect(w1).toBeGreaterThan(w0)
    expect(ws.every((w, i) => i === 0 || w >= ws[i - 1] - 0.5)).toBe(true)               // never shrinks on the way
    expect(ws.some((w) => w > w0 + 1 && w < w1 - 1)).toBe(true)                            // eased, not a jump
    // a count that moves: its digit rolls in and the wash shows, then goes
    await tile({ laser: 2 })
    await browser!.until(s, `document.querySelector('.jm-chip.rec [data-count="laser"]').classList.contains('tick') && !!document.querySelector('.jm-chip.rec [data-count="laser"] .was')`, 2000)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec [data-count="laser"] .was').textContent`)).toBe('1')
    await sleep(800)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec [data-count="laser"]').classList.contains('tick')`)).toBe(false)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec [data-count="laser"] .is').textContent`)).toBe('2')
    // Send stays whole on screen at the lane's right end
    await tile({ target: 4, clicks: 9, comments: 2, pictures: 3, notes: 3 })
    await sleep(500)
    const send = await box('.jm-chip.rec .send')
    expect(send.right).toBeLessThanOrEqual(1280 - 10 + 0.5)
    // reduced motion: no ease, no roll - the width is there at once
    await browser!.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, s)
    await open('scene=tile')
    const r0 = (await box('.jm-chip.rec')).w
    await tile({ laser: 1 })
    await browser!.until(s, `!!document.querySelector('.jm-chip.rec .counts')`, 2000)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec').getAnimations().length`)).toBe(0)
    expect((await box('.jm-chip.rec')).w).toBeGreaterThan(r0)
    await tile({ laser: 2 })
    await browser!.until(s, `document.querySelector('.jm-chip.rec [data-count="laser"] .is')?.textContent === '2'`, 2000)
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-chip.rec [data-count="laser"] .is')).animationName`)).toBe('none')
    await browser!.send('Emulation.setEmulatedMedia', { features: [] }, s)
  })

  skippable('no keys on the tile: each button\'s tooltip says what it does and its key - Note N, Review ⇧E, Send E - and the buttons do it', async () => {
    await open('scene=tile&laser=1')
    expect(await hoverOn('.jm-chip.rec .notebtn')).toEqual(['Add a note', 'N'])
    expect(await hoverOn('.jm-chip.rec .stop.review')).toEqual(['Stop and look it over first', '⇧E'])
    expect(await hoverOn('.jm-chip.rec .send')).toEqual(['Stop and send it - the agent starts on it', 'E'])
    await shot('tile-send-tip')
    await clickOn('.jm-chip.rec .send')
    await clickOn('.jm-chip.rec .stop.review')
    await clickOn('.jm-chip.rec .notebtn')
    expect(await browser!.eval(s, `window.__ended`)).toEqual({ send: 1, review: 1, note: 1, mic: 0 })
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .notebtn').getAttribute('aria-pressed')`)).toBe('true')
  })

  skippable('the mic shows only when it is off, crossed - a button that asks again', async () => {
    await open('scene=tile&mic=off')
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .live [data-jam-mic="off"]')?.matches('button.mic')`)).toBe(true)
    expect(await hoverOn('.jm-chip.rec .mic')).toEqual(['Microphone off - click to use it'])
    await clickOn('.jm-chip.rec .mic')
    expect(await browser!.eval(s, `window.__ended.mic`)).toBe(1)
    await tile({ mic: 'on' })
    await browser!.until(s, `!document.querySelector('.jm-chip.rec .mic')`, 2000)
  })

  skippable('finishing: the spinning glyph and "Finishing", Note, Review and Send off', async () => {
    await open('scene=tile&finishing=1&laser=2')
    expect(await browser!.eval(s, `!!document.querySelector('.jm-chip.rec .jm-st') && !document.querySelector('.jm-chip.rec .jm-live-dot')`)).toBe(true)
    expect(await browser!.eval(s, `document.querySelector('.jm-chip.rec .clock').textContent`)).toBe('Finishing')
    expect(await browser!.eval(s, `[...document.querySelectorAll('.jm-chip.rec button')].map((b) => b.disabled)`)).toEqual([true, true, true])
  })

  skippable('a narrow lane (under 560 px) shows the first three counts and "+n"; the hidden ones are in its tooltip', async () => {
    await open('scene=tile&laser=1&target=2&clicks=3&comments=1&pictures=4')
    expect((await counts()).length).toBe(5)
    await browser!.eval(s, `(document.querySelector('.jm-lane').style.right = (1280 - 540) + 'px', 1)`)
    await browser!.until(s, `!!document.querySelector('.jm-chip.rec [data-count="more"]')`, 3000)
    expect(await counts()).toEqual([['laser', '1'], ['target', '2'], ['clicks', '3'], ['more', '+2']])
    expect(await hoverOn('.jm-chip.rec [data-count="more"]')).toEqual(['1 comment · 4 pictures'])
    await shot('tile-narrow')
    await browser!.eval(s, `(document.querySelector('.jm-lane').style.right = '', 1)`)
    await browser!.until(s, `!document.querySelector('.jm-chip.rec [data-count="more"]')`, 3000)
  })

  skippable('in play: the same tile on the stage\'s dark glass - round, 40 px, Send in the turquoise', async () => {
    await open('scene=tile&stage=1&laser=1&target=1')
    await shot('tile-stage')
    const st = await browser!.eval(s, `(() => { const e = document.querySelector('.jm-chip.rec'); const c = getComputedStyle(e); return { stage: e.classList.contains('jm-stage'), h: e.getBoundingClientRect().height, bg: c.backgroundColor, send: getComputedStyle(e.querySelector('.send')).backgroundColor } })()`)
    expect(st).toEqual({ stage: true, h: 40, bg: 'rgba(18, 18, 24, 0.82)', send: 'rgb(0, 210, 224)' })
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-chip.rec')).borderRadius`)).toBe('999px')
    expect(await hoverOn('.jm-chip.rec .send')).toEqual(['Stop and send it - the agent starts on it', 'E'])
    expect(await browser!.eval(s, `document.querySelector('.sh-tip').classList.contains('inv')`)).toBe(true)
  })
})

// spec 41 sections 1 and 2 (frames 10, 11, 12, 28, 32): the lane's look, the feedback rows, the transcript, the ring and
// the voice level - each in light and dark
describe('spec 41: the lane and the edge', () => {
  const hoverTip = async (sel: string) => {
    await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 640, y: 5 }, s)
    await browser!.until(s, `!document.querySelector('.sh-tip')`, 3000)
    const b = await box(sel)
    await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.w / 2, y: b.y + b.h / 2 }, s)
    await browser!.until(s, `!!document.querySelector('.sh-tip')`, 3000)
    return browser!.eval(s, `document.querySelector('.sh-tip').textContent`)
  }
  const css = (sel: string, prop: string) => browser!.eval(s, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); return e ? getComputedStyle(e)[${JSON.stringify(prop)}] : null })()`)
  const ringLook = () => browser!.eval(s, `(() => { const e = document.querySelector('[data-jam-edge]'); const c = (x) => getComputedStyle(e.querySelector(x)); return { top: getComputedStyle(e).top, state: e.dataset.state, voice: e.dataset.voice, grad: +c('.grad').opacity, voiceOp: +c('.voice').opacity, anim: c('.grad').animationName, line: c('.line').display, edge: c('.e.b').display, r: getComputedStyle(e).borderTopLeftRadius } })()`)

  skippable('tiles: title and status 15 + 13 px, 0 apart; the review glyph a blue dot, no mask; no shared-file glyph in any state', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=lane&theme=${theme}`)
      const lines = await browser!.eval(s, `[...document.querySelectorAll('.jm-lane .jm-card:not(.group) .tx')].map((e) => { const t = e.querySelector('.t').getBoundingClientRect(), m = e.querySelector('.m').getBoundingClientRect(); return [t.height, m.height, Math.round((m.top - t.bottom) * 10) / 10] })`)
      expect(lines.length).toBe(9)
      expect(lines.every(([t, m, gap]: number[]) => t === 15 && m === 13 && gap === 0)).toBe(true)
      expect(await css('.jm-chip .tx', 'rowGap') ?? '0px').toBe('0px')
      // the blue dot: two circles in --mv-blue, the outer at 24 %, no mask
      const dot = await browser!.eval(s, `(() => { const g = document.querySelector('.jm-card[data-tile="b"] svg.jm-st'); return { masks: g.querySelectorAll('mask, [mask]').length, circles: [...g.querySelectorAll('circle')].map((c) => [c.getAttribute('r'), c.getAttribute('fill-opacity')]), fill: getComputedStyle(g.querySelector('circle')).fill } })()`)
      expect(dot).toEqual({ masks: 0, circles: [['7', '.24'], ['4', null]], fill: 'rgb(0, 136, 255)' })
      expect(await browser!.eval(s, `document.querySelectorAll('[aria-label="changes a shared file"], .jm-card .x').length`)).toBe(0)
    }
  })

  skippable('the Done fold opened: a 44 px circle, the fold glyph alone, tooltip "Fold done"; a click folds it', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=fold-open&theme=${theme}`)
      await shot(`s41-fold-open-${theme}`)
      const lead = await browser!.eval(s, `(() => { const e = document.querySelector('[data-jam-done="open"]'); const r = e.getBoundingClientRect(); const c = getComputedStyle(e); return { w: r.width, h: r.height, r: c.borderRadius, text: e.textContent, svg: e.querySelectorAll('svg').length, label: e.getAttribute('aria-label'), first: e === document.querySelector('.jm-lane-in').firstElementChild } })()`)
      expect(lead).toEqual({ w: 44, h: 44, r: '50%', text: '', svg: 1, label: 'Fold the done captures', first: true })
    }
    expect(await hoverTip('[data-jam-done="open"]')).toBe('Fold done')
    await browser!.eval(s, `document.querySelector('[data-jam-done="open"]').click(), 1`)
    await browser!.until(s, `!!document.querySelector('[data-jam-done="folded"]')`, 3000)
  })

  skippable('a feedback capture: "Feedback on" over the run\'s title after the clock, 0 px apart, at most 140 px; the pair it leaves reads as spec 1', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=feedback&theme=${theme}`)
      await shot(`s41-feedback-${theme}`)
    }
    const rows = await browser!.eval(s, `(() => { const f = document.querySelector('.jm-chip.rec [data-jam-feedback-on]'); const sm = f.querySelector('small').getBoundingClientRect(), b = f.querySelector('b').getBoundingClientRect(); return { after: f.previousElementSibling.previousElementSibling.matches('.live'), small: f.querySelector('small').textContent, title: f.querySelector('b').textContent, gap: b.top - sm.bottom, h: [sm.height, b.height], w: f.getBoundingClientRect().width } })()`)
    expect(rows).toMatchObject({ after: true, small: 'Feedback on', title: 'Vote section compaction', gap: 0, h: [13, 15] })
    expect(rows.w).toBeLessThanOrEqual(140)
    expect(await browser!.eval(s, `[...document.querySelectorAll('.jm-lane .jm-card .m')].map((e) => e.textContent)`)).toEqual(['Done · feedback in "Avatars overlap"', 'Feedback on "Vote section compaction"'])
    // a long title is cut with an ellipsis at 140 px; its tooltip says it whole
    await open('scene=feedback&long=1')
    expect((await box('.jm-chip.rec [data-jam-feedback-on]')).w).toBe(140)
    expect(await css('.jm-chip.rec [data-jam-feedback-on] b', 'textOverflow')).toBe('ellipsis')
    expect(await hoverTip('.jm-chip.rec [data-jam-feedback-on]')).toBe('Feedback on Vote section compaction with every avatar on the row')
  })

  skippable('the transcript: one line a full pill 44 px high, more lines 24 px ends; as wide as its words, never wider than the tile; on top of the notes card', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=caption-two-lines&theme=${theme}&words=one`)
      await shot(`s41-caption-one-${theme}`)
      await open(`scene=caption-two-lines&theme=${theme}&words=two`)
      await shot(`s41-caption-two-${theme}`)
      await open(`scene=caption-two-lines&theme=${theme}&words=two&notes=1`)
      await shot(`s41-caption-notes-${theme}`)
    }
    await open('scene=caption-two-lines&words=one')
    const tile = await box('.jm-chip.rec')
    let cap = await box('.jm-caption')
    expect(cap.h).toBe(44)
    expect(parseFloat(await css('.jm-caption', 'borderTopLeftRadius'))).toBeGreaterThanOrEqual(22)
    expect(cap.w).toBeLessThan(tile.w)                              // as wide as its words
    expect(Math.abs(cap.x - tile.x)).toBeLessThanOrEqual(0.5)       // its left edge on the tile's
    expect(Math.round(tile.y - cap.bottom)).toBe(12)                // 12 px above the tile
    // more words: it wraps inside the tile's width, 24 px ends, the pill measured again
    await browser!.eval(s, `window.__words(${JSON.stringify('um like company. Logos on the right of the name but being handpicked by the agent, and the rows a little tighter.')})`)
    await browser!.until(s, `!document.querySelector('.jm-caption').classList.contains('one')`, 3000)
    cap = await box('.jm-caption')
    expect(cap.h).toBeGreaterThan(44)
    expect(await css('.jm-caption', 'borderTopLeftRadius')).toBe('24px')
    expect(cap.w).toBeLessThanOrEqual(tile.w + 0.5)
    // back to one line: a pill again
    await browser!.eval(s, `window.__words('Tighter')`)
    await browser!.until(s, `document.querySelector('.jm-caption').classList.contains('one')`, 3000)
    // a wider tile (the counts): the words' room grows with it
    await open('scene=caption-two-lines&words=two&counts=1')
    const wide = await box('.jm-chip.rec')
    expect(wide.w).toBeGreaterThan(tile.w)
    expect((await box('.jm-caption')).w).toBeGreaterThan(tile.w)
    expect((await box('.jm-caption')).w).toBeLessThanOrEqual(wide.w + 0.5)
    // the notes card open: the words on top of it, left edges on the card's and the tile's, 8 px above it
    await open('scene=caption-two-lines&words=two&notes=1')
    const notes = await box('.jm-notes')
    cap = await box('.jm-caption')
    expect(Math.abs(cap.x - notes.x)).toBeLessThanOrEqual(0.5)
    expect(Math.abs(cap.x - (await box('.jm-chip.rec')).x)).toBeLessThanOrEqual(0.5)
    expect(Math.round(notes.y - cap.bottom)).toBe(8)
    // its footer went: the keys are in the field's tooltip, on hover - never from the field's own focus
    expect(await browser!.eval(s, `document.querySelectorAll('.jm-notes .foot').length`)).toBe(0)
    await new Promise((r) => setTimeout(r, 800))
    expect(await browser!.eval(s, `[document.activeElement?.className, !!document.querySelector('.sh-tip')]`)).toEqual(['jm-notefield', false])
    expect(await hoverTip('.jm-notefield-at')).toBe('Add the note⏎ · esc closes')
  })

  skippable('the ring: top 0, three layers; between captures the line only; recording the gradient breathes; the bottom corners faded in a browser, all four in the app', async () => {
    for (const theme of ['light', 'dark']) {
      for (const st of ['between', 'recording']) {
        await open(`scene=edge-browser&theme=${theme}&state=${st}`)
        await shot(`s41-edge-${st}-${theme}`)
      }
    }
    await open('scene=edge-browser&state=between')
    expect(await ringLook()).toMatchObject({ top: '0px', state: 'between', grad: 0, voiceOp: 0, line: 'none', edge: 'block', r: '0px' })
    expect(await css('[data-jam-edge]', 'bottom')).toBe('0px')
    // the browser: the bottom line masked at both ends, the sides toward the bottom, the top line whole
    const masks = await browser!.eval(s, `['t', 'b', 'l', 'r'].map((k) => { const c = getComputedStyle(document.querySelector('.jm-edge .e.' + k)); return c.maskImage || c.webkitMaskImage })`)
    expect(masks[0]).toBe('none')
    expect(masks[1]).toContain('rgba(0, 0, 0, 0) 20px')
    expect(masks[1]).toContain('calc(100% - 20px)')
    expect(masks[2]).toMatch(/^linear-gradient\(rgb\(0, 0, 0\) calc\(100% - 48px\)/)
    await open('scene=edge-browser')
    const rec = await ringLook()
    expect(rec).toMatchObject({ state: 'recording', anim: 'jm-breathe', voiceOp: 0 })
    expect(rec.grad).toBeGreaterThanOrEqual(0.55)
    expect(rec.grad).toBeLessThanOrEqual(0.85)
    // the glow is the teal token mixed in, so dark has its own teal
    expect(await css('.jm-edge .grad', 'boxShadow')).toMatch(/inset/)
    // the app without corners: all four faded
    await open('scene=edge-app-corners')
    const app = await browser!.eval(s, `['t', 'l'].map((k) => { const c = getComputedStyle(document.querySelector('.jm-edge .e.' + k)); return c.maskImage || c.webkitMaskImage })`)
    expect(app[0]).toContain('rgba(0, 0, 0, 0) 20px')
    expect(app[1]).toMatch(/^linear-gradient\(rgba?\(0, 0, 0(, 0)?\) 20px/)
    await shot('s41-edge-app-faded')
  })

  skippable('the app\'s corners: 16 draws 17 px, 0 stays square, a bad value or null clears them and the faded ring comes back', async () => {
    await open('scene=edge-app-corners')
    expect(await browser!.eval(s, `window.__corners({ tl: 16, tr: 16, br: 16, bl: 16 })`)).toBe(true)
    expect(await ringLook()).toMatchObject({ r: '17px', line: 'block', edge: 'none' })
    expect(await browser!.eval(s, `document.documentElement.classList.contains('mv-corners')`)).toBe(true)
    await shot('s41-edge-app-corners')
    await browser!.eval(s, `window.__corners({ tl: 0, tr: 0, br: 0, bl: 0 })`)
    expect(await ringLook()).toMatchObject({ r: '0px', line: 'block' })
    for (const bad of ['{ tl: NaN, tr: 16, br: 16, bl: 16 }', 'null', '{ tl: 16, tr: 16, br: 16 }', '{ tl: 65, tr: 16, br: 16, bl: 16 }', '{ tl: -1, tr: 0, br: 0, bl: 0 }', '{ tl: "16", tr: 16, br: 16, bl: 16 }']) {
      await browser!.eval(s, `window.__corners({ tl: 10, tr: 10, br: 10, bl: 10 })`)
      expect(await browser!.eval(s, `window.__corners(${bad})`)).toBe(false)
      expect(await browser!.eval(s, `[document.documentElement.classList.contains('mv-corners'), document.documentElement.style.getPropertyValue('--mv-corner-tl')]`)).toEqual([false, ''])
      expect(await ringLook()).toMatchObject({ r: '0px', line: 'none', edge: 'block' })
    }
  })

  skippable('the voice: step 3 sets data-voice on the ring and the bars, the glow at full and the gradient held; a hidden page writes nothing; a ring mounted later shows the step; reduced motion stills it at once', async () => {
    await open('scene=caption-two-lines&words=one')
    await browser!.eval(s, `window.__voice(0)`)
    // the bars: step 0 are 3 px each; step 3 are 8 14 11 13
    const bars = () => browser!.eval(s, `[...document.querySelectorAll('.jm-bars i')].map((e) => e.getBoundingClientRect().height)`)
    expect(await bars()).toEqual([3, 3, 3, 3])
    expect(await browser!.eval(s, `window.__voice(3)`)).toBe(3)
    expect(await browser!.eval(s, `document.querySelector('.jm-bars').dataset.voice`)).toBe('3')
    await new Promise((r) => setTimeout(r, 150))
    expect(await bars()).toEqual([8, 14, 11, 13])
    expect(await browser!.eval(s, `getComputedStyle(document.querySelector('.jm-bars i')).animationName`)).toBe('none')
    await browser!.eval(s, `window.__voice(0)`)

    for (const theme of ['light', 'dark']) {
      await open(`scene=edge-browser&theme=${theme}`)
      await browser!.eval(s, `window.__voice(3)`)
      await new Promise((r) => setTimeout(r, 200))
      await shot(`s41-edge-speaking-${theme}`)
      await browser!.eval(s, `window.__voice(0)`)
    }
    await open('scene=edge-browser')
    await browser!.eval(s, `window.__voice(3)`)
    await new Promise((r) => setTimeout(r, 200))
    expect(await ringLook()).toMatchObject({ voice: '3', voiceOp: 1, grad: 0.85, anim: 'none' })
    await browser!.eval(s, `window.__voice(1)`)
    await new Promise((r) => setTimeout(r, 200))
    expect(await ringLook()).toMatchObject({ voice: '1', voiceOp: 0.4 })
    // hidden: nothing written; shown again, the ring reads the step
    await browser!.eval(s, `(() => { Object.defineProperty(document, 'visibilityState', { get: () => 'hidden', configurable: true }); document.dispatchEvent(new Event('visibilitychange')); return 1 })()`)
    expect(await browser!.eval(s, `document.documentElement.classList.contains('mv-page-hidden')`)).toBe(true)
    expect(await css('.jm-edge .grad', 'animationPlayState')).toBe('paused')
    await browser!.eval(s, `window.__voice(2)`)
    expect(await browser!.eval(s, `document.querySelector('[data-jam-edge]').dataset.voice`)).toBe('1')
    await browser!.eval(s, `(() => { delete document.visibilityState; document.dispatchEvent(new Event('visibilitychange')); return 1 })()`)
    expect(await browser!.eval(s, `[document.querySelector('[data-jam-edge]').dataset.voice, document.documentElement.classList.contains('mv-page-hidden')]`)).toEqual(['2', false])
    // a ring mounted after the step reached 2 shows 2 (focus review hides the ring; closing it mounts it again)
    await browser!.eval(s, `window.__focus(true)`)
    await browser!.until(s, `!document.querySelector('[data-jam-edge]')`, 3000)
    await browser!.eval(s, `window.__voice(0)`)
    await browser!.eval(s, `window.__voice(2)`)
    await browser!.eval(s, `window.__focus(false)`)
    await browser!.until(s, `!!document.querySelector('[data-jam-edge]')`, 3000)
    expect(await browser!.eval(s, `document.querySelector('[data-jam-edge]').dataset.voice`)).toBe('2')
    // reduced motion turned on mid-recording: the breathing and the voice glow stop at once, the gradient still at .7
    await browser!.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, s)
    try {
      await new Promise((r) => setTimeout(r, 100))
      expect(await ringLook()).toMatchObject({ anim: 'none', grad: 0.7, voiceOp: 0 })
      await open('scene=edge-reduced&state=between')
      expect(await ringLook()).toMatchObject({ grad: 0, voiceOp: 0 })
      await open('scene=caption-two-lines&words=one')
      await browser!.eval(s, `window.__voice(3)`)
      expect(await bars()).toEqual([3, 3, 3, 3])
      await browser!.eval(s, `window.__voice(0)`)
    } finally { await browser!.send('Emulation.setEmulatedMedia', { features: [] }, s) }
  })

  skippable('no ring while focus review is open', async () => {
    await open('scene=edge-browser')
    expect(await browser!.eval(s, `!!document.querySelector('[data-jam-edge]')`)).toBe(true)
    await browser!.eval(s, `window.__focus(true)`)
    await browser!.until(s, `!document.querySelector('[data-jam-edge]')`, 3000)
    await browser!.eval(s, `window.__focus(false)`)
  })
})
