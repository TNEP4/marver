/**
 * Keys and credentials under the home folder: what no Jam run reads and no render serves. One list, two enforcers -
 * the Claude adapter's `Read` denies (adapter/claude.ts) and the dev server's file guard (dev.ts denyLocalSecrets),
 * which refuses them in every render: Vite serves a file outside `fs.allow` when an allowed module imports it
 * statically, so a frame's `import key from '~/.ssh/id_rsa?raw'` would otherwise put it in a picture (spec 46 Part 5,
 * Codex r1 P1).
 */
import { homedir } from 'node:os'
import { join } from 'node:path'

/** Home-relative; `dir`: a folder and everything in it. */
export const SECRET_HOMES: { path: string; dir: boolean }[] = [
  { path: '.ssh', dir: true }, { path: '.aws', dir: true }, { path: '.gnupg', dir: true }, { path: '.config/gcloud', dir: true },
  { path: '.netrc', dir: false }, { path: '.npmrc', dir: false }, { path: 'Library/Keychains', dir: true },
]

/** As Claude Code permission paths: `~/.ssh/**`, `~/.netrc`. */
export const secretGlobs = (): string[] => SECRET_HOMES.map((s) => (s.dir ? `~/${s.path}/**` : `~/${s.path}`))

/** As absolute paths under this process's home folder. */
export const secretPaths = (home = homedir()): string[] => SECRET_HOMES.map((s) => join(home, s.path))
