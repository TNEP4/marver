# Files in comments

From 0.42, every place you write on a local canvas takes files as well as words: a new comment, a reply, an edit, a
Jam note while you record, the read-back's **Add a note…**, **Quick fix**, and an answer to your agent. A message can
be words, files or both.

Files work on **local canvases** in 0.42: `marver dev` in a browser on localhost, and the Mac app on a local canvas.
Published canvases take files from 0.43 (see [Published canvases](#published-canvases)).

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

**Limits:** 25 MB a file, 10 files a message, 2 GB a canvas. When a canvas holds 2 GB the + turns off with the
tooltip "This canvas's storage is full"; words still send.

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

Not yet - files reach published canvases with marver 0.43:

- `marver comments sync` keeps every message with files on this machine, and says so: "files reach published canvases
  with marver 0.43 - kept local". An edit after a kept one waits too ("an earlier change to this comment is kept
  local"), so the published copy never loses half a change. Once the canvas takes files, the next sync sends them.
- A published canvas built from a repo whose comments carry files shows those files as chips "Not on this canvas", and
  offers no +.

## In the Mac app

On a local canvas, paste and drop work as in the browser. **Download** saves the file only on a canvas you trust in the
app; on an untrusted canvas it does nothing in 0.42 (use the browser, or trust the canvas).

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
