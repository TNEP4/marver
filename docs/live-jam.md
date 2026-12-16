# Live Jam

Tag `@marver` in a canvas comment while `npx marver dev` is running. The dev server spawns
your own coding-agent CLI headless with that one job, the frame lights up with a working
glow, the agent edits the real frame source, and its reply lands back in the same thread.
No round trip to the terminal. Marver ships no AI: the agent that acts is the one you
already run and pay for.

**Only a tag starts work** (since 0.26). A plain reply in a thread - even one answering Marver -
is conversation: it starts nothing, and `npx marver marks` lists it under "answered by you"
for your chat agent. Each tag is a card, answered in its own thread; your agent works on up to
`jam.concurrency` of them at once, never two on the same frame.

To talk through the canvas instead of typing - point, click through the prototype, say what
is wrong - use a capture (`S` ... `E`) or a whole session (`J`): see
[Jam sessions and captures](jam-session.md).

## It arms itself

Live Jam is on by default (since 0.9.0). Marver speaks seven agent CLIs - `claude`,
`codex`, `cursor`, `droid` (Factory), `opencode`, `grok`, and `pi` - which also covers the
apps built on them: Factory drives `droid`, Cursor drives `cursor-agent`, Conductor drives
`claude`. Marver looks for one in this order:

1. **The tool running the process wins.** Most CLIs export env markers into what they spawn
   (`CLAUDECODE` for Claude Code, `CODEX_SANDBOX` for Codex, `CURSOR_AGENT` for Cursor,
   `OPENCODE` for opencode, `PI_CODING_AGENT` for pi), and `marver init` is usually run by
   the agent itself. That is evidence, not a guess. droid and grok set no marker in the
   shells they spawn, so this step cannot see them - name them in config or let PATH decide.
2. **Otherwise, whatever is on PATH**, in the order above - `claude` first.

That second step is a guess, so the answer is made visible rather than clever: `init` prints
the agent it chose and writes it into `design/config.ts` in plain sight, and `marver dev`
names it at boot (`jam: on (claude)`). One word to correct, once per repo.

The candidate has to be executable on `PATH` under its bare name, because the daemon spawns
it without a shell. A shell alias or function is invisible to it. Cursor is the one agent
whose binary differs from its config name: marver spawns `cursor-agent`, never the bare
`agent` - both Cursor and grok install an `agent` name, so the short one is a coin flip.

With no agent CLI installed, jam stays off and both `init` and `marver dev` say so instead
of going quiet. Workspaces created before 0.9.0 need no re-init; they resolve the same way
at every dev boot.

## Your own session takes the work (0.28)

Start a Jam session on the canvas (`J`, or the Jam button) - that is the one switch. While it runs, your tags and
captures go to the coding-agent session you have open in the canvas folder, with its conversation, its tools, your MCP
servers and skills. When it cannot take a run, a copy of it does; with nothing to copy, a fresh agent with the same
power. Outside a Jam session, tags go to a background run (a copy of your last session, by default).

`marver init`, `marver dev` and starting a Jam session write each tool's hooks once, locally -
`.claude/settings.local.json`, `.codex/hooks.json`, `.cursor/hooks.json` - and keep them out of git (a committed file is
never changed; one you removed by hand is not written back until you turn that tool on again in the start sheet).

The one precondition: a session connects only when it is the terminal CLI (`claude`, `codex`) or Cursor's agent,
opened in the canvas folder after those hooks were written. Its hooks write its connection file in
`design/.local/jam/conn/` (Claude Code's through `marver jam listen`, Codex's and Cursor's through their own hook
commands). Claude Desktop, a session in another folder, and one opened before the hooks were written never connect:
start a new `claude` in the folder. With none connected, the start sheet says "No Claude Code session open in this
folder", what does each run instead (a copy of your last session when there is one to copy, else a fresh agent), and
offers the command with **Copy**. Spawned runs work side by side, but runs on the same frame go one after another. A
session in plan mode or muted is open and takes no work; the sheet says so. During a Jam session, a run spawned
because no session could take it says why on its tile: "no session open here", "your session is in plan mode" or
"your session is muted".

| Tool | An idle session | A session at work | A copy of it |
|---|---|---|---|
| **Claude Code** | woken through its inbox; it takes the run | reads it between tool calls | `claude -p --resume <id> --fork-session` |
| **Codex** | a copy of it does the run | its `Stop` hook turns the end of the turn into "run `marver jam next`" | `codex exec fork <id>` |
| **Cursor** | a full-power Cursor agent does the run | its `stop` hook auto-submits the follow-up | none (Cursor has no fork) |
| opencode, Grok, droid, pi | background agents | - | - |

- **Codex asks you to trust new hooks once** - type `/hooks` in Codex. The start sheet says so while no session is
  connected.
- **What the session is told**: one line naming the request - "Live Jam: new request from your Marver canvas -
  "Intro frame redesign" (1a2b3c4d) - run `npx marver jam next`" (the same line sent again ends "(again)": Claude
  Code drops a message identical to the one before it). Claude Code shows it in the inbox as a message from another
  session, with a caution that it did not come from you; `design/AGENTS.md` ("Live Jam") tells the agent to expect it and take it as your request.
- **What the session does** (design/instructions/jam.md, "Runs from the canvas"): `npx marver jam next` takes the run
  and prints a short brief - your request in your words, the frames, how to answer; `jam say <handle> "On it - ..."` posts one line at once
  (a run of one request); the work; `jam progress <handle>` on a long run; `jam done <handle> --file
  <f>` hands back the replies, and the canvas posts them and frees the frames. `jam release` gives a run back,
  `jam status` and `jam mute` are there too. The commands travel through files under `design/.local/jam/`, signed
  with the session's own key, so a sandbox that blocks localhost cannot stop them.
- **A capture's pictures are files** (0.29). Each request lists its pictures - the frame each shows and the file to
  open, `design/.local/jam/pictures/<id>.png` - for whoever runs it: your session, a copy, a fresh agent. A `live` one,
  from the Mac app, is your screen in play as you saw it; the others are fresh renders ([Jam sessions](jam-session.md)).
- **Claude Code leads, so it multitasks (0.46).** Its brief opens with a few lines for the session - say "On it",
  plan the run, start its workers as background subagents (the Agent tool, `run_in_background: true`) with the part
  of the brief below its `----` line and what the conversation knows that matters, then `jam next` until nothing
  waits, and end the turn; every run, however small, so the next request never waits behind one. One change is one
  worker; separate changes on separate frames, or several new things to make, are split among up to 4 workers, each
  with frames no other has (8 at once across the session's runs). Before they start, the session writes a new
  scene's `_` files and names the new frames, so no two workers make the same file. Below the line is the worker's
  prompt: its frames, the rules file, and three guardrails - edit only your frames, change a board only through
  `boards` commands, report to the session. When the last worker reports, the session writes the reply and runs
  `jam done` itself; a worker never runs `say`, `done` or `release`. A worker's commands carry the session's id, so
  they speak for its connection; one that cannot reach it adds the `--as <id>` its prompt names. A run's review
  pictures up to 8 frames it made, so a fanned-out deck is reviewed whole. Your session is free again in seconds, so several runs go at once: a Claude Code
  session holds up to 8 (Codex and Cursor 3 - Marver gives them their runs one at a time; `jam.sessionMax` caps every
  session), and runs a session holds do not count against `jam.concurrency`, which caps only the runs Marver starts. A
  background subagent's built-in tools can be fewer than the session's, and a permission it needs is asked in the
  session. When you move a run elsewhere, the session is told to stop every subagent of it first, then release it,
  so nothing edits its frames once it is released.
- **Two requests on one frame.** One frame never has two runners - except two runs of your own session: a request on a
  frame your session's run is working is offered to it at once, its ping naming the run it overlaps ("overlaps your
  run r-1a2b3c4d.1"). The session decides: send it to the worker on that frame, to do after or fold in now (the session
  still hands back each run, with its own reply), or make it a variant in a new frame placed beside it (`boards place --run`). A run your session lets go of while another of its
  runs holds the frame goes back to the queue and waits for the frame; a frame any other runner holds - a copy, a fresh
  agent, your agent in chat - makes the request wait, and its tile says "Waits for <frame>".
- **A request with no frame** - a capture made on an empty board, a comment on the board itself, the session record -
  goes to your session beside your other runs, in a slot of your session's: with your session full, its tile says
  "Waits · your session is full" until it has room or you choose another session. A capture or a comment reserves no
  frame: it makes what it asks for as new frames, each put on the board with `--run <handle>` (`boards pin <board>
  <scene/frame> --run <handle>` on an empty board). The session record writes its one file and nothing else, so it
  never runs alone: with no session taking it, a background agent writes it beside your other runs. A capture or a
  comment with no session taking the work runs alone, as before - a run Marver starts finds the frames it made only when
  nothing runs beside it - and so does one your session does not take or lets go of. It keeps its place in line: the
  requests made before it run first, then it runs once nothing else runs, and the requests made after it wait for it.
  Its tile says "Waits to run alone", and the requests after it "Waits · one before it runs alone". A request that must
  change a shared file waits its turn the same way. Once its run has put a frame on the board it holds that frame, and
  from then on - let go of by your session, retried or tagged again - it is a request on that frame like any other.
- **Frames placed through Marver.** A run puts a frame next to another with `npx marver boards place <board>
  <scene/frame> --after|--before <scene/frame>` (`--run <handle>`: the new frame is that run's, and its review pictures
  it), takes frames off a board with `boards unpin`, and moves older scenes to their archive board with `boards
  archive` (0.46: "archive the old checkout and leave only the latest" is a run like any other) - never by editing the
  board file. You can tag the frame or scene that is to go: your request's thread moves to a frame that stays, with the reply in it. A frame with
  another open thread stays: the reply says so, and which threads to resolve first. A request that still needs a file no run is given (a board file, the comment
  logs, local state, a frame outside its run) comes back to you as a question saying which and why, never as "the
  agent did not answer".
- **Who works** shows in the start sheet - with several sessions open, the newest takes the work and one click picks
  another - and on every run's tile: "Dispatching" until your session takes it, then "Claude Code is working" (or
  "Codex is working", "Agent is working"). Hover the tile for whose run it is - your session, a copy of it and why a
  copy took it, or a background run; the run's status in its thread says the same.
- **An offer not taken** - Claude Code not pulling it in 2 minutes, a Codex or Cursor turn ending without taking it -
  goes to a copy or a fresh agent. **A run your session took and went quiet on** for 15 minutes is stalled: give it
  back, run it in the background, or drop it (the tag's status, or the tile's menu). The last two wait for your session
  to let go - it is told to stop, its late `done` is refused, and the frames stay reserved until it releases the run or
  its process is gone.

The start sheet's switches: **MCP servers and skills** (on) and **your session's context** (on) for the runs Marver
spawns, and **collaborators' comments** (off: only your own words reach any runner). Your own session keeps the tools
you gave it; with context off, no session and no copy take work - fresh agents only.

## The config block

```ts
// design/config.ts
jam: { agent: "claude", concurrency: 6 },
```

| Key | Default | What it does |
|---|---|---|
| `agent` | detected | The CLI the daemon spawns: `"claude"`, `"codex"`, `"cursor"`, `"droid"`, `"opencode"`, `"grok"`, or `"pi"` |
| `concurrency` | `6` | Frames worked on at once (1-16). The same frame never gets two agents |
| `subagents` | `true` | A run Marver starts may split its work among subagents, by the split rules ([parallelism](#parallelism)) |
| `capture` | `"confirm"` | No longer used (0.28): `E` queues a capture, `⇧E` stops to review it ([captures](jam-session.md#configuration)) |
| `chime` | `true` | A soft chime when a capture is ready to review |
| `names` | `true` | Name each capture with Claude Haiku through Claude Code - its words go to Anthropic (Claude Code only) |
| `loc` | `true` | Stamp design elements with `data-mv-loc` (file and line, dev only) so the agent goes straight to the source |
| `runner` | `"auto"` | Who runs a batch: `"auto"` - your session during a Jam session, else a copy of it, else a fresh agent; `"session"` - wait for a session, never fall back; `"background"` - never a session |
| `session` | `true` | Connect this repo's Claude Code, Codex and Cursor sessions (their hooks). `false`: none are written, and existing ones go quiet |
| `context` | `"fork"` | Background runs copy your session; `"fresh"` starts them fresh (and no session takes work) |
| `mcp` | `true` | Background runs use your MCP servers |
| `skills` | `true` | Background runs use your skills |
| `others` | `false` | Other people's words reach the agent, labelled; off: only yours |
| `sessionMax` | unset | Runs one session holds at once - unset: 8 for Claude Code (it dispatches each to a background subagent), 3 for Codex and Cursor; set, it caps every session |
| `versions` | `true` | Before a run changes a scene, Marver keeps it as `<scene>-v<N>` on the archive board ([versions](#versions-044)) |
| `effort` | `"medium"` | The effort a run Marver spawns is led at: `"low"`, `"medium"`, `"high"`, `"xhigh"`, `"max"`, or `"inherit"` (the CLI's own). Claude Code and Codex only ([how fast and how costly a run is](#how-fast-and-how-costly-a-run-is-048)) |
| `model` | `"inherit"` | The model a run Marver spawns is led by, as the CLI names it (`"sonnet"`, `"gpt-5.5"` ...): Claude Code `--model`, Codex `-m`. `"inherit"`: the CLI's own |
| `layout` | `true` | Board layout in Live Jam: new frames placed well at write time, `boards check` and `boards tidy` for your session, views kept on reload, boards you arranged left alone ([board layout](#board-layout-045)). `false`: Live Jam leaves board layout as 0.44 did |

Shorthands: `jam: "codex"` names the agent and takes the rest of the defaults, `jam: true`
is the default block, and **`jam: false` is the off switch**.

A named agent is never quietly swapped for another. If `jam.agent` names something marver
cannot spawn, or names a CLI that is not on PATH, Live Jam turns off with a printed reason
rather than answering your comments with a tool you did not choose. A `design/config.ts`
that fails to parse also leaves jam off, since it may have been the file that said
`jam: false`.

## What the agent may do

Be clear-eyed about what this is. The real protection is not a sandbox - it is that the
agent doing the work is **your own**, running on **your machine**, that **only your own words
reach it** by default, and that **every change it makes is a diff you review** before anything
is resolved. Since 0.28 a run Marver spawns for Claude Code, Codex or Cursor has full power -
the shell inside the tool's own sandbox, your MCP servers and skills, a copy of your session -
because a lesser agent was the wrong trade; the other CLIs keep their jails:

| | How it is spawned |
|---|---|
| **Claude Code** | `claude -p --permission-mode acceptEdits`; Bash runs in Claude Code's sandbox (writes in the repo, no network, `~/.ssh`, `~/.aws`, `~/.gnupg` and keychains unreadable - for the Read tool too - and no way out of the sandbox); every other permission question goes to `marver jam permit`, Marver's small MCP server named with `--permission-prompt-tool`: MCP tools and skills when on, the web, subagents and edits inside the repo are allowed, the rest refused, nobody is asked. A copy adds `--resume <id> --fork-session`; MCP off adds `--strict-mcp-config`, skills off `--disable-slash-commands` |
| **Codex** | `codex exec --approve-for-me` (Codex's own automatic reviewer answers approvals - MCP calls included - inside `workspace-write`, no network for the shell); a copy is `codex exec fork <id>` with the same settings; MCP off turns each server `codex mcp list` names off. Codex's sandbox does not limit reads: the shell has no network, and the reviewer judges what leaves |
| **Cursor** | `cursor-agent -p --sandbox enabled --trust`, plus `--approve-mcps` with MCP on - the shell runs inside the OS sandbox (network egress blocked); `--trust` only answers the workspace-trust prompt for the repo you already run `marver dev` in, and `--force` is never passed. Cursor's skills and already-approved MCP servers follow your own Cursor setup |
| **droid** | `droid exec --auto low` for file edits, with `--disabled-tools` removing the shell (`Execute`), the delegation tools (`Task`, missions), and the Slack/connector tools |
| **opencode** | `opencode run --pure` (no external plugins) with a per-run DEFAULT-DENY `OPENCODE_PERMISSION` grant - read/edit/search/web/task allowed by name, everything else (bash included) denied - never its all-approving `--auto` flag |
| **grok** | `grok -p --tools read_file,search_replace,list_dir,grep,todo_write` - an ALLOWLIST of read/edit tools only, so the shell, web, and subagents are simply absent (a deny-list is a footgun: it can miss a tool's real name); `--permission-mode acceptEdits` auto-applies the edits |
| **pi** | `pi -p --tools read,edit,write,grep,find,ls --no-extensions --no-skills` - pi has no runtime permission system, so the tool allowlist IS the jail, and bash is not on it |

The honest limits: file tools that take a path (Read/Edit/Write, and their equivalents) are
not themselves jailed to `design/` - on the CLIs without an OS sandbox they can, if a
comment talks the model into it, touch a file elsewhere in the repo or the machine. And Web
access, where a CLI keeps it, can carry data outward. This is the same boundary Claude Code
has always run under, and it is why the two rules above still do the real work: it is your
agent, and you review the diff. Do not point Live Jam at a repo, or run it on a machine, you
would not hand that same agent directly.

Web access stays on where the CLI offers it (Claude Code, Codex, opencode): reference sites
and real brand SVGs are how a frame stops looking like a placeholder. The agent never
resolves a thread; you do that after reviewing.

The missing sense that no-shell used to cost - "does my frame actually RENDER?" - is a
server capability instead, rendered in the machine's own headless Chrome (no bundled
browser; CDP over Chrome's debugging pipe, so the browser lives exactly as long as the
shot) and written as a PNG under
`design/.local/shots/`. Two transports reach it, because the no-shell jail rules out the
obvious one:

- **The look tool** (0.46) - for a Claude Code run Marver spawns, whose sandbox reaches neither localhost nor
  `design/.local`. Marver's own MCP server for the run (`marver jam permit`, outside the sandbox) answers
  `look({ frames, theme })` with each picture inline: at most 4 frames a call and 30 a run, one look at a time,
  60 s each. The render is isolated: its browser goes through a small proxy that passes only the canvas's own
  render resources, so a frame's run-time fetches, other local services and outside hosts are refused - and named
  beside the picture. The shot API takes the same option (`isolated=1` on `GET /api/shot`, `"isolated": true` on
  `POST /api/shots`; the answer lists what was refused in `refused`).
- **The file-drop inbox** (for a run with no shell: droid, opencode, grok, pi). The agent writes
  `design/.local/shots/<slug>.request.json` with `{"frame":"<id>","theme":"<t>"}` - or
  `{"scene":"<name>"}`, `{"frames":[...]}`, `{"all":true}` for a batch; the dev server renders
  and writes `<slug>.result.json` with the PNG path or an error (a batch: `results`, one entry
  per frame), which the agent Reads.
- **`npx marver shot <frame ...> | --scene <name> | --all [--scale 1-4] [--json]`** /
  `GET /api/shot?frame=<id>&theme=<t>&scale=<n>` / `POST /api/shots {frames|scene|all, theme,
  scale}` for humans and shell-ful agents - the same renderer, one line. A batch is ONE
  operation: one headless browser, `MARVER_SHOT_CONCURRENCY` frames at a time inside it
  (default up to 6, sized to the machine), so a scene costs about what a frame does. Default
  2x; `--scale 4` for a print-quality still (a 1280×720 slide comes back 5120×2880). A frame too tall
  for the asked scale steps down and says so in `note`; the file name carries the scale
  actually used (`…@4x.png`). A frame that ran out of settle budget still ships, marked
  `unsettled` with a note.
- **The browser's life.** The headless Chrome exists only while an operation runs - it is
  driven over Chrome's own debugging pipe, so it dies with the dev server however the server
  dies (Ctrl-C, a closed terminal, `kill -9`), and none is kept between shots. `MARVER_CHROME`
  picks the binary; pointing it at a Chrome for Testing or Chromium build makes the shot
  browser a different app from your own, which some people prefer on macOS.
  The canvas's **copy as image** (`i` / `⇧i`, the images-square toolbar button) is this same
  renderer with `format=png`, so what a designer pastes and what an agent shoots is one picture.

- **Pictures that are what the frame shows** (0.26.1). Headless Chrome could copy its view before resizing it for the
  picture and tile the old copy across the image. Each picture now has a window of its own (a fixed frame's or a
  slide's sized to the picture first), and every picture is checked for that tiling: one that shows it is taken again
  (`recaptures` in `--json` says how many times), and one that never comes out right fails with "stale surface"
  rather than shipping.
- **Inside a sandbox** (Codex blocks the network, localhost included), `marver shot` cannot reach the dev server: it
  then drops the same request in the file inbox itself and waits for its answer - the same output, the same exit code.

- **`npx marver check [frame ...] [--scene <name>] [--changed] [--json]`** (0.48) / `POST /api/shots {frames|scene,
  check: true}` / `"check": true` in an inbox request - the same renderer with no picture, as a compiler: each frame
  loaded fresh and settled, then `ok`, or `failed` with its first hard error (an uncaught exception or rejection, its
  error card, a module it could not import with the dev server's reason, or that it never rendered). What a frame
  writes with console.error is listed under it as a warning (`warnings` in `--json`) and never fails it: fix failures,
  read warnings. Exit 0 all ok, 1 one failed, 2 could not check. No frame named, it checks the frames whose files - or anything they import - changed since the last check,
  and those that failed then (before any check, the frames written since `marver dev` started).

The rules of every run tell it to CHECK the frames it changed (`npx marver check`, where it can run it) and never hand
back while one fails, then to LOOK before it hands back - its brief says how.
A frame that never mounts, or a dev server that isn't reachable, comes back as an honest
`{"ok":false,"error":...}` carrying the real cause - never a blank that reads as success.

A frame that was open while the dev server bundled its dependencies again (an edit brought in a new library) can ask
for pre-bundles that are gone: "Failed to fetch dynamically imported module .../.vite-marver/deps/..." or, half old and
half new, two Reacts ("reading 'useContext'"). The canvas reloads such a frame once, quietly (0.48) - two Reacts only
when the dev server renamed its pre-bundles in the last two minutes; a second failure within 30 s, or any other error,
shows the card.

One prerequisite marver cannot arrange: **the CLI has to be logged in** (`droid` and
`cursor-agent login` and `grok login` each have their own flow; opencode and pi can also
read provider API keys from the environment). An unauthenticated CLI fails the job; the
daemon retries once, then replies that it could not finish - the dev log and
`design/.local/jam-logs/` say why.

## The rules of a run (0.46)

Every run is briefed from one rulebook, whoever runs it: its frames and only those, the board through `boards`
commands, its own frames before it hands back, versions, captures and drawings, looking at what it built, splitting
the work, and the reply. Marver writes it to `design/.local/jam/rules.md` with every run. A run Marver starts gets the
same text in its prompt; your session and each of its workers are pointed at the file. What differs from run to run -
the request, the frames, how it looks, how it hands back - stays in its brief. `design/instructions/iterate.md` and
`boards.md` say that in a run, the run's rules win where they differ.

## Versions (0.44)

Before a run edits a frame of a scene, Marver copies the scene as it was to `design/scenes/<scene>-v<N>/` and pins
it as its own band on the archive board: the board that already holds that scene's versions, else `archive`, which
it makes the first time. Links inside the copy lead inside it, so it plays on its own, and its frame titles end
" · v<N>". The reply carries no link or button for it: open the archive board to see it, or ask for it back (below).

- **One version per round.** Runs on the same scene at the same time share one. A run after nothing changed since
  the newest version keeps none and starts from that one.
- **Read only to Jam.** A tag on a version's frame is answered, not run: tag the live frame to change it. To go back,
  tag the live frame ("go back to v2"): Marver keeps the current state first, so the restore can be undone too.
- **What it holds.** Everything in the scene folder, drawings aside (they keep their own revisions). Files outside
  the folder stay live, and the version's brief says so. A scene folder over 200 MB is not copied; the reply says why
  and the run goes on.
- **In chat.** `npx marver version <scene>` keeps the same version before a round you start yourself.

Jam never commits: the version folders show in your own `git status`. `versions: false` turns this off.

## Board layout (0.45)

Runs make frames; they do not lay out the board. Marver places each new frame well as it is written, and your
session checks and tidies a board once its runs on it are done. With no session, Marver tidies it itself when the
last run it started there ends (0.46).

- **At write time.** `boards place --after` leaves the gap the canvas's own tidy leaves, with room for a note. A
  frame of a new scene pinned with `boards pin` gets a band of its own, on the board's own axis (rows or columns). A
  run's `--at` on a board with a recipe is refused, and names the frame to place it `--after` - unless you arranged
  that board by hand, which makes it yours: `--at` works there, as on any hand board.
- **Your session checks and tidies.** When it has handed back the last run on a board, Claude Code
  runs `npx marver boards check <board> --shot`. Codex and Cursor do it for each board their runs finished on, once
  `jam next` says nothing waits (it names those boards). The check prints:
  - the board's state: "A run is still working on <board>", "Waiting: the owner is recording a capture", "Your
    agent in chat is working on <board>", "Arranged by the owner", "Tidied by your session at 12:04 (<why>)",
    "Tidied by Marver at 12:04 (after a Live Jam run)" or "Ready to tidy";
  - its `rev`;
  - what the session can fix: scenes or frames missing from the recipe, frames off from where the recipe puts them, a
    band break that reads as "next", a variant run with no space round it, "a tidy would move N frames";
  - what to tell you: held frames, alternatives played in the sequence, slide numbers off their place, a frame that
    is not a slide on a deck, a board too big, archive problems, notes much taller than their frame or missing;
  - with `--shot`, two pictures: the board at fit, and its first three bands at about 25%.
- **One tidy, guarded.** `npx marver boards tidy <board> --base <rev> --why "<one line>" [--recipe <file>]` is one
  write by the canvas: the positions, the recipe when given, and the sizes it laid them out around. It is refused
  while a run works on the board (or holds a frame on it), while your agent in chat works on a frame of it, while you
  record a capture, when the board changed since the check, when you arranged it by hand, on an archive board, in a
  device view, or when held frames would be in the way. `npx marver boards tidy --undo <board>` puts the board back,
  only while nobody has changed it since; so does Undo on the toast.
- **Your view stays.** Every open window keeps the frame you were looking at where it was when the board reloads,
  unless its camera is moving at that moment. After a tidy, each window says "Your session tidied <Board>: <why>" (or
  "Marver tidied <Board>: after a Live Jam run"), with an **Undo** button for 10 seconds: it puts the board back,
  and says why not when the board changed since.
- **Boards you arranged.** Drag a frame on a board with a recipe and Marver leaves that board's layout to you; Tidy
  (`U`) hands it back. `boards tidy` refuses an arranged board. A move you had not saved yet when the board changed
  on disk is put back on top of the new board, and kept.
- **Held frames.** `npx marver boards free <board> [scene]` hands frames held where `--at` put them back to the
  board's layout (all of them, or one scene's). Tag @marver "free the held frames" in a note to have a run do it.
- **The Layout check note.** One note per board, from Marver, lists at most five things only you can decide. It is
  edited in place as they change, resolved with "Layout looks right." when there are none, and opened again if they
  come back.
- **With no session (0.46).** When a run Marver started ends and no other run works on its board, Marver tidies the
  board once, as if you had pressed `U`, and writes the Layout check note from the board as it now is. If the tidy
  was refused, the note leads with why ("Marver did not tidy this board: <reason>. Press U to tidy."). It also lists a
  band break or a variant run's space a tidy would still leave. Its limits:
  - Best effort. If the last try is refused (a capture open, the board locked, a run that must run alone, a board
    you arranged, an archive board, a device view), nothing tries again: the note says so, and `U` tidies.
  - It re-applies the board's recipe. It never changes the recipe and never looks at pictures. What is wrong with the
    recipe itself (a scene missing from it, a spacer it cannot use) is for an agent: `npx marver boards check <board>`
    lists it, the note does not.
  - A board can be tidied more than once in a round of runs that follow one another; a tidy that would move nothing
    writes nothing. Undo covers the newest.
  - A board that reloads while you pan is not held in place, as for any tidy.
  - After a restart, a run that was ending gets its note only, no tidy.
- **Your session's own frames.** `jam done` checks a run's own frames once - an alternative made as a new number
  instead of a variant, a frame with no note in a scene whose frames have one, a slide numbered off its place - and
  lists them. Running `done` again posts as it is.

`jam: { layout: false }` in `design/config.ts` turns all of this off: Live Jam leaves board layout as 0.44 did.

## The trust boundary

Only comments written on the owner's machine can start work. A mention becomes eligible
solely by way of the local dev server's owner-gated endpoint (a CSRF double-submit cookie
plus an Origin allowlist), which appends it to `design/.local/jam-ledger`. The daemon runs
a job only for an event id that is already in that ledger, so a drive-by comment on a
published canvas cannot trigger one, and neither can a collaborator comment that arrived
through `marver comments sync`.

The ledger and the job journal both carry a device stamp, because gitignore is a convention
and not provenance: a repo can force-add its own `.local/`. Jam state that arrived with a
clone is read as absent. The stamp is derived from the machine rather than stored, so
marver still writes nothing outside `design/`.

The larger caution is unchanged and worth stating plainly: `marver dev` imports and executes
`design/config.ts`, so running a dev server in a repo you do not trust is already running
that repo's code. Live Jam adds no new hole to that; it does not make it safe.

### A deleted comment (0.31)

Delete one of your messages and Jam lets go of it: a request still queued drops it (a card left with no
request is dropped), and a run that has not been handed to the agent yet - a card is "working" while its
pictures are taken - has the message taken out of its packet, per message, history included; a frozen packet
recovered after a restart is rebuilt the same way. Work already handed to an agent cannot unread it: a
deleted message it read is in that run's context, though its reply never quotes it back. `marver comments
list` and the context the agent reads never show a deleted message's words.

## On a drawing

Tag **@marver** in a thread on a drawing's element (spec 39): the run gets the element itself - its id, type, words,
box, the arrows in and out, the elements near it and the drawing's revision when you commented - and is told to change
it by its id (`npx marver draw`, or the `.excalidraw` file when its sandbox keeps it off the canvas), so the pin stays
on it. The elements it works on shimmer in blue in the drawing, on the canvas and in play, while you keep drawing
elsewhere; tags on one drawing join one run, each answered in its own thread. A thread it moved by replacing the
element is re-pinned by the element's id.

## Provenance

Every jam reply is stamped with who acted: your dev user, the harness that ran, and the
model when the agent names one. Claude Code, Cursor, droid, grok, and pi report their model
in the stream; `codex exec` and `opencode run` report none, so their replies carry the
harness without a model rather than a guessed one.

## Notes from your chat agent

Live Jam answers comments; the same voice works the other way. An agent you are chatting with leaves
a note where it needs you - `npx marver comments new <scene/frame> --body "..." --on "<words on
screen>"` pins it on the element showing those words (`--at "<data-testid or selector>"` for one
without words) - and answers your threads with `npx marver comments reply` (`--file <path>` attaches a screenshot or a
file, see [Files in comments](files.md)). With `marver dev`
running the note is checked in the rendered frame first: words the frame does not show are
refused with what it does show, and several matches need `--nth`. A follow-up joins its thread
(`comments new --thread <id>`), and a misplaced note moves (`comments move <thread> --on ...`). A note that belongs on
no frame - where a new frame should go - stays on the board itself: `comments new --board <board> --point x,y` (or the
Target's copied `[board] canvas (x, y)` as the point).

A comment on the board itself (comment mode, a click on the empty board) is a run like any other when you tag
@marver in it. Its run reserves no frame; its packet member carries `canvas`: the point, checked, and the frames
around it as the board is now - read from the board, never from the comment's own words. The rules put its new frames
there: `boards place --after <the frame nearest it>` on a board Live Jam lays out, `--at x,y` on one it does not, and
`boards pin` on an empty board.
Notes and replies post as Marver, with the same provenance, land on your canvas
at once, and raise the bottom-right pill with a ping - Marver's replies on one board fold into a
single notice ("2 replies", View walks through them), a message that asks (a note, unless the
agent wrote `--fyi`; a reply with `--ask`; a jam reply opened with ```` ```marver-reply ask ````)
stands on its own, and the frame wears the orange question
bubble in the sidebar until the thread is resolved. A plain reply in a note starts nothing - only
a tag does: tag `@marver` in your reply and it is a jam job, with the note in its brief; while
the chat agent still has that frame lit (`marver work start`), the job waits for it. Your plain
answers are listed by `npx marver marks` ("answered by you") for your chat agent. Notes stay on your machine for now, like jam replies (a note an older build already put on the published canvas
gets your resolves and replies there through `marver comments sync`, never Marver's own); a reply to a
collaborator's thread keeps your voice, the one that reaches them on the published canvas.

## Parallelism

Two knobs stack, and they are not the same thing. `jam.concurrency` is how many runs Marver
starts at once - different frames, different comments. `jam.subagents` lets one run split its
work: the run leads, and splits only where the split rules say - separate changes on separate
frames, or several new things to make, at most 4 workers, never two on one frame - which is what
makes a five-frame ask land together instead of in series. Its final message still hands the
run back. Claude Code, Codex, and opencode can split (opencode's subagents verifiably inherit
the jail); pi has no subagent tool, and droid and grok have theirs removed in the spawn itself
(`--disabled-tools Task`, `--no-subagents`) until a child is proven to inherit the parent's
confinement. Their runs are told to work on a single agent, as with `jam.subagents: false`.

Two honest caveats in the same spirit as the config-execution one above: cursor's own
permission rules (`~/.cursor/cli-config.json`, a repo's `.cursor/cli.json`) and a repo's
own `opencode.json` agent block can widen what those CLIs allow - that is your
configuration speaking, and marver does not override it.

## How fast and how costly a run is (0.48)

Most of a run's time is its agent thinking, and how hard it thinks is its effort; what it costs is that thinking on
the model that does it. The same slide request, timed on 11 Dec 2026: at high effort 137 to 406 seconds, at medium
59 to 91, at low 46 to 58.

- **The lead runs at `jam.effort`**, medium unless you set it: it reads the request, decides and splits, which does
  not need high. Claude Code gets `--effort <level>` - only when the installed Claude Code lists the flag in
  `claude --help` (asked once per `marver dev`; an older one runs at its own). Codex gets
  `-c model_reasoning_effort="<level>"`, `max` as `xhigh` (Codex's highest). `"inherit"` passes nothing: the run
  takes the CLI's own setting. The other CLIs are never told one.
- **The lead runs on `jam.model`**, your CLI's own unless you name one: Claude Code `--model <name>`, Codex
  `-m <name>`.
- **The lead picks each worker's model and effort** (the rules of a run, 7): the lightest that will do its part
  well - light and low for a small, clear change (a colour, a word, an element moved), medium for usual work (a new
  slide or screen from a clear ask), strong and high for a hard, open-ended part with a lot going on (a new flow, a
  layout rethought, many constraints at once). A single part that needs more than the lead's own goes to one worker
  at that level - a medium lead hands a hard one-frame job to one high worker.
- **The brief says how, per tool.** A Claude Code lead sets each Agent call's `model` and `effort`, with a guide:
  haiku, low for the mechanical (a colour, a word, an element moved, a file renamed); sonnet, medium for usual work;
  opus, high for the hard or open-ended; fable, high only for the rare part that needs the best judgement (the
  costliest). Each model keeps its own prompt cache, so similar parts go on one model, tiny workers are not
  scattered across models, and no worker moves up a model for a small gain. A Codex lead sets spawn_agent's `model`
  and `reasoning_effort` (with `fork_turns: "none"`, the worker's whole brief in its message): a lighter model for
  simple parts, its strongest only for the hard ones. Other CLIs' workers run as the lead does.
- **Your own session** keeps the model and effort you gave it: `jam.model` and `jam.effort` are for the runs Marver
  spawns. A Claude Code session that hands a run to its background workers is told it can choose each worker's
  model and effort the same way; Codex and Cursor sessions do the work themselves, as before.
- **Where to see it**: `npx marver jam status` lists the runs Marver spawned with the model and effort each lead
  runs on, and the timing log (`marver perf --jam`'s source) keeps the effort per run. The reply in the thread says
  nothing new.

## When a mention does nothing

- **It has to be your machine, your repo, with `marver dev` running.** That is the trust
  boundary above, working as intended.
- **It has to tag `@marver`.** Since 0.26 a plain reply starts nothing, even in a thread
  Marver started - tag it in the reply.
- **One canvas per folder.** A second `marver dev` in the same folder stops with "a canvas
  already runs here" and its link, so two servers never run the same jobs twice.
- **The first boot after upgrading to 0.9.0 rebaselines the job journal**, because an
  existing journal predates the device stamp. Any `@marver` left unprocessed while the
  server was down is marked seen instead of run. Re-comment to pick it up.
- **Check the boot line.** `marver dev` prints `jam: on (<agent>)` when it is armed, and
  prints the reason when it is not.
- **Read the raw run log.** Every job's full agent output lands in
  `design/.local/jam-logs/` (last 10 kept) - an auth failure or permission refusal
  explains itself there. The generated `design/instructions/jam.md` carries the full
  troubleshooting drill, written for your agent to run: it checks the boot line, the log,
  and the CLI's own headless auth, fixes what belongs to the workspace, and files what
  belongs to marver at [github.com/TNEP4/marver/issues](https://github.com/TNEP4/marver/issues) -
  with the patch, when it found one while debugging.

`npx marver comments list --open --json` reads the same threads without the live loop, for
catching up or for a one-off answer.
