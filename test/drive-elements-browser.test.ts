import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { rmSync } from 'node:fs'
import { Browser } from './browser.ts'
import { fixtureRoot, startDev, type Dev } from './dev-server.ts'

/**
 * Agent drive (spec 47), the elements of a live frame: a REAL `marver dev`, a REAL Chrome, and the module the executor
 * calls (drive/elements.ts) asked from the shell's own page about a frame's document - another realm. Skips without
 * Chrome, like every browser suite.
 */

const tsx = (title: string, body: string, head = '') => `import { useState } from 'react'
export const meta = { title: '${title}', viewport: 'laptop' }
const log = (x: unknown) => { const w = window as any; (w.__log ??= []).push(x) }
${head}
export default function Frame() {${body}}
`
const SHOP = tsx('Shop', `
  return (
    <main style={{ padding: 24 }}>
      <h1 data-testid="title">Pick a plan</h1>
      <p data-part="price">$29 a month</p>
      <p data-testid="price">not me</p>
      <h2><a href="#pricing">Pricing</a></h2>
      <section><h3>Starter</h3><button onClick={() => log('starter')}>Buy</button></section>
      <section><h3>Team</h3><button onClick={() => log('team')}>Buy</button></section>
      <button aria-label="Close"><svg width="10" height="10" /></button>
      <button style={{ display: 'none' }}>Ghost</button>
      <p>Only words here, nothing to press.</p>
      <p style={{ opacity: 0 }}>Only words here, hidden.</p>
      <div style={{ height: 2600 }} />
      <button data-part="far" onClick={() => log('far')}>Far away</button>
      <div data-part="list" style={{ height: 200, overflow: 'auto' }}>
        <div style={{ height: 900 }} />
        <div data-part="row" style={{ height: 40 }}>The row</div>
        <div style={{ height: 900 }} />
      </div>
      <div style={{ height: 900 }} />
    </main>
  )`)
const FORM = tsx('Form', `
  const [email, setEmail] = useState('')
  const [chat, setChat] = useState('')
  const [sent, setSent] = useState(0)
  return (
    <main style={{ padding: 24, display: 'grid', gap: 12, justifyItems: 'start' }}>
      <form onSubmit={(e) => { e.preventDefault(); log('submit ' + email); setSent(sent + 1) }}>
        <label>Email <input value={email} onChange={(e) => setEmail(e.target.value)} /></label>
        <label htmlFor="pw">Password</label><input id="pw" type="password" defaultValue="hunter2" />
        <button>Join</button>
      </form>
      <output data-part="echo">{email.toUpperCase()}</output>
      <form onSubmit={(e) => { e.preventDefault(); log('chat form') }}>
        <textarea placeholder="Message" value={chat} onChange={(e) => setChat(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') { log('said ' + chat); setChat('') } }} />
      </form>
      <form><input aria-label="Lost" /></form>
      <input aria-label="Frozen" readOnly defaultValue="ice" />
      <input aria-label="Count" type="number" />
      <input aria-label="Off" disabled />
      <div aria-label="Story" contentEditable suppressContentEditableWarning><h2>Typed heading</h2></div>
      <textarea aria-label="Notes" defaultValue="a private note" />
      <label style={{ display: 'flex' }}><input type="checkbox" style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }} onChange={(e) => log('check ' + e.target.checked)} />Remember me</label>
      <button disabled>Pay</button>
      <button aria-disabled="true">Later</button>
      <div style={{ position: 'relative' }}><button onClick={() => log('under')}>Under</button><div style={{ position: 'absolute', inset: 0, zIndex: 2 }} /></div>
      <a href="https://example.com">Elsewhere</a>
      <a href="/another/page">Page</a>
      <a href="/another/page" onClick={(e) => { e.preventDefault(); log('routed') }}>Routed</a>
      <div role="button" tabIndex={0} aria-label="Full" onPointerDown={() => log('pd')} onMouseDown={() => log('md')} onMouseEnter={() => log('enter')} onPointerUp={() => log('pu')} onMouseUp={() => log('mu')} onClick={(e) => log('click ' + e.detail)}>x</div>
    </main>
  )`)
const ENTER = `export const meta = { title: 'Enter', viewport: 'laptop' }
export default () => <main><style>{'@keyframes in { from { opacity: 0; transform: translateY(40px) } }'}</style>
  <p data-part="late" style={{ animation: 'in .4s .3s both' }}>Late</p><p data-part="pulse" style={{ animation: 'in 1s infinite alternate' }}>Pulse</p>
  <p data-part="later" style={{ animation: 'in .3s .8s both' }}>Later</p></main>
`
// spec 48 Part F: pictures, and parts placed against the view's edges (vh: whatever size the frame has)
const PICS = `export const meta = { title: 'Pics', viewport: 'laptop' }
const svg = (w: number, h: number) => 'data:image/svg+xml,' + encodeURIComponent(\`<svg xmlns="http://www.w3.org/2000/svg" width="\${w}" height="\${h}"><rect width="\${w}" height="\${h}" fill="teal"/></svg>\`)
export default () => <main style={{ margin: 0, height: 5000 }}>
  <img src={svg(200, 150)} alt="Wedding arch" width={200} height={150} style={{ display: 'block' }} />
  <figure style={{ margin: 0 }}><img src={svg(160, 120)} width={160} height={120} style={{ display: 'block' }} /><figcaption>The venue</figcaption></figure>
  <svg width="100" height="100"><circle cx="50" cy="50" r="40" /></svg>
  <svg width="20" height="20"><circle cx="10" cy="10" r="8" /></svg>
  <h2>Cake</h2><img src={svg(120, 90)} alt="Cake" width={120} height={90} style={{ display: 'block' }} />
  <figure style={{ margin: 0 }}><img src={svg(80, 80)} width={80} height={80} style={{ display: 'block' }} /><figcaption contentEditable suppressContentEditableWarning>typed plan for the board <img src={svg(10, 10)} alt="pasted secret" width={10} height={10} /></figcaption></figure>
  <svg aria-label="Ring" width="60" height="60"><circle cx="30" cy="30" r="25" /></svg>
  <div data-part="figure 4" style={{ position: 'absolute', left: 1000, top: 20, width: 20, height: 20 }} />
  <div data-part="low" style={{ position: 'absolute', left: 300, top: '130vh', width: 300, height: 120, overflowX: 'auto', overflowY: 'hidden' }}><div style={{ width: 1000, height: 100, position: 'relative' }}><div data-part="low-item" style={{ position: 'absolute', left: 10, width: 100, height: 50 }} /></div></div>
  <div data-part="rtl" dir="rtl" style={{ position: 'absolute', left: 300, top: 600, width: 300, height: 80, overflowX: 'auto', overflowY: 'hidden' }}><div style={{ width: 1000, height: 60, position: 'relative' }}><div data-part="rtl-item" style={{ position: 'absolute', left: 10, width: 100, height: 40 }} /></div></div>
  <div data-part="pixel" style={{ position: 'absolute', left: 700, top: 600, width: 60, height: 100, overflow: 'auto' }}><div style={{ height: 101 }} /></div>
  <div data-part="edge" style={{ position: 'absolute', left: 800, top: 'calc(100vh - 99px)', width: 50, height: 100 }} />
  <div style={{ position: 'absolute', left: 900, top: 100, width: 300, height: 200, overflow: 'hidden', border: '10px solid #ccc' }}>
    <div data-part="inner" style={{ height: 400, overflow: 'auto' }}><div style={{ height: 1200, position: 'relative' }}><div data-part="deep" style={{ position: 'absolute', top: 800, width: 50, height: 50 }} /></div></div>
  </div>
  <div data-part="strip" style={{ position: 'absolute', left: 900, top: 400, width: 300, height: 120, overflowX: 'auto', overflowY: 'hidden' }}><div style={{ width: 1000, height: 100, position: 'relative' }}><div data-part="over" style={{ position: 'absolute', left: 210, width: 100, height: 50 }} /></div></div>
  <div data-part="whole" style={{ position: 'absolute', left: 300, top: 'calc(100vh - 100px)', width: 50, height: 100 }} />
  <div data-part="cut" style={{ position: 'absolute', left: 400, top: 'calc(100vh - 50px)', width: 50, height: 100 }} />
  <div data-part="below" style={{ position: 'absolute', left: 500, top: '100vh', width: 50, height: 100 }} />
  <div data-part="target" style={{ position: 'absolute', left: 600, top: 1500, width: 50, height: 100 }} />
  <div data-part="tall" style={{ position: 'absolute', left: 700, top: 2000, width: 50, height: 2000 }} />
</main>
`
// a button named by a note the person writes, and a field under a panel
const NOTE = tsx('Note', `
  return (
    <main style={{ padding: 24 }}>
      <div id="note" contentEditable suppressContentEditableWarning>call Ada about the merger</div>
      <button aria-labelledby="note">x</button><button aria-labelledby="note-in">y</button>
      <div contentEditable suppressContentEditableWarning><span id="note-in">salary 90k</span></div>
      <label id="lab">Amount <textarea defaultValue="typed 42" /></label><button aria-labelledby="lab">z</button>
      <div style={{ position: 'relative', width: 300 }}><input aria-label="Below" /><div style={{ position: 'absolute', inset: 0, background: '#eee' }}>A panel</div></div>
    </main>
  )`)

let root = ''
let dev: Dev | null = null
let browser: Browser | null = null
let s = ''

/** Run in the shell's page: `e` the module, `doc` the frame's document, `ctx(still)` a command. */
const run = <T = any>(frame: string, body: string): Promise<T> => browser!.eval(s, `(async () => {
  const doc = document.querySelector('iframe[title="${frame}"]').contentDocument, win = doc.defaultView
  const ctx = (still = true) => { const c = new AbortController(); return { alive: () => !c.signal.aborted, still, signal: c.signal, end: () => c.abort() } }
  const el = (name, o) => { const r = e.find(doc, name, o); if (!r.ok) throw new Error(JSON.stringify(r)); return r.el }
  const log = () => (win.__log ?? []).splice(0)
  const { elements: e } = window.__drive
  ${body}
})()`)
const find = (frame: string, name: unknown, hands = false) =>
  run(frame, `const r = e.find(doc, ${JSON.stringify(name)}, { hands: ${hands} }); return r.ok ? { tag: r.el.tagName, text: r.el.textContent, name: r.name } : r`)

beforeAll(async () => {
  root = fixtureRoot('mv-drive-', {
    'design/scenes/a/shop.tsx': SHOP, 'design/scenes/a/form.tsx': FORM, 'design/scenes/a/enter.tsx': ENTER, 'design/scenes/a/note.tsx': NOTE, 'design/scenes/a/pics.tsx': PICS,
    'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: ['shop', 'form', 'enter', 'note', 'pics'].map((f, i) => ({ key: `n-${f}`, frame: `a/${f}`, x: i * 1400, y: 0, w: 1280, h: 800 })) }),
  })
  dev = await startDev(root)
  browser = await Browser.launch()
  if (!browser) return
  s = await browser.tab({ width: 1400, height: 900 })
  await browser.go(s, `${dev.origin}/`)
  await browser.until(s, `window.__mvStore?.getState().nodes.filter((n) => n.status === 'ready').length === 5`, 60_000)
  await browser.eval(s, `(async () => {
    const store = performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/shell/store.ts'))
    window.__drive = { ...await import(store.replace('store.ts', 'drive/elements.ts')) }
    return true
  })()`)
}, 120_000)
afterAll(async () => {
  browser?.close()
  await dev?.stop()
  if (root) rmSync(root, { recursive: true, force: true })
})
const test = (name: string, fn: () => Promise<void>, ms = 30_000) => it(name, async (c) => { if (!browser) return c.skip(); await fn() }, ms)

describe('naming an element', () => {
  test('the first rule with a match decides: data-part, data-testid, label, words', async () => {
    expect(await find('a/shop', 'price')).toMatchObject({ text: '$29 a month', name: 'price' })
    expect(await find('a/shop', 'title')).toMatchObject({ tag: 'H1' })
    expect(await find('a/shop', 'pick A plan')).toMatchObject({ tag: 'H1', name: 'Pick a plan' })
    expect(await find('a/shop', 'close')).toMatchObject({ tag: 'BUTTON', name: 'Close' })
    expect(await find('a/form', 'email')).toMatchObject({ tag: 'INPUT', name: 'Email' })
    expect(await find('a/form', 'message')).toMatchObject({ tag: 'TEXTAREA', name: 'Message' })
    expect(await find('a/shop', 'nothing to press')).toMatchObject({ tag: 'P', name: 'nothing to press' })
  })
  test('a link in a heading is one thing, and the link; a hidden button is nobody', async () => {
    expect(await find('a/shop', 'Pricing')).toMatchObject({ tag: 'A' })
    expect(await find('a/shop', 'Ghost')).toMatchObject({ ok: false, code: 'missing' })
  })
  test('several: each with its number and what tells it apart; a number picks, one too high does not', async () => {
    const r = await find('a/shop', 'Buy', true)
    expect(r).toMatchObject({ ok: false, code: 'several', options: [{ name: 'Buy', nth: 1 }, { name: 'Buy', nth: 2 }] })
    expect(r.options.map((o: any) => o.text)).toEqual([expect.stringContaining('Starter'), expect.stringContaining('Team')])
    expect(await run('a/shop', `const r = e.find(doc, { name: 'Buy', nth: 2 }, { hands: true }); return r.el.parentElement.textContent`)).toBe('TeamBuy')
    expect(await find('a/shop', { name: 'Buy', nth: 3 })).toMatchObject({ ok: false, code: 'several' })
  })
  test('words never do for hands; what is missing comes with what the frame shows, each sent back as it is', async () => {
    expect(await find('a/shop', 'nothing to press', true)).toMatchObject({ ok: false, code: 'missing' })
    const r = await run('a/shop', `const r = e.find(doc, 'Checkout'); return { r, back: r.options.map((o) => e.find(doc, o.nth ? { name: o.name, nth: o.nth } : o.name).ok) }`)
    expect(r.r.options.map((o: any) => o.name)).toEqual(expect.arrayContaining(['price', 'far', 'Pricing', 'Buy', 'Close']))
    expect(new Set(r.back)).toEqual(new Set([true]))
  })
  test('disabled is refused for hands only', async () => {
    expect(await find('a/form', 'Pay', true)).toMatchObject({ ok: false, code: 'failed', message: '“Pay” is disabled' })
    expect(await find('a/form', 'Pay')).toMatchObject({ tag: 'BUTTON' })
  })
})

describe('the list, and what it never says', () => {
  test('parts first, then headings, buttons, links, fields; on screen or not; `find` narrows it', async () => {
    const l = await run<any[]>('a/shop', `return e.list(doc)`)
    expect(l.slice(0, 4).map((x) => x.name)).toEqual(['price', 'far', 'list', 'row'])
    expect(l[0]).toEqual({ name: 'price', by: 'part', role: 'p', text: '$29 a month', onScreen: true, seen: 'full', box: expect.objectContaining({ x: expect.any(Number) }) })
    expect(l[1]).toMatchObject({ name: 'far', role: 'button', onScreen: false, seen: 'out' })
    const roles = l.slice(4).map((x) => x.role)
    expect(roles.indexOf('heading')).toBeLessThan(roles.indexOf('button'))
    expect(roles.indexOf('button')).toBeLessThan(roles.indexOf('link'))
    expect(await run('a/shop', `return e.list(doc, 'only WORDS').map((x) => [x.by, x.text])`)).toEqual([['words', 'Only words here, nothing to press.']])
  })
  test('never what a field or an editable holds, nor a secret\'s words', async () => {
    const said = await run<string>('a/form', `
      const all = [e.list(doc), e.list(doc, 'private'), e.list(doc, 'hunter'), e.list(doc, 'Typed')]
      for (const n of ['no such thing', 'hunter2', 'a private note', 'Typed heading']) all.push(e.find(doc, n), e.find(doc, n, { hands: true }))
      return JSON.stringify(all)`)
    for (const secret of ['"hunter2"', 'private note",', 'ice"', '"Password"']) expect(said).not.toContain(secret)
    const l = await run<any[]>('a/form', `return e.list(doc)`)
    expect(l.find((x) => x.name === 'Notes')).toMatchObject({ role: 'field', text: '' })
    expect(l.filter((x) => x.name === '•••')).toHaveLength(1)   // the password: there, unnamed
    expect(l.some((x) => x.text.includes('Typed') || x.name.includes('Typed'))).toBe(false)
    for (const n of ['hunter2', 'a private note', 'Typed heading']) expect(await find('a/form', n)).toMatchObject({ ok: false, code: 'missing' })
    // an agent that already has the word may use it, and hears it masked
    expect(await find('a/form', 'Password', true)).toMatchObject({ tag: 'INPUT', name: '•••' })
  })
})

describe('what the person wrote, and what covers a field', () => {
  test('a name never comes from an editable, whoever points at it: listed, suggested, refused or found', async () => {
    const said = await run<string>('a/note', `
      const all = [e.list(doc), e.list(doc, 'merger'), e.list(doc, '90k'), e.list(doc, 'button')]
      for (const n of ['no such thing', 'x', 'y', 'Amount']) all.push(e.find(doc, n), e.find(doc, n, { hands: true }))
      return JSON.stringify(all, (k, v) => k === 'el' ? undefined : v)`)
    for (const s of ['Ada', 'merger"}', 'salary 90k"', '90k",', 'typed 42']) expect(said).not.toContain(s)
    expect(await find('a/note', 'call Ada about the merger')).toMatchObject({ ok: false, code: 'missing' })
  })
  test('a field under something takes no text', async () => {
    expect(await run('a/note', `return [await e.type(el('Below'), 'hi', {}, ctx()), el('Below').value]`)).toEqual([{ ok: false, code: 'failed', message: 'something covers “Below”' }, ''])
  })
})

describe('seen, and scrolled to', () => {
  test('an element far down the page, then one in a scroller of its own', async () => {
    expect(await run('a/shop', `const far = el('far'); const was = e.seen(far); const r = await e.scroll(doc, { to: far }, ctx()); return [was, r.ok, e.seen(far)]`)).toEqual([false, true, true])
    const row = await run('a/shop', `
      await e.scroll(doc, { to: 'top' }, ctx())
      const row = el('row'); const was = e.seen(row)
      const r = await e.scroll(doc, { to: row }, ctx(false))   // smooth: back only at rest
      const at = () => [doc.scrollingElement.scrollTop, el('list').scrollTop].join()
      const then = at(); await new Promise((r) => setTimeout(r, 300))
      const b = row.getBoundingClientRect(), l = el('list').getBoundingClientRect()
      return { was, ok: r.ok, now: e.seen(row), rested: then === at(), mid: Math.abs((b.top + b.bottom) / 2 - (l.top + l.bottom) / 2), shell: [scrollY, document.querySelector('.sh-canvas').scrollTop, document.querySelector('.sh-app').scrollTop] }`)
    expect(row).toMatchObject({ was: false, ok: true, now: true, rested: true, shell: [0, 0, 0] })   // and the shell stayed put
    expect(row.mid).toBeLessThan(2)
  })
  test('by screens, in the page or in what holds an element; to the ends', async () => {
    expect(await run('a/shop', `
      const page = doc.scrollingElement, list = el('list'); list.scrollTop = 0
      await e.scroll(doc, { to: 'top' }, ctx()); await e.scroll(doc, { by: 0.5 }, ctx())
      const half = page.scrollTop / page.clientHeight
      await e.scroll(doc, { by: 1, in: el('row') }, ctx())
      const inner = list.scrollTop / list.clientHeight
      await e.scroll(doc, { to: 'bottom' }, ctx())
      return [half, inner, page.scrollHeight - page.clientHeight - page.scrollTop < 1]`)).toEqual([0.5, 1, true])
  })
  test('a command that ends stops a smooth scroll where it is', async () => {
    const r = await run('a/shop', `
      await e.scroll(doc, { to: 'top' }, ctx())
      const c = ctx(false), p = e.scroll(doc, { to: 'bottom' }, c)
      setTimeout(c.end, 80)
      const a = await p, y = doc.scrollingElement.scrollTop
      await new Promise((r) => setTimeout(r, 400))
      return { ok: a.ok, moved: Math.abs(doc.scrollingElement.scrollTop - y), end: doc.scrollingElement.scrollHeight - doc.scrollingElement.clientHeight - y }`)
    expect(r.ok).toBe(false)
    expect(r.moved).toBeLessThan(2)
    expect(r.end).toBeGreaterThan(50)
  })
  test('an entrance is waited for, or skipped; an endless animation is not; an ended command answers false', async () => {
    const r = await run('a/enter', `
      const p = el('late'); for (const a of doc.getAnimations()) if (a.playState !== 'running') a.play()
      doc.getElementById('mv-sleep')?.remove()
      const again = () => { p.style.animation = 'none'; void p.offsetWidth; p.style.animation = 'in .4s .3s both' }
      again(); const t = performance.now(); const ok = await e.untilSeen(p, ctx(false)); const ms = performance.now() - t, o = win.getComputedStyle(p).opacity
      again(); const t2 = performance.now(); const still = await e.untilSeen(p, ctx(true)); const ms2 = performance.now() - t2, o2 = win.getComputedStyle(p).opacity
      const pulse = await e.untilSeen(el('pulse'), ctx(false))
      again(); const c = ctx(false); setTimeout(c.end, 50); const ended = await e.untilSeen(p, c)
      return { ok, ms, o, still, ms2, o2, pulse, ended }`)
    expect(r).toMatchObject({ ok: true, o: '1', still: true, o2: '1', pulse: true, ended: false })
    expect(r.ms).toBeGreaterThan(600)
    expect(r.ms2).toBeLessThan(400)
  })
  test('spec 48: a frame is still once its finite entrances are over - a staggered one whole, an endless pulse never waited for; capped, another showing, a deck not armed yet', async () => {
    const r = await run('a/enter', `
      doc.getElementById('mv-sleep')?.remove()
      for (const a of doc.getAnimations()) if (a.playState !== 'running') a.play()
      const again = () => { for (const [n, a] of [['late', 'in .4s .3s both'], ['later', 'in .3s .8s both']]) { const p = el(n); p.style.animation = 'none'; void p.offsetWidth; p.style.animation = a } }
      const o = (ms = 4000, same = () => true) => ({ by: Date.now() + ms, same })
      again(); let t = performance.now(); const still = await e.untilStill(doc, ctx(false), o()); const ms = performance.now() - t, op = win.getComputedStyle(el('later')).opacity
      again(); t = performance.now(); const now = await e.untilStill(doc, ctx(true), o()); const ms2 = performance.now() - t, op2 = win.getComputedStyle(el('later')).opacity
      again(); t = performance.now(); const capped = await e.untilStill(doc, ctx(false), o(300)); const ms3 = performance.now() - t
      const other = await e.untilStill(doc, ctx(false), o(4000, () => false))
      again(); const c = ctx(false); setTimeout(c.end, 50); const ended = await e.untilStill(doc, c, o())
      // a deck: its entrances start once its slide has arrived (data-sl-entered) - nothing to wait for is not still yet
      const root = doc.documentElement
      root.setAttribute('data-sl-play', '')
      const waiting = await e.untilStill(doc, ctx(true), o(300))
      setTimeout(() => root.setAttribute('data-sl-entered', ''), 100)
      const armed = await e.untilStill(doc, ctx(false), o())
      root.removeAttribute('data-sl-play'); root.removeAttribute('data-sl-entered')
      // motion none with no time left: still finished at once, never settled false
      again(); const late = await e.untilStill(doc, ctx(true), { by: Date.now() - 1, same: () => true }); const op3 = win.getComputedStyle(el('later')).opacity
      const pulsing = doc.getAnimations().some((a) => a.playState === 'running' && a.effect.getComputedTiming().endTime === Infinity)
      return { still, ms, op, now, ms2, op2, capped, ms3, other, ended, waiting, armed, late, op3, pulsing }`)
    expect(r).toMatchObject({ still: true, op: '1', now: true, op2: '1', capped: false, other: false, ended: false, waiting: false, armed: true, late: true, op3: '1', pulsing: true })
    expect(r.ms).toBeGreaterThan(1050)
    expect(r.ms).toBeLessThan(2500)
    expect(r.ms2).toBeLessThan(200)
    expect(r.ms3).toBeLessThan(600)
  })
  test('spec 48: a frame that comes late is past the deadline - not still, nothing finished; one that cannot be finished is left', async () => {
    const r = await run('a/enter', `
      doc.getElementById('mv-sleep')?.remove()
      const again = () => { for (const [n, a] of [['late', 'in .4s .3s both'], ['later', 'in .3s .8s both']]) { const p = el(n); p.style.animation = 'none'; void p.offsetWidth; p.style.animation = a } }
      const block = (ms, then = () => {}) => { then(); const t = performance.now(); while (performance.now() - t < ms); }
      const moving = () => doc.getAnimations().filter((a) => a.playState === 'running' && a.effect.getComputedTiming().endTime <= 5000).length
      for (const a of doc.getAnimations()) if (a.effect.getComputedTiming().endTime <= 5000) a.finish()
      // quiet, but the next frame comes after its 50 ms: false, never true
      let p = e.untilStill(doc, ctx(false), { by: Date.now() + 50, same: () => true }); block(150); const quiet = await p
      // a deck not armed yet, motion none: armed only after its deadline - false, and nothing finished
      const root = doc.documentElement
      again(); root.setAttribute('data-sl-play', '')
      p = e.untilStill(doc, ctx(true), { by: Date.now() + 50, same: () => true }); block(150, () => root.setAttribute('data-sl-entered', '')); const unarmed = await p, left = moving()
      root.removeAttribute('data-sl-play'); root.removeAttribute('data-sl-entered')
      // motion none, but the command's own deadline already passed on the first look: false, nothing finished
      again(); const pastCmd = await e.untilStill(doc, { ...ctx(true), by: Date.now() - 1 }, { by: Date.now() - 1, same: () => true }), leftCmd = moving()
      // ...and on the first look with the command's time left, though the settle budget is spent: finished
      const inCmd = await e.untilStill(doc, { ...ctx(true), by: Date.now() + 1000 }, { by: Date.now() - 1, same: () => true }), leftIn = moving()
      // each finish may take a while: none past the deadline - checked before every one
      again(); doc.body.animate([{ opacity: 0.99 }, { opacity: 1 }], 1000)
      const proto = win.Animation.prototype, real = proto.finish; let finished = 0
      proto.finish = function () { finished++; const t = performance.now(); while (performance.now() - t < 30); return real.call(this) }
      let slow
      try { slow = await e.untilStill(doc, { ...ctx(true), by: Date.now() + 50 }, { by: Date.now() - 1, same: () => true }) } finally { proto.finish = real }
      for (const a of doc.getAnimations()) if (a.effect.getComputedTiming().endTime <= 5000) a.finish()
      // a playback rate of 0 cannot be finished: the rest are
      again(); for (const a of el('late').getAnimations()) a.playbackRate = 0
      const zero = await e.untilStill(doc, ctx(true), { by: Date.now() + 1000, same: () => true }), op = win.getComputedStyle(el('later')).opacity
      for (const a of el('late').getAnimations()) a.cancel()
      return { quiet, unarmed, left, pastCmd, leftCmd, inCmd, leftIn, slow, finished, zero, op }`)
    expect(r).toMatchObject({ quiet: false, unarmed: false, pastCmd: false, inCmd: true, leftIn: 0, slow: false, finished: 2, zero: true, op: '1' })
    expect(r.leftCmd).toBeGreaterThan(0)
    expect(r.left).toBeGreaterThan(0)
  })
})

describe('spec 48 Part F: what the viewer sees', () => {
  test('the view: its size, where it is scrolled to, how tall the page is', async () => {
    expect(await run('a/pics', `doc.scrollingElement.scrollTo({ top: 500, behavior: 'instant' }); const v = e.view(doc); doc.scrollingElement.scrollTo({ top: 0, behavior: 'instant' })
      return [v.top, v.height === doc.scrollingElement.scrollHeight && v.height > 5000, v.w === doc.documentElement.clientWidth, v.h === win.innerHeight]`)).toEqual([500, true, true, true])
  })
  test('seen: whole at the very edge, part across it, out past it - with its box from the view\'s top left', async () => {
    const r = await run('a/pics', `doc.scrollingElement.scrollTo({ top: 0, behavior: 'instant' })
      const all = e.list(doc), at = (n) => all.find((x) => x.name === n)
      return { h: win.innerHeight, whole: at('whole'), cut: at('cut'), below: at('below') }`)
    expect(r.whole).toMatchObject({ seen: 'full', onScreen: true, box: { x: 300, y: r.h - 100, w: 50, h: 100 } })
    expect(r.cut).toMatchObject({ seen: 'part', onScreen: true, box: { y: r.h - 50 } })
    expect(r.below).toMatchObject({ seen: 'out', onScreen: false })
  })
  test('pictures are named: by alt, by caption, else figure n in document order; an icon is not one', async () => {
    const r = await run('a/pics', `return { list: e.list(doc).filter((x) => x.by === 'figure').map((x) => [x.name, x.role]), third: (() => { const f = e.find(doc, 'figure 3'); return f.ok && f.el.tagName.toLowerCase() })(), venue: e.find(doc, 'the venue').ok }`)
    expect(r).toEqual({ list: [['Wedding arch', 'img'], ['The venue', 'figure'], ['figure 3', 'svg'], ['figure 5', 'img'], ['figure 6', 'figure'], ['Ring', 'svg']], third: 'svg', venue: true })
  })
  test('a caption the person types in is never a name: not listed, not suggested', async () => {
    const said = await run<string>('a/pics', `return JSON.stringify([e.list(doc), e.list(doc, 'typed'), e.list(doc, 'plan'), e.find(doc, 'no such picture'), ((f) => (f.ok ? f.name : f))(e.find(doc, 'figure 6'))])`)
    expect(said).not.toContain('typed plan')
    expect(said).not.toContain('pasted secret')   // an image pasted into it names nothing either
  })
  test('a picture whose words an earlier rule has goes by its number: every name listed finds its own element', async () => {
    const r = await run('a/pics', `doc.scrollingElement.scrollTo({ top: 0, behavior: 'instant' })
      return e.list(doc).map((x) => { const f = e.find(doc, x.nth ? { name: x.name, nth: x.nth } : x.name); const b = f.ok && f.el.getBoundingClientRect()
        return [x.name, !!b && Math.round(b.left) === x.box.x && Math.round(b.top) === x.box.y && Math.round(b.width) === x.box.w] })`)
    expect(r.filter(([, own]: [string, boolean]) => !own)).toEqual([])
    // "Cake" is the heading's, "figure 4" a part's: the picture takes the next number no one has; an SVG keeps its own label
    expect(r.map(([n]: [string]) => n)).toEqual(expect.arrayContaining(['Cake', 'figure 4', 'figure 5', 'Ring']))
  })
  test('pictures are looked for only when asked: an exact name never walks them; a thousand list at once', async () => {
    const r = await run('a/pics', `
      const real = doc.querySelectorAll.bind(doc), asked = []
      doc.querySelectorAll = (q) => { asked.push(q); return real(q) }
      try {
        e.find(doc, 'whole'); const exact = asked.some((q) => q.includes('figure'))
        e.list(doc); const listed = asked.filter((q) => q.includes('figure')).length
        const box = doc.createElement('div'); box.id = 'many'
        for (let i = 0; i < 1000; i++) { const f = doc.createElement('figure'); f.style.cssText = 'margin:0;width:50px;height:50px'; f.innerHTML = '<svg width="50" height="50"></svg>'; box.append(f) }
        doc.body.append(box)
        const t = performance.now(); const n = e.list(doc).length; const ms = performance.now() - t
        box.remove()
        return { exact, listed, n, ms }
      } finally { doc.querySelectorAll = real }`)
    expect(r).toMatchObject({ exact: false, listed: 1 })
    expect(r.ms).toBeLessThan(1500)
  })
  test('scroll to with align: nearest moves least (none when all of it shows), center, top; a part taller than the view, its top', async () => {
    const r = await run('a/pics', `
      const page = doc.scrollingElement, h = win.innerHeight, at = (n) => el(n).getBoundingClientRect()
      const to = async (n, align, from) => { if (from !== undefined) page.scrollTo({ top: from, behavior: 'instant' }); await e.scroll(doc, { to: el(n), ...(align ? { align } : {}) }, ctx()); return page.scrollTop }
      const out = { h }
      await to('target', 'nearest', 0); out.below = Math.round(at('target').bottom)
      const was = page.scrollTop; out.still = (await to('target', 'nearest')) === was
      await to('target', 'nearest', 3000); out.above = Math.round(at('target').top)
      await to('target', undefined, 0); out.center = Math.round(at('target').top + 50)
      await to('target', 'top', 0); out.top = Math.round(at('target').top)
      await to('tall', 'nearest', 0); out.tall = Math.round(at('tall').top)
      // a part one pixel out is not whole, and nearest moves that pixel
      page.scrollTo({ top: 0, behavior: 'instant' }); out.edge = e.list(doc).find((x) => x.name === 'edge').seen
      out.edgeMove = await to('edge', 'nearest', 0)
      // a scroller cut by a box that clips it shows only that part: nearest and center put the part there
      const seenOf = (n) => e.list(doc).find((x) => x.name === n).seen
      page.scrollTo({ top: 0, behavior: 'instant' }); el('inner').scrollTop = 0
      await e.scroll(doc, { to: el('deep'), align: 'nearest' }, ctx()); out.deepNearest = seenOf('deep')
      el('inner').scrollTop = 0; page.scrollTo({ top: 0, behavior: 'instant' })
      await e.scroll(doc, { to: el('deep') }, ctx()); out.deepCenter = seenOf('deep')
      // nearest across: the 10 px it is over, not to its middle
      page.scrollTo({ top: 0, behavior: 'instant' }); el('strip').scrollLeft = 0
      await e.scroll(doc, { to: el('over'), align: 'nearest' }, ctx()); out.across = Math.round(el('strip').scrollLeft)
      // each way on its own: a strip out of view below, its part already in view across - no move across
      page.scrollTo({ top: 0, behavior: 'instant' }); el('low').scrollLeft = 0
      await e.scroll(doc, { to: el('low-item'), align: 'nearest' }, ctx()); out.lowAcross = el('low').scrollLeft; out.low = seenOf('low-item')
      // right to left: its range runs below 0
      page.scrollTo({ top: 0, behavior: 'instant' }); el('rtl').scrollLeft = 0
      await e.scroll(doc, { to: el('rtl-item'), align: 'nearest' }, ctx()); out.rtl = el('rtl').scrollLeft < 0; out.rtlSeen = seenOf('rtl-item')
      // a screen is what shows: the half-cut scroller moves by the 200 px that show; a scroller of 1 px travel is one
      page.scrollTo({ top: 0, behavior: 'instant' }); el('inner').scrollTop = 0
      await e.scroll(doc, { by: 1, in: el('inner') }, ctx()); out.byShown = Math.round(el('inner').scrollTop)
      await e.scroll(doc, { by: 1, in: el('pixel') }, ctx()); out.pixel = el('pixel').scrollTop
      return out`)
    expect(r).toMatchObject({ lowAcross: 0, low: 'full', rtl: true, rtlSeen: 'full', byShown: 200, pixel: 1 })
    expect(r).toMatchObject({ below: r.h, still: true, above: 0, center: Math.round(r.h / 2), top: Math.round(Math.min(64, r.h / 10)), tall: Math.round(Math.min(64, r.h / 10)),
      edge: 'part', edgeMove: 1, deepNearest: 'full', deepCenter: 'full', across: 10 })
  })
})

describe('click', () => {
  const click = (name: unknown) => run('a/form', `log(); const r = await e.click(el(${JSON.stringify(name)}), ctx()); await new Promise((r) => setTimeout(r, 50)); return { r, log: log(), at: win.location.pathname }`)
  test('the whole sequence, in order', async () => {
    expect((await click('Full')).log).toEqual(['enter', 'pd', 'md', 'pu', 'mu', 'click 1'])
  })
  test('a checkbox the design hides, by its words', async () => {
    expect(await click('Remember me')).toMatchObject({ r: { ok: true }, log: ['check true'] })
  })
  test('a press goes to the point it was given, or nowhere: never another point of the element', async () => {
    expect(await run('a/form', `log(); const b = el('Pay').getBoundingClientRect(); const at = e.pointOf(el('Full'), 'click'); const r = [await e.click(el('Full'), ctx(), { x: b.x + 2, y: b.y + 2 }), await e.click(el('Full'), ctx(), at)]; await new Promise((r) => setTimeout(r, 50)); return [r.map((x) => x.ok), log().includes('click 1')]`)).toEqual([[false, true], true])
  })
  test('covered, disabled, off screen: refused, and nothing ran', async () => {
    expect(await click('Under')).toMatchObject({ r: { ok: false, message: 'something covers “Under”' }, log: [] })
    expect(await click('Pay')).toMatchObject({ r: { ok: false, message: '“Pay” is disabled' } })
    expect(await click('Later')).toMatchObject({ r: { ok: false, message: '“Later” is disabled' } })
    expect(await run('a/shop', `await e.scroll(doc, { to: 'top' }, ctx()); log(); return [await e.click(el('far'), ctx()), log()]`)).toMatchObject([{ ok: false, message: expect.stringContaining('scroll to it first') }, []])
  })
  test('a link out of the canvas is refused; one the prototype routes itself is its own', async () => {
    const at = await run('a/form', `return win.location.pathname`)
    expect(await click('Elsewhere')).toMatchObject({ r: { ok: false, message: expect.stringContaining('leads out') }, at })
    expect(await click('Page')).toMatchObject({ r: { ok: false, message: expect.stringContaining('leads out') }, at })
    expect(await click('Routed')).toMatchObject({ r: { ok: true }, log: ['routed'], at })
  })
  test('an ended command clicks nothing', async () => {
    expect(await run('a/form', `log(); const c = ctx(); c.end(); const r = await e.click(el('Full'), c); return [r.ok, log()]`)).toEqual([false, []])
  })
})

describe('type', () => {
  const type = (name: string, text: string, enter = false) => run('a/form', `log(); const r = await e.type(el(${JSON.stringify(name)}), ${JSON.stringify(text)}, { enter: ${enter} }, ctx()); await new Promise((r) => setTimeout(r, 50)); return { r, log: log() }`)
  test('a controlled field takes it, replaced whole; Enter with no handler submits its form', async () => {
    expect((await type('Email', 'first')).r).toEqual({ ok: true })
    expect(await type('Email', 'a@b.co')).toEqual({ r: { ok: true }, log: [] })
    expect(await run('a/form', `return [el('echo').textContent, el('Email').value]`)).toEqual(['A@B.CO', 'a@b.co'])
    expect(await type('Email', 'c@d.co', true)).toEqual({ r: { ok: true }, log: ['submit c@d.co'] })
  })
  test('Enter a handler takes goes no further, though it never said so', async () => {
    expect(await type('Message', 'hello', true)).toEqual({ r: { ok: true }, log: ['said hello'] })
  })
  test('a form nothing handles would load another page: held, and said', async () => {
    const at = await run('a/form', `return win.location.href`)
    expect(await type('Lost', 'x', true)).toMatchObject({ r: { ok: false, message: 'the form leads out of the canvas' } })
    expect(await run('a/form', `return win.location.href`)).toBe(at)
  })
  test('an editable, over what it held', async () => {
    expect((await type('Story', 'Once')).r).toEqual({ ok: true })
    expect(await run('a/form', `return el('Story').textContent`)).toBe('Once')
  })
  test('read only, disabled, not a field, not a number: refused without a word of what is in it', async () => {
    expect((await type('Frozen', 'x')).r).toMatchObject({ ok: false, message: '“Frozen” is read only' })
    expect((await type('Off', 'x')).r).toMatchObject({ ok: false, message: '“Off” is disabled' })
    expect((await type('Join', 'x')).r).toMatchObject({ ok: false, message: '“Join” is not a text field' })
    expect((await type('Count', 'twelve')).r).toMatchObject({ ok: false, message: '“Count” does not take that text' })
  })
})
