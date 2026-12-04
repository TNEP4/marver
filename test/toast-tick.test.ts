import { describe, expect, it } from 'vitest'
import { saysDone } from '../src/client/shell/toast-tick.ts'

/** A notice wears the green tick only when it reports something done (0.43 RC: "could not send the request" wore one) */
describe('the toast tick', () => {
  it('a done thing wears it', () => {
    for (const t of ['path copied', 'asked the owner for comment access - they decide', 'pinned on Main', 'Back - your edits were saved', 'agent added app/x',
      'Brief.pdf downloaded', 'picture copied', 'the session is being wrapped up - a moment', '3 non-slide frames left out']) expect(saysDone(t)).toBe(true)
  })
  it('a failure or a refusal does not', () => {
    for (const t of ['could not send the request - try again', "couldn't copy - click once more", 'could not reach the dev server', "can't comment there",
      'board "main" failed to load', 'commenting is not available for you yet - the comment button asks the owner',
      'this board is published view only - set it to "comment" in design/publish.json to comment here', 'Marver failed',
      // Codex r1 on the fix: failures that kept their tick
      'copy blocked - try again', 'the PDF was not saved (disk full)', 'resolve-all failed (500)', 'the capture was not queued - it waits on the lane as a draft: x',
      'the PDF was interrupted - is the dev server still running?', 'captures need a board - open one first', 'only pictures and text can be copied - download it instead',
      'a scene called "Intro" already exists', 'Comments need the canvas running - npx marver dev brings it back', 'play: frame error', 'layout: bad recipe',
      'the capture is too large to send - it is kept in this browser', 'unknown goto target "x"', "this browser can't copy that"]) expect(saysDone(t)).toBe(false)
  })
})
