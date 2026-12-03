import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs'
import type { Server } from 'node:http'
import { join } from 'node:path'
import { deflateSync } from 'node:zlib'
import { Browser } from './browser.ts'
import { CLI, fixtureRoot } from './dev-server.ts'
import { portInUse } from '../src/server/exclusive.ts'
import { serve } from '../src/server/serve.ts'
import { claimInvite, createInvite, opaqueId } from '../src/server/auth.ts'
import { FILE_LIMITS, FILES_CAP_QUERY, FULL_CANVAS, FULL_MINE } from '../src/shared/files.ts'

/**
 * Files on a published canvas in a real Chrome (plan specs/43-files-published-build-plan.md section 10, row "Browser,
 * published"; section 8). A canvas made by `marver build`, served with a data dir behind a password gate, three accounts
 * (the owner, a reviewer with comment rights, a reader with view rights from share.json) and a guest who passed the
 * password but has no account - each in its own browser context (its own cookies):
 *
 * - the reviewer attaches through the real route: the chip's ring is determinate under a slow uplink, the send touches
 *   the file first, the picture shows inline, the lightbox opens it and its Download (a browser: `fetch` mode) saves the
 *   very bytes;
 * - the owner sees it, the View only reader sees it with no +, the signed-out guest sees it with no +;
 * - the reviewer deletes the message: it is hidden and its file 404s from then on;
 * - storage full, the canvas's and the reviewer's own, as real 507s from the store (the limits lowered in this process -
 *   the server runs in-process for that), the + off with its tooltip and back after a capabilities refresh on focus;
 *   the owner is never `mine`-full;
 * - a file the canvas does not have reads "Not on this canvas" (a real 404);
 * - a file removed on disk after it was attached: the touch before the send 404s, the chip turns "Upload again", the
 *   words stay and nothing is posted - a retry sends it;
 * - another account signed in on this browser while the page still writes as the reviewer: the real 409 `account`
 *   makes the page ask /me again, and the composer shows nothing of the reviewer's; back as the reviewer, the draft is
 *   theirs again. An upload waiting for its turn when the account changes is never sent;
 * - light and dark.
 *
 * Skips without Chrome.
 */

// ---- real PNGs, made here: the store sniffs and sizes the bytes ------------------------------------------------------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0 } return t })()
const crc32 = (b: Buffer) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0 }
const chunk = (type: string, data: Buffer) => { const l = Buffer.alloc(4); l.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type, 'ascii'), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc32(td)); return Buffer.concat([l, td, c]) }
const pngOf = (w: number, h: number, raw: Buffer, level?: number) => {
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw, level === undefined ? {} : { level })), chunk('IEND', Buffer.alloc(0))])
}
/** a w × h RGB PNG in one colour (`seed` changes the colour, so the bytes - and the id - differ) */
function png(w: number, h: number, seed = 0): Buffer {
  const row = Buffer.alloc(1 + w * 3)
  for (let x = 0; x < w; x++) { row[1 + x * 3] = (40 + seed * 37) & 255; row[2 + x * 3] = (120 + seed * 53) & 255; row[3 + x * 3] = (200 + seed * 71) & 255 }
  return pngOf(w, h, Buffer.concat(Array.from({ length: h }, () => row)))
}
/** a w × h PNG of noise: incompressible, so about w × h × 3 bytes (a slow upload's) */
const noisePng = (w: number, h: number) => pngOf(w, h, Buffer.concat(Array.from({ length: h }, () => Buffer.concat([Buffer.from([0]), randomBytes(w * 3)]))), 0)
const sha = (b: Buffer | string) => createHash('sha256').update(b).digest('hex')
const idOf = (b: Buffer) => `f-${sha(b)}`
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

const PLAIN = `export const meta = { title: 'Plain', viewport: 'laptop' }
export default () => <main style={{ margin: 0, padding: 24, font: '16px system-ui' }}><h1 style={{ margin: 0 }}>Plain</h1><p>Pay now with card</p></main>
`
const seedThread = (id: string, body: string, extra: Record<string, unknown> = {}) => JSON.stringify({
  id: `seed-${id}`, ts: Date.now() - 3_600_000, type: 'create', commentId: id, board: 'main', nodeKey: 'p1', frame: 'app/plain',
  anchor: { el: { semantics: { quote: 'Pay now with card' } } }, author: { name: 'Maya', email: 'maya@studio.test' }, body, ...extra,
})
/** a file a message names that this canvas never had */
const LOST = { id: `f-${sha('lost')}`, name: 'Lost shot.png', type: 'image/png', size: 2048, w: 64, h: 40 }
const THREADS = ['thread-send', 'thread-touch', 'thread-full', 'thread-switch', 'thread-queue']

const PW = 'canvas-pass'
interface Who { email: string; session: string; id: string }

describe('files on a published canvas, in a real Chrome (0.43)', () => {
  let root = '', data = '', server: Server | null = null, b: Browser | null = null, ORIGIN = ''
  let owner: Who, reviewer: Who, reader: Who
  const tabs: Record<'rev' | 'own' | 'rdr' | 'guest', string> = { rev: '', own: '', rdr: '', guest: '' }
  const sessionOf = new Map<string, string>()    // tab -> its context id (for the download folder)
  const requests: { tab: string; id: string; url: string; method: string; type?: string; headers: Record<string, string> }[] = []
  const answers = new Map<string, number>()       // requestId -> status
  const downloads = new Map<string, string>()     // guid -> state
  const env: Record<string, string | undefined> = {}
  const LIMITS = FILE_LIMITS.published as unknown as Record<string, number>
  const saved = { files: LIMITS.files, perPersonFiles: LIMITS.perPersonFiles }
  const stored = () => { try { return readFileSync(join(data, 'comments', 'main.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) } catch { return [] } }
  const blobDir = () => join(data, 'files', 'main')
  /** the blob and its sidecar and record, gone from the volume (a replaced volume, an orphan sweep) */
  const dropBlob = (id: string) => { for (const f of readdirSync(blobDir())) if (f.startsWith(`${id}.`)) unlinkSync(join(blobDir(), f)) }
  const account = (email: string, name: string): Who => {
    const s = claimInvite(data, createInvite(data, email).token, { password: 'long-enough-pass', name })
    return { email, session: s.session, id: opaqueId(data, email) }
  }

  beforeAll(async () => {
    root = fixtureRoot('mv-files-pubb-', {
      'design/scenes/app/plain.tsx': PLAIN,
      'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', order: 0, auto: false, nodes: [{ key: 'p1', frame: 'app/plain', x: 0, y: 0, w: 640, h: 400 }] }),
      'design/boards/brief.json': JSON.stringify({ version: 1, name: 'brief', order: 1, auto: false, nodes: [{ key: 'p1', frame: 'app/plain', x: 0, y: 0, w: 640, h: 400 }] }),
      // a board published view only for everyone, the owner included (the Calepin RC's brief)
      'design/publish.json': JSON.stringify({ version: 2, boards: { main: 'comment', brief: 'read' } }),
      'design/comments/brief.jsonl': seedThread('thread-brief', 'A note on the brief', { board: 'brief' }) + '\n',
      'design/comments/main.jsonl': [...THREADS.map((t) => seedThread(t, `Thread ${t}`)), seedThread('thread-lost', 'The shot from yesterday', { files: [LOST] })].join('\n') + '\n',
    })
    execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe', encoding: 'utf8', timeout: 240_000 })
    data = join(root, 'data')
    mkdirSync(data, { recursive: true })
    owner = account('owner@studio.test', 'Owner')             // the first account owns the canvas
    reviewer = account('ana@client.test', 'Ana')
    reader = account('rex@client.test', 'Rex')
    const at = new Date().toISOString()
    writeFileSync(join(data, 'share.json'), JSON.stringify({ version: 1, general: { mode: 'password', role: 'view' }, blocked: [], grants: [
      { principal: reviewer.email, scope: 'canvas', assigned: 'comment', boardRole: { main: 'comment' }, expires: null, by: owner.email, at },
      { principal: reader.email, scope: 'canvas', assigned: 'view', boardRole: { main: 'view' }, expires: null, by: owner.email, at },
    ] }, null, 2), { mode: 0o600 })
    for (const k of ['MARVER_DATA_DIR', 'MARVER_PASSWORD', 'MARVER_CLI_TOKEN', 'MARVER_ID_ISSUER', 'MARVER_PUBLIC_ORIGIN']) env[k] = process.env[k]
    process.env.MARVER_DATA_DIR = data
    process.env.MARVER_PASSWORD = PW
    delete process.env.MARVER_CLI_TOKEN; delete process.env.MARVER_ID_ISSUER; delete process.env.MARVER_PUBLIC_ORIGIN
    let port = 47_760
    while (await portInUse(port)) port++
    ORIGIN = `http://localhost:${port}`
    // in this process, so a test can lower the published limits the store reads (storage full, without a gigabyte)
    server = await serve(root, port)
    b = await Browser.launch()
    if (!b) return
    b.on((m) => {
      const tab = Object.values(tabs).find((t) => t && t === m.sessionId)
      if (m.method === 'Network.requestWillBeSent' && tab) {
        const r = m.params.request
        requests.push({ tab, id: m.params.requestId, url: r.url, method: r.method, type: m.params.type, headers: Object.fromEntries(Object.entries(r.headers).map(([k, v]) => [k.toLowerCase(), String(v)])) })
      }
      if (m.method === 'Network.responseReceived' && tab) answers.set(m.params.requestId, m.params.response.status)
      if (m.method === 'Browser.downloadWillBegin') downloads.set(m.params.guid, 'begun')
      if (m.method === 'Browser.downloadProgress') downloads.set(m.params.guid, m.params.state)
    })
    const signIn = async (tab: string, who: Who | null, extra?: string) => {
      if (who) {
        await b!.send('Network.setCookie', { name: 'mv_s', value: who.session, url: ORIGIN, httpOnly: true }, tab)
        await b!.send('Network.setCookie', { name: 'mv_c', value: randomBytes(12).toString('base64url'), url: ORIGIN }, tab)
      }
      if (extra) { const [name, ...v] = extra.split('='); await b!.send('Network.setCookie', { name, value: v.join('='), url: ORIGIN, httpOnly: true }, tab) }
    }
    for (const k of Object.keys(tabs) as (keyof typeof tabs)[]) {
      tabs[k] = await b.tab({ width: 1440, height: 900 })
      sessionOf.set(tabs[k], (b as any).contexts.get(tabs[k]))
      await b.send('Network.enable', {}, tabs[k])
    }
    await signIn(tabs.rev, reviewer)
    await signIn(tabs.own, owner)
    await signIn(tabs.rdr, reader)
    // the guest: past the password, no account
    const g = await fetch(`${ORIGIN}/__mv/auth`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `password=${PW}`, redirect: 'manual' })
    const guest = String(g.headers.get('set-cookie') ?? '').split(';')[0]
    expect(guest).toMatch(/=/)
    await signIn(tabs.guest, null, guest)
  }, 300_000)
  afterAll(async () => {
    Object.assign(LIMITS, saved)
    for (const t of Object.values(tabs)) if (b && t) await b.closeTab(t).catch(() => {})
    b?.close()
    if (server) { server.closeAllConnections?.(); await new Promise((r) => server!.close(r)) }
    for (const [k, v] of Object.entries(env)) { if (v === undefined) delete process.env[k]; else process.env[k] = v }
    if (root) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  // ---- driving a tab -----------------------------------------------------------------------------------------------
  const ev = async (tab: string, x: string): Promise<any> => { for (let i = 0; i < 8; i++) { try { return await b!.eval(tab, x) } catch { await sleep(300) } } throw new Error(`eval kept failing: ${x}`) }
  // a timeout says what the open card (or the page) held, so a failure reads without a rerun
  const until = async (tab: string, x: string, ms = 20_000) => { const t = Date.now(); while (Date.now() - t < ms) { if (await ev(tab, x).catch(() => false)) return true; await sleep(150) } const dump = await ev(tab, `(document.querySelector('.cm-card')?.outerHTML ?? document.body.innerHTML).replace(/<svg.*?<\\/svg>/g, '').slice(0, 3000) + ' TIP=' + (document.querySelector('.sh-tip')?.outerHTML ?? '')`).catch(() => ''); throw new Error(`timed out: ${x}\n${dump}`) }
  const key = async (tab: string, k: string, code: string, vk: number) => {
    for (const type of ['rawKeyDown', 'keyUp']) await b!.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk }, tab)
    await sleep(100)
  }
  const box = (tab: string, sel: string) => ev(tab, `(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height } })()`)
  const click = async (tab: string, sel: string) => {
    const r = await box(tab, sel)
    const x = r.x + r.w / 2, y = r.y + r.h / 2
    await b!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y }, tab)
    for (const type of ['mousePressed', 'mouseReleased']) await b!.send('Input.dispatchMouseEvent', { type, x, y, button: 'left', buttons: type === 'mousePressed' ? 1 : 0, clickCount: 1 }, tab)
    await sleep(150)
  }
  /** the pointer onto `sel` once it has stopped moving (a card glides into its place after it opens) */
  const hover = async (tab: string, sel: string) => {
    let r = await box(tab, sel)
    for (let i = 0; i < 20; i++) { await sleep(150); const n = await box(tab, sel); if (n.x === r.x && n.y === r.y) break; r = n }
    await b!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1, y: 1 }, tab)
    await b!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: r.x + r.w / 2, y: r.y + r.h / 2 }, tab)
  }
  /** a thread from a real load (`compose`: its reply box ready); the page's File maker installed */
  async function openThread(tab: string, id: string, compose = true, board = 'main') {
    await b!.go(tab, 'about:blank')
    await b!.go(tab, `${ORIGIN}/#/b/${board}?c=${id}`)
    await until(tab, compose ? `!!document.querySelector('.cm-card[data-thread="${id}"] .cm-compose textarea')` : `!!document.querySelector('.cm-card[data-thread="${id}"]')`, 45_000)
    await ev(tab, `(window.__mkFile = (name, b64, type = '') => new File([Uint8Array.from(atob(b64), (c) => c.charCodeAt(0))], name, { type }), 1)`)
  }
  /** paste files into the open card's reply box, as ⌘V with a screenshot on the clipboard does */
  const paste = (tab: string, files: [string, Buffer][]) => ev(tab, `(() => {
    const dt = new DataTransfer()
    for (const [n, d] of ${JSON.stringify(files.map(([n, d]) => [n, d.toString('base64')]))}) dt.items.add(window.__mkFile(n, d, 'image/png'))
    const t = document.querySelector('.cm-card .cm-compose textarea'); t.focus()
    t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    return 1
  })()`)
  const chips = (tab: string) => ev(tab, `[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip')].map((c) => ({ state: c.dataset.state, why: c.querySelector('.why')?.textContent ?? null, name: c.querySelector('.nm')?.textContent }))`)
  const typeInto = async (tab: string, words: string) => { await ev(tab, `document.querySelector('.cm-card .cm-compose textarea').focus(), 1`); await b!.send('Input.insertText', { text: words }, tab); await sleep(100) }
  const send = async (tab: string) => { await ev(tab, `document.querySelector('.cm-card .cm-compose textarea').focus(), 1`); await key(tab, 'Enter', 'Enter', 13) }
  const clearChips = async (tab: string) => {
    for (let i = 0; i < 12 && (await chips(tab)).length; i++) await ev(tab, `document.querySelector('.cm-card .cm-compose [data-chip-remove]')?.click(), 1`)
    await ev(tab, `(() => { const t = document.querySelector('.cm-card .cm-compose textarea'); if (t && t.value) { t.select(); document.execCommand('delete') } return 1 })()`)
  }
  const plusOff = (tab: string) => ev(tab, `document.querySelector('.cm-card .cm-compose .cm-plus')?.getAttribute('aria-disabled') === 'true'`)
  /** a capabilities refresh on focus (the shell's own throttle is 3 s): until `cond` holds */
  const focusUntil = async (tab: string, cond: string, ms = 30_000) => {
    const t = Date.now()
    while (Date.now() - t < ms) {
      await ev(tab, `window.dispatchEvent(new Event('focus')), 1`)
      for (let i = 0; i < 12; i++) { if (await ev(tab, cond).catch(() => false)) return true; await sleep(300) }
    }
    throw new Error(`timed out after focus: ${cond}`)
  }
  const setAccountCookie = (tab: string, who: Who) => b!.send('Network.setCookie', { name: 'mv_s', value: who.session, url: ORIGIN, httpOnly: true }, tab)
  const filePuts = (tab: string, id?: string) => requests.filter((r) => r.tab === tab && r.method === 'PUT' && r.url.includes('/__mv/api/files/main/') && (!id || r.url.includes(id)))
  const picLoaded = (tab: string, id: string) => `(() => { const i = document.querySelector('.cm-card [data-sent-image="${id}"] img'); return !!i && i.complete && i.naturalWidth > 0 })()`
  const skipNoChrome = (ctx: { skip(why?: string): void }) => { if (!b) ctx.skip('no Chrome') }

  // ---- the cases, in order: each one's canvas is the one the case before left -----------------------------------------

  const big = noisePng(640, 640)
  let sentMsg = ''

  it('the capabilities announce files; the reviewer attaches through serve: an XHR naming their account, a determinate ring under a slow uplink, then a send that touches the file first; the picture shows inline', async (ctx) => {
    skipNoChrome(ctx)
    const caps = await fetch(`${ORIGIN}/__mv/api/capabilities?${FILES_CAP_QUERY}`, { headers: { cookie: `mv_s=${reviewer.session}` } }).then((r) => r.json())
    expect(caps.files).toMatchObject({ max: FILE_LIMITS.published.max, uploads: FILE_LIMITS.published.uploads })
    await openThread(tabs.rev, 'thread-send')
    expect(await plusOff(tabs.rev)).toBe(false)
    // the shell asks with the query that says it names its account on every file write (Codex code r1 #7)
    expect(await ev(tabs.rev, `performance.getEntriesByType('resource').some((e) => new URL(e.name).pathname === '/__mv/api/capabilities' && new URL(e.name).search.includes(${JSON.stringify(FILES_CAP_QUERY)}))`)).toBe(true)
    await typeInto(tabs.rev, 'Here is the picture')
    await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 250_000 }, tabs.rev)
    const rings: number[] = []
    try {
      await paste(tabs.rev, [['Noise.png', big]])
      const t0 = Date.now()
      while (Date.now() - t0 < 40_000) {
        const st = await ev(tabs.rev, `(() => { const c = document.querySelector('.cm-card .cm-compose .cm-fchip'); return c ? [c.dataset.state, c.querySelector('.cm-ring')?.dataset.progress ?? null] : null })()`)
        if (st?.[0] === 'uploading' && st[1] !== null) rings.push(Number(st[1]))
        if (st?.[0] === 'stored') break
        await sleep(100)
      }
    } finally { await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tabs.rev) }
    await until(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 30_000)
    expect(rings.length).toBeGreaterThan(0)
    expect(Math.min(...rings)).toBeLessThan(100)
    const [put] = filePuts(tabs.rev, idOf(big))
    expect(put.type).toBe('XHR')
    expect(put.headers['x-mv-as']).toBe(reviewer.id)
    expect(put.headers['x-mv-ws']).toBeUndefined()
    expect(answers.get(put.id)).toBe(201)
    expect(existsSync(join(blobDir(), `${idOf(big)}.png`))).toBe(true)
    // the send: a touch first (no body, the account named), then the message
    const before = filePuts(tabs.rev).length
    await send(tabs.rev)
    await until(tabs.rev, `document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 0 && document.querySelector('.cm-card .cm-compose textarea').value === ''`, 20_000)
    const touch = filePuts(tabs.rev).slice(before).find((r) => r.headers['x-mv-touch'] === '1')
    expect(touch).toBeTruthy()
    expect(touch!.url).toContain(idOf(big))
    expect(touch!.headers['x-mv-as']).toBe(reviewer.id)
    let reply: any
    for (let i = 0; i < 50 && !(reply = stored().find((e) => e.body === 'Here is the picture')); i++) await sleep(100)
    expect(reply.files).toEqual([expect.objectContaining({ id: idOf(big), name: 'Noise.png', type: 'image/png', w: 640, h: 640 })])
    sentMsg = reply.commentId
    await until(tabs.rev, picLoaded(tabs.rev, idOf(big)), 20_000)
  }, 180_000)

  it('the lightbox opens the picture; its Download (a browser: fetch, then save) saves the very bytes', async (ctx) => {
    skipNoChrome(ctx)
    if (!sentMsg) return ctx.skip('nothing was sent')
    const folder = join(root, 'downloads')
    mkdirSync(folder, { recursive: true })
    await b!.send('Browser.setDownloadBehavior', { behavior: 'allowAndName', downloadPath: folder, eventsEnabled: true, browserContextId: sessionOf.get(tabs.rev) })
    await ev(tabs.rev, `document.querySelector('.cm-card [data-sent-image="${idOf(big)}"]').click(), 1`)
    await until(tabs.rev, `!!document.querySelector('[data-lightbox]')`, 5000)
    await until(tabs.rev, `[...document.querySelectorAll('[data-lightbox] img')].some((i) => i.complete && i.naturalWidth === 640)`, 10_000)
    const gets = () => requests.filter((r) => r.tab === tabs.rev && r.method === 'GET' && r.url.includes(`/__mv/api/files/main/${idOf(big)}`)).length
    const before = gets()
    downloads.clear()
    await click(tabs.rev, '[data-lightbox] button[aria-label="Download"]')
    const t0 = Date.now()
    while (![...downloads.values()].includes('completed') && Date.now() - t0 < 15_000) await sleep(100)
    const guid = [...downloads.entries()].find(([, s]) => s === 'completed')?.[0]
    expect(guid).toBeTruthy()
    expect(gets() - before).toBeGreaterThanOrEqual(1)
    expect(sha(readFileSync(join(folder, guid!)))).toBe(sha(big))
    await key(tabs.rev, 'Escape', 'Escape', 27)
    await until(tabs.rev, `!document.querySelector('[data-lightbox]')`, 5000)
  }, 120_000)

  it('the owner sees it; the View only reader sees it with no + (the quiet row instead); the signed-out guest sees it with no +', async (ctx) => {
    skipNoChrome(ctx)
    if (!sentMsg) return ctx.skip('nothing was sent')
    await openThread(tabs.own, 'thread-send')
    await until(tabs.own, picLoaded(tabs.own, idOf(big)), 20_000)
    await openThread(tabs.rdr, 'thread-send', false)
    await until(tabs.rdr, `!!document.querySelector('.cm-card [data-view-only]')`, 20_000)
    await until(tabs.rdr, picLoaded(tabs.rdr, idOf(big)), 20_000)
    expect(await ev(tabs.rdr, `!!document.querySelector('.cm-plus, .cm-card input[type=file], .cm-card .cm-compose')`)).toBe(false)
    await openThread(tabs.guest, 'thread-send', false)
    await until(tabs.guest, picLoaded(tabs.guest, idOf(big)), 20_000)
    expect(await ev(tabs.guest, `!!document.querySelector('.cm-plus, .cm-card input[type=file]')`)).toBe(false)
    expect(await ev(tabs.guest, `!!document.querySelector('.cm-card .cm-signin-cta')`)).toBe(true)
    // the guest's own request for the file was answered (a reader of the board may fetch what a live message names)
    const g = requests.find((r) => r.tab === tabs.guest && r.method === 'GET' && r.url.includes(idOf(big)))
    expect(answers.get(g!.id)).toBe(200)
  }, 120_000)

  it('the owner on a board published view only asks no one: the button and the thread say publish.json decides, a click sends no request and its notice wears no tick; a reader there still has Ask to comment', async (ctx) => {
    skipNoChrome(ctx)
    await openThread(tabs.own, 'thread-brief', false, 'brief')
    await until(tabs.own, `!!document.querySelector('.cm-card [data-view-only] .cm-ro-why')`, 20_000)
    expect(await ev(tabs.own, `!!document.querySelector('.cm-card [data-view-only] button, .cm-card .cm-compose, .cm-plus')`)).toBe(false)
    await until(tabs.own, `!!document.querySelector('.sh-pill-btn[data-read-only]')`, 20_000)
    const before = requests.length
    await click(tabs.own, '.sh-pill-btn[data-read-only]')
    await until(tabs.own, `[...document.querySelectorAll('.sh-toast')].some((t) => t.textContent.includes('published view only'))`, 5000)
    expect(await ev(tabs.own, `[...document.querySelectorAll('.sh-toast')].find((t) => t.textContent.includes('published view only')).querySelector('svg') === null`)).toBe(true)
    await sleep(500)
    expect(requests.slice(before).filter((r) => r.tab === tabs.own && r.url.includes('request-access'))).toEqual([])
    // C says the same, and asks no one either
    await key(tabs.own, 'c', 'KeyC', 67)
    expect(requests.slice(before).filter((r) => r.tab === tabs.own && r.url.includes('request-access'))).toEqual([])
    // the reader on the same board: the ask is theirs to make
    await openThread(tabs.rdr, 'thread-brief', false, 'brief')
    await until(tabs.rdr, `[...document.querySelectorAll('.cm-card [data-view-only] button')].some((x) => x.textContent === 'Ask to comment')`, 20_000)
    expect(await ev(tabs.rdr, `!!document.querySelector('.sh-pill-btn[data-read-only]')`)).toBe(false)
  }, 120_000)

  it('a file the canvas does not have reads "Not on this canvas" (a real 404), to the reviewer and to the reader', async (ctx) => {
    skipNoChrome(ctx)
    for (const tab of [tabs.rev, tabs.rdr]) {
      await openThread(tab, 'thread-lost', false)
      await until(tab, `document.querySelector('.cm-card .cm-fchip.absent .on')?.textContent === 'Not on this canvas'`, 20_000)
      expect(await ev(tab, `document.querySelector('.cm-card .cm-fchip.absent .nm').textContent`)).toBe(LOST.name)
      const r = requests.filter((x) => x.tab === tab && x.url.includes(LOST.id))
      expect(r.length).toBeGreaterThan(0)
      expect(r.every((x) => answers.get(x.id) === 404)).toBe(true)
    }
  }, 120_000)

  it('the reviewer deletes the message: the owner sees neither it nor its picture, and its file 404s', async (ctx) => {
    skipNoChrome(ctx)
    if (!sentMsg) return ctx.skip('nothing was sent')
    await openThread(tabs.rev, 'thread-send')
    await until(tabs.rev, `!!document.querySelector('[data-delete="${sentMsg}"]')`, 10_000)
    await ev(tabs.rev, `document.querySelector('[data-delete="${sentMsg}"]').click(), 1`)
    await until(tabs.rev, `!!document.querySelector('[data-confirm-delete="${sentMsg}"] .danger')`, 5000)
    await ev(tabs.rev, `document.querySelector('[data-confirm-delete="${sentMsg}"] .danger').click(), 1`)
    for (let i = 0; i < 50 && !stored().some((e) => e.type === 'delete' && e.commentId === sentMsg); i++) await sleep(100)
    expect(stored().some((e) => e.type === 'delete' && e.commentId === sentMsg)).toBe(true)
    await openThread(tabs.own, 'thread-send')
    // a deleted reply leaves the thread (the log keeps its event, never its words or files)
    await sleep(800)
    expect(await ev(tabs.own, `!!document.querySelector('.cm-card [data-sent-image="${idOf(big)}"], .cm-card [data-sent-chip="${idOf(big)}"]')`)).toBe(false)
    expect(await ev(tabs.own, `document.querySelector('.cm-card').innerText.includes('Here is the picture')`)).toBe(false)
    // asked for directly, by the person who uploaded it and by the owner: one 404
    for (const tab of [tabs.rev, tabs.own]) expect(await ev(tab, `fetch('/__mv/api/files/main/${idOf(big)}').then((r) => r.status)`)).toBe(404)
  }, 120_000)

  it('storage full - the canvas\'s, then the reviewer\'s own - as real 507s: the chip says why, the + goes off with its tooltip at once and comes back after a capabilities refresh; the owner is never mine-full', async (ctx) => {
    skipNoChrome(ctx)
    await openThread(tabs.rev, 'thread-full')
    try {
      // the canvas: no file more (its count)
      LIMITS.files = 0
      await paste(tabs.rev, [['Canvas full.png', png(30, 30, 1)]])
      await until(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'refused'`, 15_000)
      expect((await chips(tabs.rev))[0]).toMatchObject({ state: 'refused', why: 'Storage full' })
      expect(answers.get(filePuts(tabs.rev, idOf(png(30, 30, 1)))[0].id)).toBe(507)
      expect(await plusOff(tabs.rev)).toBe(true)
      await hover(tabs.rev, '.cm-card .cm-compose .cm-plus')
      await until(tabs.rev, `document.querySelector('.sh-tip')?.textContent === ${JSON.stringify(FULL_CANVAS)}`, 3000)
      LIMITS.files = saved.files
      await focusUntil(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-plus')?.getAttribute('aria-disabled') !== 'true'`)
      await clearChips(tabs.rev)
      // the reviewer's own space: no file more for them - the owner still has room
      LIMITS.perPersonFiles = 0
      await paste(tabs.rev, [['Mine full.png', png(30, 30, 2)]])
      await until(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'refused'`, 15_000)
      expect((await chips(tabs.rev))[0]).toMatchObject({ state: 'refused', why: 'Space used up' })
      expect(await plusOff(tabs.rev)).toBe(true)
      await hover(tabs.rev, '.cm-card .cm-compose .cm-plus')
      await until(tabs.rev, `document.querySelector('.sh-tip')?.textContent === ${JSON.stringify(FULL_MINE)}`, 3000)
      // the capability says so too, for the reviewer and not for the owner
      const capOf = (w: Who) => fetch(`${ORIGIN}/__mv/api/capabilities?${FILES_CAP_QUERY}`, { headers: { cookie: `mv_s=${w.session}` } }).then((r) => r.json())
      expect((await capOf(reviewer)).files.mineFull).toBe(true)
      expect((await capOf(owner)).files.mineFull).toBeUndefined()
      await openThread(tabs.own, 'thread-full')
      await paste(tabs.own, [['Owner.png', png(30, 30, 3)]])
      await until(tabs.own, `document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
      expect(await plusOff(tabs.own)).toBe(false)
      await clearChips(tabs.own)
      LIMITS.perPersonFiles = saved.perPersonFiles
      await focusUntil(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-plus')?.getAttribute('aria-disabled') !== 'true'`)
      await clearChips(tabs.rev)
    } finally { Object.assign(LIMITS, saved) }
  }, 180_000)

  it('a file gone from the canvas after it was attached: the touch before the send 404s, the chip turns "Upload again", the words stay and nothing is posted; a retry sends it', async (ctx) => {
    skipNoChrome(ctx)
    await openThread(tabs.rev, 'thread-touch')
    const gone = png(36, 28, 7)
    await typeInto(tabs.rev, 'Keep these words')
    await paste(tabs.rev, [['Gone.png', gone], ['Stays.png', png(28, 36, 8)]])
    await until(tabs.rev, `document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 2`, 15_000)
    dropBlob(idOf(gone))
    const before = filePuts(tabs.rev).length
    await send(tabs.rev)
    await until(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-fchip[data-state="failed"]')?.querySelector('.why')?.textContent === 'Upload again'`, 15_000)
    expect(await chips(tabs.rev)).toEqual([
      { state: 'failed', why: 'Upload again', name: 'Gone.png' },
      { state: 'stored', why: null, name: 'Stays.png' },
    ])
    expect(await ev(tabs.rev, `document.querySelector('.cm-card .cm-compose textarea').value`)).toBe('Keep these words')
    const touches = filePuts(tabs.rev).slice(before).filter((r) => r.headers['x-mv-touch'] === '1')
    expect(touches.find((r) => r.url.includes(idOf(gone))) && answers.get(touches.find((r) => r.url.includes(idOf(gone)))!.id)).toBe(404)
    await sleep(500)
    expect(stored().some((e) => e.body === 'Keep these words')).toBe(false)
    // the chip's retry: the bytes go up again, then the send goes
    await click(tabs.rev, '.cm-card .cm-compose .cm-fchip[data-state="failed"]')
    await until(tabs.rev, `document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]').length === 2`, 15_000)
    await send(tabs.rev)
    let reply: any
    for (let i = 0; i < 80 && !(reply = stored().find((e) => e.body === 'Keep these words')); i++) await sleep(100)
    expect(reply.files.map((f: any) => f.name)).toEqual(['Gone.png', 'Stays.png'])
  }, 120_000)

  it('another account signed in on this browser while the page writes as the reviewer: the real 409 account asks /me again, and nothing of the reviewer\'s shows; back as the reviewer, their draft is theirs again', async (ctx) => {
    skipNoChrome(ctx)
    await openThread(tabs.rev, 'thread-switch')
    await typeInto(tabs.rev, 'Words only Ana may see')
    const mine = png(32, 20, 11), late = png(20, 32, 12)
    await paste(tabs.rev, [['Mine.png', mine]])
    await until(tabs.rev, `document.querySelector('.cm-card .cm-compose .cm-fchip')?.dataset.state === 'stored'`, 15_000)
    // a sign-in as the owner in another tab of this browser: the cookie changes, this page does not know yet
    await setAccountCookie(tabs.rev, owner)
    await paste(tabs.rev, [['Late.png', late]])
    await until(tabs.rev, `document.querySelector('.cm-card .cm-compose textarea')?.value === '' && document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 0`, 15_000)
    const [put] = filePuts(tabs.rev, idOf(late))
    expect(put.headers['x-mv-as']).toBe(reviewer.id)
    expect(answers.get(put.id)).toBe(409)
    expect(existsSync(join(blobDir(), `${idOf(late)}.png`))).toBe(false)
    // the page is the owner's now: nothing of Ana's in it
    expect(await ev(tabs.rev, `document.body.innerText.includes('Words only Ana may see') || document.body.innerHTML.includes('Mine.png')`)).toBe(false)
    expect(await ev(tabs.rev, `!!document.querySelector('.cm-card .cm-compose .cm-plus')`)).toBe(true)
    // the owner signs out, Ana in again (another tab): a focus asks who is in, and her words and file come back
    await setAccountCookie(tabs.rev, reviewer)
    await focusUntil(tabs.rev, `document.querySelector('.cm-card .cm-compose textarea')?.value === 'Words only Ana may see'`)
    await until(tabs.rev, `[...document.querySelectorAll('.cm-card .cm-compose .cm-fchip[data-state="stored"]')].some((c) => c.querySelector('.nm')?.textContent === 'Mine.png')`, 10_000)
    await clearChips(tabs.rev)
  }, 120_000)

  it('an upload waiting for its turn when another account signs in is never sent; the ones already streaming end as the reviewer\'s', async (ctx) => {
    skipNoChrome(ctx)
    await openThread(tabs.rev, 'thread-queue')
    const three = [noisePng(420, 420), noisePng(420, 420), noisePng(420, 420)]
    await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: 150_000 }, tabs.rev)
    try {
      await paste(tabs.rev, three.map((f, i) => [`Queued ${i + 1}.png`, f] as [string, Buffer]))
      // two at once on a published canvas: the third waits
      const t0 = Date.now()
      while (filePuts(tabs.rev).filter((r) => three.some((f) => r.url.includes(idOf(f)))).length < FILE_LIMITS.published.uploads && Date.now() - t0 < 15_000) await sleep(100)
      expect(filePuts(tabs.rev, idOf(three[0])).length + filePuts(tabs.rev, idOf(three[1])).length).toBe(2)
      expect(filePuts(tabs.rev, idOf(three[2])).length).toBe(0)
      await setAccountCookie(tabs.rev, owner)
      await focusUntil(tabs.rev, `document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 0`)
      // the two streaming end (the server took them as Ana's: her session was in their headers)
      const t1 = Date.now()
      while (filePuts(tabs.rev).filter((r) => three.slice(0, 2).some((f) => r.url.includes(idOf(f))) && answers.has(r.id)).length < 2 && Date.now() - t1 < 30_000) await sleep(200)
    } finally { await b!.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 }, tabs.rev) }
    await sleep(1500)
    expect(filePuts(tabs.rev, idOf(three[2]))).toEqual([])
    expect(existsSync(join(blobDir(), `${idOf(three[2])}.png`))).toBe(false)
    expect(await chips(tabs.rev)).toEqual([])
    await setAccountCookie(tabs.rev, reviewer)
    await focusUntil(tabs.rev, `!!document.querySelector('.cm-card .cm-compose')`)
  }, 180_000)

  it('light and dark: the composer, the "Not on this canvas" chip and the View only row follow the theme', async (ctx) => {
    skipNoChrome(ctx)
    for (const theme of ['light', 'dark'] as const) {
      for (const tab of [tabs.own, tabs.rdr]) {
        await b!.go(tab, `${ORIGIN}/`)
        await ev(tab, `localStorage.setItem('mv-view-theme', '${theme}'), 1`)
        await openThread(tab, 'thread-lost', tab === tabs.own)
        await until(tab, `document.querySelector('.sh-app')?.classList.contains('dark') === ${theme === 'dark'}`, 10_000)
        await until(tab, `document.querySelector('.cm-card .cm-fchip.absent .on')?.textContent === 'Not on this canvas'`, 20_000)
      }
      expect(await ev(tabs.own, `getComputedStyle(document.querySelector('.cm-card .cm-compose .cm-comp')).backgroundColor`)).toBe(theme === 'dark' ? 'rgb(15, 16, 21)' : 'rgb(255, 255, 255)')
      expect(await ev(tabs.own, `!!document.querySelector('.cm-card .cm-compose .cm-plus')`)).toBe(true)
      expect(await ev(tabs.rdr, `!!document.querySelector('.cm-card [data-view-only]') && !document.querySelector('.cm-plus')`)).toBe(true)
      // the chip's words are readable on the card in either theme: light ink on dark, dark ink on light
      const ink = await ev(tabs.rdr, `getComputedStyle(document.querySelector('.cm-card .cm-fchip.absent .nm')).color`)
      const lum = (c: string) => { const [r, g, bl] = c.match(/\d+(\.\d+)?/g)!.map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * bl }
      if (theme === 'dark') expect(lum(ink)).toBeGreaterThan(128); else expect(lum(ink)).toBeLessThan(128)
    }
  }, 180_000)
})
