import { describe, expect, it } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { spawn } from 'node:child_process'
import { archiveBoardFor, isVersionScene, keepVersion, pinPending, pinVersion, readMarker, releaseVersion, retitle, rewriteRefs, sceneFingerprint, versionBrief, versionScenes, versionsOf, takeVersionLock, withVersionLock } from '../src/server/versions.ts'
import { extractMeta, scanFrames, sceneBrief } from '../src/server/manifest.ts'
import { loadGeoContext, readGeoBoard } from '../src/server/board-geometry.ts'
import { lintBoard } from '../src/shared/board-lint.ts'
import { freshFrames, initMarks, observe, resetMarksMemory } from '../src/server/marks.ts'

/**
 * Versions kept by Marver (0.44, spec 44 V): the pure parts on temp folders - numbering, what the copy rewrites,
 * what it leaves out, the take / skip / join rule, the archive board, the lock across processes, a crash between the
 * rename and the board write, and a target made by hand while the copy was built.
 */

const VERSIONS = join(import.meta.dirname, '..', 'src', 'server', 'versions.ts')
const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'mv-versions-'))
  const put = (rel: string, body: string | object) => {
    const f = join(root, rel)
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, typeof body === 'string' ? body : JSON.stringify(body, null, 2) + '\n')
  }
  const read = (rel: string) => readFileSync(join(root, rel), 'utf8')
  const board = (name: string) => JSON.parse(read(`design/boards/${name}.json`))
  return { root, put, read, board, done: () => rmSync(root, { recursive: true, force: true }) }
}
const frame = (title: string, extra = '') => `export const meta = { title: '${title}' }\nexport default () => <main data-goto="demo/b">${title}${extra}</main>\n`
/** a scene `demo` with two frames, a layout and a brief */
const demo = (s: ReturnType<typeof setup>) => {
  s.put('design/scenes/demo/a.tsx', frame('Cart'))
  s.put('design/scenes/demo/b.tsx', frame('Pay'))
  s.put('design/scenes/demo/_layout.tsx', "import './_kit'\nexport default ({ children }) => children\n")
  s.put('design/scenes/demo/_brief.md', '---\ntitle: "Checkout"\n---\n\nThe checkout flow.\n')
}

describe('versions: numbering and what the copy rewrites', () => {
  it('v1 the first time; the next free number after v0, v1, v2', async () => {
    const s = setup(); demo(s)
    const r = await keepVersion(s.root, 'demo')
    expect(r).toMatchObject({ scene: 'demo', n: 1, board: 'archive', how: 'took', frames: ['demo-v1/a', 'demo-v1/b'] })
    const t = setup(); demo(t)
    for (const n of [0, 1, 2]) t.put(`design/scenes/demo-v${n}/a.tsx`, frame(`Cart · v${n}`))
    t.put('design/scenes/demo/a.tsx', frame('Cart', ' changed'))   // newer than every version (mtime rule: no marker)
    utimesSync(join(t.root, 'design/scenes/demo/a.tsx'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    expect(await keepVersion(t.root, 'demo')).toMatchObject({ n: 3, how: 'took' })
    s.done(); t.done()
  })

  it('links into the scene lead into the version - each quote, goto: and meta.of; imports and a longer scene name untouched', () => {
    const src = [
      `<a data-goto="demo/b">`, `<a data-goto='demo/b'>`, 'goTo(`demo/b`)', '[next](goto:demo/b)', `export const meta = { of: "demo/group" }`,
      `import { Kit } from '../demo/_kit'`, `import x from './_kit'`, `<a data-goto="demo-proposal/b">`, `<a data-goto="ads/b">`,
    ].join('\n')
    expect(rewriteRefs(src, 'demo', 'demo-v2').split('\n')).toEqual([
      `<a data-goto="demo-v2/b">`, `<a data-goto='demo-v2/b'>`, 'goTo(`demo-v2/b`)', '[next](goto:demo-v2/b)', `export const meta = { of: "demo-v2/group" }`,
      `import { Kit } from '../demo/_kit'`, `import x from './_kit'`, `<a data-goto="demo-proposal/b">`, `<a data-goto="ads/b">`,
    ])
    expect(rewriteRefs(`<a data-goto="ads-proposal/x">`, 'ads', 'ads-v1')).toBe(`<a data-goto="ads-proposal/x">`)
  })

  it('a literal title gets " · vN"; a computed one, one already suffixed, or one it cannot read back are left as they were', () => {
    const lit = retitle(`export const meta = { viewport: 'mobile', title: 'Cart' }\nexport default () => null\n`, 2)!
    expect(extractMeta(lit).title).toBe('Cart · v2')
    expect(extractMeta(lit).viewport).toBe('mobile')
    expect(retitle(`export const meta = { title: 'Draft ' + phase }\n`, 2)).toBeNull()
    expect(retitle('export const meta = { title: `Draft ${phase}` }\n', 2)).toBeNull()
    expect(retitle(`export const meta = { title: 'Cart · v1' }\n`, 2)).toBeNull()
    expect(retitle(`export default () => null\n`, 2)).toBeNull()
    // a nested title comes first: the rewrite would change the wrong one, so the file stays as it was
    expect(retitle(`export const meta = { extra: { title: 'inner' }, title: 'Cart' }\n`, 2)).toBeNull()
  })

  it('the version: rewritten links and titles, its brief titled and saying when and why, its marker; drawings, links and dot files left out', async () => {
    const s = setup(); demo(s)
    s.put('design/scenes/demo/sketch.excalidraw', '{"type":"excalidraw"}')
    s.put('design/scenes/demo/sketch.note.md', 'a drawing note')
    s.put('design/scenes/demo/a.note.md', 'a frame note')
    s.put('design/scenes/demo/.tmp-thing', 'scratch')
    s.put('design/scenes/demo/variants/x.tsx', frame('Variant X'))
    s.put('design/other.txt', 'outside')
    symlinkSync(join(s.root, 'design/other.txt'), join(s.root, 'design/scenes/demo/linked.txt'))
    const at = new Date(2026, 11, 4, 11, 26).getTime()
    const r = await keepVersion(s.root, 'demo', { before: 'Quieter save button', now: at })
    expect(r).toMatchObject({ n: 1, frames: ['demo-v1/a', 'demo-v1/b', 'demo-v1/variants/x'] })
    const v = 'design/scenes/demo-v1'
    expect(s.read(`${v}/a.tsx`)).toContain('data-goto="demo-v1/b"')
    expect(extractMeta(s.read(`${v}/a.tsx`)).title).toBe('Cart · v1')
    expect(extractMeta(s.read(`${v}/variants/x.tsx`)).title).toBe('Variant X · v1')
    expect(s.read(`${v}/_layout.tsx`)).toBe("import './_kit'\nexport default ({ children }) => children\n")
    expect(s.read(`${v}/a.note.md`)).toBe('a frame note')
    for (const gone of ['sketch.excalidraw', 'sketch.note.md', '.tmp-thing', 'linked.txt']) expect(existsSync(join(s.root, v, gone)), gone).toBe(false)
    expect(sceneBrief(s.root, 'demo-v1')).toMatchObject({ title: 'Checkout · v1', description: 'Kept by Marver on 4 Dec 2026 at 11:26, before the Live Jam round "Quieter save button". Shared files outside this folder are live, not frozen.' })
    expect(s.read(`${v}/_brief.md`)).toContain('The checkout flow.')
    expect(readMarker(s.root, 'demo-v1')).toMatchObject({ base: 'demo', n: 1, at, before: 'Quieter save button', board: 'archive', pinned: true, fingerprint: await sceneFingerprint(s.root, 'demo') })
    // the live scene is untouched
    expect(s.read('design/scenes/demo/a.tsx')).toBe(frame('Cart'))
    expect(isVersionScene(s.root, 'demo-v1')).toBe(true)
    expect(isVersionScene(s.root, 'demo')).toBe(false)
    s.done()
  })

  it('a chat round with no Live Jam round named, and a scene with no brief, get a brief of their own', () => {
    expect(versionBrief(null, 'demo', 3, new Date(2026, 0, 2, 9, 5).getTime())).toBe('---\ntitle: "demo · v3"\n---\n\nKept by Marver on 2 Jan 2026 at 09:05, before a round in chat. Shared files outside this folder are live, not frozen.\n')
  })

  it('a scene over the cap is refused with a reason; so are a version and the archive', async () => {
    const s = setup(); demo(s)
    expect(await keepVersion(s.root, 'demo', { cap: 10 })).toEqual({ scene: 'demo', error: 'the scene folder is over 200 MB' })
    expect(existsSync(join(s.root, 'design/scenes/demo-v1'))).toBe(false)
    await keepVersion(s.root, 'demo')
    expect(await keepVersion(s.root, 'demo-v1')).toMatchObject({ error: expect.stringMatching(/kept version/) })
    expect(await keepVersion(s.root, 'archive')).toMatchObject({ error: expect.stringMatching(/not a scene/) })
    s.done()
  })

  it('a version is recognised by its marker, or by its name beside its base', () => {
    const s = setup(); demo(s)
    s.put('design/scenes/demo-v4/a.tsx', frame('Cart'))      // a chat version, base present
    s.put('design/scenes/ios-v2/a.tsx', frame('A'))          // no base: an ordinary scene
    s.put('design/scenes/gone-v1/_version.json', { base: 'gone', n: 1, at: 1, fingerprint: 'x', board: 'archive', pinned: true })
    expect([...versionScenes(s.root)].sort()).toEqual(['demo-v4', 'gone-v1'])
    expect(isVersionScene(s.root, 'ios-v2')).toBe(false)
    expect(isVersionScene(s.root, 'gone-v1')).toBe(true)
    s.done()
  })
})

describe('versions: one per round (R6) - take, skip, join', () => {
  it('unchanged keeps none; a change, a new file or a deletion takes the next; a drawing changing alone is no change', async () => {
    const s = setup(); demo(s)
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 1, how: 'took' })
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 1, how: 'unchanged', frames: ['demo-v1/a', 'demo-v1/b'] })
    s.put('design/scenes/demo/sketch.excalidraw', '{}')
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 1, how: 'unchanged' })
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' bigger'))
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 2, how: 'took' })
    rmSync(join(s.root, 'design/scenes/demo/b.tsx'))
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 3, how: 'took', frames: ['demo-v3/a'] })
    expect(versionsOf(s.root, 'demo')).toEqual([1, 2, 3])
    s.done()
  })

  it('a run beside a running holder joins its version; a holder no longer running does not hold it; `join` names one', async () => {
    const s = setup(); demo(s)
    const running = new Set(['A'])
    const is = (h: { batch: string }) => running.has(h.batch)
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'A', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'took' })
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' half-done by A'))
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'B', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'joined' })
    expect(readMarker(s.root, 'demo-v1')!.holders!.map((h) => h.batch)).toEqual(['A', 'B'])
    running.clear()
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'C', pid: process.pid }, running: is })).toMatchObject({ n: 2, how: 'took' })
    // a rerun of a card whose run kept v1: v1, though the scene changed since
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' changed again'))
    expect(await keepVersion(s.root, 'demo', { join: 1 })).toMatchObject({ n: 1, how: 'joined' })
    // a version gone since is not joined
    expect(await keepVersion(s.root, 'demo', { join: 7 })).toMatchObject({ n: 3, how: 'took' })
    // let go: the marker forgets it
    await releaseVersion(s.root, 'demo', 2, 'C')
    expect(readMarker(s.root, 'demo-v2')!.holders).toBeUndefined()
    s.done()
  })
})

describe('versions: who holds a version (Codex r1 #3, #4)', () => {
  it('r1 #3: a run that starts from a chat version (no marker) holds it too - a batch beside it joins it, never keeps its half-done edits', async () => {
    const s = setup(); demo(s)
    // v1 made in chat before 0.44: no marker, its files newer than the live scene's (the mtime rule: unchanged)
    for (const f of ['a.tsx', 'b.tsx', '_layout.tsx']) s.put(`design/scenes/demo-v1/${f}`, s.read(`design/scenes/demo/${f}`))
    const later = new Date(Date.now() + 60_000)
    for (const f of ['a.tsx', 'b.tsx', '_layout.tsx']) utimesSync(join(s.root, 'design/scenes/demo-v1', f), later, later)
    const running = new Set(['A', 'B'])
    const is = (h: { batch: string }) => running.has(h.batch)
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'A', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'unchanged' })
    // A edits one frame; B starts on another frame of the scene
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' half-done by A'))
    utimesSync(join(s.root, 'design/scenes/demo/a.tsx'), new Date(Date.now() + 120_000), new Date(Date.now() + 120_000))
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'B', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'joined' })
    expect(versionsOf(s.root, 'demo')).toEqual([1])
    expect(readMarker(s.root, 'demo-v1')!.holders!.map((h) => h.batch)).toEqual(['A', 'B'])
    s.done()
  })

  it('r1 #4: a retry holding an older version - a batch starting beside it joins THAT version, not the newest', async () => {
    const s = setup(); demo(s)
    const running = new Set<string>()
    const is = (h: { batch: string }) => running.has(h.batch)
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'R0', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'took' })
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' after the first run'))
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'X', pid: process.pid }, running: is })).toMatchObject({ n: 2, how: 'took' })
    s.put('design/scenes/demo/b.tsx', frame('Pay', ' after X'))
    // the failed card retried: it joins the v1 its first run kept, and runs
    running.add('R')
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'R', pid: process.pid }, running: is, join: 1 })).toMatchObject({ n: 1, how: 'joined' })
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' half-done by the retry'))
    // a batch starting while the retry edits joins v1 - the version a running batch holds
    running.add('C')
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'C', pid: process.pid }, running: is })).toMatchObject({ n: 1, how: 'joined' })
    expect(versionsOf(s.root, 'demo')).toEqual([1, 2])
    expect(readMarker(s.root, 'demo-v1')!.holders!.map((h) => h.batch)).toEqual(['R', 'C'])
    // once none runs, the next round keeps a version of its own
    running.clear()
    expect(await keepVersion(s.root, 'demo', { holder: { batch: 'D', pid: process.pid }, running: is })).toMatchObject({ n: 3, how: 'took' })
    s.done()
  })
})

describe('versions: the archive board', () => {
  it('archive.json made the first time - in the archive folder when there is one - with a band per version, oldest first', async () => {
    const s = setup(); demo(s)
    s.put('design/boards/_folders.json', { version: 1, folders: [{ name: 'archive', order: 9, type: 'archive' }] })
    await keepVersion(s.root, 'demo')
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' v2'))
    await keepVersion(s.root, 'demo')
    const b = s.board('archive')
    expect(b).toMatchObject({ name: 'archive', type: 'archive', auto: false, folder: 'archive' })
    expect(b.nodes).toEqual([{ frame: 'demo-v1/a' }, { frame: 'demo-v1/b' }, { frame: 'demo-v2/a' }, { frame: 'demo-v2/b' }])
    expect(b.layout.rows).toEqual([['demo-v1'], { space: 4 }, ['demo-v2']])
    expect(b.layout.scenes['demo-v1']).toEqual({ rows: [['a', 'b']] })
    s.done()
  })

  it('the archive board that holds the newest version, else archive; the live scene\'s recipe; a variant group one atom', async () => {
    const s = setup(); demo(s)
    s.put('design/scenes/demo/c.tsx', `export const meta = { title: 'C1', of: 'pay' }\nexport default () => null\n`)
    s.put('design/scenes/demo/d.tsx', `export const meta = { title: 'C2', of: 'pay' }\nexport default () => null\n`)
    expect(archiveBoardFor(s.root, 'demo')).toBe('archive')
    s.put('design/boards/deck-archive.json', { version: 1, name: 'deck-archive', type: 'archive', layout: { rows: [] }, nodes: [{ frame: 'demo-v1/a' }] })
    s.put('design/scenes/demo-v1/a.tsx', frame('Cart · v1'))
    expect(archiveBoardFor(s.root, 'demo')).toBe('deck-archive')
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' newer'))
    utimesSync(join(s.root, 'design/scenes/demo/a.tsx'), new Date(Date.now() + 60_000), new Date(Date.now() + 60_000))
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 2, board: 'deck-archive' })
    expect(s.board('deck-archive').layout.scenes['demo-v2']).toEqual({ rows: [['a', 'b', 'pay']] })
    // the live scene's own recipe, from the first board that has one
    s.put('design/boards/main.json', { version: 1, name: 'main', layout: { rows: [['demo']], scenes: { demo: { rows: [['b', 'a'], ['pay']] } } }, nodes: [] })
    s.put('design/scenes/demo/b.tsx', frame('Pay', ' newer'))
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 3, board: 'deck-archive' })
    expect(s.board('deck-archive').layout.scenes['demo-v3']).toEqual({ rows: [['b', 'a'], ['pay']] })
    expect(s.board('main').nodes).toEqual([])   // a live board is never written
    s.done()
  })

  it('a board in columns gets nodes only; an auto board is left as it is', async () => {
    const s = setup(); demo(s)
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { columns: [['old']] }, nodes: [] })
    await keepVersion(s.root, 'demo')
    expect(s.board('archive')).toEqual({ version: 1, name: 'archive', layout: { columns: [['old']] }, nodes: [{ frame: 'demo-v1/a' }, { frame: 'demo-v1/b' }] })
    const t = setup(); demo(t)
    t.put('design/boards/archive.json', { version: 1, name: 'archive', auto: true })
    await keepVersion(t.root, 'demo')
    expect(t.board('archive')).toEqual({ version: 1, name: 'archive', auto: true })
    expect(readMarker(t.root, 'demo-v1')!.pinned).toBe(true)
    s.done(); t.done()
  })
})

describe('versions: a variant pair with a bare meta.of (the form the run rules teach)', () => {
  it('kept as a version, the live pair and the version\'s copy each stay grouped in their own scene; the live board and the archive band read the group as one atom', async () => {
    const s = setup()
    const v = (title: string, k: string) => `export const meta = { title: '${title}', of: 'cart', variant: '${k}' }\nexport default () => <main>${title}</main>\n`
    s.put('design/scenes/checkout/pay.tsx', frame('Pay'))
    s.put('design/scenes/checkout/cart-a.tsx', v('Cart', 'a'))
    s.put('design/scenes/checkout/cart-b.tsx', v('Cart, bolder', 'b'))
    s.put('design/boards/shop.json', { version: 1, name: 'shop', layout: { rows: [['checkout']], scenes: { checkout: { rows: [['pay', { space: 2 }, 'cart']] } } },
      nodes: ['checkout/pay', 'checkout/cart-a', 'checkout/cart-b'].map((f) => ({ frame: f })) })
    expect(await keepVersion(s.root, 'checkout')).toMatchObject({ n: 1, how: 'took', board: 'archive' })
    const groups = Object.fromEntries(scanFrames(s.root).frames.map((f) => [f.id, [f.variantGroup, f.variant]]))
    expect(groups).toMatchObject({
      'checkout/cart-a': ['checkout/cart', 'a'], 'checkout/cart-b': ['checkout/cart', 'b'],
      'checkout-v1/cart-a': ['checkout-v1/cart', 'a'], 'checkout-v1/cart-b': ['checkout-v1/cart', 'b'],
    })
    expect(s.board('archive').layout.scenes['checkout-v1']).toEqual({ rows: [['pay', { space: 2 }, 'cart']] })
    const ctx = await loadGeoContext(s.root)
    for (const b of ['shop', 'archive']) {
      const g = readGeoBoard(ctx, b)
      expect(lintBoard(g.input, g.lint).filter((f) => f.check === 'recipe' || f.check === 'alternatives')).toEqual([])
    }
    s.done()
  })
})

describe('versions: the lock, a crash, a target made by hand', () => {
  it('a `marver version` in another process and a run here at once make ONE version', async () => {
    const s = setup(); demo(s)
    // big enough that the copy takes a moment
    for (let i = 0; i < 60; i++) s.put(`design/scenes/demo/f${i}.tsx`, frame(`F${i}`, 'x'.repeat(20_000)))
    const child = spawn(process.execPath, ['--input-type=module', '-e', `const v = await import(${JSON.stringify(VERSIONS)}); const r = await v.keepVersion(${JSON.stringify(s.root)}, 'demo'); process.stdout.write(JSON.stringify(r))`], { stdio: ['ignore', 'pipe', 'pipe'] })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    const there = new Promise<void>((done) => child.on('close', () => done()))
    const here = await keepVersion(s.root, 'demo')
    await there
    const other = JSON.parse(out)
    expect(versionsOf(s.root, 'demo')).toEqual([1])
    expect([('how' in here) && here.how, other.how].sort()).toEqual(['took', 'unchanged'])
    expect(existsSync(join(s.root, 'design/.local/jam/versions/demo.lock'))).toBe(false)
    s.done()
  }, 30_000)

  it('a lock whose process is dead is taken back; one a live process holds is waited for, never taken for its age', async () => {
    const s = setup(); demo(s)
    mkdirSync(join(s.root, 'design/.local/jam/versions'), { recursive: true })
    const lock = join(s.root, 'design/.local/jam/versions/demo.lock')
    writeFileSync(lock, '999999 deadbeef')
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 1, how: 'took' })
    const sleeper = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { stdio: 'ignore' })
    writeFileSync(lock, `${sleeper.pid} cafe`)
    const old = new Date(Date.now() - 3_600_000)
    utimesSync(lock, old, old)
    expect(await keepVersion(s.root, 'demo', { wait: 300 })).toEqual({ scene: 'demo', error: 'another version of demo is being kept - try again' })
    expect(readFileSync(lock, 'utf8')).toBe(`${sleeper.pid} cafe`)
    sleeper.kill()
    await new Promise((r) => sleeper.on('exit', r))
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 1, how: 'unchanged' })
    s.done()
  }, 30_000)

  it('r1 #1: two takers find one dead holder at once - only one gets in; the other waits for it, never takes its fresh lock', async () => {
    const s = setup(); demo(s)
    mkdirSync(join(s.root, 'design/.local/jam/versions'), { recursive: true })
    writeFileSync(join(s.root, 'design/.local/jam/versions/demo.lock'), '999999 deadbeef')
    // two processes (pids 101 and 102, both alive) - the dead holder is 999999
    const alive = (pid: number) => pid === 101 || pid === 102
    let inside = 0, most = 0, aIn: () => void = () => {}
    const aEntered = new Promise<void>((r) => { aIn = r })
    const enter = async (release: () => Promise<void>, onIn?: () => void) => {
      inside++; most = Math.max(most, inside); onIn?.()
      await new Promise((r) => setTimeout(r, 200))
      inside--; await release()
    }
    // B read the dead lock and is about to remove it - it is held there until A got in (or a while passed)
    let paused = false
    const b = takeVersionLock(s.root, 'demo', 5_000, { pid: 102, alive, beforeRob: async () => {
      if (paused) return
      paused = true
      await Promise.race([aEntered, new Promise((r) => setTimeout(r, 400))])
    } }).then((rel) => enter(rel))
    await new Promise((r) => setTimeout(r, 20))
    const a = takeVersionLock(s.root, 'demo', 5_000, { pid: 101, alive }).then((rel) => enter(rel, aIn))
    await Promise.all([a, b])
    expect(most).toBe(1)
    expect(existsSync(join(s.root, 'design/.local/jam/versions/demo.lock'))).toBe(false)
    expect(readdirSync(join(s.root, 'design/.local/jam/versions'))).toEqual([])
    s.done()
  })

  it('in one process the calls take turns', async () => {
    const s = setup(); demo(s)
    const order: string[] = []
    await Promise.all([
      withVersionLock(s.root, 'demo', 1000, async () => { order.push('a+'); await new Promise((r) => setTimeout(r, 50)); order.push('a-') }),
      withVersionLock(s.root, 'demo', 1000, async () => { order.push('b+'); order.push('b-') }),
    ])
    expect(order).toEqual(['a+', 'a-', 'b+', 'b-'])
    s.done()
  })

  it('R4: renamed, its board write failed - the run goes on; the next round takes v2 AND v1 is pinned first, on its board', async () => {
    const s = setup(); demo(s)
    s.put('design/boards/archive.json', '{ not json')
    const r = await keepVersion(s.root, 'demo')
    expect(r).toMatchObject({ n: 1, how: 'took', unpinned: 'design/boards/archive.json is not a board' })
    expect(readMarker(s.root, 'demo-v1')).toMatchObject({ board: 'archive', pinned: false })
    // the run changes the scene; the human fixes the board
    s.put('design/scenes/demo/a.tsx', frame('Cart', ' after the run'))
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { rows: [] }, nodes: [] })
    expect(await keepVersion(s.root, 'demo')).toMatchObject({ n: 2, how: 'took' })
    expect(s.board('archive').layout.rows).toEqual([['demo-v1'], { space: 4 }, ['demo-v2']])
    expect([readMarker(s.root, 'demo-v1')!.pinned, readMarker(s.root, 'demo-v2')!.pinned]).toEqual([true, true])
    s.done()
  })

  it('R4 at boot: pinPending pins what a crash left off, once', async () => {
    const s = setup(); demo(s)
    s.put('design/boards/archive.json', '{ not json')
    await keepVersion(s.root, 'demo')
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { rows: [] }, nodes: [] })
    expect(await pinPending(s.root)).toBe(1)
    expect(await pinPending(s.root)).toBe(0)
    expect(s.board('archive').nodes).toEqual([{ frame: 'demo-v1/a' }, { frame: 'demo-v1/b' }])
    s.done()
  })

  it('R2: a target made by hand while the copy was built - the copy is made again for the next number, its links and titles too', async () => {
    const s = setup(); demo(s)
    let first = true
    const r = await keepVersion(s.root, 'demo', {
      beforeRename: (target) => { if (first) { first = false; mkdirSync(target, { recursive: true }); writeFileSync(join(target, 'mine.txt'), 'by hand') } },
    })
    expect(r).toMatchObject({ n: 2, how: 'took', frames: ['demo-v2/a', 'demo-v2/b'] })
    expect(readFileSync(join(s.root, 'design/scenes/demo-v1/mine.txt'), 'utf8')).toBe('by hand')
    expect(s.read('design/scenes/demo-v2/a.tsx')).toContain('data-goto="demo-v2/b"')
    expect(s.read('design/scenes/demo-v2/a.tsx')).not.toContain('demo-v1')
    expect(extractMeta(s.read('design/scenes/demo-v2/b.tsx')).title).toBe('Pay · v2')
    expect(sceneBrief(s.root, 'demo-v2').title).toBe('Checkout · v2')
    expect(readMarker(s.root, 'demo-v2')!.n).toBe(2)
    // no temp folder is left behind
    expect(readdirSync(join(s.root, 'design/.local/jam/versions')).filter((f: string) => f.startsWith('tmp-'))).toEqual([])
    s.done()
  })
})

describe('versions: a target made by hand, empty (Codex r1 #5)', () => {
  it('an empty S-v1 made after the number was chosen is never replaced - the copy is made again as v2, the empty folder left as it was', async () => {
    const s = setup(); demo(s)
    let first = true
    const r = await keepVersion(s.root, 'demo', {
      beforeRename: (target) => { if (first) { first = false; mkdirSync(target) } },
    })
    expect(r).toMatchObject({ n: 2, how: 'took', frames: ['demo-v2/a', 'demo-v2/b'] })
    expect(readdirSync(join(s.root, 'design/scenes/demo-v1'))).toEqual([])
    expect(readMarker(s.root, 'demo-v2')!.n).toBe(2)
    expect(s.read('design/scenes/demo-v2/a.tsx')).toContain('data-goto="demo-v2/b"')
    expect(readdirSync(join(s.root, 'design/.local/jam/versions')).filter((f: string) => f.startsWith('tmp-'))).toEqual([])
    s.done()
  })
})

describe('versions: pending bands in order (Codex r1 #6)', () => {
  it('v1..v10 all left off a broken board - pinned once it is fixed, oldest first: v2 before v10', async () => {
    const s = setup(); demo(s)
    s.put('design/boards/archive.json', '{ not json')
    for (let n = 1; n <= 10; n++) {
      // (the first fails on the board; each after it waits behind it, never passing it)
      expect(await keepVersion(s.root, 'demo')).toMatchObject({ n, how: 'took', unpinned: n === 1 ? 'design/boards/archive.json is not a board' : 'an older version of the scene is not on its board yet' })
      s.put('design/scenes/demo/a.tsx', frame('Cart', ` round ${n}`))
    }
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { rows: [] }, nodes: [] })
    expect(await pinPending(s.root)).toBe(10)
    const want = Array.from({ length: 10 }, (_, i) => `demo-v${i + 1}`)
    expect(s.board('archive').layout.rows.filter((r: unknown) => Array.isArray(r)).map((r: string[]) => r[0])).toEqual(want)
    expect([...new Set(s.board('archive').nodes.map((x: { frame: string }) => x.frame.split('/')[0]))]).toEqual(want)
    s.done()
  })
})

describe('versions: archive.json made the first time (Codex r3)', () => {
  it('an archive board that appears while it is made (git, an editor) is kept whole, and the band is pinned onto it', async () => {
    const s = setup(); demo(s)
    const theirs = { version: 1, name: 'archive', title: 'Theirs', type: 'archive', layout: { rows: [['old']] }, nodes: [{ frame: 'old/x' }] }
    expect(await pinVersion(s.root, 'archive', 'demo', 'demo', ['demo/a', 'demo/b'], { beforeCreate: (f) => writeFileSync(f, JSON.stringify(theirs)) })).toBeNull()
    const b = s.board('archive')
    expect(b).toMatchObject({ title: 'Theirs', nodes: [{ frame: 'old/x' }, { frame: 'demo/a' }, { frame: 'demo/b' }] })
    expect(b.layout.rows).toEqual([['old'], { space: 4 }, ['demo']])
    expect(readdirSync(join(s.root, 'design', 'boards')).filter((f) => f.endsWith('.tmp'))).toEqual([])
    s.done()
  })
})

describe('versions: the band\'s compare-and-swap (R11)', () => {
  it('a writer that takes no lock writes the board between the read and the swap: the band is made again over what it wrote, which is kept', async () => {
    const s = setup(); demo(s)
    s.put('design/scenes/demo-v1/a.tsx', frame('Cart · v1'))
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { rows: [] }, nodes: [] })
    const file = join(s.root, 'design/boards/archive.json')
    let swaps = 0
    const out = await pinVersion(s.root, 'archive', 'demo', 'demo-v1', ['demo-v1/a'], { beforeSwap: () => {
      if (swaps++ === 0) writeFileSync(file, JSON.stringify({ version: 1, name: 'archive', layout: { rows: [['old']] }, nodes: [{ frame: 'old/x' }] }, null, 2) + '\n')
    } })
    expect(out).toBeNull()
    expect(swaps).toBe(2)
    expect(s.board('archive').nodes).toEqual([{ frame: 'old/x' }, { frame: 'demo-v1/a' }])
    expect(s.board('archive').layout.rows).toEqual([['old'], { space: 4 }, ['demo-v1']])
    expect(readdirSync(join(s.root, 'design/boards')).filter((f: string) => f.endsWith('.tmp'))).toEqual([])
    s.done()
  })

  it('one that writes it every time: after three tries it says so - the other writer\'s board stands, never overwritten', async () => {
    const s = setup(); demo(s)
    s.put('design/scenes/demo-v1/a.tsx', frame('Cart · v1'))
    s.put('design/boards/archive.json', { version: 1, name: 'archive', layout: { rows: [] }, nodes: [] })
    const file = join(s.root, 'design/boards/archive.json')
    let k = 0
    const out = await pinVersion(s.root, 'archive', 'demo', 'demo-v1', ['demo-v1/a'], { beforeSwap: () => {
      writeFileSync(file, JSON.stringify({ version: 1, name: 'archive', layout: { rows: [] }, nodes: [{ frame: `other/${k++}` }] }, null, 2) + '\n')
    } })
    expect(out).toBe('design/boards/archive.json kept changing, try again')
    expect(k).toBe(3)
    expect(s.board('archive').nodes).toEqual([{ frame: 'other/2' }])
    expect(readdirSync(join(s.root, 'design/boards')).filter((f: string) => f.endsWith('.tmp'))).toEqual([])
    s.done()
  })
})

describe('versions: sidebar marks', () => {
  it('a version\'s frames are seen at birth; a new live frame is new', async () => {
    const s = setup(); demo(s)
    const frames = () => {
      const ids = ['demo/a', 'demo/b', 'demo/c', 'demo-v1/a', 'demo-v1/b'].filter((id) => existsSync(join(s.root, 'design/scenes', `${id}.tsx`)))
      return ids.map((id) => ({ id, file: `design/scenes/${id}.tsx`, kind: 'tsx' as const }))
    }
    resetMarksMemory(s.root)
    initMarks(s.root, frames())
    await keepVersion(s.root, 'demo')
    s.put('design/scenes/demo/c.tsx', frame('New'))
    observe(s.root, frames())
    expect(freshFrames(s.root, frames())).toEqual(['demo/c'])
    resetMarksMemory(s.root)
    s.done()
  })
})
