// Where a robot's jobs take cargo and put it down, read from the placed part without running it. A job is steps the
// author taught (robotController.ts): move to a waypoint, grip on, grip off. The waypoint the arm stands at when the
// grip goes on is a pick, and the one where it goes off is the place for what was picked. The grip point at a
// waypoint comes from the rig's own pose resolver, so it is where the run puts the tool.
//
// Only a part that runs the host's robot controller is read. A part that moves a gripper from its own script has
// its program in code, which is not read.

import type { PartPackage } from '../parts/partPackage'
import { getPackage } from '../parts/partRegistry'
import { resolvePartParams } from '../parts/partScript'
import { rigWorldPoses, type RigParams } from '../rig/rigPose'
import { ROBOT_OP, robotJobCount, robotUnit, type RobotDecl } from '../robot/robotController'
import { robotDeclOfScript, robotKinematicsOf } from '../robot/robotIk'
import { toWorldXZ } from '../transforms'
import type { ParamValue } from '../parts/partApi'
import type { PartInstance } from '../types'

export interface RobotCarry {
  /** the job, counted from 1 as the `jobs` rows and the command tag count it */
  job: number
  /** the job's name, when it has one */
  name?: string
  /** the grip point where the load is taken, in the world (m) */
  pick: [number, number, number]
  /** the grip point where it is let go */
  place: [number, number, number]
}

const DECLS = new WeakMap<PartPackage, RobotDecl | null>()

/** the robot declaration of a package's script, or null for a part that is not a robot */
export function robotDeclOfPackage(pkg: PartPackage): RobotDecl | null {
  let decl = DECLS.get(pkg)
  if (decl === undefined) {
    // a script that cannot be read is no robot here; loading the part reports why
    try {
      // the key may be quoted (`"robot": {...}`), as a script written out by JSON.stringify has it
      decl = /\brobot['"]?\s*:/.test(pkg.behavior) ? robotDeclOfScript(pkg.behavior) : null
    } catch {
      decl = null
    }
    DECLS.set(pkg, decl)
  }
  return decl
}

/**
 * The joints a part's own script moves its gripper through: the joints between a gripper link and the rig's root,
 * leaving out a servo (an axis the program commands), a cosmetic joint and a mimic. Empty for a robot, for a part
 * with no gripper and for one with fewer than two such joints (a lift). check-part reads it to say that the host's
 * robot controller could run the arm.
 */
export function scriptedArmJoints(pkg: PartPackage): string[] {
  const geo = pkg.geometry
  if (geo.kind !== 'rig' || robotDeclOfPackage(pkg)) return []
  const parentOf = new Map(geo.links.map((l) => [l.name, l.parent]))
  let best: string[] = []
  for (const link of geo.links) {
    if (link.grip === undefined) continue
    const chain = new Set<string>()
    for (let n: string | undefined = link.name; n !== undefined && !chain.has(n); n = parentOf.get(n)) chain.add(n)
    const joints = (geo.joints ?? []).filter((j) => chain.has(j.link) && !j.servo && !j.cosmetic && !j.mimic).map((j) => j.name)
    if (joints.length > best.length) best = joints
  }
  return best.length >= 2 ? best : []
}

/**
 * Each carry a placed robot's jobs make: a grip on followed by a grip off. Null for a part that is not a robot. A
 * job that grips before its first move does so at the idle pose. A grip that is never let go, and a step whose
 * waypoint is gone, end that job's list, as they end the job in a run.
 */
export function robotCarriesOf(part: PartInstance): RobotCarry[] | null {
  const pkg = part.type === 'part' ? getPackage(part.packageId) : undefined
  if (!pkg || pkg.geometry.kind !== 'rig') return null
  const decl = robotDeclOfPackage(pkg)
  if (!decl) return null
  const geo = pkg.geometry
  const params = resolvePartParams(pkg.params, part.params as unknown as Record<string, ParamValue>)
  const kin = robotKinematicsOf(geo, decl, params)
  if (!kin) return null
  const rows = (key: string): number[][] => (Array.isArray(params[key]) ? (params[key] as unknown as number[][]) : [])
  const waypoints = rows('waypoints')
  const jobRows = rows('jobs')
  const names = typeof params.jobNames === 'string' && params.jobNames !== '' ? params.jobNames.split('\n') : []
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  const gripAt = (row: readonly number[]): [number, number, number] | null => {
    const values = Object.fromEntries(kin.joints.map((j, i) => [j.name, (row[i] ?? 0) / robotUnit(j.type)]))
    const at = rigWorldPoses(geo, values, undefined, scale, params as RigParams).get(kin.end)
    if (!at) return null
    const w = toWorldXZ(part, at.pos[0], at.pos[2])
    return [w.x, part.position[1] + at.pos[1], w.z]
  }
  const out: RobotCarry[] = []
  for (let job = 1; job <= robotJobCount(jobRows, params.jobNames); job++) {
    let row: readonly number[] | undefined = rows('pose')[0] ?? kin.joints.map(() => 0)
    let pick: [number, number, number] | null = null
    for (const step of jobRows) {
      if (step[0] !== job) continue
      const [, op, a = 0] = step
      // a Move by index or in pattern stands for its first waypoint, slot 0: the index is the PLC's, known only at run
      // time
      if (op === ROBOT_OP.move || op === ROBOT_OP.moveIndexed || op === ROBOT_OP.movePattern) {
        row = Number.isInteger(a) ? waypoints[a] : undefined
        if (!row) break
      } else if (op === ROBOT_OP.grip) {
        const at = gripAt(row)
        if (!at) break
        if (a === 1) pick ??= at
        else if (pick) {
          out.push({ job, ...(names[job - 1] ? { name: names[job - 1] } : {}), pick, place: at })
          pick = null
        }
      }
    }
  }
  return out
}
