/**
 * The Target on the empty canvas (spec 40 section 2, Nic's decision 10): a black crosshair with a white halo, and the
 * black card of a frame's Target (`#mv-laser-label`'s look) below and right of the pointer, reading only the world
 * coordinates - `x 2800 · y 120`. A click copies them with the frames around them, for the agent:
 * `[checkout] canvas (2800, 120) · between checkout/02-cart and checkout/03-pay`; the card turns into "Coordinates
 * copied" for 2 s.
 *
 * Drawn by the shell (the canvas background is the shell's own page), in `.sh-canvas`, and moved by a style write - no
 * React render per move. Its listeners exist only while the Target is on: `startTargetCard()` adds them and returns the
 * function that takes them away. Over a frame the frame's own inspector draws the card (frame-host/inspect.js).
 */
import { useStore } from '../store.ts'
import { canvasCtl } from './ctl.ts'
import { cmd } from '../commands.ts'
import { canvasAddress, canvasCard, relationTo, worldAt, type NodeBox, type XY } from '../../../shared/where.ts'
import { recordPlace } from '../jam-capture.ts'

/** The Target's cursor (inspect.js LASER_CURSOR, the same reticle): black with a white halo, hotspot dead centre. */
export const TARGET_CURSOR = `url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='24' height='24' viewBox='0 0 256 256'%3E%3Cg stroke='%23fff' stroke-width='46' fill='none'%3E%3Ccircle cx='128' cy='128' r='56'/%3E%3Cpath d='M128 24 V56 M128 200 V232 M24 128 H56 M200 128 H232' stroke-linecap='round'/%3E%3C/g%3E%3Cg stroke='%23141418' stroke-width='20' fill='none'%3E%3Ccircle cx='128' cy='128' r='56'/%3E%3Cpath d='M128 24 V56 M128 200 V232 M24 128 H56 M200 128 H232' stroke-linecap='round'/%3E%3C/g%3E%3Ccircle cx='128' cy='128' r='16' fill='%23141418' stroke='%23fff' stroke-width='8'/%3E%3C/svg%3E") 12 12, crosshair`

// the card's copied look (inspect.js COPIED_HTML): the clipboard with a check
const COPIED_HTML = `<svg width="12" height="12" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true"><path d="M200,32H163.74a47.92,47.92,0,0,0-71.48,0H56A16,16,0,0,0,40,48V216a16,16,0,0,0,16,16H200a16,16,0,0,0,16-16V48A16,16,0,0,0,200,32Zm-72,0a32,32,0,0,1,32,32H96A32,32,0,0,1,128,32Z"/><path d="M92 150l26 26 48-54" fill="none" stroke="rgba(20,20,24,.92)" stroke-width="20" stroke-linecap="round" stroke-linejoin="round"/></svg><span>Coordinates copied</span>`

const STYLE_ID = 'sh-target-style'
const CSS = `
#sh-target-card { position: fixed; z-index: 45; pointer-events: none; display: none; align-items: center; gap: 5px;
  width: max-content; font: 600 10px -apple-system, system-ui, sans-serif; color: #fff; background: rgba(20, 20, 24, .92);
  padding: 3px 7px; border-radius: 5px; white-space: nowrap; letter-spacing: .01em; font-variant-numeric: tabular-nums }
#sh-target-card svg { flex: none; display: block }
#sh-target-card.on { display: flex }
#sh-target-card.copied { animation: sh-target-pop .22s cubic-bezier(.32, .72, .35, 1) }
@keyframes sh-target-pop { from { transform: scale(.85); opacity: .5 } }
body.sh-targeting .sh-canvas, body.sh-targeting .sh-canvas .sh-content { cursor: ${TARGET_CURSOR} }
`

/** Only the canvas itself is "empty canvas": not a frame, a caption, a comment, a button. */
const onEmpty = (t: EventTarget | null): boolean => {
  const el = t instanceof Element ? t : null
  if (!el) return false
  return el.matches('.sh-canvas, .sh-content, #sh-world')
}

/** A click on the empty canvas: pressed and let go there, never more than 4 px from where it was pressed. A press that
 *  panned is not one - the pointer wandering off and back, Space held (its pan lets frames go: a click over one lands on
 *  the canvas), a cancelled pointer. The Target's rule, and comment mode's (spec 48 C); the returned function stops it. */
export function onEmptyClick(canvas: HTMLElement, fn: (e: MouseEvent) => void): () => void {
  let down: { x: number; y: number } | null = null
  const panning = () => document.body.classList.contains('sh-space') || document.body.classList.contains('sh-panning')
  const away = (e: { clientX: number; clientY: number }) => !down || Math.hypot(e.clientX - down.x, e.clientY - down.y) >= 4
  const onDown = (e: PointerEvent) => { down = e.button === 0 && onEmpty(e.target) && !panning() ? { x: e.clientX, y: e.clientY } : null }
  const onMove = (e: PointerEvent) => { if (down && (panning() || away(e))) down = null }
  const onCancel = () => { down = null }
  const onClick = (e: MouseEvent) => {
    const ok = !!down && !away(e) && !panning() && onEmpty(e.target)
    down = null
    if (ok) fn(e)
  }
  canvas.addEventListener('pointerdown', onDown, true)
  canvas.addEventListener('pointermove', onMove, { capture: true, passive: true })
  canvas.addEventListener('pointercancel', onCancel, true)
  canvas.addEventListener('click', onClick, true)
  return () => {
    canvas.removeEventListener('pointerdown', onDown, true)
    canvas.removeEventListener('pointermove', onMove, true)
    canvas.removeEventListener('pointercancel', onCancel, true)
    canvas.removeEventListener('click', onClick, true)
  }
}

/** The frames on the canvas now, world px (the nodes the store lays out), for the relation words. */
export const boxes = (): NodeBox[] => {
  const s = useStore.getState()
  return s.nodes.filter((n) => !n.missing).map((n) => ({ id: n.frame, x: n.x, y: n.y, w: n.w, h: n.h }))
}

/** The world point under a client point, on the camera as it is drawn now (mid-gesture included). */
export function worldUnder(client: XY): XY | null {
  const canvas = document.querySelector('.sh-canvas') as HTMLElement | null
  const rect = canvas?.getBoundingClientRect()
  return worldAt(client, canvasCtl.transform(), rect ? { left: rect.left, top: rect.top } : undefined)
}

/** The address a Target click on the empty canvas copies at this client point (null with no canvas). */
export function canvasTargetText(client: XY): string | null {
  const w = worldUnder(client)
  if (!w) return null
  return canvasAddress(useStore.getState().board, w, relationTo(w, boxes()))
}

/** Turn the card on: its element, its style and its listeners - all gone again through the returned function. */
export function startTargetCard(): () => void {
  const canvas = document.querySelector('.sh-canvas') as HTMLElement | null
  if (!canvas) return () => {}
  if (!document.getElementById(STYLE_ID)) {
    const s = document.createElement('style')
    s.id = STYLE_ID
    s.textContent = CSS
    document.head.appendChild(s)
  }
  document.body.classList.add('sh-targeting')
  const card = document.createElement('div')
  card.id = 'sh-target-card'
  card.setAttribute('aria-hidden', 'true')
  canvas.appendChild(card)

  let last: XY | null = null           // the pointer, client px, while it is over the empty canvas
  let copiedUntil = 0
  let copiedTimer: ReturnType<typeof setTimeout> | undefined

  // the frame's card's own placement (inspect.js `place`): under the cursor with a gap, left-aligned, kept in view,
  // flipped above near the bottom edge
  const place = (p: XY) => {
    const gap = 18
    const w = card.offsetWidth, h = card.offsetHeight
    let x = p.x
    if (x + w > innerWidth - 4) x = innerWidth - 4 - w
    x = Math.max(4, x)
    let y = p.y + gap
    if (y + h > innerHeight - 4) y = p.y - gap - h
    y = Math.max(4, y)
    // left/top, as the frame's card: the copied pop animates `transform`, which would otherwise replace the place and
    // fly the card in from the corner
    card.style.left = Math.round(x) + 'px'
    card.style.top = Math.round(y) + 'px'
  }
  const show = (p: XY) => {
    last = p
    if (Date.now() >= copiedUntil) {
      const w = worldUnder(p)
      if (!w) { hide(); return }
      const text = canvasCard(w)
      if (card.textContent !== text || card.firstElementChild) card.textContent = text
    }
    if (!card.classList.contains('on')) card.classList.add('on')
    place(p)
  }
  const hide = () => { last = null; card.classList.remove('on') }

  const onMove = (e: PointerEvent) => { if (onEmpty(e.target) && !document.body.classList.contains('sh-space')) show({ x: e.clientX, y: e.clientY }); else hide() }
  const onLeave = () => hide()
  const onClick = (e: MouseEvent) => {
    // while a capture records, the click is the capture's: a `place` step - where, and the frames around it - and
    // nothing is copied, as a Target pick inside a frame (spec 40 section 2)
    const w = worldUnder({ x: e.clientX, y: e.clientY })
    if (w && recordPlace(w, relationTo(w, boxes()))) { cmd('laser-copy', { via: 'click', in: 'shell', arg: 'place' }).done(); return }
    const text = canvasTargetText({ x: e.clientX, y: e.clientY })
    if (!text) return
    const h = cmd('laser-copy', { via: 'click', in: 'shell', arg: 'canvas' })
    navigator.clipboard.writeText(text).then(() => {
      h.done()
      copiedUntil = Date.now() + 2000
      card.innerHTML = COPIED_HTML
      card.classList.remove('copied'); void card.offsetWidth; card.classList.add('copied')
      card.classList.add('on')
      place({ x: e.clientX, y: e.clientY })
      clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => {
        card.classList.remove('copied')
        copiedUntil = 0
        if (last) show(last)
        else card.textContent = ''
      }, 2000)
    }, () => { h.fail('clipboard-blocked'); useStore.getState().toast("couldn't copy - click once more") })
  }

  canvas.addEventListener('pointermove', onMove, { passive: true })
  canvas.addEventListener('pointerover', onMove, { passive: true })
  canvas.addEventListener('pointerleave', onLeave)
  const offClick = onEmptyClick(canvas, onClick)
  addEventListener('blur', onLeave)
  return () => {
    canvas.removeEventListener('pointermove', onMove)
    canvas.removeEventListener('pointerover', onMove)
    canvas.removeEventListener('pointerleave', onLeave)
    offClick()
    removeEventListener('blur', onLeave)
    clearTimeout(copiedTimer)
    card.remove()
    document.body.classList.remove('sh-targeting')
  }
}
