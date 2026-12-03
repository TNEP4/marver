import { describe, expect, it } from 'vitest'
import { saysDone } from '../src/client/shell/toast-tick.ts'

/** A notice wears the green tick only when it reports something done (0.43 RC: "could not send the request" wore one) */
describe('the toast tick', () => {
  it('a done thing wears it', () => {
    for (const t of ['path copied', 'asked the owner for comment access - they decide', 'pinned on Main', 'Back - your edits were saved', 'agent added app/x']) expect(saysDone(t)).toBe(true)
  })
  it('a failure or a refusal does not', () => {
    for (const t of ['could not send the request - try again', "couldn't copy - click once more", 'could not reach the dev server', "can't comment there",
      'board "main" failed to load', 'commenting is not available for you yet - the comment button asks the owner',
      'this board is published view only - set it to "comment" in design/publish.json to comment here', 'Marver failed']) expect(saysDone(t)).toBe(false)
  })
})
