import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { visibleBox } from './visibleBox'

// The tests run without a page, so an element here is the three things visibleBox reads: its box, its parent and
// its style.
interface Fake {
  parentElement: Fake | null
  style: { position: string; overflowX: string; overflowY: string }
  getBoundingClientRect: () => { left: number; top: number; right: number; bottom: number; width: number; height: number }
}

const body: Fake = { parentElement: null, style: { position: 'static', overflowX: 'visible', overflowY: 'visible' }, getBoundingClientRect: () => ({ left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 }) }

function boxed(box: [left: number, top: number, right: number, bottom: number], parent: Fake = body, style: Partial<Fake['style']> = {}): Fake {
  const [left, top, right, bottom] = box
  return {
    parentElement: parent,
    style: { position: 'static', overflowX: 'visible', overflowY: 'visible', ...style },
    getBoundingClientRect: () => ({ left, top, right, bottom, width: right - left, height: bottom - top }),
  }
}

const box = (el: Fake, margin?: number) => visibleBox(el as unknown as Element, margin)

beforeEach(() => {
  vi.stubGlobal('document', { body })
  vi.stubGlobal('getComputedStyle', (el: Fake) => el.style)
})
afterEach(() => vi.unstubAllGlobals())

describe('visibleBox', () => {
  it('is the whole box of an element nothing cuts off', () => {
    expect(box(boxed([10, 20, 110, 60]), 10)).toEqual({ left: 10, top: 20, width: 100, height: 40 })
  })
  it('cuts a section longer than its scrolling panel to the panel, with room for the ring on the cut sides', () => {
    const panel = boxed([0, 100, 300, 500], body, { overflowY: 'auto' })
    expect(box(boxed([0, 50, 300, 900], panel))).toEqual({ left: 0, top: 100, width: 300, height: 400 })
    expect(box(boxed([0, 50, 300, 900], panel), 10)).toEqual({ left: 0, top: 110, width: 300, height: 380 })
  })
  it('leaves a button whole that sits flush with the edge of its panel', () => {
    const panel = boxed([0, 100, 300, 308], body, { overflowY: 'auto' })
    expect(box(boxed([10, 281, 104, 308.5], panel), 10)).toEqual({ left: 10, top: 281, width: 94, height: 27.5 })
  })
  it('has no box for an element scrolled out of its panel', () => {
    const panel = boxed([0, 100, 300, 500], body, { overflowX: 'hidden', overflowY: 'hidden' })
    expect(box(boxed([0, 600, 300, 630], panel))).toBeNull()
  })
  it('cuts an item scrolled out of a fixed menu that scrolls', () => {
    const menu = boxed([50, 400, 200, 500], body, { position: 'fixed', overflowY: 'auto' })
    expect(box(boxed([50, 520, 200, 540], menu))).toBeNull()
  })
  it('leaves a menu fixed to the window whole, though the panel it opened from scrolls', () => {
    const panel = boxed([0, 600, 300, 700], body, { overflowY: 'auto' })
    const menu = boxed([50, 400, 200, 650], panel, { position: 'fixed' })
    expect(box(boxed([50, 420, 200, 440], menu))).toEqual({ left: 50, top: 420, width: 150, height: 20 })
  })
})
