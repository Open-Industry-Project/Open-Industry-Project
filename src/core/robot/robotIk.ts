// Project names and joint columns stay in the host. The planner uses native
// units and link indices into the simulator's rig pose buffer.

import type { RigGeometry } from '../parts/partPackage'
import type { RigParams, Vec3 } from '../rig/rigPose'
import { planRows, solve } from './robotModule'
import { instantiatePartScript } from '../parts/partScript'
import { defaultRobotJoints, robotDeclOf, robotUnit, robotUsesHand, type RobotDecl } from './robotController'

export interface RobotIkGoal {
  geometry: RigGeometry
  params?: RigParams
  /** the rig's uniform scale (the `scale` param convention), as the sim and the renderer apply it */
  scale?: number
  /** the joints to move, by name */
  joints: readonly string[]
  /** the link whose origin goes to `target` */
  end: string
  /** where `end` should be, in the part's frame (m) */
  target: Vec3
  /** an axis of `link` (in its own frame) to point along `toward` (in the part's frame); omitted = position only */
  approach?: { link: string; axis: Vec3; toward: Vec3 }
  /** a second axis of a link to point along its own `toward`, square to the approach: with both, the orientation is
   *  fixed, so a tool pointing down also faces a given way. Omitted = the turn about the approach stays free */
  face?: { link: string; axis: Vec3; toward: Vec3 }
  /** where the search starts, in the joints' native units; joints not named stay as given */
  seed: Readonly<Record<string, number>>
  /** stop this close (m, rad) instead of the default 0.1 mm and 1e-4 rad: a step on the way to a goal needs less */
  tolerance?: { miss: number; turn: number }
}

export interface RobotIkResult {
  /** every joint value the solve ended on (native units): the seed with the moved joints changed */
  values: Record<string, number>
  /** how far `end` is from `target` (m) */
  miss: number
  /** the angle left between the approach axis and `toward`, or the face axis and its own if that is more (rad); 0
   *  without either */
  turn: number
}

/** An unreachable target returns the final pose with its residual error. */
export function solveRobotIk(goal: RobotIkGoal): RobotIkResult {
  return solve('solve', goal, [goal.seed])
}

export const IK_REACHED = { miss: 0.002, turn: Math.PI / 180 }

/** Walk the tool around the base in the starting configuration. */
export function solveRobotIkKeeping(goal: Omit<RobotIkGoal, 'seed'>, start: Readonly<Record<string, number>>): RobotIkResult {
  return solve('keeping', goal, [start])
}

/** Try the given starts and a deterministic spread of joint positions. */
export function solveRobotIkFrom(goal: Omit<RobotIkGoal, 'seed'>, starts: readonly Readonly<Record<string, number>>[]): RobotIkResult {
  return solve('search', goal, starts)
}

/** Import an arm with the tool pointing down in front of the base and the elbow up. */
export function robotReadyPose(kin: RobotKinematics): Record<string, number> | null {
  const result = planRows('ready', kin, {}, [])
  return result.length ? Object.fromEntries(kin.joints.map((j, i) => [j.name, result[3 + i]!])) : null
}

/** A robot part as its kinematics see it: the joints a waypoint row lists, the grip point, and the tool's approach. */
export interface RobotKinematics {
  geometry: RigGeometry
  /** the controller's joints, in waypoint column order */
  joints: RigGeometry['joints']
  /** the link at the grip point, where a load is taken */
  end: string
  /** the tool's approach: an axis of a link that points from the tool toward the load */
  approach: { link: string; axis: Vec3 } | null
}

/**
 * The kinematics of a robot part from its rig and behavior, or null for a part that is not a robot. The approach is
 * the app tool's frame's -Y (core/robot/robotTools.ts), else the rig's `tool` frame's +Z (a URDF arm's own TCP, which
 * ROS-Industrial points outward), else none. `params` (a placed robot's) say which tool an arm with a hand of its own
 * carries; without them it is the hand.
 */
export function robotKinematics(geometry: RigGeometry, behavior: string, params?: Readonly<Record<string, unknown>>): RobotKinematics | null {
  const decl = robotDeclOfScript(behavior)
  return decl ? robotKinematicsOf(geometry, decl, params) : null
}

/** A part script's robot declaration, or null for a part that is not a robot (or declares one that does not read). */
export function robotDeclOfScript(behavior: string): RobotDecl | null {
  const def = instantiatePartScript(behavior).def
  try {
    return def ? robotDeclOf(def.robot) : null
  } catch {
    return null
  }
}

/** One column of a posed row: its joint, and the row's units per native unit (per rad, or per m for a sliding joint). */
export interface RobotColumn {
  joint: RigGeometry['joints'][number]
  unit: number
}

/**
 * The columns of a rig's posed rows (waypoints, the idle pose), in order. A robot's (`decl`, robotDeclOfScript) are
 * the joints its controller drives, in the units the controller reads (° and mm, robotController.ts). Any other
 * rig's are its posable joints in rig order, in ° and m: a cosmetic joint (a finger the grip drives) and one that
 * follows another (mimic) are posed by the host, not taught. Capture Pose, the row preview and the stopped scene's
 * idle pose all read rows through this, so they agree on which joint a column is and in what unit.
 */
export function rigPoseColumns(geometry: RigGeometry, decl: RobotDecl | null): RobotColumn[] {
  const kin = decl ? robotKinematicsOf(geometry, decl) : null
  if (kin) return kin.joints.map((joint) => ({ joint, unit: robotUnit(joint.type) }))
  return geometry.joints.filter((j) => !j.cosmetic && !j.mimic).map((joint) => ({ joint, unit: joint.type === 'revolute' ? 180 / Math.PI : 1 }))
}

/**
 * The joint values a rig stands at until something commands it, native units by joint name: each joint's `rest`
 * binding, then the first row of a posable rig's `pose` param (its idle pose, in {@link rigPoseColumns}). A joint
 * with neither is left out, and stands at 0. The stopped scene draws this pose, and check-part measures the part in it.
 */
export function rigIdleJoints(geometry: RigGeometry, decl: RobotDecl | null, params: Readonly<Record<string, unknown>>): Record<string, number> {
  const out: Record<string, number> = {}
  for (const j of geometry.joints) {
    const v = j.rest ? params[j.rest.param] : undefined
    if (j.rest && typeof v === 'number') out[j.name] = v * (j.rest.scale ?? 1) + (j.rest.add ?? 0)
  }
  const pose = params.pose
  const row = geometry.posable === true && Array.isArray(pose) && Array.isArray(pose[0]) ? (pose[0] as unknown[]) : undefined
  if (row) {
    rigPoseColumns(geometry, decl).forEach(({ joint, unit }, i) => {
      const d = row[i]
      if (typeof d === 'number' && Number.isFinite(d)) out[joint.name] = d / unit
    })
  }
  return out
}

/** The kinematics of a rig driven by robot declaration `decl` (see robotKinematics), or null when it names no joint. */
export function robotKinematicsOf(geometry: RigGeometry, decl: RobotDecl, params?: Readonly<Record<string, unknown>>): RobotKinematics | null {
  const names = decl.joints ?? defaultRobotJoints(geometry.joints)
  const joints = names.map((n) => geometry.joints.find((j) => j.name === n)).filter((j) => j !== undefined)
  if (joints.length === 0) return null
  const ownHand = robotUsesHand(decl, params)
  const end = (ownHand ? decl.hand!.gripper : decl.gripper) ?? geometry.tool ?? joints[joints.length - 1]!.link
  const tool = ownHand ? undefined : decl.tool
  const approach = tool ? { link: tool, axis: [0, -1, 0] as Vec3 } : geometry.tool ? { link: geometry.tool, axis: [0, 0, 1] as Vec3 } : null
  return { geometry, joints, end, approach }
}
