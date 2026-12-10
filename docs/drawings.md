# Drawings

A drawing is a frame you sketch in, on the board, with the agent at the same time. It is a plain
`.excalidraw` file in your repo - the same file excalidraw.com and the VS Code extension open.

```
design/scenes/<scene>/<name>.excalidraw
```

## Make one

- **W** on the canvas drops a new drawing (960 × 640) at the pointer and opens it with the pen in hand. It goes in
  the scene of the nearest frame (else `sketches`), named `sketch-01`, `sketch-02`, …
- `npx marver draw new <board> [--scene s] [--name n] [--title t] [--size 960x640]` makes one and pins it.
- Any `.excalidraw` file you add under `design/scenes/` is a drawing frame. Pin it like any frame.

## Draw

- One click selects a drawing like any frame (blue). **Double-click** it (or select it and press **Enter**, or
  **F** to fit it first) to draw in place: the frame, the sidebar, the Marver mark and the tab's icon turn the
  drawing's purple, as interact mode turns them magenta.
- The bar above the frame holds the tools - lock, hand, select, rectangle, diamond, ellipse, arrow, line, draw,
  text - and **⋯** for the rest (eraser, image, frame, web embed, laser pointer - Excalidraw's wand, which turns on
  the canvas's own laser), export (PNG, PDF) and **Dark
  mode / Light mode**, then **Copy path** and **Copy as image** at its right end. Excalidraw's own letters work
  (V, H, R, D, O, A, L, P, T, E…): inside a drawing **D** is the diamond, so the theme is **⌥⇧D** - Excalidraw's
  own key for it. On the canvas, `d` still turns the theme. The shell keeps **C**, **⇧C** and **⇧T** (comments,
  pins, comment outlines) inside a drawing; Jam's letters and **T** (the Target) wait until you leave it, except
  **T** turning a Target that is on off. **K** (Excalidraw's own laser key) turns on the canvas's laser - one laser,
  the same red trail as `L` everywhere else (inside a drawing **L** is the line tool); `L` or `Esc` turns it off. In a
  drawing opened in play, **K** does the same; in a view-only one, **L** too.
- The panel on the frame's left shows what the selection - or the tool in hand - can change: stroke, background,
  fill, width, style, sloppiness, edges, arrow type and heads, font, size, alignment, opacity, layers, actions. It
  stays up while you type in a shape or a text, and acts on the words you are typing. With several shapes
  selected, Align and Distribute come first.
- The colour picker has the drawing's own **Most used** colours, Excalidraw's palette, the current colour's five
  **Shades**, its hex and an eyedropper (Chrome, Edge and the Mac app). The font picker lists the fonts **in this
  drawing** first, each name in its own face.
- The frame has its own view: zoom, fit and zoom to selection in its corner, the minimap while you pan. **Use this
  view for the frame** (in the zoom menu) makes it the view the frame rests at.
- Opened next to the sidebar, the board moves just enough for the panel to clear it.
- **Right-click** a selection for its menu, in the drawing's own design: **Comment**, Cut, Copy, Paste, Duplicate,
  **Copy selection as image** (3x), Copy as SVG, Copy as text, Copy and Paste styles, Group, Unbind text, Wrap in
  drawing frame, Link, the four layer moves, Flip, Lock and Delete - each with its shortcut. Right-click the paper for
  **Comment here**, Paste, Select all, Copy as image, Zoom to fit and Copy path. The arrows walk any drawing menu,
  Enter runs a row, Esc closes it.
- The right-click **Paste** pastes where you right-clicked: in a browser it asks once; in the Mac app (1.3.0 and later)
  a canvas on this Mac reads the clipboard without asking. An older app grants a canvas no clipboard read: it says to
  press ⌘V in the drawing.
- **Esc** (or a click outside) leaves drawing mode. Everything is saved as you go - there is no save button.

## Comment

A comment goes on **one element** - a shape, an arrow, a line, a stroke, a text, an image - or on a point of the
paper.

- Press **C** (inside a drawing too) or the comment button, then hover: the element under the pointer is outlined
  and named (`rectangle · "Account sweep"`). Click it, or the paper, and write. **Comment** in the right-click does
  the same for what you right-clicked.
- The pin sits where you clicked and **follows its element** when anyone moves, resizes or rotates it - you, the
  agent, a reviewer's view - and follows the paper as the drawing pans and zooms.
- An element out of the drawing's own view parks its pin in the frame's pin column (click it to bring the element
  into view); an element that is deleted parks it as gone, and an undo brings it back. A cut and paste makes a new
  element: its comment parks.
- Opening a thread from anywhere - the sidebar, search, a mail's link, a Marver question - brings its element into
  view and outlines it.
- In drawing mode the tool you had waits while you pick; **Esc** closes the comment first, then leaves the drawing.
- Comments work the same in play, and on a published canvas for the people invited to comment.
- **@marver** in a thread on an element starts Marver on that element, the usual way - or ask your coding agent to go
  through the comments (`npx marver comments list --open` names each drawing comment's element). The elements Marver
  works on shimmer in blue while it works; you can keep drawing elsewhere.

## Target

The Target (**T**, from the toolbar or the canvas - inside a drawing being edited T is Excalidraw's text tool) works on
a drawing's elements, not on the drawing as one picture:

- **Hover:** the shape, arrow, line, text or stroke under the black crosshair is outlined in its own hue and named in
  the drawing's words, with the point in the drawing's coordinates: `rectangle · “Login” · 430, 330`. A shape's label
  counts as its shape. Empty paper reads `paper · 640, 300`.
- **Click:** copies its address for your agent -
  `[checkout ▸ sketches]  checkout-flow.excalidraw · rectangle "Login" (el rect-login) · 430, 330`. The element id goes
  straight into `npx marver draw set|move|rm`. The card says "Address copied".
- **Inspect (⌥T)** outlines every element in its kind's hue - shapes, arrows and lines, text and strokes read apart -
  and still names the one under the pointer.
- While the Target is on, a drawing being edited pauses its tool, as for a comment: a Target click never draws, and
  the tool comes back when the Target goes off.
- A drawing opened in play (P) works the same.

## The laser

The laser on a drawing is the canvas's own (0.40) - one laser, the same red trail over a drawing, a screen, a slide
or the empty canvas, gone about a second after the pointer stops:

- **At rest, in play, published:** `L` (or the wand in the toolbar). A stroke never draws in the drawing or
  selects an element.
- **While you draw in it:** `L` is Excalidraw's line, so **K** (Excalidraw's own laser key) or the laser pointer in
  the bar's **⋯** turns it on; `L` or `Esc` turns it off.
- Outside a Jam capture a stroke records nothing.

## In a Jam capture

A drawing is no longer one picture to a capture (0.40): what you point at in it is an **element**, as a pick on a
screen is its source line.

- A Target pick, a click or a pause over a drawing names the element under it - its id, type, label and the
  drawing's revision - or the paper with its point. The read-back says `(pick 3) rectangle "Login" (rect-login) ·
  sketches/checkout-flow`.
- A laser stroke over a drawing records the elements it circled or crossed by id, its path in the drawing's own
  coordinates, and a picture: the drawing's own export with the stroke and
  numbered marks on it - the stroke is never added to the drawing or its file.
- In a drawing opened in play, captures record the same, as play.
- While a capture records, its own letters reach it from inside a drawing you are drawing in - `E` sends, `⇧E`
  reviews, `N` note, `I` picture, `T`, `L` - and Excalidraw's `E` (eraser) and `I` (eyedropper) wait until it ends.
  The always-on Jam letters (`S`, `J`, `Q`, `V`) are never taken there, so Excalidraw's `V` (select), `Q` (lock) and
  `S` (stroke) work while Jam is on.

The agent changes the element it was given by its id - and a shape's words by its bound text element, which the
capture names too (`labelId`): renaming a box is setting its label, not the box. How it edits depends on whether its
run can reach the canvas:

- **Your own session** (a Jam session, or chat): `npx marver draw set|move|rm <id>`, then `npx marver shot` to look.
- **A Codex run** spawned by the canvas: the same - its reviewer lets the commands through.
- **A Claude Code run** spawned by the canvas: its sandbox has no network and keeps it out of `design/.local`, so
  neither `draw` nor `shot` works there. It edits the `.excalidraw` file directly - the canvas merges the edit, the
  element ids kept - and looks at the result through the look tool Marver gives it (0.46).

(See [jam-session.md](jam-session.md#the-laser-in-a-capture).)

## Export

- **Export as PNG** and **Copy as image** give the drawing at 3x - sharp on a retina screen, in a slide or a doc.
- **Export as PDF** prints the drawing as vectors and real text, its fonts embedded: sharp at any zoom, and a
  few dozen KB. The canvas's own Chrome prints it (as for `marver shot`); a published canvas, which has no server
  to print with, gives the 3x picture on a page.

## Play

Select a drawing and press **P**: it fills the tab on its own paper - in the Mac app the strip behind the tabs
too. The left panel holds its name (its menu: export, copy, theme, Hide all UI) and its properties, the tools sit
top right, the view bottom right. **⌘\\** and **⌘/** collapse the panel and the tools; **H** hides all the UI and
brings it back (the pins stay - **⇧C** hides them); **⌥⇧D** (or **Dark mode / Light mode** in the ⋯) turns the theme.
The comment button sits in the tool bar (beside **×** on a published drawing). **Esc** closes an open comment first,
then goes back to the canvas.

## The agent draws with you

The agent edits the same file while you draw. Its changes appear live - no reload, nothing you are doing is
interrupted, and **⌘Z** undoes only your own changes.

```
npx marver draw describe <scene/name> [--since <rev>]       # the drawing as text: ids, labels, boxes, arrows, who
npx marver draw add <scene/name> --elements f.json [--at x,y]
npx marver draw set <scene/name> <id> key=value…
npx marver draw move <scene/name> <ids…> --by dx,dy
npx marver draw rm <scene/name> <ids…>
npx marver shot <scene/name>                                 # look at it
npx marver comments new <scene/name> --element <id> --body "…"   # a note on an element (or --paper x,y)
npx marver comments move <thread> --element <id>                  # re-pin a thread to an element
```

An element that holds an open comment is the comment's anchor: agents change it with `set` and `move` and keep its
id; `draw rm` names the threads an element it removes was holding, and `draw describe` marks the elements that have
open comments.

A text the agent adds without a width and height is sized from its words and its font size, and every text is
measured again in its own font when the drawing opens - an agent's label is never cut off.

An agent may also edit the file directly. Either way the dev server merges element by element:

- what you are drawing, dragging or typing in is never moved under you;
- if you and the agent change the same element, **you win**, and `draw describe` tells the agent which of its
  changes lost, so it can try again;
- what the agent deleted is gone; what you added meanwhile stays.

Every change is a revision, kept in `design/.local/draw/` (local, never published) - the base of every merge, and
the history a later release will let you scrub.

## Published

On a published canvas a drawing is view-only: pan and zoom inside it, open it in play, export it. The people you
invited to comment on the board comment on its elements and its paper, at rest and in play; their comments reach your
canvas through sync, and Marver's replies in their threads reach them (see [publish.md](publish.md)). The right-click
there keeps Comment, Copy selection as image and Copy as text. Who drew what stays on your machine.

## Limits in this release

- Excalidraw 0.18.1's tools: no sticky note, lasso, draw-to-shape, bucket fill or pen pressure setting.
- **History** shows in the ⋯, greyed: it arrives with a later release.
- A comment goes on one element, never a whole group.
- Pasted images are stored inside the drawing file for now.
- Mermaid to drawing (`draw add --mermaid`) is not available yet - the agent writes elements.
