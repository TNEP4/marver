/**
 * The Claude Code adapter. Spawns
 * `claude -p` headless with STREAM-JSON output, so the daemon can post the agent's first
 * message the moment it exists (the real quick ack / clarifying question - not a canned fake),
 * and the final `result` event as the completion reply.
 */
import { execFile } from 'node:child_process'
import { onPath } from '../agent.ts'
import { PROTECTED_GLOBS } from '../permit.ts'
import { secretGlobs } from '../../secret-homes.ts'
import { parseAgentText } from '../packet.ts'
import type { JamAdapter } from '../types.ts'

/** First key of an object, or undefined. */
const firstKey = (o: unknown): string | undefined =>
  o && typeof o === 'object' ? Object.keys(o as object)[0] : undefined

/** Can Claude Code's sandbox run here? macOS has it built in; Linux needs bubblewrap and socat. (It may still fail
 *  to start: `failIfUnavailable` makes that a failed command, never an open one.) */
export const sandboxReady = (platform = process.platform, env: NodeJS.ProcessEnv = process.env): boolean =>
  platform === 'darwin' || (platform === 'linux' && onPath('bwrap', env) && onPath('socat', env))

/** What no Jam run reads, whoever asks: keys and credentials (secret-homes.ts - the dev server refuses to serve them too). */
export const SECRETS = secretGlobs()
/** In the repo, what a Claude run never reads: the dev server's token and the Live Jam sessions' keys. */
export const RUN_UNREADABLE = ['design/.local/dev.json', 'design/.local/jam/conn/**']

const cleanModel = (raw: unknown): string | undefined =>
  typeof raw === 'string' ? raw.replace(/\[[^\]]*\]$/, '') || undefined : undefined   // drop the [1m] variant tag

/** Does the installed Claude Code take `--effort` (spec 48)? An older one refuses a flag it does not know, so its
 *  `--help` is read once per process - off the event loop, in the runs' own folder and env, one call however many runs
 *  ask at once. Anything but the flag listed (an error, a timeout) is no: the run takes the tool's own effort. */
let takesEffort: Promise<boolean> | undefined
export const claudeTakesEffort = (cwd: string, env: NodeJS.ProcessEnv): Promise<boolean> => takesEffort ??= new Promise((done) => {
  let child: ReturnType<typeof execFile> | undefined
  // its own clock: a `claude` that never ends is killed and is no - a late answer changes nothing
  const late = setTimeout(() => { try { child?.kill('SIGKILL') } catch { /* gone */ } done(false) }, 15_000)
  late.unref?.()
  try {
    child = execFile('claude', ['--help'], { cwd, env, encoding: 'utf8', maxBuffer: 1 << 20 }, (err, out) => { clearTimeout(late); done(!err && /(?:^|[\s,])--effort(?![\w-])/m.test(String(out))) })
  } catch { clearTimeout(late); done(false) }
})

export const claudeAdapter: JamAdapter = {
  name: 'claude',
  supportsSubagents: true,
  forks: true,
  effort: async (level, o) => ((await claudeTakesEffort(o.cwd, o.env)) ? level : undefined),
  spawnArgs(goal, o) {
    // Full power (spec 29b, Part 1): Bash runs inside Claude Code's own sandbox (writes in the repo only, no
    // network, keys unreadable, no way out of it), edits in the repo are accepted, and every other question
    // the run would ask - an MCP tool, a skill, the web, an edit outside the repo - goes to `marver jam
    // permit`, which allows what a Jam run may do and refuses the rest. A headless run can never ask anyone,
    // and Claude Code takes no wildcard over every MCP server, so the permission tool is what lets your
    // servers work here at all.
    // stream-json (requires --verbose) lets the daemon deliver the agent's first line live.
    if (!o) return { cmd: 'claude', args: ['-p', goal, '--permission-mode', 'acceptEdits', '--allowedTools', 'Read,Edit,Write,Glob,Grep,WebSearch,WebFetch', '--disallowedTools', 'Bash', '--output-format', 'stream-json', '--verbose'] }
    // the shell only where Claude Code's sandbox can hold it (macOS's own; Linux with bubblewrap) - anywhere else
    // there is no shell at all: the boundary is never promised and missing (fail closed)
    const sandboxed = o.sandbox ?? sandboxReady()
    // (a sandbox that cannot start fails the command - never runs it open; protected paths in the repo are denied as
    // rules, which bound the Write tool and the sandbox's writes alike: edits in the repo never reach the permit tool)
    const root = o.root.replace(/\/+$/, '')
    const settings = {
      // (no sandbox here: none is started - it would stop Claude Code at once - and Bash is denied instead)
      sandbox: sandboxed ? { enabled: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false, failIfUnavailable: true, excludedCommands: [] } : { enabled: false },
      // the dev token and the sessions' keys stay with Marver's bridge (spec 46 Part 5): no Read of either, in the sandbox
      // as in the Read tool - a run looks through the look tool, which reads dev.json outside the sandbox
      permissions: { deny: [...SECRETS.map((p) => `Read(${p})`), ...RUN_UNREADABLE.map((g) => `Read(/${root}/${g})`), ...PROTECTED_GLOBS.map((g) => `Edit(/${root}/${g})`), ...(o.skills ? [] : ['Skill']), ...(sandboxed ? [] : ['Bash'])] },
    }
    const permit = { mcpServers: { 'marver-jam': { command: o.marver?.cmd ?? 'npx', args: [...(o.marver?.args ?? ['marver']), 'jam', 'permit'], env: { MARVER_JAM_PERMIT: JSON.stringify({ root: o.root, mcp: o.mcp, skills: o.skills }) } } } }
    return {
      cmd: 'claude',
      args: ['-p', goal, '--permission-mode', 'acceptEdits', '--settings', JSON.stringify(settings),
        '--mcp-config', JSON.stringify(permit), ...(o.mcp ? [] : ['--strict-mcp-config']), ...(o.skills ? [] : ['--disable-slash-commands']), '--permission-prompt-tool', 'mcp__marver-jam__decide',
        ...(o.fork ? ['--resume', o.fork, '--fork-session'] : []), ...(o.effort ? ['--effort', o.effort] : []), ...(o.model ? ['--model', o.model] : []),
        '--output-format', 'stream-json', '--verbose'],
    }
  },
  // a capture's short name: Haiku, no tools at all, no MCP servers, nothing kept - one answer in plain text
  namerArgs(prompt) {
    // (hooks off too: a hook of yours never sees the draft's words through this call)
    return { cmd: 'claude', args: ['-p', prompt, '--model', 'haiku', '--tools', '', '--strict-mcp-config', '--settings', '{"disableAllHooks":true}', '--no-session-persistence', '--output-format', 'text'] }
  },
  earlyText(line) {
    try {
      const o = JSON.parse(line) as Record<string, any>
      if (o.type !== 'assistant') return null
      const text = (o.message?.content ?? []).find((c: any) => c?.type === 'text' && typeof c.text === 'string' && c.text.trim())
      // the assistant event names its model - carry it so the ack's tooltip matches the final's
      return text ? { text: String(text.text).trim(), model: cleanModel(o.message?.model) } : null
    } catch { return null }
  },
  parse(stdout, code) {
    let text = ''
    let model: string | undefined
    let failed = false
    let sawEvents = false
    for (const line of stdout.split('\n')) {
      const t = line.trim()
      if (!t) continue
      try {
        const o = JSON.parse(t) as Record<string, any>
        sawEvents = true
        if (o.type === 'result') {
          if (typeof o.result === 'string') text = o.result.trim()
          if (o.is_error) failed = true
          model ??= cleanModel(firstKey(o.modelUsage))
        } else if (o.type === 'assistant') {
          model ??= cleanModel(o.message?.model)
        }
      } catch { /* non-JSON line - skip */ }
    }
    if (!text) {
      // fallback: the old single-JSON envelope (no `type` field), or raw text from an ancient CLI.
      // A typed stream that ended without a result (killed mid-run) stays empty -> not ok.
      try {
        const j = JSON.parse(stdout) as Record<string, any>
        if (typeof j.result === 'string') text = j.result.trim()
        model ??= cleanModel((typeof j.model === 'string' ? j.model : undefined) ?? j.canonicalModel ?? firstKey(j.modelUsage))
      } catch { if (!sawEvents) text = stdout.trim() }
    }
    const { reply, asks, reanchors, said } = parseAgentText(text)
    return { reply, model, asks, reanchors, said, ok: code === 0 && !failed && !!reply }
  },
}
