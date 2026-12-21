import { afterEach, describe, expect, it } from 'vitest'
import { apply } from '../../core/geometry/affine'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { examplePart } from '../parts/examplePart'
import { mount, partOf } from './fixture'
import { VERTEX_WORDS } from './mesh'
import { pair, TILED, TINT, TRIPLANAR } from './surface'

const id = 'oip.roller-conveyor'
function equipment(packageId: string) {
  const { head, geometry, materials, assets, behavior } = examplePart(packageId)
  const { def } = instantiatePartScript(behavior)
  return mount({ format: PACKAGE_FORMAT, ...head, params: def!.params, behavior, geometry, materials, assets } as PartPackage)
}

afterEach(clearPackages)

describe('formed steel', () => {
  it('fits a complete belt and photoeye in the original station triangle budget', () => {
    function triangles(packageId: string) {
      const { behavior } = examplePart(packageId)
      const { def } = instantiatePartScript(behavior)
      const defaults = Object.fromEntries(Object.entries(def!.params!).map(([k, p]) => [k, p.default]))
      const parts = evalPartGeometry(behavior, defaults)!
      expect(parts.length).toBeGreaterThanOrEqual(5)
      return parts.reduce((sum, p) => sum + p.desc.indices.length / 3 * (p.instances?.length ?? 1), 0)
    }
    // Authored meshes before visibility culling. The rig's lamp is a separate box.
    const station = triangles('oip.belt-conveyor') + triangles('oip.diffuse-sensor')
    expect(station).toBeLessThanOrEqual(1396 + 876)
  })

  it('shares one static trim layer on a belt station and keeps fabric scrolling independently', () => {
    const f = equipment('oip.belt-conveyor')
    const hardware = f.machine().slots.filter(s => !s.piece.fabric)
    const fabric = f.machine().slots.filter(s => s.piece.fabric)
    expect(hardware.length).toBeGreaterThan(20)
    expect(fabric.length).toBeGreaterThan(0)
    expect(f.layers.has('/textures/Metal.webp')).toBe(false)
    for (const { slot } of hardware) {
      expect(slot.surface.map).toBe(f.layers.get('/textures/FormedSteel.webp'))
      expect(slot.surface.flags & TRIPLANAR).toBe(0)
    }
    f.advance(0.01, { conveyorSpeeds: { a: 1 } })
    for (const { slot } of fabric) {
      expect(slot.surface.map).toBe(f.layers.get('/textures/BeltFabric.jpg'))
      expect(slot.surface.uvRate).toBe(-1)
    }
    f.dispose()
  })

  it('keeps different webs in one draw with the same texel pitch and a single hardware layer', () => {
    const f = equipment(id)
    f.sync(partOf(id, { length: 3 }), { ...partOf(id, { length: 6 }, 'b'), position: [0, 0, 5] })
    const wall = (name: string) => f.machine(name).slots.find(s => s.piece.link === 'wallL')!.slot
    const a = wall('a'), b = wall('b')
    expect(a.batch).toBe(b.batch)
    const right = f.machine('a').slots.find(s => s.piece.link === 'wallR')!.slot
    expect(right.batch).toBe(a.batch)
    expect(a.batch.mesh.min).toEqual([-0.5, -0.5, -0.5])
    expect(a.batch.mesh.max).toEqual([0.5, 0.5, 2])
    expect(a.surface.flags & (TRIPLANAR | TILED)).toBe(TILED)
    expect(a.surface.lightMap).toBe(pair(-3 / 0.6, 80 / 256))
    expect(b.surface.lightMap).toBe(pair(-6 / 0.6, 80 / 256))
    expect(right.surface.lightMap).toBe(pair(3 / 0.6, 80 / 256))
    const stand = f.machine().slots.filter(s => s.piece.link === 'legs')
    const head = stand.find(s => s.piece.mesh.max[0] > 0.5)!
    const channel = stand.find(s => s.piece.mesh.max[0] === 0.5)!
    for (const item of [head, channel]) expect(item.slot.surface.map).toBe(a.surface.map)
    expect(head.piece.mesh.indices.length / 3).toBe(16)
    expect(channel.piece.mesh.indices.length / 3).toBe(20)
    f.dispose()
  })

  it('mates the roller sections to a belt at different frame and guard heights', () => {
    const f = equipment(id)
    const belt = examplePart('oip.belt-conveyor').behavior
    const point = (y: number, z: number) => [y, Math.abs(z)].map(n => Math.round(n * 1e6)).join('/')
    for (const [height, guardHeight] of [[0.1, 0.06], [0.17, 0.15], [0.6, 0.5]] as const) {
      const params = { frameHeight: height, guardHeight, width: 1, length: 3 }
      f.sync(partOf(id, params))
      const beltParts = evalPartGeometry(belt, { ...params, height, segments: [[3, 0]] })!
      for (const side of ['L', 'R']) {
        for (const finish of ['guard', 'frame']) {
          const links = finish === 'guard' ? ['guard', 'lip'] : ['wall', 'flange']
          const section = new Set<string>()
          for (const link of links) {
            const slot = f.machine().slots.find(s => s.piece.link === link + side)!.slot
            const v = slot.batch.mesh.vertices
            for (let i = 0; i < v.length; i += VERTEX_WORDS) {
              const [, y, z] = apply(slot.model, [v[i]!, v[i + 1]!, v[i + 2]!])
              section.add(point(y, z))
            }
          }
          const p = beltParts.find(part => part.finish === finish)!.desc.positions
          const offset = finish === 'guard' ? 0.51 : 0.5
          for (let i = 0; i < p.length; i += 3) {
            expect(section).toContain(point(p[i + 1]!, offset + p[i + 2]!))
          }
        }
      }
    }
    f.dispose()
  })

  it('ends the roller sheet at the top of the seat, clear of the flange end cap', () => {
    const f = equipment(id)
    for (const guardHeight of [0.06, 0.15, 0.5]) {
      f.sync(partOf(id, { length: 2, guardHeight }))
      const sheets = f.machine().slots.filter(({ piece }) => piece.link === 'guardL' || piece.link === 'guardR')
      expect(sheets).toHaveLength(2)
      for (const { slot, piece } of sheets) {
        expect(apply(slot.model, piece.mesh.min)[1]).toBeCloseTo(0, 6)
        expect(apply(slot.model, piece.mesh.max)[1]).toBeCloseTo(guardHeight, 6)
      }
    }
    f.dispose()
  })

  it('seats a mitred end and a low sensor insert at the same height as the straight sheet', () => {
    const f = equipment(id)
    f.sync(partOf(id, { length: 2, width: 1, guardHeight: 0.06 }))
    const parts = f.machine().template.guards!({
      extents: { mitres: { left: [{ x: 1, c: 1 }], right: [], inner: 0.51 } },
      holes: { left: [[0, 0.025]], right: [] },
    }).filter(p => p.link === 'guardL')
    expect(parts).toHaveLength(3)
    const center = (0.06 - 0.005) / 2
    const end = new Set<number>()
    for (const { local, mesh } of parts) {
      const v = mesh.vertices
      for (let i = 0; i < v.length; i += VERTEX_WORDS) {
        const x = apply(local, [v[i]!, v[i + 1]!, v[i + 2]!])[0]
        if (x > 0.9) end.add(Math.round(x * 1000))
      }
      expect(apply(local, mesh.min)[1] + center).toBeCloseTo(0, 6)
      expect(apply(local, mesh.max)[1] + center).toBeCloseTo(0.06, 6)
    }
    expect(end).toEqual(new Set([995, 1000]))
    f.dispose()
  })

  it.each(['oip.spur-conveyor', 'oip.spur-roller-conveyor'])('%s seats the guard on the flange and retains its collision envelope', packageId => {
    const f = equipment(packageId)
    const machine = f.machine()
    const sheets = machine.template.drawing!.items.filter(p => p.spec.sideGuard)
    expect(sheets).toHaveLength(2)
    for (const { mesh } of sheets) {
      const { slot } = machine.slots.find(m => m.piece.mesh === mesh)!
      expect(mesh.min[1]).toBeCloseTo(-0.005, 6)
      expect(apply(slot.model, mesh.min)[1]).toBeCloseTo(0, 6)
      expect(apply(slot.model, mesh.max)[1]).toBeCloseTo(0.15, 6)
    }
    f.dispose()
  })

  it('keeps the roller stand brackets and knees clear of both folded frame edges', () => {
    const f = equipment(id)
    for (const frameHeight of [0.1, 0.17, 0.6]) {
      f.sync(partOf(id, { frameHeight, width: 1, length: 3, standHeight: 2 }))
      const bottom = -frameHeight - 0.005
      const mounts: number[] = []
      let lip = 0
      for (const { slot, piece } of f.machine().slots) {
        const post = piece.link === 'legs' && piece.mesh.max[0] === 0.5
        if (!post && piece.link !== 'wallL' && piece.link !== 'wallR') continue
        const v = slot.batch.mesh.vertices
        let low = Infinity, high = -Infinity, inside = Infinity
        for (let i = 0; i < v.length; i += VERTEX_WORDS) {
          const [, y, z] = apply(slot.model, [v[i]!, v[i + 1]!, v[i + 2]!])
          if (!post && y < bottom + 0.013) lip = Math.max(lip, Math.abs(z))
          low = Math.min(low, y)
          high = Math.max(high, y)
          inside = Math.min(inside, Math.abs(z))
        }
        if (post && low < bottom && high > bottom + 1e-6) mounts.push(inside)
      }
      expect(lip).toBeCloseTo(0.525, 6)
      expect(mounts).toHaveLength(8)
      for (const z of mounts) expect(z - lip).toBeCloseTo(0.005, 6)
    }
    f.dispose()
  })

  it('rolls the upright grain vertically and keeps the beam and post on the same sheet', () => {
    const f = equipment('oip.rack')
    const piece = (name: string) => f.machine().slots.find(s => s.piece.link === name)!.piece
    const beam = piece('beamFront'), post = piece('postLF')
    expect(beam.surface.map).toBeTruthy()
    expect(beam.surface.map).toBe(post.surface.map)
    for (const [axis, piece] of [beam, post].entries()) {
      const v = piece.mesh.vertices
      for (let i = 0; i < v.length; i += VERTEX_WORDS) expect(v[i + 6]).toBe(v[i + axis])
    }
    f.dispose()
  })

  it('places roller banks at the signed travel when the last command was missed', () => {
    const f = equipment(id)
    const roller = f.machine().slots.find(m => m.piece.grain)!
    const bank = roller.slot.surface.roller!, scale = roller.piece.grain!
    const first = { time: .5, travel: .25, distance: .25, reverse: true }
    const moving = { conveyorSpeeds: { a: -.5 }, conveyorMotion: { a: first } }
    f.advance(.75, moving)
    const angle = f.table.rollers.angle(bank)
    expect(angle).toBeCloseTo(.125 * scale % (2 * Math.PI), 9)
    const stop = { time: 1.5, travel: -.25, distance: .75, reverse: true }
    f.advance(2, { conveyorSpeeds: { a: 0 }, conveyorMotion: { a: stop } })
    expect(f.table.rollers.angle(bank)).toBeCloseTo(-.25 * scale % (2 * Math.PI), 9)
    f.advance(-2, moving)
    expect(f.table.rollers.angle(bank)).toBeCloseTo(angle, 9)
    f.dispose()
  })

  it('shades the bearings and outward sockets without splitting either spinning bank', () => {
    const f = equipment(id)
    const rolling = f.machine().slots.filter(s => s.piece.grain)
    const tubes = rolling.filter(s => s.piece.local[14] === 0)
    const stubs = rolling.filter(s => s.piece.local[14] !== 0)
    expect(tubes.length).toBeGreaterThan(1)
    expect(stubs.length).toBe(2 * tubes.length)
    for (const { piece } of stubs) expect(piece.local[10]! * piece.local[14]!).toBeGreaterThan(0)
    f.advance(0.01, { conveyorSpeeds: { a: 1 } })
    for (const bank of [tubes, stubs]) {
      expect(new Set(bank.map(s => s.slot.batch)).size).toBe(1)
      expect(new Set(bank.map(s => s.slot.surface.roller)).size).toBe(1)
      expect(f.table.rollers.angle(bank[0]!.slot.surface.roller!)).not.toBe(0)
      expect(bank[0]!.piece.surface.flags & TINT).toBe(TINT)
      const packed = new Uint32Array(bank[0]!.piece.mesh.vertices.buffer)
      const colors = new Set<number>()
      for (let i = 10; i < packed.length; i += VERTEX_WORDS) colors.add(packed[i]!)
      expect(colors.size).toBeGreaterThan(2)
      for (const color of colors) expect(color >>> 24).toBe(255)
    }
    const v = stubs[0]!.piece.mesh.vertices
    const socketNormals = new Set<string>()
    for (let i = 0; i < v.length; i += VERTEX_WORDS) {
      const nx = v[i + 3]!, ny = v[i + 4]!
      if (v[i]! * nx + v[i + 1]! * ny < 0) socketNormals.add([nx, ny].join())
    }
    expect(socketNormals.size).toBe(6)
    f.dispose()
  })
})
