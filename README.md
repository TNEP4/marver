# Marver

[![npm](https://img.shields.io/npm/v/%40marver-design%2Fmarver?color=2f6fed&label=npm)](https://www.npmjs.com/package/@marver-design/marver)
[![license](https://img.shields.io/badge/license-Apache--2.0-green)](LICENSE)
[![node](https://img.shields.io/badge/node-%3E%3D22.18-brightgreen)](package.json)

**The agent-native design canvas.** A `design/` folder in your repo, one command, and a canvas of live frames built from your app's real components and theme. Your coding agent designs by writing files; the tool ships no AI.

Screens, prototypes, specs, and now slide decks - all real code, all on one canvas, all shareable with people who sign in as themselves.

[marver.design](https://marver.design) · [Mac app](docs/app.md) · [Boards and folders](docs/boards-and-folders.md) · [Search](docs/search.md) · [Context](docs/context.md) · [Slides](docs/slides.md) · [Deck PDFs](docs/pdf.md) · [Sticky notes](docs/sticky-notes.md) · [Files in comments](docs/files.md) · [Live Jam](docs/live-jam.md) · [Jam sessions](docs/jam-session.md) · [Agent drive](docs/agent-drive.md) · [Performance](docs/performance.md) · [Deploying a canvas](docs/publish.md) · [Sharing](docs/sharing.md) · [Changelog](CHANGELOG.md) · [Contributing](CONTRIBUTING.md) · [Issues](https://github.com/TNEP4/marver/issues)

## Quickstart

```bash
npm i -D @marver-design/marver
npx marver init   # scaffolds design/ (detects shadcn, Tailwind, your router)
npx marver dev    # the canvas, on a free slot (localhost:4805-4824) - it prints the link (npx marver canvas works too)
```

Then, to your agent:

> Read design/AGENTS.md. Build an onboarding scene - welcome, form, done - mobile-first, using our components.

or

> Read design/AGENTS.md. Build me a 12-slide pitch deck from this brief, in our brand.

Frames appear on the canvas the moment the files land. That's the loop.

## Why marver

- **Frames are real code.** Plain TSX/HTML files rendered from your repo's actual components and theme - zero imports from this package required. An approved design promotes into the app by moving a file, not by re-implementing a picture.
- **Decks are real code too.** A slide is a frame with `slide: true` - nothing else. Any layout, typeface, drawing or animation the browser can render, a guide that teaches the agent to argue and to wear your brand rather than decorate, and a player that scales the stage to any screen without the agent writing a single breakpoint. See [Slides](#slides).
- **Everything hot-reloads.** The agent writes, you watch it land - live.
- **True viewports.** Each frame is a real iframe: drag its edge and your actual breakpoints fire.
- **Your agent answers on the canvas.** Tag `@marver` in a comment and it picks up the job, edits the real source, and replies in the thread - no wiring, on by default. See [Live Jam](#live-jam).
- **Feedback without a signup wall.** Publish the canvas and invite people by email; they sign in as themselves with one free Marver account that opens every canvas anyone ever shares with them. @-mention a reviewer, they get the mail; reply, and the thread's people hear about it. Or keep it entirely self-hosted behind a shared password. See [Collaboration](#collaboration).
- **No AI inside.** The designer is the coding agent you already run and pay for. `init` generates `design/AGENTS.md` and a `design/instructions/` method - configure, discover, wireframe, brand, build, review, slides, publish - that teaches it the whole workflow.

## The canvas

- **Frames, scenes, boards.** Frames are screens, scenes group them (`design/scenes/<scene>/<frame>.tsx`), boards arrange them. Agents write `design/boards/<name>.json` (a frame list is enough); switch boards at the top of the sidebar. Every frame goes on the board it belongs to, and a frame that belongs to two goes on both (`npx marver boards pin <board> <scene/frame ...>`; `npx marver boards place <board> <scene/frame> --after <scene/frame>` puts one next to another, `--at x,y` at a point of the canvas the Target copied); a frame on no board is listed apart, under Not on a board. Right-click any board, scene, or frame in the sidebar to copy its path - the exact string to paste to your agent - and rename or drag-reorder boards from there too. Boards can live in folders, two levels deep - a folder holds boards and folders, a sub-folder holds boards: right-click the Boards header (or its `+`) for a new folder, a folder for a new one inside it, name it inline, drag boards in and out at either level (the seam shows exactly where a release lands, indented with the level) and folders among boards or into a folder; agents do the same by writing `"folder": "<name>"` on a board and `design/boards/_folders.json` for empty, ranked or nested folders (a sub-folder names its `"parent"`; `npx marver boards` prints the tree). The [boards and folders guide](docs/boards-and-folders.md) has every move. Boards, folders and scenes take a `title` - any name you like, "MVP", "UI", "Checkout (v2) 🛒" - while their file, key and directory stay the slug agents address; Rename in the sidebar edits the title. Every board wears an icon for its type - start, feature, surface, project, feedback, context, deck, archive - its own or its folder's, and feature boards wear a status read from the project's `context/`. Every object takes a one-sentence `description` (project in `design/config.ts`, boards and folders in their JSON, a scene's first `_brief.md` line, `meta.description` on a frame) and `design/manifest.json` carries them all - a new agent session orients in one read.
- **Devices view.** Hotkeys `1`-`5` (or the Devices menu) size every frame to mobile / tablet / laptop / monitor / tv to sweep your breakpoints; `0` restores your own layout exactly. Widths live in `design/config.ts`.
- **Prototype links.** `data-goto="scene/frame"` on any element links frames into a walkable prototype - across boards, too.
- **Five ways to view a board.** The canvas (frames on a plane), the board (the same, tidy), **present** (`p`: a full-screen clickable walkthrough - `data-goto` navigates, arrows step, `[` / `]` cycle variants, Target, comments, theme and device pickers in the toolbar), **focus** (one frame as a document - the reading preset for specs), and **slides** (a deck). A published board names its landing view; a frame deep link opens straight into it.
- **Content frames.** Specs, Mermaid diagrams, mood boards, and slides live on the same canvas as the screens - import `Doc`, `Md`, `Diagram`, `Img`, `Slide`, `Chart`, `Video` from `@marver-design/marver/content` and think a feature through before any pixels exist. Works in a repo with no app at all: idea first, design second.
- **Boards that hold still.** A content frame is as tall as its content, which only a render can tell - so the height each one settles at is kept in `design/boards/_sizes.json` (written by `marver dev`, committed with the rest of `design/`), and a board opens with every frame at its real size: the content fills in and nothing moves. When an agent does make a doc taller, the frame you are looking at stays put on screen while the rows re-flow around it.
- **Sticky notes.** A markdown file beside a frame (`cart.note.md`) or a scene (`_note.md`) becomes a yellow note left of the frame on the canvas - what it is for, how two variations differ, an open question. Markdown, `goto:` links to frames, hand-drawn Mermaid; readers comment on a note's text like on a frame's, fold it to its corner, hide them all with `n`. The layout makes room for it, beside the frame and below; published canvases carry them.
- **Hi-fi at rest.** A frame at rest is its own live document, asleep: animations paused (CSS and SVG) and every `backdrop-filter` element painted with a certified texture of its filtered backdrop (compiled by the dev server's headless Chrome), so a board of 30 glass screens pans like 30 statics and wakes pixel-identical on interact. Glass inside glass, blend modes and frames whose paint depends on random data or the clock stay live; `?awake=1` keeps every frame live for comparison.
- **Charts and video in any frame.** `Chart` (Apache ECharts, SVG, still at rest) inherits the ink, typeface and accent of whatever frame it sits in - a Tailwind dashboard, a dark spec, a slide - sizes its type to the context and follows the layout on resize. `Video` is poster-first everywhere: click to play wherever the frame is live, `autoplay` for an ambient loop, `ratio` for vertical clips; omit the poster and marver renders one from the clip. A screen with a chart or a clip is still a screen.
- **Drawings.** Sketch on the board, with your agent at the same time. A drawing is a plain `.excalidraw` file in `design/scenes/` (it opens as-is on excalidraw.com) shown as a frame: `w` drops one at the pointer, a double-click draws in place - Excalidraw's tools in one bar above the frame, the properties on its left, its own zoom in its corner - and `p` plays it full-tab on its own paper. Your agent edits the same drawing with `npx marver draw` (or a plain edit of the file) and its changes land live, never under your pointer; ⌘Z still undoes only yours. PNG at 3x, PDF as vectors. Comment on any element or point of the paper - the pin follows its element, `@marver` in the thread puts Marver on that element, and the people you invite comment on published drawings too ([Drawings](docs/drawings.md)).
- **Deck PDFs.** **Export PDF** on a board (or `npx marver pdf <board>`) prints it one page per slide (any other board, one page per frame): real text you can search, vector shapes, links that click, a bookmark per slide - and the glass, blur and shadows Chrome usually prints wrong, fixed and checked against the screen. `--notes` makes a handout with the speaker notes ([Deck PDFs](docs/pdf.md)).
- **Copy as image.** Select a frame, press `i` - a 2x PNG of it lands on the clipboard, rendered by the same headless Chrome that serves `marver shot`; `⇧i` for 4x (a 1280×720 slide is 5120×2880, whatever size its node has). Paste into Slack, a doc, or a chat with your agent.

## Context

Code says what is implemented; `context/` says the rest - what is available and to whom, how each
capability works, why, what is next - with evidence, in files any agent reads first. Tell your agent
*"Set up our context"* - or run `npx marver context init` - and `npx marver context check` keeps it
true in ci (availability only in the shipped record, every claim with a level and a citation, a
contract change with every behaviour change), and the canvas reads the same files: feature boards
wear Backlog, To do, In progress, Building, Done - Done never set by hand. Existing projects with scattered specs
get a playbook that reorganizes them on a branch and proves it with a blind eval. Until a project
has `context/`, an agent that touches a feature board ends its reply offering to set it up. [The
context guide](docs/context.md).

## Slides

A deck is a scene of `slide: true` frames. On the canvas they are frames like any other - comment on them, point at them with the Target, fork variants, drag them to reorder the deck (the board's reading order is the play order). Press `p` on a slides board and you get slides mode: arrows / Space / click to advance, `d` cycles the theme, morphs between slides where the agent named the same element twice.

- **A slide is just code.** No component library, no wrapper, no fixed type scale: the agent builds each slide from your project's own components and styles - an intricate diagram, a full-bleed photograph, an SVG drawing that animates in - the way it builds a screen.
- **A stage, and a player that scales it.** A slide renders at 1280×720, or at the `viewport` it declares (a 16:10 deck at 1280×800). Slides mode scales the whole stage to the screen - up on a projector, down on a phone - so the composition you approved is the one everyone sees.
- **Still at rest, alive in play.** On the canvas a resting slide is asleep like any frame; while the deck plays, the stage marks `data-sl-play` and `data-sl-entered` on the document so the agent's own animations run when a slide arrives, and `view-transition-name` morphs carry elements from one slide to the next.
- **Craft, not rules.** `init` ships `design/instructions/slides.md`: the deck kit a strong deck is built on (a master, whole-slide tones, the brand's type, a drawing system), the habits that make a deck look made rather than typed, the method (the answer first, a slide list that tells the argument, notes that carry the talk track), an idea bank of compositions, and your own project-owned `design/slides.md` with a **deck look** the agent drafts from your brand.

Publish a deck with `{ "boards": { "pitch": { "max": "read", "type": "slides", "open": "slides", "lock": true } } }` in `design/publish.json` and the link opens straight into the deck, read-only, with no canvas behind it. The [slides guide](docs/slides.md) has the rest - motion, build steps, `Chart` and `Video`, notes.

## Collaboration

- **Comments.** Google-Docs-style feedback pinned to actual elements. Press `c`, click a div inside a frame, write - the thread lives on that element and survives edits via a layered anchor (source semantics → structure → fuzzy text). Click the empty board instead and the comment stays at that point of the board - where a new frame should go, a question about the flow - its pin fixed there whatever moves around it, and `npx marver comments new --board <b> --point x,y` leaves one from the terminal. Type `@` to mention someone who can already see the canvas; they get a mail with the comment and a link that lands on the thread, and the mention pulses its pin in their canvas with an in-app notification. A reply mails the thread's other participants, throttled per person and thread; anyone can mute a canvas's mail. `marver dev` syncs the same threads into `design/comments/*.jsonl`, where your agent works the queue: `npx marver comments list --open --json` → fork a variant → `resolve --addressed-in`. On a local canvas a message takes files as well as words - paste, drop or `+`; images show in the thread and open in a viewer, and your agent gets each file's path ([Files in comments](docs/files.md)). Select and copy any message's words; edit or delete your own (a capture's own comment: delete only - Jam keeps its words; a deleted first comment keeps its replies under "Comment deleted"); clear the noise with **Resolve all comments** on a board, folder or scene, with Undo. Live via SSE; one deploy, no extra services.
- **The Target.** Press `t`: the element under your cursor lights up with a black card naming it, its source and where in the frame you are (`button · “Pay $153.60” · 412, 658`). Click it to copy its full address (frame file + CSS path + that point) for the agent. On a drawing it names the shape, arrow or text under it (`rectangle · “Login” · 430, 330`) and copies its element id, straight into `npx marver draw set|move|rm`. On the empty canvas the card reads only the coordinates (`x 2800 · y 120`) and a click copies them with the frames around them - `npx marver boards place <board> <frame> --at 2800,120` puts a frame right there. `⌥T` inspects: every element in every frame (and every drawing's) gets depth-hued outlines - the fastest way to see structure. (Called the laser before 0.40. On a published canvas, the Target needs `"reveal": { "source": true }` in `publish.json` - source paths go opaque by default.)
- **The laser.** Press `l` and drag: a red trail that looks and fades exactly like Excalidraw's laser - gone about a second after you stop - over any frame (code, drawing, slide, doc) and the empty canvas. A stroke never clicks a button, selects a frame or advances a slide; the wheel still pans. Hold `l` while you drag to draw without toggling (let go and it is off, and the Target or comment mode you had comes back). It works in play, in a deck's presentation, in a drawing opened in play and on a published canvas, for anyone viewing - no source needed. Inside a drawing being edited, `l` is Excalidraw's line, so `k` turns it on there.
- **Publishing.** `npx marver build` exports a static canvas (default-closed: `design/publish.json` names what ships, each board's ceiling - `read` or `comment` - and, since 0.12, its **type** and **landing view**: `{ "max", "type": "doc" | "slides" | "design" | "sketch" | "refs" | "mix", "open": "canvas" | "board" | "present" | "focus" | "slides", "lock": true }`); `npx marver serve` hosts it. One deploy on Railway, Docker, or any static host - the [publishing guide](docs/publish.md) has the one-pagers.
- **Sharing, person by person.** On a canvas with a persistent volume, `marver share add sam@acme.com --role comment` (or the browser's share dialog) grants one person access, `@acme.com` grants a domain, `general private|password|public` sets the floor, and a refused visitor can ask to get in - approve from the terminal. One resolver answers "what can this person do here", and `marver share explain <email>` shows its reasoning. The [sharing guide](docs/sharing.md) has the whole surface.

- **Two ways to let people in.** They are alternatives, not layers - pick one per canvas.

  **Marver Sign In.** Set `MARVER_ID_ISSUER=https://id.marver.design` and reviewers sign in as themselves, with Google or a six-digit code emailed to them. One free Marver account opens *every* canvas gated this way, so the second board you share costs them nothing: no new signup, no new password, no link to keep. Their real name and face ride along, so a thread is from a person rather than from an address. And **[app.marver.design](https://app.marver.design)** is their front door: every canvas they can reach, in one signed-in list, each row lit by a summary the canvas itself signs - the front door holds no roster and makes no access decision.

  **A shared password** (`MARVER_PASSWORD`). Fully self-hosted, no account anywhere but your own volume, nothing about your reviewers leaves your infrastructure - and still fully supported. The trade is that every canvas is an island: reviewers claim an invite link and pick a name and password *on that canvas*, and do it again for the next one.

  Either way the canvas runs on your infrastructure and stores its own comments and members. With Marver Sign In the identity service only ever tells your canvas that a verified address matched an entry on your list - it never sees your frames, your files, or your comments. Rights stay yours: `design/publish.json` decides which boards are readable and which are commentable, and the roster decides who is on the list.

## Live Jam

Tag `@marver` in a comment and your own coding agent picks it up - reads the thread, edits the real frame source, replies with a receipt - while the frame wears a live working glow. Nothing to start and nothing to wire: it rides along with `marver dev`, on by default, armed with whichever agent CLI you have - Claude Code, Codex, Cursor, Factory's droid, opencode, grok, or pi, which also covers the apps built on them. The tool running the process wins, then whatever is on PATH, and `init` writes what it found into `design/config.ts` as `jam: { agent: "claude", concurrency: 6 }` - visible, one word to correct, `jam: false` to switch off.

The trust boundary is hard: only comments written on the owner's machine trigger (a device-bound ledger - a drive-by comment on a published canvas cannot start work), the agent runs locked down (each CLI with its shell removed or OS-sandboxed - the per-agent table is in the guide), and every reply carries provenance: which agent ran it, as which dev user, on which model when the agent names one. Marver ships no AI; the agent that acts is the one you already run. The [Live Jam guide](docs/live-jam.md) has the config block, every agent's jail, and what to check when a mention does nothing.

**Your own session does it (0.28).** Start a Jam session and nothing else: while it runs, your tags and captures go to the Claude Code, Codex or Cursor session you already have open in the repo - with its conversation, tools, MCP servers and skills. Claude Code leads each run: it splits the work between background subagents of its own (a frame or group of frames each, the shared files written first) and posts one reply, so it stays free and several run at once. When it cannot take a run, a copy of it does, with the same context and the same power. `marver init` and `marver dev` connect your sessions with local hooks, never committed; Codex asks you to trust them once (`/hooks`). The [Live Jam guide](docs/live-jam.md#your-own-session-takes-the-work-028) has the details.

**Captures and sessions.** Or skip the typing: press `S`, point at things, click through the prototype and say what is wrong, then `E` - it goes straight to your agent (`⇧E` stops it to look it over first). A capture records your words (transcribed on your machine - the audio never leaves it), every click, pick and note, and pictures of the frames you touched at the size you saw them, and your agent works from that. Circle something with the laser (`l`) and say what you want: the stroke reaches the agent with the element it went over (its source line, or a drawing's element id), the words you said around it, and a picture of the frame with your stroke and numbered marks drawn on it. A pick on a drawing names its element too. Captures line up in a lane along the bottom - queued, working, ready to review - and each comes back with before and after pictures: `⏎` approves all changes, `⇧⏎` sends a quick fix, `S` records feedback on the canvas. `J` runs a whole review as a session and ends with a written record of it in `context/sessions/`. The [Jam sessions guide](docs/jam-session.md) has the keys and the settings.

## Working state

The same glow, driven from the terminal. When your agent takes a request, it creates the frame files first, pins them on a board, and runs `npx marver work start <scene/frame ...>` - you see the work land on the canvas in seconds, watch it shimmer while subagents build in parallel, and see it settle on `work done`. Marks self-expire, so a crashed agent never leaves a frame glowing. Its reply ends with the canvas link `work done` prints - the board, opened on the frames it changed - and where it needs your eyes it pins a note on the frame as Marver (`npx marver comments new`), so you are pinged on the thing itself. And `npx marver shot --scene <scene>` (or `<scene/frame ...>`, `--all`; `[--scale 4]`) renders frames headless to PNGs - a whole scene in one browser, several frames at a time - so the agent can look at what it built before it says it is done - the same picture you get from the canvas's copy-as-image.

## Commands

| Command | What it does |
|---|---|
| `npx marver init [--kind product\|knowledge]` | Scaffold `design/` in this repo (safe to re-run; refreshes managed files); a fresh canvas gets the kind's typed folders |
| `npx marver dev` / `canvas` | Start the local canvas - hot reload, comments, Live Jam armed. It takes a free slot, localhost:4805-4824, usually the same one next time, and prints its link (`--port <n>`: a port of its own) |
| `npx marver ls [--json]` | The canvases running on this Mac: slot, link, name, version, state, uptime, folder - no repo needed |
| `npx marver dev --recover [n]` | Start the canvas on an address it ran on before, so a Jam capture left unsent in that browser sends itself; alone it lists them ([Jam sessions](docs/jam-session.md#a-capture-left-on-an-old-address)) |
| `npx marver build` | Static export → `design/.dist`; what ships comes from `design/publish.json` (default-closed) |
| `npx marver serve` | Serve the export; `MARVER_ID_ISSUER` or `MARVER_PASSWORD` gates it, `MARVER_DATA_DIR` persists comments + accounts |
| `npx marver share …` | The roster (owner): `add <who> [--role]` · `remove` · `block` / `unblock` · `general <mode>` · `list` · `requests` · `explain <who>` · `who` |
| `npx marver comments …` | The agent's queue: `connect <url>` · `sync` · `list` · `new <scene/frame>` (or `--board <b> --point x,y`: on the board itself) · `reply` · `resolve` (`--all --board <b>`, only on the human's yes; `--undo <op>`) · `invite <email>` · `revoke <email>` |
| `npx marver work …` | Working glow from the terminal: `start <scene/frame …>` · `done … \| --all` (prints the canvas link) · `list` |
| `npx marver link <scene/frame \| scene ...> [--web]` | The canvas link that lands on those frames - their board, selected and in view (needs `dev` running); a `marver://` link that opens the Mac app when it has this canvas open, `--web` for localhost |
| `npx marver show <scene/frame \| scene ... \| board> [--thread <id>]` | Move every open tab of this canvas to that place, fitted (in the Mac app, its tab comes forward); a tab with words not yet sent shows a notice instead; then the link |
| `npx marver shot <frame ...> \| --scene <name> \| --all [--scale 1-4] [--json]` | Render frames headless and print the PNG paths (needs `dev` running); a scene is one browser, several frames at a time; 2x by default |
| `npx marver pdf <board> [--notes [--paper letter\|a4]] [--theme t] [--out file] [--raster \| --vector] [--keep-going] [--json]` | A board as a PDF: a deck one page per slide, any other board one page per frame - vector text, links, bookmarks; glass and other effects Chrome prints wrong fixed and checked against the screen (needs `dev` running; [Deck PDFs](docs/pdf.md)) |
| `npx marver draw new \| describe \| add \| set \| move \| rm …` | Make a drawing, read it as text (ids, labels, boxes, arrows, who drew what), add, change, move or remove its elements - live in the open drawing, the person's changes winning a clash (needs `dev` running; [Drawings](docs/drawings.md)) |
| `npx marver drive <command>` | Your agent moves the canvas you have open: play a deck, go to a slide, point at an element, hide the UI, put a stuck view right ([Agent drive](docs/agent-drive.md)) |
| `npx marver search <words> [--kind ...] [--json]` | Find a frame, scene, board, folder, sticky note or comment thread by what it is - the canvas's ⌘K search, from the files ([Search](docs/search.md)) |
| `npx marver perf [--loads \| --jam \| --runs] [--json]` | What the canvas did lately: each edit's reloads; `--loads` each board load (time to settled, how many moves and why, the slowest frames, errors); `--jam` Jam's timings; `--runs` the headless runs compared ([Performance](docs/performance.md)) |
| `npx marver perf --all` / `--live` | Every canvas on this Mac in one summary, no repo needed; or the records as they happen, in a terminal. |
| `npx marver perf run <board> [--slow] [--repeat n]` | Measure a board the same way every time - a load, a fit, a zoom and a pan in the canvas's own headless Chrome, read-only - so you or your agent can compare before and after a change (needs `dev` running; [Headless runs](docs/performance.md#headless-runs)) |
| `npx marver boards [--json]` | The sidebar as the files say it is: folders and sub-folders, boards in reading order with their title, type, status, `order` and description, the landing board; a board file that is not valid JSON says why, with line and column |
| `npx marver boards new <name> [--folder f] [--type t]` | A board in its type's starting layout - a feature's spec, lo-fi and hi-fi bands, a start board rendering `context/` |
| `npx marver boards unpin <board> <scene/frame \| scene ...>` / `boards archive <board> <scene ...>` | Take frames off a board (their files stay), or move older scenes to their archive board - never a frame with an open thread. See [boards and folders](docs/boards-and-folders.md) |
| `npx marver folders add <module ...>` | Add a typed folder: `start`, `features`, `surfaces`, `projects`, `feedback`, `context`, `decks`, `archive` |
| `npx marver context init \| check \| index` | Set up `context/`; check it (exit 0 / 1 / 2; `--base`, `--body-file` for a pull request); regenerate the index's capability table |

**Where the canvas runs.** Each canvas on your Mac takes one of twenty fixed ports, localhost:4805 to localhost:4824 - usually the same one each time - and prints its link; `npx marver ls` lists them all. `--port <n>`, or a `port` in `design/config.ts` (other than the old 5199), gives a canvas a port of its own instead. Because an address is reused by whichever canvas starts there next, a tab left open after its canvas stopped says so, and how to bring it back, and keeps your unsaved edits until its own canvas is back, and a local canvas runs no service workers.

**The Mac app.** In Marver's Mac app a canvas tells the app what it holds, so closing its tab, quitting or reloading asks before losing unsaved work, and the app follows its theme and shows its View and Jam items in the menu bar. Since 0.29 (app 0.3) it also tells the app what needs you - a question, a capture to review, a run that failed or stalled - which the app counts on the canvas's tab and, with notices on, sends as a notice that opens it; and a capture's pictures in play are your screen as you saw it ([what needs you](docs/boards-and-folders.md#what-is-new-what-needs-you)). Since 0.31 (app 1.1), `marver link` gives a `marver://` link while the app has the canvas open - click it anywhere and the app comes forward on that board, the frames selected ([Links into the app](docs/app.md#links-into-the-app)); `marver show` brings the tab forward too; File > Export PDF saves a board's PDF where you choose; and the tab's menu has Resolve All Comments beside Mark All as Seen, with a blue dot, not a count, for what is new. Since 0.32 (app 1.2), Home says which board an agent works on and for how long ("Agent working on Checkout · 4 min"), and `h` in play, prototype, slides or focus takes the whole window, the app's tab strip included ([Hide UI in play](docs/app.md#hide-ui-in-play)). In a browser none of this runs; browsers ask before a reload or a close loses unsaved work too.

## Shortcuts

**Canvas** - two-finger scroll pans · pinch or ctrl/cmd+scroll zooms · space+drag pans from anywhere · click empty canvas deselects / exits interact.

**Zoom** - `⇧0` 100% · `⇧1` fit all · `⇧2` fit selection · click the % readout for presets (200-10%).

**Device views** - plain digits, auto-tidy + refit every time. Scoped to the selection when frames are selected, board-wide otherwise.
`0` default sizes (restores your free-form layout) · `1` mobile · `2` tablet · `3` laptop · `4` monitor · `5` tv (when enabled in design/config.ts).

**Board & chrome** - `u` tidy · `d` toggle light/dark for the board · `⌘\` (ctrl+\) collapse/open sidebar.

**Selection** - click selects · shift+click (canvas or sidebar) builds a multi-selection · `⌘A` selects every frame on the board (inside a comment card, its words - select and copy any comment) · `⇧P` copies the selected frames' paths (board, frame, and file) · `i` copies the selected frame to the clipboard as a 2x PNG (`⇧i` for 4x; also the images-square button in the floating toolbar - dev canvases only, the renderer is the dev server's headless Chrome) · double-click enters interact mode (`esc` or click outside leaves) · drag the title bar to move, edges to resize (widths snap to devices).

**Where to look** - `g` goes to the next frame that needs you (an orange question bubble), then the next new one (blue) - see [what is new, what needs you](docs/boards-and-folders.md#what-is-new-what-needs-you).

**Modes** - `c` comment mode · `t` Target · `⌥T` inspect · `l` the laser (a tap toggles it, a hold draws while you drag; `esc` turns it off after an open comment) · `⇧C` hide/show comment pins · `⇧T` comment outlines (spotlight a thread's element) · `p` play (present, or slides on a slides board) · `h` hide all chrome (in the Mac app's play, the tab strip too).

**Drawings** - `w` a new drawing at the pointer · double-click (or `enter`, or `f` to fit first) draws in place · inside a drawing Excalidraw's letters pick the tools (`d` the diamond, `l` the line), `c` / `⇧C` / `⇧T` stay the comment keys, `k` turns on the laser and `⌥⇧D` turns the theme · right-click for the drawing's menu · in a drawing's play `h` hides all UI · `esc` closes a comment first, then leaves.

**In play** - `←` `→` step (Space and click advance a deck) · `[` `]` cycle variants · `d` cycles the theme · `l` the laser (a stroke never advances a slide; with hidden deck chrome there is no button, `l` still works) · digits pick a device, the digit after your last one fills the window · `esc` exits, unless the board is locked to that view.

## Notes

- **Next.js**: supported with one caveat - frames render in Vite, outside Next. `next/font` CSS variables are undefined inside frames (give font tokens a fallback chain), `next/image`/`next/link` should be plain `img`/`data-goto` in frames, and Server Components cannot run there. `init` writes the specifics into `design/AGENTS.md` when it detects Next.
- **Upgrade**: `npm i -D @marver-design/marver@latest && npx marver init`. The canvas tells you when a new version is out (one anonymous registry check per day, cached in `design/.local/`; `MARVER_NO_UPDATE_CHECK=1` disables), and warns when your `design/instructions/` predate the installed package. Re-running init refreshes the managed files (AGENTS.md, `design/instructions/`) - your edits to them are detected and preserved; when both you and a release changed a file, the fresh version is staged at `design/.local/latest/` for you (or your agent) to merge. Everything else in `design/` is yours and never touched.
- **Your own breakpoints**: `viewports` in `design/config.ts` takes any device - `"boox-full": { width: 1240, height: 1860 }` - and each can carry a `label` and an `icon`: a built-in glyph (`mobile`, `tablet`, `laptop`, `monitor`, `tv`, `watch`, `desktop`, `ereader`; `-landscape` turns it) or a repo-relative `.svg` (read inside the repo only, 32 KB, rebuilt from paths and shapes and drawn as a mask in the toolbar's ink - nothing in it runs). Without them both come from the name: `ipad-landscape` shows as "iPad landscape" with the tablet glyph turned.
- **Name your canvas**: `name: "Your App"` in `design/config.ts` names it in the Mac app's tab and Home card and in the sidebar, titles the gate, labels the brand pill, names the canvas in `marver ls`, and tags every powered-by link (`share.name` still works; `name` wins). Unset, the canvas shell shows the directory name - `app` inside most containers - and the gate falls back to your `package.json` name; `marver dev` says so at boot. Its logo is the first of `logo`, `share.logo`, `design/logo.svg|png`, `public/logo.svg|png` and `public/favicon.svg|png|ico` that is a real file in the repo (never a symlink) of at most 256 KB, an SVG, PNG or ICO by its bytes; the gate page, a published canvas's browser tab (built with 0.29 or later) and the Mac app's tab wear it.
- **Uninstall**: delete `design/`, remove the dependency. (If `init` patched your tsconfig `exclude`, revert that one line.)

## Status

Marver is a young solo side project - it works, it's dogfooded daily, and it has rough edges. The known weak spot: boards with many heavy frames (animation-rich, component-dense) can strain the canvas, especially while zooming - snapshot-based rendering helps but isn't finished. Sharing controls who gets in and who may comment; per-board read privacy (a board some people can see and others cannot) is next. If you hit a wall, an issue with your board shape and frame count genuinely helps.

## Contributing

Bug reports, ideas, and PRs are welcome - start with [CONTRIBUTING.md](CONTRIBUTING.md). Security reports go through [private vulnerability reporting](SECURITY.md), not public issues. Agents running marver are taught to file what they hit as issues here, too - expect some robot reporters.

## License

[Apache-2.0](LICENSE) · built by [Nic Touron](https://github.com/TNEP4)
