import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createServer, type Server } from 'node:http'
import { readFileSync, rmSync } from 'node:fs'
import { loadavg } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { png } from './png-fixture.ts'
import { decideOrigin } from '../src/server/drive.ts'

/**
 * Agent drive as the live room has it (spec 47): the example page of docs/agent-drive.md on another port, its canvas driven
 * over postMessage, while what is on screen is read on every animation frame. An image that comes late, a slide that
 * throws, the person's wheel and press during a swap: the old slide stays whole until the new one is there. And how long
 * an answer takes, 30 steps each, printed with the machine's load (MV_DRIVE_SPEED=1). Skips without Chrome.
 */
const IDS = ['01-a', '02-b', '03-image', '04-late-image', '05-slow', '06-price', '07-throws', '08-crashes', ...Array.from({ length: 32 }, (_, i) => `${i + 10}-more`)]
let images: Server, room: Server, root = '', dev: Dev | null = null, browser: Browser | null = null, imageOrigin = ''
const tabs: string[] = []
const listen = async (s: Server) => { await new Promise<void>((r) => s.listen(0, 'localhost', r)); return `http://localhost:${(s.address() as { port: number }).port}` }
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))

beforeAll(async () => {
  const picture = png(64, 40, () => [20, 90, 200, 255])
  images = createServer((q, res) => { setTimeout(() => { res.setHeader('content-type', 'image/png'); res.setHeader('cache-control', 'no-store'); res.end(picture) }, Number(new URL(q.url!, 'http://x').searchParams.get('ms'))) })
  imageOrigin = await listen(images)
  const slide = (id: string, body = '', head = '') => `${head}\nexport const meta = { title: '${id}', slide: true }\nexport default function F() { return <main id="f" data-id="${id}" style={{ minHeight: '100vh', padding: 80 }}><h1>${id}</h1>${body}</main> }\n`
  const img = (ms: number) => `<img id="pic" src="${imageOrigin}/p.png?ms=${ms}" width={640} height={400} />`
  const body: Record<string, string> = { '03-image': img(150), '04-late-image': img(2500), '06-price': '<p data-part="price">$9</p>' }
  const file = (id: string) => id === '05-slow' ? slide(id, '<p data-part="price">$5</p>', 'await new Promise((r) => setTimeout(r, 1200))')
    : id === '07-throws' ? `throw new Error('no such price')\nexport const meta = { slide: true }\nexport default () => null\n`
      : id === '08-crashes' ? `export const meta = { slide: true }\nexport default function F() { throw new Error('crashed while drawing') }\n` : slide(id, body[id])
  root = fixtureRoot('mv-drive-room-', {
    'design/config.ts': 'export default { jam: false }\n',
    ...Object.fromEntries(IDS.map((id) => [`design/scenes/deck/${id}.tsx`, file(id)])),
    'design/boards/deck.json': JSON.stringify({ version: 1, name: 'deck', order: 0, auto: false, nodes: IDS.map((id, i) => ({ key: `n${i}`, frame: `deck/${id}`, x: (i % 8) * 1400, y: Math.floor(i / 8) * 900, w: 1280, h: 720 })) }),
    'design/publish.json': JSON.stringify({ version: 2, boards: { deck: { max: 'read', type: 'slides', open: 'canvas' } } }),
  })
  dev = await startDev(root)
  const page = /```html\n([\s\S]*?)```/.exec(readFileSync(join(import.meta.dirname, '..', 'docs', 'agent-drive.md'), 'utf8'))![1]!.replace('http://localhost:4805', dev.origin)
  room = createServer((_, res) => { res.setHeader('content-type', 'text/html'); res.end(page) })
  await decideOrigin(await listen(room), 'allow', { again: true })
  browser = await Browser.launch()
}, 120_000)
afterEach(async () => { for (const s of tabs.splice(0)) await browser?.closeTab(s).catch(() => {}) })
afterAll(async () => {
  browser?.close(); images?.close(); room?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
})

/** The room in a tab: `asks` sends a command as the page does; `inside` reads the canvas's own document, in its iframe. */
async function visit() {
  const s = await browser!.tab({ width: 1400, height: 900 })
  tabs.push(s)
  const contexts = new Map<string, number>()
  const off = browser!.on((m) => { if (m.sessionId === s && m.method === 'Runtime.executionContextCreated' && m.params.context.auxData?.isDefault) contexts.set(m.params.context.auxData.frameId, m.params.context.id) })
  await browser!.go(s, `http://localhost:${(room.address() as { port: number }).port}`)
  await browser!.send('Page.bringToFront', {}, s)
  const ev = (js: string) => browser!.eval(s, js)
  await browser!.until(s, `/ready/.test(document.getElementById('log').textContent)`, 60_000)
  const { frameTree } = await browser!.send('Page.getFrameTree', {}, s)
  const canvas = frameTree.childFrames[0].frame.id as string
  const inside = async (js: string) => {
    const r = await browser!.send('Runtime.evaluate', { expression: js, contextId: contexts.get(canvas), returnByValue: true, awaitPromise: true }, s)
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)
    return r.result?.value
  }
  await inside(`(() => { window.seen = []
    const look = () => {
      const drawn = [...document.querySelectorAll('.sh-play-stage .dev')].filter((d) => getComputedStyle(d).visibility === 'visible')
      let v = document.querySelector('.sh-play') ? 'ground' : 'canvas'
      if (drawn.length > 1) v = 'two'
      else if (drawn[0]) { const d = drawn[0].querySelector('iframe').contentDocument, el = d && d.getElementById('root'); v = !el || !el.childElementCount ? 'blank' : d.getElementById('f') ? d.getElementById('f').dataset.id : 'card' }
      if (seen.at(-1) !== v) seen.push(v)
      requestAnimationFrame(look)
    }
    look(); return 1 })()`)
  await ev(`(window.__loads = 0, frame.addEventListener('load', () => __loads++), 1)`)
  return {
    s, ev, inside, off,
    asks: (...steps: object[]) => ev(`drive(...${JSON.stringify(steps)})`),
    seen: () => inside(`seen.splice(0)`) as Promise<string[]>,
    log: () => ev(`document.getElementById('log').textContent`) as Promise<string>,
    loads: () => ev('__loads'),
  }
}
const stage = `document.querySelector('.sh-play-stage iframe').contentDocument`
const PRICE = { do: 'spotlight', on: 'price' }

describe('an embedded canvas, when things go wrong', () => {
  it('an image that comes a moment late is waited for; one that comes much later holds nobody up - and no frame is blank', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    expect(await t.asks({ do: 'play', frame: 'deck/02-b' })).toMatchObject({ ok: true, state: { slide: { n: 2 } } })
    const soon = await t.asks({ do: 'next' })
    expect(soon).toMatchObject({ ok: true, visible: true, state: { frame: 'deck/03-image' } })
    expect(await t.inside(`${stage}.getElementById('pic').naturalWidth`)).toBe(64)
    const late = await t.asks({ do: 'next' })
    expect(late).toMatchObject({ ok: true, state: { frame: 'deck/04-late-image' } })
    expect(late.ms).toBeLessThan(1500)
    expect(await t.inside(`${stage}.getElementById('pic').naturalWidth`)).toBe(0)
    expect(await t.seen()).toEqual(['canvas', '02-b', '03-image', '04-late-image'])
    expect(await t.loads()).toBe(0)
  }, 90_000)

  it('a slide that throws: said, the old one whole, its spotlight gone, and the next command goes on', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.asks({ do: 'play', frame: 'deck/06-price' }, PRICE)
    await t.seen()
    const a = await t.asks({ do: 'go', n: 7 }, PRICE)
    expect(a).toMatchObject({ ok: false, done: 0, error: { code: 'failed', step: 0, message: 'the frame could not be shown - the canvas says why' }, state: { frame: 'deck/06-price' } })
    expect(await t.seen()).toEqual(['06-price'])
    // one that loads and then fails to draw: its error is on screen, and said
    const b = await t.asks({ do: 'go', n: 8 })
    expect(b).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(JSON.stringify([a, b])).not.toMatch(/no such price|crashed while/)   // the frame's own words stay on its card
    expect(b.state).toMatchObject({ mode: 'slides', slide: { n: 8 } })
    expect(await t.asks({ do: 'elements' })).toMatchObject({ ok: false, error: { code: 'failed' } })
    expect(await t.seen()).not.toContain('blank')
    expect(await t.asks({ do: 'go', n: 6 }, PRICE)).toMatchObject({ ok: true, state: { frame: 'deck/06-price', spotlight: 'price' } })
    expect(await t.loads()).toBe(0)
  }, 90_000)

  it('the person during a slow swap: a wheel lets it arrive, spotlight and all; a press keeps the old slide', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    const mouse = (type: string, more = {}) => browser!.send('Input.dispatchMouseEvent', { type, x: 700, y: 500, ...more }, t.s)
    await t.asks({ do: 'play', frame: 'deck/01-a' })
    await t.seen()
    const pressed = t.asks({ do: 'go', n: 5 }, PRICE)
    await wait(400)
    await mouse('mousePressed', { button: 'right', clickCount: 1 }); await mouse('mouseReleased', { button: 'right', clickCount: 1 })
    expect(await pressed).toMatchObject({ ok: false, done: 0, error: { code: 'interrupted', input: 'press' }, state: { frame: 'deck/01-a', spotlight: null } })
    await wait(1500)
    expect(await t.seen()).toEqual(['01-a'])
    expect(await t.log()).toMatch(/the person did something: press/)

    // its module is in by now: a slow one never asked for yet, in a room of its own
    const u = await visit()
    await u.asks({ do: 'play', frame: 'deck/01-a' })
    await u.seen()
    const wheeled = u.asks({ do: 'go', n: 5 }, PRICE)
    await wait(400)
    await browser.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 700, y: 500, deltaX: 0, deltaY: 60 }, u.s)
    expect(await wheeled).toMatchObject({ ok: true, done: 2, state: { frame: 'deck/05-slow', spotlight: 'price', input: 1 } })
    expect(await u.seen()).toEqual(['01-a', '05-slow'])
    expect(await u.log()).toMatch(/the person did something: wheel/)
    expect(await u.loads()).toBe(0)
  }, 90_000)

  it('a page in the background: done at once, and said not to be in sight', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    await t.asks({ do: 'play', frame: 'deck/01-a' })
    // another tab in front of it, in the same window
    const { targetInfos } = await browser.send('Target.getTargets')
    const mine = targetInfos.find((x: { url: string; type: string }) => x.type === 'page' && x.url.startsWith(`http://localhost:${(room.address() as { port: number }).port}`))
    const { targetId } = await browser.send('Target.createTarget', { url: 'about:blank', browserContextId: mine.browserContextId })
    await browser.until(t.s, `document.visibilityState === 'hidden'`, 5000)
    const a = await t.asks({ do: 'go', n: 6 }, PRICE)
    expect(a).toMatchObject({ ok: true, visible: false, state: { frame: 'deck/06-price', spotlight: 'price' } })
    expect(a.ms).toBeLessThan(2000)
    await browser.send('Target.closeTarget', { targetId })
    await browser.until(t.s, `document.visibilityState === 'visible'`, 5000)
    expect(await t.asks({ do: 'back' }, { do: 'next' })).toMatchObject({ ok: true, visible: true })
  }, 90_000)
})

describe.runIf(process.env.MV_DRIVE_SPEED)('how long an answer takes, over postMessage', () => {
  it('30 of each', async (ctx) => {
    if (!browser) return ctx.skip()
    const t = await visit()
    const timed = async (name: string, n: number, one: (i: number) => Promise<void | object[]>) => {
      const ms: number[] = []
      for (let i = 0; i < n; i++) {
        const steps = await one(i)
        await wait(450)   // the transition before it is over, as between two things said
        const r = await t.ev(`(async () => { const t0 = performance.now(); const a = await drive(...${JSON.stringify(steps)}); return { ok: a.ok, why: a.error?.message, ms: performance.now() - t0 } })()`)
        expect(r, `${name} ${i}`).toMatchObject({ ok: true })
        ms.push(r.ms)
      }
      ms.sort((a, b) => a - b)
      const at = (p: number) => Math.round(ms[Math.min(ms.length - 1, Math.ceil(p * ms.length) - 1)]!)
      console.log(`SPEED ${name}: p50 ${at(.5)} ms, p95 ${at(.95)} ms, max ${at(1)} ms (n ${ms.length}, load ${loadavg().map((x) => x.toFixed(1)).join(' ')})`)
    }
    const at = (i: number) => `deck/${IDS[i]}`
    // slides never imported first: each far enough from the last that no neighbour of it was
    await t.asks({ do: 'play', frame: at(0) })
    const fresh = async () => {
      const u = await t.inside(`(() => { const w = document.querySelector('.sh-play-stage iframe').contentWindow; return w.performance.getEntriesByType('resource').map((e) => e.name) })()`) as string[]
      const not = IDS.filter((id) => /more/.test(id) && !u.some((x) => x.includes(`/${id}.tsx`)))
      return not
    }
    const cold: string[] = []
    await timed('a slide not imported yet', 30, async (i) => {
      let left = await fresh()
      if (left.length < 2 || i % 10 === 9) { await t.asks({ do: 'exit' }); await wait(300); await t.asks({ do: 'play', frame: at(0) }); await wait(600); left = await fresh() }
      const id = left[Math.floor(left.length / 2)]!
      cold.push(id)
      return [{ do: 'play', frame: `deck/${id}` }]
    })
    await t.asks({ do: 'play', frame: at(8) })
    await timed('next and back', 30, async (i) => [{ do: i % 2 ? 'back' : 'next' }])
    await timed('play, to a slide of the open deck', 30, async (i) => [{ do: 'play', frame: at([0, 1, 8, 9][i % 4]!) }])
    await timed('entering play from the canvas', 30, async () => { await t.asks({ do: 'exit' }); return [{ do: 'play', frame: at(0) }] })
    expect(await t.seen()).not.toContain('blank')
  }, 300_000)
})
