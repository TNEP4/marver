import { afterAll, describe, expect, it } from 'vitest'
import { execFileSync } from 'node:child_process'
import { readdirSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { CLI, fixtureRoot } from './dev-server.ts'

/**
 * Nothing of agent drive leaves the dev server (spec 47): `marver build` of an open canvas, of one locked to its deck (its
 * own shell), and of an HTML frame with the bridge files copied beside it - no file of any says a word of the protocol.
 */
const roots: string[] = []
afterAll(() => { for (const r of roots) rmSync(r, { recursive: true, force: true }) })
const walk = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(join(dir, e.name)) : [join(dir, e.name)]))
const build = (publish: object) => {
  const root = fixtureRoot('mv-drive-build-', {
    'design/scenes/demo/one.tsx': 'export default () => <main><h1 data-part="price">One</h1></main>\n',
    'design/scenes/demo/page.html': '<!doctype html><html><head><title>Page</title></head><body><h1>Page</h1></body></html>',
    'design/boards/main.json': JSON.stringify({ version: 1, name: 'main', nodes: [{ key: 'a', frame: 'demo/one', x: 0, y: 0, w: 400, h: 300 }, { key: 'b', frame: 'demo/page', x: 500, y: 0, w: 400, h: 300 }] }),
    'design/publish.json': JSON.stringify({ version: 2, boards: { main: publish } }),
  })
  roots.push(root)
  execFileSync(process.execPath, [CLI, 'build', '--root', root], { stdio: 'pipe', timeout: 120_000 })
  return walk(join(root, 'design', '.dist')).filter((f) => /\.(js|html)$/.test(f)).map((f) => ({ f, text: readFileSync(f, 'utf8') }))
}
/** Words only the drive modules hold: each is in their source, so a rename here fails rather than proves nothing. */
const WORDS = ['sh:drive', '__mvDrive', 'a newer command took the canvas', 'this page may no longer drive']
/** Play is in every build, the agent's way into it (play-ops.ts `playOps`) in none: words only that object says. */
const PLAY = ['nothing is playing', 'no board "']

describe('a build holds nothing of agent drive', () => {
  it('the words looked for are the modules\' own', () => {
    const dir = join(import.meta.dirname, '..', 'src', 'client', 'shell', 'drive')
    const source = readdirSync(dir).map((f) => readFileSync(join(dir, f), 'utf8')).join('')
    for (const w of WORDS) expect(source, w).toContain(w)
    const play = readFileSync(join(dir, '..', 'play-ops.ts'), 'utf8')
    for (const w of PLAY) expect(play.slice(play.indexOf('export const playOps')), w).toContain(w)
  })
  for (const [name, publish, shell] of [['an open canvas', { max: 'read' }, 'sh-world'], ['a canvas locked to its view', { max: 'read', open: 'present', lock: true }, 'sh-play']] as const) {
    it(`${name}, and its HTML frame`, () => {
      const files = build(publish)
      expect(files.some((x) => x.text.includes(shell)), 'the shell is there').toBe(true)
      expect(files.some((x) => /<h1>Page<\/h1>/.test(x.text)), 'the HTML frame is there').toBe(true)
      for (const { f, text } of files) for (const w of [...WORDS, ...PLAY]) expect(text.includes(w), `${f}: ${w}`).toBe(false)
    }, 180_000)
  }
})
