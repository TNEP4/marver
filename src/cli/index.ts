#!/usr/bin/env node
import { cac } from 'cac'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { NAME } from './name.ts'

const [major, minor] = process.versions.node.split('.').map(Number)
if (major < 22 || (major === 22 && minor < 18)) {
  console.error(`${NAME} needs Node >= 22.18 (native TypeScript config loading). You have ${process.versions.node}.`)
  process.exit(1)
}

// design/config.ts loads through Node's native TS import; without "type" in the HOST's
// package.json Node prints MODULE_TYPELESS_PACKAGE_JSON advising the user to change
// THEIR package - wrong advice from a guest tool. Swallow that one code, keep the rest.
const emitWarning = process.emitWarning.bind(process)
process.emitWarning = ((warning: any, ...rest: any[]) => {
  const opt = rest[0]
  const code = (typeof opt === 'object' && opt ? opt.code : rest[1]) ?? (warning && typeof warning === 'object' ? (warning as any).code : undefined)
  if (code === 'MODULE_TYPELESS_PACKAGE_JSON') return
  emitWarning(warning, ...rest)
}) as typeof process.emitWarning

/** The real installed version - dist/cli.mjs lives one level under the package root. */
function version(): string {
  try {
    return JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'package.json'), 'utf8')).version
  } catch { return '0.0.0' }
}

/** The project root, REAL path. A root reached through a symlink (macOS's /var → /private/var,
 *  a linked projects folder) would be watched under the link while the OS reports events under
 *  the real path - and every frame add, brief edit and config change would go unseen. */
const resolve = (dir: string): string => { const p = resolvePath(dir); try { return realpathSync(p) } catch { return p } }

const cli = cac(NAME)

cli
  .command('init', 'Scaffold design/ in this repo')
  .option('--mode <mode>', 'studio | embedded', { default: 'studio' })
  .option('--no-demo', 'Skip the demo scene (the demo ships unless this flag is passed)')
  .option('--kind <kind>', "product | knowledge - the sidebar's typed folders (a fresh canvas: product when an app is detected)")
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .action(async (opts) => {
    if (opts.kind !== undefined && opts.kind !== 'product' && opts.kind !== 'knowledge') {
      console.error(`[${NAME}] --kind ${opts.kind}: use product or knowledge`)
      process.exit(1)
    }
    const { init } = await import('./init.ts')
    init(resolve(opts.root), { mode: opts.mode === 'embedded' ? 'embedded' : 'studio', demo: opts.demo !== false, kind: opts.kind })
  })

// One command, two names: `dev` reads naturally to developers, `canvas` to everyone
// else. Both start the full local canvas - hot reload, comments, Live Jam, working
// state - there is no reduced mode. cac has no alias API, so register both.
for (const [name, desc] of [
  ['dev', 'Start the local canvas (everything on: hot reload, comments, Live Jam)'],
  ['canvas', 'Start the local canvas - same as dev'],
] as const) {
  cli
    .command(name, desc)
    .option('--root <dir>', 'Host repo root', { default: '.' })
    .option('--port <port>', 'A port of its own (default: a free slot, localhost:4805-4824 - usually the same one next time; a port in that range takes exactly that slot)')
    .option('--recover [n]', 'Run on an address this canvas had before, where an unsent Jam capture waits: alone it lists them; with a number it starts on that one; --recover --port <p>: the port 0.26 used')
    .action(async (opts) => {
      const { dev, DevStartError, DevLockError } = await import('../server/dev.ts')
      let port: number | undefined
      if (opts.port !== undefined) {
        const n = Number(opts.port)
        if (Number.isInteger(n) && n > 0 && n < 65536) port = n
        else console.warn(`[${NAME}] ignoring invalid --port "${opts.port}"`)
      }
      // a canvas that ends on its own once it served (a file watcher failed) has closed everything by then: say why, exit 1
      const onFail = (err: InstanceType<typeof DevStartError>) => { console.error(`\n  ${err.message}\n`); process.exit(1) }
      // a start that fails has already given back everything it held (spec 28 A1.1); the process ends here
      try {
        if (opts.recover !== undefined && opts.recover !== false) await (await import('./recover.ts')).recoverCommand(resolve(opts.root), opts.recover, port, { onFail })
        else await dev(resolve(opts.root), { port, onFail })
      } catch (err) {
        if (!(err instanceof DevStartError)) throw err
        console.error(`\n  ${err.message}\n`)
        // an unforeseen failure keeps its stack; the named ones (a held lock, all slots taken, a port just taken) say enough
        if (!(err instanceof DevLockError) && /^the canvas could not start/.test(err.message) && err.cause instanceof Error && err.cause.stack) console.error(err.cause.stack)
        process.exit(1)
      }
    })
}

cli
  .command('ls', 'The canvases running on this Mac: slot, link, name, version, state, uptime, folder (no repo needed)')
  .option('--json', 'Machine-readable output (never a canvas\'s key)')
  .action(async (opts) => { (await import('./ls.ts')).lsCommand({ json: opts.json === true }) })

cli
  .command('app <action> [mode]', 'The Mac app\'s settings, for agents (no repo needed) · strip: print the tab strip setting · strip <always|hideUi|hover|never>: set it in ~/.marver/config.json, as Settings does, and wait for the running app (1.5.0 or later) to confirm')
  .action(async (action: string, mode: string | undefined) => {
    if (action !== 'strip') { console.error(`[${NAME}] app ${action}: the one action is strip`); process.exit(1) }
    process.exit(await (await import('./app.ts')).appStripCommand(mode))
  })

cli
  .command('build', 'Static export → design/.dist (what ships comes from design/publish.json - publishing is default-closed)')
  .option('--boards <names>', 'Publish only these boards (comma-separated); overrides the publish policy')
  .option('--all-boards', 'Publish every board - the loud override for the default-closed policy')
  .option('--embed-seeds', 'Copy comment history INTO the web root (identifying - every event carries its author\'s email)')
  .option('--no-textures', 'Skip compiling the glass textures the published frames rest under (needs Chrome; a CI without one skips on its own)')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .action(async (opts) => {
    const { buildSite } = await import('../server/build.ts')
    try {
      // cac yields `true` for a valueless/empty --boards; any presence of the flag
      // must reach buildSite so an empty filter fails CLOSED, never publishes all
      const boards = opts.boards === undefined ? undefined : typeof opts.boards === 'string' ? opts.boards : ''
      await buildSite(resolve(opts.root), boards, opts.allBoards === true, opts.embedSeeds === true, opts.textures !== false && !process.env.MARVER_NO_TEXTURES)
    } catch (err) {
      console.error(`[${NAME}] build failed: ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('serve', 'Serve design/.dist (set MARVER_PASSWORD to gate it)')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--port <port>', 'Port (default $PORT or 4199)')
  .action(async (opts) => {
    const { serve } = await import('../server/serve.ts')
    let port: number | undefined
    if (opts.port !== undefined) {
      const n = Number(opts.port)
      if (Number.isInteger(n) && n > 0 && n < 65536) port = n
    }
    serve(resolve(opts.root), port)
  })

cli
  .command('comments <action> [value]', 'Comment collaboration: connect <url> · sync · list · new <scene/frame> · reply <thread> [--file <path>] · move <thread> · resolve <thread> | --all · invite <email> · revoke <email>. Nothing here edits or deletes a message: people do their own on the canvas, and Marver\'s have no Edit or Delete - correct a wrong note in its thread')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--token <token>', 'connect: the canvas\'s MARVER_CLI_TOKEN (default $MARVER_CLI_TOKEN) - the identity-mode path')
  .option('--invite <token>', 'connect: claim this invite instead of signing in')
  .option('--canvas-password <password>', 'connect: the canvas gate password (default $MARVER_PASSWORD or prompt)')
  .option('--email <email>', 'connect: account email (skips the prompt)')
  .option('--password <password>', 'connect: account password (skips the prompt - mind your shell history)')
  .option('--name <name>', 'connect --invite: display name for the new account')
  .option('--open', 'list: only unresolved threads')
  .option('--json', 'list: machine-readable output')
  .option('--board <board>', 'list: scope to one board · new: the board to pin on (default: the one its link opens) · resolve --all: the threads on frames this board shows')
  .option('--body <text>', 'new / reply: the text')
  .option('--file <path>', 'reply: attach this file (repeat for more: 10 a reply, 25 MB each; images, PDF, ZIP and office files, MP4/MOV, text) - stored in design/.local/files on this machine; published canvases take files from 0.43', { type: [String] })
  .option('--on <text>', 'new / move: pin on the element showing these words')
  .option('--at <selector>', 'new / move: pin on the element this data-testid or CSS selector names (an element without words, like an icon)')
  .option('--element <id>', 'new / move: exact element id in a drawing (one of --on / --at / --element / --paper)')
  .option('--paper <x,y>', 'new / move: point on drawing paper')
  .option('--point <x,y>', 'new: a note on the board itself, no frame (with --board): x,y in board coordinates, or the Target\'s copied "[board] canvas (x, y)"')
  .option('--nth <n>', 'new / move: which of several matching elements (1 = the first)')
  .option('--viewport <name>', 'new / move: check the frame at this viewport (default: its own)')
  .option('--theme <name>', 'new / move: check the frame in this theme (default: light)')
  .option('--thread <id>', 'new: add the note to this open thread instead of pinning a new one')
  .option('--fyi', 'new: the note asks nothing (default: it asks - it comes first for the human)')
  .option('--ask', 'reply: the reply asks the human something')
  .option('--addressed-in <frame>', 'resolve: the variant frame that answered the feedback')
  .option('--all', 'resolve: every open thread in a scope - with --board, --folder, --scene, --frame or --canvas (ask the human first)')
  .option('--folder <folder>', 'resolve --all: the threads on every board in this folder, sub-folders included')
  .option('--scene <scene>', 'resolve --all: the threads on this scene\'s frames')
  .option('--frame <frame>', 'resolve --all: the threads on this one frame (scene/frame)')
  .option('--canvas', 'resolve --all: every open thread on the canvas')
  .option('--dry-run', 'resolve --all: count what it would resolve, write nothing')
  .option('--undo <op>', 'resolve: undo a resolve --all by the op id it printed')
  .action(async (action: string, value: string | undefined, opts) => {
    const { commentsCommand } = await import('./comments.ts')
    try {
      // Element ids are opaque: cac's numeric conversion must not turn 001 into 1.
      if (opts.element !== undefined && !Array.isArray(opts.element)) {
        const at = process.argv.indexOf('--element')
        opts.element = at >= 0 ? process.argv[at + 1] : process.argv.find((s) => s.startsWith('--element='))?.slice(10) ?? opts.element
      }
      // a board is a slug: the parser makes `--board 001` the number 1 - read it back as typed (twice is refused later)
      if (opts.board !== undefined && !Array.isArray(opts.board)) {
        const at = process.argv.indexOf('--board')
        opts.board = at >= 0 ? process.argv[at + 1] : process.argv.find((s) => s.startsWith('--board='))?.slice(8) ?? opts.board
      }
      // file paths as typed: the parser makes `--file 001` the number 1, a bare `--file` true, and an absent one
      // [undefined] - read them back from the arguments, and no --file is no files
      {
        const argv = process.argv, paths: string[] = []
        for (let i = 0; i < argv.length; i++) {
          if (argv[i] === '--') break
          if (argv[i] === '--file') paths.push(i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[i + 1] : '')
          else if (argv[i].startsWith('--file=')) paths.push(argv[i].slice(7))
        }
        if (paths.length) opts.file = paths
        else delete opts.file
      }
      await commentsCommand(resolve(opts.root), action, value, opts)
    }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('share <action> [value]', 'Sharing roster (owner): add <who> · remove <who> · block/unblock <email> · general <mode> · list · requests · explain <who> · who')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--role <role>', 'add / requests --approve: view (default) or comment')
  .option('--expires <iso>', 'add: expiry timestamp, e.g. 2026-12-31T00:00:00Z')
  .option('--approve <email>', 'requests: approve this pending request (canvas-wide in v1)')
  .option('--decline <email>', 'requests: decline this pending request (silent to the asker)')
  .option('--json', 'list: machine-readable output')
  .action(async (action: string, value: string | undefined, opts) => {
    const { shareCommand } = await import('./share.ts')
    try { await shareCommand(resolve(opts.root), action, value, opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('work <action> [...frames]', 'Working state on the canvas: start <scene/frame ...> · done <scene/frame ...> | --all · list')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--ttl <minutes>', 'start: minutes before the glow self-expires (default 10, max 30)')
  .option('--all', 'done: clear every working frame')
  .action(async (action: string, frames: string[], opts) => {
    const { workCommand } = await import('./work.ts')
    try { await workCommand(resolve(opts.root), action, frames ?? [], opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('jam <action> [...args]', 'Live Jam from your coding-agent session: next · say <handle> <words> · progress <handle> · done <handle> --file <f> · release <handle> · status · mute (hook, listen and permit are run by the tools themselves)')
  .option('--root <dir>', 'Host repo root (default: the repo above this folder)')
  .option('--as <connection>', 'the connection Marver Jam named (Cursor)')
  .option('--file <file>', 'done: the final message (the marver-reply blocks)')
  .option('--json', 'print the answer as JSON')
  .action(async (action: string, args: string[], opts) => {
    const jam = await import('./jam.ts')
    // the tools' own entry points: they never fail their host, and say nothing on stdout but their answer
    if (action === 'hook') return jam.hookCommand(args[0] ?? '', args[1] ?? '', opts.root)
    if (action === 'listen') return jam.listenCommand(opts.root)
    if (action === 'permit') return (await import('../server/jam/permit.ts')).permitCommand()
    try {
      const root = opts.root ? resolve(opts.root) : jam.marverRoot(process.cwd())
      if (!root) throw new Error('not inside a repo with a design/ folder')
      await jam.jamCommand(root, action, args ?? [], opts)
    } catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('link [...targets]', 'The canvas link that lands on frames (needs `dev` running): link <scene/frame | scene ...> - their board, in canvas mode, selected and fitted; a bare name is a scene, never a board (a whole board: its scenes with --board <board>). A marver:// link when the Mac app has this canvas open, else localhost')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--board <board>', 'The board to open (default: the first board that shows them all, else one link per board)')
  .option('--web', 'The localhost link even when the Mac app has this canvas open')
  .action(async (targets: string[], opts) => {
    const { linkCommand } = await import('./link.ts')
    try { await linkCommand(resolve(opts.root), targets ?? [], opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('search [...words]', 'Find a folder, board, scene, frame, sticky note or comment thread by what it is - the canvas\'s own search, built from the files (no dev server needed): its id, title, where it is, its file and a link. Every word must match; ranked like the ⌘K search')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--kind <kinds>', 'Only these kinds, comma-separated: folder, board, scene, frame, note, comment')
  .option('--archive', 'Include archived things in the results')
  .option('--limit <n>', 'Results per kind (default 8, at most 50)')
  .option('--json', 'The results as JSON ({ query, coverage, results, partial, archived })')
  .action(async (words: string[], opts) => {
    const { searchCommand } = await import('./search.ts')
    try { await searchCommand(resolve(opts.root), words ?? [], opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('show [...targets]', 'Show the human a place - only when they ask to be shown (needs `dev` running): show <scene/frame | scene ... | board> - a bare name is a frame or scene first, else a board, fitted whole; every open tab of this canvas goes there, selected and fitted (a tab holding unsent words shows a notice instead); then the link')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--board <board>', 'The board to show them on (default: the first board that shows them all)')
  .option('--thread <id>', 'A comment thread to open there too: its id from `comments list`, with its frame or board still named (show <scene/frame> --thread <id>); it opens only on its own board, so pass --board when the frame sits on more than one')
  .option('--web', 'Print the localhost link even when the Mac app has this canvas open')
  .action(async (targets: string[], opts) => {
    const { showCommand } = await import('./show.ts')
    try { await showCommand(resolve(opts.root), targets ?? [], opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('drive [action] [...args]', 'Run the canvas the person has open (needs `dev` running): open, play, go to a slide, point, zoom, scroll, click, hide the UI, reset a stuck view - `drive` alone lists it all. The answer comes once they can see it')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--page <page>', 'Which open page, by its label or #id (default: the one in sight)')
  .option('--json', 'The whole answer as JSON')
  .allowUnknownOptions()
  .action(async (_action: string | undefined, _args: string[], opts) => {
    const { driveCommand } = await import('./drive.ts')
    // the words as typed: this parser makes numbers of names ("001") and drops what `drive` refuses by name
    try { process.exitCode = await driveCommand(resolve(opts.root), process.argv.slice(process.argv.indexOf('drive') + 1)) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('boards [action] [...args]', 'The sidebar as files: every folder and board in reading order, with types and statuses, and the frames on no board · new <name>: a board in its type\'s starting layout · pin <board> <scene/frame ...>: put frames on a board · place <board> <scene/frame> --after|--before <scene/frame>: put a frame next to another, making room · place|pin ... --at x,y: at a canvas point (a Target copy) · free <board> [scene]: frames --at held go back to the board\'s layout · unpin <board> <scene/frame | scene ...>: take frames off a board (never their files) · archive <board> <scene ...>: move whole scenes from a live board to their archive board · check <board> [--shot] [--run <handle>]: the board\'s layout as your session sees it - its state, rev and findings · tidy <board> --base <rev> --why "...": tidy it once, guarded (tidy --undo <board> puts it back)')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--json', 'The tree as JSON ({ tree, boards, landing, unplaced, registry })')
  .option('--type <type>', 'new: start | feature | surface | project | feedback | context | deck | archive (default: the folder\'s)')
  .option('--folder <folder>', 'new: the folder it sits in')
  .option('--title <title>', 'new: what humans see')
  .option('--description <sentence>', 'new: what agents read')
  .option('--capability <slug>', 'new: the capability it shows, when not its own name')
  .option('--after <frame>', 'place: right after this frame, in its row')
  .option('--before <frame>', 'place: right before this frame, in its row')
  .option('--at <x,y>', 'place, pin: the node\'s top-left at this canvas point (world px, as a Target click on the empty canvas copies it); several frames go left to right from it')
  .option('--run <handle>', 'place, pin: a Live Jam run\'s new frame - given to that run first (r-xxxxxxxx.N); unpin, archive: asked as that run')
  .option('--as <conn>', 'place --run, pin --run, unpin --run, archive --run, check, tidy: the session connection to speak for (as `jam` does)')
  .option('--shot', 'check: two pictures of the board - at fit, and its first three bands at about 25%')
  .option('--base <rev>', 'tidy: the rev `boards check` printed - refused if the board changed since')
  .option('--recipe <file>', 'tidy: a JSON file with the board\'s new layout (rows or columns, and scenes), written in the same step')
  .option('--why <line>', 'tidy: one line, kept on the board and shown to the owner')
  .option('--undo', 'tidy --undo <board>: the board as it was before the tidy, while it is still exactly what the tidy wrote')
  .action(async (action: string | undefined, args: string[] | undefined, opts) => {
    const { boardsArchive, boardsCommand, boardsFree, boardsNew, boardsPin, boardsPinRun, boardsPlace, boardsPlaceAt, boardsUnpin, putBackText } = await import('./boards.ts')
    const [name, ...frames] = args ?? []
    try {
      if (action === 'check' || action === 'tidy') {
        // spec 45: the orchestrating session's look at a board, and its one guarded tidy
        const lay = await import('./boards-layout.ts')
        if (!name) throw new Error(action === 'check' ? 'name the board: `boards check <board> [--shot]`' : 'name the board: `boards tidy <board> --base <rev> --why "..."` (or `boards tidy --undo <board>`)')
        if (action === 'check') { console.log(lay.formatCheck(await lay.boardsCheck(resolve(opts.root), name, opts))); return }
        // the rev as typed: the option parser turns an all-digit rev into a number (its leading zeros lost)
        const r = opts.undo ? lay.boardsTidyUndo(resolve(opts.root), name) : await lay.boardsTidy(resolve(opts.root), name, { ...opts, base: lay.rawOption(process.argv, 'base') ?? opts.base })
        if (r.exit) { console.error(`[${NAME}] ${r.line}`); process.exit(1) }
        console.log(r.line)
        return
      }
      if (action === undefined) boardsCommand(resolve(opts.root), opts)
      else if ((action === 'pin' || action === 'place') && opts.at !== undefined) {
        // --at (spec 40 10.16): at a canvas point - a Target click on the empty canvas copies one
        if (!name) throw new Error(`name the board: \`boards ${action} <board> <scene/frame${action === 'pin' ? ' ...' : ''}> --at x,y\``)
        const p = await boardsPlaceAt(resolve(opts.root), name, frames, opts, action === 'pin')
        if (p.already) console.log(`  already there: ${p.frames.map((f) => f.frame).join(', ')} at ${p.at.x},${p.at.y} on ${name}`)
        else for (const f of p.frames) console.log(`  ${f.added ? '+' : '~'} ${f.frame} on ${name} at ${f.x},${f.y}`)
      } else if (action === 'pin') {
        if (!name) throw new Error('name the board: `boards pin <board> <scene/frame ...>`')
        const { added, already, findings } = opts.run !== undefined ? await boardsPinRun(resolve(opts.root), name, frames, opts) : await boardsPin(resolve(opts.root), name, frames)
        for (const f of added) console.log(`  + ${f} on ${name}`)
        if (already.length) console.log(`  already on ${name}: ${already.join(', ')}`)
        for (const f of findings ?? []) console.log(`  note: ${f}`)
      } else if (action === 'place') {
        if (!name) throw new Error('name the board: `boards place <board> <scene/frame> --after <scene/frame>`')
        const p = await boardsPlace(resolve(opts.root), name, frames, opts)
        const where = `${p.rel} ${p.anchor}`
        if (p.already) console.log(`  already there: ${p.frame} is ${where} on ${name}`)
        else if (!p.laidOut) console.log(`  + ${p.frame} on ${name}, ${where} in its list - the canvas lays the board out when it opens it`)
        else console.log(`  ${p.added ? '+' : '~'} ${p.frame} on ${name}, ${where}${p.shifted ? ` (${p.shifted} moved right to make room)` : ''}${p.pushed ? ` (${p.pushed} below moved down to make room for its note)` : ''}${p.held ? ` - held there with ${p.anchor}, which --at put by hand: the layout keeps both` : ''}`)
      } else if (action === 'free') {
        if (!name) throw new Error('name the board: `boards free <board> [scene]`')
        if (frames.length > 1) throw new Error('name one scene, or none: `boards free <board> [scene]`')
        const f = boardsFree(resolve(opts.root), name, frames[0])
        if (!f.freed.length) console.log(`  nothing held on ${name}${frames[0] ? ` in ${frames[0]}` : ''} - the layout already places every frame`)
        else {
          console.log(`  freed on ${name}: ${f.freed.join(', ')} - the board's layout places them from now on`)
          if (f.bands.length) console.log(`  a band of its own for: ${f.bands.join(', ')}`)
          for (const x of f.findings ?? []) console.log(`  note: ${x}`)
        }
      } else if (action === 'unpin') {
        // spec 46: frames off a board, never their files
        if (!name) throw new Error('name the board: `boards unpin <board> <scene/frame | scene ...>`')
        const u = await boardsUnpin(resolve(opts.root), name, frames, opts)
        for (const f of u.removed) console.log(`  - ${f} off ${name}`)
        if (u.unplaced.length) console.log(`  now on no board: ${u.unplaced.join(', ')} - their files stay (npx ${NAME} boards lists them)`)
        for (const l of u.moved ?? []) console.log(`  ${l}`)
        for (const l of putBackText(u.putBack)) console.log(l)
      } else if (action === 'archive') {
        // spec 46: whole scenes from a live board to their archive board, as a band of their own
        if (!name) throw new Error('name the board: `boards archive <board> <scene ...>`')
        const a = await boardsArchive(resolve(opts.root), name, frames, opts)
        for (const s of a.archived) {
          if (s.already) console.log(`  = ${s.scene} is on ${s.archive} already, and no longer on ${name}`)
          else console.log(`  > ${s.scene} (${s.frames.length} frame${s.frames.length === 1 ? '' : 's'}) on ${s.archive}, off ${name}`)
        }
        for (const l of a.moved ?? []) console.log(`  ${l}`)
        for (const l of putBackText(a.putBack)) console.log(l)
      } else if (action === 'new') {
        if (!name) throw new Error('name the board: `boards new <name>`')
        const made = boardsNew(resolve(opts.root), name, opts)
        for (const c of made) console.log(`  + ${c}`)
        // a feature's phase scenes start empty: a frame made in one shows once the board lists it
        if (/\((feature|project)\b/.test(made[0] ?? '') && !existsSync(join(resolve(opts.root), 'context')))
          console.log(`\n  note: no context/ yet - this board's status reads Backlog until there is one. Agent: end your reply with the context line in design/AGENTS.md ("Before the method").`)
        if (made.some((c) => c.endsWith('/_brief.md')) && !made.some((c) => /\.(tsx|jsx|html)$/.test(c)))
          console.log(`\n  next: a frame you make in these scenes shows on the board once it is pinned - a node in\n  design/boards/${name}.json (an agent does this as it works: design/AGENTS.md)`)
      } else throw new Error(`unknown action "${action}" - \`boards\` lists, \`boards new <name>\` creates, \`boards pin <board> <scene/frame ...>\` puts frames on a board, \`boards place <board> <scene/frame> --after <scene/frame>\` puts one next to another, \`boards free <board> [scene]\` hands held frames back to the layout, \`boards unpin <board> <scene/frame ...>\` takes frames off a board, \`boards archive <board> <scene ...>\` moves scenes to their archive board`)
    } catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('version <scene>', 'Keep a scene as it is now before a round you start in chat: <scene>-v<N>/ on its archive board, links inside it re-pointed and its frame titles " · v<N>" - the same version a Live Jam run keeps. Nothing new when the scene has not changed since its newest version')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--before <words>', 'What the round is for, in the version\'s brief')
  .action(async (scene: string, opts) => {
    const { versionCommand } = await import('./version.ts')
    try { await versionCommand(resolve(opts.root), String(scene), opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('folders <action> [...modules]', 'The shared sidebar\'s typed folders · add <start|features|surfaces|projects|feedback|context|decks|archive ...>')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .action(async (action: string, modules: string[], opts) => {
    const { foldersAdd } = await import('./boards.ts')
    try {
      if (action !== 'add') throw new Error(`unknown action "${action}" - \`folders add <module ...>\``)
      const { added, existing } = foldersAdd(resolve(opts.root), modules)
      for (const a of added) console.log(`  + design/boards/_folders.json: ${a}`)
      for (const e of existing) console.log(`  = ${e} exists - left as it is`)
    } catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('context <action>', 'The project\'s context/ (spec 19) · init: create it · check: keep it true (exit 0 pass, 1 fail, 2 cannot determine) · index: regenerate the index\'s capability table')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--base <ref>', 'check: the pull request\'s base - a change to a contracted capability\'s code must change its contract or say why (in ci, read from the event)')
  .option('--head <ref>', 'check: the pull request\'s head (default HEAD)')
  .option('--body-file <file>', 'check: the pull request\'s body, for `no-contract-change: <capability> - <why>`')
  .option('--json', 'check: the findings as JSON ({ exit, failures, unsure, notes })')
  .option('--kind <kind>', 'init: product (a shipped record) or knowledge (a delivered record)', { default: 'product' })
  .action(async (action: string, opts) => {
    const ctx = await import('./context.ts')
    const root = resolve(opts.root)
    try {
      if (action === 'init') {
        if (opts.kind !== 'product' && opts.kind !== 'knowledge') throw new Error(`--kind ${opts.kind}: use product or knowledge`)
        const created = ctx.contextInit(root, opts.kind)
        for (const c of created) console.log(`  + ${c}`)
        if (!created.length) console.log('  context/ is already set up - nothing to add')
        console.log(`\n  next: tell your agent "Read ${ctx.conventionsPath(root)} and set up our context" - the setup interview, then a first draft from evidence.\n  in ci: npx ${NAME} context check  (with full history: fetch-depth: 0)\n`)
      } else if (action === 'check') {
        const { readFileSync } = await import('node:fs')
        // in ci on a pull request the event supplies base, head and body; each one given here wins
        const fromEnv = ctx.pullRequestFromEnv() ?? {}
        const given = { ...(opts.base !== undefined ? { base: String(opts.base) } : {}), ...(opts.head !== undefined ? { head: String(opts.head) } : {}), ...(opts.bodyFile !== undefined ? { body: readFileSync(opts.bodyFile, 'utf8') } : {}) }
        const merged = { ...fromEnv, ...given }
        // an unreadable event no longer matters once a base is given explicitly
        if (given.base !== undefined) delete (merged as { prError?: string }).prError
        const r = ctx.contextCheck(root, merged)
        if (opts.json) console.log(JSON.stringify(r, null, 2)); else ctx.printCheck(r)
        process.exit(r.exit)
      } else if (action === 'index') {
        const { words, changed } = ctx.contextIndex(root)
        console.log(`  context/INDEX.md: ${changed ? 'capability table regenerated' : 'already current'} - ${words} / ${ctx.INDEX_BUDGET} words`)
      } else throw new Error(`unknown action "${action}" - init, check or index`)
    } catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('marks', 'What the human has not reviewed: frames waiting on them (the ones that ask first), their answers nothing has acted on yet, frames new since they looked, and the open conversations per board (more than 10: offer `comments resolve --all` to the human - never run it on your own)')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--json', 'Machine-readable output')
  .option('--all', 'Also list the answers from before 0.26 that may already be handled')
  .action(async (opts) => {
    const { marksCommand } = await import('./marks.ts')
    marksCommand(resolve(opts.root), opts)
  })

cli
  .command('perf [action] [board]', 'The reload log: what each edit reloaded, page-wide reloads, the slowest frames to settle, one line per board load; --loads: what each board load did; --jam: Jam\'s timings; `perf run <board>`: a headless run of the board, read-only (needs `dev` running); --runs: those runs compared; --crashes, --flashes, --machine: the Mac app\'s records; --all: every canvas this Mac knows, one summary; --live: a tail in the terminal')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--minutes <n>', 'How far back to read (default 60; 24 h with --jam)')
  .option('--loads', 'Board loads, from the page, each board by its title: time to the visible frames ready and all ready (each frame\'s first render), still from the last move and settled (a second still after it) - or why it was cut, and how many frames were ready by then - how many moves and their causes, when the first frame started, the slowest frames to settle (their last height) and how long each waited for its turn to start, errors (design/.local/perf/page.jsonl)')
  .option('--jam', 'Jam\'s timings: captures, pictures, words, naming, runs, shots - numbers only (design/.local/perf/jam.jsonl)')
  .option('--runs', 'The headless runs (`perf run`), compared only inside a cohort (script, board, Chrome, flags, machine, power, --slow, bakes): the latest against the one before with the same inputs, and against the last with other inputs; overlapped and invalid runs listed apart (design/.local/perf/runs.jsonl)')
  .option('--against <run>', 'With --runs: the latest run of that run\'s cohort against it, whatever their inputs (you changed something on purpose)')
  .option('--crashes', 'The Mac app\'s crashes and hangs of this repo\'s canvases, each joined to its board load by page (what had settled, the last gesture), the minute before it, and the GPU and utility processes\' ends by time (~/.marver/perf/app.jsonl, app-dev.jsonl)')
  .option('--flashes', 'The flashes marked in the Mac app (⌃⌥F) on this repo\'s canvases: the board, the gesture the mark fell in (or the one ending within 2 s of it), the GPU process\'s events, pressure at the mark, the GPU figures and the picture\'s path; the white-out detector\'s candidates apart, automatic and not verified')
  .option('--machine', 'The machine profiles the Mac app and headless runs wrote (~/.marver/perf/machine), by host, which is current, and how many records and runs name each')
  .option('--all', 'Every canvas this Mac knows (running, or that the app remembers): one summary per canvas and the Mac app\'s, no repo needed; with --live, every known canvas\'s live files; with --flashes, also the marks made on other canvases or on Home')
  .option('--live', 'A tail in the terminal: the live files of this repo (--all: every known canvas) and the app\'s app.jsonl, from now, one line per record - about 3 s behind (Ctrl-C ends it)')
  .option('--kinds <list>', 'With --live: only these kinds, comma-separated (load,cmd,error, ...)')
  .option('--days <n>', 'How far back --all, --runs, --crashes, --flashes and --machine read (default 14)')
  .option('--slow', 'With `run`: the CPU throttled 4x (a stand-in for a slower Mac\'s CPU, not its GPU or memory)')
  .option('--repeat <n>', 'With `run`: how many runs, one after another (1-5, default 1)')
  .option('--recorder <level>', 'With `run`: core (only what the run\'s driver reads, 0.29\'s load tracking) or full (everything the recorder records, the default); the two never compare as one')
  .option('--json', 'Machine-readable output')
  .action(async (action: string | undefined, board: string | undefined, opts) => {
    if (action !== undefined && action !== 'run') {
      console.error(`[${NAME}] unknown action "${action}" - the one action is run: ${NAME} perf run <board>`)
      process.exit(1)
    }
    const { perfCommand, perfRunCommand } = await import('./perf.ts')
    // a run id or a board name all of digits is read back as typed: the parser made it a number (and a 16-digit id
    // past 2^53 a different one)
    const typed = (v: unknown): string | undefined => (typeof v === 'number' ? process.argv.find((t) => !t.startsWith('-') && Number(t) === v) ?? String(v) : v === undefined ? undefined : String(v))
    if (action !== 'run') return perfCommand(resolve(opts.root), { ...opts, against: typed(opts.against) })
    try { process.exit(await perfRunCommand(resolve(opts.root), typed(board), opts)) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('draw [action] [...args]', 'Edit a live drawing (needs `dev` running): new <board> · describe · add · set · move · rm - the guide: design/instructions/draw.md')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--scene <scene>', 'new: scene (default: sketches)')
  .option('--name <name>', 'new: file name without .excalidraw')
  .option('--title <title>', 'new: drawing title')
  .option('--size <size>', 'new: frame size, e.g. 960x640')
  .option('--since <rev>', 'describe: changes since this revision')
  .option('--elements <file>', 'add: JSON array of elements, or {elements: [...]}')
  .option('--mermaid [file]', 'Not available yet - write elements (see design/instructions/draw.md)')
  .option('--at <x,y>', 'add: move the group so its top-left corner lands at x,y (default: your coordinates as given)')
  .option('--by <dx,dy>', 'move: offset in drawing coordinates')
  .option('--run <handle>', 'Attribute draw operations to this Live Jam run (spawned runs inherit their handle)')
  .option('--as <conn>', 'With --run: the session connection, as for boards place')
  .action(async (action: string | undefined, args: string[], opts) => {
    const { drawCommand } = await import('./draw.ts')
    try { await drawCommand(resolve(opts.root), action, args ?? [], opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('shot [...frames]', 'Render frames headless and print the PNG paths (needs `dev` running): ids, --scene <name> or --all')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--scene <name>', 'Every frame of one scene')
  .option('--all', 'Every frame of the canvas')
  .option('--theme <name>', 'Theme to render (default: light)')
  .option('--scale <n>', 'Device pixels per CSS px, 1-4 (default: 2; 4 for print-quality stills)')
  .option('--json', 'Print the results as JSON ({ results: [...] }) instead of paths')
  .action(async (frames: string[], opts) => {
    const { shotCommand } = await import('./shot.ts')
    try { await shotCommand(resolve(opts.root), frames, opts) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli
  .command('check [...frames]', 'Does each frame work? Run it after changing frames, as a compiler (needs `dev` running): each one loaded fresh in the headless browser, `ok` or `failed` with its first error, console errors as warnings under it. No frame named: the frames changed since the last check (--changed). Exit 0 all ok, 1 one failed, 2 could not check')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--scene <name>', 'Every frame of one scene')
  .option('--changed', 'The frames whose files, or anything they import, changed since the last check, and the ones that failed then (before any check: the ones written since `marver dev` started)')
  .option('--json', 'Print the results as JSON ({ ok, results: [{ frame, ok, error, warnings }] })')
  .action(async (frames: string[], opts) => {
    const { checkCommand } = await import('./check.ts')
    // a scene is a name: the parser makes `--scene 01` the number 1 - read it back as typed
    if (opts.scene !== undefined && !Array.isArray(opts.scene)) {
      const at = process.argv.indexOf('--scene')
      opts.scene = at >= 0 ? process.argv[at + 1] : process.argv.find((s) => s.startsWith('--scene='))?.slice(8) ?? opts.scene
    }
    // exitCode, not exit(): a long --json answer piped elsewhere is written whole first
    try { process.exitCode = await checkCommand(resolve(opts.root), frames, opts) }
    catch (err) {
      console.error(`[${NAME}] could not check - ${(err as Error).message}`)
      process.exitCode = 2
    }
  })

cli
  .command('pdf [board]', 'A board as a PDF (needs `dev` running): a slides board\'s deck one page per slide, any other board one page per frame - design/exports/<board>.pdf')
  .option('--root <dir>', 'Host repo root', { default: '.' })
  .option('--theme <name>', 'Theme to print (default: each page\'s theme on the board, else its frame\'s own, else light)')
  .option('--notes', 'A handout instead: each slide with its title and its notes (design/exports/<board>-notes.pdf)')
  .option('--paper <size>', 'The handout\'s paper, landscape: letter (default) or a4')
  .option('--out <file>', 'Where to write the PDF')
  .option('--raster', 'Every page a picture (3x) - no vector text')
  .option('--vector', 'Patch nothing: every page as Chrome prints it')
  .option('--keep-going', 'A slide that fails to render is left blank and named, instead of failing the export')
  .option('--json', 'Print the report as JSON, with the file\'s absolute path (file)')
  .action(async (board: string | undefined, opts) => {
    const { pdfCommand } = await import('./pdf.ts')
    try { process.exit(await pdfCommand(resolve(opts.root), board, opts)) }
    catch (err) {
      console.error(`[${NAME}] ${(err as Error).message}`)
      process.exit(1)
    }
  })

cli.help()
cli.version(version())
// cac reads a negative coordinate pair after a space as another option. Accept both --by -10,20 and --by=-10,20.
const argv = [...process.argv]
if (argv[2] === 'draw' || argv[2] === 'comments' || argv[2] === 'boards') for (let i = 3; i < argv.length - 1; i++) {
  if ((argv[i] === '--at' || argv[i] === '--by' || argv[i] === '--paper' || argv[i] === '--point') && /^-\d[^,]*,/.test(argv[i + 1])) argv.splice(i, 2, `${argv[i]}=${argv[i + 1]}`)
}
cli.parse(argv)
