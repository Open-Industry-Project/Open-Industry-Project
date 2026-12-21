import type { Layer } from '../scene/surface'
import type { Font, Glyph } from '../scene/labels'

const side = 256
const cell = 42
const columns = Math.floor(side / cell)
const count = columns * columns
const em = 29

function page() {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = side
  // The atlas reads this page at every mip level. Keep filtering consistent
  // across browsers that choose different canvas acceleration defaults.
  return canvas.getContext('2d', { willReadFrequently: true })!
}

export class GlyphPages implements Font {
  private glyphs = new Map<string, Glyph>()
  private ctx?: CanvasRenderingContext2D
  private plateLayer: Layer = 0

  constructor(private paint: (key: string, canvas: HTMLCanvasElement) => Layer) {}

  plate() {
    if (!this.plateLayer) {
      const ctx = page()
      ctx.fillStyle = '#e9e9e6'
      ctx.fillRect(0, 0, side, side)
      ctx.strokeStyle = '#8d8f92'
      ctx.lineWidth = 6
      ctx.strokeRect(3, 3, side - 6, side - 6)
      this.plateLayer = this.paint('plate', ctx.canvas)
    }
    return this.plateLayer
  }

  glyph(ch: string) {
    const found = this.glyphs.get(ch)
    if (found) return found
    const i = this.glyphs.size % count
    if (!i) this.ctx = page()
    const ctx = this.ctx!
    const x = i % columns * cell, y = Math.floor(i / columns) * cell
    ctx.fillStyle = 'white'
    ctx.textAlign = 'center'
    ctx.textBaseline = 'middle'
    ctx.font = 'bold ' + em + 'px ui-sans-serif, system-ui, sans-serif'
    const advance = Math.min(cell - 4, ctx.measureText(ch).width) / em
    ctx.fillText(ch, x + cell / 2, y + cell / 2 + 1, cell - 4)
    const layer = this.paint('glyphs:' + Math.floor(this.glyphs.size / count), ctx.canvas)
    const glyph: Glyph = {
      advance, size: (cell - 2) / em, layer,
      uv: [(cell - 2) / side, (cell - 2) / side, (x + 1) / side, (y + 1) / side],
    }
    this.glyphs.set(ch, glyph)
    return glyph
  }
}
