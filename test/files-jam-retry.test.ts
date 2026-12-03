import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServer, type Server } from 'node:http'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { apiMiddleware } from '../src/server/api.ts'
import { localStore, storeFile } from '../src/server/files.ts'
import { createJam } from '../src/server/jam/daemon.ts'
import { jamLive } from '../src/server/jam/live.ts'
import { claudeAdapter } from '../src/server/jam/adapter/claude.ts'
import type { CaptureRecord, JamAdapter } from '../src/server/jam/types.ts'
import type { JamConfig } from '../src/server/config.ts'

/**
 * A read-back note sent again after its answer was lost, with every file removed (Codex review of 0.42, #2): the page's
 * queue (`useJamQueue().act`) and the dev API's `jam/card` both keep a present-but-empty `files`, so the retry clears
 * the files the first send kept - omitted means keep them, `[]` means none. End to end: the page's adapter over a real
 * HTTP request to the dev API, into a real Jam core and the real file store.
 */

// the page's side, in node: its fetch wrapper aimed at the in-process dev API, a lost answer injectable
const page = vi.hoisted(() => ({ origin: '', loseNext: false, sent: [] as unknown[] }))
vi.mock('../src/client/shell/api.ts', () => ({
  api: async (path: string, init: RequestInit = {}) => {
    if (init.body) page.sent.push(JSON.parse(String(init.body)))
    const res = await fetch(`${page.origin}/__mv/api/${path}`, { ...init, headers: { ...(init.headers as Record<string, string>), cookie: 'mv_c=tok' } })
    // the server did the move; the answer never reaches the page
    if (page.loseNext && init.method === 'POST') { page.loseNext = false; await res.text(); throw new TypeError('network error') }
    return res
  },
}))
vi.mock('../src/client/shell/store.ts', () => ({ PUBLISHED: false }))
;(globalThis as any).document ??= { cookie: 'mv_c=tok', hasFocus: () => false }

const CFG: JamConfig = { agent: 'claude', concurrency: 3, subagents: true, proactive: false, chime: true, capture: 'confirm', loc: true, names: false, runner: 'background', session: false, context: 'fresh', mcp: true, skills: true, others: true, sessionMax: 3 }
const AGENT = fileURLToPath(new URL('./fixtures/jam-agent.cjs', import.meta.url))
const agent: JamAdapter = {
  name: 'claude', supportsSubagents: true,
  spawnArgs(goal) {
    const file = /design\/\.local\/jam\/packets\/[\w-]+\.json/.exec(goal)![0]
    return { cmd: process.execPath, args: [AGENT, file], env: { MODE: JSON.stringify('ok'), OPTS: JSON.stringify({}) } }
  },
  parse: claudeAdapter.parse,
}

let root = '', server: Server | null = null
beforeAll(async () => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'mv-files-retry-')))
  mkdirSync(join(root, 'design', '.local'), { recursive: true })
  writeFileSync(join(root, 'design', '.local', 'profile.json'), JSON.stringify({ email: 'nic@local', name: 'Nic' }))
  const mw = apiMiddleware(root, {})
  server = createServer((rq, rs) => { void mw(rq as any, rs as any, () => { rs.statusCode = 404; rs.end('{}') }) })
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r))
  page.origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`
})
afterAll(async () => {
  jamLive.act = undefined
  await new Promise((r) => server?.close(r))
  rmSync(root, { recursive: true, force: true })
})

describe('a read-back note sent again after a lost answer, every file removed', () => {
  it('the retry clears its files on the server (the page and the dev API keep `files: []`); omitted keeps them', async () => {
    const jam = createJam(root, CFG, agent)
    jamLive.act = (id, rev, action, body, extra) => jam.act(id, rev, action, body, extra)
    try {
      writeFileSync(join(root, 'a.md'), 'the plan\n'); writeFileSync(join(root, 'b.md'), 'the other plan\n')
      const a = await storeFile(localStore(root), 'home', join(root, 'a.md'), 'a.md')
      const b = await storeFile(localStore(root), 'home', join(root, 'b.md'), 'b.md')
      const rec: CaptureRecord = {
        format: 'marver.jam.capture', v: 1, id: `cap-${Date.now()}-retr`,
        context: { canvas: 'test', board: 'home', review: true }, view: { board: 'home', frames: ['demo/a'], theme: 'light' },
        timeline: [{ at: 1_000_000, event: 'words', text: 'this badge should match the plan badge' }], pictures: [],
      }
      const d = await jam.capture(rec)
      expect(d.card?.state).toBe('draft')
      const { useJamQueue } = await import('../src/client/shell/jam-queue.ts')
      const added = () => jam.snapshot().cards.find((c) => c.id === rec.id)!.payload!.added
      const card = () => ({ ...jam.snapshot().cards.find((c) => c.id === rec.id)! }) as any
      const note = (text: string) => JSON.stringify({ id: 'n-retry01', text, order: 1_005_000 })

      // sent with two files; the server keeps it, its answer is lost
      page.loseNext = true
      expect(await useJamQueue.getState().act(card(), 'note', note('the outline one'), { files: [a, b] })).toBe(false)
      expect(added()).toEqual([{ at: 1_005_000, text: 'the outline one', id: 'n-retry01', files: [a, b] }])
      // sent again from the field with both chips removed: `files: []` reaches the server and clears them
      expect(await useJamQueue.getState().act(card(), 'note', note('the outline one'), { files: [] })).toBe(true)
      expect(page.sent.at(-1)).toMatchObject({ action: 'note', files: [] })
      expect(added()).toEqual([{ at: 1_005_000, text: 'the outline one', id: 'n-retry01' }])
      // a file again, then a retry that says nothing about files: kept
      expect(await useJamQueue.getState().act(card(), 'note', note('the outline one'), { files: [a] })).toBe(true)
      expect(await useJamQueue.getState().act(card(), 'note', note('the outline one, again'))).toBe(true)
      expect(page.sent.at(-1)).not.toHaveProperty('files')
      expect(added()).toEqual([{ at: 1_005_000, text: 'the outline one, again', id: 'n-retry01', files: [a] }])
    } finally { jam.stop() }
  })
})
