import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/**
 * Agent drive (spec 47), what it does to the shell: the spotlight over a frame on the canvas and in play, the camera
 * moves a command waits for and calls off, and the UI mask over the person's own settings. A REAL `marver dev`, a REAL
 * Chrome; the modules are asked from the shell's own page. Skips without Chrome. MV_SHOTS=<folder> keeps pictures.
 */

const FRAME = (title: string, dark = false) => `export const meta = { title: '${title}', viewport: 'laptop' }
export default () => <main style={{ padding: 60, fontFamily: 'system-ui', ${dark ? "background: '#0f1015', color: '#eee', " : "background: '#fff', "}minHeight: '100vh' }}>
  <h1>${title}</h1>
  <button data-part="price" style={{ marginTop: 120, marginLeft: 300, padding: '18px 40px', borderRadius: 999, border: '1px solid #8888', background: 'transparent', color: 'inherit', font: '600 28px system-ui' }} onClick={() => { (window as any).__hit = true }}>$29 a month</button>
  <a data-goto="a/two" style={{ marginLeft: 40 }}>Next screen</a>
  <div style={{ height: 1800 }} /><p data-part="foot">The end</p></main>
`
const board = (name: string, order: number, extra = {}) => ({ [`design/boards/${name}.json`]: JSON.stringify({ version: 1, name, order, auto: false, nodes: name === 'main'
  ? [{ key: 'n-one', frame: 'a/one', x: 0, y: 0, w: 1280, h: 800 }, { key: 'n-two', frame: 'a/two', x: 1500, y: 0, w: 1280, h: 800 }] : [], ...extra }) })

let root = ''
let dev: Dev | null = null
let browser: Browser | null = null
let s = ''
const ev = <T = any>(body: string): Promise<T> => browser!.eval(s, `(async () => {
  const { spotlight, toScreen, visibleBox, elements, ui, ctl, notes, comments, bars, folders, toolbar } = window.__drive
  const store = window.__mvStore, wait = (ms) => new Promise((r) => setTimeout(r, ms)), $ = (q) => document.querySelector(q)
  const part = (iframe, name) => elements.find(iframe.contentDocument, name).el
  const near = (a, b, by = 1.5) => Math.abs(a - b) <= by
  const shows = (q) => { const n = $(q); return !!n && n.checkVisibility({ visibilityProperty: true, opacityProperty: true }) && n.getBoundingClientRect().width > 0 }
  ${body}
})()`)
const shot = async (name: string) => {
  if (!process.env.MV_SHOTS) return
  const { data } = await browser!.send('Page.captureScreenshot', { format: 'png' }, s)
  writeFileSync(join(process.env.MV_SHOTS, `${name}.png`), Buffer.from(data, 'base64'))
}

beforeAll(async () => {
  root = fixtureRoot('mv-drive-shell-', {
    'design/scenes/a/one.tsx': FRAME('One'), 'design/scenes/a/one.note.md': 'Why this frame.\n', 'design/scenes/a/two.tsx': FRAME('Two', true), 'design/scenes/a/two.note.md': 'Why that one.\n',
    ...board('main', 0), ...board('old', 1, { folder: 'archive' }), ...board('older', 2, { folder: 'deep' }),
    'design/boards/_folders.json': JSON.stringify({ version: 2, folders: [{ name: 'archive', order: 1 }, { name: 'deep', order: 0, parent: 'archive' }] }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
  if (!browser) return
  s = await browser.tab({ width: 1400, height: 900 })
  await browser.go(s, `${dev.origin}/`)
  await ready()
}, 120_000)
/** The canvas up, both frames ready, and the modules at hand. */
async function ready() {
  await browser!.until(s, `window.__mvStore?.getState().nodes.filter((n) => n.status === 'ready').length === 2 && document.querySelectorAll('[data-folder-row]').length === 2`, 60_000)
  await browser!.eval(s, `(async () => {
    const url = performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/store.ts'))
    const load = (p) => import(performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/' + p)) ?? url.replace('store.ts', p))
    const [el, sp, ma, ct, no, co, fo, to] = await Promise.all(['drive/elements.ts', 'drive/spotlight.ts', 'drive/ui-mask.ts', 'canvas/ctl.ts', 'notes.ts', 'comments-store.ts', 'folded.ts', 'Toolbar.tsx'].map(load))
    window.__drive = { ...el, ...sp, ui: ma.ui, ctl: ct.canvasCtl, notes: no.useNotes, comments: co.useComments, bars: fo.useBars, folders: fo.useFolders, toolbar: to }
    return true
  })()`)
}
afterAll(async () => {
  browser?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true })
})
const test = (name: string, fn: () => Promise<void>, ms = 30_000) => it(name, async (c) => { if (!browser) return c.skip(); await fn() }, ms)

/** The hole against where the element's own box is on the screen, worked out here from the world's transform. */
const HOLE = `
  const hole = () => $('.sh-spot i').getBoundingClientRect()
  const fits = (iframe, el, k) => { const f = iframe.getBoundingClientRect(), r = el.getBoundingClientRect(), h = hole()
    return near(h.left, f.left + r.left * k - 8) && near(h.top, f.top + r.top * k - 8) && near(h.right, f.left + r.right * k + 8) && near(h.bottom, f.top + r.bottom * k + 8) }
  const world = () => new DOMMatrix(getComputedStyle($('.sh-content')).transform).a
  const one = $('iframe[title="a/one"]')`

describe('the spotlight', () => {
  test('on a zoomed canvas: over the element, following the camera and the frame\'s scroll, gone out of view and back', async () => {
    const r = await ev(`${HOLE}
      await ctl.fitAll(); await ctl.settled()
      const el = part(one, 'price')
      spotlight.on({ iframe: one, el, name: 'price' }); await wait(250)
      const out = { zoom: world() < 0.6, at: fits(one, el, world()), on: getComputedStyle($('.sh-spot')).opacity, hidden: $('.sh-spot').getAttribute('aria-hidden'), under: !$('.sh-panel').contains(document.elementFromPoint(700, 450)) }
      ctl.zoomTo(1); await ctl.settled(); await wait(50)
      out.zoomed = near(world(), 1, 0.01) && fits(one, el, 1)
      ctl.fitNode('n-one'); await ctl.settled(); await wait(50)
      one.contentWindow.scrollTo(0, 100); await wait(80); out.scrolled = fits(one, el, world())
      one.contentWindow.scrollTo(0, 1500); await wait(300); out.away = getComputedStyle($('.sh-spot')).opacity
      one.contentWindow.scrollTo(0, 0); await wait(300); out.back = getComputedStyle($('.sh-spot')).opacity
      return out`)
    expect(r).toEqual({ zoom: true, at: true, on: '1', hidden: 'true', under: true, zoomed: true, scrolled: true, away: '0', back: '1' })
    await shot('canvas-light')
  })
  test('clipped to its frame, deeper over a dark one, one at a time, and no pointer taken', async () => {
    const r = await ev(`${HOLE}
      const two = $('iframe[title="a/two"]')
      two.contentDocument.documentElement.dataset.theme = 'dark'
      const el = part(two, 'price'); el.style.marginLeft = '-60px'
      spotlight.on({ iframe: two, el, name: 'two' })
      const opacity = getComputedStyle($('.sh-spot')).opacity   // taking over from the last one: no blink
      ctl.fitNode('n-two'); await ctl.settled(); await wait(50)
      const h = hole(), f = two.getBoundingClientRect()
      const r = { n: document.querySelectorAll('.sh-spot').length, opacity, left: near(h.left, f.left), dark: $('.sh-spot').classList.contains('dark'), name: spotlight.name(), hit: document.elementFromPoint(h.left + 20, h.top + 20)?.closest('.sh-spot') === null }
      el.style.marginLeft = '300px'; await wait(60)
      return r`)
    expect(r).toEqual({ n: 1, opacity: '1', left: true, dark: true, name: 'two', hit: true })
    await shot('canvas-dark')
  })
  test('a frame panned off the canvas takes its light along: the canvas is never dark with nothing lit', async () => {
    expect(await ev(`
      const one = $('[data-node="n-one"] iframe'), el = part(one, 'price'), dark = () => getComputedStyle($('.sh-spot')).opacity
      one.contentWindow.scrollTo(0, 0); ctl.fitNode('n-one'); await ctl.settled()
      spotlight.on({ iframe: one, el, name: 'price' }); await wait(250); const on = dark()
      ctl.panBy(4000, 0); await ctl.settled(); await wait(300); const away = dark()
      ctl.panBy(-4000, 0); await ctl.settled(); await wait(300); const back = dark()
      spotlight.off(); await wait(250); return [on, away, back]`)).toEqual(['1', '0', '1'])
  })
  test('goes when its element goes, and at `off`', async () => {
    expect(await ev(`
      const two = $('iframe[title="a/two"]'), doc = two.contentDocument, p = doc.createElement('p'); p.textContent = 'for now'; doc.querySelector('main').prepend(p)
      spotlight.on({ iframe: two, el: p, name: 'x' }); p.remove()
      const name = spotlight.name(); await wait(300); const n = document.querySelectorAll('.sh-spot').length
      spotlight.on({ iframe: two, el: part(two, 'price'), name: 'x' }); spotlight.off(); await wait(300)
      return [name, n, document.querySelectorAll('.sh-spot').length, spotlight.name()]`)).toEqual([null, 0, 0, null])
  })
  test('in play, through the stage\'s scale: over the frame, under the bars, and a press goes through it', async () => {
    await ev(`store.getState().setPlay({ at: 'a/one', device: 'laptop', theme: 'light' }); return 1`)
    await browser!.until(s, `!!document.querySelector('.sh-play iframe')?.contentDocument?.querySelector('[data-part=price]')`)
    const at = await ev(`${HOLE}
      const iframe = $('.sh-play iframe'), el = part(iframe, 'price'), k = iframe.getBoundingClientRect().width / iframe.offsetWidth
      // a stage still hidden (the one about to replace what shows): in place before it is seen, whole when it is
      const play = $('.sh-play'); play.style.visibility = 'hidden'
      spotlight.on({ iframe, el, name: 'price' }); await wait(250)
      const ready = fits(iframe, el, k); play.style.visibility = ''
      const whole = $('.sh-spot').checkVisibility({ visibilityProperty: true }) && getComputedStyle($('.sh-spot')).opacity
      iframe.contentWindow.scrollTo(0, 60); await wait(80)
      const r = hole()
      return { ready, whole, scaled: k < 1, scrolled: fits(iframe, el, k), parent: $('.sh-spot').parentElement.className, after: !!($('.sh-play-stage').compareDocumentPosition($('.sh-play-nav')) & 4), x: r.left + r.width / 2, y: r.top + r.height / 2 }`)
    expect(at).toMatchObject({ ready: true, whole: '1', scaled: true, scrolled: true, parent: 'sh-play-stage', after: true })
    await shot('play-light')
    for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x: at.x, y: at.y, button: 'left', clickCount: 1 }, s)
    expect(await ev(`return !!$('.sh-play iframe').contentWindow.__hit`)).toBe(true)
    // a prototype's own link, clicked by name: the stage swaps in place
    expect(await ev(`const iframe = $('.sh-play iframe'), doc = iframe.contentDocument, c = new AbortController()
      const r = await elements.click(elements.find(doc, 'next screen', { hands: true }).el, { alive: () => true, still: true, signal: c.signal })
      for (let i = 0; i < 40 && store.getState().play.at !== 'a/two'; i++) await wait(50)
      return [r.ok, store.getState().play.at, iframe.contentDocument === doc]`)).toEqual([true, 'a/two', true])
    expect(await ev(`await wait(400); return [spotlight.name(), elements.find($('.sh-play iframe').contentDocument, 'price').ok]`)).toEqual([null, true])   // its slide left
    await ev(`const iframe = $('.sh-play iframe'); spotlight.on({ iframe, el: part(iframe, 'price'), name: 'price' }); await wait(200); return 1`)
    await ev(`store.getState().setPlay({ ...store.getState().play, theme: 'dark' }); $('.sh-play iframe').contentDocument.documentElement.dataset.theme = 'dark'; await wait(100); return 1`)
    await shot('play-dark')
    expect(await ev(`store.getState().setPlay(null); await wait(250); return [document.querySelectorAll('.sh-spot').length, spotlight.name()]`)).toEqual([0, null])   // its frame left
  })
})

describe('the camera', () => {
  test('to an element, through its frame\'s transform: in the middle, closer than 1 when asked', async () => {
    const r = await ev(`${HOLE}
      ctl.fitAll(); await ctl.settled()
      const el = part(one, 'price'), box = () => toScreen(one, visibleBox(el))
      const ok = await ctl.fitRect(box(), { of: 'screen', max: 2, pad: 40 })
      const b = box(); const r = { ok, k: world(), x: (b.left + b.right) / 2, y: (b.top + b.bottom) / 2 }
      const big = await ctl.fitRect({ left: 0, top: 28, right: 1280, bottom: 828 }, { pad: 20, still: true })
      const f = one.getBoundingClientRect()
      return { ...r, big, inside: f.left > 0 && f.right < innerWidth && f.top > 0 && f.bottom < innerHeight }`)
    expect(r).toMatchObject({ ok: true, big: true, inside: true })
    expect(r.k).toBeCloseTo(2, 2)
    expect(Math.abs(r.x - 700)).toBeLessThan(3)
    expect(Math.abs(r.y - 450)).toBeLessThan(3)
  })
  test('called off it stops where it is; `still` is there at once; a newer move takes it', async () => {
    const r = await ev(`${HOLE}
      ctl.fitAll(); await ctl.settled(); const from = world()
      const c = new AbortController(); setTimeout(() => c.abort(), 120)
      const off = await ctl.fitRect({ left: 400, top: 200, right: 500, bottom: 260 }, { max: 3, signal: c.signal })
      await wait(40); const there = world(); await wait(500)
      const out = { off, between: there > from && there < 2.9, stayed: near(world(), there, 1e-6) }
      ctl.fitAll(); const t = performance.now(); out.still = await ctl.settled({ still: true }); out.quick = performance.now() - t < 20 && near(world(), from, 1e-6)
      await wait(400); out.holds = near(world(), from, 1e-6)
      const first = ctl.fitRect({ left: 400, top: 200, right: 500, bottom: 260 }); ctl.fitAll(); out.first = await first
      return out`)
    expect(r).toEqual({ off: false, between: true, stayed: true, still: true, quick: true, holds: true, first: false })
  })
  test('a frame asked for is given once ready, the camera left alone; none for a node that is not there', async () => {
    expect(await ev(`const v = JSON.stringify(ctl.transform()); const f = await ctl.frameReady('n-one', { wake: true }); return [f.title, !f.contentDocument.getElementById('mv-sleep'), await ctl.frameReady('nope'), v === JSON.stringify(ctl.transform())]`)).toEqual(['a/one', true, null, true])
  })
})

describe('the UI mask', () => {
  beforeEach(async () => { if (browser) await ev(`ui.clear(); if (toolbar.isHideUI()) toolbar.toggleHideUI(); store.setState({ panelOpen: true }); comments.getState().setShow(true); notes.setState({ all: true, hidden: [] }); return 1`) })
  const key = async (k: string, code: string, modifiers = 0) => { for (const type of ['keyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key: k, code, modifiers, ...(type === 'keyDown' && !modifiers ? { text: k } : {}) }, s); await new Promise((r) => setTimeout(r, 60)) }
  const read = () => ev(`return ui.read()`)
  const SHOWN = { all: true, sidebar: true, toolbar: true, pins: true, notes: true, folders: true }

  test('all off is the frame alone, told to Hide UI\'s listeners; a part named with it or after it wins; clear gives all back', async () => {
    expect(await read()).toEqual(SHOWN)
    const heard = await ev(`const h = []; const off = toolbar.onHideUI(() => h.push(toolbar.isHideUI())); ui.set({ all: false }); ui.set({ all: false }); off(); await wait(60); return [h, shows('.sh-panel'), shows('nav.sh-pill'), !!$('.sh-notes:not(.off)')]`)
    expect(heard).toEqual([[true], false, false, false])
    expect(await read()).toEqual({ all: false, sidebar: false, toolbar: false, pins: false, notes: false, folders: true })
    expect(await ev(`ui.set({ sidebar: true, pins: true }); await wait(60); return [shows('.sh-panel'), shows('nav.sh-pill'), ui.read()]`)).toEqual([true, false, { all: false, sidebar: true, toolbar: false, pins: true, notes: false, folders: true }])
    expect(await ev(`ui.set({ all: false, toolbar: true }); await wait(60); return [shows('.sh-panel'), shows('nav.sh-pill'), ui.read().pins]`)).toEqual([false, true, false])   // `all` again starts over
    expect(await ev(`ui.clear(); await wait(400); return [shows('.sh-panel'), shows('nav.sh-pill'), ui.read(), document.body.className.includes('sh-bare')]`)).toEqual([true, true, SHOWN, false])
  })
  test('what the person had comes back exactly - a folded column, a closed sidebar, their own Hide UI - and nothing is kept', async () => {
    await ev(`store.getState().togglePanel(); comments.getState().setShow(false); notes.getState().toggle(['frame:a/one']); toolbar.toggleHideUI(); return 1`)
    const had = await ev(`return [ui.read(), notes.getState().hidden, { ...localStorage }]`)
    expect(had[0]).toEqual({ all: false, sidebar: false, toolbar: false, pins: false, notes: true, folders: true })
    // all:true is the person's own settings again, then the parts named: their own Hide UI stays theirs
    expect(await ev(`ui.set({ all: true, sidebar: true, pins: true, notes: true }); return ui.read()`)).toEqual({ all: false, sidebar: true, toolbar: false, pins: true, notes: true, folders: true })
    expect(await ev(`ui.clear(); return [ui.read(), notes.getState().hidden, { ...localStorage }]`)).toEqual(had)
  })
  test('all:true after all:false: what the person had hidden themselves stays hidden', async () => {
    await ev(`store.getState().togglePanel(); return 1`)
    expect(await ev(`ui.set({ all: false }); await wait(60); ui.set({ all: true }); await wait(60); return [ui.read().sidebar, ui.read().all, shows('.sh-panel')]`)).toEqual([false, true, false])
    await ev(`ui.clear(); store.getState().togglePanel(); return 1`)
  })
  test('one caller\'s part given back: what the person took back since stays theirs', async () => {
    // all hidden by one, the sidebar by another; the person opens the sidebar; the second's parts are given back
    expect(await ev(`ui.set({ all: false }); ui.set({ sidebar: false }); await wait(60); store.getState().togglePanel(); await wait(60); const open = ui.read().sidebar
      ui.clear(['sidebar']); await wait(60); const after = [ui.read().sidebar, shows('.sh-panel')]; ui.clear(); await wait(60); return [open, ...after]`)).toEqual([true, true, true])
  })
  test('the person takes a part back: H shows it all, N the notes, the sidebar key the sidebar - and it is theirs after clear', async () => {
    await ev(`ui.set({ all: false }); document.activeElement?.blur?.(); return 1`)
    await key('h', 'KeyH')
    expect(await read()).toEqual(SHOWN)
    await ev(`ui.set({ all: false }); return 1`)
    await key('n', 'KeyN')
    expect(await read()).toMatchObject({ all: false, notes: true, pins: false, sidebar: false })
    await key('\\', 'Backslash', 4)
    expect(await read()).toMatchObject({ all: false, sidebar: true, notes: true, pins: false })
    expect(await ev(`ui.set({ toolbar: true }); return [ui.read(), ui.clear(), ui.read()]`)).toEqual([{ all: false, sidebar: true, toolbar: true, pins: false, notes: true, folders: true }, null, SHOWN])
    // closed by the person while the agent held it open: closed it stays
    await ev(`ui.set({ sidebar: true }); return 1`)
    await key('\\', 'Backslash', 4)
    expect(await ev(`ui.clear(); return ui.read().sidebar`)).toBe(false)
  })
  test('the toolbar\'s fold: on the canvas and in play, each back as it was', async () => {
    expect(await ev(`bars.setState({ canvas: false, play: true })
      ui.set({ toolbar: true }); const on = { ...bars.getState() }; ui.set({ toolbar: false }); const off = { ...bars.getState() }; const said = ui.read().toolbar
      bars.setState({ play: true }); const theirs = { ...bars.getState() }   // play's, opened by the person: the canvas's is theirs again too
      ui.clear(); const after = { ...bars.getState() }; bars.setState({ canvas: true }); return [on, off, said, theirs, after]`))
      .toEqual([{ canvas: true, play: true }, { canvas: false, play: false }, false, { canvas: false, play: true }, { canvas: false, play: true }])
  })
  test('a fit with the UI hidden uses the room it left', async () => {
    expect(await ev(`ctl.fitNode('n-one'); await ctl.settled(); const a = ctl.transform().s; ui.set({ all: false }); ctl.fitNode('n-one'); await ctl.settled(); return ctl.transform().s > a`)).toBe(true)
  })
  test('folders: all shut or open at both levels, `some` between, and kept over a load', async () => {
    const rows = `[...document.querySelectorAll('[data-folder-row]')].map((r) => r.dataset.folderRow + r.dataset.open)`
    expect(await ev(`ui.set({ folders: false }); await wait(60); return [ui.read().folders, ${rows}]`)).toEqual([false, ['archive0']])
    expect(await ev(`$('[data-folder-row="archive"]').focus(); folders.getState(); window.dispatchEvent(new CustomEvent('mv:reveal-folder', { detail: 'archive' })); await wait(60); return [ui.read().folders, ${rows}]`)).toEqual(['some', ['archive1', 'deep0']])
    expect(await ev(`ui.clear(); return ui.read().folders`)).toBe('some')   // a person's folds, not the mask's
    await ev(`ui.set({ folders: false, all: false }); return 1`)
    await browser!.send('Page.reload', {}, s)
    await browser!.until(s, `document.querySelectorAll('[data-folder-row]').length === 1 && document.querySelector('[data-folder-row]').dataset.open === '0'`, 30_000)
    expect(await browser!.eval(s, `document.body.classList.contains('sh-hide-ui')`)).toBe(false)   // the rest is not
  })
})
