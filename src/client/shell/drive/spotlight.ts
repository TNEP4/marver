/**
 * Agent drive (spec 47): the spotlight - the canvas or the stage dimmed, with one rounded hole over an element of a live
 * frame. One at a time. It is the hole's own shadow, so there is one element to place: inside the surface that shows the
 * frame (`.sh-canvas`, `.sh-play-stage`), over the frames and under the laser, the pins and every bar. It takes no pointer.
 *
 * The element is in another document, scaled by the camera or by play: the hole is worked out again at each animation
 * frame while it is on - scroll, camera, resize, entrance - and written only when it moved. On a stage still hidden (a
 * candidate) it is in place, at full strength, when that stage is revealed. It goes by itself when the element leaves
 * its document or the frame goes; while the element is only scrolled out of view, so is the dim.
 */
import type { Spotlight } from './contract.ts'
import { visibleBox, type Box } from './elements.ts'

/** air around the element, and the hole's least corner, in screen px */
const PAD = 8, RADIUS = 10
/** the fade (styles.css `.sh-spot`), and a little over */
const FADE_MS = 200

interface Lit { iframe: HTMLIFrameElement; el: Element; doc: Document; name: string; host: HTMLElement; dim: HTMLElement; hole: HTMLElement; drawn: string; frame: number
  /** on the stage: the slide it belongs to - a layout that stays from one slide to the next keeps its element, not its light */
  at: string | null }
let lit: Lit | null = null

/** A box in a frame's own px, where it is on the screen: through the camera's zoom, or play's scale. */
export function toScreen(iframe: HTMLIFrameElement, b: Box): Box {
  const f = iframe.getBoundingClientRect()
  const kx = f.width / (iframe.offsetWidth || 1), ky = f.height / (iframe.offsetHeight || 1)
  return { left: f.left + b.left * kx, top: f.top + b.top * ky, right: f.left + b.right * kx, bottom: f.top + b.bottom * ky }
}

/** The frame the stage shows; null on the canvas, and between two. */
const slideOf = (iframe: HTMLIFrameElement): string | null => (iframe.contentWindow as (Window & { __mvStage?: { at: string | null } }) | null)?.__mvStage?.at ?? null
const gone = (l: Lit): boolean => {
  try {
    const at = slideOf(l.iframe)
    l.at ??= at
    return !l.el.isConnected || !l.iframe.isConnected || l.iframe.contentDocument !== l.doc || (!!at && at !== l.at)
  } catch { return true }   // navigated off this origin
}

/** The hole on the screen, with its air, never past its frame nor the surface that shows it (a frame panned out of view);
 *  null while none of the element shows. */
function holeOf(l: Lit): (Box & { radius: number }) | null {
  const own = visibleBox(l.el)
  if (!own) return null
  const f = l.iframe.getBoundingClientRect(), h = l.host.getBoundingClientRect(), b = toScreen(l.iframe, own)
  const left = Math.max(f.left, h.left, b.left - PAD), top = Math.max(f.top, h.top, b.top - PAD)
  const right = Math.min(f.right, h.right, b.right + PAD), bottom = Math.min(f.bottom, h.bottom, b.bottom + PAD)
  if (right <= left || bottom <= top) return null
  // around a pill, a pill
  const corner = l.doc.defaultView!.getComputedStyle(l.el).borderTopLeftRadius
  const radius = corner.endsWith('%') ? (Math.min(right - left, bottom - top) * parseFloat(corner)) / 100 : parseFloat(corner) * (f.width / (l.iframe.offsetWidth || 1)) + PAD
  return { left, top, right, bottom, radius: Math.max(RADIUS, radius || 0) }
}

function place(l: Lit): void {
  const hole = holeOf(l)
  // the frame alone still hidden on a surface that shows: nothing to point at yet
  const sees = (el: Element) => el.checkVisibility?.({ visibilityProperty: true, opacityProperty: true }) ?? true
  const away = !hole || (!sees(l.iframe) && sees(l.host))
  l.dim.classList.toggle('away', away)
  const root = l.doc.documentElement
  l.dim.classList.toggle('dark', root.dataset.theme === 'dark' || root.classList.contains('dark'))
  if (!hole) return
  // the surface may itself be scaled for a moment (play's stage growing into Hide UI)
  const h = l.host.getBoundingClientRect(), k = h.width / (l.host.offsetWidth || 1) || 1
  const px = (n: number) => `${Math.round((n / k) * 100) / 100}px`
  const drawn = `translate: ${px(hole.left - h.left)} ${px(hole.top - h.top)}; width: ${px(hole.right - hole.left)}; height: ${px(hole.bottom - hole.top)}; border-radius: ${px(hole.radius)}`
  if (drawn !== l.drawn) l.hole.style.cssText = l.drawn = drawn
}

function follow(): void {
  const l = lit
  if (!l) return
  if (gone(l)) { spotlight.off(); return }
  place(l)
  l.frame = requestAnimationFrame(follow)
}

function layer(): { dim: HTMLElement; hole: HTMLElement } {
  const dim = document.createElement('div'), hole = document.createElement('i')
  dim.className = 'sh-spot'
  dim.setAttribute('aria-hidden', 'true')
  dim.append(hole)
  return { dim, hole }
}

export const spotlight: Spotlight = {
  on({ iframe, el, name, still = false }) {
    const was = lit
    const host = iframe.closest<HTMLElement>('.sh-play-stage, .sh-canvas') ?? iframe.parentElement!
    if (was) cancelAnimationFrame(was.frame)
    const same = !!was && was.host === host && was.dim.isConnected
    lit = { iframe, el, doc: el.ownerDocument, name, host, drawn: '', frame: 0, at: slideOf(iframe), ...(same ? { dim: was.dim, hole: was.hole } : layer()) }
    lit.dim.classList.toggle('still', still)
    if (!same) host.append(lit.dim)
    place(lit)
    if (!same) {
      // it fades in - unless it takes over from another: the dim never blinks from one element to the next
      if (was) was.dim.remove(); else void lit.dim.offsetWidth
      lit.dim.classList.add('on')
    }
    lit.frame = requestAnimationFrame(follow)
  },
  off({ still = false } = {}) {
    const l = lit
    if (!l) return
    lit = null
    cancelAnimationFrame(l.frame)
    if (still) { l.dim.remove(); return }
    l.dim.classList.remove('still', 'on')
    setTimeout(() => l.dim.remove(), FADE_MS)
  },
  // asked rather than remembered: a page in the background draws no frame to notice that its element went
  name() {
    if (lit && gone(lit)) spotlight.off()
    return lit?.name ?? null
  },
}
