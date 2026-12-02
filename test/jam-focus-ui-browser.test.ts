import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'

/**
 * Spec 41 focus review's look (package C), from the Jam gallery's `focus-*` scenes (test/fixtures/jam-gallery/scenes-c.tsx)
 * in a real `.sh-app` with the shell's styles.css: black in both canvas themes; two desktop pictures edge to edge with
 * 24 / 24 / 24 at 1280 and 1728; phones 32 apart; the filmstrip (raised active tile, ticks, a long strip masked and
 * scrolled to the active tile, hidden for one page); All frames; Space held; page 0; All reviewed; the narrow window's
 * glyph-only ghosts and count button; the light long-hover tooltips. With MARVER_SHOT_DIR set, each scene is shot light
 * and dark. Skips without Chrome.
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
const skippable = (name: string, fn: () => Promise<void>, ms = 90_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const size = (width: number, height: number) => browser!.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, s)
const open = async (q: string, w = 1280, h = 800) => {
  await size(w, h)
  await browser!.go(s, `${origin}/?${q}`)
  await browser!.until(s, `!!document.querySelector('.jf') && document.fonts.status === 'loaded' && [...document.querySelectorAll('.jf img')].every((i) => i.complete)`, 30_000)
  await sleep(350)
}
const ev = (js: string) => browser!.eval(s, js)
const shot = async (name: string) => {
  if (!process.env.MARVER_SHOT_DIR) return
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, s)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `jam-focus-${name}.png`), Buffer.from(out.data, 'base64'))
}
type Box = { x: number; y: number; w: number; h: number; right: number; bottom: number }
const box = (sel: string): Promise<Box | null> => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } })()`)
const boxes = (sel: string): Promise<Box[]> => ev(`[...document.querySelectorAll(${JSON.stringify(sel)})].map((e) => { const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } })`)
const mouse = (x: number, y: number) => browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, s)
const click = async (sel: string) => {
  const b = await box(sel)
  if (!b) throw new Error(`no ${sel}`)
  const x = b.x + b.w / 2, y = b.y + b.h / 2
  await mouse(x, y)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', clickCount: 1 }, s)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', clickCount: 1 }, s)
}

const SCENES = ['focus-answer', 'focus-frame', 'focus-phone', 'focus-many', 'focus-new', 'focus-one', 'focus-missing', 'focus-done', 'focus-menu']

describe('focus review: the look (spec 41 section 4)', () => {
  skippable('black in both canvas themes, every scene', async () => {
    for (const theme of ['light', 'dark']) {
      for (const sc of SCENES) {
        await open(`scene=${sc}&theme=${theme}`)
        await shot(`${sc}-${theme}`)
        const bg = await ev(`getComputedStyle(document.querySelector('.jf')).backgroundColor`)
        expect(bg, `${sc} ${theme}`).toBe('rgb(10, 10, 12)')
        expect(await ev(`getComputedStyle(document.querySelector('.jf')).color`)).toBe('rgb(245, 245, 247)')
      }
      await open(`scene=focus-many&sheet=1&theme=${theme}`)
      await shot(`many-sheet-${theme}`)
    }
  }, 240_000)

  skippable('two desktop frames run edge to edge: 24 / 24 / 24 at 1280 and 1728 wide', async () => {
    for (const w of [1280, 1728]) {
      await open('scene=focus-frame', w, w === 1280 ? 800 : 1080)
      const stage = (await box('.jf-pics'))!
      const [a, b] = await boxes('.jf-pic')
      expect(await ev(`document.querySelector('.jf-pics').dataset.jamFocusPics`)).toBe('row')
      expect(Math.abs(a.x - stage.x - 24), `left at ${w}`).toBeLessThanOrEqual(1)
      expect(Math.abs(b.x - a.right - 24), `between at ${w}`).toBeLessThanOrEqual(1)
      expect(Math.abs(stage.right - b.right - 24), `right at ${w}`).toBeLessThanOrEqual(1)
      expect(Math.abs(a.w - (w - 72) / 2)).toBeLessThanOrEqual(1)
      // labels above the pictures: Before at .5, After at .85
      const labs = await ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => [b.textContent, getComputedStyle(b).color, b.getBoundingClientRect().bottom <= b.nextElementSibling.getBoundingClientRect().top])`)
      expect(labs).toEqual([['Before', 'rgba(245, 245, 247, 0.5)', true], ['After', 'rgba(245, 245, 247, 0.85)', true]])
      expect(await ev(`getComputedStyle(document.querySelector('.jf-pic')).borderRadius`)).toBe('10px')
    }
  })

  skippable('phone frames centre, 32 px apart, as tall as the stage allows; their tiles are tall', async () => {
    await open('scene=focus-phone')
    const stage = (await box('.jf-pics'))!
    const [a, b] = await boxes('.jf-pic')
    expect(Math.abs(b.x - a.right - 32)).toBeLessThanOrEqual(1)
    expect(Math.abs((a.x - stage.x) - (stage.right - b.right))).toBeLessThanOrEqual(1)
    expect(a.h).toBeGreaterThan(a.w)
    expect(a.h).toBeGreaterThan(stage.h - 2 * 24 - 21 - 2)
    expect(await ev(`getComputedStyle(document.querySelector('.jf-pic')).borderRadius`)).toBe('18px')
    const tiles = await boxes('.jf-film:not(.on)')
    expect(tiles.map((t) => [t.w, t.h])).toContainEqual([26, 56])
    expect(tiles.map((t) => [t.w, t.h])).toContainEqual([40, 56])   // the answer tile beside phones
  })

  skippable('the filmstrip: answer first, the active tile raised with a white ring, ticks on seen frames, at the far left; the verdicts at the far right', async () => {
    await open('scene=focus-frame')
    const strip = (await box('.jf-strip'))!, pill = (await box('[data-jam-focus-verdicts]'))!
    expect(Math.abs(strip.x - 24)).toBeLessThanOrEqual(1)
    expect(Math.abs(1280 - pill.right - 24)).toBeLessThanOrEqual(1)
    expect(await ev(`document.querySelector('.jf-film').classList.contains('ans')`)).toBe(true)
    const on = await ev(`(() => { const e = document.querySelector('.jf-film.on'); const c = getComputedStyle(e); return { page: e.dataset.page, t: c.transform, ring: c.boxShadow } })()`)
    expect(on.page).toBe('2')
    expect(on.t).toMatch(/matrix\(1\.12, 0, 0, 1\.12, 0, -6\)/)
    expect(on.ring).toContain('rgb(255, 255, 255) 0px 0px 0px 2px')
    expect(await ev(`document.querySelectorAll('.jf-film .tick').length`)).toBe(1)
    // the bar: name, New when new, "2 / 7"
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('03-votes-view2 / 7')
    // a tile clicked: its page
    await click('.jf-film[data-page="4"]')
    expect(await ev(`__focus.calls.page`)).toBeGreaterThanOrEqual(1)
    expect(await ev(`document.querySelector('.jf-film.on').dataset.page`)).toBe('4')
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('05-resultsNew4 / 7')
  })

  skippable('fifteen frames: about nine tiles show, the active one in the middle; the count opens All frames · 15 changed; a frame closes it on that page', async () => {
    await open('scene=focus-many')
    const strip = (await box('.jf-strip'))!
    const whole = await ev(`(() => { const v = document.querySelector('.jf-strip').getBoundingClientRect(); return [...document.querySelectorAll('.jf-film')].filter((t) => { const r = t.getBoundingClientRect(); return r.left >= v.left - 1 && r.right <= v.right + 1 }).length })()`)
    expect(whole).toBeGreaterThanOrEqual(8)
    expect(whole).toBeLessThanOrEqual(10)
    expect(await ev(`getComputedStyle(document.querySelector('.jf-strip')).maskImage`)).toContain('linear-gradient')
    for (let page = 7; page <= 13; page++) {
      await ev(`__focus.set({ page: ${page} })`)
      await sleep(300)
      const on = (await box('.jf-film.on'))!
      const mid = on.x + on.w / 2, centre = strip.x + strip.w / 2
      // centred, except where the strip's end stops it
      if (page <= 11) expect(Math.abs(mid - centre), `page ${page}`).toBeLessThanOrEqual(2)
      else expect(on.right).toBeLessThanOrEqual(strip.right + 1)
    }
    await ev(`__focus.set({ page: 7 })`)
    await sleep(250)
    // the count button: "7 / 15", the bar's own count hidden
    expect(await ev(`document.querySelector('[data-jam-focus-count]').textContent`)).toBe('7 / 15')
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('08-footer')
    await click('[data-jam-focus-count]')
    await browser!.until(s, `!!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    expect(await ev(`document.querySelector('[data-jam-focus-sheet] .hd').textContent`)).toBe('All frames15 changed')
    expect(await ev(`document.querySelector('[data-jam-focus-count]').classList.contains('on')`)).toBe(true)
    expect(await ev(`document.querySelectorAll('[data-jam-focus-sheet] .jf-thumb').length`)).toBe(15)
    expect(await ev(`document.querySelector('[data-jam-focus-sheet] .jf-thumb.on').dataset.frame`)).toBe('vote/08-footer')
    expect(await ev(`document.querySelectorAll('[data-jam-focus-sheet] .tick').length`)).toBe(6)
    expect(await ev(`document.querySelectorAll('[data-jam-focus-sheet] .new').length`)).toBe(1)
    expect(await ev(`getComputedStyle(document.querySelector('.jf-sheet')).backgroundColor`)).toBe('rgba(10, 10, 12, 0.95)')
    await click('[data-jam-focus-sheet] .jf-thumb[data-frame="vote/11-search"]')
    await browser!.until(s, `!document.querySelector('[data-jam-focus-sheet]')`, 3000)
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('11-search')
  })

  skippable('Space held shows the Befores in place of the Afters; a new frame dims the view switch, page 0 has none', async () => {
    await open('scene=focus-frame&hold=1')
    expect(await ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent)`)).toEqual(['Before', 'Before'])
    expect(await ev(`[...document.querySelectorAll('.jf-pic img')].every((i) => i.src.includes('before'))`)).toBe(true)
    await ev(`__focus.set({ hold: false })`)
    await sleep(100)
    expect(await ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent)`)).toEqual(['Before', 'After'])
    await ev(`__focus.set({ view: 'after' })`)
    await sleep(100)
    expect(await ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent)`)).toEqual(['After'])
    expect(await ev(`getComputedStyle(document.querySelector('.jf-seg')).opacity`)).toBe('1')
    await open('scene=focus-new')
    expect(await ev(`[...document.querySelectorAll('.jf-lab > b')].map((b) => b.textContent)`)).toEqual(['After'])
    expect(await ev(`getComputedStyle(document.querySelector('.jf-seg')).opacity`)).toBe('0.3')
    expect(await ev(`getComputedStyle(document.querySelector('.jf-seg')).pointerEvents`)).toBe('none')
    await open('scene=focus-answer')
    expect(await ev(`!!document.querySelector('.jf-seg')`)).toBe(false)
  })

  skippable('page 0, the overview: the bar reads Overview with a dim "7 frames", centred, no Both / Before / After; a frame page brings them back', async () => {
    for (const theme of ['light', 'dark']) {
      await open(`scene=focus-answer&theme=${theme}`)
      await shot(`overview-bar-${theme}`)
      expect(await ev(`document.querySelector('[data-jam-focus-mid]').dataset.jamFocusMid`)).toBe('overview')
      expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('Overview7 frames')
      // the focus view's own type: the name at 600 13 px, the count dim at 500 12 px .5
      const nm = await ev(`(() => { const c = getComputedStyle(document.querySelector('[data-jam-focus-mid] .nm')); return [c.fontSize, c.fontWeight, c.color] })()`)
      expect(nm).toEqual(['13px', '600', 'rgb(245, 245, 247)'])
      const dim = await ev(`(() => { const c = getComputedStyle(document.querySelector('[data-jam-focus-mid] .dim')); return [c.fontSize, c.fontWeight, c.color] })()`)
      expect(dim).toEqual(['12px', '500', 'rgba(245, 245, 247, 0.5)'])
      const mid = (await box('[data-jam-focus-mid]'))!
      expect(Math.abs(mid.x + mid.w / 2 - 640)).toBeLessThanOrEqual(1)
      expect(await ev(`!!document.querySelector('.jf-seg')`)).toBe(false)
      // the rest of the bar as before: ⋯ and Back to the card
      expect(await ev(`[...document.querySelectorAll('.jf-bar .jf-ib')].map((b) => b.getAttribute('aria-label'))`)).toEqual(['More', 'Back to the card'])
    }
    // a frame page: its name and "1 / 7", the switch back
    await ev(`__focus.set({ page: 1 })`)
    await sleep(150)
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').dataset.jamFocusMid`)).toBe('')
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').textContent`)).toBe('01-hero1 / 7')
    expect(await ev(`getComputedStyle(document.querySelector('.jf-seg')).opacity`)).toBe('1')
    // a narrow window (720 px), a long title and a long frame name: the title, its count and the centred name never meet
    // (Codex r1): the overview folds its "N frames", a frame page its "2 / 5"
    await size(720, 800)
    try {
      for (const page of [0, 1]) {
        await open('scene=focus-answer', 720, 800)
        await ev(`__focus.set({ page: ${page} })`)
        await sleep(150)
        await ev(`(() => { document.querySelector('.jf-bar h3').textContent = 'A very long review title that goes on and on past the middle'; const nm = document.querySelector('[data-jam-focus-mid] .nm'); if (${page}) nm.textContent = 'a-very-long-frame-name-that-goes-on-and-on'; return 1 })()`)
        await sleep(50)
        const left = await ev(`Math.max(...[...document.querySelectorAll('.jf-bar > h3, .jf-bar > .dim, .jf-bar > .jf-dot')].map((e) => e.getBoundingClientRect().right))`) as number
        const mid = (await box('[data-jam-focus-mid]'))!
        expect(left, `page ${page}`).toBeLessThanOrEqual(mid.x)
        if (page === 0) expect(await ev(`getComputedStyle(document.querySelector('[data-jam-focus-mid] .dim')).display`)).toBe('none')
      }
    } finally { await size(1280, 800) }
    // one changed frame: no overview, so the switch stays
    await open('scene=focus-one')
    expect(await ev(`document.querySelector('[data-jam-focus-mid]').dataset.jamFocusMid`)).toBe('')
    expect(await ev(`!!document.querySelector('.jf-seg')`)).toBe(true)
  })

  skippable('page 0: the reply centred at 21 px, who ran it, the changed frames four to a row at 196 px; a click opens one', async () => {
    await open('scene=focus-answer')
    expect(await ev(`getComputedStyle(document.querySelector('.jf-big .reply p')).fontSize`)).toBe('21px')
    expect(await ev(`document.querySelector('.jf-big .who').textContent`)).toBe('by Claude Code · 0:47')
    const thumbs = await boxes('.jf-big .jf-thumb')
    expect(thumbs.length).toBe(7)
    expect(thumbs[0].w).toBe(196)
    expect(new Set(thumbs.slice(0, 4).map((t) => Math.round(t.y))).size).toBe(1)
    expect(Math.round(thumbs[4].y)).toBeGreaterThan(Math.round(thumbs[0].y))
    expect(await ev(`document.querySelector('.jf-film.on').classList.contains('ans')`)).toBe(true)
    await click('.jf-big .jf-thumb[data-frame="vote/05-results"]')
    await sleep(150)
    expect(await ev(`document.querySelector('[data-jam-focus-mid] .nm').textContent`)).toBe('05-results')
  })

  skippable('one changed frame: no page 0, no filmstrip; a missing picture says so', async () => {
    await open('scene=focus-one')
    expect(await ev(`!!document.querySelector('.jf-strip')`)).toBe(false)
    expect(await ev(`!!document.querySelector('[data-jam-focus-count]')`)).toBe(false)
    expect(await ev(`document.querySelectorAll('.jf-pic img').length`)).toBe(2)
    await open('scene=focus-missing&page=1')
    expect(await ev(`document.querySelector('.jf-pics').textContent`)).toContain('No picture')
    await ev(`__focus.set({ page: 2 })`)
    await sleep(100)
    expect(await ev(`document.querySelector('.jf-pics').textContent`)).toContain('No before picture')
  })

  skippable('pictures that fail to load read as missing - the pages, the grid and the strip - never a broken image (Codex P2)', async () => {
    await open('scene=focus-broken&page=1')
    expect(await ev(`document.querySelectorAll('.jf-pics img').length`)).toBe(0)
    expect(await ev(`document.querySelector('.jf-pics').textContent`)).toContain('No before picture')
    expect(await ev(`document.querySelector('.jf-pics').textContent`)).toContain('No picture')
    await ev(`__focus.set({ page: 2 })`)
    await sleep(150)
    expect(await ev(`document.querySelector('.jf-pics').textContent`)).toContain('No before picture')
    expect(await ev(`document.querySelectorAll('.jf-pics img').length`)).toBe(1)
    // the strip's first frame tile and page 0's grid thumb: no broken image either
    expect(await ev(`document.querySelector('.jf-film[data-page="1"] img')`)).toBe(null)
    await ev(`__focus.set({ page: 0 })`)
    await sleep(150)
    expect(await ev(`document.querySelector('.jf-big .jf-thumb[data-frame="vote/01-hero"]').textContent`)).toContain('No picture')
  })

  skippable('fifteen frames at 800 px: the strip gives way to its count button and every verdict stays in the window (Codex P2)', async () => {
    for (const w of [800, 900, 1000]) {
      await open('scene=focus-many', w, 700)
      const pill = await box('[data-jam-focus-verdicts]')
      expect(pill!.right, `width ${w}`).toBeLessThanOrEqual(w - 23)
      const strip = await box('.jf-strip')
      if (strip) expect(strip.right, `width ${w}`).toBeLessThanOrEqual(pill!.x)
    }
    await open('scene=focus-many', 800, 700)
    expect(await ev(`!!document.querySelector('.jf-strip')`)).toBe(false)
    expect(await ev(`!!document.querySelector('[data-jam-focus-count]')`)).toBe(true)
  })

  skippable('All reviewed: the check, the line, Back to the canvas Esc; no filmstrip, no verdicts', async () => {
    await open('scene=focus-done')
    expect(await ev(`document.querySelector('.jf-done h2').textContent`)).toBe('All reviewed')
    expect(await ev(`document.querySelector('[data-jam-summary]').textContent`)).toBe('5 reviews · 3 approved · 1 kept for later · 1 quick fix sent to Claude Code')
    expect(await ev(`document.querySelector('.jf-donebtn').textContent`)).toBe('Back to the canvas Esc')
    expect((await box('.jf-done .ok'))!.w).toBe(56)
    expect(await ev(`!!document.querySelector('.jf-strip, [data-jam-focus-verdicts]')`)).toBe(false)
    await click('.jf-donebtn')
    expect(await ev(`__focus.calls.close`)).toBe(1)
  })

  skippable('the ⋯ menu: Show capture, Open thread, Feedback on canvas S, Back to the card F - dark', async () => {
    await open('scene=focus-menu')
    expect(await ev(`[...document.querySelectorAll('[data-jam-focus-menu] button')].map((b) => b.textContent)`)).toEqual(['Show capture', 'Open thread', 'Feedback on canvasS', 'Back to the cardF'])
    expect(await ev(`getComputedStyle(document.querySelector('[data-jam-focus-menu]')).backgroundColor`)).toBe('rgba(20, 20, 26, 0.97)')
    const m = (await box('[data-jam-focus-menu]'))!, more = (await box('[data-jam-focus-more]'))!
    expect(m.y).toBeGreaterThan(more.bottom)
    expect(m.w).toBeGreaterThanOrEqual(214)
  })

  skippable('verdicts: no key on any button; a long hover shows the light tooltip with the key, after 700 ms', async () => {
    await open('scene=focus-frame')
    expect(await ev(`[...document.querySelectorAll('[data-jam-focus-verdicts] button')].map((b) => b.textContent)`)).toEqual(['Give feedback', 'Quick fix', 'Keep for later', 'Approve all changes', 'View'])
    expect(await ev(`document.querySelectorAll('[data-jam-focus-verdicts] kbd').length`)).toBe(0)
    const good = (await box('[data-verdict="good"]'))!
    await mouse(good.x + good.w / 2, good.y + good.h / 2)
    await sleep(350)
    expect(await ev(`!!document.querySelector('.sh-tip')`)).toBe(false)
    await sleep(500)
    expect(await ev(`document.querySelector('.sh-tip')?.textContent`)).toBe('Approve all changes⏎')
    expect(await ev(`document.querySelector('.sh-tip').classList.contains('inv')`)).toBe(true)
    await shot('tip')
    await click('[data-verdict="good"]')
    expect(await ev(`__focus.calls.good`)).toBe(1)
    await mouse(5, 400)
  })

  skippable('a narrow window: the ghosts drop their labels before anything squeezes; under 720 px the count button replaces the filmstrip', async () => {
    await open('scene=focus-frame', 1280, 800)
    expect(await ev(`document.querySelector('.jf-vpill').classList.contains('glyphs')`)).toBe(false)
    await open('scene=focus-frame', 960, 700)
    expect(await ev(`document.querySelector('.jf-vpill').classList.contains('glyphs')`)).toBe(true)
    expect(await ev(`document.querySelector('[data-verdict="feedback"]').textContent`)).toBe('Give feedback')
    expect(await ev(`!!document.querySelector('.jf-strip')`)).toBe(true)
    const strip = (await box('.jf-strip'))!, pill = (await box('[data-jam-focus-verdicts]'))!
    expect(pill.x - strip.right).toBeGreaterThanOrEqual(48)
    await shot('narrow-960')
    await open('scene=focus-frame', 700, 600)
    expect(await ev(`!!document.querySelector('.jf-strip')`)).toBe(false)
    expect(await ev(`document.querySelector('[data-jam-focus-count]').textContent`)).toBe('2 / 7')
    const count = (await box('[data-jam-focus-count]'))!, pill2 = (await box('[data-jam-focus-verdicts]'))!
    expect(pill2.right).toBeLessThanOrEqual(700 - 24 + 1)
    expect(pill2.x).toBeGreaterThan(count.right)
    await shot('narrow-700')
  })
})
