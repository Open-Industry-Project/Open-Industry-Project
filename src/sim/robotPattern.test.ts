import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import type { RigGeometry } from '../core/parts/partPackage'
import { rigJointsJson } from '../core/parts/partPackage'
import { resolvePartParams, instantiatePartScript } from '../core/parts/partScript'
import type { ParamValue } from '../core/parts/partApi'
import { ROBOT_OP } from '../core/robot/robotController'
import { robotKinematics } from '../core/robot/robotIk'
import { robotPatternOf, robotPatternOffset } from '../core/robot/robotPattern'
import { qApply, rigWorldPoses, type RigParams, type Vec3 } from '../core/rig/rigPose'
import { create, destroy, stepDirect } from './embeddedBehavior'

// A Move in pattern, run through the six-axis robot's real behavior with the rig handed to the runtime as the sim
// hands it: the PLC sends a slot on the index tag, and the grip lands that slot's offset from the taught point with
// the tool turned as taught.

const SOURCE = readFileSync(new URL('../../examples/parts/six-axis-robot/behavior.ts', import.meta.url), 'utf8')
const GEOMETRY = (JSON.parse(readFileSync(new URL('../../examples/parts/six-axis-robot/rig.json', import.meta.url), 'utf8')) as { geometry: RigGeometry }).geometry
const DT = 1 / 60

const WAYPOINTS = [
  [0, -45, 90, 25, 75, 0], // 0 home
  [0, -5, 55, 0, 80, 0], // 1 the first slot
]

describe('a robot pattern', () => {
  it('counts slots along X, then Z, then up a layer, turned about the vertical', () => {
    const p = robotPatternOf({ pattern: [[3, 2, 2, 300, 250, 200, 0]] })!
    expect(robotPatternOffset(p, 0)).toEqual([0, 0, 0])
    expect(robotPatternOffset(p, 4)).toEqual([0.3, 0, 0.25])
    expect(robotPatternOffset(p, 6)).toEqual([0, 0.2, 0])
    expect(robotPatternOffset(p, 12)).toBeNull()
    const turned = robotPatternOffset(robotPatternOf({ pattern: [[2, 1, 1, 300, 0, 0, 90]] })!, 1)!
    expect(turned[0]).toBeCloseTo(0, 12)
    expect(turned[2]).toBeCloseTo(-0.3, 12)
    expect(robotPatternOf({ pattern: [[0, 1, 1, 0, 0, 0, 0]] })).toBeNull()
  })

  it('moves the grip to the index tag\'s slot with the tool as taught, and faults on a slot out of reach', () => {
    const params = {
      commandTag: 'Cmd',
      indexTag: 'Slot',
      executeTag: 'Exec',
      doneTag: 'Done',
      faultTag: 'Fault',
      waypoints: WAYPOINTS,
      pattern: [[3, 2, 2, 150, 120, 100, 0]],
      jobs: [[1, ROBOT_OP.movePattern, 1, 0, 100]],
    }
    const h = create(SOURCE, JSON.stringify(params), rigJointsJson(GEOMETRY), undefined, GEOMETRY)
    expect(h).toBeGreaterThan(0)
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags }, DT)!
    const run = (slot: number) => {
      tick({ Cmd: 1, Slot: slot, Exec: false })
      let out = tick({ Cmd: 1, Slot: slot, Exec: true })
      for (let i = 0; i < 60 * 20 && out.tags.Done !== true && out.tags.Fault !== true; i++) out = tick({ Cmd: 1, Slot: slot, Exec: true })
      return out
    }
    const { def } = instantiatePartScript(SOURCE)
    const resolved = resolvePartParams(def!.params, params as unknown as Record<string, ParamValue>)
    const kin = robotKinematics(GEOMETRY, SOURCE, resolved)!
    const toolAt = (joints: Record<string, number>) => {
      const poses = rigWorldPoses(GEOMETRY, joints, undefined, 1, resolved as RigParams)
      const tool = poses.get(kin.approach!.link)!
      return { grip: poses.get(kin.end)!.pos, approach: qApply(tool.quat, kin.approach!.axis), face: qApply(tool.quat, [1, 0, 0]) }
    }
    const taught = toolAt(Object.fromEntries(kin.joints.map((j, i) => [j.name, (WAYPOINTS[1]![i]! * Math.PI) / 180])))
    const near = (a: Vec3, b: Vec3, d: number) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, d))

    // slot 10: along X 1, along Z 1, layer 1
    const out = run(10)
    expect(out.tags.Done).toBe(true)
    const at = toolAt(out.joints)
    near(at.grip, [taught.grip[0] + 0.15, taught.grip[1] + 0.1, taught.grip[2] + 0.12], 3)
    near(at.approach, taught.approach, 2)
    near(at.face, taught.face, 2)

    // a grid pitched 3 m apart puts slot 1 out of the arm's reach: the step fails, the arm stays at slot 10
    destroy(h)
    const far = create(SOURCE, JSON.stringify({ ...params, pattern: [[2, 1, 1, 3000, 0, 0, 0]] }), rigJointsJson(GEOMETRY), undefined, GEOMETRY)
    const tickFar = (tags: Record<string, number | boolean>) => stepDirect(far, { simTime: 0, tags }, DT)!
    tickFar({ Cmd: 1, Slot: 1, Exec: false })
    let o = tickFar({ Cmd: 1, Slot: 1, Exec: true })
    for (let i = 0; i < 10 && o.tags.Fault !== true; i++) o = tickFar({ Cmd: 1, Slot: 1, Exec: true })
    expect(o.tags.Fault).toBe(true)
    expect(o.robotFailed).toMatch(/slot 1 is out of reach/)
    destroy(far)
  })
})
