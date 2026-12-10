import { afterEach, describe, expect, it } from 'vitest'
import { createServer } from 'node:http'
import { connect } from 'node:net'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createLook, decide, LOOK_LIMITS, NOT_RUNNING } from '../src/server/jam/permit.ts'
import { admits, NO_DNS, startProxy, type Isolation } from '../src/server/shot-proxy.ts'
import { htmlFrameFile, isolationFor } from '../src/server/shot.ts'

/**
 * Spec 46 Part 5 (D6), the parts without a browser: the look tool's bounds and answers (a fake shot API), the
 * permission it is given, and the isolation proxy's rule table. The browser test is look-isolated-browser.test.ts.
 */

const roots: string[] = []
afterEach(() => { for (const r of roots.splice(0)) rmSync(r, { recursive: true, force: true }) })
/** A canvas whose dev.json names this process (so it counts as running), with one picture on disk. */
const canvas = (running = true, png = Buffer.from('PNGBYTES')) => {
  const root = mkdtempSync(join(tmpdir(), 'mv-look-'))
  roots.push(root)
  mkdirSync(join(root, 'design', '.local', 'shots'), { recursive: true })
  if (running) writeFileSync(join(root, 'design', '.local', 'dev.json'), JSON.stringify({ port: 4999, token: 'tok', pid: process.pid }))
  writeFileSync(join(root, 'design', '.local', 'shots', 'a--b--light.isolated-1.png'), png)
  return root
}
type Call = { url: string; body: any; headers: Record<string, string> }
/** A shot API that answers every frame from `answer` (default: the one picture), after `wait` ms or never. */
const api = (calls: Call[], o: { wait?: number | 'never'; answer?: (f: string) => unknown; refused?: string[]; status?: number } = {}) =>
  (async (url: string, init: any) => {
    const body = JSON.parse(init.body)
    calls.push({ url, body, headers: init.headers })
    if (o.wait === 'never' || o.wait) await new Promise((resolve, reject) => {
      if (o.wait !== 'never') setTimeout(resolve, o.wait as number)
      init.signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'TimeoutError' })))
    })
    const results = body.frames.map((f: string) => o.answer?.(f) ?? { frame: f, ok: true, path: 'design/.local/shots/a--b--light.isolated-1.png', width: 390, height: 844 })
    return new Response(JSON.stringify({ results, refused: o.refused ?? [] }), { status: o.status ?? 200 })
  }) as unknown as typeof fetch

describe('the look tool (spec 46 Part 5)', () => {
  it('is allowed by the permission tool always, also with the owner\'s MCP servers off', () => {
    const root = canvas()
    expect(decide({ root, mcp: false, skills: false }, 'mcp__marver-jam__look', {}).behavior).toBe('allow')
    expect(decide({ root, mcp: false, skills: false }, 'mcp__other__look', {}).behavior).toBe('deny')
  })

  it('asks the shot API with the dev token, isolated, at scale 1, and answers each picture inline with its line', async () => {
    const root = canvas(), calls: Call[] = []
    const look = createLook(root, { fetch: api(calls, { refused: ['CONNECT www.google.com:443', 'GET example.com/x.png', 'CONNECT localhost:4999', 'CONNECT [::1]:4999', 'CONNECT 127.0.0.1:4998'] }) })
    const r = await look({ frames: ['a/b'], theme: 'dark' })
    expect(calls).toHaveLength(1)
    expect(calls[0].url).toBe('http://localhost:4999/__mv/api/shots')
    expect(calls[0].headers['x-mv-work']).toBe('tok')
    // its deadline goes with it: the canvas skips a look nobody waits for (Codex r1 P2)
    expect(calls[0].body).toEqual({ frames: ['a/b'], theme: 'dark', scale: 1, isolated: true, deadline: expect.any(Number) })
    // ... and a little before the call's own, so the pictures that are ready come back before the abort
    expect(calls[0].body.deadline).toBeGreaterThan(55_000); expect(calls[0].body.deadline).toBeLessThanOrEqual(58_000)
    expect(r.isError).toBeUndefined()
    expect(r.content[0]).toEqual({ type: 'text', text: expect.stringContaining('a/b: design/.local/shots/a--b--light.isolated-1.png (390x844)') })
    // what was refused is said - but the canvas's own live-update socket, which no picture needs, and Chrome's own start
    expect((r.content[0] as { text: string }).text).toContain('Refused while rendering (the picture lacks them): GET example.com/x.png, CONNECT 127.0.0.1:4998.')
    expect(r.content[1]).toEqual({ type: 'image', data: Buffer.from('PNGBYTES').toString('base64'), mimeType: 'image/png' })
  })

  it('bounds: 4 frames a call, 30 a run counted as each starts, one look at a time, a deadline, the inline size', async () => {
    const root = canvas(), calls: Call[] = []
    const look = createLook(root, { fetch: api(calls) })
    expect((await look({ frames: ['1', '2', '3', '4', '5'] })).content[0]).toMatchObject({ text: 'at most 4 frames per look' })
    expect(calls).toHaveLength(0)
    for (let i = 0; i < 7; i++) expect((await look({ frames: [`a${i}`, `b${i}`, `c${i}`, `d${i}`] })).isError).toBeUndefined()
    expect((await look({ frames: ['x', 'y', 'z'] })).content[0]).toMatchObject({ text: expect.stringContaining('28 frames - 30 is the most') })
    expect((await look({ frames: ['x', 'y'] })).isError).toBeUndefined()
    expect((await look({ frames: ['x'] })).content[0]).toMatchObject({ text: expect.stringContaining('30 is the most') })
    expect(LOOK_LIMITS).toMatchObject({ perCall: 4, perRun: 30, ms: 60_000, inline: 4 * 1024 * 1024 })

    // one at a time: looks asked at once each wait their turn and all come back, in the order asked - never "busy"
    // (a run's subagents spun on that answer); each is counted as it starts, so the one past the run's quota is refused
    const slow: Call[] = [], done: string[] = []
    const one = createLook(root, { fetch: api(slow, { wait: 200 }), limits: { perRun: 3 } })
    const asked = [['a/b'], ['a/c'], ['a/d'], ['a/e']].map((frames) => one({ frames }).then((r) => { done.push(frames[0]); return r }))
    const answers = await Promise.all(asked)
    for (const r of answers.slice(0, 3)) expect(r.isError).toBeUndefined()
    expect(answers[3].content[0]).toMatchObject({ text: expect.stringContaining('3 frames - 3 is the most') })
    expect(done).toEqual(['a/b', 'a/c', 'a/d', 'a/e'])
    expect(slow.map((c) => c.body.frames[0])).toEqual(['a/b', 'a/c', 'a/d'])

    // a look whose deadline passes while it waits its turn answers the timeout and renders nothing (here the one under
    // way is held by a canvas that answers late whatever the abort says)
    const held: string[] = []
    const q = createLook(root, { limits: { ms: 200 }, fetch: (async (url: string, init: any) => {
      const f = JSON.parse(init.body).frames[0]
      held.push(f)
      if (f === 'a/held') await new Promise((r) => setTimeout(r, 500))
      return api([])(url, init)
    }) as unknown as typeof fetch })
    const t1 = Date.now()
    const under = q({ frames: ['a/held'] }), waiting = q({ frames: ['a/b'] })
    expect((await waiting).content[0]).toMatchObject({ text: 'the look took more than 0 s - try fewer frames' })
    expect(Date.now() - t1).toBeLessThan(450)
    expect(held).toEqual(['a/held'])
    // asked now, it waits for the one still under way (not the one that gave up, already answered) - and gives up too
    const next = q({ frames: ['a/c'] })
    expect((await next).content[0]).toMatchObject({ text: 'the look took more than 0 s - try fewer frames' })
    expect((await under).isError).toBeUndefined()
    expect((await q({ frames: ['a/d'] })).isError).toBeUndefined()
    expect(held).toEqual(['a/held', 'a/d'])

    // its turn come past its deadline before the timer fired (the clock carried past it by synchronous work): never begun,
    // nothing counted - the next look still has the run's whole quota (Codex r4)
    const sync: string[] = []
    const z = createLook(root, { limits: { ms: 30, perRun: 2 }, fetch: (async (url: string, init: any) => {
      const f = JSON.parse(init.body).frames[0]
      sync.push(f)
      // the one ahead answers after a synchronous stretch past the waiter's deadline: its timer cannot fire meanwhile, and
      // the waiter's turn comes (microtasks) before it does
      if (f === 'a/b') for (const end = Date.now() + 60; Date.now() < end;) { /* busy */ }
      return api([])(url, init)
    }) as unknown as typeof fetch })
    const ahead = z({ frames: ['a/b'] }), behind = z({ frames: ['a/c'] })
    expect((await behind).content[0]).toMatchObject({ text: 'the look took more than 0 s - try fewer frames' })
    expect((await ahead).isError).toBeUndefined()
    expect(sync).toEqual(['a/b'])
    expect((await z({ frames: ['a/d'] })).isError).toBeUndefined()

    // the deadline holds the whole call (a shot lane busy with other work included); the next look may go
    const stuck = createLook(root, { fetch: api([], { wait: 'never' }), limits: { ms: 150 } })
    const t0 = Date.now()
    expect((await stuck({ frames: ['a/b'] })).content[0]).toMatchObject({ text: 'the look took more than 0 s - try fewer frames' })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect((await stuck({ frames: ['a/b'] })).content[0]).toMatchObject({ text: 'the look took more than 0 s - try fewer frames' })

    // a picture over the inline size: its path and size as text, no image
    const big = createLook(canvas(true, Buffer.alloc(2048)), { fetch: api([]), limits: { inline: 1024 } })
    const r = await big({ frames: ['a/b'] })
    expect(r.content).toHaveLength(1)
    expect(r.content[0]).toMatchObject({ type: 'text', text: expect.stringContaining('too big to show here') })
  })

  it('an unknown frame answers its error as text; bad arguments are refused before anything is asked', async () => {
    const root = canvas(), calls: Call[] = []
    const look = createLook(root, { fetch: api(calls, { answer: (f) => f === 'no/such' ? { frame: f, ok: false, error: 'unknown frame "no/such" - ids are in design/manifest.json' } : undefined }) })
    const r = await look({ frames: ['no/such', 'a/b'] })
    expect(r.content[0]).toEqual({ type: 'text', text: 'no/such: unknown frame "no/such" - ids are in design/manifest.json' })
    expect(r.content.map((c) => c.type)).toEqual(['text', 'text', 'image'])
    for (const bad of [{}, { frames: [] }, { frames: 'a/b' }, { frames: ['a/b', 'a/b'] }, { frames: ['a/b'], theme: 'sepia' }]) expect((await look(bad)).isError).toBe(true)
    expect(calls).toHaveLength(1)
  })

  it('an answer that is not JSON is said with its status; a picture gone before it is read is that frame\'s answer (Neon r1)', async () => {
    const root = canvas()
    const page = createLook(root, { fetch: (async () => new Response('<html>Bad Gateway</html>', { status: 502 })) as unknown as typeof fetch })
    expect((await page({ frames: ['a/b'] })).content).toEqual([{ type: 'text', text: 'the canvas could not look: HTTP 502' }])
    const gone = createLook(root, { fetch: api([], { answer: (f) => (f === 'a/gone' ? { frame: f, ok: true, path: 'design/.local/shots/none.png', width: 1, height: 1 } : undefined) }) })
    const r = await gone({ frames: ['a/gone', 'a/b'] })
    expect(r.content[0]).toEqual({ type: 'text', text: 'a/gone: the picture is gone (design/.local/shots/none.png)' })
    expect(r.content.map((c) => c.type)).toEqual(['text', 'text', 'image'])
  })

  it('with no dev server: "the canvas is not running", whether dev.json is missing or the port answers nothing', async () => {
    const off = createLook(canvas(false), { fetch: api([]) })
    expect((await off({ frames: ['a/b'] })).content).toEqual([{ type: 'text', text: NOT_RUNNING }])
    const refused = createLook(canvas(), { fetch: (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }) }) as unknown as typeof fetch })
    expect((await refused({ frames: ['a/b'] })).content).toEqual([{ type: 'text', text: NOT_RUNNING }])
  })
})

describe('the isolation proxy\'s rule table (spec 46 Part 5)', () => {
  const iso = (): Isolation => ({ origin: 'http://127.0.0.1:5173', pages: ['/__mv/frame/?id=app%2Fa&theme=light&export=1', '/design/scenes/a/page.html?theme=light&export=1'], drawings: ['sk/flow'], refused: [] })
  const ok = (url: string, dest: string, method = 'GET') => admits(iso(), { method, url, dest })

  it('passes the shot pages\' documents and render resources of the dev origin, exactly', () => {
    expect(ok('http://127.0.0.1:5173/__mv/frame/?id=app%2Fa&theme=light&export=1', 'document')).toBe(true)
    expect(ok('http://127.0.0.1:5173/design/scenes/a/page.html?theme=light&export=1', 'document')).toBe(true)
    for (const dest of ['script', 'style', 'image', 'font', 'worker']) expect(ok('http://127.0.0.1:5173/@fs/x/main.tsx', dest), dest).toBe(true)
    expect(ok('http://127.0.0.1:5173/@id/__x00__react', 'script')).toBe(true)
    expect(ok('http://127.0.0.1:5173/design/assets/a.png', 'image')).toBe(true)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fflow', 'empty')).toBe(true)
    expect(ok('http://127.0.0.1:5173/__mv/draw-assets/fonts/Excalifont/a.woff2', 'font')).toBe(true)
  })

  it('refuses another host, port or spelling of the origin, another method, and any page but the shot\'s', () => {
    expect(ok('http://localhost:5173/@fs/x/main.tsx', 'script')).toBe(false)
    expect(ok('http://127.0.0.1:5174/@fs/x/main.tsx', 'script')).toBe(false)
    expect(ok('https://127.0.0.1:5173/@fs/x/main.tsx', 'script')).toBe(false)
    expect(ok('http://user@127.0.0.1:5173/@fs/x/main.tsx', 'script')).toBe(false)
    expect(ok('http://example.com/x.png', 'image')).toBe(false)
    expect(ok('/@fs/x/main.tsx', 'script')).toBe(false)   // not a proxy request at all
    for (const m of ['POST', 'PUT', 'DELETE', 'HEAD', 'OPTIONS', 'CONNECT']) expect(ok('http://127.0.0.1:5173/design/assets/a.png', 'image', m), m).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/frame/?id=app%2Fb&theme=light&export=1', 'document')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/frame/?id=app%2Fa&theme=light&export=1', 'iframe')).toBe(false)
    expect(ok('http://127.0.0.1:5173/', 'document')).toBe(false)
  })

  it('refuses `/__` paths but the listed reads, and every destination a picture is not made of', () => {
    expect(ok('http://127.0.0.1:5173/__mv/api/comments', 'empty')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/api/comments', 'script')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__open-in-editor?file=a.tsx', 'image')).toBe(false)
    expect(ok('http://127.0.0.1:5173/%5F%5Fopen-in-editor?file=a.tsx', 'image')).toBe(false)
    expect(ok('http://127.0.0.1:5173//__mv/api/x', 'script')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__vite_ping', 'empty')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fother', 'empty')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fflow?describe=1', 'empty')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fflow?since=3', 'empty')).toBe(true)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fflow?since=3&describe=1', 'empty')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/api/draw/sk%2Fflow', 'script')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/draw-assets/fonts/a.woff2', 'empty')).toBe(false)
    for (const dest of ['document', 'iframe', 'frame', 'embed', 'object', 'empty', 'audio', 'video', 'sharedworker', 'serviceworker', 'manifest', ''])
      expect(ok('http://127.0.0.1:5173/api/data', dest), dest).toBe(false)
  })

  it('reads the origin as a URL does (IPv6 literal, case) and refuses the encoded spellings of a refused path', () => {
    const v6 = (url: string, dest = 'script') => admits({ ...iso(), origin: 'http://[::1]:5173' }, { method: 'GET', url, dest })
    expect(v6('http://[::1]:5173/@fs/x/main.tsx')).toBe(true)
    expect(v6('http://[0:0:0:0:0:0:0:1]:5173/@fs/x/main.tsx')).toBe(true)   // the same address, written out
    expect(v6('http://127.0.0.1:5173/@fs/x/main.tsx')).toBe(false)
    expect(v6('http://localhost:5173/@fs/x/main.tsx')).toBe(false)
    expect(v6('http://[::1]:5174/@fs/x/main.tsx')).toBe(false)
    expect(ok('HTTP://127.0.0.1:5173/@fs/x/main.tsx', 'script')).toBe(true)   // a scheme in capitals is the same scheme
    const named = (url: string) => admits({ ...iso(), origin: 'http://localhost:5173' }, { method: 'GET', url, dest: 'script' })
    expect(named('http://LOCALHOST:5173/@fs/x/main.tsx')).toBe(true)
    expect(named('http://localhost.:5173/@fs/x/main.tsx')).toBe(false)
    expect(named('http://127.0.0.1:5173/@fs/x/main.tsx')).toBe(false)
    for (const path of ['/%2e%2e/__mv/api/x', '/a/..%2f__mv/api/x', '/a/%2e%2e/__mv/api/x', '/%2F__mv/api/x', '/a/.%2e/__mv/api/x', '/x%00.js', '/%5c__mv/api/x', '/%E0%A4%A.js', '/__%6dv/api/x', '/a%2525b.js'])
      expect(ok(`http://127.0.0.1:5173${path}`, 'script'), path).toBe(false)
    // Neon r1: the four spellings that passed before
    expect(ok('http://127.0.0.1:5173/%2e/__open-in-editor?file=a.tsx', 'image')).toBe(false)
    expect(ok('http://127.0.0.1:5173/a/%2e%2e/__mv/api/comments', 'script')).toBe(false)
    expect(ok('http://127.0.0.1:5173/%255f%255fopen-in-editor?file=a.tsx', 'image')).toBe(false)
    expect(ok('http://127.0.0.1:5173/__mv/draw-assets/fonts/%2e%2e/%2e%2e/api/comments', 'font')).toBe(false)
  })

  it('never takes a `/__` route for a shot page\'s document, whatever the list holds; an HTML frame must be a real file of a frame folder', () => {
    // a manifest a run wrote, naming a dev route as an HTML frame's "file"
    const hostile = (page: string) => admits({ ...iso(), pages: [page] }, { method: 'GET', url: `http://127.0.0.1:5173${page}`, dest: 'document' })
    for (const page of ['/__mv/api/health?theme=light&export=1', '/__open-in-editor?file=a.tsx&theme=light&export=1', '/%5F%5Fmv/api/x?theme=light&export=1', '/__mv/frame/../api/x?theme=light'])
      expect(hostile(page), page).toBe(false)
    expect(hostile('/__mv/frame/?id=a%2Fb&theme=light&export=1')).toBe(true)
    expect(hostile('/__mv/draw/?id=a%2Fb&theme=light&export=1')).toBe(true)
    // the pages as isolationFor builds them: a name with a space or a `%` is that exact encoded URL, and passes
    expect(hostile('/design/scenes/a/my%20page.html?theme=light&export=1')).toBe(true)
    expect(hostile('/design/scenes/a/a%2520b.html?theme=light&export=1')).toBe(true)
    // Vite's inline module of an admitted document, at that document's exact path - a script, nothing else, never another page's
    const pct = { ...iso(), pages: ['/design/scenes/a/a%2520b.html?theme=light&export=1'] }
    const mod = (url: string, dest = 'script') => admits(pct, { method: 'GET', url: `http://127.0.0.1:5173${url}`, dest })
    expect(mod('/design/scenes/a/a%2520b.html?html-proxy&index=0.js')).toBe(true)
    expect(mod('/design/scenes/a/a%2520b.html?html-proxy&index=12.js')).toBe(true)
    for (const [url, dest] of [['/design/scenes/a/a%2520b.html?html-proxy&index=0.js', 'document'], ['/design/scenes/a/a%2520b.html?html-proxy&index=0.js', 'empty'], ['/design/scenes/a/a%2520b.html?html-proxy&direct&index=0.css', 'style'],
      ['/design/scenes/a/a%2520b.html?html-proxy&index=0.js&x=1', 'script'], ['/design/scenes/a/a%2520c.html?html-proxy&index=0.js', 'script'], ['/design/scenes/a/a%2520b.htm?html-proxy&index=0.js', 'script'],
      ['/design/scenes/a/a%2520b.html', 'script'], ['/__mv/api/health?html-proxy&index=0.js', 'script'], ['/design/scenes/a/%2e%2e/a%2520b.html?html-proxy&index=0.js', 'script']])
      expect(mod(url, dest), `${dest} ${url}`).toBe(false)
    expect(admits({ ...iso(), pages: ['/design/scenes/a/my%20page.html?theme=light&export=1'] }, { method: 'GET', url: 'http://127.0.0.1:5173/design/scenes/a/my%20page.html?theme=dark&export=1', dest: 'document' })).toBe(false)
    const root = mkdtempSync(join(tmpdir(), 'mv-look-html-'))
    roots.push(root)
    for (const d of ['design/scenes/a', 'design/scenes/sub', 'design/components', 'design/boards']) mkdirSync(join(root, d), { recursive: true })
    for (const f of ['design/scenes/a/page.html', 'design/scenes/a/my page.html', 'design/scenes/a/a%20b.html', 'design/components/card.html', 'design/boards/x.html', 'outside.html']) writeFileSync(join(root, f), '<h1>ok</h1>')
    symlinkSync(join(root, 'outside.html'), join(root, 'design', 'scenes', 'a', 'link.html'))
    // the filesystem decides: any name a file may hold, in a folder frames come from, once links are followed
    for (const [file, real] of [['design/scenes/a/page.html', 'design/scenes/a/page.html'], ['design/scenes/a/my page.html', 'design/scenes/a/my page.html'], ['design/scenes/a/a%20b.html', 'design/scenes/a/a%20b.html'],
      ['design/components/card.html', 'design/components/card.html'], ['design/scenes/sub/../a/page.html', 'design/scenes/a/page.html']])
      expect(htmlFrameFile(root, file), file).toBe(real)
    for (const file of ['__mv/api/health', '__open-in-editor?file=x.tsx', 'design/scenes/a/page.html?x=1', 'design/scenes/a/my%20page.html', 'design/scenes/../outside.html', 'outside.html', 'design/scenes/../../outside.html', 'design/scenes/a/link.html', 'design/scenes/a/none.html', 'design/boards/x.html', 'design/scenes/a'])
      expect(htmlFrameFile(root, file), file).toBe(null)
    const frames = [{ id: 'a/page', kind: 'html', file: 'design/scenes/a/page.html' }, { id: 'a/evil', kind: 'html', file: '__open-in-editor?file=x.tsx' }, { id: 'a/link', kind: 'html', file: 'design/scenes/a/link.html' },
      { id: 'a/my page', kind: 'html', file: 'design/scenes/a/my page.html' }, { id: 'a/a%20b', kind: 'html', file: 'design/scenes/a/a%20b.html' }, { id: 'card', kind: 'html', file: 'design/components/card.html' }, { id: 'a/hop', kind: 'html', file: 'design/scenes/sub/../a/page.html' }]
    expect(isolationFor(root, 'http://127.0.0.1:5173', frames, 'light', []).pages).toEqual(['/design/scenes/a/page.html?theme=light&export=1', '/design/scenes/a/my%20page.html?theme=light&export=1',
      '/design/scenes/a/a%2520b.html?theme=light&export=1', '/design/components/card.html?theme=light&export=1', '/design/scenes/a/page.html?theme=light&export=1'])
  })

  it('as a server: forwards what passes, refuses and records the rest, CONNECT included', async () => {
    const hits: string[] = []
    const dev = createServer((q, s) => {
      hits.push(`${q.method} ${q.url}`)
      if (q.url === '/hop.js') { s.writeHead(302, { location: '/__mv/api/comments' }); return s.end() }
      s.end('ok')
    })
    await new Promise<void>((r) => dev.listen(0, '127.0.0.1', () => r()))
    const port = (dev.address() as { port: number }).port
    const i: Isolation = { origin: `http://127.0.0.1:${port}`, pages: [], drawings: [], refused: [] }
    const p = await startProxy(i)
    const at = Number(/127\.0\.0\.1:(\d+)/.exec(p.flags[0])![1])
    expect(p.flags.slice(0, 4)).toEqual([`--proxy-server=127.0.0.1:${at}`, '--proxy-bypass-list=<-loopback>', '--force-webrtc-ip-handling-policy=disable_non_proxied_udp', NO_DNS])
    expect(NO_DNS).toBe('--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1')
    const raw = (text: string) => new Promise<string>((resolve) => {
      const c = connect(at, '127.0.0.1', () => c.write(text))
      let got = ''
      c.on('data', (d) => { got += d }); c.on('end', () => resolve(got)); c.on('error', () => resolve(got)); c.on('close', () => resolve(got))
    })
    expect(await raw(`GET http://127.0.0.1:${port}/a.js HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Dest: script\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 200[\s\S]*ok$/)
    expect(await raw(`GET http://127.0.0.1:${port}/a.js HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Dest: empty\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/)
    expect(await raw(`POST http://127.0.0.1:${port}/a.js HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Dest: script\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/)
    expect(await raw(`CONNECT 127.0.0.1:${port} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/)
    // a redirect is answered as it is; where it points is a new request, judged again
    expect(await raw(`GET http://127.0.0.1:${port}/hop.js HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Dest: script\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 302[\s\S]*location: \/__mv\/api\/comments/i)
    expect(await raw(`GET http://127.0.0.1:${port}/__mv/api/comments HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nSec-Fetch-Dest: script\r\nConnection: close\r\n\r\n`)).toMatch(/^HTTP\/1\.1 403/)
    expect(hits).toEqual(['GET /a.js', 'GET /hop.js'])
    expect(i.refused).toEqual([`GET 127.0.0.1:${port}/a.js`, `POST 127.0.0.1:${port}/a.js`, `CONNECT 127.0.0.1:${port}`, `GET 127.0.0.1:${port}/__mv/api/comments`])
    await p.close()
    dev.close()
  })
})
