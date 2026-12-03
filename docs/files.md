# Files in comments

Every place you write takes files as well as words: a new comment, a reply, an edit, a Jam note while you record, the
read-back's **Add a note…**, **Quick fix**, and an answer to your agent. A message can be words, files or both.

Local canvases (`marver dev`, and the Mac app on a local canvas) take files from 0.42. **Published canvases take them
from 0.43**: everyone with comment rights on a board can attach, and everyone who can read the board sees them (see
[Published canvases](#published-canvases)).

## Attach

- **Paste** an image or a file into the field (`⌘V`).
- **Drop** files on the comment card or the panel you are writing in. A blue veil says "Drop to attach" (teal on a
  Jam note while a capture records). A file dropped anywhere else on the canvas does nothing: it never opens in the
  tab, and never lands in a drawing by mistake. A drawing you are editing still takes its own image drop.
- **+** at the top left of the field opens the file picker. Its tooltip names `⌘⇧A`, which works while the field has
  the focus; in Chrome the browser takes `⌘⇧A` first, so use the + there.

Each file shows as a chip above your words while it uploads. **Send waits until every file is stored.** A chip that
failed has a red outline: click it to try again. A chip that cannot be sent says why and is never sent - your words
still are:

| The chip says | Why |
|---|---|
| Over 25 MB | a file is larger than 25 MB |
| Over 10 files | a message takes 10 files at most |
| Can't attach | the type is not one of the list below, or an image is over 12,000 px a side or 50 megapixels |

`Backspace` in an empty field removes the last chip; `×` removes any one. A draft keeps its chips with its words,
across a reload.

## What you can attach

| Kind | Files | Shown |
|---|---|---|
| Images | PNG, JPEG, GIF, WebP | in the message, and full size in the viewer |
| PDF | `.pdf` | a chip - Download |
| Archives and office files | `.zip .docx .xlsx .pptx .key .sketch` | a chip - Download |
| Video | MP4, MOV | a chip - Download |
| Text | `.md .txt .csv .json .ts .tsx .js .jsx .css .html .svg` | a chip - Download (stored as plain text: an HTML or SVG file is never shown as a page) |

The type is read from the file's bytes, not its name. Anything else - an app, an installer, an unknown binary - is
refused "Can't attach".

**Limits:**

| | Local canvas | Published canvas |
|---|---|---|
| A file | 25 MB | 10 MB |
| A message | 10 files | 10 files |
| Each person | - | 250 MB and 500 files (the owner: up to the canvas's limit) |
| The canvas | 2 GB | 1 GB and 5,000 files, and the room left on its disk |

When a canvas is full the + turns off with the tooltip "This canvas's storage is full"; when your own share of a
published canvas is used up it says "You have used your space on this canvas". Words still send.

## Sent files

Words come first, then files. One image shows up to the card's width; two to four share a grid ("+N" on the fourth
tile). Click an image to open the viewer: `←` `→` step through the message's images, `Esc` closes. Other files are
chips: hover one and **⋯** opens Download and Copy (an image also has Open). A PDF downloads; there is no PDF preview
yet.

To change a message's files, **Edit** it: its files are chips you can remove or add to, and Send becomes Save. A
message whose files changed reads "edited", as one whose words changed does.

## Where files live

On this machine, in `design/.local/files/<board>/` - one file per attachment, named by its content's hash, with a small
`.json` beside it (type, size, picture size). `design/.local` is gitignored: files are never committed, never part of
`marver build`, and never in search.

So **a clone of the repo has the comments but not their files**: on another machine those chips read "Not on this
machine". Deleting a message takes its files out of the conversation; the stored file stays in `design/.local/files`
until you clean that folder (0.42 removes nothing on its own).

## Published canvases

From 0.43 a published canvas (`marver serve` with `MARVER_DATA_DIR`) stores files on its data volume, in
`$MARVER_DATA_DIR/files/<board>/`.

- **Who attaches:** anyone signed in with comment rights on the board. A reader with view rights sees the files and
  gets no +.
- **Who sees a file:** whoever may read the board's comments, and only while a message on that board names it. Delete
  the message and the file stops being served at once; it is removed from the volume 7 days later.
- **Only your own files:** a message can name a file only if you uploaded it, or if a message on that board already
  shows it. Knowing a file's id is not enough.
- **Before a message goes,** the page checks that each attached file is still on the canvas. One that is not reads
  "Upload again" and the message waits, words and other files kept.
- Uploads show a progress ring. A file uploaded into a draft you never send is removed after 7 days; opening the draft
  again keeps its files.
- **Sync carries files both ways.** `marver comments sync` sends a message's files before the message, and brings
  others' files down to `design/.local/files` (each one checked against what its message says - type, size, picture
  size and content hash - before it is kept). Files of comments the build already carried (a canvas built from a repo
  whose comments have files) are sent on the next sync, on read-only boards too. What a canvas cannot take stays on
  this machine, said by `comments sync`: a file over 10 MB ("a file is larger than this canvas takes"), a file the
  canvas refused ("a file was refused by this canvas - kept local"), a file this machine does not have ("a file of this
  comment is not on this machine - kept local").
- A canvas older than 0.43 takes no files: sync keeps such messages here, and its pages show them as chips "Not on this
  canvas".
- The old all-scenes threads (canvases published before 0.25) take no files.

## In the Mac app

On a local canvas, paste and drop work as in the browser. **Download** saves the file only on a canvas you trust in the
app; on an untrusted canvas it does nothing (use the browser, or trust the canvas).

On a shared canvas, Download needs **Marver for Mac 1.4.0** or later, which saves a file only when you click Download
on that canvas's own page. In older versions Download is hidden there; Copy works.

## Your agent

Live Jam hands your agent each file with its path on disk, checked first: files you attached ("open each"), and other
people's as context only. From the command line:

```bash
npx marver comments reply <thread> --file shot.png --file notes.md      # files alone, or with --body "…"
npx marver comments list --json                                          # each message's files, with path
```

`comments reply --file` (repeat it, 10 at most) runs each file through the same checks as the canvas - size, type,
picture size - and stores it before anything is written: a refused file stops the command with its reason ("shot.exe:
Can't attach") and no reply is written. `--file` belongs to `reply` only.

`comments list` names a message's files after its words, `[2 files: hero.png, notes.md]`. `--json` adds `files` to each
message, every file with its `path` (`design/.local/files/<board>/<id>.<ext>`), or `path: null` when the file is not on
this machine or no longer matches.
