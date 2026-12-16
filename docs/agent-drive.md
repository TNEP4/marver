# Agent drive

Your agent can move the canvas you are looking at: present a deck, walk you
through a board, click through a prototype, point at the price while it talks
about it. Nothing to press, and nothing reloads. When a view is stuck, it can
put it right.

Ask in your own words: "walk me through this deck and point at the numbers",
"hide everything but the frame", "my sidebar is gone". The agent uses `npx
marver drive`; `design/instructions/drive.md` is its guide.

## What your agent can do

| You ask | It does |
|---|---|
| "Present this deck, full screen" | Hides the UI and plays the deck, slide by slide, speaking once each one is on your screen |
| "Go to slide 6", "back", "the last one" | Jumps there in one move, no flash |
| "Point at the price" | Dims everything but that element, until the slide changes |
| "Show me the onboarding board", "zoom into the total" | Opens a board, a frame, or one element of a frame |
| "Click through the sign-up" | Types in the prototype's fields, presses its buttons, scrolls its pages |
| "Answer that with a slide" | Writes the slide, puts it after the one you are on (6b) and shows it |
| "Hide the sidebar", "collapse the folders" | Each part of the UI, shown or hidden |
| "My canvas is broken", "I'm lost" | Leaves every mode and tool, brings the UI back, fits the board, with no reload |
| "Where am I?" | Reads the board, the slide, what is hidden and which tool is on |

Whiteboards, comments and boards keep their own commands (`draw`, `comments`,
`boards`); the agent makes the change with those, then shows it with `drive`.

**In the Mac app**, `drive` moves the canvas tab you have in front. When you are
in another tab it does not pull you back: it tells the agent to ask you. To bring
you to a place, the agent uses `npx marver show`, which does bring that tab
forward, then `drive` from there.

You always win. A click, a key or a scroll of yours stops what the agent was
doing. While you have words not sent, or a capture recording, it cannot move
anything. It drives dev canvases only, never a published one, and `drive`
never changes a file of yours.

## For a product that embeds the canvas

A page that shows a local canvas in an iframe can drive it with `postMessage`.
The owner allows its exact origin once, on their Mac, for every canvas:

```sh
npx marver drive allow http://localhost:7000          # move, read, point
npx marver drive allow http://localhost:7000 --hands  # click and type too
npx marver drive allow http://localhost:7000 --for 12h  # for a while: 30m, 12h, 7d (30 days at most)
npx marver drive disallow http://localhost:7000       # a no that stays, until allow --again
npx marver drive forget http://localhost:7000         # nothing on file for it, a no included
npx marver drive allowed                              # each one, and how long a grant for a while has left
```

A grant for a while ends by itself and leaves nothing behind: once it has
ended the page may do nothing, and a later `allow` needs no `--again`.

Load the iframe once and keep it. Never change its address to move the canvas.
Add `?view=<name>` before the `#` to give the page a name of its own for
`npx marver drive --page <name>`.

```html
<!doctype html>
<iframe id="canvas" src="http://localhost:4805/?view=room" style="width: 100%; height: 90vh; border: 0"></iframe>
<button onclick="point()">Slide 6, the price</button>
<pre id="log"></pre>
<script>
  const frame = document.getElementById('canvas'), origin = new URL(frame.src).origin
  const waiting = new Map()
  let ready = null, n = 0
  const post = (message) => frame.contentWindow.postMessage(message, origin)
  const log = (line) => { document.getElementById('log').textContent += line + '\n' }

  // ask until the canvas answers: it may still be loading - and again each time it loads
  let hello
  const greet = () => { clearInterval(hello); hello = setInterval(() => post({ marver: 'hello', v: 1 }), 250) }
  greet()
  frame.addEventListener('load', () => { ready = null; greet() })

  addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow || e.origin !== origin) return
    const m = e.data
    if (m.marver === 'ready') { clearInterval(hello); ready = m; log('ready: ' + m.state.board) }
    if (m.marver === 'refused') { clearInterval(hello); log('not allowed: npx marver drive allow ' + location.origin) }
    if (m.marver === 'hand') log('the person did something: ' + m.kind)   // stop talking, let them look
    if (m.marver === 'answer') { waiting.get(m.id)?.(m); waiting.delete(m.id) }
    // what this canvas sends beyond those: ready.events lists them
    if (m.marver === 'reloading') { ready = null; log('the canvas loads again') }
    if (m.marver === 'visibility') log(m.visible ? 'in sight again' : 'out of sight')
    if (m.marver === 'held') log(m.held ? 'held: ' + m.held : 'free to move')
    if (m.marver === 'ui') log('the person brought the UI back: keep it')
  })

  // an answer that never comes - the canvas loaded again meanwhile - is given up on
  const drive = (...steps) => new Promise((done) => {
    const id = `${Date.now()}-${++n}`
    waiting.set(id, done)
    setTimeout(() => { if (waiting.delete(id)) done({ ok: false, error: { code: 'timeout', message: 'no answer' } }) }, 15000)
    post({ marver: 'drive', v: 1, id, steps })
  })
  async function point() {
    const a = await drive({ do: 'go', n: 6 }, { do: 'spotlight', on: 'price' })
    if (a.ok && a.visible) log('on screen: say it'); else log(a.ok ? 'done, but not in sight' : a.error.message)
  }
</script>
```

### The messages

```ts
// to the canvas
{ marver: 'hello', v: 1 }
{ marver: 'drive', v: 1, id: string, steps: Step[],      // 1 to 12 steps, run in order
  if?: { page: string, place?: number, input?: number }, // refused when the canvas moved since you read its state
  motion?: 'none', timeout?: number,                     // ms, 12000 at most
  settle?: true }                                        // 0.48: answer once the slide is still (see below)
// from the canvas
{ marver: 'ready', v: 1, version: string, steps: string[], events: string[], hands: boolean, state: State,
  settle: true,                                          // 0.48: it reads `settle`
  sleeps: true }                                         // 0.48: hidden by your page, it sleeps (below)
{ marver: 'refused', v: 1, why: 'origin' }
{ marver: 'hand', v: 1, kind: 'press' | 'key' | 'wheel' | 'go' | 'esc', state: State }   // the person, 4 times a second at most
{ marver: 'reloading', v: 1 }                                  // about to load again: best effort
{ marver: 'visibility', v: 1, visible: boolean, state: State }  // what `visible` says, changed by itself
{ marver: 'held', v: 1, held: 'words' | 'capture' | null, state: State }
{ marver: 'ui', v: 1, by: 'person', state: State }             // the person brought back what you hid
{ marver: 'answer', v: 1, id, ok: true, done: number, ms: number, visible: boolean, state: State, edge?: true, elements?: Element[],
  warm?: boolean,                                              // a command of `prepare` alone
  settled?: boolean }                                          // `settle` asked: the slide is still (true), or still moved at the cap
{ marver: 'answer', v: 1, id, ok: false, done: number, ms: number, state?: State,
  error: { code: string, message: string, step?: number, options?: { name, nth?, node?, text? }[], input?: string } }
// 0.48: what the viewer sees
State.view: { w, h, top, height } | null       // what plays: its visible size, where it is scrolled to, its whole height (px); null on the canvas
                                               // - of what holds its content, the one `scroll` moves (see the steps)
Element: { name, nth?, by: 'part' | 'testid' | 'label' | 'figure' | 'words', role, text, onScreen,
  seen: 'full' | 'part' | 'out', box: { x, y, w, h } }   // all of it in view, some, none; px from the view's top left
```

A box inside a scroller the design scales or turns with a CSS transform is approximate: read `seen` before you trust it.

- `ok` comes once the last step is on screen. `visible: false` means the
  canvas is in the background, or something covers it (`state.over`): do not
  speak on it yet. `over` also names the tool the person has on: `comment`,
  `target`, `inspect` or `laser`.
- A failure stops the command there. `done` steps were applied, `step` (from
  0) failed, and `state` is how things stand. Nothing is undone. A slide that
  throws answers `failed`: the slide before it stays, or the canvas shows the
  error with a way to try again when there was none. Its own words stay on the
  canvas: they may hold what the person typed.
- A click that leads to another screen answers once that screen is shown.
- `settle: true` (0.48): a command with a move in it - `play`, `next`, `back`,
  `go`, anywhere among its steps (0.48.1: `[play, spotlight]` too) - answers,
  once all its steps are done, when the frame it leaves playing is still too:
  its view transition over, then its entrances (`data-animate`, a CSS or
  Web Animation that ends within 5 s), staggered ones whole. Then `settled:
  true` - speak over a still slide. `settled: false`: something still ran at the
  cap - 4 s, and never past the command's `timeout` (it answers 250 ms before
  it, never `timeout` because of this). A script's own motion (a spring, a
  canvas) and an endless animation are not seen. With `motion: 'none'` or
  reduced motion, entrances are finished at once: `settled: true`. Reads, moves
  on the canvas, a command that ends with nothing playing (`exit` after the
  move) and a page nobody sees carry no `settled`; nor does an older
  canvas, which drops the field - `ready.settle` says this one reads it. The
  person's input and a newer command still end the wait at once.
- Your page's rights are read again as a command runs: after a `disallow`, or
  `--hands` taken away, what it would still do is refused.
- Use a new `id` for each command. The same one sent again gets the same
  answer and runs nothing.
- One command runs at a time. A newer one ends the one before (`superseded`).
- No answer to `hello` at all: an older Marver, or a canvas that did not load.
- `ready.events` lists the messages this canvas sends. Test it -
  `ready.events?.includes('visibility')` - never the version.
- `hand` with `kind: 'esc'`: the person pressed Escape in play, or while you
  hid some of the UI. They want out: stop, and let them.
- `ui` comes when the person brings back what you hid - Esc, H, the toolbar,
  leaving play - or picks a device themselves (the device menu, a digit key);
  never when your own command, `reset`, `marver show` or a lost grant does. For
  the rest of the presentation, do not hide it again, nor change their device,
  unless they ask. `state.device` says the device in use.
- **Hide it, keep it.** To take the canvas off your page for a while, set the
  iframe's `display: none` and keep it - never remove it or unload it. Hidden,
  the canvas sleeps as a tab in the background does: it draws nothing, says
  `visibility` `false`, and its answers say `visible: false`. Displayed again,
  it wakes as it was - no reload, the same place and camera - and says
  `visibility` `true`. `ready.sleeps` says the canvas does this (0.48); an older
  one keeps counting itself visible while hidden. An iframe merely scrolled out
  of view is still shown.
- `visibility` and `held` come when what an answer would say changes by itself:
  the tab in front again, a search closed, the person's words sent. Wait for
  `visible: true` and `held: null` instead of reading `state` again and again.
  What your own command changes, its answer says.

### When the canvas loads again

Vite may load the page again (after it optimises a dependency), and so may the
person. The canvas says `reloading` first when it can; a reload by hand says
nothing. Either way:

- An answer still to come never comes: give up on it after a while. Ids do not
  survive a reload.
- Send `hello` again on the iframe's `load` event, until `ready`.
- Read `state` before you send a move again: the canvas may be somewhere else.

### The steps

| Step | Does |
|---|---|
| `{do:"open", board?, scene?, frame?, node?}` | Goes to a place on the canvas |
| `{do:"zoom", to:"all" \| "selection" \| 0.1-4}`, `{do:"zoom", on, frame? \| node?}` | The camera, on a place or on one element |
| `{do:"pan", x?, y?}` | The camera, in views |
| `{do:"play", frame?, board?, as?, device?, theme?}` | Plays at a frame, from anywhere; `as` is `slides`, `prototype` or `focus`. A slide (`slide: true`) plays as slides without it. `device: "fill"` is the full window ("show it full window"), else a viewport's name. Without `device`, play already open keeps the device in use; from the canvas, the frame's own |
| `{do:"next"}`, `{do:"back"}`, `{do:"go", n \| label \| frame}`, `{do:"exit"}` | Moves in what plays, or leaves it. With `settle: true` on the command, one with `play`, `next`, `back` or `go` among its steps answers once the slide it leaves playing is still (`settled`) |
| `{do:"prepare", frame}` | Loads a frame ahead; nothing moves. Alone in its command, it answers once the frame is loaded, with `warm: true` - or at once with `warm: false` when it cannot be (an unknown frame, a canvas not up yet, another frame loading) |
| `{do:"scroll", to, align?}`, `{do:"scroll", by, in?}` | To an element, `"top"` or `"bottom"`, or by screens. `align` (0.48): `"center"` (the default) puts it in the middle, `"nearest"` makes the smallest move that shows all of it - none when it already shows - and `"top"` puts its top at the top; a part taller than the view always gets its top at the top. `by` is in screens: 0.25 is a quarter screen down, -1 a screen up, from -3 to 3 - never a percent. It moves what holds the content: the page, else the scroller a person would use - or, in an app whose page stands still (`html, body, #root { height: 100%; overflow: hidden }`), the box that hides the rest. A scroll that can move nothing toward what was asked fails, and says why; already at that end, it answers `edge: true` |
| `{do:"click", on}`, `{do:"type", on, text, enter?}` | Needs `--hands` |
| `{do:"spotlight", on, frame? \| node?}`, `{do:"spotlight", off:true}` | Dims everything but one element |
| `{do:"ui", all?, sidebar?, toolbar?, pins?, notes?, folders?}` | Shows or hides, each `true` or `false`. What it hides stays hidden through `exit` and `open`, until `all:true`, `reset`, the person leaving play or pressing Esc, or your page losing its grant |
| `{do:"reset"}` | Puts a stuck view right, without a reload |
| `{do:"state"}`, `{do:"elements", frame? \| node?, find?}` | Reads, alone in their command |

`on` and `in` name an element: its `data-part`, then its `data-testid`, its
label, a picture's name, or the words it shows; `{name, nth}` picks one of
several, and `elements` gives each its `nth` when a name is shared. A picture
(an image, an SVG, a canvas, a video or a figure, 48 px or more both ways) is
named by its alt, aria-label, title or caption, else `figure 1`, `figure 2` ...
in page order. Names only: never a CSS selector.

### Over HTTP

A local process that can read the repo sends the same command to
`POST /__mv/api/drive`, with `x-mv-work: <token>` from `design/.local/dev.json`.
`page` picks the canvas when several are open, `"#<id>"` or a name;
`GET /__mv/api/drive/pages` lists them.
