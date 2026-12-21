import { describe, expect, it } from 'vitest'
import { CUBE } from './mesh'
import { finish, physical, tiled, type Surface, type TextureRef } from './surface'
import { SceneTable, type Instance } from './table'
import { TexturePages } from './texturePages'
import { recordPort } from './fixture'

function setup() {
  const resident = new Map<number, TextureRef | undefined>()
  const uploads: number[] = []
  const pages = new TexturePages((i, ref) => {
    resident.set(i, ref)
    uploads.push(i)
  })
  let id = 0
  const next = () => finish(0xffffff, undefined, 1, { id: ++id })
  return { pages, resident, uploads, next }
}

describe('material texture pages', () => {
  it('binds by resolution, updates mixed mip tails and limits the larger arrays', () => {
    const { pages, uploads, next } = setup()
    const detail = (id: number) => finish(0xffffff, undefined, 1, { id, size: 512 })
    const shared = detail(100)
    const a = pages.bind(next())
    const b = pages.bind(shared)
    const mixed = pages.bind(physical(shared, 0, 1, next().map))
    expect([a.page, b.page, mixed.page]).toEqual([0, 1, 0])
    expect([0, 1, 256, 257].map(i => pages.dimension(i))).toEqual([256, 256, 512, 512])
    uploads.length = 0
    pages.update(shared.map as TextureRef)
    expect(uploads).toEqual([2, 257])
    for (let i = 0; i < 62; i++) expect(pages.bind(detail(101 + i)).page).toBe(1)
    const extra = pages.bind(detail(163))
    expect(extra.page).toBe(2)
    pages.release(extra)
    pages.trim(2)
    expect(pages.bind(next()).page).toBe(0)
    pages.release(b)
    expect(pages.bind(detail(164)).page).toBe(1)
  })

  it('shares one draw per page, including growth and compaction', () => {
    const { pages, resident, next } = setup()
    const table = new SceneTable<number>(1, true)
    table.opening()
    table.textures = pages
    const geometries: { clear: boolean; draws: number; pages?: number[] }[] = []
    const { port } = recordPort()
    port.geometry = (bytes, clear, p) => {
      geometries.push({ clear, draws: new Uint32Array(bytes.buffer)[3]!, pages: p && [...p] })
    }
    const sources = Array.from({ length: 600 }, next)
    const add = (s: Surface, i: number) => table.add(i, CUBE, s)
    const slots = sources.slice(0, 100).map(add)
    table.flush(port)
    slots.push(...sources.slice(100).map(add))
    table.flush(port)
    expect(geometries).toEqual([{ clear: false, draws: 2, pages: [1, 2] }])
    const index = (s: Instance<number>) => s.surface.page! * 256 + Number(s.surface.map)
    for (const [i, s] of slots.entries()) expect(resident.get(index(s))).toBe(sources[i]!.map)
    for (const s of slots.slice(0, 255)) table.remove(s)
    table.releaseUnused()
    table.flush(port)
    expect(geometries.at(-1)).toEqual({ clear: true, draws: 2, pages: [1, 2] })
    for (const [i, s] of slots.entries()) if (i >= 255) expect(resident.get(index(s))).toBe(sources[i]!.map)
    expect(table.audit()).toBeUndefined()
  })

  it('protects later channels on reuse and counts a shared normal and ORM once', () => {
    const { pages, resident, next } = setup()
    const common = next()
    const first = pages.bind(common)
    const another = pages.bind(common)
    pages.release(first)
    const sub = pages.bind(next())
    expect(sub.map).not.toBe(first.map)
    pages.release(another)
    pages.release(sub)
    const color = next()
    const light = next()
    const s = pages.bind({ ...physical(color, 0, 1, common.map, common.map), lightMap: light.map })
    expect(s.normalMap).toBe(first.map)
    expect(s.ormMap).toBe(s.normalMap)
    expect(resident.get(Number(s.map))).toBe(color.map)
    expect(resident.get(Number(s.lightMap))).toBe(light.map)
    expect(resident.get(Number(s.ormMap))).toBe(common.map)
    pages.release(s)
    for (let i = 0; i < 255; i++) expect(pages.bind(next()).page).toBe(0)
    expect(pages.size).toBe(255)
  })

  it('keeps all channels in one array across page boundaries and updates every copy', () => {
    const { pages, next, uploads } = setup()
    const base = tiled(next(), 3, 7, 0.75)
    const a = pages.bind(base)
    for (let i = 0; i < 254; i++) pages.bind(next())
    const b = pages.bind(physical(base, 0, 1, next().map, next().map, next().map))
    expect(b.page).toBe(1)
    expect(b.lightMap).toBe(base.lightMap)
    expect(b.light).toBe(base.light)
    uploads.length = 0
    pages.update(base.map as TextureRef)
    expect(uploads).toEqual([1, 257])
    pages.release(a)
    pages.release(b)
    expect(pages.bind(base).page).toBe(0)
  })

  it('ignores late completions after eviction and reuses cached templates', () => {
    const { pages, resident, next, uploads } = setup()
    const old = next()
    const a = pages.bind(old)
    pages.release(a)
    const replacement = next()
    const b = pages.bind(replacement)
    expect(b.map).toBe(a.map)
    uploads.length = 0
    pages.update(old.map as TextureRef)
    expect(uploads).toEqual([])
    expect(resident.get(Number(b.map))).toBe(replacement.map)
    const restored = pages.bind(old)
    expect(restored.map).not.toBe(b.map)
    expect(resident.get(Number(restored.map))).toBe(old.map)
  })
})
