/** Spec 48 D (Codex r1): focus.ts tells a fallback focus in the strip from the person's own, and gives a fallback back. */
import { beforeEach, describe, expect, it, vi } from 'vitest'

type Wc = { focus: () => void; isDestroyed: () => boolean; on: () => void }
const wc = (): Wc => ({ focus: vi.fn(), isDestroyed: () => false, on: () => {} })
let f: typeof import('../../src/main/focus.ts')
let content: Wc | undefined
const strip = wc()

beforeEach(async () => {
  vi.resetModules()
  f = await import('../../src/main/focus.ts')
  content = undefined
  f.setFocusPorts({ active: () => 't1', strip: () => strip as never, content: () => content as never, page: () => undefined, pageFocus: () => {} })
})

describe('the strip as a last resort (spec 48 D)', () => {
  it('nothing shows: focus falls to the strip, but not by the person - it holds nothing; F6 and the menu do', () => {
    f.focusShown()
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    expect(f.keyboardInStrip()).toBe(false)
    f.focusStrip()
    expect(f.keyboardInStrip()).toBe(true)
    f.focusShown()
    f.focusStripQuiet()
    expect(f.keyboardInStrip()).toBe(true)
  })

  it('once the content shows, a fallback goes to it while the setting has the strip away; with the strip always shown it stays, as before; the person\'s own never moves', () => {
    f.focusShown()
    content = wc()
    f.afterShow(undefined, true)
    expect(f.focusOwner()).toEqual({ part: 'content', tab: 't1' })
    // always shown: it stays (and is the strip's own again)
    content = undefined
    f.focusShown()
    content = wc()
    f.afterShow(undefined, false)
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    expect(f.keyboardInStrip()).toBe(true)
    f.focusStrip()
    f.afterShow(undefined, true)
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    expect(f.keyboardInStrip()).toBe(true)
  })

  it('F6 on a fallback focus makes it the person\'s (Codex r2): the content never takes it back after; F6 again goes to the content', () => {
    f.focusShown()
    expect(f.keyboardInStrip()).toBe(false)
    f.f6()
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    expect(f.keyboardInStrip()).toBe(true)
    content = wc()
    f.afterShow(undefined, true)
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    f.f6()
    expect(f.focusOwner()).toEqual({ part: 'content', tab: 't1' })
  })

  it('Codex r3: with the strip always shown, F6 from a fallback focus goes to the content once it shows - one press, as before', () => {
    f.focusShown()
    content = wc()
    f.afterShow(undefined, false)
    expect(f.focusOwner()).toEqual({ part: 'strip' })
    f.f6()
    expect(f.focusOwner()).toEqual({ part: 'content', tab: 't1' })
    expect(content.focus).toHaveBeenCalledTimes(1)
  })
})
