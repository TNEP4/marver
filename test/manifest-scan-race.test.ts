import { afterAll, describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scanFrames } from '../src/server/manifest.ts'

/** An agent deletes a frame while the dev server rescans: the file the folder listed is gone when it is read. It used to
 *  throw ENOENT out of a timer and end `marver dev` (seen 12 Dec 2026, deleting a slide during a tour). */
describe('the frame scan, with a file gone between the folder read and its own', () => {
  const root = mkdtempSync(join(tmpdir(), 'mv-scan-race-'))
  afterAll(() => rmSync(root, { recursive: true, force: true }))
  it('skips the frame that went, keeps the others', () => {
    const scene = join(root, 'design', 'scenes', 'deck')
    mkdirSync(scene, { recursive: true })
    writeFileSync(join(scene, '01-here.tsx'), "export const meta = { title: 'Here', slide: true }\nexport default () => null\n")
    // listed by the folder, unreadable: exactly what a delete during the scan leaves
    symlinkSync(join(scene, 'nowhere.tsx'), join(scene, '02-gone.tsx'))
    const ids = scanFrames(root).frames.map((f) => f.id)
    expect(ids).toContain('deck/01-here')
    expect(ids).not.toContain('deck/02-gone')
  })
})
