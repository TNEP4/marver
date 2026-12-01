/**
 * Files as a page shows them (spec 41 section 6, frames live-jam-v2/30-38): a composer's 28 px chips and a message's
 * sent files (one image at the card's width, a grid of 2-4+, other files as chips with a ⋯ menu). Every preview is
 * decided by the server's `type` in the FileRef, never the browser's or the name's.
 *
 * P0 (plan specs/42-files-build-plan.md section 8): the exports the places import, drawing nothing. Package C builds them.
 */
import type { FileRef } from '../../shared/files.ts'
import { cmd, type CmdHandle, type CmdOpts } from './commands.ts'
import type { ComposerFile } from './composer.tsx'

/** The files commands (0.42, `S/commands.ts`): every composer, chip, sent file and the lightbox records through
 *  `fileCmd`, so each name has its dispatch point here (test/r30-commands-static.test.ts). */
export const FILE_CMDS = ['file-pick', 'file-attach', 'file-retry', 'file-remove', 'file-menu', 'file-download', 'file-copy', 'file-open', 'lightbox-step', 'lightbox-close'] as const
export type FileCmd = typeof FILE_CMDS[number]
export const fileCmd = (name: FileCmd, o: CmdOpts): CmdHandle => cmd(name, o)

/** A composer's chips, in the field above the words. */
export function FileChips(_p: { files: ComposerFile[]; onRemove?(key: string): void; onRetry?(key: string): void }) {
  return null
}

/** A sent message's files, under its words: `board` is where they are stored; `width` the card's inner width. With
 *  `absent` (a server without files) each shows as a chip "Not on this canvas" and nothing is requested. */
export function SentFiles(_p: { files: FileRef[]; board: string; width: number; absent?: boolean }) {
  return null
}
