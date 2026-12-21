import { describe, expect, it } from 'vitest'
import { linkHalfExtents, rigWorldPoses } from '../../core/rig/rigPose'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import { resolvedBounds } from '../../core/parts/partGeometry'
import type { MeshPart } from '../../core/parts/partApi'
import { examplePart, type RigGeo } from './examplePart'
const { behavior: DIVERTER_BEHAVIOR, geometry: DIVERTER_RIG, head: DIVERTER_HEAD } = examplePart<RigGeo>('oip.diverter')

// The drive housing grows away from the blade. Changing the stroke must keep both tubes seated
// and leave the conveyor mount and blade face in place. Lamp states are in sim/diverterBehavior.test.ts.

const geo = DIVERTER_RIG
const BLADE_FACE = -1.103 // the blade's face at rest: where the push collider's front sits, for every stroke
const link = (name: string) => geo.links.find((l) => l.name === name)!
const parts = (divertDistance: number): MeshPart[] => evalPartGeometry(DIVERTER_BEHAVIOR, { divertDistance }) ?? []
const zRange = (ps: MeshPart[]): [number, number] => {
  const zs = ps.flatMap((p) => p.desc.positions.filter((_, i) => i % 3 === 2))
  return [Math.min(...zs), Math.max(...zs)]
}
const fixed = (ps: MeshPart[]) => ps.filter((p) => p.link === undefined)
// what moves with the blade, along Z in the part frame at extension `reach`
const movingZ = (ps: MeshPart[], material: string, reach: number): [number, number] => {
  const [z0, z1] = zRange(ps.filter((p) => p.link === 'partEnd' && p.material === material))
  const shift = link('partEnd').offset[2] - reach
  return [z0 + shift, z1 + shift]
}

describe('Diverter - a procedural guided pusher', () => {
  it('the push collider rides the moving stage, its face on the blade at rest', () => {
    // a hidden box child of partEnd: a hidden link hides what is drawn on it, so the blade's mesh rides partEnd itself
    const blade = link('blade')
    expect(blade.parent).toBe('partEnd')
    expect(blade.hidden).toBe(true)
    expect(blade.shape).toEqual({ kind: 'box', size: [0.47, 0.4, 0.5] })
    const rest = rigWorldPoses(geo, {}).get('blade')!.pos
    expect(rest[2] - 0.25).toBeCloseTo(BLADE_FACE, 4)
    // and the drawn blade's face (its rubber) is the collider's
    expect(movingZ(parts(0.75), 'rubber', 0)[0]).toBeCloseTo(BLADE_FACE, 4)
  })

  it.each([
    ['retracted', 0],
    ['half @ 0.75 m', 0.375],
    ['full @ 0.75 m', 0.75],
    ['full @ 1.50 m', 1.5],
  ])('the stage moves out by the reach, carrying the collider - %s', (_name, reach) => {
    const poses = rigWorldPoses(geo, { ext3: reach })
    expect(poses.get('partEnd')!.pos[2]).toBeCloseTo(link('partEnd').offset[2] - reach, 5)
    expect(poses.get('blade')!.pos[2] - 0.25).toBeCloseTo(BLADE_FACE - reach, 5)
  })

  it.each([0.1, 0.4, 0.7, 0.75, 1.1, 1.5])('keeps two round tubes seated through a %s m stroke', (S) => {
    const ps = parts(S)
    const [nose, rear] = zRange(fixed(ps).filter((p) => p.material === 'hood'))
    const [base, lip] = movingZ(ps, 'cabinet', 0)
    expect(base).toBeCloseTo(movingZ(ps, 'hood', 0)[1], 5)
    const pos = ps.find((p) => p.link === 'partEnd' && p.material === 'ram')!.desc.positions
    const restZ = link('partEnd').offset[2]
    // Measure each tube separately so a missing or short one cannot hide behind its neighbour.
    for (const x of [-0.13, 0.13]) {
      const zs: number[] = []
      const xs = new Set<number>()
      for (let i = 0; i < pos.length; i += 3) {
        if (pos[i]! * x < 0) continue
        expect(Math.hypot(pos[i]! - x, pos[i + 1]!)).toBeCloseTo(0.032, 5)
        xs.add(pos[i]!)
        zs.push(pos[i + 2]! + restZ)
      }
      expect(xs.size).toBeGreaterThan(4)
      expect(Math.min(...zs)).toBeGreaterThan(base)
      expect(Math.min(...zs)).toBeLessThan(lip)
      expect(Math.max(...zs)).toBeLessThan(rear)
      expect(Math.max(...zs) - S).toBeGreaterThan(nose)
    }
  })

  it.each([[0.1, 0.1], [0.7, 0.8], [1.5, 3]])('keeps the cabinet collider fixed behind the blade at stroke %s and height %s', (divertDistance, standHeight) => {
    const params = { divertDistance, standHeight }
    const housing = link('housing')
    const [hx, hy, hz] = linkHalfExtents(housing, params)
    const pos = (ext3: number) => rigWorldPoses(geo, { ext3 }, undefined, 1, params).get('housing')!.pos
    const [, y, z] = pos(0)
    expect(pos(divertDistance)).toEqual(pos(0))
    expect(hx).toBeCloseTo(0.31)
    expect(y - hy).toBeCloseTo(0.055 - standHeight)
    expect(y + hy).toBeCloseTo(0.64)
    expect(z - hz).toBeCloseTo(-0.98)
    expect(z + hz).toBeCloseTo(divertDistance - 0.521)
  })

  // The footprint is the machine, at every stroke and stand height: its bounds tie width and centre to the stroke and
  // the bottom to the stand (PartBounds.params), so selection, snapping and drop-rest see what is drawn, not a fixed
  // box sized for the longest stroke.
  it.each([
    [0.1, 0.1],
    [0.1, 0.3847],
    [0.75, 0.3847],
    [1.5, 0.3847],
    [1.5, 3],
    [0.65, 0.79],
  ])('its footprint hugs the machine at rest - stroke %s m, stand %s m', (S, stand) => {
    const b = resolvedBounds(geo.bounds!, { divertDistance: S, standHeight: stand })
    const dz = link('partEnd').offset
    const ps = evalPartGeometry(DIVERTER_BEHAVIOR, { divertDistance: S, standHeight: stand }) ?? []
    let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity
    for (const p of ps) {
      // at rest: what rides the blade is drawn in partEnd's frame
      const off = p.link === 'partEnd' ? dz : [0, 0, 0]
      const pos = p.desc.positions
      for (let i = 0; i < pos.length; i += 3) {
        x0 = Math.min(x0, pos[i]! + off[0]!); x1 = Math.max(x1, pos[i]! + off[0]!)
        y0 = Math.min(y0, pos[i + 1]! + off[1]!); y1 = Math.max(y1, pos[i + 1]! + off[1]!)
        z0 = Math.min(z0, pos[i + 2]! + off[2]!); z1 = Math.max(z1, pos[i + 2]! + off[2]!)
      }
    }
    // From the blade face to the back of the enclosure.
    expect(b.centerZ - b.width / 2).toBeCloseTo(z0, 3)
    expect(b.centerZ + b.width / 2).toBeCloseTo(z1, 3)
    expect(z0).toBeCloseTo(BLADE_FACE, 4)
    // vertically: the feet on whatever the stand stands on, the hood's top
    expect(b.bottom).toBeCloseTo(-stand, 6)
    expect(y0).toBeCloseTo(b.bottom, 4)
    expect(y1).toBeLessThanOrEqual(b.top + 1e-6)
    // across: inside the 0.73 m the guard opening is cut to
    expect(Math.max(-x0, x1)).toBeLessThanOrEqual(b.length / 2 + 1e-6)
    expect(b.centerX).toBe(0)
  })

  it('a longer stroke is a longer machine', () => {
    const rears = [0.1, 0.75, 1.5].map((S) => zRange(fixed(parts(S)))[1])
    expect(rears[0]!).toBeLessThan(rears[1]!)
    expect(rears[1]!).toBeLessThan(rears[2]!)
  })

  it('keeps the guard mount at the blade, and the footprint across the lane the guard opening is cut to', () => {
    expect(DIVERTER_HEAD.snap?.mounts?.[0]).toMatchObject({ at: [0, 0, -1.0635], accepts: 'conveyorGuard', face: 'out', opens: true })
    expect(geo.bounds!.length).toBe(0.73)
    // the static fields are the default stroke and stand, for a host that reads bounds without params
    const resolved = resolvedBounds(geo.bounds!, { divertDistance: 0.75, standHeight: 0.3847 })
    const stat = resolvedBounds({ ...geo.bounds!, params: undefined }, {})
    for (const k of ['length', 'width', 'top', 'bottom', 'centerX', 'centerZ'] as const) expect(resolved[k], k).toBeCloseTo(stat[k], 9)
  })
})
