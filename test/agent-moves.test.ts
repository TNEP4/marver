import { describe, expect, it, vi } from 'vitest'
import { agentMove, agentMoving, personActed } from '../src/client/shell/agent-moves.ts'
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

  it('however late the save lands - 10 s and more - its close is the agent\'s; and nothing else is meanwhile', async () => {
    vi.useFakeTimers()
    try {
      playing(10_400)
      const atClose: boolean[] = []
      const off = useDrawPlay.subscribe((s) => { if (!s.at) atClose.push(agentMoving()) })
      agentMove(() => true)()   // a move that asked, and stopped waiting
      const done = agentMove(() => true)
      leaveDrawing()
      done()
      vi.advanceTimersByTime(5000)
      expect(agentMoving()).toBe(false)   // the person's H now would be theirs
      vi.advanceTimersByTime(5400)
      off()
      expect(atClose).toEqual([true])
      await vi.advanceTimersByTimeAsync(0)
      expect(agentMoving()).toBe(false)
    } finally { vi.useRealTimers() }
  })

  it('the person doing anything while it saves: the close that lands is theirs', async () => {
    playing(40)
    const atClose: boolean[] = []
    const off = useDrawPlay.subscribe((s) => { if (!s.at) atClose.push(agentMoving()) })
    const done = agentMove(() => true)
    leaveDrawing()
    done()
    personActed()
    await wait(80)
    off()
    expect(atClose).toEqual([false])
  })
})
