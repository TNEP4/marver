/**
 * The lightbox (spec 41 section 6, frame live-jam-v2/37): a message's pictures as large as the window allows, from
 * `--mv-top` (the app's strip stays), with ‹ › and ← →, a strip of thumbnails, Download and Close (esc). Images only -
 * a PDF downloads.
 *
 * P0 (plan specs/42-files-build-plan.md section 8): the export, drawing nothing. Package C builds it.
 */
import type { FileRef } from '../../shared/files.ts'

export function Lightbox(_p: { files: FileRef[]; board: string; at: number; who?: { name?: string; avatar?: string }; ts?: number; onClose(): void }) {
  return null
}
