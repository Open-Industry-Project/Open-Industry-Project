import { describe, expect, it } from 'vitest'
import { rigWorldPoses } from '../../core/rig/rigPose'
import { instantiatePartScript } from '../../core/parts/partScript'
import { AGV_LOAD_AHEAD, AGV_TINE_HEEL, AGV_TINE_LENGTH, AGV_TINE_OFFSET, AGV_TINE_RISE, AGV_TINE_THICKNESS, AGV_TINE_WIDTH } from '../../core/types'
import { examplePart, type RigGeo } from './examplePart'
const { geometry: AGV_RIG, behavior: AGV_BEHAVIOR } = examplePart<RigGeo>('oip.agv')

// The fork-lift AGV, authored as a custom part (examples/parts/agv), is the 3rd converged manipulator and the
// test of C-drive (root motion): a mobile chassis that navigates whole-body waypoints + a prismatic fork lift +
// a grab point. It renders from the real AGV.glb assembled like the built-in renderer (render/parts/agv.ts):
// per-node mesh links, the forks riding the 'lift' joint, the mast piston + four rolling wheels on cosmetic
// self-driven joints. This pins the rig's kinematics: the gripper rides up with 'lift' at the built-in's carry
// point (GRIPPER_OFFSET y 0.55, 1.25 toward the forks; reach AGV_PICKUP_REACH), the grab point is a body-less
// frame at the +X nose (the drive-forward direction - the one deliberate divergence from the built-in's
// forks-trail frame), and the beacon is emissive. The 180°-flipped GLB frame maps native (x, z) → part (−z, x).

const geo = AGV_RIG
// gripper = carriage[0.75, 0.1, 0] + lift(Y) → gripper[+0.5, +0.45], so world y = 0.55 + lift, x = 1.25 (nose)
const gripperAt = (lift: number): readonly number[] => rigWorldPoses(geo, { lift }, undefined, 1, {}).get('gripper')!.pos

describe('AGV custom-part rig - lift FK, grab zone and fork blade alignment', () => {
  it.each([0, 0.6, 1.2])('the gripper rides up with the lift command - lift %s m', (lift) => {
    const g = gripperAt(lift)
    expect(g[1]).toBeCloseTo(0.55 + lift, 6) // the built-in carry height (GRIPPER_OFFSET y 0.55) + the lift
    expect(g[0]).toBeCloseTo(1.25, 6) // at the +X nose (the built-in's 1.25 toward the forks), independent of lift
    expect(g[2]).toBeCloseTo(0, 6) // centred across the width
  })

  it('the grab point is a body-less frame at the nose with the built-in pickup reach; hidden tines carry cargo', () => {
    const gripper = geo.links.find((l) => l.name === 'gripper')!
    expect(gripper.shape.kind).toBe('frame') // grab point = frame (no body)
    // The pickup volume is the fork zone below. A grabRadius beside it would never be read (the sim uses the
    // zone whenever there is one), so it is not declared: a knob that does nothing invites tuning it.
    expect(gripper.grip?.zone).toBeTruthy()
    expect(gripper.grip?.radius).toBeUndefined()
    // C-multigrab: the fork volume lifts a pallet and its stack as one rigid load (boxes merely resting on a
    // kinematically-driven pallet slide off as it turns), since the volume spans the whole load.
    // Sized to a loaded EUR pallet 3 layers tall and centred on where a load rides. Pin the coverage rather than
    // the literals: capture is by body centre, so the zone must span the whole stack. A zone that clips its near
    // edge silently leaves those cases ungrabbed to slide off at the first turn.
    expect(gripper.grip?.zone?.size).toEqual([AGV_TINE_LENGTH, 2.4, 1.4])
    const [zx, half] = [gripper.grip!.zone!.offset![0]!, gripper.grip!.zone!.size[0] / 2]
    const GRIPPER_X = 1.25 // the gripper frame, in part-local x: carriage 0.75 + link 0.5
    // along the blade the zone matches the blade, heel to tip, which is exactly what a fork can be holding
    expect(zx - half + GRIPPER_X).toBeCloseTo(AGV_TINE_HEEL, 9)
    expect(zx + half + GRIPPER_X).toBeCloseTo(AGV_TINE_HEEL + AGV_TINE_LENGTH, 9)
    // ...which is enough to span a 3-layer stack riding at AGV_LOAD_AHEAD (outermost case centre ~0.31 m out)
    const loadAt = AGV_LOAD_AHEAD - GRIPPER_X
    expect(zx - half).toBeLessThan(loadAt - 0.35)
    expect(zx + half).toBeGreaterThan(loadAt + 0.35)
  })

  // The collision tine is the one link that cannot be a loose approximation of its mesh: it has to fit inside a
  // pallet's fork pocket. A 0.1-thick slab for a 0.051 blade would put its top face 46 mm above the real one,
  // so a pallet "on the forks" would float clear of them and no truck could enter a load.
  // core/types owns the numbers, the rig declares them, this pins the two
  // together, and core/palletForkFit.test.ts asserts they still fit the pocket.
  it('the hidden tines are the blade - core AGV_TINE_* geometry, sitting where AGV_Forks sits', () => {
    for (const [name, sign] of [['tineL', -1], ['tineR', 1]] as const) {
      const tine = geo.links.find((l) => l.name === name)!
      expect(tine.shape.kind).toBe('box') // a real collision tine (the GLB fork mesh is visual-only)
      expect(tine.hidden).toBe(true)
      expect(tine.parent).toBe('carriage') // rides the lift
      const size = (tine.shape as { size: [number, number, number] }).size
      expect(size[1]).toBeCloseTo(AGV_TINE_THICKNESS, 9)
      expect(size[2]).toBeCloseTo(AGV_TINE_WIDTH, 9)
      expect(tine.offset![2]).toBeCloseTo(sign * AGV_TINE_OFFSET, 9)
    }
  })

  // ...and the blade's underside is what `lift` means. The behavior writes fork heights straight into the lift
  // joint and the demo's routes are written as "hold the tines at this height", so if the blade floats above the
  // datum the routes silently mean something else. It sits AGV_TINE_RISE proud of it, as the GLB does.
  it.each([0, 0.9])('the blade underside tracks the lift datum - lift %s m', (lift) => {
    const tine = rigWorldPoses(geo, { lift }, undefined, 1, {}).get('tineL')!
    expect(tine.pos[1] - AGV_TINE_THICKNESS / 2).toBeCloseTo(lift + AGV_TINE_RISE, 6)
  })

  it('starts the fork spread at the distance between the tines', () => {
    const spread = instantiatePartScript(AGV_BEHAVIOR).def!.params!.forkSpread!
    expect(spread.default).toBeCloseTo(2 * AGV_TINE_OFFSET, 9)
  })
})
