import { describe, expect, it } from 'vitest'
import { fromTRS, ident } from '../core/geometry/affine'
import { qFromAxisAngle } from '../core/rig/rigPose'
import { defaultBuilding, emptyScene } from '../core/scene/scene'
import { Assets } from './scene/assets'
import { recordPort, testFactory } from './scene/fixture'
import { CUBE, mesh, VERTEX_WORDS } from './scene/mesh'
import type { Model } from './scene/model'
import type { Piece } from './scene/piece'
import { combine, product } from './scene/product'
import { CAST, finish, FRONT, physical, RECEIVE, SHELL, TINT, TRIPLANAR, WORLD } from './scene/surface'
import type { Template } from './scene/templates'
import { Warehouse } from './scene/warehouse'

const white = finish(0xffffff)
const part = (x: number, surface = white): Piece => ({ mesh: CUBE, surface, local: fromTRS([x, 0, 0]), link: 'case' })
const sku = (...pieces: Piece[]): Template => ({ pieces, models: [], params: {}, indices: new Map(), scale: 1, incline: 0, idle: {} })

describe('rigid product geometry', () => {
  it('retains all triangles, indexes and transformed bounds in a shared mesh', () => {
    const pieces = [part(1), part(-1), part(3)]
    const compiled = product(sku(...pieces), 'paint')
    expect(compiled.parts).toHaveLength(1)
    const shape = compiled.parts[0]!.mesh
    expect(shape.min).toEqual([-1.5, -0.5, -0.5])
    expect(shape.max).toEqual([3.5, 0.5, 0.5])
    expect(shape.indices).toHaveLength(3 * CUBE.indices.length)
    for (let i = 0; i < pieces.length; i++) {
      expect([...shape.indices.slice(i * 36, i * 36 + 36)]).toEqual([...CUBE.indices].map(j => j + 24 * i))
    }
    expect(compiled.parts[0]!.link).toBe('case')
    expect(CUBE.min).toEqual([-0.5, -0.5, -0.5])
  })

  it('retains both UV sets, vertex alpha and linear colours across mixed indexed inputs', () => {
    const detail = mesh({
      positions: [0, 0, 0, 1, 0, 0, 0, 1, 0],
      uvs: [0.2, 0.25, 0.3, 0.5, 0.8, 0.5],
      lightUvs: [0.75, 0.4, 0.25, 0.1, 0.4, 0.2],
      colors: [1, 0.4, 0.7, 0.5, 0.2, 0.1, 0, 1, 0.1, 0.6, 0.8, 0.2],
    })
    const joined = combine([part(0), { mesh: detail, local: fromTRS([0, 2, 0]) }])
    expect([...joined.indices.slice(-3)]).toEqual([24, 25, 26])
    const input = new Uint32Array(detail.vertices.buffer)
    const words = new Uint32Array(joined.vertices.buffer, CUBE.vertices.byteLength)
    for (let i = 0; i < input.length; i += VERTEX_WORDS) expect(words.slice(i + 6, i + 11)).toEqual(input.slice(i + 6, i + 11))
    expect(words[10]! >>> 24).toBe(128)
  })

  it('transforms normals by the cofactor for nonuniform scales and rotations', () => {
    const wedge = mesh({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 1] })
    const rotation = qFromAxisAngle([0, 1, 0], Math.PI / 2)
    const shape = combine([{ mesh: wedge, local: fromTRS([1, 2, 3], rotation, [3, 4, 2]) }])
    const [, , , nx, ny, nz] = shape.vertices
    expect(nx).toBeCloseTo(2 / Math.sqrt(5), 6)
    expect(ny).toBeCloseTo(-1 / Math.sqrt(5), 6)
    expect(nz).toBeCloseTo(0, 6)
  })

  it.each([
    ['cast', finish(0xffffff, FRONT | RECEIVE)],
    ['shading', finish(0xffffff, FRONT | CAST)],
    ['colours', finish(0xffffff, FRONT | CAST | RECEIVE | TINT)],
    ['transparent', finish(0xffffff, undefined, 0.5)],
    ['paint channel', { ...white, tintParam: 'paint' }],
    ['light map', { ...white, lightMap: 1 }],
    ['texture', { ...white, map: { id: 1 } }],
  ] as const)('separates a distinct %s without splitting copies with the same finish', (_, surface) => {
    const result = product(sku(part(0), part(1, surface), part(2, { ...surface })), 'paint')
    expect(result.parts).toHaveLength(2)
    expect(result.parts[0]!.mesh).toBe(CUBE)
    expect(result.parts[1]!.mesh.indices).toHaveLength(72)
  })

  it('distinguishes every packed map and the authored physical parameters', () => {
    const base = { ...white, map: { id: 1 } }
    const a = { id: 2 }, b = { id: 3 }, c = { id: 4 }
    const layers = [
      physical(base, 0.2, 0.4, a, b, c), physical(base, 0.2, 0.4, b, b, c),
      physical(base, 0.2, 0.4, a, a, c), physical(base, 0.2, 0.4, a, b, a),
      physical(base, 0.2, 0.7, a, b, c), physical(base, 0.9, 0.4, a, b, c),
    ]
    expect(product(sku(...layers.map((s, i) => part(i, s))), '').parts).toHaveLength(layers.length)
  })

  it('keeps object-space texture coordinates local and can combine world-space finishes', () => {
    for (const world of [true, false]) {
      const surface = finish(0xffffff, TRIPLANAR | (world ? WORLD : 0), 1, 1)
      const pieces = product(sku(part(1, surface), part(2, surface)), '').parts
      expect(pieces).toHaveLength(world ? 1 : 2)
      if (!world) expect(pieces.map(p => p.local![12])).toEqual([1, 2])
    }
  })

  it('skips collision volumes and preserves the model after an asynchronous decode', async () => {
    const source = sku({ ...part(0), volume: 'solid' })
    source.models.push(Promise.resolve([part(-1), part(3)]))
    const result = product(source, '')
    expect(result.parts).toEqual([])
    const pieces = await result.models[0]!
    expect(pieces).toHaveLength(1)
    expect(pieces[0]!.mesh.min[0]).toBe(-1.5)
    expect(pieces[0]!.mesh.max[0]).toBe(3.5)
  })
})

class Modules extends Assets {
  transform = ident()
  override async model(file: string): Promise<Model> {
    const name = file.includes('Roof') ? 'Roof_01' : 'Wall_01'
    return {
      nodes: [{ name, matrix: this.transform, children: [], mesh: 0 }], roots: [0], images: [],
      meshes: [[{ mesh: CUBE, tint: false, material: { name, color: [1, 1, 1], alpha: 1,
        metalness: 0, roughness: 1, doubleSided: false, unlit: false, blend: false } }]],
    }
  }
}

async function warehouse(modules = new Modules()) {
  const f = testFactory(modules)
  const { assets, textures } = f.factory.templates
  const hall = new Warehouse(f.table, assets, textures, () => {})
  const scene = emptyScene()
  const b = defaultBuilding('b')
  b.params = { ...b.params, lengthSections: 3, widthSections: 2, rules: [], roofVisible: true }
  hall.sync({ ...scene, parts: [b] }, new Set())
  await hall.loading
  const { events, port } = recordPort()
  f.table.flush(port)
  events.length = 0
  return { ...f, hall, scene, b, port, events }
}

describe('static warehouse draws', () => {
  it('keeps dark flashing separate from the coated face in one wall draw', async () => {
    const modules = new Modules()
    modules.transform = fromTRS([5, 0.28, 0], undefined, [10, 0.13, 0.25])
    const f = await warehouse(modules)
    const wall = [...f.hall.instances()].find(s => s.surface.lightMap && (s.surface.flags & SHELL))!
    const v = wall.batch.mesh.vertices
    let flashing = 0
    for (let i = 0; i < v.length; i += VERTEX_WORDS) {
      if (v[i + 6] === 0 && v[i + 7] === 0) flashing++
    }
    expect(flashing).toBeGreaterThan(0)
    expect(flashing).toBeLessThan(v.length / VERTEX_WORDS)
    f.hall.dispose()
    f.dispose()
  })

  it('projects panel courses in decoded metres and leaves baked UVs intact', async () => {
    const modules = new Modules()
    modules.transform = fromTRS([5, 6, 0], undefined, [10, 12, 0.25])
    const f = await warehouse(modules)
    const wall = [...f.hall.instances()].find(s => s.surface.lightMap && (s.surface.flags & SHELL))!
    const v = wall.batch.mesh.vertices
    for (let i = 0; i < v.length; i += VERTEX_WORDS) {
      expect(v[i + 6]).toBeCloseTo((5 + 10 * v[i]!) / 2.5)
      expect(v[i + 7]).toBeCloseTo(12 * v[i + 1]! / 1.5625)
      expect(v.slice(i + 8, i + 10)).toEqual(CUBE.vertices.slice(i + 8, i + 10))
    }
    f.hall.dispose()
    f.dispose()
  })

  it('retains independent roof visibility after joining repeated shapes', async () => {
    const f = await warehouse()
    const all = [...f.hall.instances()]
    const before = all.filter(s => s.visible)
    expect(before.length).toBeGreaterThan(10)
    expect(new Set(before.map(s => s.batch)).size).toBeLessThan(before.length)
    f.hall.update([0, 100, 0], [0, -1, 0], false, 0)
    const hidden = all.filter(s => !s.visible)
    expect(hidden.length).toBeGreaterThan(0)
    expect(hidden.length).toBeLessThan(before.length)
    f.hall.update([0, 0, 0], [0, 0, 1], false, 0)
    expect(all.every(s => s.visible)).toBe(true)
    f.table.flush(f.port)
    expect(f.events.map(e => (e as string[])[0])).toEqual(['pose'])
    f.hall.dispose()
    f.dispose()
  })

  it('moves a whole building without resending meshes or changing membership', async () => {
    const f = await warehouse()
    const slots = [...f.hall.instances()]
    const x = slots.map(s => s.model[12]!)
    f.hall.sync({ ...f.scene, parts: [{ ...f.b, position: [2, 0, 0] }] }, new Set())
    f.table.flush(f.port)
    expect(f.events.map(e => (e as string[])[0])).toEqual(['pose'])
    for (const [i, s] of [...f.hall.instances()].entries()) {
      expect(s).toBe(slots[i])
      expect(s.model[12]).toBeCloseTo(x[i]! + 2)
    }
    f.hall.sync({ ...f.scene, parts: [f.b] }, new Set(['b']))
    expect([...f.table.visible()]).toHaveLength(0)
    f.hall.dispose()
    f.dispose()
  })

  it('replaces the old layout on resize, with no orphan rows or removed owners', async () => {
    const f = await warehouse()
    const before = [...f.hall.instances()]
    const b = { ...f.b, params: { ...f.b.params, lengthSections: 7 } }
    f.hall.sync({ ...f.scene, parts: [b] }, new Set())
    await f.hall.loading
    f.table.flush(f.port)
    const after = new Set(f.hall.instances())
    expect(after.size).toBeGreaterThan(before.length)
    expect(before.every(item => !after.has(item))).toBe(true)
    expect(f.table.stats.instances).toBe(after.size)
    expect(f.table.audit()).toBeUndefined()
    f.hall.dispose()
    expect(f.table.stats.instances).toBe(0)
    f.dispose()
  })
})
