import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Browser } from './browser.ts'

/**
 * The slides hard invariants (spec 09, slice 8), proven in a real browser
 * against a real published build - not against the constants that produced it.
 *
 * (1) A resting slide SLEEPS in place (spec 16): the pause style is installed in every
 *     slide's live document - Chart (SVG) and Video (poster-only) included - with
 *     nothing to compile (no backdrop-filter), and the chart really rendered.
 * (2) Deck order is the board's frozen reading order and stepping walks it.
 * (3) Slides mode survives a refresh via the hash (`slides=1`).
 * (4) The stage stamps the play contract (`data-sl-play`/`data-sl-entered`)
 *     so entrance presets and player mounts have their signal.
 * (5) A slide is any frame with `slide: true` - no wrapper needed: the opening slide is
 *     plain markup at a declared 16:10 stage, and the player (not the frame) scales the
 *     stage to the window, up as well as down. The others keep the optional <Slide>.
 */

const CLI = join(import.meta.dirname, '..', 'dist', 'cli.mjs')
const PORT = 4767
const base = `http://localhost:${PORT}`

let root = ''
let server: ChildProcess | null = null
let browser: Browser | null = null

// the opening slide is ordinary markup - no <Slide>, no marver classes - at the laptop stage
const plainSlide = `
export const meta = { title: 'The opening', slide: true, viewport: 'laptop' }
export default function F() {
  return (
    <main style={{ height: '100vh', margin: 0, display: 'grid', placeContent: 'center', background: '#101820', color: '#f4efe6' }}>
      <h1 style={{ viewTransitionName: 'headline', fontWeight: 400 }} data-animate="fade-up">The opening</h1>
      <p data-animate="fade" data-animate-delay="1">still at rest</p>
    </main>
  )
}
`

const chartSlide = `
import { Slide, Chart } from '@marver-design/marver/content'
export const meta = { title: 'Numbers', slide: true }
export default function F() {
  return (
    <Slide>
      <h1>Numbers</h1>
      <Chart h={360} option={{
        xAxis: { type: 'category', data: ['a', 'b', 'c'] },
        yAxis: { type: 'value' },
        series: [{ type: 'bar', data: [3, 7, 5] }],
      }} />
    </Slide>
  )
}
`

const videoSlide = `
import { Slide, Video } from '@marver-design/marver/content'
export const meta = { title: 'Motion', slide: true }
export default function F() {
  return (
    <Slide>
      <h1 style={{ viewTransitionName: 'headline' }} data-animate="fade-up">Motion</h1>
      <Video src="clip.mp4" poster="clip.png" />
    </Slide>
  )
}
`

// a talk that steps out into the product: slide 2 links to a design frame of another size, which links on to a second one
const talk = (n: number, body = '') => `
export const meta = { title: 'Talk ${n}', slide: true, viewport: 'laptop' }
export default () => <main style={{ height: '100vh', background: '#123' }}><h1>talk ${n}</h1>${body}</main>
`
const app = (name: string, to: string) => `
export const meta = { title: '${name}' }
export default () => <main style={{ height: '100vh', background: '#000', color: '#fff' }}><h1>${name}</h1><div id="card">a card, no button</div><button data-goto="${to}">on</button></main>
`

// 1x1 transparent PNG - the poster only needs to be a real decodable image
const PNG_1PX = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), 'mv-slidesbrowser-'))
  writeFileSync(join(root, 'package.json'), JSON.stringify({ name: 'slides-fixture', private: true, type: 'module' }))
  // fixture node_modules: every repo dep, PLUS the repo itself as the
  // published package name - the frames import '@marver-design/marver/content'
  const repoRoot = join(import.meta.dirname, '..')
  const repoNm = join(repoRoot, 'node_modules')
  const nm = join(root, 'node_modules')
  mkdirSync(nm)
  // .vite stays out: each fixture's dev server keeps its own dependency cache - a shared one is rewritten
  // by a parallel suite's server while this one's page loads a lazy engine (mermaid, echarts) from it
  for (const e of readdirSync(repoNm)) {
    if (e === '.bin' || e === '.vite' || e === '.vite-marver') continue
    symlinkSync(join(repoNm, e), join(nm, e))
  }
  mkdirSync(join(nm, '@marver-design'))
  symlinkSync(repoRoot, join(nm, '@marver-design', 'marver'))
  const deck = join(root, 'design', 'scenes', 'deck')
  mkdirSync(deck, { recursive: true })
  writeFileSync(join(deck, '01-open.tsx'), plainSlide)
  writeFileSync(join(deck, '02-chart.tsx'), chartSlide)
  writeFileSync(join(deck, '03-video.tsx'), videoSlide)
  for (const [f, src] of [['talk/01-hello', talk(1)], ['talk/02-demo', talk(2, '<button data-goto="app/home">See it</button>')], ['talk/03-next', talk(3, '<button data-goto="app/home">Again</button>')], ['app/home', app('home', 'app/detail')], ['app/detail', app('detail', 'talk/02-demo')]] as const) {
    mkdirSync(join(root, 'design', 'scenes', f.split('/')[0]), { recursive: true })
    writeFileSync(join(root, 'design', 'scenes', `${f}.tsx`), src)
  }
  const assets = join(root, 'design', 'assets')
  mkdirSync(assets, { recursive: true })
  writeFileSync(join(assets, 'clip.png'), PNG_1PX)
  writeFileSync(join(assets, 'clip.mp4'), Buffer.from('stub - never fetched at rest'))
  const boards = join(root, 'design', 'boards')
  mkdirSync(boards, { recursive: true })
  // reading order is (y, x): 02-chart sits on the second ROW, so it comes
  // last - the deck must follow the board, not the filenames
  const nodes = [
    { key: 'n1', frame: 'deck/01-open', x: 0, y: 0, w: 640, h: 360 },
    { key: 'n3', frame: 'deck/03-video', x: 700, y: 0, w: 640, h: 360 },
    { key: 'n2', frame: 'deck/02-chart', x: 0, y: 500, w: 640, h: 360 },
  ]
  writeFileSync(join(boards, 'show.json'), JSON.stringify({ version: 1, name: 'show', order: 1, nodes }))
  writeFileSync(join(boards, 'rest.json'), JSON.stringify({ version: 1, name: 'rest', order: 2, nodes }))
  writeFileSync(join(boards, 'trim.json'), JSON.stringify({ version: 1, name: 'trim', order: 3, nodes }))
  writeFileSync(join(boards, 'share.json'), JSON.stringify({ version: 1, name: 'share', order: 4, nodes }))
  const row = (...frames: string[]) => frames.map((frame, i) => ({ key: `t${i}`, frame, x: i * 700, y: 0, w: 640, h: 400 }))
  writeFileSync(join(boards, 'talk.json'), JSON.stringify({ version: 1, name: 'talk', order: 5, nodes: row('talk/01-hello', 'talk/02-demo', 'talk/03-next') }))
  // two slides that are alternatives for one place, and a design frame beside them in their group
  const vslide = (n: string, more = '') => `export const meta = { title: 'V ${n}', ${more} }\nexport default () => <main style={{ height: '100vh' }}><h1>v ${n}</h1></main>\n`
  for (const [f, src] of [['01-one', vslide('1', 'slide: true')], ['02-two', vslide('2', "slide: true, of: 'v/pair', variant: 'a'")], ['03-three', vslide('3', "slide: true, of: 'v/pair', variant: 'b'")],
    ['04-alt', vslide('alt', "of: 'v/pair', variant: 'c'")], ['05-five', vslide('5', 'slide: true')]] as const) {
    mkdirSync(join(root, 'design', 'scenes', 'v'), { recursive: true })
    writeFileSync(join(root, 'design', 'scenes', 'v', `${f}.tsx`), src)
  }
  writeFileSync(join(boards, 'vars.json'), JSON.stringify({ version: 1, name: 'vars', order: 8, nodes: row('v/01-one', 'v/02-two', 'v/03-three', 'v/04-alt', 'v/05-five') }))
  writeFileSync(join(boards, 'app.json'), JSON.stringify({ version: 1, name: 'app', order: 6, nodes: row('app/home', 'app/detail') }))
  writeFileSync(join(root, 'design', 'publish.json'), JSON.stringify({
    version: 2,
    boards: {
      show: { max: 'read', type: 'slides' },
      vars: { max: 'read', type: 'slides' },                    // lands in slides, FULL chrome (default)
      rest: { max: 'read', type: 'slides', open: 'canvas' },    // the board surface - the resting state
      trim: { max: 'read', type: 'slides', chrome: 'minimal' }, // the publish-time trim
      share: { max: 'read', type: 'slides', open: 'slides', lock: true },  // the deck-only share link
      talk: { max: 'read', type: 'slides' },                    // a deck that links out to the product's frames
      app: { max: 'read' },
    },
  }))
  // the 0.13.0 upgrade shape: a `slides` board whose frames are ordinary
  // (no slide: true) must FAIL the build with the fix in the message - never
  // publish an empty deck. Proven on a scratch frame, then removed.
  const plain = join(root, 'design', 'scenes', 'plain')
  mkdirSync(plain, { recursive: true })
  writeFileSync(join(plain, 'page.tsx'), `export const meta = { title: 'Page' }\nexport default () => <main><h1>a page</h1></main>\n`)
  writeFileSync(join(boards, 'legacy.json'), JSON.stringify({ version: 1, name: 'legacy', order: 9, nodes: [{ key: 'p1', frame: 'plain/page', x: 0, y: 0, w: 640, h: 360 }] }))
  const withLegacy = JSON.parse(readFileSync(join(root, 'design', 'publish.json'), 'utf8'))
  withLegacy.boards.legacy = { max: 'read', type: 'slides' }
  writeFileSync(join(root, 'design', 'publish.json'), JSON.stringify(withLegacy))
  let failed = ''
  try { execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe' }) }
  catch (e: any) { failed = String(e.stderr ?? e.stdout ?? e.message) }
  if (!/none of its 1 frame\(s\) carry `slide: true`/.test(failed)) throw new Error(`legacy slides board must fail the build, got: ${failed.slice(0, 300)}`)
  delete withLegacy.boards.legacy
  writeFileSync(join(root, 'design', 'publish.json'), JSON.stringify(withLegacy))
  rmSync(join(boards, 'legacy.json')); rmSync(plain, { recursive: true, force: true })
  execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe' })
  server = spawn(process.execPath, [CLI, 'serve', '--port', String(PORT)], { cwd: root, stdio: 'pipe', env: { ...process.env, MARVER_DATA_DIR: '', MARVER_PASSWORD: '', MARVER_ID_ISSUER: '' } })
  await new Promise((r) => setTimeout(r, 800))
  browser = await Browser.launch()
}, 240_000)

afterAll(() => {
  browser?.close()
  try { server?.kill('SIGTERM') } catch { /* gone */ }
  rmSync(root, { recursive: true, force: true })
})

const skippable = (name: string, fn: () => Promise<void>, ms = 90_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)

// full chrome: the bottom-left walker carries the position ("1/3")
const POS = `document.querySelector('.sh-play-nav .pos')?.textContent`

const key = (k: string) => async (tab: string) => {
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', key: k, code: k === ' ' ? 'Space' : k }, tab)
  await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: k, code: k === ' ' ? 'Space' : k }, tab)
}

describe('slides in a real published browser', () => {
  skippable('every resting slide - chart and video included - SLEEPS in place, and the chart really rendered', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/rest`)
    await browser!.until(tab, `!!document.querySelector('.sh-panel')`)
    // at rest every frame is its own live document, asleep: the pause style is installed in each
    await browser!.until(tab, `[...document.querySelectorAll('iframe.sh-live')].filter((f) => f.contentDocument?.getElementById('mv-sleep')).length === 3`, 45_000)
    const audit = await browser!.eval(tab, `
      [...document.querySelectorAll('iframe.sh-live')].map((f) => {
        const d = f.contentDocument
        return { svgs: d.querySelectorAll('svg').length, slept: !!d.getElementById('mv-sleep'), textures: d.querySelectorAll('[data-mv-sleep]').length, video: d.body.textContent.includes('Motion') }
      })
    `)
    for (const a of audit) expect(a.slept).toBe(true)
    // the build compiled the published slides' glass (publish-bakes.ts): the video's glass play
    // button rests under its certified texture, the two slides without glass under the pause alone
    for (const a of audit) expect(a.textures, JSON.stringify(a)).toBe(a.video ? 1 : 0)   // 'Motion' is the video slide
    expect(audit.filter((a: { video: boolean }) => a.video)).toHaveLength(1)
    // the chart really rendered (as SVG) rather than silently not mounting
    expect(audit.some((a: { svgs: number }) => a.svgs > 0)).toBe(true)
    // the board JSON stores 640×360 on these nodes: the canvas honors it like
    // any frame (devices and resizing work on slides)
    const widths = await browser!.eval(tab, `[...document.querySelectorAll('.sh-node')].map((n) => n.offsetWidth)`)
    expect(widths).toEqual([640, 640, 640])
    // every slide document says it is one - wrapper or not - so Chart and Img size for a stage
    const marked = await browser!.eval(tab, `[...document.querySelectorAll('iframe.sh-live')].map((f) => f.contentDocument.documentElement.hasAttribute('data-mv-slide'))`)
    expect(marked).toEqual([true, true, true])
    // a slide never reflows: each document is its STAGE, scaled into the 640×360 node - the
    // 16:9 slides fill it, the 16:10 opening slide (1280×800) fits at .45 and is pillarboxed
    const docs = await browser!.eval(tab, `[...document.querySelectorAll('.sh-node')].map((n) => { const f = n.querySelector('iframe.sh-live'); return { doc: [f.contentDocument.documentElement.clientWidth, f.contentDocument.documentElement.clientHeight], share: Math.round(f.getBoundingClientRect().width / n.querySelector('.sh-node-body').getBoundingClientRect().width * 100) / 100 } })`)
    expect(docs).toEqual([{ doc: [1280, 800], share: 0.9 }, { doc: [1280, 720], share: 1 }, { doc: [1280, 720], share: 1 }])
  })

  skippable('a slides board lands in slides mode, steps the frozen (y,x) order, and the stage wears the play contract', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/show`)
    await browser!.until(tab, `!!document.querySelector('.sh-play-nav')`)
    expect(await browser!.eval(tab, `location.hash.includes('slides=1')`)).toBe(true)
    expect(await browser!.eval(tab, POS)).toBe('1/3')
    // the live stage carries the contract attributes the primitives react to
    await browser!.until(tab, `document.querySelector('.sh-play iframe')?.contentDocument?.documentElement?.hasAttribute('data-sl-play')`)
    await browser!.until(tab, `document.querySelector('.sh-play iframe')?.contentDocument?.documentElement?.hasAttribute('data-sl-entered')`)
    // one transform owner, on entry too: the morph-named h1 loses data-animate,
    // while the plain entrance <p> keeps it and lands fully visible
    const doc = `document.querySelector('.sh-play iframe').contentDocument`
    expect(await browser!.eval(tab, `${doc}.querySelector('h1').hasAttribute('data-animate')`)).toBe(false)
    await browser!.until(tab, `${doc}.defaultView.getComputedStyle(${doc}.querySelector('p[data-animate]')).opacity === '1'`)
    // frozen order is (y, x): 01-open → 03-video (same row) → 02-chart (row 2)
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${POS} === '2/3'`)
    expect(await browser!.eval(tab, `location.hash`)).toContain(encodeURIComponent('deck/03-video'))
    // the morphed headline arrived with data-animate stripped BEFORE the new
    // capture - it must be fully visible once the swap settles, never
    // transparent-then-popping (the codex P1: capture-timing regression)
    await browser!.until(tab, `document.querySelector('.sh-play iframe')?.contentDocument?.documentElement?.hasAttribute('data-sl-entered')`)
    expect(await browser!.eval(tab, `${doc}.querySelector('h1').hasAttribute('data-animate')`)).toBe(false)
    await browser!.until(tab, `${doc}.defaultView.getComputedStyle(${doc}.querySelector('h1')).opacity === '1'`)
    await key(' ')(tab)
    await browser!.until(tab, `${POS} === '3/3'`)
    expect(await browser!.eval(tab, `location.hash`)).toContain(encodeURIComponent('deck/02-chart'))
    // no wrap: the deck ends, it does not loop
    await key('ArrowRight')(tab)
    await new Promise((r) => setTimeout(r, 300))
    expect(await browser!.eval(tab, POS)).toBe('3/3')
  })

  skippable('a slide that links to a design frame: no error, the frame is the visitor\'s to click, and the arrows keep the place in the deck', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    const doc = `document.querySelector('.sh-play iframe').contentDocument`
    const heading = `${doc}?.querySelector('h1')?.textContent`
    const toasts = () => browser!.eval(tab, `[...document.querySelectorAll('.sh-toast')].map((t) => t.textContent).join(' | ')`)
    /** a real press in the middle of an element of the stage */
    const click = async (sel: string) => {
      const p = await browser!.eval(tab, `(() => { const f = document.querySelector('.sh-play iframe'), b = f.getBoundingClientRect(), r = ${doc}.querySelector('${sel}').getBoundingClientRect(), k = b.width / f.clientWidth; return { x: b.left + (r.left + Math.min(r.width, 60) / 2) * k, y: b.top + (r.top + r.height / 2) * k } })()`)
      for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, ...p, button: 'left', clickCount: 1 }, tab)
    }
    const settle = () => new Promise((r) => setTimeout(r, 700))
    await browser!.go(tab, `${base}/#/b/talk`)
    await browser!.until(tab, `${heading} === 'talk 1'`)
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${heading} === 'talk 2'`)
    await settle()
    // the shell gives the stage the new frame's size while the swap animates. On a busy page that lands after the browser
    // took its first picture, and the browser drops the transition: here, always at that moment
    await browser!.eval(tab, `(() => { const f = document.querySelector('.sh-play iframe'), d = f.contentDocument, start = d.startViewTransition.bind(d)
      window.__said = []; addEventListener('message', (e) => { if (e.data?.type === 'sh:stage-error') window.__said.push(e.data.message) })
      d.startViewTransition = (cb) => start(() => { f.style.height = '700px'; return cb() }); return 1 })()`)
    await click('button')
    await browser!.until(tab, `${heading} === 'home'`)
    await settle()
    // nobody hears of it: the frame is there, only its animation is not
    expect(await browser!.eval(tab, 'window.__said')).toEqual([])
    expect(await toasts()).toBe('')
    expect(await browser!.eval(tab, POS)).toBe('2/3')
    // a press on the product is the product's: it never moves the deck
    await click('#card'); await settle()
    expect(await browser!.eval(tab, heading)).toBe('home')
    // nor does Space; its own links still work
    await key(' ')(tab); await settle()
    expect(await browser!.eval(tab, heading)).toBe('home')
    await click('button')
    await browser!.until(tab, `${heading} === 'detail'`)
    await settle()
    // the address knows the slide it was left from: the browser's Back and a refresh keep the frame and the place
    await browser!.eval(tab, 'history.back(), 1')
    await browser!.until(tab, `${heading} === 'home'`)
    expect(await browser!.eval(tab, POS)).toBe('2/3')
    await browser!.eval(tab, 'location.reload(), 1')
    await settle()
    await browser!.until(tab, `${heading} === 'home' && ${POS} === '2/3'`)
    // back to the slide it left from; from there the deck goes on
    await key('ArrowLeft')(tab)
    await browser!.until(tab, `${heading} === 'talk 2'`)
    await settle()
    await click('button')
    await browser!.until(tab, `${heading} === 'home'`)
    await settle()
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${heading} === 'talk 3'`)
    expect(await browser!.eval(tab, POS)).toBe('3/3')
    // left from the last slide, there is no next one: → stays, ← is the last slide
    await settle()
    await click('button')
    await browser!.until(tab, `${heading} === 'home'`)
    await key('ArrowRight')(tab); await settle()
    expect(await browser!.eval(tab, heading)).toBe('home')
    expect(await browser!.eval(tab, POS)).toBe('3/3')
    await key('ArrowLeft')(tab)
    await browser!.until(tab, `${heading} === 'talk 3'`)
  })

  skippable('the place off the deck: Back over a frame met twice, a variant through a refresh, the one of two slides left', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    const doc = `document.querySelector('.sh-play iframe').contentDocument`
    const at = (h: string, pos: string) => browser!.until(tab, `${doc}?.querySelector('h1')?.textContent === '${h}' && ${POS} === '${pos}'`)
    const press = (sel: string) => browser!.eval(tab, `${doc}.querySelector('${sel}').click(), 1`)
    const settle = () => new Promise((r) => setTimeout(r, 500))
    // slide 2 -> the design frame, then slide 3 -> the same frame; two entries back is the frame as left from slide 2
    await browser!.go(tab, `${base}/#/p/talk?at=talk%2F02-demo&slides=1`)
    await at('talk 2', '2/3')
    await press('button'); await at('home', '2/3'); await settle()
    await key('ArrowRight')(tab); await at('talk 3', '3/3'); await settle()
    await press('button'); await at('home', '3/3'); await settle()
    await browser!.eval(tab, 'history.go(-2), 1')
    await at('home', '2/3'); await settle()
    await key('ArrowLeft')(tab); await at('talk 2', '2/3')
    // a variant of slide 3 that is no slide: its place is 3, through a refresh too; → the slide after, ← the one before
    await browser!.go(tab, `${base}/#/p/vars?at=v%2F03-three&slides=1`)
    await at('v 3', '3/4'); await settle()
    await key(']')(tab); await at('v alt', '3/4'); await settle()
    expect(await browser!.eval(tab, 'location.hash')).toContain('from=v%2F03-three')
    await browser!.eval(tab, 'location.reload(), 1'); await settle()
    await at('v alt', '3/4')
    await key('ArrowLeft')(tab); await at('v 2', '2/4'); await settle()
    await browser!.go(tab, `${base}/#/p/vars?at=v%2F04-alt&from=v%2F03-three&slides=1`)
    await at('v alt', '3/4')
    await key('ArrowRight')(tab); await at('v 5', '4/4')
  })

  skippable('back/forward walks the deck in place, and crossing canvas↔slides re-enters the mode', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    // P on a canvas-landing slides board plays it AS slides - the deck is what
    // the board is; `open: canvas` only says where viewers arrive
    await browser!.go(tab, `${base}/#/b/rest`)
    await browser!.until(tab, `!!document.querySelector('.sh-panel')`)
    await key('p')(tab)
    await browser!.until(tab, `!!document.querySelector('.sh-play-nav')`)
    expect(await browser!.eval(tab, `location.hash.includes('slides=1')`)).toBe(true)
    // same-mode back: the MOUNTED stage walks (no remount, position restored)
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${POS} === '2/3'`)
    await browser!.eval(tab, `history.back()`)
    await browser!.until(tab, `${POS} === '1/3'`)
    // cross-mode back: the canvas surface returns; forward re-enters slides
    await browser!.eval(tab, `history.back()`)
    await browser!.until(tab, `!!document.querySelector('.sh-panel') && !document.querySelector('.sh-play')`)
    await browser!.eval(tab, `history.forward()`)
    await browser!.until(tab, `${POS} === '1/3'`)
  })

  skippable('slides wears the FULL prototype chrome: toolbars + walker, no duplicate strip', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/show`)
    await browser!.until(tab, `!!document.querySelector('.sh-play-nav')`)
    // the classic top-right pill (device+theme pickers, .sh-theme wraps both)
    // AND the classic bottom-left walker - slides use the actual play UI;
    // the strip belongs to the minimal trim, the brand pill to the share
    expect(await browser!.eval(tab, `document.querySelectorAll('.sh-play-pill .sh-theme').length`)).toBe(2)
    expect(await browser!.eval(tab, `!!document.querySelector('a[aria-label="Open in app"]')`)).toBe(true)
    expect(await browser!.eval(tab, `!!document.querySelector('.sh-slides-strip')`)).toBe(false)
    expect(await browser!.eval(tab, `!!document.querySelector('.sh-play-brand')`)).toBe(false)  // toolbars name the place
    // the brand pill belongs to the LOCKED deck-only share, where no canvas door exists
    const share = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(share, `${base}/#/b/share`)
    await browser!.until(share, `!!document.querySelector('.sh-play-nav')`)
    expect(await browser!.eval(share, `!!document.querySelector('.sh-play-brand')`)).toBe(true)
    // THE FIT, in the player: the slide device is the slide's OWN stage (the opening slide
    // declares laptop, 1280×800), scaled UP to the 1600×1000 window - the frame never scales
    const ifr = `document.querySelector('.sh-play .dev iframe')`
    await browser!.until(tab, `!!${ifr}`)
    expect(await browser!.eval(tab, `[${ifr}.clientWidth, ${ifr}.clientHeight]`)).toEqual([1280, 800])
    const scaledUp = await browser!.eval(tab, `${ifr}.getBoundingClientRect().height`)
    expect(scaledUp).toBeGreaterThan(900)            // (1000 - 88) / 800 = 1.14 → 912px tall
    expect(scaledUp).toBeLessThanOrEqual(912)
    // the next slide carries no viewport: the 1280×720 default stage
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${ifr}.clientHeight === 720`)
    expect(await browser!.eval(tab, `${ifr}.getBoundingClientRect().width`)).toBeGreaterThan(1500)   // (1600 - 48) / 1280 = 1.21
    await key('ArrowLeft')(tab)
    // D flips the theme live (the hash follows), digit 5 = fill window
    await key('d')(tab)
    await browser!.until(tab, `location.hash.includes('theme=dark')`)
    await browser!.send('Input.dispatchKeyEvent', { type: 'keyDown', key: '5', code: 'Digit5' }, tab)
    await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: '5', code: 'Digit5' }, tab)
    await browser!.until(tab, `location.hash.includes('device=fill')`)
    const w = await browser!.eval(tab, `document.querySelector('.sh-play .dev iframe')?.getBoundingClientRect().width`)
    expect(w).toBe(1600)
    // fill fits the same stage edge to edge - no chrome margin, never a reflow
    expect(await browser!.eval(tab, `[${ifr}.clientWidth, ${ifr}.clientHeight, Math.round(${ifr}.getBoundingClientRect().height)]`)).toEqual([1280, 800, 1000])
  })

  skippable('a slide met outside the deck is still its stage: focus with a phone device fits the fixed stage', async () => {
    const tab = await browser!.tab({ width: 1200, height: 900 })
    await browser!.go(tab, `${base}/#/f/deck/01-open?device=mobile`)
    const ifr = `document.querySelector('.sh-play .dev iframe')`
    await browser!.until(tab, `!!${ifr}?.contentDocument?.querySelector('h1')`, 30_000)
    // never the 390×844 device: the plain opening slide's 1280×800 stage, scaled into the window
    expect(await browser!.eval(tab, `[${ifr}.clientWidth, ${ifr}.clientHeight]`)).toEqual([1280, 800])
    expect(await browser!.eval(tab, `Math.round(${ifr}.getBoundingClientRect().width)`)).toBe(1104)   // (1200 - 96) / 1280
    // and the slide document's baseline holds with no wrapper and no theme reset
    expect(await browser!.eval(tab, `${ifr}.contentWindow.getComputedStyle(${ifr}.contentDocument.body).marginTop`)).toBe('0px')
  })

  skippable('chrome: "minimal" trims to the strip + comments; the default board is its control', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/trim`)
    await browser!.until(tab, `!!document.querySelector('.sh-slides-strip')`)
    expect(await browser!.eval(tab, `!!document.querySelector('.sh-play-pill .sh-theme')`)).toBe(false)
    expect(await browser!.eval(tab, `!!document.querySelector('.sh-play-nav')`)).toBe(false)
    expect(await browser!.eval(tab, `!!document.querySelector('a[aria-label="Open in app"]')`)).toBe(false)
    expect(await browser!.eval(tab, `!!document.querySelector('.sh-play-brand')`)).toBe(false)
  })

  skippable('a board locked to its deck keeps it, whatever a link asks: its bare address, its other mode, from its own stage or another board', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/share`)
    await browser!.until(tab, `!!document.querySelector('.sh-play iframe')?.contentDocument?.querySelector('h1')`)
    const watch = `(() => { window.seen = new Set(); const f = () => { window.seen.add(document.title + (document.querySelector('.sh-play') ? ' · play' : ' · canvas')); requestAnimationFrame(f) }; f(); return 1 })()`
    await browser!.eval(tab, watch)
    await browser!.eval(tab, `(location.hash = '#/b/share', 1)`)
    await browser!.until(tab, `location.hash.startsWith('#/p/share')`)
    await browser!.eval(tab, `(location.hash = '#/p/share?at=deck%2F03-video', 1)`)
    await browser!.until(tab, `${POS} === '2/3' && location.hash.includes('slides=1')`)
    expect((await browser!.eval(tab, `[...window.seen]`)).filter((v: string) => v.includes('canvas'))).toEqual([])
    // out to a board that has its canvas, and back in by the bare address: never through the locked one's own
    await browser!.eval(tab, `(location.hash = '#/b/rest', 1)`)
    await browser!.until(tab, `!document.querySelector('.sh-play') && !!document.querySelector('.sh-panel')`)
    await browser!.eval(tab, `(location.hash = '#/b/share', 1)`)
    await browser!.until(tab, `location.hash.startsWith('#/p/share')`)
    const seen = await browser!.eval(tab, `[...window.seen]`) as string[]
    expect(seen.filter((v) => /share/i.test(v) && v.includes('canvas'))).toEqual([])
    expect(seen.some((v) => /rest/i.test(v) && v.includes('canvas'))).toBe(true)
  })

  skippable('slides mode survives a refresh mid-deck via the hash', async () => {
    const tab = await browser!.tab({ width: 1600, height: 1000 })
    await browser!.go(tab, `${base}/#/b/show`)
    await browser!.until(tab, `!!document.querySelector('.sh-play-nav')`)
    await key('ArrowRight')(tab)
    await browser!.until(tab, `${POS} === '2/3'`)
    const href = await browser!.eval(tab, `location.href`)
    await browser!.go(tab, href)
    await browser!.until(tab, `${POS} === '2/3'`)
    expect(await browser!.eval(tab, `location.hash.includes('slides=1')`)).toBe(true)
  })
})

describe('a canvas published as one locked deck: its own shell', () => {
  skippable('a slide that links to a design frame keeps the place, and browser back walks the talk', async () => {
    const nodes = ['talk/01-hello', 'talk/02-demo', 'talk/03-next', 'app/home', 'app/detail'].map((frame, i) => ({ key: `k${i}`, frame, x: i * 700, y: 0, w: 640, h: 400 }))
    writeFileSync(join(root, 'design', 'boards', 'only.json'), JSON.stringify({ version: 1, name: 'only', order: 7, nodes }))
    writeFileSync(join(root, 'design', 'publish.json'), JSON.stringify({ version: 2, boards: { only: { max: 'read', type: 'slides', open: 'slides', lock: true } } }))
    execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe' })
    const port = PORT + 1
    const served = spawn(process.execPath, [CLI, 'serve', '--port', String(port)], { cwd: root, stdio: 'pipe', env: { ...process.env, MARVER_DATA_DIR: '', MARVER_PASSWORD: '', MARVER_ID_ISSUER: '' } })
    try {
      await new Promise((r) => setTimeout(r, 800))
      const tab = await browser!.tab({ width: 1600, height: 1000 })
      const doc = `document.querySelector('.sh-play iframe').contentDocument`
      const at = (h: string, pos: string) => browser!.until(tab, `${doc}?.querySelector('h1')?.textContent === '${h}' && ${POS} === '${pos}'`)
      await browser!.go(tab, `http://localhost:${port}/`)
      await at('talk 1', '1/3')
      await key('ArrowRight')(tab)
      await at('talk 2', '2/3')
      await browser!.eval(tab, `${doc}.querySelector('button').click()`)
      await at('home', '2/3')
      await browser!.eval(tab, 'history.back(), 1')
      await at('talk 2', '2/3')
      await browser!.eval(tab, 'history.back(), 1')
      await at('talk 1', '1/3')
      await browser!.eval(tab, 'history.go(2), 1')
      await at('home', '2/3')
      await browser!.eval(tab, 'location.reload(), 1')
      await new Promise((r) => setTimeout(r, 500))
      await at('home', '2/3')
    } finally { served.kill() }
  }, 120_000)
})
