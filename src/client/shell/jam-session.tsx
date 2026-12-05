/**
 * The Jam session in the shell (spec 27, Part 5): `J` (or the Jam button) opens the start sheet; Start
 * begins the session - the microphone (if you said yes) hears its talk between captures; `J` again ends
 * it with the wrap-up sheet: every capture of the session with where it stands, your instructions to the
 * agent, whether to include what was said between captures - "Write the record" queues the record job,
 * "End without a record" just ends it. The record comes back as the run's last tile, reviewed in the focus
 * panel like a capture.
 *
 * The Jam button (between the Target and Tidy): the waveform at rest; the session's minutes while one runs (a
 * crossed microphone without one); a teal dot only while a capture records. Blue only on hover and press.
 */
import { useEffect, useRef, useState, type CSSProperties } from 'react'
import { setSessionEnding, useJamCapture } from './jam-capture.ts'
import { laneCards, startCapture } from './jam-keys.ts'
import { useJamQueue, type JamCard } from './jam-queue.ts'
import { endOnOk, useJamUi } from './jam-state.ts'
import { cmd, endAfterFrames, keysOf, type CmdHandle, type CmdOpts } from './commands.ts'
import { JamStateIcon } from './jam-ui.tsx'
import { BoltGlyph, ChecksGlyph, ClockGlyph, Marver, moreDraftOf, setMoreDraft, useNarrow } from './jam-panel.tsx'
import { useJamVoice, voiceSession, voiceSessionEnd, voiceSessionId } from './jam-voice.ts'
import { HARNESS } from './Comments.tsx'
import { ArrowRightIcon, CaretIcon, CommentIcon, CopyIcon, KeyboardIcon, LaptopIcon, LinkIcon, MicrophoneIcon, MicrophoneSlashIcon, NotebookIcon, UserIcon, WarningIcon, WaveformIcon } from './icons.tsx'
import { Tip } from './Tip.tsx'
import { useSessionClock } from './jam-lane.tsx'
import { CONFIG, stoppedFor, useStore } from './store.ts'
import { api, STOPPED_TIP, useStopped } from './api.ts'

const csrf = () => /(?:^|;\s*)mv_c=([\w-]+)/.exec(document.cookie)?.[1] ?? ''
const now = () => performance.timeOrigin + performance.now()
const CLICK: CmdOpts = { via: 'click', in: 'shell' }

// ---- the session's moves -------------------------------------------------------------------------------

/** Why the last session move was refused (the server's words), for the one line that says so. */
let lastError: string | undefined
async function post(body: Record<string, unknown>, onAnswer?: (ok: boolean) => void): Promise<boolean> {
  const r = await api('jam/session', { method: 'POST', headers: { 'content-type': 'application/json', 'x-mv-c': csrf() }, body: JSON.stringify(body) }).catch(() => null)
  lastError = r && !r.ok ? ((await r.json().catch(() => null)) as { error?: string } | null)?.error : r ? undefined : 'marver dev did not answer'
  // what the server's answer settles happens at once, never behind the refresh (which may be slow, and a push
  // may come first)
  try { onAnswer?.(!!r?.ok) } catch { /* the refresh still runs */ }
  await useJamQueue.getState().load()
  return !!r?.ok
}

/** Start a session: the dev server holds it (it survives a reload); the microphone hears its talk. `reviewing`
 *  (spec 41, Give feedback): the run its first capture is feedback on, snapshotted by the caller - passed to that
 *  capture as it is, instead of whatever review is open when the server answers. */
export async function startSession(opts?: { reviewing?: { card: string; batch: string; rev: number } }): Promise<boolean> {
  if (stoppedFor('Jam needs the canvas running')) return false   // spec 28 A1.11
  const id = `ses-${Date.now()}-${Math.random().toString(36).slice(2, 8).padEnd(6, '0')}`
  // this tab holds the session's microphone (a reload of it takes it back; other tabs never take it) - from
  // the moment the server has it: the push of it may come before the refresh
  // the talk starts once the queue shows the session - whichever comes first: the push (before the answer,
  // or after it), or the refresh; a session ended meanwhile never gets the microphone
  const hear = () => { if (useJamQueue.getState().session?.id === id && voiceSessionId() !== id) void voiceSession(id, now()) }
  // the first capture's start: a session's capture records once the server has it open (spec 45 r4-2), and the
  // caller (Give feedback) reads whether it records when this returns
  let capturing: Promise<boolean> | undefined
  const ok = await post({ action: 'start', id }, (ok) => {
    if (!ok) return
    try { sessionStorage.setItem(MIC_OWNER, id) } catch { /* this page only */ }
    useJamUi.getState().setSheet(null)
    // the session starts capturing at once - its first capture is under way as soon as it starts (its talk
    // begins when that capture ends)
    // (over an open review it follows that review, as S does)
    if (!useJamCapture.getState().current) capturing = opts?.reviewing ? useJamCapture.getState().start(opts.reviewing, id) : startCapture(id)
    hear()
  })
  if (!ok) { useStore.getState().toast('the session could not start - look again'); return false }
  useJamUi.getState().setSheet(null)
  hear()
  await capturing
  return true
}
/** The session whose microphone this tab holds (per tab: it survives a reload, not another tab). */
export const MIC_OWNER = 'mv-jam-session-mic'
export const holdsSessionMic = (id: string): boolean => { try { return sessionStorage.getItem(MIC_OWNER) === id } catch { return false } }

/** End the session - with a record (the wrap-up's instructions and talk switch), or without one. */
export async function endSession(write: { instructions: string; includeTalk: boolean } | null, onAnswer?: () => void): Promise<boolean> {
  const ses = useJamQueue.getState().session
  if (!ses) { useJamUi.getState().setSheet(null); return true }
  // never over a capture still recording, sealing or sending: it belongs in the session (and its record)
  const cap = useJamCapture.getState()
  if (cap.current || Object.keys(cap.caps).length || cap.unsent.length) {
    useStore.getState().toast(cap.current ? 'a capture is recording - end it first (E), then wrap up' : 'a capture is still being sent - a moment, then wrap up')
    return false
  }
  // from here until the server answers, no capture starts (the record must not miss it); the server also
  // refuses the record while a capture of the session is open in any tab
  setSessionEnding(true)
  // each try is its own: an older one finishing late (its refresh slow) never frees what a newer one holds
  const op = ++endingOp
  const mine = () => op === endingOp
  // the server's answer, acted on at once (not behind the refresh): captures may start again; refused, the
  // session goes on - its talk heard again in the tab that holds its microphone, and you are told why
  const answered = (ok: boolean) => {
    if (!mine()) return
    // ended: gone from this page at once - a capture started from here on is not the session's
    if (ok) useJamQueue.getState().forget(ses.id)
    setSessionEnding(false)
    onAnswer?.()
    if (ok) { useJamUi.getState().setSheet(null); return }
    if (useJamQueue.getState().session?.id === ses.id && holdsSessionMic(ses.id) && voiceSessionId() !== ses.id) void voiceSession(ses.id, now())
    useStore.getState().toast(write ? `the record could not be written - ${lastError ?? 'look again'}` : 'the session could not end - look again')
  }
  try {
    // the talk's last words first: they belong in the transcript the record reads
    await voiceSessionEnd()
    return write
      ? await post({ action: 'wrapup', id: ses.id, instructions: write.instructions, includeTalk: write.includeTalk, board: useStore.getState().board }, answered)
      : await post({ action: 'end', id: ses.id }, answered)
  } finally { if (mine()) setSessionEnding(false) }
}
/** The latest try at ending the session (each Write or End is one). */
let endingOp = 0


/** `J` (or the Jam button): at rest, the start sheet (again: closes it); in a session, the wrap-up - a
 *  capture recording ends first, and the wrap-up waits for its read-back to close. `h`: its `jam-session`, from the input. */
export function pressJ(h: CmdHandle) {
  const ui = useJamUi.getState()
  // the canvas stopped (spec 28 A1.11): a sheet open still closes; nothing new starts or wraps up
  if (!ui.sheet && stoppedFor('Jam needs the canvas running')) { h.noop('stopped'); return }
  if (!useJamQueue.getState().session) { ui.setSheet(ui.sheet === 'start' ? null : 'start'); return }
  if (ui.sheet === 'wrap' || ui.sheet === 'wrap-pending') { ui.setSheet(null); return }
  if (useJamCapture.getState().current) { useJamCapture.getState().end(true); ui.setSheet('wrap-pending'); return }
  ui.setSheet('wrap')
}

// ---- the Jam button ----------------------------------------------------------------------------------------

/** The session's length in minutes, ticking. */


export function JamButton({ inPlay }: { inPlay?: boolean }) {
  const session = useJamQueue((s) => s.session)
  const recording = useJamCapture((s) => !!s.current)
  const sheet = useJamUi((s) => s.sheet)
  const voice = useJamVoice()
  const minutes = useSessionClock(session?.since)
  // off: no, blocked, no engine - or stopped (another tab has it, the connection went) while you said yes
  const micOff = voice.choice === 'no' || voice.denied || voice.server === 'unavailable' || (!!session && voice.choice === 'yes' && !voice.live && !recording)
  const state = recording ? 'rec' : session ? 'live' : 'idle'
  // the canvas stopped (spec 28 A1.11): quiet, saying why - a capture already recording goes on
  const stopped = useStopped()
  const label = stopped ? <div className="sh-tip-lines"><b>Jam needs the canvas running</b><small>{STOPPED_TIP}</small></div>
    : session ? <><b>End the session</b><span>J</span></> : <><b>Jam session</b><span>J</span></>
  return (
    <Tip side="bottom" inv={inPlay} label={label}>
      <button className={`sh-pill-btn jm-jam${state !== 'idle' ? ` ${state}` : ''}${sheet === 'start' || sheet === 'wrap' ? ' press' : ''}${stopped ? ' off' : ''}`}
        data-jam-button={state} data-stopped={stopped ? '' : undefined} aria-disabled={stopped || undefined} aria-label={session ? 'End the Jam session' : 'Jam session'} onClick={() => pressJ(cmd('jam-session', { via: 'click', in: 'pill' }))}>
        {/* the whole session reads as on: the dot pulses from start to end, between captures too */}
        {session || recording ? <i className="jm-live-dot" /> : <WaveformIcon size={16} />}
        {session && <span className="jm-clock">{minutes}</span>}
        {session && micOff && <MicrophoneSlashIcon size={14} className="jm-nomic" />}
      </button>
    </Tip>
  )
}

// ---- the start sheet -----------------------------------------------------------------------------------------

/** Jam's keys, one list: the shortcuts tooltip (the key table in jam-keys.ts is the source of truth). */
export const JAM_KEYS: [string, string][] = [
  ['Start a capture', 'S'], ['Send it to the agent', 'E'], ['Review it first', '⇧E'], ['Drop it', 'esc'], ['Add a note', 'N'], ['Picture of the frame', 'I'],
  ['Resume a capture', 'R'], ['The captures', 'Q'], ['Open a capture', '⏎'], ['Keep it, not sent', 'K'], ['Review the next', 'V'], ['End the session', 'J'],
]

/** "Keyboard shortcuts": one row; hovering or focusing it shows every Jam key in one column, action then
 *  key, in the inverse theme. */
function ShortcutsRow() {
  const [on, setOn] = useState(false)
  return (
    <div className={`jm-sc-row${on ? ' hover' : ''}`} tabIndex={0} data-jam-shortcuts=""
      onMouseEnter={() => setOn(true)} onMouseLeave={() => setOn(false)} onFocus={() => setOn(true)} onBlur={() => setOn(false)}>
      <KeyboardIcon size={15} /><span>Keyboard shortcuts</span><span className="v">View<CaretIcon size={10} style={{ transform: 'rotate(-90deg)' }} /></span>
      {on && (
        <div className="jm-sctip" style={{ right: 'calc(100% + 18px)', top: -8 }} role="tooltip">
          <div className="hd">Jam keys</div>
          {JAM_KEYS.map(([a, k]) => <div key={a}>{a}<b>{k}</b></div>)}
        </div>
      )}
    </div>
  )
}

/** What the owner's prefs GET says beside the switches: what a run Marver spawns would be now (null with no daemon in this
 *  server) and this folder, for the connect command. */
interface WhoInfo { fallback?: { kind: 'fork' | 'fresh'; agent: string; tooLong?: boolean } | null; folder?: string }

/** The command that opens a session here: the folder in single quotes (a quote in it closed, escaped and reopened). */
export const connectCommand = (folder: string, agent: 'claude' | 'codex') => `cd '${folder.replace(/'/g, `'\\''`)}' && ${agent}`

/** Who does the work, and with what (spec 29b): your own coding-agent session while the Jam session runs, a copy of
 *  it, or a background agent - and the three switches over what the runs Marver spawns may use. A session takes the work
 *  only when it is connected: the terminal CLI (Claude Code or Codex) or Cursor's agent, opened in this folder, whose
 *  hooks write its connection file. Claude Desktop and sessions in other folders never connect; with none, the row says
 *  so, says what does each run (the prefs GET's `fallback`, the same choice a run makes), and one note offers the
 *  command that opens one. */
function WhoWorks({ fallback: fallbackName }: { fallback: string }) {
  const sessions = useJamQueue((s) => s.sessions)
  const settings = useJamQueue((s) => s.settings)
  const agent = useJamQueue((s) => s.agent)
  const away = useJamQueue((s) => s.away)
  const [info, setInfo] = useState<WhoInfo | null>(null)
  const sel = sessions.find((x) => x.selected)
  // asked again whenever what it answers for changes (R16): the sessions open, the one selected, the switches that decide
  // who works - a session opened or ended with the sheet open, a switch flipped, says the new answer
  const asks = [sessions.map((x) => x.id).join(','), sel?.id ?? '', away ? `${away.agent}:${away.why}` : '', settings?.session, settings?.context, settings?.runner, agent].join('|')
  useEffect(() => {
    let current = true   // an answer overtaken by a newer question is dropped
    api('jam/prefs', { headers: { 'x-mv-c': csrf() } }).then((r) => (r.ok ? r.json() : null)).then((v) => { if (current) setInfo(v) }, () => {})
    return () => { current = false }
  }, [asks])
  if (!settings) return <div className="row"><ArrowRightIcon size={15} /><span>Hands work to</span><span className="v"><span className="jm-agent"><i />{fallbackName}</span></span></div>
  const context = settings.context !== 'fresh'
  const name = (a: string) => HARNESS[a] ?? a
  const fb = info?.fallback ?? null
  const fbName = name(fb?.agent ?? agent ?? '')
  const background = fb ? (fb.kind === 'fork' ? 'With your last session\'s context' : 'Starting fresh') : context ? 'With your last session\'s context' : 'Starting fresh'
  // the tools that connect a session of their own here; any other agent only ever runs in the background
  const connects = agent === 'claude' || agent === 'codex' || agent === 'cursor'
  const who: { line: string; small: string; kind: string; long?: boolean } = !settings.session || !context || settings.runner === 'background'
    ? { line: `A background agent - ${fbName}`, small: background, kind: 'background' }
    : sel
    ? { line: `Your ${name(sel.agent)} session`, small: sel.agent === 'claude' ? 'With everything it has' : fb?.kind === 'fork' ? 'While it works; idle, a copy of it' : 'While it works; idle, a fresh agent', kind: sel.agent }
    : away
    ? { line: `Your ${name(away.agent)} session takes no work`, small: away.why === 'plan' ? 'It is in plan mode' : 'It is muted until it ends', kind: 'away' }
    : !connects
    ? { line: `A background agent - ${fbName}`, small: background, kind: 'background' }
    : { line: `No ${name(agent!)} session open in this folder`, kind: 'none', long: true,
      small: settings.runner === 'session' ? 'Runs wait until one opens'
        : !fb ? 'A background agent does each run.'
        : fb.kind === 'fork' ? 'A copy of your last one does each run. Runs on the same frame go one after another.'
        : fb.tooLong ? 'Your last session is too long to copy, so a fresh agent does each run.'
        : 'A fresh agent does each run. Runs on the same frame go one after another.' }
  // several sessions: the next one takes the work (one click), until it ends
  const next = sessions.length > 1 ? sessions[(sessions.findIndex((x) => x.selected) + 1) % sessions.length] : undefined
  // a switch's name, never its value; the command ends on the save's answer
  const set = (arg: string, p: Parameters<ReturnType<typeof useJamQueue.getState>['setPrefs']>[0]) => void endOnOk(cmd('jam-pref', { ...CLICK, arg }), useJamQueue.getState().setPrefs(p), 'api')
  const sw = (on: boolean) => <span className="v">{on ? 'On' : 'Off'}<i className={`jm-switch${on ? ' on' : ''}`} /></span>
  // the one note, only while no session is open here: how to open one that joins (a session in plan mode or muted is open)
  const command = who.kind === 'none' && (agent === 'claude' || agent === 'codex') && typeof info?.folder === 'string' ? connectCommand(info.folder, agent) : null
  const copy = () => {
    const t = useStore.getState().toast
    const h = cmd('jam-copy-command', CLICK)
    if (!command) { h.fail('clipboard-blocked'); return }
    navigator.clipboard?.writeText(command).then(() => { h.done(); t('command copied - paste it in a terminal') }, () => { h.fail('clipboard-blocked'); t('copy blocked - select it manually') })
      ?? (h.fail('clipboard-blocked'), t('copy unavailable - select it manually'))
  }
  return (<>
    {(() => {
      const body = (<>
        <UserIcon size={15} />
        <span>{who.line}<br /><small title={next ? `${sessions.length} sessions open - click for the next` : who.small}>{next ? `${sessions.length} open · click for the next` : who.small}</small></span>
        {sel && <span className="v"><span className="jm-agent"><i /></span></span>}
      </>)
      const cls = `row jm-two${who.long && !next ? ' jm-wrap' : ''}`
      return next
        ? <button className={cls} data-jam-who={who.kind} onClick={() => set('agent', { pick: next.id })}>{body}</button>
        : <div className={cls} data-jam-who={who.kind}>{body}</div>
    })()}
    {who.kind === 'none' && agent === 'claude' && (
      <div className="note-line info jm-connect" data-jam-connect="claude"><LaptopIcon size={14} />
        <span>Want your own session to take the work, several runs at once? Open a terminal in this folder and run <code>claude</code>. This row changes when it joins. Claude Desktop and sessions in other folders can't take the work.</span>
        {command && <button className="jm-copy" data-jam-connect-copy="" onClick={copy}><CopyIcon size={12} />Copy</button>}
      </div>
    )}
    {who.kind === 'none' && agent === 'codex' && (
      <div className="note-line info jm-connect" data-jam-connect="codex"><LaptopIcon size={14} />
        <span>Open a terminal in this folder and run <code>codex</code>, then type <code>/hooks</code> once and trust Marver's.</span>
        {command && <button className="jm-copy" data-jam-connect-copy="" onClick={copy}><CopyIcon size={12} />Copy</button>}
      </div>
    )}
    {who.kind === 'none' && agent === 'cursor' && (
      <div className="note-line info jm-connect" data-jam-connect="cursor"><LaptopIcon size={14} /><span>Open this folder in Cursor and start an agent chat.</span></div>
    )}
    <button className="row jm-two" data-jam-switch="mcp" onClick={() => set('mcp', { mcp: !settings.mcp, skills: !settings.mcp })}>
      <LinkIcon size={15} /><span>MCP servers and skills<br /><small>Background runs use yours</small></span>{sw(settings.mcp)}
    </button>
    <button className="row jm-two" data-jam-switch="context" onClick={() => set('context', { context: context ? 'fresh' : 'fork' })}>
      <NotebookIcon size={15} /><span>Your session's context<br /><small>Your session or a copy works</small></span>{sw(context)}
    </button>
    <button className="row jm-two" data-jam-switch="others" onClick={() => set('collaborators', { others: !settings.others })}>
      <CommentIcon size={15} /><span>Collaborators' comments<br /><small>Their words reach the agent</small></span>{sw(settings.others)}
    </button>
  </>)
}

export function StartSheet({ style }: { style?: CSSProperties }) {
  const agent = useJamQueue((s) => s.agent)
  const voice = useJamVoice()
  const mic = voice.choice === 'yes' && voice.server !== 'unavailable' && !voice.denied
  const name = agent ? HARNESS[agent] ?? agent : null
  return (
    <div className="jm-panel jm-sheet" data-jam-sheet="start" style={style}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <h3>Jam session</h3>
        <p>Start captures at once. Between captures the session stays on; S captures again, J wraps up.</p>
      </div>
      <div className="rows">
        <button className="row" data-jam-mic-switch={mic ? 'on' : 'off'} onClick={() => { const h = cmd('jam-pref', { ...CLICK, arg: 'mic' }); void voice.setChoice(mic ? 'no' : 'yes'); h.done() }}>
          {mic ? <MicrophoneIcon size={15} /> : <MicrophoneSlashIcon size={15} />}
          <span>Microphone<br /><small>Transcribed on this Mac{CONFIG.jam?.names ? ' · Claude Haiku names each capture from its words, sent to Anthropic' : ''}</small></span>
          <span className="v">{mic ? 'On' : 'Off'}<i className={`jm-switch${mic ? ' on' : ''}`} /></span>
        </button>
        {name
          ? <WhoWorks fallback={name} />
          : <div className="note-line warn" style={{ margin: '4px 0' }}><WarningIcon size={14} /><span>No coding agent found - work waits in the queue.<br /><code style={{ color: 'inherit', opacity: .8 }}>npx marver init</code> sets one up.</span></div>}
      </div>
      <ShortcutsRow />
      <div className="actions">
        <span className="sp" />
        <button className="jm-btn ghost" onClick={() => { cmd('jam-sheet-close', CLICK); useJamUi.getState().setSheet(null) }}>Not now</button>
        <button className="jm-btn primary" onClick={() => void endOnOk(cmd('jam-start', CLICK), startSession())}>Start <kbd>⏎</kbd></button>
      </div>
    </div>
  )
}

// ---- the wrap-up ----------------------------------------------------------------------------------------------

/** The open wrap-up sheet's Write the record (the key row calls it, with its `jam-wrap-send`). */
export const wrapWrite: { current: ((h: CmdHandle) => void) | null } = { current: null }

const STATE_NOTE: Partial<Record<JamCard['state'], string>> = {
  draft: 'to confirm', confirming: 'sending', queued: 'queued', working: 'with the agent', asks: 'asks you', review: 'to review',
  done: 'done', kept: 'kept - for the record', failed: 'failed',
}

export function WrapSheet({ style }: { style?: CSSProperties }) {
  const session = useJamQueue((s) => s.session)
  const cards = useJamQueue((s) => s.cards)
  const run = useJamQueue((s) => s.run)
  const agent = useJamQueue((s) => s.agent)
  const [text, setText] = useState('')
  const [talk, setTalk] = useState(true)
  const [talkMin, setTalkMin] = useState(0)
  const [tags, setTags] = useState(0)
  const [folder, setFolder] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => {
    api('jam/session', { headers: { 'x-mv-c': csrf() } }).then((r) => (r.ok ? r.json() : null)).then((b) => { setTalkMin(b?.talkMinutes ?? 0); setTags(b?.tags ?? 0); setFolder(typeof b?.folder === 'string' ? b.folder : null) }, () => {})
    requestAnimationFrame(() => field.current?.focus())
  }, [])
  // the field grows with its words: three lines at least
  useEffect(() => { const el = field.current; if (el) { el.style.height = 'auto'; el.style.height = `${Math.max(el.scrollHeight, 66)}px` } }, [text])
  useEffect(() => () => { wrapWrite.current = null }, [])
  const tries = useRef(0)   // (a hook: above the early return)
  if (!session) return null
  const minutes = Math.max(1, Math.round((Date.now() - session.since) / 60_000))
  // the session's captures - the lane's tiles - with where each stands
  const caps = laneCards(cards, run).filter((c) => c.kind === 'capture' && c.session === session.id && c.state !== 'dropped')
  const name = agent ? HARNESS[agent] ?? agent : 'your agent'
  // Write is busy until the server answers THIS try (an older try's late end never frees it)
  const write = async (h: CmdHandle) => {
    if (busy) { h.noop('busy'); return }
    const n = ++tries.current
    setBusy(true)
    await endOnOk(h, endSession({ instructions: text.trim(), includeTalk: talk }, () => { if (n === tries.current) setBusy(false) }))
    if (n === tries.current) setBusy(false)
  }
  // ⏎ anywhere in the sheet writes the record - it never reaches a panel beneath it (jam-keys' sheet row)
  wrapWrite.current = (h) => void write(h)
  const summary = caps.length
    ? `${caps.length} capture${caps.length === 1 ? '' : 's'} in ${minutes} min.`
    : `No captures in ${minutes} min.`
  return (
    <div className="jm-panel jm-wrapup" data-jam-sheet="wrap" style={style}>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
        <div className="top"><h3>Wrap up the session</h3><span className="dim">{minutes} min</span></div>
        <p>{summary}{tags ? ` ${tags} tag${tags === 1 ? ' was' : 's were'} answered in ${tags === 1 ? 'its thread' : 'their threads'}.` : ''}</p>
      </div>
      {caps.length > 0 && (
        <div className="jm-list">
          {caps.map((c) => (
            <div key={c.id} className={c.state === 'done' || c.state === 'kept' ? 'dim' : undefined} data-jam-wrap-row={c.state}>
              <JamStateIcon state={c.state as any} /><span>{c.title ?? 'Capture'}</span><small>{STATE_NOTE[c.state] ?? c.state}</small>
            </div>
          ))}
        </div>
      )}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <span className="hd">For {name}</span>
        <textarea ref={field} className="jm-field" rows={3} value={text} data-jam-wrap-field=""
          placeholder="How should it take this in? Do the checkout fixes first, file the small ideas as backlog..."
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation()
            if ((e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return
            if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); void write(cmd('jam-wrap-send', { via: 'key', in: 'shell', keys: keysOf(e) })) }
            else if (e.key === 'Escape') { e.preventDefault(); cmd('jam-sheet-close', { via: 'key', in: 'shell', keys: keysOf(e) }); useJamUi.getState().setSheet(null) }
          }} />
      </div>
      <div className="rows">
        <button className="row" data-jam-talk={talk ? 'on' : 'off'} onClick={() => { cmd('jam-talk', CLICK); setTalk(!talk) }}>
          <span>Include what was said between captures</span>
          <span className="v">{talkMin ? <small>{talkMin} min</small> : null}<i className={`jm-switch${talk ? ' on' : ''}`} /></span>
        </button>
      </div>
      <p style={{ fontSize: 12, color: 'var(--glass-ink-3)', margin: 0 }}>
        {name} reads your instructions, every capture you sent or kept with its reply, and your verdicts{talk ? ', and what was said between captures' : ''}. It writes one page{folder ? <> in <code>{folder}</code></> : null} and nothing else.
      </p>
      <div className="actions">
        <button className="jm-btn ghost" onClick={() => void endOnOk(cmd('jam-end-bare', CLICK), endSession(null))}>End without a record</button>
        <span className="sp" />
        <button className="jm-btn primary" disabled={busy} onClick={() => void write(cmd('jam-wrap-send', CLICK))}>Write the record <kbd>⏎</kbd></button>
      </div>
    </div>
  )
}

// ---- the record, in the focus panel ------------------------------------------------------------------------

/** A session record (a wrap-up card): the page the agent wrote, its reply, and the review's moves. */
export function RecordDetail({ card, agent, more, busy = false, onMore, onMoreOpen, onGood, onLater, onRetry, onDrop, of, onPrev, onNext }: {
  card: JamCard; agent: string; more: boolean; of?: [number, number]
  /** a decision on it is with the server (`deciding`, as the review card's): every verdict and Send wait, as the keys do */
  busy?: boolean
  /** the review's decisions (spec 41: `decideAndNext`, the one path for clicks and keys - it starts their command from
   *  how they came, waits for the server, then opens the next review) */
  onMore(text: string, o: CmdOpts): void; onMoreOpen(on: boolean): void; onGood(o: CmdOpts): void; onLater(o: CmdOpts): void
  /** a record job that failed: try it again, or let it go */
  onRetry(h: CmdHandle): void; onDrop(h: CmdHandle): void
  onPrev?: () => void; onNext?: () => void
}) {
  const [rec, setRec] = useState<{ file: string; text: string | null; reply?: string } | null>(null)
  useEffect(() => {
    let live = true
    api(`jam/record?id=${encodeURIComponent(card.id)}`, { headers: { 'x-mv-c': csrf() } })
      .then((r) => (r.ok ? r.json() : null)).then((b) => { if (live && b) setRec(b) }, () => {})
    return () => { live = false }
  }, [card.id, card.state, card.rev])
  // unsent words outlive the panel (a click elsewhere closes it), as a capture review's do - the record opens on its
  // verdicts, and the words come back when Quick fix opens (spec 41, as a capture review)
  const [note, setNoteState] = useState(() => moreDraftOf(card.id))
  const setNote = (t: string) => { setNoteState(t); setMoreDraft(card.id, t) }
  // left on purpose (Esc cleared the draft): the field's words go too; closed by a click elsewhere, they stay
  useEffect(() => { if (!more && !moreDraftOf(card.id)) setNoteState('') }, [more])
  const field = useRef<HTMLTextAreaElement>(null)
  useEffect(() => { if (more) field.current?.focus() }, [more])
  const review = card.state === 'review'
  const failed = card.state === 'failed'
  // under 480 px the verdicts show their glyphs only, as the review card's
  const root = useRef<HTMLDivElement>(null)
  const narrow = useNarrow(root)
  return (
    <div ref={root} className={`jm-panel jm-review jm-record-panel${narrow ? ' narrow' : ''}`} data-jam-record="">
      <div className="top">
        <JamStateIcon state={card.state as any} />
        <h3>{card.title ?? 'Session record'}</h3>
        {of && <><span className="dim">{of[0]} of {of[1]}</span>
          <button className="jm-iconbtn" disabled={!onPrev} onClick={() => { cmd('jam-step', { ...CLICK, arg: 'prev' }); onPrev?.() }} aria-label="Previous"><CaretIcon size={11} style={{ transform: 'rotate(90deg)' }} /></button>
          <button className="jm-iconbtn" disabled={!onNext} onClick={() => { cmd('jam-step', { ...CLICK, arg: 'next' }); onNext?.() }} aria-label="Next"><CaretIcon size={11} style={{ transform: 'rotate(-90deg)' }} /></button></>}
      </div>
      <div className="meta"><span><code>{rec?.file ?? card.file ?? 'context/sessions/'}</code></span><i /><span>{agent}</span></div>
      {rec?.reply && <div className="jm-reply"><Marver size={20} /><p>{rec.reply}</p></div>}
      <div className="jm-body">
        {failed ? <div className="note-line err" data-jam-record-failed=""><WarningIcon size={14} /><span>The record was not written{card.note ? ` - ${card.note}` : ''}. Retry runs it again.</span></div>
          : rec?.text ? <div className="jm-record">{rec.text}</div>
          : <div className="note-line info"><span>{review ? 'The record file is not there - the agent may not have written it.' : card.state === 'working' ? 'The agent is writing the record...' : 'Queued - the record is written when the agent is free.'}</span></div>}
      </div>
      {failed && <div className="rule" />}
      {failed && (
        <div className="actions">
          <button className="jm-btn primary" data-jam-run-act="retry" onClick={() => onRetry(cmd('jam-retry', CLICK))}>Retry</button>
          <button className="jm-btn ghost" data-jam-run-act="drop" onClick={() => onDrop(cmd('jam-drop', CLICK))}>Drop</button>
        </div>
      )}
      {review && <div className="rule" />}
      {review && (more ? (
        <div className="jm-more" data-jam-quickfix="">
          <textarea ref={field} className="txt" rows={1} value={note} placeholder="What should the record add or change?"
            onChange={(e) => setNote(e.target.value)}
            onKeyDown={(e) => {
              e.stopPropagation()
              if ((e.nativeEvent as unknown as { isComposing?: boolean }).isComposing) return
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); if (note.trim() && !busy) onMore(note.trim(), { via: 'key', in: 'shell', keys: keysOf(e) }) }
              // Esc closes the composer and keeps its words (spec 41, as the capture review's Quick fix)
              if (e.key === 'Escape') { e.preventDefault(); cmd('jam-field-discard', { via: 'key', in: 'shell', keys: keysOf(e), arg: 'more' }); onMoreOpen(false) }
            }} />
          <button className="jm-send" disabled={!note.trim() || busy} onClick={() => onMore(note.trim(), CLICK)}>Send <kbd>⏎</kbd></button>
        </div>
      ) : (
        // the review card's verdict row (spec 41): keys only in the tooltips; no Give feedback - a capture never improves a record
        <div className="jm-rv-verdicts" data-jam-verdicts="" aria-busy={busy || undefined}>
          <Tip label="Quick fix" keys="⇧⏎" delay={700}>
            <button className="jm-btn ghost" data-verdict="quick" aria-label="Quick fix" disabled={busy}
              onClick={() => { const h = cmd('jam-more', CLICK); if (busy) { h.noop('busy'); return } onMoreOpen(true); endAfterFrames(h) }}><BoltGlyph />{!narrow && 'Quick fix'}</button></Tip>
          <span className="sp" />
          <Tip label="Keep for later" keys="→" delay={700}>
            <button className="jm-btn ghost" data-verdict="later" aria-label="Keep for later" disabled={busy} onClick={() => onLater(CLICK)}><ClockGlyph />{!narrow && 'Keep for later'}</button></Tip>
          <Tip label="Approve all changes" keys="⏎" delay={700}>
            <button className="jm-btn ghost" data-verdict="good" aria-label="Approve all changes" disabled={busy} onClick={() => onGood(CLICK)}><ChecksGlyph />{!narrow && 'Approve all changes'}</button></Tip>
        </div>
      ))}
    </div>
  )
}

// ---- in play: the lane folds to a counter ---------------------------------------------------------------

/** The run's captures as a counter beside the navigator, by where they stand; Q opens the lane. */
export function PlayCounter({ cards, style }: { cards: { state: JamCard['state'] }[]; style?: CSSProperties }) {
  const n = (s: JamCard['state']) => cards.filter((c) => c.state === s).length
  // what needs you first, then what runs; what is settled counts as one more pair (the run still shows)
  const pairs = (['asks', 'failed', 'review', 'draft', 'confirming', 'working', 'queued'] as const).map((s) => [s, n(s)] as const).filter(([, k]) => k > 0)
  const settled = cards.filter((c) => c.state === 'done' || c.state === 'kept').length
  if (!pairs.length && !settled) return null
  return (
    <div className="jm-count jm-stage" data-jam-counter="" style={style} onClick={() => { const h = cmd('jam-lane', CLICK); useJamUi.getState().setLaneKeys(true); endAfterFrames(h) }}>
      {pairs.map(([s, k]) => <span key={s}><JamStateIcon state={s as any} size={13} />{k}</span>)}
      {settled > 0 && <span key="done"><JamStateIcon state="done" size={13} />{settled}</span>}
      <i className="sep" /><span className="q">Q</span>
    </div>
  )
}
