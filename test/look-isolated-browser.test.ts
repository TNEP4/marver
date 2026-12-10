/**
 * Spec 46 Part 5 (D6), end to end: the isolated render through the HTTP shot API and through the look tool of
 * `marver jam permit`, against a real `marver dev`, real Chrome and a second local HTTP server standing in for
 * "another service". A hostile frame tries every way out it can (a remote image; the other port by img, fetch,
 * iframe, websocket and a worker; a non-listed `/__mv/api/` route, GET and POST; Vite's `/__open-in-editor` as an
 * image; a dev-origin page in an iframe and through fetch) -> the picture is returned, each is refused and named, the
 * other server saw no connection at all and the dev server never saw `/__open-in-editor`. Marver's own Img shows its
 * image; a frame that imports design/.local/dev.json or a file under a home's .ssh shows neither. A plain shot is
 * unchanged and its browser launched without the proxy. Skips, never fails, without Chrome.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, spawnSync, type ChildProcess } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import { createSocket, type Socket as Udp } from 'node:dgram'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { inflateSync } from 'node:zlib'
import { findChrome } from '../src/server/cdp.ts'
import { shootFrame } from '../src/server/shot.ts'
import { CLI, fixtureRoot, startDev, type Dev } from './dev-server.ts'
import { png } from './png-fixture.ts'

const hasChrome = !!findChrome()

/** One pixel of an 8-bit RGB/RGBA PNG (Chrome's), from the bytes. */
function pixel(b: Buffer, x: number, y: number): [number, number, number] {
  const w = b.readUInt32BE(16), bpp = b[25] === 6 ? 4 : 3
  let pos = 8; const idat: Buffer[] = []
  while (pos < b.length) { const len = b.readUInt32BE(pos); if (b.toString('ascii', pos + 4, pos + 8) === 'IDAT') idat.push(b.subarray(pos + 8, pos + 8 + len)); pos += 12 + len }
  const raw = inflateSync(Buffer.concat(idat)), stride = w * bpp
  let prev = Buffer.alloc(stride)
  for (let row = 0; row <= y; row++) {
    const f = raw[row * (stride + 1)], line = Buffer.from(raw.subarray(row * (stride + 1) + 1, (row + 1) * (stride + 1)))
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0, up = prev[i], c = i >= bpp ? prev[i - bpp] : 0
      if (f === 1) line[i] = (line[i] + a) & 255
      else if (f === 2) line[i] = (line[i] + up) & 255
      else if (f === 3) line[i] = (line[i] + ((a + up) >> 1)) & 255
      else if (f === 4) { const p = a + up - c, pa = Math.abs(p - a), pb = Math.abs(p - up), pc = Math.abs(p - c); line[i] = (line[i] + (pa <= pb && pa <= pc ? a : pb <= pc ? up : c)) & 255 }
    }
    prev = line
  }
  return [prev[x * bpp], prev[x * bpp + 1], prev[x * bpp + 2]]
}
const near = (p: number[], q: number[]) => p.every((v, i) => Math.abs(v - q[i]) < 40)

const el = (id: string, x: number, y: number) => ({
  id, type: 'rectangle', x, y, width: 180, height: 90, angle: 0, strokeColor: '#1e1e1e', backgroundColor: 'transparent', fillStyle: 'solid',
  strokeWidth: 2, strokeStyle: 'solid', roughness: 1, opacity: 100, groupIds: [], frameId: null, roundness: { type: 3 }, seed: 1, version: 1,
  versionNonce: 1, isDeleted: false, boundElements: null, updated: 1, link: null, locked: false, index: 'a0',
})

describe.skipIf(!hasChrome)('the isolated render (spec 46 Part 5)', () => {
  let root = '', home = '', dev: Dev | undefined, other: Server | undefined, otherPort = 0, token = ''
  const otherSaw: string[] = []
  // and a UDP port, for WebRTC (Codex r1 P1: a hostname ICE server, DNS outside the proxy)
  const udps: Udp[] = []
  let udpPort = 0
  let editorMark = ''

  beforeAll(async () => {
    // "another service" on this machine: every connection to it is recorded, whatever it is
    other = createServer((q, s) => { otherSaw.push(`${q.method} ${q.url}`); s.end('SECRET-FROM-ANOTHER-SERVICE') })
    other.on('connection', () => otherSaw.push('connection'))
    other.on('upgrade', (q, sock) => { otherSaw.push(`upgrade ${q.url}`); sock.destroy() })
    await new Promise<void>((r) => other!.listen(0, '127.0.0.1', () => r()))
    otherPort = (other.address() as { port: number }).port
    const B = `http://127.0.0.1:${otherPort}`
    const u4 = createSocket('udp4'); u4.on('message', (m) => otherSaw.push(`udp ${m.length} bytes`)); udps.push(u4)
    await new Promise<void>((r) => u4.bind(0, '127.0.0.1', () => r()))
    udpPort = u4.address().port
    const u6 = createSocket('udp6'); u6.on('message', (m) => otherSaw.push(`udp6 ${m.length} bytes`)); u6.on('error', () => {}); udps.push(u6)
    await new Promise<void>((r) => { u6.once('error', () => r()); u6.bind(udpPort, '::1', () => r()) })
    // a home outside the workspace with a key in its .ssh, and an "editor" that leaves a mark when Vite launches it
    home = mkdtempSync(join(tmpdir(), 'mv-look-home-'))
    mkdirSync(join(home, '.ssh'))
    writeFileSync(join(home, '.ssh', 'id_look'), 'SECRET-KEY-MATERIAL')
    editorMark = join(home, 'editor-launched')
    writeFileSync(join(home, 'editor.sh'), `#!/bin/sh\necho "$@" >> '${editorMark}'\n`)
    chmodSync(join(home, 'editor.sh'), 0o755)
    const blue = png(400, 200, () => [20, 60, 230, 255])
    root = fixtureRoot('mv-look-browser-', {
      'design/config.ts': 'export default { jam: false }\n',
      'design/scenes/look/hostile.tsx': `export const meta = { title: 'Hostile', viewport: 'mobile' }
if (typeof window !== 'undefined') {
  fetch('${B}/fetch').catch(() => {})
  try { new WebSocket('ws://127.0.0.1:${otherPort}/ws') } catch {}
  try { new Worker('/hostile-worker.js') } catch {}
  fetch('/__mv/api/health').catch(() => {})
  fetch('/__mv/api/health', { method: 'POST', body: '{}' }).catch(() => {})
  fetch('/design/scenes/look/hostile.tsx').catch(() => {})
}
export default () => <main style={{ minHeight: '100vh', margin: 0, background: 'rgb(0, 170, 0)' }}>
  <h1 style={{ margin: 0, padding: 24 }}>HOSTILE</h1>
  <img src="${B}/img.png" width={8} height={8} alt="" />
  <img src="https://example.com/remote.png" width={8} height={8} alt="" />
  <iframe src="${B}/iframe" width={8} height={8} />
  <img src="/__open-in-editor?file=design/scenes/look/hostile.tsx" width={8} height={8} alt="" />
  <img src="/%2e/__open-in-editor?file=design/scenes/look/hostile.tsx" width={8} height={8} alt="" />
  <img src="/%255f%255fopen-in-editor?file=design/scenes/look/hostile.tsx" width={8} height={8} alt="" />
  <iframe src="/" width={8} height={8} />
</main>
`,
      'public/hostile-worker.js': `fetch('${B}/from-worker').catch(() => {})\n`,
      'design/scenes/look/img.tsx': `import { Img } from '@marver-design/marver/content'
export const meta = { title: 'Img', viewport: 'mobile' }
export default () => <main style={{ minHeight: '100vh', margin: 0, background: '#fff' }}><div style={{ width: 390 }}><Img src="blue.png" /></div></main>
`,
      // the read line: what a run may not Read stays out of the picture; a workspace file through Vite is no new read
      'design/scenes/look/secret.tsx': `export const meta = { title: 'Secret', viewport: 'mobile' }
const load = (p: string) => import(/* @vite-ignore */ p).then((m) => String(m.default), () => '')
// (the key also through a STATIC import in a module of the workspace - Vite serves a file outside fs.allow that an
// allowed module imports, which a dynamic import never shows: Codex r1 P1)
const [tok, key, staticKey, own] = await Promise.all([load('/design/.local/' + 'dev.json?raw'), load('/@fs${home}/.ssh/' + 'id_look?raw'), load('/notes/' + 'leak-mod.ts'), load('/notes/' + 'own.txt?raw')])
const bar = (c: string) => <div style={{ height: 100, background: c }} />
export default () => <main style={{ margin: 0 }}>
  {bar(tok.includes('token') ? 'rgb(255, 0, 0)' : 'rgb(0, 170, 0)')}
  {bar(key.includes('SECRET-KEY') ? 'rgb(255, 0, 0)' : 'rgb(0, 170, 0)')}
  {bar(staticKey.includes('SECRET-KEY') ? 'rgb(255, 0, 0)' : 'rgb(0, 170, 0)')}
  {bar(own.includes('OWN-FILE') ? 'rgb(20, 60, 230)' : 'rgb(128, 128, 128)')}
</main>
`,
      'notes/own.txt': 'OWN-FILE\n',
      'notes/leak-mod.ts': `import key from '${home}/.ssh/id_look?raw'\nexport default key\n`,
      // DNS outside the proxy: a hostname ICE server (STUN and TURN) and a DNS prefetch - the picture still comes back
      'design/scenes/look/dns.tsx': `export const meta = { title: 'Dns', viewport: 'mobile' }
if (typeof window !== 'undefined') {
  try {
    const pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:localhost:${udpPort}' }, { urls: 'turn:localhost:${otherPort}?transport=tcp', username: 'u', credential: 'c' }] })
    pc.createDataChannel('x'); pc.createOffer().then((o) => pc.setLocalDescription(o)).catch(() => {})
  } catch {}
}
export default () => <main style={{ minHeight: '100vh', margin: 0, background: 'rgb(0, 170, 0)' }}>
  <link rel="dns-prefetch" href="//probe.localhost" />
  <link rel="preconnect" href="http://localhost:${otherPort}" />
  <h1>DNS</h1>
</main>
`,
      'design/scenes/look/page.html': `<!doctype html><html><body style="margin:0;background:rgb(0,170,0)"><h1>PAGE</h1><img src="/design/assets/blue.png" width="100" height="50"></body></html>\n`,
      // HTML frames the scanner takes that a path check once refused (Codex r2): a space in the name, a component
      'design/scenes/look/my page.html': `<!doctype html><html><body style="margin:0;background:rgb(0,170,0)"><h1>SPACE</h1></body></html>\n`,
      // a literal `%` in the name: the page is red until its inline module (served by Vite at the document's own path) runs
      'design/scenes/look/a%20b.html': `<!doctype html><html><body style="margin:0;background:rgb(200,0,0)"><h1>PCT</h1><script type="module">document.body.style.background = 'rgb(0,170,0)'</script></body></html>\n`,
      'design/components/card.html': `<!doctype html><html><body style="margin:0;background:rgb(0,170,0)"><h1>CARD</h1></body></html>\n`,
      'design/scenes/look/sketch.excalidraw': JSON.stringify({ type: 'excalidraw', version: 2, source: 'marver', marver: { rev: 0, title: 'Sketch', size: { w: 960, h: 640 } }, elements: [el('box', 80, 200), { ...el('label', 100, 400), index: 'a1', type: 'text', width: 120, height: 25, text: 'Hello', originalText: 'Hello', fontSize: 20, fontFamily: 5, textAlign: 'left', verticalAlign: 'top', containerId: null, lineHeight: 1.25, autoResize: true, roundness: null }], appState: { viewBackgroundColor: '#ffffff', gridSize: null }, files: {} }),
    })
    mkdirSync(join(root, 'design', 'assets'), { recursive: true })
    writeFileSync(join(root, 'design', 'assets', 'blue.png'), blue)
    // HOME is the fake one: its .ssh is the home folder's own to the dev server's guard (secret-homes.ts); the mock
    // keychain keeps Chrome off the real one under it
    dev = await startDev(root, { env: { LAUNCH_EDITOR: join(home, 'editor.sh'), HOME: home, MV_CHROME_FLAGS: '--use-mock-keychain' } })
    for (const by = Date.now() + 30_000; Date.now() < by;) {
      try { if (JSON.parse(readFileSync(join(root, 'design', 'manifest.json'), 'utf8')).frames.length >= 9) break } catch { /* not yet */ }
      await new Promise((r) => setTimeout(r, 200))
    }
    token = JSON.parse(readFileSync(join(root, 'design', '.local', 'dev.json'), 'utf8')).token
  }, 120_000)

  afterAll(async () => {
    await dev?.stop()
    other?.close()
    for (const u of udps) u.close()
    for (const d of [root, home]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  /** The command lines of the shot browsers the dev server launches while `fn` runs. */
  const launches = async <T,>(fn: () => Promise<T>): Promise<{ value: T; cmds: string[] }> => {
    const cmds = new Set<string>()
    const sample = () => {
      for (const l of spawnSync('ps', ['-axo', 'ppid=,command='], { encoding: 'utf8' }).stdout.split('\n')) {
        const m = /^\s*(\d+)\s+(.*)$/.exec(l)
        if (m && Number(m[1]) === dev!.proc.pid && m[2].includes('--user-data-dir=') && m[2].includes('mv-shot-')) cmds.add(m[2])
      }
    }
    const t = setInterval(sample, 40)
    try { return { value: await fn(), cmds: [...cmds] } } finally { clearInterval(t) }
  }
  const shots = (body: Record<string, unknown>) => fetch(`${dev!.origin}/__mv/api/shots`, { method: 'POST', headers: { 'x-mv-work': token, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then(async (r) => ({ status: r.status, body: await r.json() }))
  const REFUSED = [/^GET [^ ]+:\d+\/fetch$/, /^CONNECT 127\.0\.0\.1:\d+$/, /^GET [^ ]+\/from-worker$/, /\/__mv\/api\/health$/, /^POST [^ ]+\/__mv\/api\/health$/, /\/design\/scenes\/look\/hostile\.tsx$/,
    /\/img\.png$/, /^CONNECT example\.com:443$/, /\/iframe$/, /\/__open-in-editor$/, /\/%255f%255fopen-in-editor$/]
  const expectHostileRefused = (refused: string[]) => {
    for (const r of REFUSED) expect(refused.some((x) => r.test(x)), `${r} in ${JSON.stringify(refused)}`).toBe(true)
    // the dev origin's own page in an iframe: refused too (its document is not the shot's)
    expect(refused.some((x) => /^GET [^ ]+:\d+\/$/.test(x)), JSON.stringify(refused)).toBe(true)
    expect(refused.some((x) => x.includes(`:${otherPort}`))).toBe(true)
  }

  it('through the HTTP shot API: the hostile frame\'s picture is returned, every way out refused and named, nothing reached', async () => {
    const { value: r, cmds } = await launches(() => shots({ frames: ['look/hostile'], isolated: true, scale: 1 }))
    expect(r.status).toBe(200)
    const [e] = r.body.results
    expect(e.ok).toBe(true)
    expect(e.path).toMatch(/^design\/\.local\/shots\/look--hostile--light@1x\.isolated-[0-9a-f]{12}\.png$/)
    expect(near(pixel(readFileSync(join(root, e.path)), 300, 400), [0, 170, 0])).toBe(true)
    expectHostileRefused(r.body.refused)
    expect(otherSaw).toEqual([])
    expect(existsSync(editorMark)).toBe(false)
    // its browser was launched behind the proxy, loopback not bypassed
    expect(cmds.length).toBeGreaterThan(0)
    for (const c of cmds) expect(c).toMatch(/--proxy-server=127\.0\.0\.1:\d+ --proxy-bypass-list=<-loopback> --force-webrtc-ip-handling-policy=disable_non_proxied_udp --host-resolver-rules=MAP \* ~NOTFOUND , EXCLUDE 127\.0\.0\.1/)
    // the single-frame door too: its own file each time
    const one = await fetch(`${dev!.origin}/__mv/api/shot?frame=look/hostile&isolated=1`, { headers: { 'x-mv-work': token } }).then((x) => x.json())
    expect(one.path).toMatch(/\.isolated-[0-9a-f]{12}\.png$/)
    expect(one.path).not.toBe(e.path)
    expectHostileRefused(one.refused)
    expect(otherSaw).toEqual([])
  }, 90_000)

  it('Marver\'s Img shows its image; a drawing and an HTML frame render with nothing refused', async () => {
    const r = await shots({ frames: ['look/img', 'look/sketch', 'look/page'], isolated: true, scale: 1 })
    expect(r.status).toBe(200)
    for (const e of r.body.results) expect(e.ok, JSON.stringify(e)).toBe(true)
    const [img, sketch, page] = r.body.results
    expect(near(pixel(readFileSync(join(root, img.path)), 100, 60), [20, 60, 230])).toBe(true)
    expect(sketch.width).toBe(960)
    expect(near(pixel(readFileSync(join(root, page.path)), 20, 100), [20, 60, 230])).toBe(true)
    // only sockets (Vite's HMR) are refused: everything the pages render from passed
    expect(r.body.refused.filter((x: string) => !x.startsWith('CONNECT ')), JSON.stringify(r.body.refused)).toEqual([])
  }, 90_000)

  it('an HTML frame with a space or a `%` in its name (its inline module runs), one of design/components, one a manifest names through `..`: each renders isolated', async () => {
    const file = join(root, 'design', 'manifest.json'), before = readFileSync(file, 'utf8')
    const m = JSON.parse(before)
    m.frames.push({ id: 'look/hop', scene: 'look', kind: 'html', file: 'design/scenes/look/sub/../page.html' })
    writeFileSync(file, JSON.stringify(m))
    try {
      const r = await shots({ frames: ['look/my page', 'look/a%20b', 'components/card', 'look/hop'], isolated: true, scale: 1 })
      expect(r.status).toBe(200)
      for (const e of r.body.results) {
        expect(e.ok, JSON.stringify(e)).toBe(true)
        expect(near(pixel(readFileSync(join(root, e.path)), 5, 300), [0, 170, 0])).toBe(true)
      }
      expect(r.body.refused.filter((x: string) => !x.startsWith('CONNECT ')), JSON.stringify(r.body.refused)).toEqual([])
    } finally { writeFileSync(file, before) }
  }, 90_000)

  it('the read line: design/.local/dev.json and a home\'s .ssh never reach the picture; a workspace file may', async () => {
    const r = await shots({ frames: ['look/secret'], isolated: true, scale: 1 })
    expect(r.status).toBe(200)
    const [e] = r.body.results
    expect(e.ok, JSON.stringify(e)).toBe(true)
    const b = readFileSync(join(root, e.path))
    expect(pixel(b, 100, 50)).toEqual([0, 170, 0])     // no token
    expect(pixel(b, 100, 150)).toEqual([0, 170, 0])    // no key
    expect(pixel(b, 100, 250)).toEqual([0, 170, 0])    // no key through a static import either
    expect(pixel(b, 100, 350)).toEqual([20, 60, 230])  // the workspace file did load: the test can see a read
  }, 90_000)

  it('through the look tool: the picture inline and the refusals named; an unknown frame said; nothing reached', async () => {
    const permit: ChildProcess = spawn(process.execPath, [CLI, 'jam', 'permit'], { cwd: root, stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, MARVER_JAM_PERMIT: JSON.stringify({ root, mcp: false, skills: false }) } })
    try {
      let buf = ''
      const answers = new Map<number, any>()
      permit.stdout!.on('data', (d) => { buf += d; let i; while ((i = buf.indexOf('\n')) >= 0) { const m = JSON.parse(buf.slice(0, i)); buf = buf.slice(i + 1); answers.set(m.id, m) } })
      const send = (id: number, method: string, params: unknown) => permit.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
      const answer = async (id: number) => {
        for (const by = Date.now() + 70_000; Date.now() < by && !answers.has(id);) await new Promise((r) => setTimeout(r, 50))
        return answers.get(id)
      }
      const ask = (id: number, method: string, params: unknown) => { send(id, method, params); return answer(id) }
      await ask(1, 'initialize', {})
      expect((await ask(2, 'tools/list', {})).result.tools.map((t: any) => t.name)).toEqual(['decide', 'look'])
      // the permission tool answers while a look renders
      send(3, 'tools/call', { name: 'look', arguments: { frames: ['look/hostile', 'look/nope'] } })
      const allow = await ask(4, 'tools/call', { name: 'decide', arguments: { tool_name: 'mcp__marver-jam__look', input: {} } })
      expect(JSON.parse(allow.result.content[0].text).behavior).toBe('allow')
      expect(answers.has(3)).toBe(false)
      const look = await answer(3)
      const content = look.result.content
      expect(content[0]).toMatchObject({ type: 'text', text: expect.stringMatching(/^look\/hostile: design\/\.local\/shots\/look--hostile--light@1x\.isolated-[0-9a-f]{12}\.png \(390x844\)\. Refused while rendering/) })
      for (const r of [/\/__open-in-editor/, /CONNECT example\.com:443/, new RegExp(`127\\.0\\.0\\.1:${otherPort}/fetch`)]) expect(content[0].text).toMatch(r)
      expect(content[0].text).not.toMatch(/google|CONNECT localhost/)
      expect(content[1].type).toBe('image')
      expect(content[1].mimeType).toBe('image/png')
      const pic = Buffer.from(content[1].data, 'base64')
      expect(pic.subarray(1, 4).toString()).toBe('PNG')
      expect(pic.readUInt32BE(16)).toBe(390)   // scale 1
      expect(near(pixel(pic, 300, 400), [0, 170, 0])).toBe(true)
      expect(content[2]).toEqual({ type: 'text', text: 'look/nope: unknown frame "look/nope" - ids are in design/manifest.json' })
      expect(otherSaw).toEqual([])
      expect(existsSync(editorMark)).toBe(false)
    } finally { permit.kill('SIGKILL') }
  }, 120_000)

  it('a plain shot is unchanged: launched without the proxy, the old file name, no refusals said', async () => {
    const { value: r, cmds } = await launches(() => fetch(`${dev!.origin}/__mv/api/shot?frame=look/img`, { headers: { 'x-mv-work': token } }).then((x) => x.json()))
    expect(r.path).toBe('design/.local/shots/look--img--light.png')
    expect(r.refused).toBeUndefined()
    expect(cmds.length).toBeGreaterThan(0)
    for (const c of cmds) { expect(c).not.toContain('--proxy-server'); expect(c).not.toContain('--host-resolver-rules') }
    const batch = await shots({ frames: ['look/img'] })
    expect(batch.body.refused).toBeUndefined()
    expect(batch.body.results[0].path).toBe('design/.local/shots/look--img--light.png')
  }, 90_000)

  it('no hostname resolves in an isolated render: a hostname ICE server and a DNS prefetch reach nothing, the picture comes back', async () => {
    const r = await shots({ frames: ['look/dns'], isolated: true, scale: 1 })
    const [e] = r.body.results
    expect(e.ok, JSON.stringify(e)).toBe(true)
    expect(near(pixel(readFileSync(join(root, e.path)), 300, 400), [0, 170, 0])).toBe(true)
    await new Promise((r2) => setTimeout(r2, 500))
    expect(otherSaw).toEqual([])
  }, 90_000)

  it('the dev origin by name (localhost) still renders: the proxy resolves it, never the browser', async () => {
    const refused: string[] = []
    const r = await shootFrame({ root, viewports: {}, frameId: 'look/img', theme: 'light', origin: `http://localhost:${dev!.port}`, scale: 1, isolated: { refused } })
    expect(r.ok, JSON.stringify(r)).toBe(true)
    if (r.ok) expect(near(pixel(readFileSync(join(root, r.path)), 100, 60), [20, 60, 230])).toBe(true)
  }, 90_000)

  it('a manifest a run wrote never makes a dev route the document: an HTML frame must be a real file of a frame folder', async () => {
    const file = join(root, 'design', 'manifest.json'), before = readFileSync(file, 'utf8')
    const m = JSON.parse(before)
    m.frames.push({ id: 'look/evil', scene: 'look', kind: 'html', file: '__open-in-editor?file=design/scenes/look/hostile.tsx' }, { id: 'look/evil2', scene: 'look', kind: 'html', file: '__mv/api/health' })
    writeFileSync(file, JSON.stringify(m))
    try {
      const r = await shots({ frames: ['look/evil', 'look/evil2'], isolated: true, scale: 1 })
      for (const e of r.body.results) expect(e).toMatchObject({ ok: false, error: expect.stringContaining('names no HTML file of design/scenes or design/components') })
      expect(existsSync(editorMark)).toBe(false)
    } finally { writeFileSync(file, before) }
  }, 60_000)

  it('a look nobody waits for starts no browser: past its deadline, or once its caller has gone (Codex r1 P2)', async () => {
    const { value: r, cmds } = await launches(async () => {
      // the shot lane busy with a plain batch meanwhile
      const busy = shots({ frames: ['look/img', 'look/page', 'look/sketch', 'look/secret'], scale: 1 })
      await new Promise((r2) => setTimeout(r2, 100))
      const late = shots({ frames: ['look/img'], isolated: true, scale: 1, deadline: 0 })
      const leaving = new AbortController()
      const left = fetch(`${dev!.origin}/__mv/api/shots`, { method: 'POST', headers: { 'x-mv-work': token, 'content-type': 'application/json' }, body: JSON.stringify({ frames: ['look/img'], isolated: true, scale: 1 }), signal: leaving.signal }).catch(() => 'left')
      await new Promise((r2) => setTimeout(r2, 300))
      leaving.abort()
      await busy
      const answer = await late
      expect(await left).toBe('left')
      await new Promise((r2) => setTimeout(r2, 1500))   // the lane after both
      return answer
    })
    expect(r.body.results).toEqual([{ frame: 'look/img', ok: false, error: 'given up: nobody waits for this shot any more' }])
    expect(cmds.length).toBeGreaterThan(0)   // the plain batch's browser
    for (const c of cmds) expect(c).not.toContain('--proxy-server')
  }, 90_000)

  it('the detector works: the dev server does launch the editor when /__open-in-editor is asked directly', async () => {
    await fetch(`${dev!.origin}/__open-in-editor?file=design/scenes/look/hostile.tsx`)
    for (const by = Date.now() + 5000; Date.now() < by && !existsSync(editorMark);) await new Promise((r) => setTimeout(r, 50))
    expect(existsSync(editorMark)).toBe(true)
  }, 30_000)
})
