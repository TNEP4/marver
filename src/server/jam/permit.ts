/**
 * `marver jam permit` - the permission tool of a background Claude Code run (spec 29b, Part 1).
 *
 * Claude Code refuses a wildcard over every MCP server in `--allowedTools`, and a headless run that
 * meets a permission question just says no - so a background agent could never use your MCP servers.
 * Instead the daemon adds this small stdio MCP server with `--mcp-config` and names its one tool with
 * `--permission-prompt-tool`: every question the run would have asked you comes here, and is answered
 * by the policy below. Nothing is ever asked of anyone; what is not allowed is refused, with a reason
 * the agent reads.
 *
 * Edits inside the repo and Bash inside the sandbox never get here (acceptEdits and
 * autoAllowBashIfSandboxed answer them first). What does: MCP tools, skills, web, subagents - and
 * anything outside those lines, which is refused.
 *
 * Its second tool is the run's eyes (spec 46 Part 5, D6): `look` asks the dev server for pictures of frames and
 * answers them inline. This server runs outside the run's sandbox, so it reaches `marver dev`; the run never does,
 * and the render is isolated at the network (shot-proxy.ts), so a frame the run wrote cannot read anything back.
 */
import { readFileSync, realpathSync, statSync } from 'node:fs'
import { createInterface } from 'node:readline'
import { CHROME_OWN } from '../shot-proxy.ts'
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path'

export interface PermitPolicy { root: string; mcp: boolean; skills: boolean }

/** Tools a Jam run may use when they ask (reads, web, its own planning and helpers). */
const ALWAYS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebFetch', 'WebSearch', 'Task', 'Agent', 'TodoWrite', 'TodoRead', 'NotebookRead', 'ToolSearch', 'BashOutput', 'KillShell', 'TaskOutput', 'TaskStop', 'Monitor'])
const EDITS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit'])

/** The path an edit would touch, resolved through any link that exists: inside the repo, or not. */
function insideRoot(root: string, p: unknown): boolean {
  if (typeof p !== 'string' || !p) return false
  // the nearest part of the path that exists, resolved through its links, then the rest as written
  let at = isAbsolute(p) ? p : resolve(root, p)
  const tail: string[] = []
  for (;;) {
    try { at = realpathSync(at); break } catch {
      const up = dirname(at)
      if (up === at) return false
      tail.unshift(basename(at)); at = up
    }
  }
  let base: string
  try { base = realpathSync(root) } catch { base = root }
  const rel = relative(base, join(at, ...tail))
  return !!rel && !rel.startsWith('..') && !isAbsolute(rel) && !PROTECTED.some((r) => r.test(rel))
}

/** The same protected paths as Claude Code permission globs, relative to the repo - installed as `Edit(...)` deny
 *  rules, which also bound the sandbox's writes: an edit inside the repo is accepted before this tool is asked, so
 *  the rules must hold on their own. */
export const PROTECTED_GLOBS = ['.git/**', '.claude/**', '.codex/**', '.cursor/**', '.grok/**', '.opencode/**', '.vscode/**', '.idea/**', '.husky/**',
  '.mcp.json', 'node_modules/**', '**/node_modules/**', 'design/.local/**', '.envrc', '.env', '.env.*']

/** Inside the repo but never a Jam run's to edit: what runs commands outside its sandbox or speaks for the owner -
 *  git, the tools' settings and hooks, MCP configuration, the installed packages, Marver's own Jam state (the
 *  sessions' keys, the journal, the ledger). Matched on the resolved path, any case. */
const PROTECTED = [/^\.git(\/|$)/i, /^\.(claude|codex|cursor|grok|opencode|vscode|idea|husky)(\/|$)/i, /^\.mcp\.json$/i, /(^|\/)node_modules(\/|$)/i,
  /^design\/\.local(\/|$)/i, /^\.envrc$/i, /^\.env(\.|$)/i]

/** This server's own look tool, as Claude Code names it: allowed whatever the owner's MCP servers are set to. */
export const LOOK_TOOL = 'mcp__marver-jam__look'

export function decide(p: PermitPolicy, tool: string, input: Record<string, unknown>): { behavior: 'allow'; updatedInput: Record<string, unknown> } | { behavior: 'deny'; message: string } {
  const allow = () => ({ behavior: 'allow' as const, updatedInput: input })
  const deny = (message: string) => ({ behavior: 'deny' as const, message })
  if (tool === LOOK_TOOL) return allow()
  if (tool.startsWith('mcp__')) return p.mcp ? allow() : deny('MCP servers are turned off for Jam runs on this canvas')
  if (tool === 'Skill') return p.skills ? allow() : deny('skills are turned off for Jam runs on this canvas')
  if (ALWAYS.has(tool)) return allow()
  if (EDITS.has(tool)) return insideRoot(p.root, input.file_path ?? input.notebook_path) ? allow() : deny('a Jam run edits only inside this repo')
  if (tool === 'Bash') return deny('a Jam run runs commands inside the sandbox only - do it inside it, or say what is left to do in your reply')
  return deny(`a Jam run cannot use ${tool}`)
}

/** What one look may cost (spec 46 Part 5): frames per call and per run, counted when it starts; one at a time, a call
 *  asked meanwhile waiting its turn; the deadline of a call from when it was asked, its waits included (for the look
 *  before it, and for the canvas's look lane); the biggest picture answered inline. */
export const LOOK_LIMITS = { perCall: 4, perRun: 30, ms: 60_000, inline: 4 * 1024 * 1024 }
export const NOT_RUNNING = 'the canvas is not running - you cannot look in this run'

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: 'image/png' }
export type LookAnswer = { content: Content[]; isError?: true }

/** The look tool of one run (this server lives as long as its run): `look({frames, theme})` through the dev server's
 *  shot API with the dev token and `isolated: true`, at scale 1. Every failure is an answer, never a throw. */
export function createLook(root: string, o: { fetch?: typeof fetch; limits?: Partial<typeof LOOK_LIMITS> } = {}) {
  const lim = { ...LOOK_LIMITS, ...o.limits }
  const get = o.fetch ?? fetch
  let used = 0
  // one look at a time: a call asked while another renders waits for it, never answered "busy" (a run's subagents asked
  // at once and spun on that answer). The tail settles once every look asked so far has
  let tail: Promise<unknown> = Promise.resolve()
  const say = (text: string): LookAnswer => ({ content: [{ type: 'text', text }], isError: true })
  const late = () => say(`the look took more than ${Math.round(lim.ms / 1000)} s - try fewer frames`)
  const look = async (args: Record<string, unknown>): Promise<LookAnswer> => {
    const frames = args.frames, theme = args.theme ?? 'light'
    if (!Array.isArray(frames) || !frames.length || !frames.every((f) => typeof f === 'string' && f)) return say('frames must list frame ids (scene/frame, as in design/manifest.json)')
    if (new Set(frames).size !== frames.length) return say('frames lists the same id twice')
    if (frames.length > lim.perCall) return say(`at most ${lim.perCall} frames per look`)
    if (theme !== 'light' && theme !== 'dark') return say('theme is light or dark')
    const by = Date.now() + lim.ms
    const prev = tail
    const mine = (async () => {
      let t: ReturnType<typeof setTimeout> | undefined
      const turn = await Promise.race([prev.then(() => true), new Promise<false>((r) => { t = setTimeout(() => r(false), Math.max(0, by - Date.now())) })])
      clearTimeout(t)
      // its turn may come past its deadline (work carried the clock past it before the timer could fire): never begun then
      return turn && Date.now() < by ? once(frames as string[], theme, by) : late()
    })()
    // the next waits for this one AND the one before it: a call that gave up waiting renders nothing, the one it waited for still may
    tail = prev.then(() => mine).catch(() => {})
    return mine
  }
  const once = async (frames: string[], theme: string, by: number): Promise<LookAnswer> => {
    if (used + frames.length > lim.perRun) return say(`this run has looked at ${used} frames - ${lim.perRun} is the most a run may`)
    // counted as it starts (no other look runs meanwhile), spent whatever comes of it
    used += frames.length
    // the canvas answers a little before the deadline, with the pictures it has: what is ready is never lost to the abort
    const left = Math.max(1, by - Date.now()), spare = Math.min(2000, left / 10)
    const { readDevInfo } = await import('../work.ts')
    const info = readDevInfo(root)
    if (!info) return say(NOT_RUNNING)
    let data: { results?: ({ frame: string; ok: true; path: string; width: number; height: number } | { frame: string; ok: false; error: string })[]; refused?: string[]; error?: string } | null
    try {
      const res = await get(`http://localhost:${info.port}/__mv/api/shots`, {
        method: 'POST', headers: { 'x-mv-work': info.token, 'content-type': 'application/json' },
        // the canvas skips the look once the deadline has passed (or this call has gone) and it has not begun
        body: JSON.stringify({ frames, theme, scale: 1, isolated: true, deadline: Math.round(left - spare) }), signal: AbortSignal.timeout(Math.ceil(left)),
      })
      // an answer that is not JSON (a proxy's error page) is said with its status, never taken for "not running"
      data = await res.json().catch(() => null)
      if (!res.ok || !data) return say(`the canvas could not look: ${data?.error ?? `HTTP ${res.status}`}`)
    } catch (e) {
      const name = (e as Error)?.name
      return name === 'TimeoutError' || name === 'AbortError' ? late() : say(NOT_RUNNING)
    }
    // not said: the canvas's own live-update socket, which every frame opens and no picture needs, and the browser's
    // own preconnects at its start (shot-proxy.ts) - neither is the frame's
    const unsaid = new Set([...CHROME_OWN, ...['localhost', '127.0.0.1', '[::1]'].map((h) => `CONNECT ${h}:${info.port}`)])
    const said = (Array.isArray(data.refused) ? data.refused : []).filter((x) => !unsaid.has(x))
    const refused = said.length ? ` Refused while rendering (the picture lacks them): ${said.join(', ')}.` : ''
    const content: Content[] = []
    for (const r of data.results ?? []) {
      if (!r.ok) { content.push({ type: 'text', text: `${r.frame}: ${r.error}` }); continue }
      const file = join(root, r.path)
      // the picture read inside this frame's own guard: a file gone meanwhile is this frame's answer, never a throw
      let png: Buffer
      try {
        const size = statSync(file).size
        if (size > lim.inline) { content.push({ type: 'text', text: `${r.frame}: ${r.path} (${r.width}x${r.height}) is ${(size / 1048576).toFixed(1)} MB - too big to show here; Read it.${refused}` }); continue }
        png = readFileSync(file)
      } catch { content.push({ type: 'text', text: `${r.frame}: the picture is gone (${r.path})` }); continue }
      content.push({ type: 'text', text: `${r.frame}: ${r.path} (${r.width}x${r.height}).${refused}` })
      content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' })
    }
    return content.length ? { content } : say('the canvas answered nothing')
  }
  return look
}

const LOOK_SCHEMA = {
  name: 'look',
  description: 'See your frames as the canvas renders them: a picture of each (at most 4 a call, 30 a run). frames are frame ids from design/manifest.json (scene/frame). The render reaches only the canvas itself: anything else a frame loads is refused and named.',
  inputSchema: { type: 'object', properties: { frames: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: LOOK_LIMITS.perCall }, theme: { type: 'string', enum: ['light', 'dark'] } }, required: ['frames'] },
}

/** The stdio MCP server: initialize, tools/list (`decide`, `look`), tools/call - each tool named, its handler awaited
 *  apart from the others (a look rendering never holds a permission answer) and guarded (a throw is an answer: this
 *  process is the run's permission tool, and must outlive any look). */
export function permitCommand(): void {
  let p: PermitPolicy
  try { p = JSON.parse(process.env.MARVER_JAM_PERMIT ?? '') } catch { process.exit(1) }
  if (!p || typeof p.root !== 'string') process.exit(1)
  const look = createLook(p.root)
  const send = (o: unknown) => { try { process.stdout.write(JSON.stringify(o) + '\n') } catch { /* the run is gone */ } }
  const call = async (name: string, a: Record<string, any>): Promise<LookAnswer> => {
    if (name === 'decide') return { content: [{ type: 'text', text: JSON.stringify(decide(p, String(a.tool_name ?? ''), a.input && typeof a.input === 'object' ? a.input : {})) }] }
    if (name === 'look') return look(a)
    return { content: [{ type: 'text', text: `no tool ${name}` }], isError: true }
  }
  createInterface({ input: process.stdin }).on('line', (line) => {
    let m: any
    try { m = JSON.parse(line) } catch { return }
    if (m?.method === 'initialize') send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: m.params?.protocolVersion ?? '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'marver-jam', version: '1' } } })
    else if (m?.method === 'tools/list') send({ jsonrpc: '2.0', id: m.id, result: { tools: [{ name: 'decide', description: 'Marver Jam answers the permission questions of a background run. Not for use by the agent.', inputSchema: { type: 'object', properties: { tool_name: { type: 'string' }, input: { type: 'object' } }, required: ['tool_name', 'input'] } }, LOOK_SCHEMA] } })
    else if (m?.method === 'tools/call') {
      const a = m.params?.arguments && typeof m.params.arguments === 'object' ? m.params.arguments : {}
      void call(String(m.params?.name ?? ''), a)
        .catch((e) => ({ content: [{ type: 'text' as const, text: `the tool failed: ${(e as Error)?.message ?? e}` }], isError: true as const }))
        .then((result) => send({ jsonrpc: '2.0', id: m.id, result }))
    } else if (m?.id !== undefined) send({ jsonrpc: '2.0', id: m.id, result: {} })
  })
}
