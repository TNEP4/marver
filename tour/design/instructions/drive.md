<!-- marver:managed 4ecd6b3139995d745125c72f40a400545c87aa25695c5eef4d2c35390a3be558 - edit freely: init preserves your edits and stages upstream updates at design/.local/latest/ for you to merge. Delete this line to detach this file from updates entirely. -->
# Drive - move the canvas the person is looking at

Read this when you are asked to show, present, walk through or demo
something, to hide the UI, or to fix a view that looks broken. Every move
happens in the canvas they have open, with no click of theirs and no reload.

**Never change the canvas's address** - no new hash, no new tab, no reload.
Each one loads the canvas again, and the person sees a white flash.

```sh
npx marver drive state                 # where they are, what is on screen
npx marver drive play deck/01-cover    # play at a frame, from anywhere
npx marver drive go 6                  # slide 6 (next, back, exit)
npx marver drive spotlight "price"     # dim all but one element (--off)
npx marver drive ui --hide all         # the frame alone, until --show all
npx marver drive reset                 # put a stuck view right
```

`npx marver drive` alone lists the rest. Each command prints one line once
the person can see the result, or what stopped it and the next command to run.

For "here it is", `npx marver show <frame>` is enough. `drive` is for a talk,
a demo and a rescue.

In the Mac app, `drive` refuses while the person has another tab in front
(`not-here`): ask them to come back, or `npx marver show` the place first - that
brings the tab forward.

## Speak only once it is on screen

- Speak after the answer says ok. "Not visible" means the canvas is in the
  background: say so, and wait for them to bring it forward.
- **The person wins.** Their press, key or scroll stops a command
  (`interrupted`). Let them look. Move again after 20 quiet seconds, or when
  they ask - `state` says how long ago they moved (`hand`).
- **The UI they bring back stays.** Once the person shows what you hid - Esc,
  H, the toolbar, leaving play - do not hide it again for the rest of the
  presentation, after 20 quiet seconds too, unless they ask you to. The same for
  a device they pick themselves: keep it.
- `held`: they have words not sent yet, or a capture is recording. Nothing
  moves until they are done. Ask, never work around it.
- After any refusal read `state` before you send another move.

Send what belongs together as one command, and a slide and its spotlight
appear together:

```sh
npx marver drive run '[{"do":"go","n":6},{"do":"spotlight","on":"price"}]'
```

## Present a deck

1. `ui --hide all`, then `play <first slide>`.
2. For each slide: `play <its frame>`, then speak. It works from any state and
   is safe to repeat. Use `go 6` when they say a number.
3. Point while you talk about a thing: `spotlight "price"`. It goes with the
   slide, or with `spotlight --off`.
4. A question the deck does not answer: make the slide (`06b-<name>.tsx`, on
   the board after slide 6), then `play` it. The other numbers do not move.
5. `exit`, and `ui --show all`. What you hid stays hidden until then, through
   `exit` and `open` - unless the person leaves play themselves, or presses Esc:
   then it stays shown until the end of the presentation.

A frame with `slide: true` plays as slides, with its number, on any board.

## Walk a board

`open <board>` to show it whole, then `open <scene>` or `open <scene/frame>`
for each stop. `zoom "Total" --frame checkout/cart` goes to one element, and
`pan --down 0.8` goes on by most of a screen. Two copies of a frame on one
board: the refusal lists their nodes - send one back.

## Demo a prototype

`play <scene/frame>` (`--device fill` shows it full window; once play is open,
the device in use stays from frame to frame), then `click "Buy"`, `type "Email" "a@b.co" --enter` and
`scroll "Pricing"`. `elements` lists what the frame shows, by the names these
take. The prototype's own code runs, as when a person clicks. `state` then
says which frame you are on.

## Draw while you talk

`npx marver draw` makes the change (instructions/draw.md), `drive` shows it:
`open <scene/drawing>` once, then draw in small steps. Each lands as you speak.

## Rescue a stuck person

"My sidebar is gone", "I can't get out of this": read `state` - what covers
the view (`over`: search, a review, the lightbox - or the tool they have on:
comment, target, inspect, laser), the mode, the UI. A hidden sidebar is `ui --show sidebar`.
For the rest, `reset`: it leaves play, search, reviews and every tool, shows
the UI, and fits the board. No reload, nothing lost. What it could not put
right is in its answer: a locked board, words not sent, a canvas that stopped.

## Name what you will point at

An element is found by its `data-part`, then its `data-testid`, its label, and
last the words it shows. Words change and repeat. Give the things you will
talk about a name of their own, in the frame file:

```tsx
<p data-part="price">$9 a month</p>
```
