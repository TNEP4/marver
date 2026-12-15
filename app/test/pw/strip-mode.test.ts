/**
 * The Tab strip setting (spec 48 part D), main's half on the dev build under Playwright, with the real trust and a fake
 * canvas speaking the inset contract (harness/ground-shell.ts), each mode set as an agent sets it - config.json written
 * over - and the pointer stood in for by a test port (`strip:pointer`, content coordinates: a test cannot move the real
 * one). Checked per mode: the strip view (44, or the band), the lights, the strip page's classes, the cover, what the
 * canvas hears (`onStrip`); hover's rest and leave, never's corner, hideUi following the canvas's own Hide UI mark, F6
 * bringing the strip in every mode and holding it, the View menu's mark, and always putting everything back.
 */
import { renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { launchWindow, sleep, type WindowRun } from '../harness/window.ts'
import { startFakeCanvas, type FakeCanvas } from '../harness/fake-canvas.ts'
import { GROUND_SHELL } from '../harness/ground-shell.ts'

interface StripState { mode: string | null; wake: 'strip' | 'lights' | null; polling: boolean; hidden: boolean; band: boolean; overlay: boolean; lights: boolean; bandRect: { height: number } | null }

let w: WindowRun
let fake: FakeCanvas
let old: FakeCanvas
let id = ''
/** a canvas with no inset: placed below the strip (an older canvas) */
let below = ''
beforeAll(async () => {
  w = await launchWindow('pw', { extraEnv: { MARVER_APP_FAKE_TRUST: '0' } })
  fake = await startFakeCanvas({ home: w.env.home, slotBase: w.slotBase, slot: 5, name: 'Strip', features: ['bridge', 'inset'], script: GROUND_SHELL })
  await fake.ready
  const s = await w.until((x) => x.tabs.some((t) => t.reg?.instance === fake.instance && t.reg.state === 'ready'), 10_000, 'the canvas tab')
  id = s.tabs.find((t) => t.reg?.instance === fake.instance)!.id
  await w.run.call('activate', { id })
  await w.until((x) => { const t = x.tabs.find((q) => q.id === id); return !!t?.doc?.lifted && !!t.doc.trusted }, 10_000, 'lifted')
  await waitFor('the hello', () => exec<boolean>(id, '!!(window.__ground && window.__ground.helloAt)'))
  // what the canvas hears of the strip (spec 48 D: onStrip), from its first document on
  await exec(id, 'window.__st = []; window.marverApp.onStrip((s) => window.__st.push(s.shown)); 1')
  old = await startFakeCanvas({ home: w.env.home, slotBase: w.slotBase, slot: 6, name: 'Old', features: ['bridge'], script: GROUND_SHELL })
  await old.ready
  const s2 = await w.until((x) => x.tabs.some((t) => t.reg?.instance === old.instance && t.reg.state === 'ready'), 10_000, 'the older canvas tab')
  below = s2.tabs.find((t) => t.reg?.instance === old.instance)!.id
  await front()
})
afterAll(async () => { await w?.close(); await fake?.close().catch(() => {}); await old?.close().catch(() => {}) })

/** the window in front: the pointer is read only for a focused, shown window (the test port stands in for the pointer alone) */
const front = () => w.run.pw!.evaluate(({ BaseWindow }) => { const b = BaseWindow.getAllWindows()[0]!; b.show(); b.focus() })

const exec = <T>(target: string, js: string) => w.run.call<T>('exec', { target, js })
const st = () => w.run.call<StripState>('strip:state')
const stripView = async () => (await w.views()).find((v) => v.key === 'strip')!
const heard = () => exec<boolean[]>(id, 'window.__st.slice()')
const page = () => exec<{ band: boolean; overlay: boolean; immersive: boolean }>('strip', `({ band: document.body.classList.contains('band'), overlay: document.body.classList.contains('overlay'), immersive: document.body.classList.contains('immersive') })`)
/** the pointer moved - the window brought to the front first: only a focused window reads it (another app may have
 *  taken focus meanwhile) */
const pointer = async (x: number, y: number) => { await front(); await w.run.call('strip:pointer', { x, y }) }
async function waitFor<T>(what: string, f: () => Promise<T | null | undefined | false>, ms = 10_000): Promise<T> {
  const end = Date.now() + ms
  for (;;) {
    const v = await f()
    if (v) return v
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}: ${JSON.stringify(await st())}`)
    await sleep(25)
  }
}
/** config.json written over, as an agent's editor does; the app applies it through its watcher */
async function mode(m: string): Promise<void> {
  const file = join(w.env.home, 'config.json')
  writeFileSync(`${file}.next`, JSON.stringify({ tabStrip: m }))
  renameSync(`${file}.next`, file)
  await waitFor(`mode ${m}`, async () => (await w.run.call<{ strip?: string }>('menu')).strip === m)
}
const away = () => waitFor('the strip away, the band', async () => { const s = await st(); const v = await stripView(); return s.hidden && s.band && v.bounds.height === s.bandRect?.height ? s : null })
const shown = () => waitFor('the strip at 44', async () => { const s = await st(); const v = await stripView(); return !s.hidden && v.bounds.height === 44 ? s : null })

describe('spec 48 D: the Tab strip setting, each mode', () => {
  it('always (the default): the strip at 44, the lights, nothing polled, the canvas told nothing', async () => {
    await pointer(600, 400)
    expect(await shown()).toMatchObject({ mode: null, polling: false, lights: true, overlay: false })
    expect(await heard()).toEqual([])
  })

  it('hover: away to the 16 px band, no lights; resting 120 ms at the top edge slides it in over the canvas with its glass; it goes 500 ms after the pointer leaves', async () => {
    await mode('hover')
    expect(await away()).toMatchObject({ mode: 'hover', polling: true, lights: false, bandRect: { height: 16 } })
    expect((await stripView()).visible).toBe(true)
    await waitFor('the canvas told', async () => (await heard()).at(-1) === false)
    await waitFor('the band drawn', async () => (await page()).band)
    // passing through: a pointer that rests under 120 ms wakes nothing
    await pointer(600, 3)
    await sleep(60)
    await pointer(600, 400)
    await sleep(300)
    expect((await st()).wake).toBe(null)
    const t0 = Date.now()
    await pointer(600, 3)
    const s = await shown()
    expect(Date.now() - t0).toBeGreaterThanOrEqual(100)
    expect(s).toMatchObject({ wake: 'strip', overlay: true, lights: true })
    await waitFor('the glass', async () => { const p = await page(); return p.overlay && !p.band && !p.immersive })
    // inside the strip and 8 px under it, it stays
    await pointer(900, 50)
    await sleep(900)
    expect((await st()).wake).toBe('strip')
    const t1 = Date.now()
    await pointer(900, 300)
    await away()
    expect(Date.now() - t1).toBeGreaterThanOrEqual(450)
    expect((await st()).lights).toBe(false)
    // the canvas does not move: still full height, and told nothing more
    expect((await w.views()).find((v) => v.key === `${id}:view`)!.bounds.y).toBe(0)
    expect((await heard()).filter((x) => x === false)).toHaveLength(1)
  })

  it('F6 brings it and holds it while it has the keyboard, wherever the pointer is; F6 back lets it go', async () => {
    await pointer(600, 500)
    await w.run.call('command', { cmd: 'focus-strip' })
    expect(await shown()).toMatchObject({ wake: 'strip', overlay: true })
    await waitFor('focus in the strip', async () => ((await w.state()).focus as { part?: string } | null)?.part === 'strip')
    await sleep(900)
    expect((await st()).wake).toBe('strip')
    await w.run.call('command', { cmd: 'focus-strip' })
    await away()
  })

  it('never: the edge wakes nothing; the top-left corner brings the lights alone, which go when the pointer leaves', async () => {
    await mode('never')
    await away()
    await pointer(600, 3)
    await sleep(500)
    expect(await st()).toMatchObject({ wake: null, lights: false, hidden: true })
    await pointer(30, 3)
    expect(await waitFor('the lights', async () => { const s = await st(); return s.lights ? s : null })).toMatchObject({ wake: 'lights', hidden: true, band: true })
    await pointer(600, 300)
    await waitFor('the lights gone', async () => !(await st()).lights)
    expect((await stripView()).bounds.height).toBe(16)
  })

  it('hideUi: away while the canvas says its Hide UI is on, back when it is off; Home keeps it', async () => {
    await mode('hideUi')
    await shown()
    const menu = (on: boolean) => exec(id, `window.marverApp.menu([{ id: 'hide-ui', group: 'view', label: 'Hide UI', hint: 'H', checked: ${on} }]); 1`)
    await menu(true)
    expect(await away()).toMatchObject({ mode: 'off', lights: false })
    // nothing at the edge wakes it in this mode
    await pointer(600, 3)
    await sleep(400)
    expect((await st()).wake).toBe(null)
    await pointer(600, 400)
    await w.run.call('activate', { id: 'home' })
    expect(await shown()).toMatchObject({ mode: null, lights: true })
    await w.run.call('activate', { id })
    await away()
    await menu(false)
    await shown()
    await waitFor('the canvas told it is back', async () => (await heard()).at(-1) === true)
  })

  it('hover over Home: no cover, the band; always again puts everything back as before', async () => {
    await mode('hover')
    await w.run.call('activate', { id: 'home' })
    await away()
    expect((await w.run.call<{ cover: { visible: boolean } }>('ground:state')).cover.visible).toBe(false)
    await mode('always')
    expect(await shown()).toMatchObject({ mode: null, polling: false, lights: true, overlay: false })
    await w.run.call('activate', { id })
    await waitFor('the canvas told it is back', async () => (await heard()).at(-1) === true)
    expect(await page()).toEqual({ band: false, overlay: false, immersive: false })
    await w.run.call('strip:pointer', null)
  })
})

describe('Codex r1: the transitions', () => {
  const activeRole = () => exec<string | null>('strip', `document.hasFocus() && document.activeElement ? document.activeElement.getAttribute('role') : null`)
  const hideUi = (on: boolean) => exec(id, `window.marverApp.menu([{ id: 'hide-ui', group: 'view', label: 'Hide UI', hint: 'H', checked: ${on} }]); 1`)
  const wish = (on: boolean) => exec(id, `(window.__imm ||= [], window.__immOff ||= window.marverApp.onImmersive((s) => window.__imm.push(s)), window.marverApp.immersive({ on: ${on} }), 1)`)
  const granted = () => waitFor('immersive granted', async () => { const a = await exec<{ on: boolean }[]>(id, 'window.__imm || []'); return a.at(-1)?.on === true })
  const setup = async (m: string) => { await mode(m); await w.run.call('activate', { id }); await hideUi(m === 'hideUi'); await pointer(600, 500); await front(); await away() }

  it('F6 in every mode puts the keyboard on a shown tab of a shown strip, also during immersive play (the grant ends first); F6 back lets it go', async () => {
    for (const m of ['hover', 'never', 'hideUi']) {
      await setup(m)
      await w.run.call('command', { cmd: 'focus-strip' })
      await shown()
      expect(await waitFor(`${m}: a tab focused`, activeRole), m).toBe('tab')
      await w.run.call('command', { cmd: 'focus-strip' })
      await away()
      // immersive play: F6 ends it, then the strip comes and takes the keyboard
      await wish(true)
      await granted()
      await w.run.call('command', { cmd: 'focus-strip' })
      expect(await shown(), m).toMatchObject({ wake: 'strip' })
      expect(await waitFor(`${m}: a tab focused after play`, activeRole), m).toBe('tab')
      await wish(false)
      await w.run.call('command', { cmd: 'focus-strip' })
      await away()
    }
    await hideUi(false)
  })

  it('a mode change starts asleep: hover\'s strip at the edge does not stay under never; never\'s lights do not stay under hover', async () => {
    await setup('hover')
    await pointer(600, 3)
    await shown()
    await mode('never')
    expect(await away()).toMatchObject({ mode: 'never', wake: null, lights: false })
    await pointer(30, 3)
    await waitFor('the lights', async () => (await st()).wake === 'lights')
    await pointer(600, 300)
    await mode('hover')
    expect(await away()).toMatchObject({ mode: 'hover', wake: null, lights: false })
  })

  it('the strip\'s menu holds it; dismissed, it goes 500 ms later', async () => {
    await setup('hover')
    await w.run.call('tabMenu', { id })
    // the menu grows the strip view to the window (spec 32 B1.1)
    await waitFor('revealed for the menu', async () => { const x = await st(); return !x.hidden && x.wake === 'strip' && (await stripView()).bounds.height > 44 })
    await waitFor('the menu open', async () => !!(await w.run.call<{ shown: boolean } | null>('tabMenu:state'))?.shown)
    await sleep(800)
    expect((await st()).wake).toBe('strip')
    await exec('strip', `document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true })), 1`)
    await waitFor('the menu closed', async () => (await w.run.call('tabMenu:state')) === null)
    expect((await w.state()).focus).toEqual({ part: 'content', tab: id })
    await away()
  })

  it('a reveal during the 240 ms run-out lands whole: the strip at 44, its controls, no band', async () => {
    await mode('always')
    await w.run.call('activate', { id })
    await front()
    await shown()
    await pointer(600, 3)
    await mode('hover')
    const s = await shown()
    expect(s).toMatchObject({ wake: 'strip', band: false, overlay: true })
    expect(await page()).toMatchObject({ band: false, overlay: true, immersive: false })
    await pointer(600, 400)
    await away()
  })

  it('while hidden, the band is 44 px over a canvas placed below the strip and 16 px over a full one, switching with the tab', async () => {
    await setup('hover')
    await w.run.call('activate', { id: below })
    await w.until((x) => { const t = x.tabs.find((q) => q.id === below); return !!t?.doc?.lifted && !!t.doc.trusted }, 10_000, 'the older canvas lifted')
    expect((await away()).bandRect).toEqual({ x: 0, y: 0, width: expect.any(Number), height: 44 })
    expect((await w.run.call<{ cover: { visible: boolean } }>('ground:state')).cover.visible).toBe(false)
    await w.run.call('activate', { id })
    await waitFor('the 16 px band', async () => (await stripView()).bounds.height === 16)
  })

  it('a hidden or minimised window polls nothing, a pointer reveal goes with it; an F6 hold is kept while away and reconciled with the keyboard on return', async () => {
    await setup('hover')
    await pointer(600, 3)
    await shown()
    await w.run.pw!.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.minimize())
    await waitFor('suspended', async () => { const s = await st(); return !s.polling && s.wake === null })
    await pointer(600, 400)
    await front()
    await away()
    await w.run.call('command', { cmd: 'focus-strip' })
    await shown()
    await w.run.pw!.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.hide())
    await waitFor('suspended, held', async () => { const s = await st(); return !s.polling && s.wake === 'strip' })
    await front()
    expect(await waitFor('polled again', async () => { const s = await st(); return s.polling ? s : null })).toMatchObject({ wake: 'strip' })
    // reconciled on return: the strip follows where the keyboard is now (macOS gives it back to the canvas: it goes)
    if (((await w.state()).focus as { part?: string } | null)?.part === 'strip') await w.run.call('command', { cmd: 'focus-strip' })
    await away()
    await mode('always')
    await w.run.call('strip:pointer', null)
  })

  it('Codex r2: a window in the background polls nothing - a pointer reveal goes, an F6 hold stays until the window is back', async () => {
    await setup('hover')
    await pointer(600, 3)
    await shown()
    await w.run.pw!.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.blur())
    await waitFor('the window in the background', async () => !(await w.run.call<{ focused: boolean }>('window')).focused)
    expect(await waitFor('suspended', async () => { const s = await st(); return !s.polling && s.wake === null ? s : null })).toMatchObject({ hidden: true })
    await sleep(300)
    expect((await st()).polling).toBe(false)
    await pointer(600, 400)
    await front()
    await w.run.call('command', { cmd: 'focus-strip' })
    await shown()
    await w.run.pw!.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.blur())
    expect(await waitFor('held, not polled', async () => { const s = await st(); return !s.polling ? s : null })).toMatchObject({ wake: 'strip' })
    await front()
    await waitFor('polled again', async () => (await st()).polling)
    if (((await w.state()).focus as { part?: string } | null)?.part === 'strip') await w.run.call('command', { cmd: 'focus-strip' })
    await away()
    await mode('always')
    await w.run.call('strip:pointer', null)
  })
})
