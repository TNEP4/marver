/**
 * Spec 48 C - comments anywhere on the board, end to end: a real `marver dev`, a real Chrome, real files. In comment mode
 * the empty board shows the comment teardrop and a click opens the composer at that point; the comment is stored with
 * its point and the frames around it, no frame; its pin stays at its world point through a tidy and a reload, keeps its
 * size through a zoom, and follows ⇧C and Hide UI. It opens from search (a show), a notification, a cold deep link and
 * another board. The Target and comment mode never both take a click.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { boardBoxes, loadGeoContext, readGeoBoard } from '../src/server/board-geometry.ts'

const frame = (words: string) => `export default function F() { return <main style={{ padding: 40 }}><h1>${words}</h1></main> }\n`
const BOARD = {
  version: 1, name: 'checkout', auto: false,
  nodes: [
    { key: 'n_cart', frame: 'checkout/02-cart', x: 1440, y: 0, w: 1280, h: 800 },
    { key: 'n_pay', frame: 'checkout/03-pay', x: 2880, y: 0, w: 1280, h: 800 },
  ],
}
const OTHER = { version: 1, name: 'other', auto: false, nodes: [{ key: 'o_cart', frame: 'checkout/02-cart', x: 0, y: 0, w: 1280, h: 800 }] }
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

describe('comments anywhere on the board (spec 48 C), in a real browser', () => {
  let root = '', dev: Dev | undefined, b: Browser | null = null, s = ''
  beforeAll(async () => {
    root = fixtureRoot('mv-board-cm-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/checkout/02-cart.tsx': frame('Cart'),
      'design/scenes/checkout/03-pay.tsx': frame('Pay'),
      'design/boards/checkout.json': JSON.stringify(BOARD),
      'design/boards/other.json': JSON.stringify(OTHER),
      'design/boards/blank.json': JSON.stringify({ version: 1, name: 'blank', auto: false, nodes: [] }),
      'design/scenes/checkout/01-a.tsx': frame('A'),
      'design/scenes/checkout/04-d.tsx': frame('D'),
      // the auto board: B and C placed, D with no place, A not listed yet (a newcomer)
      'design/boards/mix.json': JSON.stringify({ version: 1, name: 'mix', auto: true, nodes: [
        { key: 'm_b', frame: 'checkout/02-cart', x: 0, y: 0, w: 390, h: 844 }, { key: 'm_c', frame: 'checkout/03-pay', x: 500, y: 0, w: 390, h: 844 }, { key: 'm_d', frame: 'checkout/04-d' },
      ] }),
      // a thread on the cart frame as the other board shows it (another node key than checkout's)
      'design/comments/other.jsonl': JSON.stringify({ id: 'ev-other-1', ts: Date.now() - 60_000, type: 'create', commentId: 'th-other-1', board: 'other', nodeKey: 'o_cart', frame: 'checkout/02-cart', anchor: { el: { semantics: { tag: 'h1', quote: 'Cart' }, cssPath: 'main > h1' } }, author: { name: 'You' }, body: 'Bigger title' }) + '\n',
      'design/comments/blank.jsonl': JSON.stringify({ id: 'ev-blank-1', ts: Date.now() - 60_000, type: 'create', commentId: 'th-blank-1', board: 'blank', anchor: { at: { x: 300, y: 200 } }, author: { name: 'You' }, body: 'Start here' }) + '\n',
    })
    dev = await startDev(root)
    b = await Browser.launch()
    if (!b) return
    s = await b.tab({ width: 1440, height: 900 })
  }, 120_000)
  afterAll(async () => {
    if (b && s) await b.closeTab(s).catch(() => {})
    b?.close()
    await dev?.stop()
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  const ev = async (x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(s, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  const until = async (x: string, ms = 20_000): Promise<any> => { const t = Date.now(); let last: unknown; while (Date.now() - t < ms) { last = await ev(x).catch(() => false); if (last) return last; await sleep(150) } throw new Error(`timed out: ${x} (last ${JSON.stringify(last)})`) }
  const mouse = (type: string, x: number, y: number) =>
    b!.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, s)
  const click = async (x: number, y: number) => { await mouse('mouseMoved', x, y); await sleep(60); await mouse('mousePressed', x, y); await mouse('mouseReleased', x, y) }
  const pageOf = (wx: number, wy: number) => ev(`(() => { const t = window.__mvJamCanvas.transform(); const r = document.querySelector('.sh-canvas').getBoundingClientRect(); return { x: Math.round(r.left + t.x + ${wx} * t.s), y: Math.round(r.top + t.y + ${wy} * t.s) } })()`)
  const settle = () => until(`!window.__mvJamCanvas.cameraBusy()`, 5000).then(() => sleep(250))
  const key = async (k: string, code: string, vk: number, modifiers = 0) => {
    await b!.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code, windowsVirtualKeyCode: vk, modifiers }, s)
    await b!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code, windowsVirtualKeyCode: vk, modifiers }, s)
  }
  const log = () => readFileSync(join(root, 'design/comments/checkout.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l))
  const open = async (hash = '#/b/checkout') => {
    const board = /#\/b\/([a-z-]+)/.exec(hash)![1]
    await b!.go(s, 'about:blank')
    await b!.go(s, `${dev!.origin}/${hash}`)
    await until(`window.__mvStore?.getState().board === ${JSON.stringify(board)} && (${board === 'blank'} || window.__mvStore.getState().nodes.length > 0) && !!window.__mvJamCanvas && !!window.__mvComments`, 60_000)
  }
  // the pin's world point: its style (world px in #sh-world), whatever the camera
  const pinAt = (id: string) => ev(`(() => { const p = document.querySelector('.cm-board .cm-pin[data-thread="${id}"]'); return p && [parseFloat(p.style.left), parseFloat(p.style.top)] })()`)
  let thread = ''

  it('comment mode: the teardrop over the empty board, a click opens the composer there, the comment keeps its point and the frames around it', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await open()
    await until(`window.__mvStore.getState().nodes.every((n) => n.status === 'ready')`, 60_000)
    await settle()
    await b.press(s, 'c')
    await until(`document.body.classList.contains('sh-commenting')`)
    expect(await ev(`getComputedStyle(document.querySelector('.sh-canvas')).cursor`)).toContain('0088ff')
    // a frame's header keeps the arrow: only the empty board and the notes take the teardrop
    expect(await ev(`getComputedStyle(document.querySelector('[data-node="n_cart"] .sh-node-head')).cursor`)).not.toContain('0088ff')
    // the gap between 02-cart (ends at 2720) and 03-pay (starts at 2880)
    const p = await pageOf(2800, 120)
    await click(p.x, p.y)
    await until(`!!document.querySelector('.cm-board .cm-draft textarea')`, 5000)
    const draft = await ev(`window.__mvComments.getState().draft`)
    expect(draft).toMatchObject({ kind: 'board', board: 'checkout', anchor: { near: 'between checkout/02-cart and checkout/03-pay' } })
    expect(Math.abs(draft.anchor.at.x - 2800)).toBeLessThanOrEqual(2)
    expect(Math.abs(draft.anchor.at.y - 120)).toBeLessThanOrEqual(2)
    await ev(`document.querySelector('.cm-board .cm-draft textarea').focus()`)
    await b.send('Input.insertText', { text: 'A summary card here?' }, s)
    await key('Enter', 'Enter', 13)
    await until(`!!document.querySelector('.cm-board .cm-pin') && !document.querySelector('.cm-board .cm-draft')`, 10_000)
    const create = log().find((e) => e.type === 'create')
    expect(create).toMatchObject({ board: 'checkout', body: 'A summary card here?', anchor: { at: draft.anchor.at, near: 'between checkout/02-cart and checkout/03-pay' } })
    expect(create.frame).toBeUndefined()
    expect(create.nodeKey).toBeUndefined()
    thread = create.commentId
    expect(await pinAt(thread)).toEqual([draft.anchor.at.x, draft.anchor.at.y])
    // sent, its card is open beside the pin
    await until(`!!document.querySelector('.cm-board .cm-card[data-thread="${thread}"]')`)
  }, 120_000)

  it('words written on the board and not sent stay there: a dashed pin at their point opens them again', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    // a comment sent ends comment mode: on again
    await ev(`(window.__mvComments.getState().setActive(null), window.__mvComments.getState().setMode(true), 1)`)
    const a = await pageOf(2800, 500), c = await pageOf(2800, 700)
    await click(a.x, a.y)
    await until(`!!document.querySelector('.cm-board .cm-draft textarea')`, 5000)
    const where = await ev(`window.__mvComments.getState().draft.anchor.at`)
    await ev(`document.querySelector('.cm-board .cm-draft textarea').focus()`)
    await b.send('Input.insertText', { text: 'half a thought' }, s)
    // another point: the first composer goes, its words kept at its point
    await click(c.x, c.y)
    await until(`!!document.querySelector('.cm-board .cm-pin.kept[data-kept-draft="${where.x},${where.y}"]')`, 5000)
    await ev(`document.querySelector('.cm-board .cm-pin.kept').click()`)
    await until(`document.querySelector('.cm-board .cm-draft textarea')?.value === 'half a thought'`, 5000)
    expect(await ev(`window.__mvComments.getState().draft.anchor.at`)).toEqual(where)
    // another point again: the composer there is a new one, focused
    await click(c.x, c.y)
    await until(`document.activeElement === document.querySelector('.cm-board .cm-draft textarea') && document.activeElement.value === ''`, 5000)
    await ev(`(window.__mvComments.getState().setDraft(null), window.__mvComments.getState().setMode(false), 1)`)
    // files alone are a draft too: a record of one stored file, kept at another point
    await ev(`(() => {
      const words = Object.keys(localStorage).find((k) => k.startsWith('mv-draft:board:checkout:'))
      const suffix = words.replace(/^mv-draft:board:checkout:-?\\d+,-?\\d+/, '')
      localStorage.setItem('mv-draft-files:board:checkout:2600,900' + suffix, JSON.stringify({ v: 1, account: 'local', board: 'checkout', files: [{ id: 'f-' + 'a'.repeat(64), name: 'spec.pdf', type: 'application/pdf', size: 1200 }] }))
      return 1
    })()`)
    // a reload: both are still there, each at its point
    await open()
    await until(`!!document.querySelector('.cm-board .cm-pin.kept[data-kept-draft="${where.x},${where.y}"]') && !!document.querySelector('.cm-board .cm-pin.kept[data-kept-draft="2600,900"]')`, 30_000)
    // another board shows neither; back, both
    await open('#/b/other')
    await sleep(800)
    expect(await ev(`document.querySelectorAll('.cm-pin.kept').length`)).toBe(0)
    await open()
    await until(`document.querySelectorAll('.cm-board .cm-pin.kept').length === 2`, 30_000)
    await ev(`document.querySelector('.cm-board .cm-pin.kept[data-kept-draft="2600,900"]').click()`)
    await until(`(document.querySelector('.cm-board .cm-draft')?.textContent ?? '').includes('spec.pdf')`, 5000)
    await ev(`(window.__mvComments.getState().setDraft(null), 1)`)
  }, 90_000)

  it('the dev server refuses a board comment that names a frame, and a re-pin between the board and a frame', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const post = (events: unknown[]) => ev(`fetch('/__mv/api/comments/checkout', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': document.cookie.match(/mv_c=([\\w-]+)/)[1] }, body: JSON.stringify({ events: ${JSON.stringify(events)} }) }).then(async (r) => [r.status, (await r.json()).error])`)
    expect(await post([{ id: 'ev-bad-frame-1', ts: Date.now(), type: 'create', commentId: 'th-bad-frame-1', board: 'checkout', frame: 'checkout/03-pay', anchor: { at: { x: 1, y: 2 } }, body: 'no' }])).toEqual([400, 'a comment on the board names no frame'])
    expect(await post([{ id: 'ev-bad-repin-1', ts: Date.now(), type: 'reanchor', commentId: thread, board: 'checkout', anchor: { el: { semantics: { quote: 'Pay' } } } }])).toEqual([400, 'a comment stays on the board or in its frame - it cannot move between them'])
  })

  it('the Target and comment mode never both take a click: with the Target on, a click on the board copies and opens nothing', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(window.__copies = [], navigator.clipboard.writeText = (t) => { window.__copies.push(t); return Promise.resolve() }, 1)`)
    await ev(`window.__mvStore.getState().setLaser(true)`)
    await until(`document.body.classList.contains('sh-targeting')`)
    const p = await pageOf(2800, 600)
    await click(p.x, p.y)
    await until(`window.__copies.length === 1`, 5000)
    expect(await ev(`!!document.querySelector('.cm-board .cm-draft')`)).toBe(false)
    await ev(`window.__mvStore.getState().setLaser(false)`)
    await ev(`window.__mvComments.getState().setMode(false)`)
  })

  it('only a click opens it: not a press with Space held over a frame, not a drag that comes back; C and T each take their own clicks', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await ev(`(window.__mvComments.getState().setActive(null), window.__mvComments.getState().setDraft(null), window.__copies = [], 1)`)
    await b.press(s, 'c')
    await until(`window.__mvComments.getState().commentMode`)
    // Space held: frames let the pointer go - a press over one lands on the canvas, and pans
    const cart = await ev(`(() => { const r = document.querySelector('[data-node="n_cart"]').getBoundingClientRect(); return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) } })()`)
    await b.send('Input.dispatchKeyEvent', { type: 'keyDown', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }, s)
    await until(`document.body.classList.contains('sh-space')`)
    await click(cart.x, cart.y)
    await b.send('Input.dispatchKeyEvent', { type: 'keyUp', key: ' ', code: 'Space', windowsVirtualKeyCode: 32 }, s)
    await sleep(300)
    expect(await ev(`window.__mvComments.getState().draft`)).toBeNull()
    // a drag that wanders off and comes back
    const p = await pageOf(2800, 600)
    await mouse('mouseMoved', p.x, p.y); await mouse('mousePressed', p.x, p.y)
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x + 40, y: p.y, button: 'left', buttons: 1 }, s)
    await b.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, button: 'left', buttons: 1 }, s)
    await mouse('mouseReleased', p.x, p.y)
    await sleep(300)
    expect(await ev(`window.__mvComments.getState().draft`)).toBeNull()
    await settle()
    // T: the Target copies, opens nothing; C again: it opens, copies nothing
    await b.press(s, 't')
    await until(`window.__mvStore.getState().laser && !window.__mvComments.getState().commentMode`)
    const q = await pageOf(2800, 650)
    await click(q.x, q.y)
    await until(`window.__copies.length === 1`, 5000)
    expect(await ev(`window.__mvComments.getState().draft`)).toBeNull()
    await b.press(s, 'c')
    await until(`!window.__mvStore.getState().laser && window.__mvComments.getState().commentMode`)
    await click(q.x, q.y)
    await until(`window.__mvComments.getState().draft?.kind === 'board'`, 5000)
    expect(await ev(`window.__copies.length`)).toBe(1)
    await ev(`(window.__mvComments.getState().setDraft(null), window.__mvComments.getState().setMode(false), 1)`)
  }, 60_000)

  it('the pin stays at its world point through a tidy and a reload, keeps its size through a zoom, and follows ⇧C and Hide UI', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const at = await pinAt(thread)
    await ev(`window.__mvComments.getState().setActive(null)`)
    await ev(`window.__mvStore.getState().runTidy()`)
    await until(`window.__mvStore.getState().nodes.find((n) => n.frame === 'checkout/02-cart').x !== 1440`, 10_000)
    expect(await pinAt(thread)).toEqual(at)
    await until(`!window.__mvStore.getState().dirty`, 10_000)
    await open()
    await until(`!!document.querySelector('.cm-board .cm-pin[data-thread="${thread}"]')`, 30_000)
    expect(await pinAt(thread)).toEqual(at)
    // zoom-steady: the same size on screen at two zooms
    const size = () => ev(`(() => { const r = document.querySelector('.cm-board .cm-pin').getBoundingClientRect(); return Math.round(r.height) })()`)
    await ev(`window.__mvJamCanvas.zoomTo(0.25)`); await settle()
    const far = await size()
    await ev(`window.__mvJamCanvas.zoomTo(1)`); await settle()
    expect(Math.abs((await size()) - far)).toBeLessThanOrEqual(2)
    await b.press(s, 'C', { shift: true })
    await until(`!document.querySelector('.cm-board')`)
    await b.press(s, 'C', { shift: true })
    await until(`!!document.querySelector('.cm-board .cm-pin')`)
    await b.press(s, 'h')
    await until(`[...document.querySelectorAll('.cm-board .cm-pin')].every((p) => getComputedStyle(p).display === 'none')`)
    await b.press(s, 'h')
    await until(`[...document.querySelectorAll('.cm-board .cm-pin')].every((p) => getComputedStyle(p).display !== 'none')`)
  }, 120_000)

  it('opens from search (a show), a notification, a cold deep link and another board: the card at its point, the camera on it', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const onScreen = `(() => { const c = document.querySelector('.cm-board .cm-card[data-thread="${thread}"]'); if (!c) return false; const r = c.getBoundingClientRect(); return r.left > 0 && r.right < innerWidth && r.top > 0 && r.top < innerHeight })()`
    const away = () => ev(`(window.__mvComments.getState().setActive(null), window.__mvJamCanvas.fitRect({ left: -9000, top: -9000, right: -8000, bottom: -8000 }), 1)`).then(settle)
    // search: its result is a show of { board, c }
    await away()
    expect(await ev(`window.__mvShow.showTarget({ board: 'checkout', c: ${JSON.stringify(thread)} }, 'app')`)).toBe('shown')
    await until(onScreen)
    // a notification's View
    await away()
    await ev(`window.__mvStore.getState().jamToast({ threadId: ${JSON.stringify(thread)}, board: 'checkout', ts: Date.now(), preview: 'A summary card here?' })`)
    const view = await until(`(() => { const v = [...document.querySelectorAll('.sh-jam-view')].find((x) => x.textContent === 'View'); if (!v) return false; const r = v.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
    await click(view.x, view.y)
    await until(onScreen)
    // from another board: the board switches, then the card
    await open('#/b/other')
    await until(`window.__mvStore.getState().nodes.every((n) => n.status === 'ready')`, 60_000)
    await settle()
    expect(await ev(`window.__mvShow.showTarget({ board: 'checkout', c: ${JSON.stringify(thread)} }, 'app')`)).toBe('shown')
    await until(`window.__mvStore.getState().board === 'checkout'`)
    await until(onScreen)
    // a cold deep link
    await open(`#/b/checkout?c=${thread}`)
    await until(onScreen, 30_000)
    // a link pasted into the open tab: the router fits nothing over the thread's own camera
    await away()
    await ev(`(location.hash = '#/b/checkout?c=${thread}', 1)`)
    await until(onScreen)
    // a frame comment's link to another board that shows the same frame: it opens there, on that board's node
    await ev(`window.__mvComments.getState().setActive(null)`)
    await ev(`(location.hash = '#/b/other?c=th-other-1', 1)`)
    await until(`window.__mvStore.getState().board === 'other' && window.__mvComments.getState().active === 'th-other-1' && !!document.querySelector('[data-node="o_cart"] .cm-card[data-thread="th-other-1"]')`, 30_000)
    // that link, then another board before it loads: the thread is the first link's, never the second board's (mix
    // shows the same frame)
    await ev(`(window.__mvComments.getState().setActive(null), location.hash = '#/b/checkout', 1)`)
    await until(`window.__mvStore.getState().board === 'checkout'`)
    await ev(`(location.hash = '#/b/other?c=th-other-1', location.hash = '#/b/mix', 1)`)
    await until(`window.__mvStore.getState().board === 'mix' && window.__mvStore.getState().nodes.length === 4`, 30_000)
    await sleep(1500)
    expect(await ev(`window.__mvComments.getState().active`)).toBeNull()
    // a board comment the page has not read yet when its link routes: it opens once read - no fit of the board over it
    writeFileSync(join(root, 'design/comments/checkout.jsonl'), JSON.stringify({ id: 'ev-late-1', ts: Date.now(), type: 'create', commentId: 'th-late-1', board: 'checkout', anchor: { at: { x: 2800, y: 1400 } }, author: { name: 'You' }, body: 'Late' }) + '\n', { flag: 'a' })
    await ev(`(location.hash = '#/b/checkout?c=th-late-1', 1)`)
    await until(`(() => { const c = document.querySelector('.cm-board .cm-card[data-thread="th-late-1"]'); if (!c) return false; const r = c.getBoundingClientRect(); return r.left > 0 && r.right < innerWidth && r.top > 0 && r.top < innerHeight })()`, 30_000)
    // an empty board's cold link: its boot settles at once - no 2 s wait for a first camera it never has
    await b.go(s, 'about:blank')
    const t0 = Date.now()
    await b.go(s, `${dev!.origin}/#/b/blank?c=th-blank-1`)
    await until(`!!document.querySelector('.cm-board .cm-card[data-thread="th-blank-1"]')`, 30_000)
    const took = Date.now() - t0
    await b.go(s, 'about:blank')
    const t1 = Date.now()
    await b.go(s, `${dev!.origin}/#/b/blank`)
    await until(`!!document.querySelector('.cm-board .cm-pin[data-thread="th-blank-1"]')`, 30_000)
    expect(took - (Date.now() - t1)).toBeLessThan(1500)
  }, 120_000)

  it('the server reads a board as the page lays it out: the auto board\'s newcomer placed first, then the node with no place', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const ctxGeo = await loadGeoContext(root)
    const server = boardBoxes(ctxGeo, readGeoBoard(ctxGeo, 'mix')).map((n) => `${n.id}@${Math.round(n.x)},${Math.round(n.y)}${n.listed ? '' : ' new'}`).sort()
    await open('#/b/mix')
    await until(`window.__mvStore.getState().nodes.length === 4`, 30_000)
    const page = (await ev(`window.__mvStore.getState().nodes.map((n) => n.frame + '@' + Math.round(n.x) + ',' + Math.round(n.y))`) as string[]).sort()
    expect(server.map((x) => x.replace(' new', ''))).toEqual(page)
    expect(server).toContain(server.find((x) => x.startsWith('checkout/01-a@'))!.replace(/ new$/, '') + ' new')
  }, 60_000)

  it('under Hide UI: pins asked for by drive show the board\'s too, and a thread opened shows its card', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    await open()
    await until(`!!document.querySelector('.cm-board .cm-pin[data-thread="${thread}"]')`, 30_000)
    const seen = (sel: string) => ev(`!!document.querySelector(${JSON.stringify(sel)})?.getClientRects().length`)
    const pin = `.cm-board .cm-pin[data-thread="${thread}"]`
    const token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token as string
    const drive = (steps: object[]) => fetch(`${dev!.origin}/__mv/api/drive`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-work': token }, body: JSON.stringify({ marver: 'drive', v: 1, id: `bc-${Date.now()}`, steps }) }).then((r) => r.json())
    expect(await drive([{ do: 'ui', all: false, pins: true }])).toMatchObject({ ok: true })
    await until(`document.body.classList.contains('sh-hide-ui')`)
    expect(await seen(pin)).toBe(true)
    expect(await drive([{ do: 'ui', all: false, pins: false }])).toMatchObject({ ok: true })
    await until(`!document.querySelector(${JSON.stringify(pin)})?.getClientRects().length`)
    expect(await drive([{ do: 'ui', all: true }])).toMatchObject({ ok: true })
    await until(`!document.body.classList.contains('sh-hide-ui') && window.__mvComments.getState().show`)
    // the person's Hide UI hides the board's pins; a thread opened shows its card all the same
    await b.press(s, 'h')
    await until(`document.body.classList.contains('sh-hide-ui')`)
    expect(await seen(pin)).toBe(false)
    expect(await ev(`window.__mvShow.showTarget({ board: 'checkout', c: ${JSON.stringify(thread)} }, 'app')`)).toBe('shown')
    expect(await seen(`.cm-board .cm-card[data-thread="${thread}"]`)).toBe(true)
    await ev(`window.__mvComments.getState().setActive(null)`)
    await b.press(s, 'h')
    await until(`!document.body.classList.contains('sh-hide-ui')`)
  }, 60_000)

  it('a notice opens it with the pins hidden and from Play: pins on, Play left, then the card - and only then does the notice go', async (ctx) => {
    if (!b) return ctx.skip('no Chrome')
    const onScreen = `!!document.querySelector('.cm-board .cm-card[data-thread="${thread}"]')`
    const toast = () => ev(`window.__mvStore.getState().jamToast({ threadId: ${JSON.stringify(thread)}, board: 'checkout', ts: Date.now(), preview: 'A summary card here?' })`)
    const view = async () => {
      const v = await until(`(() => { const v = [...document.querySelectorAll('.sh-jam-view')].find((x) => x.textContent === 'View'); if (!v) return false; const r = v.getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 } })()`)
      await click(v.x, v.y)
    }
    // from a cold load of the empty board: the first board with frames gets its first camera, then this one's
    await open('#/b/blank')
    await sleep(500)
    await ev(`(window.__mvComments.getState().setActive(null), window.__mvComments.getState().setShow(false), 1)`)
    await until(`!document.querySelector('.cm-board')`)
    await toast()
    await view()
    await until(onScreen)
    expect(await ev(`window.__mvComments.getState().show`)).toBe(true)
    await until(`![...document.querySelectorAll('.sh-jam-view')].some((x) => x.textContent === 'View')`)
    // a thread on another board: the board switches under the same View, then the card
    await open('#/b/other')
    await until(`window.__mvStore.getState().nodes.every((n) => n.status === 'ready')`, 60_000)
    await settle()
    await toast()
    await view()
    await until(`window.__mvStore.getState().board === 'checkout'`)
    await until(onScreen)
    await until(`![...document.querySelectorAll('.sh-jam-view')].some((x) => x.textContent === 'View')`)
    // in Play
    await ev(`window.__mvComments.getState().setActive(null)`)
    await ev(`window.__mvStore.getState().select('n_cart')`)
    await b.press(s, 'p')
    await until(`!!window.__mvStore.getState().play`)
    await toast()
    await view()
    await until(`!window.__mvStore.getState().play`)
    await until(onScreen)
  }, 60_000)
})
