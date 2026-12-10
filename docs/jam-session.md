# Jam sessions and captures

Talk through your canvas the way you would with a designer beside you. Press `S`, point at
things, click through the prototype and say what is wrong; press `E`. That is a **capture**:
your words, every click and pick, and pictures of the frames you touched, in one record your
own coding agent works from. Run a whole review as a **session** (`J`) and Marver keeps the
thread of it, then writes it up when you are done.

Everything here runs with `npx marver dev` and the agent [Live Jam](live-jam.md) already
uses. Nothing needs setting up; the microphone is optional.

## A capture: `S` ... `E`

`S` starts a capture. A teal ring runs round the whole window (see [The ring](#the-ring)) and the Jam button shows a
pulsing dot. While it records, everything you do is part of it:

- **what you say**, transcribed on this Mac (see [Words](#words-on-this-mac));
- **what you point at**: a click on an element numbers it on the frame, and holding the
  pointer still over one notes it too. `T` picks with the Target (`⌥T` to inspect, every
  element outlined). Outside a capture the Target copies an address instead: an element with the
  point in its frame (`… · button (pay.tsx:42:7) · 412, 658`), a drawing's element
  (`rectangle "Login" (el rect-login) · 430, 330`), or, on the empty canvas, the coordinates and the
  frames around them (`[checkout] canvas (2800, 120) · between checkout/02-cart and checkout/03-pay`),
  which `npx marver boards place <board> <frame> --at 2800,120` turns into a frame right there.
  During a capture a Target click copies nothing: it is a pick, and on the empty canvas a **place** - where you
  pointed. On a drawing a click, a pick or a pause names the drawing's element (`rectangle "Login" (rect-login)`),
  as a pick on a screen names its source line;
- **what you circle with the laser** (`L`): each stroke is recorded with what it went over and what you said
  around it, and pictured with the stroke drawn on it - see [The laser in a capture](#the-laser-in-a-capture);
- **comments you write** on the canvas while it records - context for the agent (one that tags @marver is its own
  job, never done twice);
- **what you do in the prototype**: interactive mode on and off, every click and field, the
  screens you went to in play, the device and theme you switched to, what you copied;
- **notes** you type (`N` opens the notes card) - a note often names what your words point at;
- **pictures**: `I` takes one of the frame under the pointer, and the frames you touched are
  pictured as the capture ends - three at most - at the size you were looking at them (a
  device, a width you dragged, the play stage). A capture holds twelve of these: once nine are taken, `I` and picks
  take no more, so three are always left for the end. Laser strokes have six pictures of their own on top (0.40).
  In the Mac app (0.3, with Marver 0.29), a picture in play is **live**: the stage as you saw
  it - a menu you opened, text you typed - captioned "as you saw it". It is taken when the
  whole stage is in view with nothing over it and has shown its screen for a second (a device
  preset, a slide fitted to the window); otherwise, in a browser, and whenever the app cannot
  take it, the picture is a fresh render of the frame. A live picture is not filtered: it shows
  whatever was on the stage, comment pins and anyone's words in them included.

Two ways to end it: **Send** (`E`) stops it and sends it to the agent - it starts on it, nothing to confirm - and
**Review** (`⇧E`) stops it so you look it over first: its read-back opens so you can check it and add to it. `Esc`
throws it away. One capture records at a time.

### The ring

While Live Jam is on, a ring runs round the whole window, from its very top (0.41): one thin teal line and a soft
glow inside it.

- **Between captures** (a session on, nothing recording) only the line shows.
- **While a capture records** the glow breathes slowly, and while you speak it brightens with your voice - louder,
  brighter. With the microphone off, or typed notes only, it breathes.
- **Corners**: the window's real corners are not known to a page, so the line fades out near them - at the two bottom
  corners in a browser, at all four in the Mac app. (The app tells the canvas its exact corners from app 1.3.1.)
- With **reduced motion** the glow stays still while a capture records and is off between captures.
- A live picture never shows the glow: it is hidden for the moment the picture is taken.

Focus review shows no ring, and a published canvas has no Live Jam at all.

### The capture tile

While a capture records, its tile is the last on the lane: one round line (0.40).

- **The dot and the time** (`1:24`). A crossed microphone follows only when the microphone is off - click it to be
  asked again. While it hears you there is no mic icon: the words over the tile show it.
- **Feedback on**, over the run's name, on a capture recorded as feedback on a run (see
  [Feedback on a run](#feedback-on-a-run)).
- **What you did,** each count only once it happened, always in this order: laser strokes, Target picks, clicks,
  comments, pictures (`9 · max` once `I` and picks take no more - three are kept for the end - then `12 · max` with
  the end pictures; stroke pictures are not counted). Hover a count for what it counts. UI steps (a frame selected, a device,
  a theme) are still recorded, never counted here. The tile grows as counts appear - it never shrinks or jumps - and
  a count that moves ticks; with reduced motion the counts just appear. In a narrow window the first three counts
  show, then `+2` (hover it for the rest).
- **Note** and the notes so far (`N`): the one place to add a note while recording.
- **Review** (the stop square, `⇧E`) and **Send** (the turquoise button, `E`), at the tile's end.

There are no keys on the tile: hover a button and its tooltip says what it does and its key - `Add a note N`,
`Stop and look it over first ⇧E`, `Stop and send it - the agent starts on it E`. In play the same tile sits on the
stage's dark glass.

**Your words** show above the tile as you speak: on one line a round pill, over more lines a rounded box, never wider
than the tile - as the tile grows, they get more room. The small bars beside them move with your voice. With the notes
card open, the words sit on top of it.

Between captures in a session the lane's last tile is the same round line: the dot, **Jam on**, the session's clock
and **Capture** (`S`). With the microphone off, a crossed microphone follows the clock: click it to use it.

After `E` the tile reads **Sending** while its last words and pictures come in, then Queued or the agent's state;
nothing opens and the canvas stays where it is. If the queue cannot take it (rare: another comment already sits
under its id), it stays on the lane as a draft reading **Not queued** and one line says why - open it to add it to
the queue. After `⇧E` the tile reads **Finishing**, then **To confirm** as its read-back opens. Either way the capture
waits for the words you said last: 15 s, longer while the speech engine is still working through them (a minute at
most). With the microphone on and nothing heard (the speech engine not available, the microphone still opening),
its record says the words may be incomplete.

Closing or reloading the tab asks first while a capture is recording, finishing or not yet taken by the canvas (as it
does for any unsaved work). If you leave anyway, the capture
is kept as it stood - its words and notes so far, and a line saying the page closed before it finished - and comes
back as a draft to read, resume or drop; it never goes to your agent on its own. One you had already stopped with `E`
(its tile reading Sending) is queued as `E` does, with that line. (Best effort: a crash gives the page no chance to
keep it.)

A capture the page could not send waits in this browser, for this address, and sends itself the next time the canvas
opens there - see [A capture left on an old address](#a-capture-left-on-an-old-address).

A capture is about the frames you **touched** while it recorded: clicked, picked, typed in, scrolled,
resized, pictured, drawn over with the laser, selected, or zoomed to alone. The frame you had selected or in
view when you pressed S is where you began. It counts only when you touched nothing else, and with nothing
touched at all, the one frame most on screen counts. Those are the frames its run may edit, and the frames
pictured before and after it. Another capture can work on the frame you began on at the same time.

## The read-back

When a capture ends with `⇧E` (and when `J` ends one to wrap the session up), its **read-back** opens: the timeline of what you said and did, with its
pictures, under a short name a small model gave it (see [Names](#names)). Read it, fix a
mistranscribed word in place, and decide:

| Key | |
|---|---|
| `⏎` **Add to queue** | it goes to your agent |
| `K` **Keep** | not work now - kept for the session's record |
| `R` **Resume** | it ended too soon: carry on recording into the same capture |
| `Esc` **Drop** | throw it away |

A draft's read-back also takes notes after the fact: type in **Add a note** (at the bottom) and they are
logged under "Added after", in the timeline's style, and go to the agent with the rest. Its buttons carry no keys:
their tooltips name them. On a feedback capture it says which run it goes with: "Feedback on **X** - it goes with that
run's before and after".


## The lane

Captures line up along the bottom of the canvas in the order you made them, newest on the
right - drafts, queued, working, ready to review, done. Each tile says where it is, its title and its state on two
close lines; one ready to review wears a blue dot. `Q` gives the lane the keyboard: `←` `→` move, `⏎` opens, `⌘⏎` runs
a queued one next, `K` keeps, `⌫` drops, `Esc` hands the keys back. Right-click a tile to rename it.

A capture recorded as feedback on a run says so on both tiles: the new one reads `Feedback on "Vote section
compaction"`, and the run, once done, reads `Done · feedback in "Avatars overlap"`.

Once two or more captures are done, they fold into one **Done** tile at the left end - "4
captures · 6 frames changed" - so the lane keeps its room for what still needs you. Click it
(or `⏎` on it) to open them in place, behind a round button (**Fold done**) that folds them back.

Your agent works on up to `jam.concurrency` captures at once (6 by default), each in its own
run - your Claude Code session up to 8 more, which it splits among background subagents - but
never two runners on the same frame: a capture about a frame another runner holds waits for it,
and its tile says so ("Waits for 01-slide", the run holding it in its tooltip). One on a frame
your own session's run is working goes to that session at once, which decides how the two meet
- after, folded in, or a variant beside it ([Live Jam](live-jam.md#your-own-session-takes-the-work-028)).

## Review

When a run finishes, its tile turns to **Ready to review**, with a soft chime (`jam: { chime:
false }` silences it). In the Mac app, with notices on, a canvas you are not looking at sends a
notice too, and clicking it opens the review ([what needs you](boards-and-folders.md#what-is-new-what-needs-you)).
`V` opens the next one to review.

The review card is 560 px wide and runs the full height of the window (0.41). Its head holds the run's name, `‹ 3 of
5 ›` to step through the reviews waiting (`←` `→`), **⋯** and **×**. Below it, one page at a time:

- **The answer** - when the run changed two frames or more, the first page is the agent's reply in full, "by Claude
  Code · 0:47" (the agent that did the run and how long it worked), then the frame bar - **‹ Overview · 5 frames ›**
  and the full-screen button (0.42.1) - and every changed frame as a thumbnail. Click one, or `›` / `⌥→`, to open its
  page; the full-screen button (`F`) opens focus review from here.
- **A page per changed frame** - under the same frame bar, now with **Both · Before · After**, the frame's **before
  and after** in a dark well: one above the other for a wide frame
  (a laptop), side by side for a tall one (a phone), whichever shows each larger. **Both · Before · After** shows one
  alone, and `B` steps through them; your choice stays as you move to the next frame and the next review. `⌥←` `⌥→`
  move between frames; click the frame's name for all of them at once, the ones you have seen ticked. A frame the run
  made is marked **New** and shows its after only. "No picture" means its picture could not be taken; "Not on the
  canvas now" means the frame was removed since.
- One changed frame has no answer page: its reply sits above the pictures on two lines, with **more** to read the
  rest. A run that changed no frame shows its reply alone.

Under the pages, one row of verdicts acts on the whole run:

| | | |
|---|---|---|
| **Give feedback** | `S` | records a capture about this run, on the canvas - see [Feedback on a run](#feedback-on-a-run) |
| **Quick fix** | `⇧⏎` | type what should change; it goes back to the agent, first in line |
| **Keep for later** | `→` | leaves it in review and moves on |
| **Approve all changes** | `⏎` | done, and its thread resolved |

The buttons carry no keys: hold the pointer on one and its tooltip names it with its key. After each verdict the next
review waiting opens, by click as by key; after the last, the card closes. A verdict waits for the canvas to take it:
if it does not go through, the review stays and says "that did not go through - look again". Reviews you kept for
later come back the next time you open the reviews.

**Quick fix** opens a field in place of the verdicts, about the frame you are on: a chip "on 03-votes-view" leads it,
and stepping frames with `⌥←` `⌥→` (with the cursor at the start or end of your words) adds each frame you reach. Send it and it goes back to the
agent as one reply naming those frames, and the run starts again with them. `Esc` closes the field and keeps what you
wrote: open Quick fix again on that review and it is all still there.

**⋯** holds **Show capture** (the capture as you made it: its pictures and timeline - ⋯ then reads **Show review**),
**Open thread** (the run's thread on the canvas), **Feedback capture** (`S`) and **Focus review** (`F`).

A capture started while a review is open follows that run - "and this too".

When a capture asked for something new beside a frame - "a laptop version of this, next to
it" - the frame it pointed at was only where the new one goes. If the run made a new frame
and left the one you pointed at unchanged, the capture's thread moves onto the new frame
(when that capture ran alone, or its run put the frame on the board with `--run`, so the new frame is surely its own).

## Focus review

`F` on the review card (or its expand button, or ⋯ Focus review) shows the same pages full screen on black, to scan a
run quickly and decide (0.41). It opens on the page you were on; `F` or `Esc` takes you back to the card there. On the
answer page its bar reads **Overview · 5 frames**, with no Both · Before · After until you are on a frame (0.42.1). In the
Mac app the tab strip folds away to its thin band while it is open, as in play with Hide UI, and comes back when it
closes.

- **The pictures** take the whole stage: two wide frames side by side edge to edge, phones centred. **Hold Space** to
  see every before in place of the after; let go for your view again. `B` switches Both · Before · After.
- **The filmstrip**, bottom left, has a tile for the answer and one per changed frame, the one you are on raised, the
  ones you have seen ticked. `↑` `↓` or `⌥←` `⌥→` step pages. With many frames, `G` (or the count button) opens **All
  frames**: every changed frame at once - click one to go there.
- **The verdicts**, bottom right: Give feedback, Quick fix, Keep for later, Approve all changes, the same keys as on
  the card, then **View** (`V`): back to the canvas with every frame the run changed in view.
- The top bar fades after two seconds without the pointer moving; the filmstrip and verdicts stay.

After a verdict the next review opens in focus review. After the last, **All reviewed** sums up what you decided - "5
reviews · 3 approved · 1 kept for later · 1 quick fix sent to Claude Code" - and `Esc` takes you back to the canvas.

## Feedback on a run

Sometimes a run needs more than a line of text: you want to point, circle and talk it through on the canvas itself.
**Give feedback** (`S` on the review card or in focus review) does that in one step (0.41):

1. the review folds to a small head at the top - "Reviewing **Vote section compaction** · 7 changed frames";
2. the canvas fits every frame the run changed;
3. Live Jam turns on - a session starts if none runs - and a capture starts recording, linked to the run. Its tile
   reads "Feedback on" over the run's name, and the head "Recording feedback on ...".

Talk, point, use the laser and the Target as in any capture; clicking frames and opening comments leaves the head where
it is. Send it (`E`) and the run goes to done ("Done · feedback in ..."), and your capture goes to the agent with the
run's ask, its reply and **its before and after pictures**, so "this was better before" has something to point at.
`Esc` (or the head's **×**) drops the capture and keeps the head.

From focus review, **View** (`V`) folds the review the same way without recording: the canvas shows every frame the run
changed, and the head offers **Capture feedback** (`S`), **Back to review** (`F`, to where you were) and **×** to close
the review.

If a capture is already recording, Give feedback says "a capture is recording - press E to end it first" and nothing
changes. If the run changed again before you sent your feedback, your capture goes in as its own job and the head says
so.

## A session: `J`

`J` (or the Jam button in the toolbar) opens the start sheet: what Marver listens to, who
works, three switches, and the keyboard shortcuts. **Start** (`⏎`) begins the session and its
first capture at once.

**Who works** (0.28): while the session runs, your tags and captures go to the coding-agent
session you already have open in the repo - "Your Claude Code session", with everything it
has. With several open, the newest takes the work; click the row for the next one. Claude Code
leads each run: it splits the work among background subagents (one for one change, several for
separate frames or a deck to make), is free again in seconds, and hands the run back itself when
the last one reports - so your captures run side by side. Marver gives Codex and Cursor their
runs one at a time.

A session takes the work only when it is connected: the terminal CLI (`claude` or `codex`), or
Cursor's agent, opened in this canvas folder. Its hooks connect it as it starts; Claude Desktop
and sessions in other folders never do, and a session opened before Marver wrote the hooks
needs a new `claude` (or `codex`). With none open, the row says "No Claude Code session open in
this folder" and what does each run instead: a copy of your last session when there is one to
copy, else a fresh agent. Those runs work beside each other, but runs on the same frame go one
after another. A note under the row gives the command that opens a session here, with
**Copy**; open it and the row changes while the sheet is still up. A session in plan mode or
muted is open but takes no work, and the row says that instead. A run that went to a copy or a
fresh agent during a Jam session says why on its tile ("no session open here")
([Live Jam](live-jam.md#your-own-session-takes-the-work-028)).
The three switches cover the runs Marver spawns: **MCP servers and skills** (on), **your
session's context** (on - off means no session and no copy take work, only fresh agents), and
**collaborators' comments** (off - only your own words reach the agent). They are kept for this
machine in `design/.local/jam/prefs.json`.

While a session runs, the window keeps its thin teal line and the Jam button its dot and
clock - seconds the first minute, then minutes - and the lane shows **Jam on**. `S` starts the next capture.

`J` again wraps up. The wrap-up sheet lists every capture of the session with its state, and
a box for your instructions on how to take the session in - "prioritise the checkout fixes",
"file the small ideas as backlog". **Write the record** queues one more job: your agent
writes a page to `context/sessions/` (or `design/sessions/` without a `context/` folder) -
what was asked, what was done, what is left, the decisions heard, the ideas worth keeping.
It reads the confirmed and kept captures, your edits and notes, their replies and your
verdicts, and, unless you turn it off on the sheet, what you said between captures. **End
without a record** writes nothing.

Sessions are optional: captures, the lane and review all work without one.

### Board layout after a session's runs (0.45)

While a session runs, your agent's runs put new frames beside the frames they belong with and leave the board's
layout alone. When the last run on a board reports back, your session checks the board (`npx marver boards check
<board> --shot`), looks at two pictures of it, and tidies it once if it needs it. A tidy waits while you record a
capture: it is refused until the capture lands. Each window keeps what you were looking at in place as the board
reloads, and says "Your session tidied <Board>: <why>", with an **Undo** button. A board where you dragged a frame
stays as you left it until you press Tidy (`U`). With no session connected, Marver tidies the board itself when the
last run it started there ends ([board layout](live-jam.md#board-layout-045)). What only you can decide (held frames, alternatives, numbering) comes as one Layout check note
on the board, and your session says it too ([board layout](live-jam.md#board-layout-045)).

## Words, on this Mac

The first `S` or `J` asks once whether to use the microphone. Speech becomes words on your
machine with NVIDIA's Parakeet v3, a small speech-to-text model that runs locally: the first
time, Marver asks before downloading it (488 MB, once, into `~/.marver/models/`, every file
checked against its published hash) and keeps it for every canvas. Captures keep recording
while it downloads; your words start with the next one.

- **The audio never leaves this Mac and is never written to disk** - only the words are kept.
- English, French and the other major European languages are recognised.
- The speech engine (`sherpa-onnx-node`) is an optional dependency. Where it cannot install
  or load, captures keep typed notes and the canvas says why.
- **Not now** keeps captures to typed notes; click the crossed-out microphone on a capture's
  tile to be asked again.

## Names

With Claude Code as the jam agent, each capture is named as soon as its words are in - a few
words like "Lamp tablet product page" on its tile, in the lane and on its thread. The name
comes from Claude Haiku, run through your own Claude Code login with no tools: **a draft's
words go to Anthropic for this**, as they do when the capture runs. A name you give it
(Rename) always wins. `jam: { names: false }` turns naming off; tiles then show their first
words. Other agents do not name captures.

## What your agent receives

Each capture reaches your agent as one job: its words with their times, your notes, every UI
step, the pictures (files it opens, since 0.29 - a live one marked), and the element under each
point with its source location (`data-mv-loc`, the file and line it was written at, so the agent
goes straight there) - or, on a drawing, the element's id. Its laser strokes come with what they went over, the words
said around them and their pictures; the brief names at most eight pictures to open first, stroke pictures newest
first, then the end pictures. It
reads each distinct ask, acts on the reserved frames only, and replies per ask; the reply
shows in the review, beside the before and after pictures.

Feedback on a run (0.41) also brings that run: its ask, the agent's reply and the before and after pictures of the
frames it changed, as files the agent opens. A Quick fix names the frames it is about, one "on <frame>" line each, and
those frames are reserved for the run it starts. The managed instructions (`design/instructions/jam.md`, refreshed by
`npx marver init`) spell this out for the agent.

## Configuration

```ts
// design/config.ts
jam: { agent: "claude", concurrency: 6, chime: true, names: true, loc: true },
```

| Key | Default | What it does |
|---|---|---|
| `capture` | `"confirm"` | No longer used (0.28): `E` queues a capture, `⇧E` stops to review it |
| `chime` | `true` | A soft chime when a capture is ready to review |
| `names` | `true` | Name each capture with Claude Haiku (Claude Code only) |
| `loc` | `true` | Stamp each element of your design files with `data-mv-loc` (dev only, never published) |
| `layout` | `true` | Board layout after runs: placement at write time, your session's check and tidy, views kept on reload ([board layout](live-jam.md#board-layout-045)) |

The rest - `agent`, `concurrency`, `subagents` - is in the [Live Jam guide](live-jam.md#the-config-block).
A bad value says so at boot and takes the default; nothing here turns Jam off.

## Keys

| Where | Keys |
|---|---|
| Anywhere on the canvas | `S` capture · `J` session · `Q` the lane · `V` next to review |
| A capture recording | `E` send (stop, the agent starts) · `⇧E` review (stop, look it over first) · `N` note · `I` picture · `T` Target · `⌥T` inspect · `L` the laser · `Esc` drop |
| A read-back | `⏎` add to queue · `K` keep · `R` resume · `Esc` drop |
| A review | `⏎` approve all changes · `⇧⏎` quick fix · `→` keep for later · `←` previous review · `S` give feedback · `F` focus review · `B` both/before/after · `⌥←` `⌥→` frames · `Esc` leave (in Quick fix, close it and keep your words) |
| Focus review | the review's keys, and `↑` `↓` pages · Space (hold) before · `G` all frames · `V` view on the canvas · `F` or `Esc` back to the card |
| A review folded to its head | `S` capture feedback · `F` back to review · `Esc` drop the feedback capture while it records |
| The lane (`Q`) | `←` `→` move · `⏎` open (or open/fold the Done tile) · `⌘⏎` do next · `K` keep · `⌫` drop · `Esc` leave |
| The Target on | `T` Target · `⌥T` inspect · `Esc` off (before it closes or drops anything) |
| The laser on | `L` off (or, held, the end of the hold) · `Esc` off, after an open comment card or draft |

The keys work inside frames too, in interactive mode and in play. Inside a drawing being edited, its
letters stay Excalidraw's tools (`V` select, `Q` lock, `S` stroke, `T` text, `L` line...): there the Jam letters
wait until you leave the drawing (`Esc`), only `T` turns a Target that is on off and `L` a laser that is on, and `K`
turns the laser on. The exception is a capture recording: its own letters win over the drawing's tools - `E` sends,
`⇧E` reviews, `N` note, `I` picture, `T` Target, `L` the laser - and Excalidraw's `E` (eraser) and `I` (eyedropper)
wait until it ends. The always-on letters (`S`, `J`, `Q`, `V`) are never taken there, so Excalidraw's `V` (select),
`Q` (lock) and `S` (stroke) still work (see [drawings.md](drawings.md#in-a-jam-capture)).

## The laser (`L`)

`L` is a red pointer for showing something - the laser of Excalidraw, exactly: a 4 px red trail that draws while
the button is down and is gone about a second after the pointer stops. It works over every kind of frame and the
empty canvas, in play, in a deck's presentation and on a published canvas. A tap of `L` turns it on (and `L` or `Esc`
off); holding `L` while you drag draws without toggling - let go and it is off again, and the Target or comment mode
it replaced comes back. The Target, comment mode and the laser are one at a time. While it is on, frames do not see
the pointer: a stroke never clicks a button, selects a frame or advances a slide, the wheel still pans and Space
still drags the canvas. Outside a capture a stroke records nothing; `I` still pictures the frame you are over.

## The laser in a capture

This is the feedback the laser is for: circle the button, say "bigger", and the agent knows which button, where it is
in the code, and what you said about it. Nothing extra shows on screen - the stroke fades as always and the tile's
first count, the wand, goes up. Send (`E`) or Review (`⇧E`) as usual; a stroke still being drawn when you press them
(or when the page closes) is part of the capture.

Each stroke is one **laser** step:

- **What it went over**, up to four elements, ranked: on a screen the element itself with its source line - for a
  loop, the element it encloses, not the text inside it - and on a drawing the element's id, with its bound text's id
  for a shape with words (renaming a box is setting its label; how each agent edits a drawing is in
  [drawings.md](drawings.md#in-a-jam-capture)). How the stroke stood to each (enclosed, under, pointed at, crossed),
  how much of it, and for how long.
- **What you said**: the words from a second before the stroke to a second and a half after it, joined for the
  agent. Edit the words in the read-back and your edit is the ask instead.
- **How you marked it**: circle, arrow, underline, cross, line or scribble; the path in each frame it crossed (in the
  frame's own pixels, its scroll included, or the drawing's coordinates), where you held still, and the top element's
  size, padding and colours, so "bigger" or "more air" starts from numbers.
- **A picture of it**: the frame with your stroke drawn in red, a dot where it began, an arrowhead where it ended, and
  numbered boxes on what it went over - the numbers the step uses - cropped around the stroke. On a drawing it is the
  drawing's own export, the stroke never added to the drawing. A capture takes six stroke pictures; a frame's end
  picture carries every stroke drawn on it, numbered, the later ones too, even when the frame was pictured before.

A capture keeps up to 200 strokes (a line in it says when strokes stop being recorded), and thins long paths before
it ever gets too big to send. The read-back names each one: `[0:12] (laser 2) circled <button> "Pay $153.60" ·
checkout/PayButton.tsx:14`.

Two more steps come with it:

- **place** - a Target click on the empty canvas: the point and the frames around it. New work you ask for there
  goes there.
- **comment** - a comment or reply you wrote on the canvas during the capture, once stored. It is context; one that
  tags @marver is queued as its own job and the agent never does it twice.

The laser in play records the same, on the stage. In a deck's presentation or on a published canvas, with no capture
recording, it records nothing.

## Where things are kept

How long each step takes on your machine - a capture sealing, its pictures, your words, naming, the queue, your agent,
the pictures before and after - is in `npx marver perf --jam` (median, slowest, and what went wrong lately), read from
`design/.local/perf/jam.jsonl`: numbers and fixed codes only, never your words ([Performance](performance.md)).

The capture itself sits in `design/.local/` (gitignored, never published): its full record
and pictures under `design/.local/jam/`, the session transcript under
`design/.local/jam/sessions/`, the queue in `design/.local/jam-jobs.json`.

A capture you add to the queue or keep also becomes a **thread** on its board, like a
comment: a short excerpt of its words (600 characters at most), then your agent's replies.
Threads live in `design/comments/<board>.jsonl`, which is committed with the rest of
`design/` - so what you said in a capture reaches your repository when you commit, as a
comment would. They never reach a published canvas: `marver build` and `marver comments sync`
leave capture threads (and Marver's notes and replies) on your machine. The session
**record** your agent writes goes to `context/sessions/`, also meant to be committed.

In its thread, a capture's own comment can be deleted but not edited (0.31): Jam keeps the words it took, so an edit
would change what you see and never what your agent gets. Deleting it withdraws a capture your agent has not been
handed yet, as deleting a tagged comment does ([A deleted comment](live-jam.md#a-deleted-comment-031)); its tile reads
"Withdrawn capture".
Published canvases carry none of Jam: no captures, no queue, no microphone.

## A capture left on an old address

A capture the page could not send - the canvas was away, or the page closed before its send landed - waits in that
browser's storage, under that page's address (`http://localhost:<port>`), and goes out the next time the canvas opens
**at that address** with Live Jam on. When the canvas moves, the capture stays behind: 0.27 moved canvases to slots,
and a later start lands on another slot when its own is taken. So does a tab still open there with edits it could not
save: it keeps them until its own canvas answers at that address again. `marver dev` says so as it starts - where it
was, which canvas runs there now (when one does), and the `--recover` number of that address:

```
  last run was at http://localhost:4806/ - "atlas" runs there now
  a tab still open there keeps its unsaved edits until this canvas runs there again (a Jam capture left unsent there waits too):
  stop "atlas" and this canvas, then `npx marver dev --recover 2`
```

`--recover` starts the canvas there again. Stop the canvas first if it runs (`Ctrl-C`): one canvas runs per folder, so
a recovery started beside it stops with "a canvas already runs here". The list works either way:

The list holds the last five distinct addresses the canvas ran on (an older one drops off as a sixth arrives), then
the address 0.26 gave the folder:

```bash
npx marver dev --recover      # the addresses this canvas ran on, newest first
npx marver dev --recover 2    # start on exactly that one
```

```
  addresses this canvas ran on, newest first:
     1  http://localhost:4807/  bound http://[::1]:4807  22 Oct 15:40 - 22 Oct 17:02
     2  http://localhost:4806/  bound http://[::1]:4806  21 Oct 09:12 - 21 Oct 18:30
     3  http://localhost:5329/  the address 0.26 gave it
  start on one: npx marver dev --recover <n> - then open its link in the browser that made the capture
```

A recovery runs on exactly that entry's port, the address it bound, and the project key that run used - never another.
Open the link it prints in the browser that made the capture; the captures waiting there send themselves. Then stop it
(`Ctrl-C`) and start the canvas as usual. If the port or the address cannot be had - another canvas or another program
holds it - it stops and says why; it never moves elsewhere. A recovery leaves the canvas's list of addresses as it was.

**The list always holds the address 0.26 gave this folder** (or would have given it), last unless this canvas has run
there since. It only matters coming from 0.26. The first 0.27 start of a canvas that ran before names it too ("0.26
served this canvas at http://localhost:5329/ - if a Jam capture was left unsent there, ..."); a new project's first
start says nothing of it. If 0.26 had moved to another port when you made the capture
(it said "port ... is in use - serving ... instead" as it started), name that port:
`npx marver dev --recover --port <that port>`.

**When it cannot come back** - an address that can no longer be had, or a browser profile that is gone - Marver cannot
send the capture. It is still readable by hand: in the browser's developer tools, under Local storage for that address,
the key `mv-jam-sealed:<project key>` holds it as JSON; copy what you said into a new capture's notes. A capture only
waits like this when it could not reach its canvas before the page closed.
