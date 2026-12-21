import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../../core/geometry/affine'
import { PALLET_STANDARDS } from '../../core/pallet'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { examplePart, type RigGeo } from '../parts/examplePart'
import { mount, partOf } from './fixture'
import { VERTEX_WORDS } from './mesh'

const { head, geometry, materials, behavior } = examplePart<RigGeo>('oip.pallet-dispenser')
const { def } = instantiatePartScript(behavior)
const dispenser = () => mount({ format: PACKAGE_FORMAT, ...head, params: def!.params, behavior, geometry, materials } as PartPackage)

afterEach(clearPackages)

describe('pallet dispenser geometry', () => {
  it('shares both ends of the carriage while keeping the forks on independent links', () => {
    const f = dispenser()
    const { slots, template } = f.machine()
    const carriage = slots.filter(s => s.piece.link === 'carriage')
    expect(carriage).toHaveLength(4)
    expect(new Set(carriage.map(s => s.slot.batch)).size).toBe(2)
    const forks = slots.filter(s => s.piece.link === 'forkE' || s.piece.link === 'forkW')
    expect(forks).toHaveLength(2)
    expect(forks[0]!.slot.batch).toBe(forks[1]!.slot.batch)
    const drawn = template.drawing!.items
    expect(drawn.every(({ spec }) => !spec.collision)).toBe(true)
    expect(new Set(drawn.map(d => d.mesh)).size).toBe(8)
    const triangles = drawn.reduce((n, { mesh, spec }) => n + mesh.indices.length / 3 * (spec.instances?.length ?? 1), 0)
    expect(triangles).toBeLessThanOrEqual(6156)
    f.dispose()
  })

  it('reaches 200 mm into every pallet, clears the cylinders at full stroke and stays inside the footprint', () => {
    const f = dispenser()
    const stroke = geometry.joints.find(j => j.name === 'forkE')!.max
    for (const { value, length } of PALLET_STANDARDS) {
      f.sync(partOf(head.id, { palletSize: value }))
      const { slots } = f.machine()
      const cylinders = slots.filter(s => s.piece.link === 'carriage')
      const caps = cylinders.flatMap(({ piece }) => {
        const v = piece.mesh.vertices
        const ends: number[] = []
        for (let i = 0; i < v.length; i += VERTEX_WORDS) {
          if (v[i + 1]! < 0.13 && Math.abs(v[i + 2]!) < 0.5) ends.push(v[i]!)
        }
        return ends
      })
      expect(Math.max(...caps)).toBeLessThanOrEqual(geometry.bounds!.length / 2)
      for (const { piece } of slots.filter(s => s.piece.link === 'forkE' || s.piece.link === 'forkW')) {
        const sign = piece.link === 'forkE' ? 1 : -1
        const v = piece.mesh.vertices
        let tip = Infinity, bar = 0, rod = 0
        for (let i = 0; i < v.length; i += VERTEX_WORDS) {
          const [x, , z] = apply(piece.local, [v[i]!, v[i + 1]!, v[i + 2]!])
          tip = Math.min(tip, sign * x)
          if (Math.abs(z) >= 0.49) bar = Math.max(bar, sign * x)
          rod = Math.max(rod, sign * x)
        }
        expect(tip).toBeCloseTo(length / 2 - 0.2)
        expect(bar + stroke).toBeLessThan(Math.min(...caps))
        expect(rod).toBeGreaterThan(Math.min(...caps))
        expect(rod + stroke).toBeLessThan(Math.max(...caps))
      }
    }
    f.dispose()
  })
})
