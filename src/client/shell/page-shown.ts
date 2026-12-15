/**
 * Is the canvas on screen at all (spec 48 Part E): its tab in front - and, in a frame of another page, its iframe
 * displayed. An iframe set to `display: none` keeps a document that counts itself visible, while the browser draws
 * nothing of it (no animation frame, no animation, its frames' neither): to the canvas that is a tab in the background,
 * and every reader of "is this page shown" that waits on frames being drawn reads it here. A top-level page is its
 * tab: `shownPage` is then the document itself.
 *
 * Displayed is a size, never an intersection (which says only when a threshold is crossed): the root has a box (none
 * under `display: none`) and the window has room (an iframe of no height). Looked at again whenever either can change -
 * the root's box (a ResizeObserver) and the window's size. An iframe merely scrolled out of view is still displayed.
 *
 * `shownPage` is the page as a reader of `document.visibilityState` takes it - its `visibilityState` and its
 * `visibilitychange` - so each reader swaps `document` for it and keeps its own code.
 */
type Shown = EventTarget & { readonly visibilityState: DocumentVisibilityState }

const framed = typeof window !== 'undefined' && (() => { try { return !!window.top && window.top !== window } catch { return true } })()
// (a document with no root - a test's stand-in - is the tab's rule alone)
const displayed = () => !document.documentElement || (document.documentElement.getClientRects().length > 0 && innerWidth > 0 && innerHeight > 0)
export const pageShown = (): boolean => typeof document === 'undefined' || (document.visibilityState === 'visible' && (!framed || displayed()))
export const shownPage: Shown = framed
  ? Object.defineProperty(new EventTarget(), 'visibilityState', { get: () => (pageShown() ? 'visible' : 'hidden') }) as Shown
  : typeof document !== 'undefined' ? document : new EventTarget() as Shown
/** An embedded canvas its page does not show now (a top-level one is never this: a tab in the background boots as before). */
export const embeddedHidden = (): boolean => framed && !pageShown()

if (framed) {
  // what it was, read once the importing module is done - never while it loads
  let was: boolean | undefined
  queueMicrotask(() => { was ??= pageShown() })
  const changed = () => {
    const now = pageShown()
    if (now === (was ??= now)) return
    was = now
    shownPage.dispatchEvent(new Event('visibilitychange'))
  }
  document.addEventListener('visibilitychange', changed)
  window.addEventListener?.('resize', changed)
  const sized = typeof ResizeObserver === 'function' ? new ResizeObserver(changed) : null
  sized?.observe(document.documentElement)
  import.meta.hot?.dispose(() => { document.removeEventListener('visibilitychange', changed); window.removeEventListener?.('resize', changed); sized?.disconnect() })
}
