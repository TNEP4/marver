/**
 * Is the canvas on screen at all (spec 48 Part E): its tab in front - and, in a frame of another page, its iframe
 * displayed. An iframe set to `display: none` keeps a document that counts itself visible, while the browser draws
 * nothing of it (no animation frame, no animation, its frames' neither): to the canvas that is a tab in the background,
 * and every reader of "is this page shown" that waits on frames being drawn reads it here. A top-level page is the tab.
 *
 * Displayed is the zero-size rule: the root's box, as an IntersectionObserver on it says (0 x 0 under `display: none`).
 * An iframe merely scrolled out of view is still displayed, as before.
 *
 * `shownPage` is the page as a reader of `document.visibilityState` takes it - its `visibilityState` and its
 * `visibilitychange` - so each reader swaps `document` for it and keeps its own code.
 */
type Shown = EventTarget & { readonly visibilityState: 'visible' | 'hidden' }

let displayed = true
export const pageShown = (): boolean => typeof document === 'undefined' || (document.visibilityState === 'visible' && displayed)
export const shownPage: Shown = Object.defineProperty(new EventTarget(), 'visibilityState', { get: () => (pageShown() ? 'visible' : 'hidden') }) as Shown

let was = pageShown()
const changed = () => {
  const now = pageShown()
  if (now === was) return
  was = now
  shownPage.dispatchEvent(new Event('visibilitychange'))
}
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', changed)
  const framed = (() => { try { return window.top !== window } catch { return true } })()
  if (framed && typeof IntersectionObserver === 'function') {
    new IntersectionObserver((es) => {
      const r = es[es.length - 1]!.boundingClientRect
      displayed = r.width > 0 && r.height > 0
      changed()
    }).observe(document.documentElement)
  }
}
