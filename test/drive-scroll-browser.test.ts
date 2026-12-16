import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import type { Answer, Command, DriveElement, Step } from '../src/shared/drive.ts'

/**
 * Agent drive, `scroll` in play on a frame taller than the view whose page stands still - the live room's notes page
 * (`<Doc layout="wide">`) and its transcript, in an app whose own stylesheet says `html, body, #root { height: 100%;
 * overflow: hidden }`. The stage's document is the view's size there; what holds the content is #root, which only a
 * script moves. Drive moves it, `view` and each element's `seen` describe it, and a scroll that can move nothing fails.
 * A REAL `marver dev`, a REAL Chrome. Skips without Chrome.
 */
const STILL = `<style>{'html, body, #root { height: 100%; overflow: hidden }'}</style>`
const NOTES = `import { Doc, Md } from '@marver-design/marver/content'
export default () => <Doc layout="wide">${STILL}
${Array.from({ length: 14 }, (_, i) => `  <Md>{${JSON.stringify(`## Section ${i + 1}\n\n${'Words a person reads, one line after another. '.repeat(14)}`)}}</Md>`).join('\n')}
</Doc>
`
// a panel whose list grew: the box between it and the panel has no min-height, so the list never scrolls itself
const CHAT = `export const meta = { title: 'Chat', viewport: 'laptop' }
export default () => <div style={{ height: '100%', display: 'flex', flexDirection: 'column', fontFamily: 'system-ui' }}>${STILL}
  <header style={{ padding: 16 }}><h1>Transcript</h1></header>
  <div style={{ flex: 1, display: 'flex', flexDirection: 'column' }}>
    <div data-part="lines" style={{ flex: 1, overflowY: 'auto', padding: 16 }}>
      {Array.from({ length: 60 }, (_, i) => <p key={i} data-part={'line ' + i} style={{ margin: '0 0 12px', padding: 12, background: '#eee' }}>Line {i}</p>)}
    </div>
  </div>
</div>
`
// all of it fits the view, and a part is cut off by a box that cannot scroll
const FITS = `export const meta = { title: 'Fits', viewport: 'laptop' }
export default () => <main style={{ padding: 24 }}><h1>Fits</h1>
  <div style={{ height: 200, overflow: 'clip' }}><div style={{ height: 600 }} /><p data-part="cut">Cut off</p></div></main>
`
// #root holds three screens; in it a collapsed panel (with a border) hiding far more, lower down a list holding more than
// #root with a picture cropped in it that hides more still, cropped pictures of its own (one in view from the start), a closed drawer over it all, and a badge fixed on top
const MIXED = `export const meta = { title: 'Mixed', viewport: 'laptop' }
export default () => <div style={{ fontFamily: 'system-ui' }}>${STILL}<style>{'body { margin: 0 }'}</style>
  <h1>Mixed</h1>
  <div data-part="thumb" style={{ width: 200, height: 120, overflow: 'hidden' }}><div style={{ height: 9000 }} /></div>
  <div data-part="badge" style={{ position: 'fixed', top: 10, right: 10, width: 100, height: 40 }}>Badge</div>
  <div data-part="fold" style={{ height: 0, overflow: 'hidden', border: '1px solid #ccc' }}><div style={{ height: 5000 }} /></div>
  <div style={{ height: 1000 }} />
  <div data-part="list" style={{ height: 300, overflowY: 'auto' }}>
    <div data-part="crop" style={{ height: 60, overflow: 'hidden' }}><div style={{ height: 6000 }} /></div>
    <div style={{ height: 900 }} />
  </div>
  <div data-part="pic" style={{ height: 100, overflow: 'hidden' }}><div style={{ height: 9000 }} /></div>
  <div style={{ height: 1100 }} /><p data-part="end">The end</p>
  <div data-part="drawer" style={{ position: 'fixed', inset: 0, visibility: 'hidden', overflowY: 'auto' }}><div style={{ height: 9000 }} /></div>
</div>
`
// an app whose #root overflows by a pixel, beside a narrow transcript panel that scrolls itself (0.48.0 drove it)
const PANEL = `export const meta = { title: 'Panel', viewport: 'laptop' }
export default () => <div style={{ display: 'flex', height: 'calc(100% + 1px)', fontFamily: 'system-ui' }}>${STILL}<style>{'body { margin: 0 }'}</style>
  <main style={{ flex: 1 }}><h1>Room</h1></main>
  <aside data-part="transcript" style={{ width: 480, overflowY: 'auto' }}>
    {Array.from({ length: 80 }, (_, i) => <p key={i} data-part={'said ' + i} style={{ margin: 0, padding: 12 }}>Said {i}</p>)}
  </aside>
</div>
`
let root = '', dev: Dev | null = null, browser: Browser | null = null
const tabs: string[] = []

beforeAll(async () => {
  root = fixtureRoot('mv-drive-scroll-', {
    'design/config.ts': 'export default { jam: false }\n',
    'design/scenes/n/notes.tsx': NOTES, 'design/scenes/n/chat.tsx': CHAT, 'design/scenes/n/fits.tsx': FITS, 'design/scenes/n/mixed.tsx': MIXED, 'design/scenes/n/panel.tsx': PANEL,
    'design/boards/notes.json': JSON.stringify({ version: 1, name: 'notes', order: 0, auto: false, nodes: ['notes', 'chat', 'fits', 'mixed', 'panel'].map((f, i) => ({ key: `n${i}`, frame: `n/${f}`, x: i * 1500, y: 0, w: 1280, h: 800 })) }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

let n = 0
async function drive(steps: Step[], o: Partial<Command> = {}): Promise<Answer> {
  const token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token
  return (await fetch(`${dev!.origin}/__mv/api/drive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token }, body: JSON.stringify({ marver: 'drive', v: 1, id: `s${++n}`, steps, motion: 'none', ...o }) })).json()
}
async function open() {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  await browser!.go(s, `${dev!.origin}/#/b/notes`)
  await browser!.send('Page.bringToFront', {}, s)
  await browser!.until(s, `!!window.__mvDrive && __mvStore.getState().nodes.length === 5 && __mvStore.getState().nodes.every((x) => x.status === 'ready')`, 60_000)
  // the board fits itself again as its frames take their measured heights: the camera at rest before anything is driven
  await browser!.eval(s, `(async () => { const at = () => document.querySelector('.sh-content')?.style.transform; let was
    for (let i = 0; i < 40 && at() !== was; i++) { was = at(); await new Promise((r) => setTimeout(r, 300)) } })()`)
  return { ev: (js: string) => browser!.eval(s, js) }
}
const one = async (find: string): Promise<DriveElement> => ((await drive([{ do: 'elements', find }])) as { elements: DriveElement[] }).elements.find((x) => x.name === find)!
const view = (a: Answer) => a.state!.view!
/** In the stage document: what holds the content, and the shell around it - whose own scroll and camera never move. */
const STAGE = `(() => { const d = document.querySelector('.sh-play-stage iframe').contentDocument, r = d.getElementById('root')
  return { page: d.scrollingElement.scrollTop, root: r.scrollTop, shell: [scrollY, document.querySelector('.sh-content')?.style.transform ?? ''].join() } })()`
const test = (name: string, fn: () => Promise<void>) => it(name, async (c) => { if (!browser) return c.skip(); await fn() }, 90_000)

describe('a frame taller than the view, in a page that stands still', () => {
  test('a Doc notes page: scrolled to a section, by a screen, to the bottom and back - what holds it moves, and the view says so', async () => {
    const t = await open()
    const p = await drive([{ do: 'play', frame: 'n/notes' }])
    const shell = (await t.ev(STAGE)).shell
    expect(shell).toMatch(/scale/)
    expect(p).toMatchObject({ ok: true, state: { frame: 'n/notes' } })
    const v = view(p)
    // the view is the stage's, and the whole page is far taller than it
    expect(v.top).toBe(0)
    expect(v.height).toBeGreaterThan(v.h * 2)
    expect(await one('Section 12')).toMatchObject({ seen: 'out', onScreen: false })

    // to a section, in the middle of the view
    const to = await drive([{ do: 'scroll', to: 'Section 12' }])
    expect(to).toMatchObject({ ok: true })
    expect(view(to).top).toBeGreaterThan(0)
    const s12 = await one('Section 12')
    expect(s12).toMatchObject({ seen: 'full', onScreen: true })
    expect(Math.abs(s12.box.y + s12.box.h / 2 - v.h / 2)).toBeLessThan(2)
    const there = await t.ev(STAGE)
    expect([there.page, there.root, there.shell]).toEqual([0, view(to).top, shell])

    // nearest: the least move that shows it - its foot at the view's foot; top: its top near the view's top
    await drive([{ do: 'scroll', to: 'top' }])
    expect(await drive([{ do: 'scroll', to: 'Section 5', align: 'nearest' }])).toMatchObject({ ok: true })
    const s5 = await one('Section 5')
    expect(s5.seen).toBe('full')
    expect(Math.abs(s5.box.y + s5.box.h - v.h)).toBeLessThan(2)
    expect(await drive([{ do: 'scroll', to: 'Section 9', align: 'top' }])).toMatchObject({ ok: true })
    const s9 = await one('Section 9')
    expect(s9.seen).toBe('full')
    expect(s9.box.y).toBeGreaterThan(0)
    expect(s9.box.y).toBeLessThan(80)

    // by a screen: exactly the view's height further down
    expect(view(await drive([{ do: 'scroll', to: 'top' }])).top).toBe(0)
    const by = await drive([{ do: 'scroll', by: 1 }])
    expect(by).toMatchObject({ ok: true })
    expect(view(by).top).toBe(v.h)
    expect(view(by).top).toBe((await t.ev(STAGE)).root)

    // the bottom, then nowhere further to go: `edge`, as the arrows say it
    const bottom = await drive([{ do: 'scroll', to: 'bottom' }])
    expect(view(bottom).top).toBe(view(bottom).height - view(bottom).h)
    expect(await one('Section 14')).toMatchObject({ seen: 'full' })
    expect(await drive([{ do: 'scroll', by: 1 }])).toMatchObject({ ok: true, edge: true })
    expect(view(await drive([{ do: 'scroll', to: 'top' }])).top).toBe(0)
    expect((await t.ev(STAGE)).shell).toBe(shell)
  })

  test('a transcript panel whose list grew past the panel: its last lines are scrolled to, and nudged by', async () => {
    const t = await open()
    const p = await drive([{ do: 'play', frame: 'n/chat' }])
    expect(p).toMatchObject({ ok: true, state: { frame: 'n/chat' } })
    // the list does not scroll itself (that case drive always had): #root holds it
    expect(await t.ev(`(() => { const l = document.querySelector('.sh-play-stage iframe').contentDocument.querySelector('[data-part="lines"]'); return l.scrollHeight - l.clientHeight })()`)).toBeLessThan(1)
    expect(view(p).height).toBeGreaterThan(view(p).h * 2)
    expect(await one('line 55')).toMatchObject({ seen: 'out' })
    expect(await drive([{ do: 'scroll', to: 'line 55' }])).toMatchObject({ ok: true })
    expect(await one('line 55')).toMatchObject({ seen: 'full', onScreen: true })
    const at = view(await drive([{ do: 'state' }])).top
    const up = await drive([{ do: 'scroll', by: -0.25 }])
    expect(at - view(up).top).toBe(Math.round(view(up).h * 0.25))
  })
})

describe('the view stays what holds the page', () => {
  test('a list or a cropped picture coming into view in it, a collapsed panel, a closed drawer, a picture cropped in the list: none of them is the view', async () => {
    const t = await open()
    const p = await drive([{ do: 'play', frame: 'n/mixed' }])
    const ROOT = `(() => { const d = document.querySelector('.sh-play-stage iframe').contentDocument, r = d.getElementById('root'), l = d.querySelector('[data-part="list"]'); return [r.scrollTop, r.scrollHeight, l.scrollTop] })()`
    expect(view(p).height).toBe((await t.ev(ROOT))[1])
    for (let i = 0; i < 3; i++) {
      const a = await drive([{ do: 'scroll', by: 0.5 }])
      expect(a).toMatchObject({ ok: true })
      const [top, height] = await t.ev(ROOT)
      expect([view(a).top, view(a).height]).toEqual([top, height])
    }
    // in the list: the list moves, never the picture cropped in it
    expect(await drive([{ do: 'scroll', to: 'list', align: 'nearest' }])).toMatchObject({ ok: true })
    expect(await drive([{ do: 'scroll', by: 1, in: 'crop' }])).toMatchObject({ ok: true })
    expect((await t.ev(ROOT))[2]).toBe(300)
    expect(view(await drive([{ do: 'scroll', to: 'top' }])).top).toBe(0)
    expect(await drive([{ do: 'scroll', to: 'top' }])).toMatchObject({ ok: true, edge: true })
    // a fixed badge with nothing to scroll in it: never the page under it
    expect(await drive([{ do: 'scroll', by: 1, in: 'badge' }])).toMatchObject({ ok: false, error: { code: 'failed', message: 'nothing around “badge” scrolls' } })
  })
})

describe('a panel that scrolls itself', () => {
  test('beside a #root that overflows by a pixel: the panel is the view, as in 0.48.0', async () => {
    const t = await open()
    expect(await drive([{ do: 'play', frame: 'n/panel' }])).toMatchObject({ ok: true })
    const bottom = await drive([{ do: 'scroll', to: 'bottom' }])
    const panel = await t.ev(`(() => { const p = document.querySelector('.sh-play-stage iframe').contentDocument.querySelector('[data-part="transcript"]'); return [p.scrollTop, p.scrollHeight] })()`)
    expect(panel[0]).toBeGreaterThan(1000)
    expect([view(bottom).top, view(bottom).height]).toEqual(panel)
    expect(await one('said 79')).toMatchObject({ onScreen: true })   // its last pixel under #root's edge
  })
})

describe('nothing to move', () => {
  test('a frame that fits: a scroll by, or to the bottom, fails and says so; a part cut off by a box that cannot scroll too', async () => {
    await open()
    expect(await drive([{ do: 'play', frame: 'n/fits' }])).toMatchObject({ ok: true })
    expect(await one('cut')).toMatchObject({ seen: 'out' })
    for (const step of [{ do: 'scroll', by: 1 }, { do: 'scroll', to: 'bottom' }] as Step[])
      expect(await drive([step])).toMatchObject({ ok: false, error: { code: 'failed', message: 'nothing in this frame scrolls: all of it is in view' } })
    expect(await drive([{ do: 'scroll', to: 'cut' }])).toMatchObject({ ok: false, error: { code: 'failed', message: '“cut” cannot be scrolled into view' } })
    // one already in view: there, nothing to do
    expect(await drive([{ do: 'scroll', to: 'Fits', align: 'nearest' }])).toMatchObject({ ok: true })
  })
})
