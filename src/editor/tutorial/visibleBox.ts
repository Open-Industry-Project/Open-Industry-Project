// The part of an element that is on screen, for the ring the tour overlay draws round it.

export interface Box {
  left: number
  top: number
  width: number
  height: number
}

// What cuts an element off: the boxes around it that scroll or hide what does not fit. Asked on every frame, so the
// answer is kept per element.
const clippers = new WeakMap<Element, Element[]>()
function clippersOf(el: Element): Element[] {
  let held = clippers.get(el)
  if (!held) {
    held = []
    for (let at: Element | null = el; at && at !== document.body; at = at.parentElement) {
      const style = getComputedStyle(at)
      if (at !== el && (style.overflowX !== 'visible' || style.overflowY !== 'visible')) held.push(at)
      // a menu fixed to the window is cut by itself when it scrolls, not by the panel it was opened from
      if (style.position === 'fixed') break
    }
    clippers.set(el, held)
  }
  return held
}

/** An element scrolled to the edge of its panel sits a fraction of a pixel past it. That is not being cut off. */
const FLUSH = 2

/**
 * An element's box, cut to every box around it that scrolls. A section longer than its panel would otherwise be
 * ringed over the panels beside it. A side that was cut is moved in by `margin`, the room the ring takes outside the
 * box, so the ring stays inside the panel there. Null when none of the element shows.
 */
export function visibleBox(el: Element, margin = 0): Box | null {
  const r = el.getBoundingClientRect()
  if (r.width <= 0 || r.height <= 0) return null
  let left = r.left
  let top = r.top
  let right = r.right
  let bottom = r.bottom
  for (const up of clippersOf(el)) {
    const c = up.getBoundingClientRect()
    if (c.left > r.left + FLUSH) left = Math.max(left, c.left + margin)
    if (c.top > r.top + FLUSH) top = Math.max(top, c.top + margin)
    if (c.right < r.right - FLUSH) right = Math.min(right, c.right - margin)
    if (c.bottom < r.bottom - FLUSH) bottom = Math.min(bottom, c.bottom - margin)
  }
  return right - left > 0 && bottom - top > 0 ? { left, top, width: right - left, height: bottom - top } : null
}
