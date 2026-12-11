<!-- marver:managed 880a43b60215fabb3db28fc07843a69a9dc243ed3cfe1a9c67c36a64ba08d689 - edit freely: init preserves your edits and stages upstream updates at design/.local/latest/ for you to merge. Delete this line to detach this file from updates entirely. -->
# Boards - curated canvases and publishing

A board is a saved canvas: `design/boards/<name>.json` (name: `^[a-z0-9][a-z0-9-]*$`).
The human switches boards in the sidebar; YOU create and manage them by writing files.
In a Live Jam run, the run's rules (`design/.local/jam/rules.md`) win where they differ
from this file: a run changes a board only through the `boards` commands below.

## The file

Minimal is enough - list the frames; the shell fills sizes from each frame's
viewport and lays it out:

```json
{ "version": 1, "name": "checkout-compare", "order": 1, "auto": false,
  "title": "Checkout A/B",
  "description": "Cart step, direction A vs B side by side - B is the current favourite",
  "nodes": [ { "frame": "checkout-a/cart" }, { "frame": "checkout-b/cart" } ] }
```

Never write `w`/`h` on a content frame's node (a `Doc`): its height is measured, and
`design/boards/_sizes.json` - machine-written, committed, never edited by hand - keeps it so
the board opens at its final size (a board's `laidOut` is the canvas's note of the heights its
rows were laid out around - leave it too). Commit it with your changes; a merge conflict in it
is safe to resolve either way.

- **The file name is the board's identity** - what you, `publish.json`, URLs and
  comment threads address (`board: checkout-compare`). It is a slug
  (`^[a-z0-9][a-z0-9-]*$`) and never moves on a rename.
- `title` - what humans SEE: free text, any casing, punctuation, emoji ("MVP", "UI",
  "Checkout (v2) 🛒"). Optional: without one the sidebar Title-Cases the slug
  (`checkout-compare` → "Checkout Compare"), which is fine for most boards. Write a
  title when the slug would read wrong (`mvp` → "Mvp") or when the human names it.
  The human's Rename in the sidebar edits the title only; the manifest carries both, so
  "the Checkout A/B board" resolves to `checkout-compare`.
- `description` - one sentence on what the board is for and where it stands. It is
  how a later session (or the human's next agent) knows this board without opening
  it; it lands in design/manifest.json. Write it at creation, keep it true.

- The same frame may appear on many boards, or twice on one (add `"w"`/`"h"` on a
  node to pin a size, `"x"`/`"y"` to place it - e.g. a comparison row: same `y`,
  increasing `x`).
- The human's tidy (`U`) and device views re-apply the board's `layout` recipe (below);
  what the recipe does not name follows frame-id order. Explicit coordinates are one-off
  setups.
- **`"order": <n>` ranks the board in the switcher, and the LOWEST-ordered board is
  the LANDING board the canvas opens on.** Rank them so the first is a tight, fast,
  orienting board (an overview or the primary flow) - never a giant one. Boards
  without an `order` sort after the ranked ones, by name. Set `order` deliberately on
  every curated board; it is the first impression. The human can also drag-reorder boards
  in the sidebar (which rewrites `order`), retitle one from its right-click menu (which
  writes `title`), and file boards into folders (below) - so your ranking is a starting
  point they may adjust.
- **Every frame goes on the board it belongs to - its feature, its spec, its flow - and a
  frame that belongs to two goes on both.** `npx marver boards pin <board> <scene/frame ...>`
  appends them as nodes (or append a `{ "frame": ... }` node yourself). `npx marver boards
  place <board> <scene/frame> --after|--before <scene/frame>` puts one next to another, the
  frames after it moved right to make room (it plays right after it, in a deck), and next to it
  in the board's order and its scene's recipe, so it stays there when the canvas lays the board
  out again (make the frame in the other's scene: on a board laid out scene by scene, one from
  another scene is refused) - the way to rearrange with the canvas open. `--at x,y` instead puts
  it at a canvas point (world px - what a Target click on the empty canvas copies,
  `[board] canvas (2800, 120) · between …`); `boards pin <board> <frames...> --at x,y` lines several
  up from there. A frame put `--at` is placed by hand: the canvas's layout leaves it where it is
  (`--after|--before` puts it back in the layout; `npx marver boards free <board> [scene]` hands
  held frames back to it). A Live Jam run's `--at` on a board with a recipe is refused: it places
  `--after` the nearest frame. Both wait for the canvas's own save, and an edit you are
  making on that board in the same second may be undone ("board changed on disk"). No board holds
  everything: a frame on no board is listed apart - `npx marver boards`, the dev log, the
  sidebar's Not on a board - and `work done` and `marver link` say where it belongs.
  `all-scenes` is a reserved name, never a board.
- **Taking frames off a board**: `npx marver boards unpin <board> <scene/frame | scene ...>`
  takes their nodes off and their names out of its recipe; no other frame moves, and the
  files stay. It prints the frames now on no board and the line that puts them back
  (`npx marver boards pin ...`). **Moving whole scenes to history**:
  `npx marver boards archive <board> <scene ...>` pins each scene on its archive board as a
  band of its own, with the recipe it had on `<board>`, then takes it off `<board>`. Files
  never move. Both refuse a frame with an open thread on that board (resolve it first: the
  thread would vanish with the frame; a Live Jam run's own request moves to a frame that stays
  instead), a device view and an auto board; nothing is written.
  If `<board>` changed between archive's two steps, the scene is left on both boards and the
  command says to run it again. A Live Jam run may use both on its own frames' boards, never
  on an archive board and never on another run's frames (`--run <handle>` from a session's
  worker).
- `auto: false` boards show exactly their list; `"auto": true` makes a board hold every frame
  (a heavy board - keep it for a canvas of a few frames).
- Do not edit board files while the canvas is open unless asked; the shell owns
  their layout fields (`x`/`y`/`w`/`h`, node keys). What is always yours, canvas
  open or not: creating a board, appending nodes, and writing the `layout` recipe
  of a board you curate - never the `archive` board's: Marver writes it.
- Use boards for comparisons: version A vs B vs C of a flow, side by side. Variant
  groups (letter-prefixed siblings) stay contiguous through every relayout
  automatically.
- Content frames (specs, diagrams, mood boards - instructions/shape.md) are ordinary
  atoms in every layout scope: a feature-story board mixes them freely with UI frames.
- The `archive` board (instructions/iterate.md) is the one board of history:
  **scene versions** (`<scene>-v1`, `<scene>-v2` … - the whole flow as it stood
  before each round of feedback) and scenes moved there with `boards archive`,
  one band each, oldest at the top. Marver writes it; never edit it by hand.
  Winners live on the feature boards; the archive answers "what did we try?" and
  "what did it look like before?".

## Folders - organising the sidebar

Boards can sit in folders, two levels deep: a folder holds boards and folders, a folder
inside a folder (a **sub-folder**) holds boards only. A board can sit at the root, in a
folder, or in a sub-folder. Files are the truth, and two files carry it:

- **Membership lives on the board**: `"folder": "research"` in the board file, next
  to `order` - always the ONE folder it sits in directly, at either level (a board in a
  sub-folder names the sub-folder, never a path). `order` then ranks it among its
  siblings: at every level, the boards and folders there share one sequence (the root's
  boards and top-level folders; a folder's boards and sub-folders; a sub-folder's boards). Same grammar as board names
  (`^[a-z0-9][a-z0-9-]*$`); an invalid value means top level.
- **Folders live in `design/boards/_folders.json`** - the underscore marks it as
  infrastructure, never a board:

  ```json
  { "version": 2, "folders": [
    { "name": "research", "order": 1, "title": "R&D", "description": "The thinking behind the live boards - specs, flows, references" },
    { "name": "flows", "parent": "research", "order": 2, "description": "One board per user flow" },
    { "name": "archive", "order": 3, "description": "Retired directions and scene versions, oldest first" } ] }
  ```

  **Nesting lives here only**: a sub-folder's entry carries `"parent": "<folder>"`, and the
  file says `"version": 2` while any entry has a parent (`"version": 1` when none does - an
  older Marver can read that, and refuses a version-2 file rather than lose its nesting).
  A parent must itself be a registered top-level folder; a sub-folder never holds a
  folder. Folder names are unique across both levels.

  A folder's `name` is its slug - the identity its boards point at with `folder`; its
  `title` (optional, free text) is what humans see, exactly as on a board; its
  `description` says what belongs in it - the next session files boards right without
  asking.

  It exists so an EMPTY folder can exist and so a folder has a rank at the root.
  A folder a board names but the registry lacks is still real (it sorts after the
  ranked items, by name) - two boards with `"folder": "research"` make a Research
  folder on their own. Such an implied folder is always top-level: to nest it, register
  it with its `parent`. A malformed registry is an error the canvas shows, not an
  empty one - fix it, never delete it.

**Look before you organise: `npx marver boards`** prints the sidebar as the files say
it is - every folder (and whether it is empty or only implied by its boards), every
board in reading order with its `order`, the landing board, and whether the registry
exists (`--json` for the tree). Run it before any of the moves below; the human may
have rearranged things since you last looked, and their arrangement stands.

The moves, each a file edit, so the files always agree:
- **Create** a folder: add `{ "name": "<slug>", "order": <n>, "description": "…" }`
  to the registry's `folders` (create the file if absent) - or just point a board at it.
  **Create a sub-folder**: the same entry with `"parent": "<top-level folder>"`, its
  `order` among that folder's boards and sub-folders, and `"version": 2` on the file.
- **Move a folder in or out**: set its `parent` (only a folder with no sub-folders of its
  own can move into another - never three levels) or delete it; re-rank the siblings you
  touch, and set `"version"` to 2 while any parent remains, 1 when none does.
- **Move a board in**: write `"folder": "<slug>"` on the board - any folder, at either
  level - and give it an `order` among that folder's boards and sub-folders. **Move it
  out**: delete the `folder` field and give it an `order` among the top-level items.
- **Rank** folders and boards: `order` on the board (among its siblings) and on the
  registry entry (among the top-level items). Renumber the siblings you touch.
- **Retitle** a folder (or a board): set `title` on the registry entry (on the board
  file). **Rename a slug** - a folder's `name`, a board's file name - only when asked,
  and as one refactor: a folder slug is on every member's `folder` field and on
  every sub-folder's `parent` (rewrite them all, AND the registry entry - a registry rename
  alone leaves the members in the old, implied folder and the sub-folders pointing at a
  parent that no longer exists); a board file name is in `publish.json`, in its comment threads and in
  every path anyone copied. A title does what a rename usually wanted.
- **Delete** a folder: what it holds moves up one level, into its place - a top-level
  folder's boards lose `folder` and its sub-folders lose `parent` (they become top-level
  folders, keeping their boards); a sub-folder's boards take its parent as their `folder`.
  Then remove its registry entry and re-rank the level it emptied into. Folders organise,
  never own: deleting one never deletes a board.
- The **landing board** is the first board in sidebar order, reading down through
  folders and sub-folders - rank a folder first and its first board opens the canvas.

Use folders proactively, the way a tidy studio would: a canvas past six or eight
boards wants grouping - the live feature boards at the top level, `research` /
`specs` for the thinking, `decks` for slides, `archive` for history and versions
last. Reach for a sub-folder when a folder itself grows past six or eight boards and
splits naturally (features by surface, archive by year) - not before; one level reads
faster than two. Propose the grouping in one sentence and do it; keep folder names short and
plain.

The human does all of this too - from the sidebar: New folder (right-click the Boards
header, or its `+`), New folder inside (a top-level folder's menu), Rename (the title -
slugs never move from the sidebar), Delete folder, Move to top level (a board in a folder,
a sub-folder), Move to new folder (a board), and DRAG: boards into and out of folders at
either level, folders among boards and - when they hold no sub-folders - into a top-level
folder. Each drag rewrites `order` (and
`folder`) on the boards it touches and the registry - the shell owns those fields
while the canvas is open, exactly as it owns `order`; write membership and new
folders freely, and never rewrite an arrangement the human just made. The shell
refuses a write that would overwrite an edit it has not seen (your file write and
the human's drag can never silently erase each other), so read a board file before
you rewrite it. Published canvases show the folders of the published boards only - a
sub-folder's parent included; a folder with nothing published at any depth never reaches
the bundle.

## Types and status - what a board is for, and where it stands

Every canvas shares one sidebar vocabulary. A board's `"type"` - `start`, `feature`, `surface`,
`project`, `feedback`, `context`, `deck`, `archive` - draws its icon; set it on the board, or on a
folder's entry in `_folders.json` and every board inside wears it (its own type wins; a sub-folder's
boards fall back to the parent folder's type). Moving a board changes an inherited type only.

- **Make a board in its starting layout:** `npx marver boards new <name> --folder features` (the
  folder's type), or `--type <type>`. A feature gets three phase scenes as three bands -
  `<name>-specs`, `<name>-lofi`, `<name>` - each with a brief; a start board renders
  `context/INDEX.md` and `context/shipped.md`; a deck starts on a title slide. It never overwrites.
  The phase scenes start empty: pin each frame you make in one as a node, or the board never shows it.
- **Add a typed folder:** `npx marver folders add decks` (or `start`, `features`, `surfaces`,
  `projects`, `feedback`, `context`, `archive`) - appended, never moving one that exists.
- **Feature and project boards wear a status** read from `context/` (instructions/context.md): the
  capability is the board's name, or `"capability": "<slug>"`. You may decide only three things on
  the board: `"status": "archived"`, `"paused"`, or `"blocked"` with `"reason": "<one sentence>"`.
  **Never write `"status": "done"`** - Done comes from `context/shipped.md`, and the check fails it.
  **No `context/`? Your reply ends with the context line** from design/AGENTS.md ("Before the method")
  - every feature board reads Backlog until there is one. Only when the human declines may a board
  say `"todo"`, `"backlog"`, `"in-progress"` or `"building"` by hand.
  A person sets the same from the sidebar (right-click, Change status…) - it rewrites only `status`
  and `reason`; with `context/`, its In progress and Building rewrite the `stage:` line of every open
  plan naming the capability instead (and clear the board's decision). So re-read a board, and its
  plan, before you edit them.
- In progress fills by phase: the phase scenes above, or `phase: spec | lofi | hifi` in a scene's
  `_brief.md` front matter - never by where a row sits. **Building** (blue) follows it: the design
  agreed, the code underway - `stage: build` in the open plan (instructions/context.md). While you
  work on a board's frames (`marver work start`), its sidebar icon shimmers blue on its own.
- `npx marver boards` prints every board's type and status with what decided it.

## The default composition: one horizontal band

A board reads like a page: left to right first, down only for a reason. The
default for every curated board is **one `rows` lane holding the scenes side by
side, in reading order, each scene's frames flowing left to right** - the whole
story on one horizontal band the human pans along. Without a recipe the shell
stacks every scene as its own row (a vertical pile of unrelated bands), so a board
without a `layout` is a board you have not composed yet.

```json
"layout": { "rows": [["onboarding", "checkout", "account"]] }
```

A **second band** is a decision, not a reflex. Open one when you can say in a
sentence why the eye should move down - a different chapter of the story (the
specs that argue for the flow above), a different audience (admin vs customer),
an archive or a version history, a scene so wide that beside the others it would
not be read. Then make the break unmistakable: the gap between bands must read as
"below", never as "next". Units are adaptive (proportional to the touching
frames), so judge the RENDERED gap: between rows of phone or laptop frames that
is `{ "space": 4 }`; after a band of tall spec frames `{ "space": 2 }`-`3` already
reads as a chapter break. Inside a band, `{ "space": 2 }`-`{ "space": 3 }`
separates clusters (a variant run, a scene that ends one thought and starts
another); plain adjacency joins.

Two boards are multi-band BY DESIGN and set their own gaps: the feature-story
board (instructions/shape.md - thinking, structure, answer, three bands) and the
`archive` board (instructions/iterate.md - one band per version). Everything else
starts as one band.

```json
"layout": { "rows": [["onboarding", "checkout", "account"], { "space": 4 }, ["checkout-specs"]] }
```

`columns` are for the rarer case where things must share a left edge (versions of
one flow stacked as a timeline, a parked archive under a hero) - never as a way to
fit more on screen.

## Composing the canvas: `layout`

Compose a board deliberately - whitespace, lanes, alignment - with a `layout`
recipe. One grammar: a scope is `"rows"` OR `"columns"` of lanes; a lane is an
ordered list of atoms and `{ "space": n }` tokens.

```json
{ "version": 1, "name": "showcase", "auto": false,
  "layout": {
    "columns": [
      ["hero", { "space": 2 }, "archive"],
      { "space": 4 },
      ["variants"]
    ],
    "scenes": {
      "hero": { "rows": [["overview", "detail", "proof", { "space": 3 }, "directions"]] }
    }
  },
  "nodes": [ { "frame": "hero/overview" }, { "frame": "hero/detail" } ] }
```

- **Board scope** (`layout.rows` / `layout.columns`): atoms are scene names.
  `rows` lanes stack top-to-bottom, scenes in a lane flow left-to-right.
  `columns` lanes sit left-to-right, scenes in a lane stack top-to-bottom and
  share a left edge - use columns when things must align vertically (a parked
  archive under a hero, a variants cluster off to the right).
- **Scene scope** (`layout.scenes.<scene>`): the same grammar, atoms are frame
  basenames within that scene; a variant-group name (its directory name) is ONE
  atom - the run stays together. Example above: three frames, a 3-unit gap, then
  the variant run.
- `{ "space": n }` = n gap units at that boundary; a unit is the adaptive gutter
  (proportional to the touching frames), so spacing holds across phone and
  monitor frames and through resizes. Plain adjacency = 1 unit.
- **Isolate variant runs.** When a variant group shares a scene with regular
  flow frames, put `{ "space": 2 }` or `{ "space": 3 }` before (and after, if
  frames follow) the group's atom in that scene's recipe - explorations should
  read as their own cluster, not blend into the flow:
  `"scenes": { "checkout": { "rows": [["cart", "payment", { "space": 3 }, "directions"]] } }`
- Tidy, device switches, and frame resizes re-apply the recipe. A frame the human
  drags makes the board `arranged`: its layout is theirs, automatic tidies leave it,
  and Tidy (`U`) hands it back. Scenes/frames not listed append after, in default
  order. Unknown names warn and skip - check the name against the sidebar.
- Legacy `"sceneRows": [["landing","docs"]]` still works (= a plain `rows`
  layout); prefer `layout` for anything new.

## Publishing

Boards are the unit of publishing: `design/publish.json` names each shipped board
with `read` or `comment` rights (`marver build` fails without it - default-closed;
`--boards <name>` overrides ad hoc). Every frame a published flow data-gotos must
be ON a published board - unlisted frames are excluded from the bundle at build
time. Deploying the built canvas - gate password, the collaboration volume,
accounts and invites - is its own phase: **instructions/publish.md**.

When you add a board to `publish.json`, write the `type` its board type suggests - `slides` for a
deck, `refs` for a context board, `doc` for a project (`marver build` notes any row that names none).
A board's status, reason and capability never ship - unless the row says `"showStatus": true`, and
then only a status drawn from publishable evidence (`audience: publishable` under `context/`; a scene
brief counts unless it says otherwise), never Blocked, never a reason.

The published gate page shows the app's identity - the same as the canvas wears in the
Mac app (instructions/configure.md, step 6): config `name`, else `share.name`, else the
host package name; config `logo`, else `share.logo`, else `design/logo.svg` (then
`public/`). If the app has no logo asset yet, create a simple `design/logo.svg`. It
counts only as a real file in the repo (never a symlink), at most 256 KB, whose bytes
are an SVG, a PNG or an ICO. Leave `share.branding` ON unless the human
explicitly asks to remove it: marver is free, the gate is already personalized to
the app, and the small "Powered by" line is how the tool spreads. Do not remove it
as part of "branding polish".
