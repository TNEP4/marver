import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { AGENT_BIN, AGENT_NAMES, detectAgent, EFFORTS, onPath, type JamAgent, type JamEffort } from './jam/agent.ts'
import { readDescription } from '../shared/board-tree.ts'
import { lookFromName, type DeviceLook } from '../shared/devices.ts'
import { resolveDevices } from './device-icons.ts'

/** A breakpoint's size. design/config.ts may also give it a `label` and an `icon` (spec 31 Part F) - resolved into
 *  `ShConfig.devices`, never carried here, so every size reader keeps reading two numbers. */
export interface Viewport { width: number; height: number }
/** Live Jam: the dev-server daemon config, already RESOLVED - present means armed.
 *  It arms itself: see `resolveJam`. */
export interface JamConfig {
  agent: JamAgent              // which CLI the daemon spawns
  concurrency: number          // frames worked on at once (default 6)
  subagents: boolean           // fan-out one subagent per frame (default true)
  proactive: boolean           // P2, inert in v1: act on the owner's untagged backlog (default false)
  chime: boolean               // a soft chime once per batch that leaves a capture to review (default true)
  capture: 'confirm' | 'at-once'   // no longer used (0.28): E queues a capture, ⇧E stops to review it - still accepted
  names: boolean               // a small fast model names each capture from its words as it lands (default true; Claude Code only)
  loc: boolean                 // stamp host elements in design files with data-mv-loc = file:line:col (default true)
  // spec 29b: who runs a batch, and with what
  runner: 'auto' | 'session' | 'background'   // your session first, then a copy of it, then a fresh agent (default 'auto')
  session: boolean             // connect this repo's Claude Code, Codex and Cursor sessions (default true)
  context: 'fork' | 'fresh'    // a background run copies your session (default 'fork')
  mcp: boolean                 // background runs use your MCP servers (default true)
  skills: boolean              // ...and your skills (default true)
  others: boolean              // other people's words reach the agent (default false: the owner's only)
  sessionMax?: number          // runs one session holds at once (unset: 8 for Claude Code, which dispatches each to a background subagent; 3 for Codex and Cursor)
  versions?: boolean           // 0.44: Marver keeps <scene>-v<N> on the archive board before a run changes a scene (unset: on)
  layout?: boolean             // 0.45 (spec 45 L12): Live Jam's board layout rules - placement at write time, boards check/tidy, kept views, arranged boards (unset: on; false = as 0.44)
  effort?: JamEffort | 'inherit'   // 0.48 (spec 48): the effort a run Marver spawns is led at (unset: 'medium'; 'inherit': none passed, the CLI's own)
  model?: string               // 0.48 (spec 48 A2): the model a run Marver spawns is led by, as its CLI names it (unset or 'inherit': the CLI's own)
}
export interface ShConfig {
  mode: 'studio' | 'embedded'
  /** The canvas's name for people ("TMS broker"): the app's tab, the sidebar, the gate (spec 31 G.1, identity.ts). */
  name?: string
  /** The canvas's logo, a repo-relative SVG, PNG or ICO (spec 31 G.1; before `share.logo` and the ladder, logo.ts). */
  logo?: string
  /** One sentence on what this product is and for whom - the project's description in
   *  design/manifest.json, the first thing a new agent session reads. */
  description?: string
  theme: string | null
  viewports: Record<string, Viewport>
  /** Each viewport's look - its label and glyph, or its own sanitized SVG (spec 31 Part F, device-icons.ts). */
  devices: Record<string, DeviceLook>
  themes: string[]
  port: number
  /** Canvas zoom multiplier: 1 = default feel, 1.2 = 20% faster, 0.8 = 20% slower. */
  zoomSpeed: number
  /** Publish options: branding=false removes the gate page footer.
   *  name/logo override the auto-detected gate identity beneath the top-level `name`/`logo` (identity.ts: host
   *  package.json name;
   *  design/logo.svg|png → public/logo.* → public/favicon.svg|png|ico → the Marver mark; logo.ts checks
   *  each: a regular file inside the repo whose bytes are a PNG, ICO or SVG). */
  share: {
    branding: boolean; name?: string; logo?: string
    /** false = the canvas never answers front-door summary probes (02-home §3). */
    frontDoor?: boolean
    /** false = decline the notification relay entirely; the dialog's
     *  "copy invite message" is the sovereign fallback (04-solution §2.3). */
    notify?: boolean
  }
  /** Live Jam daemon. On by default with the detected agent; `jam: false` in
   *  design/config.ts is the off switch. Undefined = off - `jamOff` says why. */
  jam?: JamConfig
  /** Why jam is not armed, set only when `jam` is undefined. `no-agent` is the one state
   *  nothing else has already reported, so it is the one the dev server speaks up about. */
  jamOff?: 'no-agent' | 'opted-out' | 'bad-agent' | 'unreadable'
}

export const DEFAULTS: ShConfig = {
  mode: 'studio',
  theme: null,
  viewports: {
    mobile: { width: 390, height: 844 },
    tablet: { width: 768, height: 1024 },
    laptop: { width: 1280, height: 800 },
    monitor: { width: 1920, height: 1080 },
    // tv intentionally not a default - the scaffolded config ships it commented out
  },
  devices: Object.fromEntries(['mobile', 'tablet', 'laptop', 'monitor'].map((n) => [n, lookFromName(n)])),
  themes: ['light', 'dark'],
  port: 5199,
  zoomSpeed: 1,
  share: { branding: true },
}

/** Load design/config.ts via native TS import (Node >= 22.18). Missing or broken fields fall back to defaults. */
export async function loadConfig(root: string): Promise<ShConfig> {
  const file = join(root, 'design', 'config.ts')
  if (!existsSync(file)) return { ...DEFAULTS, ...jamFields(undefined) }
  try {
    // Cache-bust so a restart after edits picks up changes.
    const mod = await import(`${pathToFileURL(file).href}?t=${Date.now()}`)
    const user = (mod.default ?? {}) as Partial<ShConfig>
    const viewports = validViewports(user.viewports) ?? DEFAULTS.viewports
    const cfg: ShConfig = {
      ...DEFAULTS,
      ...user,
      name: text(user.name, 'name', 80),
      logo: text(user.logo, 'logo', 1024),
      viewports,
      devices: viewports === DEFAULTS.viewports ? DEFAULTS.devices
        : resolveDevices(root, user.viewports, Object.keys(viewports), (m) => console.warn(`[marver] ${m}`)),
      themes: Array.isArray(user.themes) && user.themes.length ? user.themes.map(String) : DEFAULTS.themes,
      port: validPort(user.port) ?? DEFAULTS.port,
      zoomSpeed: validZoom(user.zoomSpeed) ?? DEFAULTS.zoomSpeed,
      description: readDescription(user.description),
      share: {
        branding: (user.share as { branding?: unknown } | undefined)?.branding !== false,
        name: typeof (user.share as any)?.name === 'string' ? (user.share as any).name : undefined,
        logo: typeof (user.share as any)?.logo === 'string' ? (user.share as any).logo : undefined,
        frontDoor: (user.share as any)?.frontDoor !== false && (user.share as any)?.front_door !== false,
        notify: (user.share as any)?.notify !== false,
      },
      ...jamFields(user.jam),
    }
    return cfg
  } catch (err) {
    console.error(`[marver] design/config.ts failed to load, using defaults and leaving Live Jam OFF:\n  ${(err as Error).message}`)
    // Live Jam stays OFF here, unlike the missing-file case: a config we could not parse
    // may well have said `jam: false`, and arming a process spawn against intent we cannot
    // read is the one wrong-way error worth avoiding. Fix the file and it comes back.
    return { ...DEFAULTS, jamOff: 'unreadable' }
  }
}

/** A config string: trimmed, present only when it says something; a non-string or an overlong one says so once. */
function text(v: unknown, key: string, max: number): string | undefined {
  if (v === undefined) return undefined
  const t = typeof v === 'string' ? v.trim() : ''
  if (t && t.length <= max) return t
  if (typeof v !== 'string' || t) console.warn(`[marver] design/config.ts: ${key} must be text of at most ${max} characters - got ${show(v)}. Ignored.`)
  return undefined
}

const validDim = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n >= 1 && n <= 20000

function validPort(n: unknown): number | null {
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n < 65536 ? n : null
}

function validZoom(n: unknown): number | null {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0.1 && n <= 10 ? n : null
}

/** Six frames at once is what a jam actually feels like - at 3, half of a multi-frame
 *  ask sat waiting on the other half while the human watched. */
const DEFAULT_CONCURRENCY = 6

/** A config value, printable in a warning. Never throws - a formatter that can crash inside an
 *  error path (JSON.stringify does, on a BigInt) turns a clear message into a mystery. */
const show = (v: unknown): string => { try { return JSON.stringify(v) ?? String(v) } catch { return String(v) } }

/** A `{...}` written by hand, not a Date/Map/class instance that merely types as "object". */
const plainObject = (v: unknown): boolean => {
  if (!v || typeof v !== 'object') return false
  const proto = Object.getPrototypeOf(v)
  return proto === Object.prototype || proto === null
}

/** The agent to arm with - or, when the human NAMED one we cannot use, why not (said once,
 *  here, because a bad `jam.agent` is a config-file error like any other).
 *
 *  A named agent is never quietly swapped for another: running a different tool than the one
 *  asked for is worse than not running. Nor is one armed that cannot be spawned - that would
 *  claim every @marver mention, fail it, and never retry. */
function resolveAgent(named: unknown): JamAgent | 'no-agent' | 'bad-agent' {
  if (named === undefined) return detectAgent() ?? 'no-agent'
  if (typeof named !== 'string' || !Object.hasOwn(AGENT_BIN, named)) {
    console.warn(`[marver] design/config.ts: jam.agent ${show(named)} is not an agent marver can spawn - Live Jam is off. Use ${AGENT_NAMES}.`)
    return 'bad-agent'
  }
  const agent = named as JamAgent
  if (!onPath(AGENT_BIN[agent])) {
    console.warn(`[marver] design/config.ts names jam.agent "${agent}", but \`${AGENT_BIN[agent]}\` is not on PATH - Live Jam is off until it is installed.`)
    return 'bad-agent'
  }
  return agent
}

/** Resolve the jam block. Live Jam is ON by default: an absent or partial `jam` resolves
 *  to whatever agent CLI this machine has, so a fresh workspace jams with nothing
 *  configured and an old one needs no re-init. `jam: false` is the off switch. */
function resolveJam(v: unknown): JamConfig | ShConfig['jamOff'] {
  if (v === false) return 'opted-out'
  // Four shapes are `jam`: absent, `true`, an agent name, or an options object. Anything else
  // (null, 0, an array) is a mistake, and a mistake in the block that spawns processes gets the
  // same fail-closed treatment as a config that would not parse at all.
  // `jam: "codex"` is the shorthand a human reaches for - read it as NAMING the agent, so a typo
  // there gets an honest warning instead of silently detecting some other tool.
  const shape = v === undefined || v === true ? {}
    : typeof v === 'string' ? { agent: v }
    : plainObject(v) ? v
    : null
  if (!shape) {
    console.warn(`[marver] design/config.ts: jam must be false, an agent name, or an options object - got ${show(v)}. Live Jam is off.`)
    return 'bad-agent'
  }
  const j = shape as Partial<JamConfig>
  const agent = resolveAgent(j.agent)
  if (agent === 'no-agent' || agent === 'bad-agent') return agent
  const c = j.concurrency
  // the 0.26 fields are optional and never turn jam off: a bad value says so and takes the default
  const pick = <T,>(key: string, v: unknown, ok: (v: unknown) => boolean, fallback: T, want: string): T => {
    if (v === undefined) return fallback
    if (ok(v)) return v as T
    console.warn(`[marver] design/config.ts: jam.${key} must be ${want} - got ${show(v)}. Using ${JSON.stringify(fallback)}.`)
    return fallback
  }
  const bool = (v: unknown) => typeof v === 'boolean'
  return {
    agent,
    concurrency: typeof c === 'number' && Number.isInteger(c) && c >= 1 && c <= 16 ? c : DEFAULT_CONCURRENCY,
    subagents: j.subagents !== false,   // default on
    proactive: j.proactive === true,    // default off (and inert in v1)
    chime: pick('chime', j.chime, bool, true, 'true or false'),
    capture: pick<JamConfig['capture']>('capture', j.capture, (v) => v === 'confirm' || v === 'at-once', 'confirm', `'confirm' or 'at-once'`),
    loc: pick('loc', j.loc, bool, true, 'true or false'),
    names: pick('names', j.names, bool, true, 'true or false'),
    runner: pick<JamConfig['runner']>('runner', j.runner, (v) => v === 'auto' || v === 'session' || v === 'background', 'auto', `'auto', 'session' or 'background'`),
    session: pick('session', j.session, bool, true, 'true or false'),
    context: pick<JamConfig['context']>('context', j.context, (v) => v === 'fork' || v === 'fresh', 'fork', `'fork' or 'fresh'`),
    mcp: pick('mcp', j.mcp, bool, true, 'true or false'),
    skills: pick('skills', j.skills, bool, true, 'true or false'),
    others: pick('others', j.others, bool, false, 'true or false'),
    // unset: each session's own default (runs.ts sessionMaxFor) - set, it caps every session
    ...((sm) => (sm === undefined ? {} : { sessionMax: sm }))(pick<number | undefined>('sessionMax', j.sessionMax, (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 8, undefined, 'a whole number from 1 to 8')),
    // on unless turned off: only `false` is said
    ...(pick('versions', j.versions, bool, true, 'true or false') ? {} : { versions: false }),
    ...(pick('layout', j.layout, bool, true, 'true or false') ? {} : { layout: false }),
    // medium unless set: only another value is said
    // inherit unless named: a name the CLI takes (one word), passed as it is
    ...((m) => (m === 'inherit' ? {} : { model: m }))(pick<string>('model', j.model, (v) => typeof v === 'string' && /^[^\s\x00-\x1f\x7f-][^\s\x00-\x1f\x7f]{0,99}$/.test(v), 'inherit', `a model name (one word, as the CLI takes it) or 'inherit'`)),
    ...((e) => (e === 'medium' ? {} : { effort: e }))(pick<JamEffort | 'inherit'>('effort', j.effort, (v) => v === 'inherit' || (EFFORTS as readonly unknown[]).includes(v), 'medium', `${EFFORTS.map((x) => `'${x}'`).join(', ')} or 'inherit'`)),
  }
}

/** Exactly one of `jam` (armed) or `jamOff` (why not) - so the dev server can speak up about
 *  the one off-state nothing has reported yet, and stay quiet about the rest. BOTH keys are
 *  always written: these spread over the user's own `jam`, and a raw `jam: false` reaching the
 *  server as config would arm the daemon against a truthy object check. */
function jamFields(v: unknown): Pick<ShConfig, 'jam' | 'jamOff'> {
  const r = resolveJam(v)
  return typeof r === 'string' ? { jam: undefined, jamOff: r } : { jam: r, jamOff: undefined }
}

function validViewports(v: unknown): Record<string, Viewport> | null {
  if (!v || typeof v !== 'object') return null
  const out: Record<string, Viewport> = {}
  for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
    const vp = val as Partial<Viewport>
    if (validDim(vp?.width) && validDim(vp?.height)) out[k] = { width: Math.round(vp.width), height: Math.round(vp.height) }
  }
  return Object.keys(out).length ? out : null
}
