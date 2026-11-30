import { afterEach, describe, expect, it } from 'vitest'
import { Color } from 'three'
import type { CargoShapeRef } from '../../core/frame'
import type { PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { CargoCarve, carveMaterial } from './cargoCarve'
import { ALUMINIUM, carveLookOf } from './carveLook'
import { MARK_ROUGHNESS } from './machinedTexture'

/** a carvable stock whose collider link is `link` (merged over a hidden 0.1 m box) */
function stock(id: string, link: Record<string, unknown>, params: Record<string, unknown> = {}): CargoShapeRef {
  registerPackage({
    id,
    name: id,
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.1, 0.01, 0.1] }, offset: [0, 0, 0], hidden: true, ...link }], joints: [] },
    cargo: { carve: { cell: 0.001 } },
    params,
  } as unknown as PartPackage)
  return { packageId: id, params: {} }
}

describe('carveLookOf', () => {
  afterEach(() => clearPackages())

  it('is bare aluminium when the stock declares no material', () => {
    expect(carveLookOf(stock('t.alu', {}))).toBe(ALUMINIUM)
    expect(ALUMINIUM.metalness).toBe(1)
    expect(ALUMINIUM.roughness).toBeNull()
  })

  it("takes the stock link's colour, metalness and roughness", () => {
    const look = carveLookOf(stock('t.steel', { color: [0.42, 0.44, 0.47], metalness: 0.9, roughness: 0.4 }))
    expect(look.color).toEqual([0.42, 0.44, 0.47])
    expect(look.metalness).toBe(0.9)
    expect(look.roughness).toBe(0.4)
    expect(look.key).not.toBe(ALUMINIUM.key)
  })

  it("reads a colour param off the body's params, else its default, as sRGB", () => {
    const ref = stock('t.param', { colorParam: 'tone' }, { tone: { type: 'color', default: '#b87333' } })
    const brass = new Color('#b87333')
    expect(carveLookOf(ref).color[0]).toBeCloseTo(brass.r, 6)
    // the SDK defaults of a tinted link fill what it leaves out
    expect(carveLookOf(ref).metalness).toBe(0.3)
    const other = carveLookOf({ packageId: 't.param', params: { tone: '#ff0000' } })
    expect(other.color).toEqual([1, 0, 0])
  })

  it('makes the material of the look, the tool-mark map scaled to the declared roughness', () => {
    const steel = carveLookOf(stock('t.mat', { color: [0.4, 0.42, 0.45], metalness: 0.8, roughness: 0.45 }))
    const m = carveMaterial(steel, 0.2)
    expect([m.color.r, m.color.g, m.color.b]).toEqual([0.4, 0.42, 0.45])
    expect(m.metalness).toBe(0.8)
    expect(m.roughness).toBeCloseTo(0.45 / MARK_ROUGHNESS, 6)
    expect(m.roughnessMap).not.toBeNull()
    expect(m.vertexColors).toBe(true)
    const alu = carveMaterial(ALUMINIUM, 0.2)
    expect(alu.roughness).toBe(1)
    expect(alu.metalness).toBe(1)
  })

  it('draws each body of a carvable stock in its own look', () => {
    const steel = stock('t.a', { color: [0.4, 0.42, 0.45], metalness: 0.8 })
    const alu = stock('t.b', {})
    const view = new CargoCarve()
    const frame = {
      count: 2,
      ids: [1, 2],
      kinds: [3, 3],
      shapes: ['a', 'b'],
      shapeRefs: { a: steel, b: alu },
      positions: new Float32Array(6),
      quats: new Float32Array([0, 0, 0, 1, 0, 0, 0, 1]),
    }
    view.apply(frame as never)
    const meshes = view.group.children.filter((c) => c !== view.chips.group) as unknown as { material: { color: Color; metalness: number }[] }[]
    expect(meshes).toHaveLength(2)
    const colors = meshes.map((m) => m.material[0]!.color.r).sort()
    expect(colors[0]).toBeCloseTo(0.4, 6)
    expect(colors[1]).toBeCloseTo(ALUMINIUM.color[0], 6)
    view.dispose()
  })
})
