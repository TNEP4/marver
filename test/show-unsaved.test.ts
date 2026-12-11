import { describe, expect, it } from 'vitest'
import { showWords } from '../src/cli/show.ts'
import { createShows } from '../src/server/show.ts'

/** `marver show` hears a tab that is still saving a drawing, inside its own 3 s (spec 47, code review r3). */
describe('a tab saving a drawing', () => {
  it('its answer is kept, counted, and said', () => {
    const shows = createShows()
    const { seq } = shows.start({ board: 'main' })
    expect(shows.ack(seq, 'page-0001', 'unsaved')).toBe(true)
    expect(shows.acks(seq)).toEqual({ shown: 0, notice: 0, unsaved: 1 })
    expect(showWords({ shown: 0, notice: 0, unsaved: 1 })).toBe('1 tab is saving a drawing - nothing moved there; show it again in a moment')
  })
})
