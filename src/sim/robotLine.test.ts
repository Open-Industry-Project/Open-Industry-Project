import { readFileSync } from 'node:fs'
import { shippedBehavior } from './shippedParts.node'
import { describe, expect, it } from 'vitest'
import type { RigGeometry } from '../core/parts/partPackage'
import { rigJointsJson } from '../core/parts/partPackage'
import { resolvePartParams, instantiatePartScript } from '../core/parts/partScript'
import type { ParamValue } from '../core/parts/partApi'
import { ROBOT_MOVE, ROBOT_OP } from '../core/robot/robotController'
import { IK_REACHED, robotDeclOfScript, robotKinematics, solveRobotIkKeeping } from '../core/robot/robotIk'
import { robotLineSolver, robotPathRow } from '../core/robot/robotLine'
import { robotPatternOf, robotPatternOffset } from '../core/robot/robotPattern'
import { qApply, rigWorldPoses, type RigParams, type Vec3 } from '../core/rig/rigPose'
import { create, destroy, stepDirect } from './embeddedBehavior'

// A straight-line move, run through the six-axis robot's real behavior with the rig handed to the runtime as the sim
// hands it: lowering 0.32 m into a case, the grip point keeps to the vertical line, where a joint move between the
// same two waypoints strays from it.

const SOURCE = shippedBehavior('six-axis-robot')
const GEOMETRY = (JSON.parse(readFileSync(new URL('../../examples/parts/six-axis-robot/rig.json', import.meta.url), 'utf8')) as { geometry: RigGeometry }).geometry
const DT = 1 / 60
const DEG = Math.PI / 180

const ABOVE = [0, 30, 30, 0, 30, 0]
const BASE = { commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', faultTag: 'Fault' }

const { def } = instantiatePartScript(SOURCE)
const resolved = (params: object) => resolvePartParams(def!.params, params as Record<string, ParamValue>)
const kin = robotKinematics(GEOMETRY, SOURCE, resolved(BASE))!
const native = (row: readonly number[]) => Object.fromEntries(kin.joints.map((j, i) => [j.name, (row[i] ?? 0) * DEG]))
const toolAt = (joints: Record<string, number>) => {
  const poses = rigWorldPoses(GEOMETRY, joints, undefined, 1, resolved(BASE) as RigParams)
  const tool = poses.get(kin.approach!.link)!
  return { grip: poses.get(kin.end)!.pos, approach: qApply(tool.quat, kin.approach!.axis), face: qApply(tool.quat, [1, 0, 0]) }
}

/** the waypoint 0.32 m straight below ABOVE, the tool turned as there, taught by the IK in ABOVE's configuration */
function below(): number[] {
  const at = toolAt(native(ABOVE))
  const r = solveRobotIkKeeping(
    {
      geometry: GEOMETRY,
      params: resolved(BASE) as RigParams,
      joints: kin.joints.map((j) => j.name),
      end: kin.end,
      target: [at.grip[0], at.grip[1] - 0.32, at.grip[2]],
      approach: { ...kin.approach!, toward: at.approach },
      face: { link: kin.approach!.link, axis: [1, 0, 0], toward: at.face },
    },
    native(ABOVE),
  )
  expect(r.miss).toBeLessThan(IK_REACHED.miss)
  return kin.joints.map((j) => Math.round((r.values[j.name]! / DEG) * 1e4) / 1e4)
}

/** Run job 1 from ABOVE and return the most the grip point strayed from the vertical through ABOVE's grip (m). */
function lower(corner: number, waypoints: number[][], extra: object = {}) {
  const params = { ...BASE, pose: [ABOVE], waypoints, jobs: [[1, ROBOT_OP.move, 1, corner, 100]], ...extra }
  const h = create(SOURCE, JSON.stringify(params), rigJointsJson(GEOMETRY), undefined, GEOMETRY)
  expect(h).toBeGreaterThan(0)
  const start = toolAt(native(ABOVE))
  let drift = 0
  let orientationDrift = 0
  let ticks = 0
  const tick = (exec: boolean) => {
    const out = stepDirect(h, { simTime: 0, tags: { Cmd: 1, Exec: exec } }, DT)!
    const tool = toolAt(out.joints)
    drift = Math.max(drift, Math.hypot(tool.grip[0] - start.grip[0], tool.grip[2] - start.grip[2]))
    for (const axis of ['approach', 'face'] as const) {
      for (let i = 0; i < 3; i++) orientationDrift = Math.max(orientationDrift, Math.abs(tool[axis][i]! - start[axis][i]!))
    }
    return out
  }
  tick(false)
  let out = tick(true)
  for (; ticks < 60 * 20 && out.tags.Done !== true && out.tags.Fault !== true; ticks++) out = tick(true)
  destroy(h)
  return { out, drift, orientationDrift, end: toolAt(out.joints), seconds: ticks * DT }
}

describe('a straight-line move', () => {
  it('lowers the grip 0.32 m straight down, where a joint move between the same waypoints strays', () => {
    const waypoints = [ABOVE, below()]
    const straight = lower(ROBOT_MOVE.line, waypoints)
    expect(straight.out.tags.Done).toBe(true)
    expect(straight.out.tags.Fault).toBe(false)
    expect(straight.drift).toBeLessThan(0.001)
    const start = toolAt(native(ABOVE))
    expect(straight.end.grip[1]).toBeCloseTo(start.grip[1] - 0.32, 3)
    expect(straight.orientationDrift).toBeLessThan(0.0005)

    // the joint move between the same two waypoints is not straight, so the first check is not vacuous
    const joint = lower(0, waypoints)
    expect(joint.out.tags.Done).toBe(true)
    expect(joint.drift).toBeGreaterThan(0.01)
    expect(joint.end.grip[1]).toBeCloseTo(straight.end.grip[1], 3)
  })

  it('runs at the percent of lineSpeed the step names, on a trapezoid along the line', () => {
    const waypoints = [ABOVE, below()]
    const fast = lower(ROBOT_MOVE.line, waypoints, { lineSpeed: 200 })
    const slow = lower(ROBOT_MOVE.line, waypoints, { lineSpeed: 100 })
    // 0.32 m at 200 mm/s is 1.6 s of cruise, plus the ramps; at 100 mm/s, 3.2 s
    expect(fast.seconds).toBeGreaterThan(1.55)
    expect(fast.seconds).toBeLessThan(2.2)
    expect(slow.seconds).toBeGreaterThan(3.15)
    expect(slow.seconds).toBeLessThan(3.8)
  })

  it('fails the step with the reason when the arm cannot follow the line, and does not move', () => {
    // the same pose turned half way round the base: the line between them crosses over the robot's base, where its
    // configuration cannot follow
    const across = [ABOVE[0]! - 180, ...ABOVE.slice(1)]
    const r = lower(ROBOT_MOVE.line, [ABOVE, across])
    expect(r.out.tags.Fault).toBe(true)
    expect(r.out.robotFailed).toMatch(/job 1 step 1 \(move to waypoint 1 in a straight line\) failed: the straight line (leaves the arm's reach|passes too near a singularity)/)
    expect(r.drift).toBe(0)
    // the joint move gets there
    expect(lower(0, [ABOVE, across]).out.tags.Done).toBe(true)
  })

  it('blends a straight line into the next move, and a joint move into a straight line', () => {
    const waypoints = [ABOVE, below()]
    const home = toolAt(native(ABOVE)).grip
    for (const jobs of [
      [[1, ROBOT_OP.move, 1, ROBOT_MOVE.line + ROBOT_MOVE.blend, 100], [1, ROBOT_OP.move, 0, 0, 100]],
      [[1, ROBOT_OP.move, 1, ROBOT_MOVE.blend, 100], [1, ROBOT_OP.move, 0, ROBOT_MOVE.line, 100]],
    ]) {
      const r = lower(0, waypoints, { jobs })
      expect(r.out.tags.Done).toBe(true)
      expect(r.out.tags.Fault).toBe(false)
      const g = r.end.grip
      expect(Math.hypot(g[0] - home[0], g[1] - home[1], g[2] - home[2])).toBeLessThan(0.0005)
    }
  })

  it('hands a check the solved path, which ends on the taught row', () => {
    const to = below()
    const line = robotLineSolver(GEOMETRY, robotDeclOfScript(SOURCE)!, resolved(BASE))!
    const solved = line(ABOVE, to)
    if (!('path' in solved)) throw new Error(solved.error)
    expect(solved.path.length).toBeCloseTo(320, 0)
    robotPathRow(solved.path, 1).forEach((v, i) => expect(v).toBeCloseTo(to[i]!, 6))
    const start = toolAt(native(ABOVE)).grip
    for (let k = 0; k <= 40; k++) {
      const g = toolAt(native(robotPathRow(solved.path, k / 40))).grip
      expect(Math.hypot(g[0] - start[0], g[2] - start[2])).toBeLessThan(0.001)
      expect(g[1]).toBeCloseTo(start[1] - (0.32 * k) / 40, 3)
    }
  })
})

// A Move in pattern, run through the six-axis robot's real behavior with the rig handed to the runtime as the sim
// hands it: the PLC sends a slot on the index tag, and the grip lands that slot's offset from the taught point with
// the tool turned as taught.
describe('a robot pattern', () => {
  const WAYPOINTS = [
    [0, -45, 90, 25, 75, 0], // 0 home
    [0, -5, 55, 0, 80, 0], // 1 the first slot
  ]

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

  it("moves the grip to the index tag's slot with the tool as taught, and faults on a slot out of reach", () => {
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
    const patternResolved = resolvePartParams(def!.params, params as unknown as Record<string, ParamValue>)
    const patternKin = robotKinematics(GEOMETRY, SOURCE, patternResolved)!
    const patternToolAt = (joints: Record<string, number>) => {
      const poses = rigWorldPoses(GEOMETRY, joints, undefined, 1, patternResolved as RigParams)
      const tool = poses.get(patternKin.approach!.link)!
      return { grip: poses.get(patternKin.end)!.pos, approach: qApply(tool.quat, patternKin.approach!.axis), face: qApply(tool.quat, [1, 0, 0]) }
    }
    const taught = patternToolAt(Object.fromEntries(patternKin.joints.map((j, i) => [j.name, (WAYPOINTS[1]![i]! * Math.PI) / 180])))
    const near = (a: Vec3, b: Vec3, d: number) => a.forEach((v, i) => expect(v).toBeCloseTo(b[i]!, d))

    // slot 10: along X 1, along Z 1, layer 1
    const out = run(10)
    expect(out.tags.Done).toBe(true)
    const at = patternToolAt(out.joints)
    near(at.grip, [taught.grip[0] + 0.15, taught.grip[1] + 0.1, taught.grip[2] + 0.12], 3)
    near(at.approach, taught.approach, 2)
    near(at.face, taught.face, 2)

    // a grid pitched 3 m apart puts slot 1 out of the arm's reach: the step fails, the arm stays at slot 10
    destroy(h)
    const pose = [patternKin.joints.map(j => out.joints[j.name]! * 180 / Math.PI)]
    const far = create(SOURCE, JSON.stringify({ ...params, pose, pattern: [[2, 1, 1, 3000, 0, 0, 0]] }), rigJointsJson(GEOMETRY), undefined, GEOMETRY)
    const tickFar = (tags: Record<string, number | boolean>) => stepDirect(far, { simTime: 0, tags }, DT)!
    let o = tickFar({ Cmd: 1, Slot: 1, Exec: false })
    near(patternToolAt(o.joints).grip, at.grip, 4)
    let failure: string | undefined
    for (let i = 0; i < 10; i++) {
      o = tickFar({ Cmd: 1, Slot: 1, Exec: true })
      failure ??= o.robotFailed
      for (const j of patternKin.joints) expect(o.joints[j.name]).toBeCloseTo(out.joints[j.name]!, 6)
    }
    expect(o.tags.Fault).toBe(true)
    expect(failure).toMatch(/slot 1 is out of reach/)
    destroy(far)
  })
})
