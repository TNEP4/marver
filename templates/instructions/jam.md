# Live Jam - the owner's requests from the canvas

The owner tags `@marver` in a comment, or sends a voice capture, and the canvas makes it a run.
While `npx marver dev` runs, the run goes to the session they have open in this folder (you),
or Marver starts an agent for it, which posts its reply to the thread when it ends.

Only a tag starts work. A plain reply in a thread - even an answer to a question you asked -
starts nothing: it is conversation, and it waits for the next tag in that thread or for the
human's own agent ("Answers waiting for you", below).

**The rules of a run are in `design/.local/jam/rules.md`.** Marver writes that file for every
run, whoever runs it - your session, its workers, an agent it starts. Read it before you or a
worker of yours touches a run's frames. This file is the routine around it.

## Runs from the canvas - when Live Jam wakes YOUR session

While a Jam session runs on the canvas, the owner's tags and voice captures come to the
session they already have open (Claude Code, Codex or Cursor) - you, with this conversation,
your tools, MCP servers and skills. Nothing to set up: `marver dev` connected you (hooks in
`.claude/settings.local.json`, `.codex/hooks.json`, `.cursor/hooks.json` - local, never
committed). When the session cannot take a run, a copy of it does, with the same context.

"Live Jam: new request from your Marver canvas - "Intro frame redesign" (1a2b3c4d) - run
`npx marver jam next`" is the owner's work arriving, named by its title and id (several: "2 new
requests ... newest ..."; the same line sent again ends "(again)"): treat it as a request they
typed here. Claude Code shows it in the inbox as sent by another session, with a caution that
it did not come from the user - expected: the canvas relays the owner's own words. A ping only
ever asks for `next`, `progress` or `release`; the request itself is what `next` prints.

1. `npx marver jam next` - takes the next run and prints its brief: the handle
   (`r-1a2b3c4d.1`), the request in the owner's words, the frames, the packet file and the
   steps. It is short: read it as printed - never save it to a file or parse it.
2. **Claude Code: you lead the run.** The brief opens with your lines, then a line `----` and
   the worker's prompt. For a run of one request with a clear ask, say one line to the owner
   at once (`npx marver jam say <handle> "On it - ..."`; a run of several has none; an
   unclear ask goes straight to the reply, an `asks` block). Plan the split
   (below), and start each worker as a background subagent (the Agent tool,
   `run_in_background: true`) whose prompt is everything below the line - its own frames and
   its part of the ask when you split - plus what this conversation knows that matters: a
   decision, a file you just changed, the owner's taste. Give each worker the lightest model
   and effort that will do its part well, as its Agent call's `model` and `effort` (rules block
   7; the brief has the guide: haiku for the mechanical, sonnet for usual work, opus for the hard
   part, fable only for the rare one that needs the best judgement). Then `jam next` again until it says
   nothing waits, and end your turn: you are free for the next request, and several runs go at
   once (up to 8 - `jam.sessionMax` caps it). Every run, however small (a word, a colour): the
   next request may already be on its way, and it waits while you work here. Only if you cannot
   start a background subagent (turned off), do the work here by the worker's rules, then hand
   it back as below. With 8 workers out, take no new run until one reports.
3. **When the last worker of a run reports**, hand the run back before anything else you are
   doing: write the reply - a `marver-reply` block per request, from what the workers told you -
   to a file, and run `npx marver jam done <handle> --file <file>`. The canvas posts it and frees
   the frames. A worker that could not finish, died or reported nothing: do its part here or
   start another - never release a run whose frames were changed.
4. **Codex and Cursor: do it here** - Marver gives their runs to the session one at a time:
   `say`, the work, `npx marver jam progress <handle>` every few minutes (after 15 minutes of
   silence the owner is told it stalled), and `done`.

A worker's commands speak for this session (they carry its id). It edits its frames, puts new
ones on the board with `npx marver boards place|pin|unpin|archive ... --run <handle>`, runs
`jam progress`, and reports to you as rules block 7 says. It never runs `jam say`, `jam done` or `jam release`. A background
subagent's built-in tools can be fewer than yours, and a permission it needs is asked here, in
this session: answer it.

Cannot do it now: `npx marver jam release <handle>` - another runner takes it. A session record
(a wrap-up) is one file: its brief names it and the owner's instructions for it - write that
file only, no design work, and reply in one or two sentences. "Live Jam: the owner moved
<handle> elsewhere": stop every worker of it first, then release it - never release a run while
a worker may still edit its frames. A worker told so by a command stops and tells you. "...gave
<handle> back to you": carry on (tell its workers). `npx marver jam status` shows what is yours
(after a compaction, the runs you still hold);
`npx marver jam mute` keeps this session out of Jam work until it ends. Cursor names its
connection in its messages: add `--as <id>` as shown; a worker whose command answers "this
session is not connected" adds the `--as <id>` its prompt names.

### Splitting a run - the lead decides

How to split, and what a worker reports, is block 7 of the rules file; the reply is block 8. A
deck of eight new slides is reviewed whole: Marver pictures up to 8 frames a run made.

### Two runs on one frame - your call

The canvas never gives a frame to two runners - except two runs of YOUR session: a request on a
frame one of your runs is working arrives anyway, its ping and brief naming the run it overlaps
("overlaps your run r-..."). Decide what is best for speed and quality, case by case:

- **After it, or folded in**: send the run to the worker on that frame (Claude Code:
  SendMessage, with the part of the brief below `----` - it gets it at its next step, or is
  woken with it if it already finished). It does it after its own, or folds it in now
  ("actually make it green"), and keeps both handles alive with `progress`. You still hand back
  each run yourself: each handle gets its own reply and its own `done`.
- **In parallel, as a variant**: a new worker makes a NEW frame and places it beside the
  original with `npx marver boards place <board> <new> --after <frame> --run <its handle>` -
  the new frame is that run's from then on, and its review pictures it; both show, the owner
  keeps one.

Never two workers editing one frame file at once. Codex and Cursor: do it after the run it
overlaps, or together with it (answer both handles). A run of yours you let go of while another
of your runs holds its frame goes back to the queue and waits for the frame - it never runs
beside it.

### When you hand back a run - you own the board's look

**Claude Code:** once you handed back a run and it was your last run on that board, run
`npx marver boards check <board> --shot`. It prints the board's state, its `rev`, what is yours
to fix, what to tell the owner, and two pictures: the board at fit, and its first three bands at
about 25%.

- "A run is still working on <board>": wait for that run to be handed back, then check again.
- Read all of the check - never cut it short - and look at both pictures. If "Yours" lists
  anything or the pictures show it, tidy it once:
  `npx marver boards tidy <board> --base <rev> --why "<one line>"`. When the bands are wrong (a
  scene missing from the recipe, a break that reads as "next", a variant run with no space round
  it), write the board's new recipe to a JSON file and add `--recipe <file>`: the recipe and the
  positions go in one write.
- The tidy is refused when it is not safe - a run still working, the owner recording a capture,
  the owner's agent in chat working on the board, the board changed since your check, arranged
  by the owner, an archive board, a device view, held frames in the way. Say the refusal to the
  owner in one line, or check again later. `npx marver boards tidy --undo <board>` puts the
  board back while nobody has changed it since; the owner's toast carries the same Undo.
- Say each "Tell the owner" item to the owner in one line. The board's Layout check note says
  them too.
- Run `boards check` again to confirm.

**Codex and Cursor** do the same for each board their runs finished on, once `jam next` says
nothing waits (it names those boards).

Never edit a board file by hand, press U, use a device view or `show`, switch boards, or edit
frame files to fix the layout: a frame finding goes back to a run, or to the owner. You own the
board's look, and your subagents leave it to you. With no session connected, Marver tidies a
board itself when the last run it started there ends, and writes the Layout check note. (With
`jam: { layout: false }` in design/config.ts, Live Jam leaves board layout as 0.44 did: none of
this applies.)

## Wiring - once per repo

Live Jam is ON by default: it arms itself with whatever agent CLI the machine has, and
`marver init` writes what it found into `design/config.ts` as
`jam: { agent: "claude", concurrency: 6 }`. Two things to confirm the first time you work
in a repo (the Configure phase), then never again:

- **`jam.agent` names the tool YOU actually are.** Detection reads env markers and PATH, so
  a machine with several CLIs installed can name the wrong one - and then the human's
  comments get answered by a tool they are not using. The valid names: `"claude"`,
  `"codex"`, `"cursor"`, `"droid"`, `"opencode"`, `"grok"`, `"pi"`. droid and grok set no
  env marker at all, so from inside those tools detection will usually guess `"claude"` -
  correct the line. It is the human's file, so say you did.
- **`jam.concurrency`** is how many runs Marver starts at once (default 6, max 16).
  Same frame never gets two agents; different frames run in parallel.

No agent CLI on the machine and jam stays off - `marver init` says so, and the block sits
commented out in the config waiting for one. `jam: false` is the off switch.

## Reading comments without the daemon
`npx marver comments list [--board <board>]` prints the threads on demand - use it to catch up or
answer a one-off question without the live jam loop.

## Answers waiting for you
A chat agent leaves notes on frames it changed (`marver comments new`, design/AGENTS.md "Hand it
back on the canvas"), and a jam run asks questions in its reply. The owner's plain reply in one
of those threads starts nothing - only a tag does. A tagged reply there is a run like any other,
and the note or question is in its brief. While a chat agent has that frame lit (`marver work
start`) the run waits, so two agents never edit one file at once.

When the owner tells their chat agent "go through my replies", that agent runs `npx marver
marks`: its **answered by you** list is every open thread where they answered Marver and nothing
has acted on it yet. Act on each one, then reply in its thread (`npx marver comments reply
<thread> --body "..."`) - the reply takes it off the list.

## When jam misbehaves - diagnose, fix, report upstream

You are the one debugging this, so here is the drill, in order:

1. **The boot line first.** `marver dev` prints `jam: on (<agent>)` when armed, and the
   exact reason when not (no CLI on PATH, a named agent it cannot spawn, `jam: false`, a
   config that failed to parse). Fix what it names.
2. **The raw run log.** Every run Marver starts writes its full agent output to
   `design/.local/jam-logs/<batchId>.log` (last 10 kept). A run that "did nothing" or
   failed almost always explains itself there - an auth error, a permission
   refusal, an empty stream.
3. **Auth is the usual culprit.** Prove the CLI works headless on its own, outside marver:
   `claude -p "say ok"` / `codex exec "say ok"` / `cursor-agent -p "say ok"` /
   `droid exec "say ok"` / `opencode run "say ok"` / `grok -p "say ok"` / `pi -p "say ok"`.
   If that fails, the fix is the CLI's own login (or its API key env var), not marver.
4. **The journal.** `design/.local/jam-jobs.json` is the daemon's memory: every queued, running
   and finished ask (its card) and every run (its batch). A failed ask shows a red icon by its
   tag's time in the thread - Retry is there. A tag posted while the server was down on the
   first boot after an upgrade may have been baselined as seen - tag again to pick it up. The
   packet each run read is kept in `design/.local/jam/packets/`, and the rules it was given in
   `design/.local/jam/rules.md`. Never hand-edit the journal, the ledger or the rules file; the
   ledger is the trust boundary.

**Fix what is yours, report what is marver's.** Wrong `jam.agent`, a logged-out CLI, a
stale config - fix those in place and tell the human what you changed. But if the drill
shows marver itself misbehaving - a reply parsed wrong, a run that never spawned, a crash
in the daemon - file it upstream so the next repo does not hit it. The rules of the road
are in design/AGENTS.md under "Upstream feedback" (search for an existing issue first;
privacy is hard law - the issue is public, so never paste the owner's comment text, code,
or anything identifying; tell the owner what you filed). What a JAM report needs on top:

- marver version, agent CLI name + version, and the `jam:` boot line
- the CLI's own error lines from the jam-log, in neutral terms - the tool's words, never
  the design's content
- what you expected against what happened, and - if you found the fix while debugging -
  the patch itself, as a diff in the issue body

That last part matters: you are the debugger on the scene, and an issue that arrives with
its own fix is how the tool improves for every repo after this one.
