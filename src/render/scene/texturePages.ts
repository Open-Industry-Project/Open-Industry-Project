import { TILED, type Layer, type MapSize, type Surface, type TextureRef } from './surface'

export const PAGE_SIZE = 256
interface Entry {
  texture: TextureRef
  index: number
  uses: number
}

class Page {
  readonly slots = new Map<TextureRef, Entry>()
  private byIndex: Entry[] = []
  private idle = new Set<Entry>()

  constructor(readonly base: number, readonly size: MapSize) {}

  cost(textures: TextureRef[]) {
    let missing = 0, revive = 0
    for (const t of textures) {
      const slot = this.slots.get(t)
      if (!slot) missing++
      else if (!slot.uses) revive++
    }
    // Keep each RGBA mip pyramid array below 128 MiB, including layer zero.
    const limit = this.size === 512 ? 64 : PAGE_SIZE
    return this.slots.size + missing + revive - this.idle.size < limit ? missing : Infinity
  }

  retain(textures: TextureRef[], upload: Upload) {
    // Pin the entire material before reusing any idle layer. Its normal
    // and colour maps can share a layer or have different lifetimes.
    for (const t of textures) {
      const slot = this.slots.get(t)
      if (slot && !slot.uses) this.idle.delete(slot)
    }
    for (const t of textures) {
      let slot = this.slots.get(t)
      if (!slot) {
        const reusable = this.idle.values().next().value
        if (reusable) {
          this.slots.delete(reusable.texture)
          this.idle.delete(reusable)
          slot = reusable
          slot.texture = t
        } else {
          slot = { texture: t, index: this.byIndex.length + 1, uses: 0 }
          this.byIndex.push(slot)
        }
        this.slots.set(t, slot)
        upload(this.base + slot.index, t)
      }
      slot.uses++
    }
  }

  release(index: number) {
    const slot = this.byIndex[index - 1]!
    if (!slot.uses) throw Error('Released an unused texture')
    if (!--slot.uses) this.idle.add(slot)
  }
}

const channels = ['map', 'normalMap', 'ormMap', 'emissionMap', 'lightMap'] as const
type Upload = (layer: number, texture: TextureRef | undefined) => void

/** Each draw samples one array. Multiple maps on one surface stay together. */
export class TexturePages {
  private pages: Page[] = []

  constructor(private upload: Upload, private free?: (firstUnused: number) => void) {}

  bind(surface: Surface): Surface {
    if (!surface.map && !surface.normalMap && !surface.ormMap && !surface.emissionMap && !surface.lightMap) return surface
    const textures: TextureRef[] = []
    for (const name of channels) {
      if (name === 'lightMap' && (surface.flags & TILED)) break
      const ref = surface[name]
      if (typeof ref === 'object') {
        if (!textures.includes(ref)) textures.push(ref)
      } else if (ref) throw Error('An instance must bind the original material')
    }
    if (!textures.length) return surface
    // Every channel of a material must fit the same draw. A mixed set uses
    // the common mip tail, so no layer ever needs upsampling here.
    const size = textures.every(t => t.size === 512) ? 512 : 256
    let best = Infinity
    let index = this.pages.length
    for (let i = 0; i < this.pages.length; i++) {
      if (this.pages[i]!.size !== size) continue
      const cost = this.pages[i]!.cost(textures)
      if (cost < best) {
        best = cost
        index = i
        if (!cost) break
      }
    }
    let page = this.pages[index]
    if (!page) {
      page = new Page(index * PAGE_SIZE, size)
      this.pages.push(page)
      this.upload(page.base, undefined)
    }
    page.retain(textures, this.upload)
    const slot = (v: Layer | undefined) => typeof v === 'object' ? page.slots.get(v)!.index : v
    return { ...surface, page: index, map: slot(surface.map)!, normalMap: slot(surface.normalMap),
      ormMap: slot(surface.ormMap), emissionMap: slot(surface.emissionMap), lightMap: slot(surface.lightMap)! }
  }

  release(surface: Surface) {
    if (surface.page === undefined) return
    const page = this.pages[surface.page]!
    for (let i = 0; i < channels.length; i++) {
      if (channels[i] === 'lightMap' && (surface.flags & TILED)) break
      const value = surface[channels[i]!]
      if (!value || typeof value !== 'number') continue
      let seen = false
      for (let j = 0; j < i; j++) if (surface[channels[j]!] === value) seen = true
      if (!seen) page.release(value)
    }
  }

  update(texture: TextureRef) {
    for (const page of this.pages) {
      const slot = page.slots.get(texture)
      if (slot) this.upload(page.base + slot.index, texture)
    }
  }

  trim(count: number) {
    if (count >= this.pages.length) return
    this.pages.length = count
    this.free?.(count * PAGE_SIZE)
  }

  dimension(layer: number) { return this.pages[layer >>> 8]!.size }

  get size() {
    let n = 0
    for (const page of this.pages) n += page.slots.size
    return n
  }

  *entries(): Iterable<[TextureRef, number]> {
    for (const page of this.pages) for (const [t, slot] of page.slots) yield [t, page.base + slot.index]
  }
}
