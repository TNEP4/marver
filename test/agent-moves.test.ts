import { describe, expect, it } from 'vitest'
import { agentMove, agentMoving } from '../src/client/shell/agent-moves.ts'
import { leaveDrawing, useDrawPlay } from '../src/client/shell/draw/play-state.ts'

/**
 * The one mark of an agent's move (spec 47, 0.47.1): what a show or a command brings back of the UI is nobody's own doing -
 * a drawing's close too, when its last save lands after the move stopped waiting for it.
 */
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
/** A drawing in play whose last save takes `ms`. */
const playing = (ms: number) => useDrawPlay.setState({ at: 'pad/sketch', node: null, leave: () => { setTimeout(() => useDrawPlay.getState().close(), ms) } })

describe('an agent\'s move', () => {
  it('is marked while its own alive holds, until it ends', () => {
    let alive = true
    const done = agentMove(() => alive)
    expect(agentMoving()).toBe(true)
    alive = false
    expect(agentMoving()).toBe(false)
    alive = true; done()
    expect(agentMoving()).toBe(false)
  })

  it('a drawing it leaves is its doing whenever the close lands - past the move\'s own wait too', async () => {
    playing(60)
    const atClose: boolean[] = []
    const off = useDrawPlay.subscribe((s) => { if (!s.at) atClose.push(agentMoving()) })
    const done = agentMove(() => true)
    leaveDrawing()
    done()   // the show stopped waiting (2.4 s), the save comes later
    await wait(100)
    off()
    expect(atClose).toEqual([true])
    await wait(5)
    expect(agentMoving()).toBe(false)
  })

  it('a drawing the person leaves is theirs', async () => {
    playing(10)
    const atClose: boolean[] = []
    const off = useDrawPlay.subscribe((s) => { if (!s.at) atClose.push(agentMoving()) })
    leaveDrawing()
    await wait(30)
    off()
    expect(atClose).toEqual([false])
  })
})
