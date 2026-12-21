import { describe, expect, it } from 'vitest'
import { resolvedBoxSize, resolvedOffset } from '../../core/rig/rigPose'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import { examplePart, type RigGeo } from './examplePart'
const { geometry: TURNTABLE_RIG, behavior: TURNTABLE_BEHAVIOR } = examplePart<RigGeo>('oip.turntable-conveyor')

// The Turntable, authored as a custom part (examples/parts/turntable-conveyor), is the 3rd converged conveyor:
// rotate → align → convey. This pins the rig - a width-parametric deck
// disc on a continuous revolute Y 'rotate' joint, a hidden `conveys` lane box on top (the cargo surface),
// decorative drum + rollers that rotate with the deck, static legs.

const geo = TURNTABLE_RIG
const link = (name: string) => geo.links.find((l) => l.name === name)!
// The round roller bed, frames and bolt ring drawn on the deck's roller frame.
const bed = (width = 1.524): MeshPart[] => {
  const parts = evalPartGeometry(TURNTABLE_BEHAVIOR, { width } as never)
  if (!parts) throw new Error('turntable geometry() returned no parts')
  return parts
}
const ROLLER_TEMPLATE_BODY = 2 * 0.9371 // the kit's tube, rim to rim, in its native units

describe('Turntable custom-part rig - conveying datum, rollers, skirt clearance and rim washers', () => {
  // The main regression this file guards. A neighbour butts the plate rim (conveyorLocalEnds returns ±radius
  // for a rotating deck), the roller fan is drawn to the rim, and conveyingSurfaceAt reports a flat surface
  // over the whole platter, so the conveying bodies have to reach the rim too. A width×width square lane
  // would not: a 0.25·width band inside the rim would have no collider at the datum, with the deck plate
  // 72 mm below as the next thing down. A 0.4 m case would drop into it, tilt 17° and jam there; a pallet
  // long enough to bridge it would hop over the lane's 60 mm lip. Walk the datum out from the
  // pivot along both axes (the deck turns, so the outfeed seam is as real as the infeed one) and require
  // unbroken cover to the rim.
  it('the conveying surface reaches the plate rim on both axes with no gap at the cargo datum', () => {
    for (const width of [0.6, 1.524, 2.4]) {
      const radius = (width * 1.5) / 2
      // every conveying box as a part-local XZ rect, resolved at this width
      const rects = geo.links.filter((l) => l.conveys && l.shape.kind === 'box').map((l) => {
        if (l.shape.kind !== 'box') throw new Error('unreachable')
        const size = resolvedBoxSize(l.shape.size, l.shape.sizeParams, { width })
        const off = resolvedOffset(l.offset, l.offsetParams, { width })
        return { x0: off[0] - size[0] / 2, x1: off[0] + size[0] / 2, z0: off[2] - size[2] / 2, z1: off[2] + size[2] / 2, top: off[1] + size[1] / 2 }
      })
      expect(rects.every((r) => Math.abs(r.top) < 1e-9)).toBe(true) // one datum plane, or cargo steps between them
      const covered = (x: number, z: number) => rects.some((r) => x >= r.x0 - 1e-9 && x <= r.x1 + 1e-9 && z >= r.z0 - 1e-9 && z <= r.z1 + 1e-9)
      for (let i = 0; i <= 200; i++) {
        const d = (radius * i) / 200
        expect(covered(d, 0)).toBe(true)   // out to the +x rim (the home infeed/outfeed seam)
        expect(covered(-d, 0)).toBe(true)  // and the −x one
        expect(covered(0, d)).toBe(true)   // the cross axis, where a 90° index hands the load over
        expect(covered(0, -d)).toBe(true)
      }
      // and it stops ON the rim: past it is the neighbour's own deck, and two coplanar conveyor bodies
      // fighting one contact is the bug this shape avoids.
      expect(covered(radius + 0.01, 0)).toBe(false)
      expect(covered(0, radius + 0.01)).toBe(false)
    }
  })

  it('the deck disc top sits below the lane surface (the static lane owns the cargo contact)', () => {
    const deck = link('deck')
    if (deck.shape.kind !== 'cylinder') throw new Error('deck is not a cylinder')
    // coplanar tops would fight for the contact (sim/rigBuild.ts buildRigBodies note); built-in plate-below-datum parity
    expect(deck.offset[1] + deck.shape.height / 2).toBeLessThan(-1e-3)
  })

  it('chord-clips the round roller bed to the plate circle and returns the roller group to the y=0 datum', () => {
    const roller = link('roller')
    const parts = bed()
    for (const p of parts) expect(p.link).toBe('roller') // every piece rides the deck
    const tubes = parts.find((p) => p.finish === 'roller' && p.instances)!
    expect(tubes.spin).toEqual({ axis: [0, 0, -1], radius: 0.04, speed: 'rollerSpeed' })
    const xs = tubes.instances!.map((i) => i.position[0])
    const lens = tubes.instances!.map((i) => i.scale![2] * ROLLER_TEMPLATE_BODY)
    const width = 1.524, rBed = (width * 1.5) / 2 - 0.06
    for (let i = 0; i < xs.length; i++) {
      expect(Math.round(xs[i]! / 0.13) * 0.13).toBeCloseTo(xs[i]!, 9) // on the pitch
      expect(lens[i]! / 2).toBeCloseTo(Math.min(width / 2, Math.sqrt(rBed * rBed - xs[i]! * xs[i]!)), 9) // chord-clipped
    }
    expect(Math.max(...lens)).toBeCloseTo(width, 9) // the middle rollers span the lane
    expect(Math.min(...lens)).toBeLessThan(width / 2) // the rim rollers taper
    // the deck plate top sits at −1.8·radius so the heavy rollers (top at the y=0 datum) sit proud, not sunken -
    // the roller group is offset back up to the datum (cancelling the deck's own drop) so its bed sits there.
    const deck = link('deck')
    if (deck.shape.kind !== 'cylinder') throw new Error('deck is not a cylinder')
    expect(deck.offset[1] + deck.shape.height / 2).toBeCloseTo(-1.8 * 0.04, 6) // plate top = _plate_top_y(heavy)
    expect(roller.offset[1]).toBeCloseTo(-deck.offset[1], 6) // roller group returns to the y=0 cargo datum
  })

  it('seats the feet above the floor and keeps the rotating skirt outside all four posts', () => {
    for (const width of [0.3, 0.6, 1.524, 2.4]) for (const standHeight of [0.2, 0.32, 1, 2.4]) {
      const params = { width, standHeight }
      const foot = link('foot0')
      if (foot.shape.kind !== 'box') throw new Error('Expected foot plate')
      const [x, y, z] = resolvedOffset(foot.offset, foot.offsetParams, params)
      const [dx, dy, dz] = resolvedBoxSize(foot.shape.size, foot.shape.sizeParams, params)
      expect(x - dx / 2).toBeGreaterThan(0)
      expect(z - dz / 2).toBeGreaterThan(0)
      expect(y - dy / 2).toBeCloseTo(-standHeight, 7)
      const parts = evalPartGeometry(TURNTABLE_BEHAVIOR, params)!
      const skirt = parts.find(p => p.finish === 'frame' && !p.instances)
      if (standHeight === 0.2) {
        expect(skirt).toBeUndefined()
        continue
      }
      const vertices = skirt!.desc.positions
      let innerRadius = Infinity, bottom = Infinity
      for (let i = 0; i < vertices.length; i += 3) {
        innerRadius = Math.min(innerRadius, Math.hypot(vertices[i]!, vertices[i + 2]!))
        bottom = Math.min(bottom, vertices[i + 1]!)
      }
      expect(innerRadius).toBeGreaterThan(Math.hypot(x + 0.05, z + 0.05))
      expect(bottom).toBeCloseTo(Math.max(-0.5, 0.05 - standHeight), 6)
    }
  })

  it('seats each rim washer on a flat and keeps a clear drive connection to the centre roller', () => {
    for (const width of [0.3, 0.4, 0.85, 1.524, 1.6, 2.4]) {
      const parts = bed(width)
      const bolts = parts.find(p => p.finish === 'bolt')!.instances!
      const tubes = parts.find(p => p.finish === 'roller')!.instances!
      const bearings = bolts.filter(b => b.position[1] === -0.04)
      expect(bearings).toHaveLength(tubes.length * 2 - 1)
      expect(bearings.some(b => b.position[0] === 0 && b.position[2] > 0)).toBe(false)
      for (const b of bolts.filter(b => b.position[1] < -0.1)) {
        const [x, , z] = b.position
        const sector = Math.atan2(z, x) * 16 / Math.PI
        expect(sector - Math.floor(sector)).toBeCloseTo(0.5, 6)
        expect(Math.hypot(x, z) - b.scale![2] / 2).toBeCloseTo(0.75 * width * Math.cos(Math.PI / 32), 6)
      }
    }
  })

  it('draws two side rails plus end brackets for every tapered roller across widths', () => {
    for (const width of [0.6, 1.524, 2.4]) {
      const parts = bed(width)
      const frames = parts.find((p) => p.finish === 'frame')!
      const tubes = parts.find((p) => p.finish === 'roller' && p.instances)!
      const tapered = tubes.instances!.filter((i) => i.scale![2] * ROLLER_TEMPLATE_BODY < width - 0.02).length
      expect(frames.instances!.length).toBe(2 + 2 * tapered) // two side rails + a bracket at each end of a tapered roller
      expect(parts.find((p) => p.finish === 'bolt')!.instances!.length).toBeGreaterThanOrEqual(8) // the rim bolt ring
    }
  })
})
