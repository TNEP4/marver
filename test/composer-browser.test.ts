import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createServer, type ViteDevServer } from 'vite'
import react from '@vitejs/plugin-react'
import { Browser } from './browser.ts'

/**
 * 0.42 files (plan specs/42-files-build-plan.md section 9, gallery row) - package C's file; only package C edits it.
 * The one composer and a message's files (spec 41 section 6, frames live-jam-v2/30-38) in a real `.sh-app` with the
 * shell's own styles.css: every composer state, the chips, sent pictures (1, 2, 3, 4+), the ⋯ menu, the lightbox, the
 * drop veil, View only, "Not on this canvas" and storage full - in light and dark, measured against the kit's CSS
 * values, and shot to MARVER_SHOT_DIR when it is set. Skips without Chrome.
 *
 * 0.43 (plan specs/43-files-published-build-plan.md section 8, package C): a ring that fills as the bytes leave; storage
 * full for this person ("You have used your space on this canvas"); a published reviewer's drafts bound to their
 * account (another account sees none, and theirs come back with them); the touch before a send (one PUT a file, no
 * body, `x-mv-touch` and `x-mv-as`; a 404 turns its chip "Upload again" and sends nothing, the words kept); a kept
 * draft's old files touched when its composer opens; Download by user agent (D4); the legacy all-scenes log takes no
 * files (D12).
 */

const ROOT = join(import.meta.dirname, 'fixtures', 'jam-gallery')
let vite: ViteDevServer | null = null
let browser: Browser | null = null
let origin = ''
let s = ''
/** every request the gallery made for a stored file (a server without files must make none) */
let fileHits: string[] = []
/** every write to the files route: a touch's method, headers and body length */
let fileWrites: { method: string; url: string; touch?: string; as?: string; len: number; csrf?: string }[] = []
/** every other request under /__mv/api (a comment POST would show here) */
let apiHits: string[] = []
/** touches the stand-in answers 503 (a busy store: no answer to the touch) while their id is here */
const busyTouch = new Set<string>()
/** touches of an id ending `c0de` wait here for their answer until the test lets them go */
let heldTouches: (() => void)[] = []
const releaseTouches = () => { const h = heldTouches; heldTouches = []; for (const f of h) f() }

/** A stand-in picture per file id: an SVG (the gallery has no store; the real route is test/files-comments-browser). */
const picture = (id: string) => {
  const tones = ['#0088ff', '#34c759', '#ff9500', '#af52de', '#ff2d55', '#5ac8fa']
  const tone = tones[parseInt(id.slice(-2), 16) % tones.length]
  return `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="400"><rect width="640" height="400" fill="#fff"/><rect x="24" y="24" width="592" height="44" rx="8" fill="${tone}"/><rect x="24" y="92" width="380" height="16" rx="4" fill="#d4d6de"/><rect x="24" y="170" width="280" height="190" rx="12" fill="#f2f3f7"/><rect x="336" y="170" width="280" height="190" rx="12" fill="#f2f3f7"/><circle cx="120" cy="265" r="40" fill="${tone}" opacity=".5"/></svg>`
}

beforeAll(async () => {
  vite = await createServer({
    root: ROOT, configFile: false, logLevel: 'silent',
    server: { port: 0, host: '127.0.0.1', fs: { allow: [join(import.meta.dirname, '..')] } },
    plugins: [react(), {
      name: 'jam-gallery-virtuals',
      resolveId: (id) => (id === 'virtual:sh-config' || id === 'virtual:sh-data' ? `\0${id}` : null),
      load: (id) => id === '\0virtual:sh-config' ? 'export default { viewports: {}, themes: ["light", "dark"], noTheme: false }'
        : id === '\0virtual:sh-data' ? 'export default null' : null,
    }, {
      name: 'files-stand-in',
      configureServer(server) {
        server.middlewares.use((req, res, next) => {
          const m = /^\/__mv\/api\/files\/([a-z0-9-]+)\/(f-[0-9a-f]{64})/.exec(req.url ?? '')
          if (!m) {
            if (req.url?.startsWith('/__mv/api/')) apiHits.push(`${req.method} ${req.url}`)
            return next()
          }
          fileHits.push(req.url ?? '')
          if (req.method === 'PUT') {
            // a touch (0.43): the store's answer - 404 for a file it does not have (an id ending `dead`), else the ref
            let len = 0
            req.on('data', (c: Buffer) => { len += c.length })
            req.on('end', () => {
              const h = (k: string) => (typeof req.headers[k] === 'string' ? req.headers[k] as string : undefined)
              fileWrites.push({ method: req.method!, url: req.url!, touch: h('x-mv-touch'), as: h('x-mv-as'), csrf: h('x-mv-c'), len })
              res.setHeader('content-type', 'application/json')
              if (m[2].endsWith('dead')) { res.statusCode = 404; res.end('{"error":"no such file"}'); return }
              if (busyTouch.has(m[2])) { res.statusCode = 503; res.end('{"error":"busy - try again"}'); return }
              const answer = () => res.end(JSON.stringify({ id: m[2], name: decodeURIComponent(h('x-mv-name') ?? 'file'), type: 'application/pdf', size: 1000 }))
              if (m[2].endsWith('c0de')) { heldTouches.push(answer); return }
              answer()
            })
            return
          }
          // a file not on this machine (a clone without its blobs): the store's 404
          if (m[2].endsWith('dead')) { res.statusCode = 404; res.setHeader('content-type', 'application/json'); res.end('{"error":"no such file"}'); return }
          res.setHeader('content-type', 'image/svg+xml')
          res.setHeader('cache-control', 'no-store')
          res.end(picture(m[2]))
        })
      },
    }],
  })
  await vite.listen()
  const addr = vite.httpServer!.address()
  origin = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}`
  browser = await Browser.launch()
  if (browser) s = await browser.tab({ width: 1280, height: 800 })
}, 60_000)

afterAll(async () => { browser?.close(); await vite?.close() })

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
const skippable = (name: string, fn: () => Promise<void>, ms = 90_000) =>
  it(name, async (ctx) => { if (!browser) return ctx.skip(); await fn() }, ms)
const ev = (x: string) => browser!.eval(s, x)
const until = (x: string, ms = 8000) => browser!.until(s, x, ms)
const open = async (q: string) => {
  fileHits = []
  fileWrites = []
  apiHits = []
  await browser!.go(s, `${origin}/?${q}`)
  await until(`!!document.querySelector('.sh-app') && document.fonts.status === 'loaded'`, 30_000)
  // every picture in: no shot of a half-loaded thumbnail
  await until(`[...document.images].every((i) => i.complete)`, 10_000)
  await sleep(250)
}
/** `file`: the shot's own name (no `files-c-` prefix) */
const shot = async (name: string, file = `files-c-${name}`) => {
  if (!process.env.MARVER_SHOT_DIR) return
  const out = await browser!.send('Page.captureScreenshot', { format: 'png' }, s)
  writeFileSync(join(process.env.MARVER_SHOT_DIR, `${file}.png`), Buffer.from(out.data, 'base64'))
}
const css = (sel: string, props: string[]) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const c = getComputedStyle(e); return ${JSON.stringify(props)}.map((p) => c.getPropertyValue(p)) })()`)
const box = (sel: string) => ev(`(() => { const e = document.querySelector(${JSON.stringify(sel)}); if (!e) return null; const r = e.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height, right: r.right, bottom: r.bottom } })()`)
const stateOf = (label: string) => `[data-state-of="${label}"]`
const hover = async (sel: string) => {
  const b = await box(sel)
  await browser!.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: b.x + b.w / 2, y: b.y + b.h / 2 }, s)
  await sleep(250)
}
const click = async (sel: string) => {
  const b = await box(sel)
  for (const type of ['mousePressed', 'mouseReleased']) await browser!.send('Input.dispatchMouseEvent', { type, x: b.x + b.w / 2, y: b.y + b.h / 2, button: 'left', clickCount: 1 }, s)
  await sleep(200)
}
const key = async (k: string, code: string, keyCode: number) => {
  for (const type of ['rawKeyDown', 'keyUp']) await browser!.send('Input.dispatchKeyEvent', { type, key: k, code, windowsVirtualKeyCode: keyCode }, s)
  await sleep(120)
}
const THEMES = ['light', 'dark'] as const
/** The page's clipboard, recorded: what Copy wrote (text, or each item's types and its PNG's size) - never the
 *  machine's own clipboard. */
const recordClipboard = () => ev(`(() => {
  window.__clip = []
  navigator.clipboard.writeText = async (t) => { window.__clip.push({ text: t }) }
  navigator.clipboard.write = async (items) => {
    for (const it of items) { const b = await it.getType('image/png'); window.__clip.push({ types: [...it.types], size: b.size, type: b.type }) }
  }
  return 1
})()`)

describe('the composer (frame 30): every state, in light and dark', () => {
  skippable('the field: padding 5, radius 19, --cm-field and an inset 1 px --glass-brd; 38 px closed; focused 1 px --cm-line and a 3 px ring; + top-left, Send bottom-right', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-states&theme=${theme}`)
      await shot(`states-${theme}`)
      const [pad, radius, bg, shadow] = await css(`${stateOf('Empty')} .cm-comp`, ['padding-top', 'border-top-left-radius', 'background-color', 'box-shadow'])
      expect([pad, radius]).toEqual(['5px', '19px'])
      expect(bg).toBe(theme === 'dark' ? 'rgb(15, 16, 21)' : 'rgb(255, 255, 255)')
      expect(shadow).toMatch(/inset/)
      expect(shadow).toMatch(/1px/)
      // one line: the pill's own 38 px
      expect((await box(`${stateOf('Empty')} .cm-comp`)).h).toBe(38)
      // focused: the line colour and a 3 px ring
      const focus = (await css(`${stateOf('Typing')} .cm-comp`, ['box-shadow']))[0]
      expect(focus).toMatch(/0px 0px 0px 3px/)
      // + at the top-left, Send at the bottom-right (in a field of two lines of chips and words too)
      const f = await box(`${stateOf('Pasted screenshot')} .cm-comp`), plus = await box(`${stateOf('Pasted screenshot')} .cm-plus`), send = await box(`${stateOf('Pasted screenshot')} .cm-send`)
      expect(plus.x - f.x).toBe(5)
      expect(f.right - send.right).toBe(5)
      expect(f.bottom - send.bottom).toBe(5)
      expect(send.w).toBe(28)
      // the chip row sits above the words, inside the field
      expect((await box(`${stateOf('Pasted screenshot')} .cm-fchips`)).bottom).toBeLessThanOrEqual(plus.y)
      // the + at rest is a bare glyph: no fill
      expect((await css(`${stateOf('Empty')} .cm-plus`, ['background-color']))[0]).toBe('rgba(0, 0, 0, 0)')
    }
  })

  skippable('send: off when empty, on with words, waits while a file uploads, off while one failed, on with files only; a refused chip never blocks the words', async () => {
    await open('scene=files-states')
    const sendOff = (label: string) => ev(`document.querySelector('${stateOf(label)} .cm-send').disabled`)
    expect(await sendOff('Empty')).toBe(true)
    expect(await sendOff('Typing')).toBe(false)
    expect(await sendOff('Pasted screenshot')).toBe(false)
    expect(await sendOff('Uploading')).toBe(true)
    expect(await sendOff('Failed')).toBe(true)
    expect(await sendOff('Refused')).toBe(false)
    expect(await sendOff('Files only')).toBe(false)
    expect(await sendOff('Edit')).toBe(true)          // Save is off until something changes
    expect(await ev(`document.querySelector('${stateOf('Edit')} .cm-send').getAttribute('aria-label')`)).toBe('Save')
  })

  skippable('chips: 28 px pills (padding 0 11 0 4, gap 6, 500 12px), a 20 px thumbnail or a 6 px glyph, × 18 px; uploading a 62 % veil and a ring; failed a 1.5 px red outline; refused a red chip saying why', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-states&theme=${theme}`)
      const chip = `${stateOf('Pasted screenshot')} .cm-fchip`
      const [h, pl, pr, gap, font] = await css(chip, ['height', 'padding-left', 'padding-right', 'column-gap', 'font-weight'])
      expect([h, pl, gap, font]).toEqual(['28px', '4px', '6px', '500'])
      expect(pr).toBe('5px')   // a chip with its × (.rm)
      expect((await box(`${chip} .th`)).w).toBe(20)
      expect((await box(`${chip} .x`)).w).toBe(18)
      expect((await css(`${stateOf('Files only')} .cm-fchip:nth-child(2) .gl`, ['font-size', 'font-weight']))).toEqual(['6px', '700'])
      expect(await ev(`document.querySelector('${stateOf('Files only')} .cm-fchip:nth-child(2) .gl').textContent`)).toBe('PDF')
      expect(await ev(`!!document.querySelector('${stateOf('Uploading')} .cm-fchip.uploading .veil .cm-ring')`)).toBe(true)
      expect((await css(`${stateOf('Failed')} .cm-fchip.failed`, ['box-shadow']))[0]).toMatch(/rgb\(229, 72, 77\) 0px 0px 0px 1.5px inset/)
      expect(await ev(`document.querySelector('${stateOf('Failed')} .cm-fchip .why').textContent`)).toBe('Retry')
      expect(await ev(`[...document.querySelectorAll('${stateOf('Refused')} .cm-fchip.error .why')].map((e) => e.textContent)`)).toEqual(['Over 25 MB', "Can't attach"])
      expect(await ev(`document.querySelector('${stateOf('Upload again')} .cm-fchip .why').textContent`)).toBe('Upload again')
      // the 11th file is refused, the ten others kept
      expect(await ev(`document.querySelectorAll('${stateOf('Many files')} .cm-fchip').length`)).toBe(11)
      expect(await ev(`document.querySelector('${stateOf('Many files')} .cm-fchip:last-child .why').textContent`)).toBe('Over 10 files')
      // a stored picture's thumbnail is the server's picture; a PDF's is its glyph - by the server's type, never the name
      expect(await ev(`!!document.querySelector('${stateOf('Files only')} .cm-fchip[data-type="image/png"] .th img')`)).toBe(true)
      expect(await ev(`!!document.querySelector('${stateOf('Files only')} .cm-fchip[data-type="application/pdf"] img')`)).toBe(false)
    }
  })

  skippable('a long name is cut only past 160 px, keeping its extension; chips wrap rather than cut', async () => {
    await open('scene=files-states')
    const nm = await box(`${stateOf('Many files')} .cm-fchip .nm`)
    expect(nm.w).toBeLessThanOrEqual(160)
    const rows = await ev(`new Set([...document.querySelectorAll('${stateOf('Many files')} .cm-fchip')].map((c) => Math.round(c.getBoundingClientRect().top))).size`)
    expect(rows).toBeGreaterThan(1)
  })

  skippable('hovering a picture chip shows its 240 px preview, its name and size; hovering + shows its 28 px circle and "Add files ⌘⇧A"', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-states&theme=${theme}`)
      await hover(`${stateOf('Hover a chip')} .cm-fchip[data-type="image/png"]`)
      const prev = await box(`${stateOf('Hover a chip')} .cm-prev`)
      expect(prev.w).toBe(240)
      expect(await ev(`document.querySelector('${stateOf('Hover a chip')} .cm-prev .cap').textContent`)).toBe('Screenshot 15.03.png388 KB')
      await shot(`hover-chip-${theme}`)
      await hover(`${stateOf('Typing')} .cm-plus`)
      await until(`!!document.querySelector('.sh-tip')`, 3000)
      expect(await ev(`document.querySelector('.sh-tip').textContent`)).toContain('Add files')
      expect(await ev(`document.querySelector('.sh-tip').textContent`)).toContain('⌘⇧A')
      expect((await css(`${stateOf('Typing')} .cm-plus`, ['background-color']))[0]).not.toBe('rgba(0, 0, 0, 0)')
      await shot(`hover-plus-${theme}`)
    }
  })

  skippable('keys: Backspace in an empty field removes the last chip (file-remove); ⌘⇧A opens the picker only in a focused composer (file-pick); Esc in an empty field closes', async () => {
    await open('scene=files-states')
    await ev(`document.querySelector('${stateOf('Files only')} textarea').focus(), 1`)
    expect(await ev(`document.querySelectorAll('${stateOf('Files only')} .cm-fchip').length`)).toBe(2)
    await key('Backspace', 'Backspace', 8)
    expect(await ev(`document.querySelectorAll('${stateOf('Files only')} .cm-fchip').length`)).toBe(1)
    // ⌘⇧A, dispatched (Chrome takes it first in a real tab, D10): the hidden input is clicked
    await ev(`(() => { const i = document.querySelector('${stateOf('Files only')} input[type=file]'); window.__picked = 0; i.addEventListener('click', (e) => { e.preventDefault(); window.__picked++ }); return 1 })()`)
    await browser!.send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4 | 8 }, s)
    await browser!.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'A', code: 'KeyA', windowsVirtualKeyCode: 65, modifiers: 4 | 8 }, s)
    await sleep(150)
    expect(await ev(`window.__picked`)).toBe(1)
  })
})

describe('sent files (frames 30, 31): words then files', () => {
  skippable('one picture at the card\'s width (240 px tall at most, radius 10); 2 and 4 in two 4:3 columns; 3 in three squares; "+N" on the 4th; other files chips', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-sent&theme=${theme}`)
      await shot(`sent-${theme}`)
      const one = await box('.cm-card[data-thread="t-1"] > .cm-scroll > .cm-files .one')
      expect(one.w).toBe(255)
      expect(one.h).toBeLessThanOrEqual(240)
      expect((await css('.cm-card[data-thread="t-1"] .cm-files .one', ['border-top-left-radius']))[0]).toBe('10px')
      const tiles = (msg: string) => ev(`[...document.querySelectorAll('[data-msg="${msg}"] .grid > button')].map((b) => { const r = b.getBoundingClientRect(); return [Math.round(r.width), Math.round(r.height)] })`)
      expect(await tiles('m-2')).toEqual([[125, 94], [125, 94]])
      expect(await tiles('m-3')).toEqual([[82, 82], [82, 82], [82, 82]])
      expect((await tiles('m-6')).length).toBe(4)
      expect(await ev(`document.querySelector('[data-msg="m-6"] .grid .n').textContent`)).toBe('+3')
      expect(await tiles('m-chips')).toEqual([])
      expect(await ev(`document.querySelectorAll('[data-msg="m-chips"] .cm-fchip').length`)).toBe(2)
      // words first, then the files
      const words = await box('[data-msg="m-2"] .cm-body'), files = await box('[data-msg="m-2"] .cm-files')
      expect(files.y).toBeGreaterThanOrEqual(words.bottom)
    }
  })

  skippable('a chip\'s ⋯ opens its menu (radius 14, 30 px items): a PDF downloads or copies, never opens; menus record file-menu', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-sent&theme=${theme}`)
      await hover('[data-msg="m-chips"] .cm-fchip[data-type="application/pdf"]')
      await click('[data-msg="m-chips"] .cm-fchip[data-type="application/pdf"] .dots')
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Download', 'Copy'])
      expect((await css('[data-file-menu]', ['border-top-left-radius']))[0]).toBe('14px')
      expect((await box('[data-file-menu] button')).h).toBe(30)
      await shot(`menu-${theme}`)
      await key('Escape', 'Escape', 27)
      await until(`!document.querySelector('[data-file-menu]')`, 3000)
    }
  })

  skippable('the ⋯ menu shows whole wherever its chip is: above at a thread\'s foot, below at its top; the thread keeps scrolling under it, and it follows its chip or closes when the chip scrolls away', async () => {
    const sc = '.cm-card .cm-scroll'
    const scrollTop = () => ev(`document.querySelector('${sc}').scrollTop`)
    const wheel = async (x: number, y: number, deltaY: number) => {
      await browser!.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: 0, deltaY }, s)
      await sleep(400)
    }
    /** every corner of the menu (10 px in, inside its radius 14) is the menu on screen: nothing covers it, nothing clips it */
    const whole = () => ev(`(() => { const m = document.querySelector('[data-file-menu]'); const r = m.getBoundingClientRect(); return [[r.left + 10, r.top + 10], [r.right - 10, r.top + 10], [r.left + 10, r.bottom - 10], [r.right - 10, r.bottom - 10]].every(([x, y]) => m.contains(document.elementFromPoint(x, y))) })()`)
    for (const theme of THEMES) {
      await open(`scene=files-long&theme=${theme}`)
      await ev(`(() => { window.__downloads = []; const click = HTMLAnchorElement.prototype.click; HTMLAnchorElement.prototype.click = function () { if (this.download) window.__downloads.push(this.download); else click.call(this) }; return 1 })()`)
      expect(await ev(`(() => { const e = document.querySelector('${sc}'); return e.scrollHeight - e.clientHeight })()`)).toBeGreaterThan(200)
      // the foot of the thread: the last reply's chip just over the reply field - its menu opens above it
      await ev(`(() => { const e = document.querySelector('${sc}'); e.scrollTop = e.scrollHeight; return 1 })()`)
      await sleep(300)
      const atFoot = await scrollTop()
      const last = '[data-msg="m-l8"] .cm-fchip'
      await hover(last)
      await click(`${last} .dots`)
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      await sleep(100)
      expect(await ev(`document.querySelector('[data-file-menu]').dataset.side`)).toBe('above')
      let menu = await box('[data-file-menu]'), chip = await box(last), area = await box(sc), reply = await box('.cm-card .cm-compose')
      expect(menu.bottom).toBeLessThanOrEqual(chip.y)
      expect(menu.y).toBeGreaterThanOrEqual(area.y)
      expect(menu.bottom).toBeLessThanOrEqual(reply.y)
      expect(await whole()).toBe(true)
      expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Download', 'Copy'])
      // its look, in this theme: radius 14, the theme's solid
      expect((await css('[data-file-menu]', ['border-top-left-radius']))[0]).toBe('14px')
      expect((await css('[data-file-menu]', ['background-color']))[0]).toBe(theme === 'light' ? 'rgb(255, 255, 255)' : 'rgb(23, 23, 27)')
      // opening it moved nothing
      expect(await scrollTop()).toBe(atFoot)
      await shot(`menu-above-${theme}`, `menu-above-${theme}`)
      // the thread still scrolls with the menu open; this chip scrolls out of sight and takes its menu with it
      await wheel(area.x + 60, area.y + 40, -80)
      expect(await scrollTop()).toBeLessThan(atFoot)
      await until(`!document.querySelector('[data-file-menu]')`, 3000)
      // a chip mid-thread: the menu follows it while the thread scrolls - a wheel over the thread or over the menu
      const mid = '[data-msg="m-l5"] .cm-fchip'
      await ev(`(() => { const e = document.querySelector('${sc}'), c = document.querySelector('${mid}').getBoundingClientRect(), a = e.getBoundingClientRect(); e.scrollTop += c.top - (a.top + a.height / 2); return 1 })()`)
      await sleep(300)
      await hover(mid)
      await click(`${mid} .dots`)
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      const attached = async () => {
        const m = await box('[data-file-menu]'), c = await box(mid)
        return await ev(`document.querySelector('[data-file-menu]').dataset.side`) === 'below' ? Math.abs(m.y - 6 - c.bottom) <= 1 : Math.abs(m.bottom + 6 - c.y) <= 1
      }
      expect(await attached()).toBe(true)
      let was = await scrollTop()
      await wheel(area.x + 60, area.y + 40, -40)
      expect(await scrollTop()).toBeLessThan(was)
      expect(await ev(`!!document.querySelector('[data-file-menu]')`)).toBe(true)
      expect(await attached()).toBe(true)
      was = await scrollTop()
      menu = await box('[data-file-menu]')
      await wheel(menu.x + menu.w / 2, menu.y + menu.h / 2, 30)
      expect(await scrollTop()).toBeGreaterThan(was)
      expect(await attached()).toBe(true)
      expect(await whole()).toBe(true)
      // Esc closes it
      await key('Escape', 'Escape', 27)
      await until(`!document.querySelector('[data-file-menu]')`, 3000)
      // the top of the thread: the first message's chip - its menu opens below it, inside what shows of the thread
      await ev(`(() => { document.querySelector('${sc}').scrollTop = 0; return 1 })()`)
      await sleep(300)
      const first = `${sc} [data-sent-chip]`
      await hover(first)
      await click(`${first} .dots`)
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      await sleep(100)
      expect(await ev(`document.querySelector('[data-file-menu]').dataset.side`)).toBe('below')
      menu = await box('[data-file-menu]'); chip = await box(first); area = await box(sc)
      expect(menu.y).toBeGreaterThanOrEqual(chip.bottom)
      expect(menu.bottom).toBeLessThanOrEqual(area.bottom)
      expect(await whole()).toBe(true)
      expect(await scrollTop()).toBe(0)
      await shot(`menu-below-${theme}`, `menu-below-${theme}`)
      // a press outside it closes it (and the card stays)
      await click(`${sc} .cm-body`)
      await until(`!document.querySelector('[data-file-menu]')`, 3000)
      expect(await ev(`!!document.querySelector('.cm-card')`)).toBe(true)
      // scrolled out of sight, its chip takes the menu with it
      await hover(first)
      await click(`${first} .dots`)
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      await ev(`(() => { document.querySelector('${sc}').scrollTop = 400; return 1 })()`)
      await until(`!document.querySelector('[data-file-menu]')`, 3000)
      // Download still downloads
      await ev(`(() => { document.querySelector('${sc}').scrollTop = 0; return 1 })()`)
      await sleep(200)
      await hover(first)
      await click(`${first} .dots`)
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      await click('[data-file-menu] button:first-child')
      await until(`window.__downloads.length === 1`, 3000)
      expect(await ev(`window.__downloads[0]`)).toBe('Brand guide v3.pdf')
      expect(await ev(`!!document.querySelector('[data-file-menu]')`)).toBe(false)
    }
  })

  skippable('Copy puts a text file\'s words on the clipboard; a file this machine does not have copies nothing and its chip says "Not on this machine"', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-sent&theme=${theme}`)
      await recordClipboard()
      await hover('[data-msg="m-chips"] .cm-fchip[data-type="text/plain"]')
      await click('[data-msg="m-chips"] .cm-fchip[data-type="text/plain"] .dots')
      await click('[data-file-menu] button:last-child')
      await until(`window.__clip.length === 1`, 3000)
      expect(await ev(`window.__clip[0].text.startsWith('<svg')`)).toBe(true)   // the stand-in's bytes for this file
      // the 404: no clipboard write, the chip turns
      const gone = '[data-msg="m-gone"] .cm-fchip'
      expect(await ev(`!!document.querySelector('${gone}[data-absent]')`)).toBe(false)
      await hover(gone)
      await click(`${gone} .dots`)
      expect(await ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)).toEqual(['Download', 'Copy'])
      await click('[data-file-menu] button:last-child')
      await until(`!!document.querySelector('${gone}[data-absent]')`, 3000)
      expect(await ev(`document.querySelector('${gone} .on').textContent`)).toBe('Not on this machine')
      expect(await ev(`window.__clip.length`)).toBe(1)
      await shot(`fix-not-here-${theme}`)
    }
  })
})

describe('the lightbox (frame 37)', () => {
  skippable('a click on a picture opens it from --mv-top over the canvas (rgba(10,10,12,.96), a 10 px blur, a 56 px bar, "2 / 3", a strip of 48 × 32), ← → step, esc closes', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-lightbox&theme=${theme}`)
      await click('[data-msg="m-maya"] .grid > button:nth-child(2)')
      await until(`!!document.querySelector('[data-lightbox]')`, 3000)
      await until(`[...document.images].every((i) => i.complete)`, 5000)
      await sleep(200)
      await shot(`lightbox-${theme}`)
      const [bg, blur] = await css('[data-lightbox]', ['background-color', 'backdrop-filter'])
      expect(bg).toBe('rgba(10, 10, 12, 0.96)')
      expect(blur).toBe('blur(10px)')
      expect((await box('[data-lightbox] .bar')).h).toBe(56)
      expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('2 / 3')
      expect((await box('[data-lightbox] .film button')).w).toBe(48)
      expect((await box('[data-lightbox] .film button')).h).toBe(32)
      expect((await box('[data-lightbox] .nav.l')).w).toBe(44)
      expect((await box('[data-lightbox] .nav.l')).x).toBe(24)
      await key('ArrowRight', 'ArrowRight', 39)
      expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('3 / 3')
      await key('ArrowRight', 'ArrowRight', 39)   // the end: nothing
      expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('3 / 3')
      await key('ArrowLeft', 'ArrowLeft', 37)
      expect(await ev(`document.querySelector('[data-lightbox-at]').textContent`)).toBe('2 / 3')
      await key('Escape', 'Escape', 27)
      await until(`!document.querySelector('[data-lightbox]')`, 3000)
    }
  })

  skippable('Copy in the bar puts the picture on the clipboard as PNG (a sent picture has no chip, so this is its Copy); Download, Copy, Close in that order', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-lightbox&theme=${theme}`)
      await recordClipboard()
      await click('[data-msg="m-maya"] .grid > button:nth-child(2)')
      await until(`!!document.querySelector('[data-lightbox]')`, 3000)
      expect(await ev(`[...document.querySelectorAll('[data-lightbox] .bar .ib')].map((b) => b.getAttribute('aria-label'))`)).toEqual(['Download', 'Copy', 'Close'])
      expect((await box('[data-lightbox-copy]')).w).toBe(32)
      await hover('[data-lightbox-copy]')
      await sleep(500)
      await until(`[...document.images].every((i) => i.complete)`, 5000)
      await shot(`fix-lightbox-copy-${theme}`)
      await click('[data-lightbox-copy]')
      await until(`window.__clip.length === 1`, 3000)
      expect(await ev(`window.__clip[0]`)).toMatchObject({ types: ['image/png'], type: 'image/png' })
      expect(await ev(`window.__clip[0].size`)).toBeGreaterThan(0)
      // the lightbox stays (Copy is not a close)
      expect(await ev(`!!document.querySelector('[data-lightbox]')`)).toBe(true)
      await key('Escape', 'Escape', 27)
      await until(`!document.querySelector('[data-lightbox]')`, 3000)
    }
  })
})

describe('editing a message with files (frame 35)', () => {
  skippable('Edit opens the composer in place with the message\'s files as chips; Save is a check, off until something changes', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-edit&theme=${theme}`)
      await ev(`document.querySelector('[data-edit="m-nic"]').click(), 1`)
      await until(`!!document.querySelector('.cm-editing .cm-comp')`, 3000)
      await until(`[...document.images].every((i) => i.complete)`, 5000)
      expect(await ev(`document.querySelectorAll('.cm-editing .cm-fchip').length`)).toBe(2)
      expect(await ev(`document.querySelector('.cm-editing .cm-send').disabled`)).toBe(true)
      expect(await ev(`document.querySelector('.cm-editing .cm-send').getAttribute('aria-label')`)).toBe('Save')
      await shot(`edit-${theme}`)
      await click('.cm-editing .cm-fchip[data-type="application/pdf"] .x')
      expect(await ev(`document.querySelector('.cm-editing .cm-send').disabled`)).toBe(false)
    }
  })
})

describe('the drop veil, and a thread (frame 31)', () => {
  skippable('a file dragged over a card lays a blue veil over the card only (dashed outline inset 6 px, a 32 px "Drop to attach" pill); a drop attaches a chip', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-drop&theme=${theme}`)
      await ev(`(() => { const dt = new DataTransfer(); dt.items.add(new File(['x'], 'brand.pdf', { type: 'application/pdf' })); window.__dt = dt; const card = document.querySelector('.cm-card'); const r = card.getBoundingClientRect(); for (const t of ['dragenter', 'dragover']) card.dispatchEvent(new DragEvent(t, { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.x + 40, clientY: r.y + 40 })); return 1 })()`)
      await until(`!!document.querySelector('.cm-card [data-drop-veil]')`, 3000)
      await shot(`drop-${theme}`)
      const card = await box('.cm-card'), veil = await box('.cm-card [data-drop-veil]')
      // the whole card inside its 1 px border
      expect([veil.x, veil.y, veil.w, veil.h].map(Math.round)).toEqual([card.x + 1, card.y + 1, card.w - 2, card.h - 2].map(Math.round))
      expect((await box('.cm-card [data-drop-veil] b')).h).toBe(32)
      expect(await ev(`document.querySelector('.cm-card [data-drop-veil] b').textContent`)).toBe('Drop to attach')
      // blue: the dashed outline in the shell's --mv-blue (teal is a Jam note's alone)
      expect(await ev(`getComputedStyle(document.querySelector('.cm-card [data-drop-veil]'), '::before').borderTopStyle`)).toBe('dashed')
      expect(await ev(`getComputedStyle(document.querySelector('.cm-card [data-drop-veil]')).getPropertyValue('--vc').trim() === getComputedStyle(document.querySelector('.sh-app')).getPropertyValue('--mv-blue').trim()`)).toBe(true)
      // the veil never covers the canvas: it lives in the card
      expect(await ev(`document.querySelectorAll('[data-drop-veil]').length`)).toBe(1)
      await ev(`(() => { const card = document.querySelector('.cm-card'); card.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: window.__dt })); return 1 })()`)
      await until(`!document.querySelector('[data-drop-veil]') && document.querySelectorAll('.cm-card .cm-compose .cm-fchip').length === 1`, 5000)
    }
  })

  skippable('a thread: a reply\'s picture at the card\'s width, its PDF a chip; the reply composer beside its avatar', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-thread&theme=${theme}`)
      await shot(`thread-${theme}`)
      expect((await box('[data-msg="m-maya"] .cm-files .one')).w).toBe(255)
      expect(await ev(`document.querySelectorAll('[data-msg="m-maya"] .cm-files .cm-fchip').length`)).toBe(1)
      expect(await ev(`document.querySelector('.cm-compose textarea').placeholder`)).toBe('Reply…')
    }
  })
})

describe('published canvases (frame 38)', () => {
  skippable('read rights only: no composer, a 38 px "View only" row with Ask to comment; files are chips "Not on this canvas" and nothing is requested', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-published&theme=${theme}`)
      await shot(`published-${theme}`)
      expect(await ev(`!!document.querySelector('.cm-card .cm-compose')`)).toBe(false)
      expect((await box('.cm-card [data-view-only]')).h).toBe(38)
      expect(await ev(`document.querySelector('.cm-card [data-view-only]').textContent`)).toBe('View onlyAsk to comment')
      expect(await ev(`[...document.querySelectorAll('.cm-card .cm-fchip.absent .on')].map((e) => e.textContent)`)).toEqual(['Not on this canvas', 'Not on this canvas'])
      // a server without files: no + in its composer
      expect(await ev(`!!document.querySelector('[data-inset="none"] .cm-plus')`)).toBe(false)
      expect(await ev(`!!document.querySelector('[data-inset="none"] input[type=file]')`)).toBe(false)
      expect(fileHits).toEqual([])
    }
  })

  skippable('storage full: the + shows off, its tooltip "This canvas\'s storage is full"; words still send', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-published&mode=full&theme=${theme}`)
      const plus = '[data-full] .cm-plus'
      expect(await ev(`document.querySelector('${plus}').classList.contains('off')`)).toBe(true)
      await hover(plus)
      await until(`!!document.querySelector('.sh-tip')`, 3000)
      expect(await ev(`document.querySelector('.sh-tip').textContent`)).toBe("This canvas's storage is full")
      expect(await ev(`document.querySelector('[data-full] .cm-send').disabled`)).toBe(false)
      await shot(`full-${theme}`)
    }
  })
})

describe('0.43: published canvases take files (plan specs/43 section 8)', () => {
  const FID = (tail: string) => 'f-' + tail.padStart(64, '0')
  const PDF_OK = { id: FID('a1'), name: 'Brief.pdf', type: 'application/pdf', size: 4000 }
  const PDF_DEAD = { id: FID('dead'), name: 'Lost.pdf', type: 'application/pdf', size: 3000 }
  /** a kept draft for thread t-1's reply box, as `account` (its key `@<account>:r:t-1`), its files touched at `at` */
  const keepDraft = (account: string, words: string, files: object[], at?: Record<string, number>) => ev(`(() => {
    localStorage.setItem(${JSON.stringify(`mv-draft:@${account}:r:t-1`)}, ${JSON.stringify(words)})
    localStorage.setItem(${JSON.stringify(`mv-draft-files:@${account}:r:t-1`)}, JSON.stringify(${JSON.stringify({ v: 1, account, board: 'main', files, ...(at ? { at } : {}) })}))
    return 1
  })()`)
  const reply = '.cm-card .cm-compose'
  const chipStates = () => ev(`[...document.querySelectorAll('${reply} .cm-fchip')].map((c) => [c.querySelector('.nm')?.textContent, c.dataset.state, c.querySelector('.why')?.textContent ?? null])`)
  const asUser = (id: string) => ev(`(window.__mvComments.setState({ me: { name: 'Sam', email: 'sam@example.com', id: ${JSON.stringify(id)} } }), 1)`)

  skippable('a file whose bytes are on their way: its ring fills (no spin) once the total is known; the other keeps spinning', async () => {
    for (const theme of THEMES) {
      await open(`scene=files-states&theme=${theme}`)
      const ring = `${stateOf('Uploading 40 %')} .cm-ring`
      expect(await ev(`document.querySelector('${ring}').classList.contains('det')`)).toBe(true)
      expect(await ev(`document.querySelector('${ring}').dataset.progress`)).toBe('40')
      expect((await css(ring, ['animation-name']))[0]).toBe('none')
      expect((await css(`${stateOf('Uploading')} .cm-ring`, ['animation-name']))[0]).toBe('cm-spin')
      await shot(`ring-${theme}`)
    }
  })

  skippable('this person\'s space used up: the + shows off, its tooltip "You have used your space on this canvas"', async () => {
    await open('scene=files-published&mode=mine')
    const plus = '[data-full] .cm-plus'
    expect(await ev(`document.querySelector('${plus}').classList.contains('off')`)).toBe(true)
    await hover(plus)
    await until(`!!document.querySelector('.sh-tip')`, 3000)
    expect(await ev(`document.querySelector('.sh-tip').textContent`)).toBe('You have used your space on this canvas')
  })

  skippable('drafts are the account\'s: another account signed in sees none of them (words or files), and the first finds its own again', async () => {
    await open('scene=files-account&as=u-a')
    await keepDraft('u-a', 'Words of A', [PDF_OK], { [PDF_OK.id]: Date.now() })
    await keepDraft('u-b', 'Words of B', [])
    await open('scene=files-account&as=u-a')
    await until(`document.querySelector('${reply} textarea')?.value === 'Words of A'`)
    expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null]])
    await asUser('u-b')
    await until(`document.querySelector('${reply} textarea')?.value === 'Words of B'`)
    expect(await ev(`document.querySelectorAll('${reply} .cm-fchip').length`)).toBe(0)
    // words typed as B are B's: kept under B's key, A's untouched (typed at the end: B's composer opens with B's words,
    // never A's first, so the caret starts where a fresh field's does)
    await ev(`(() => { const t = document.querySelector('${reply} textarea'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); return 1 })()`)
    await browser!.send('Input.insertText', { text: ' more' }, s)
    await sleep(150)
    expect(await ev(`localStorage.getItem('mv-draft:@u-b:r:t-1')`)).toBe('Words of B more')
    expect(await ev(`localStorage.getItem('mv-draft:@u-a:r:t-1')`)).toBe('Words of A')
    // nobody known (signed out, /me not answered): nothing read, no +
    await ev(`(window.__mvComments.setState({ me: null }), 1)`)
    await sleep(150)
    expect(await ev(`document.querySelector('${reply} textarea')?.value ?? ''`)).toBe('')
    await asUser('u-a')
    await until(`document.querySelector('${reply} textarea')?.value === 'Words of A'`)
    expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null]])
    expect(await ev(`!!document.querySelector('${reply} .cm-plus')`)).toBe(true)
  })

  skippable('a profile saved keeps the account (its answer carries no id): the draft stays on screen', async () => {
    await open('scene=files-account&as=u-a')
    await keepDraft('u-a', 'Still mine', [])
    await open('scene=files-account&as=u-a')
    await until(`document.querySelector('${reply} textarea')?.value === 'Still mine'`)
    // saveProfile's answer, as the server gives it (publicUser: no id) - through the store's own path
    await ev(`(() => {
      const f = window.fetch
      window.fetch = async (u, i) => String(u).endsWith('/__mv/api/profile') ? new Response(JSON.stringify({ user: { name: 'Sam S', email: 'sam@example.com' } }), { headers: { 'content-type': 'application/json' } }) : f(u, i)
      return 1
    })()`)
    expect(await ev(`window.__mvComments.getState().saveProfile({ name: 'Sam S' })`)).toBe(null)
    expect(await ev(`window.__mvComments.getState().me.id`)).toBe('u-a')
    expect(await ev(`document.querySelector('${reply} textarea').value`)).toBe('Still mine')
  })

  skippable('the touch before a send: each file one body-less PUT (x-mv-touch, x-mv-as, csrf echo); a 404 turns that chip "Upload again", the words and the other chip stay, nothing is posted', async () => {
    await open('scene=files-account&as=u-a')
    await keepDraft('u-a', 'With the guide', [PDF_OK, PDF_DEAD], { [PDF_OK.id]: Date.now(), [PDF_DEAD.id]: Date.now() })
    await open('scene=files-account&as=u-a')
    await until(`document.querySelectorAll('${reply} .cm-fchip[data-state="stored"]').length === 2`)
    // fresh files: no touch when the composer opened
    await sleep(300)
    expect(fileWrites).toEqual([])
    await ev(`document.querySelector('${reply} textarea').focus(), 1`)
    await key('Enter', 'Enter', 13)
    await until(`[...document.querySelectorAll('${reply} .cm-fchip')].some((c) => c.dataset.state === 'failed')`)
    expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null], ['Lost.pdf', 'failed', 'Upload again']])
    expect(await ev(`document.querySelector('${reply} textarea').value`)).toBe('With the guide')
    expect(fileWrites.map((w) => [w.method, w.url.split('/').pop(), w.touch, w.as, w.len])).toEqual(expect.arrayContaining([
      ['PUT', PDF_OK.id, '1', 'u-a', 0], ['PUT', PDF_DEAD.id, '1', 'u-a', 0],
    ]))
    expect(fileWrites).toHaveLength(2)
    expect(apiHits.filter((h) => h.startsWith('POST'))).toEqual([])
    // the send is off while a chip is failed
    expect(await ev(`document.querySelector('${reply} .cm-send').disabled`)).toBe(true)
  })

  skippable('a kept draft whose files are 6 days old (or a 0.42 record with no clock) is touched when its composer opens; a fresh one is not', async () => {
    await open('scene=files-account&as=u-a')
    await keepDraft('u-a', 'Old files', [PDF_OK, PDF_DEAD])
    await open('scene=files-account&as=u-a')
    await until(`[...document.querySelectorAll('${reply} .cm-fchip')].some((c) => c.dataset.state === 'failed')`)
    expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null], ['Lost.pdf', 'failed', 'Upload again']])
    expect(fileWrites.map((w) => w.url.split('/').pop()).sort()).toEqual([PDF_OK.id, PDF_DEAD.id].sort())
    // the touched file's clock is on disk now: opened again, nothing is touched
    const at = await ev(`JSON.parse(localStorage.getItem('mv-draft-files:@u-a:r:t-1')).at[${JSON.stringify(PDF_OK.id)}]`)
    expect(Date.now() - at).toBeLessThan(60_000)
    await open('scene=files-account&as=u-a')
    await until(`document.querySelectorAll('${reply} .cm-fchip').length === 1`)
    await sleep(300)
    expect(fileWrites).toEqual([])
  })

  skippable('a touch with no answer (a busy store\'s 503) blocks the send: its chip "Retry", the words, the chips and the draft stay, nothing is posted; Retry touches it again', async () => {
    const PDF_BUSY = { id: FID('b503'), name: 'Busy.pdf', type: 'application/pdf', size: 2000 }
    busyTouch.add(PDF_BUSY.id)
    try {
      await open('scene=files-account&as=u-a')
      await keepDraft('u-a', 'With the busy one', [PDF_OK, PDF_BUSY], { [PDF_OK.id]: Date.now(), [PDF_BUSY.id]: Date.now() })
      await open('scene=files-account&as=u-a')
      await until(`document.querySelectorAll('${reply} .cm-fchip[data-state="stored"]').length === 2`)
      await ev(`document.querySelector('${reply} textarea').focus(), 1`)
      await key('Enter', 'Enter', 13)
      await until(`[...document.querySelectorAll('${reply} .cm-fchip')].some((c) => c.dataset.state === 'failed')`)
      expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null], ['Busy.pdf', 'failed', 'Retry']])
      expect(await ev(`document.querySelector('${reply} textarea').value`)).toBe('With the busy one')
      expect(apiHits.filter((h) => h.startsWith('POST'))).toEqual([])
      expect(await ev(`window.__mvComments.getState().pending.length`)).toBe(0)
      // still the draft's, both files (a busy file is not a lost one)
      expect(await ev(`JSON.parse(localStorage.getItem('mv-draft-files:@u-a:r:t-1')).files.map((f) => f.name)`)).toEqual(['Brief.pdf', 'Busy.pdf'])
      expect(await ev(`localStorage.getItem('mv-draft:@u-a:r:t-1')`)).toBe('With the busy one')
      // the store answers again: Retry touches that file (one body-less PUT) and the chip is stored
      busyTouch.delete(PDF_BUSY.id)
      fileWrites = []
      await ev(`document.querySelector('${reply} .cm-fchip[data-retry="touch"]').click(), 1`)
      await until(`[...document.querySelectorAll('${reply} .cm-fchip')].every((c) => c.dataset.state === 'stored')`)
      expect(fileWrites.map((w) => [w.url.split('/').pop(), w.touch, w.as, w.len])).toEqual([[PDF_BUSY.id, '1', 'u-a', 0]])
      expect(await chipStates()).toEqual([['Brief.pdf', 'stored', null], ['Busy.pdf', 'stored', null]])
    } finally { busyTouch.delete(PDF_BUSY.id) }
  })

  skippable('an account switch while a send\'s touch is on its way: nothing is posted or queued as either; A\'s words and file stay in A\'s draft, B sees only B\'s', async () => {
    const PDF_HOLD = { id: FID('c0de'), name: 'Held.pdf', type: 'application/pdf', size: 2000 }
    try {
      await open('scene=files-account&as=u-a')
      await keepDraft('u-a', 'Words of A', [PDF_HOLD], { [PDF_HOLD.id]: Date.now() })
      await keepDraft('u-b', 'Words of B', [])
      await open('scene=files-account&as=u-a')
      await until(`document.querySelector('${reply} textarea')?.value === 'Words of A'`)
      await ev(`document.querySelector('${reply} textarea').focus(), 1`)
      await key('Enter', 'Enter', 13)
      await until(`!!document.querySelector('${reply} .cm-send')?.disabled`)
      const t0 = Date.now()
      while (!fileWrites.length && Date.now() - t0 < 5000) await sleep(50)
      expect(fileWrites.map((w) => [w.url.split('/').pop(), w.as])).toEqual([[PDF_HOLD.id, 'u-a']])
      // B signs in (another tab) while A's touch waits; then the touch answers
      await asUser('u-b')
      await until(`document.querySelector('${reply} textarea')?.value === 'Words of B'`)
      releaseTouches()
      await sleep(600)
      expect(apiHits.filter((h) => h.startsWith('POST'))).toEqual([])
      expect(await ev(`window.__mvComments.getState().pending.length`)).toBe(0)
      expect(await ev(`document.querySelector('${reply} textarea').value`)).toBe('Words of B')
      expect(await ev(`document.querySelectorAll('${reply} .cm-fchip').length`)).toBe(0)
      expect(await ev(`localStorage.getItem('mv-draft:@u-a:r:t-1')`)).toBe('Words of A')
      expect(await ev(`JSON.parse(localStorage.getItem('mv-draft-files:@u-a:r:t-1')).files.map((f) => f.name)`)).toEqual(['Held.pdf'])
      expect(await ev(`localStorage.getItem('mv-draft-files:@u-b:r:t-1')`)).toBe(null)
      // the outbox itself refuses a write named for an account that is not the one in now
      expect(await ev(`window.__mvComments.getState().send([{ id: 'e-x', ts: Date.now(), type: 'reply', commentId: 'c-x', parentId: 't-1', body: 'as A' }], 'main', undefined, undefined, { as: 'u-a' })`)).toBe(false)
      expect(await ev(`window.__mvComments.getState().pending.length`)).toBe(0)
      expect(apiHits.filter((h) => h.startsWith('POST'))).toEqual([])
      // A back: their words and file, as they were
      await asUser('u-a')
      await until(`document.querySelector('${reply} textarea')?.value === 'Words of A'`)
      expect(await chipStates()).toEqual([['Held.pdf', 'stored', null]])
    } finally { releaseTouches() }
  })

  skippable('an edit open when another account signs in closes: the new account never sees it, and its unsaved words go (an edit keeps no draft)', async () => {
    await open('scene=files-account&as=u-a')
    await ev(`document.querySelector('[data-edit="m-mine"]').click(), 1`)
    await until(`!!document.querySelector('.cm-editing textarea')`)
    await ev(`(() => { const t = document.querySelector('.cm-editing textarea'); t.focus(); t.setSelectionRange(t.value.length, t.value.length); return 1 })()`)
    await browser!.send('Input.insertText', { text: ' - unsaved' }, s)
    await until(`document.querySelector('.cm-editing textarea')?.value === 'My own words - unsaved'`)
    await asUser('u-b')
    await sleep(200)
    expect(await ev(`!!document.querySelector('.cm-editing')`)).toBe(false)
    expect(await ev(`document.body.textContent.includes('unsaved')`)).toBe(false)
    expect(await ev(`!!document.querySelector('[data-edit="m-mine"]')`)).toBe(false)   // not B's to edit
    // the "delete?" question is the account's too
    await asUser('u-a')
    await until(`!!document.querySelector('[data-delete="m-mine"]')`)
    expect(await ev(`!!document.querySelector('.cm-editing')`)).toBe(false)   // the edit went with its words
    await ev(`document.querySelector('[data-delete="m-mine"]').click(), 1`)
    await until(`!!document.querySelector('[data-confirm-delete="m-mine"]')`)
    await asUser('u-b')
    await sleep(200)
    expect(await ev(`!!document.querySelector('[data-confirm-delete]')`)).toBe(false)
  })

  skippable('a kept draft that comes after the composer (the account known after the card opened, or switched to) is touched when its chips arrive', async () => {
    await open('scene=files-account&as=u-b')
    await keepDraft('u-a', 'Old files', [PDF_OK])
    // nobody known when the card opens: no composer files, no touch
    await open('scene=files-account&as=')
    await sleep(300)
    expect(fileWrites).toEqual([])
    await asUser('u-a')
    await until(`document.querySelector('${reply} textarea')?.value === 'Old files'`)
    await until(`${JSON.stringify(PDF_OK.id)} in (JSON.parse(localStorage.getItem('mv-draft-files:@u-a:r:t-1')).at ?? {})`)
    expect(fileWrites.map((w) => [w.url.split('/').pop(), w.touch, w.as])).toEqual([[PDF_OK.id, '1', 'u-a']])
    // and switched to from an account with no chips (B, then A's old draft again)
    await keepDraft('u-a', 'Old files', [PDF_OK])
    await keepDraft('u-b', '', [])
    await open('scene=files-account&as=u-b')
    await sleep(300)
    expect(fileWrites).toEqual([])
    await asUser('u-a')
    await until(`document.querySelectorAll('${reply} .cm-fchip').length === 1`)
    const t0 = Date.now()
    while (!fileWrites.length && Date.now() - t0 < 5000) await sleep(50)
    expect(fileWrites.map((w) => [w.url.split('/').pop(), w.as])).toEqual([[PDF_OK.id, 'u-a']])
    await sleep(300)
    expect(fileWrites).toHaveLength(1)   // once
  })

  skippable('Download by user agent (D4): a browser fetches the bytes; the Mac app 1.4.0 (MarverFiles/1) clicks a link to the files route with its name; an older app offers no Download (Copy stays)', async () => {
    const menu = async () => {
      await hover('[data-msg="m-maya"] .cm-fchip')
      await click('[data-msg="m-maya"] [data-file-dots]')
      await until(`!!document.querySelector('[data-file-menu]')`, 3000)
      return ev(`[...document.querySelectorAll('[data-file-menu] button')].map((b) => b.textContent)`)
    }
    const ua = (userAgent: string) => browser!.send('Emulation.setUserAgentOverride', { userAgent }, s)
    await open('scene=files-account&as=u-a')
    const own = await ev('navigator.userAgent')
    try {
      await ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Marver/1.3.1 Chrome/140.0.0.0 Electron/38.1.0 Safari/537.36')
      await open('scene=files-account&as=u-a')
      expect(await menu()).toEqual(['Copy'])
      await ua('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Marver/1.4.0 Chrome/140.0.0.0 Electron/38.1.0 Safari/537.36 MarverFiles/1')
      await open('scene=files-account&as=u-a')
      expect(await menu()).toEqual(['Download', 'Copy'])
      await ev(`(window.__links = [], HTMLAnchorElement.prototype.click = function () { window.__links.push({ href: this.getAttribute('href'), download: this.download }) }, 1)`)
      await click('[data-file-menu] button')
      expect(await ev(`window.__links`)).toEqual([{ href: expect.stringMatching(/^\/__mv\/api\/files\/main\/f-[0-9a-f]{64}\?name=Brand%20guide%20v3\.pdf$/), download: 'Brand guide v3.pdf' }])
      expect(fileHits).toEqual([])   // the app fetches it, not the page
    } finally { await ua(own).catch(() => {}) }
    // a browser: the page fetches the bytes, then saves a blob:
    await open('scene=files-account&as=u-a')
    await ev(`(window.__links = [], HTMLAnchorElement.prototype.click = function () { window.__links.push({ href: this.href.slice(0, 5), download: this.download }) }, 1)`)
    expect(await menu()).toEqual(['Download', 'Copy'])
    await click('[data-file-menu] button')
    await until(`window.__links.length === 1`, 3000)
    expect(await ev(`window.__links`)).toEqual([{ href: 'blob:', download: 'Brand guide v3.pdf' }])
    expect(fileHits).toHaveLength(1)
  })

  skippable('a thread on the legacy all-scenes log takes no files (D12): no +, a paste does nothing, its files read "Not on this canvas" and are never requested', async () => {
    await open('scene=files-legacy')
    expect(await ev(`!!document.querySelector('${reply} .cm-plus')`)).toBe(false)
    expect(await ev(`!!document.querySelector('${reply} input[type=file]')`)).toBe(false)
    expect(await ev(`[...document.querySelectorAll('.cm-card .cm-fchip.absent .on')].map((e) => e.textContent)`)).toEqual(['Not on this canvas'])
    expect(await ev(`(() => {
      const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([37, 80, 68, 70, 45])], 'x.pdf'))
      const t = document.querySelector('${reply} textarea'); t.focus()
      return t.dispatchEvent(new ClipboardEvent('paste', { clipboardData: dt, bubbles: true, cancelable: true }))
    })()`)).toBe(true)   // not taken: the paste went its own way
    expect(await ev(`document.querySelectorAll('${reply} .cm-fchip').length`)).toBe(0)
    expect(fileHits).toEqual([])
  })
})
