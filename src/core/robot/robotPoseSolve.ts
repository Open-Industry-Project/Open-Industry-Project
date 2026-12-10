// Teach a robot by position: the joint row that puts its grip point at a point in the scene, and where a row puts it.
// The MCP tools solve_robot_pose / get_robot_pose and the solve-robot-pose CLI both answer through this module, so
// a pose taught headless is the one the app would teach.

import type { PartPackage } from '../parts/partPackage'
import { resolvePartParams } from '../parts/partScript'
import type { ParamValue } from '../parts/partApi'
import { qApply, rigWorldPoses, type RigParams, type Vec3 } from '../rig/rigPose'
import { robotUnit } from './robotController'
import { IK_REACHED, robotKinematics, solveRobotIkFrom, solveRobotIkKeeping, type RobotIkResult, type RobotKinematics } from './robotIk'

/** A question about a robot pose that cannot be answered as asked (not a robot, no such waypoint, a row of the
 *  wrong length). Its message says what to give instead. */
export class RobotPoseError extends Error {}

/** A placed robot: its kinematics, resolved params, and where it stands. */
export interface PlacedRobot {
  kin: RobotKinematics
  params: Record<string, ParamValue>
  scale: number
  position: Vec3
  rotationY: number
}

/** The robot `id` is, from its package and its placed part. */
export function placedRobotOf(
  id: string,
  pkg: PartPackage | undefined,
  part: { params?: Readonly<Record<string, unknown>>; position: readonly number[]; rotationY: number },
): PlacedRobot {
  if (!pkg || pkg.geometry.kind !== 'rig') throw new RobotPoseError(`${id} is not a robot (it has no rig)`)
  const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>)
  // the grip point is the tool's the robot carries (an arm with its own hand may carry an app tool instead)
  const kin = robotKinematics(pkg.geometry, pkg.behavior, params)
  if (!kin) throw new RobotPoseError(`${id} is not a robot: its part declares no robot controller`)
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  return { kin, params, scale, position: [part.position[0] ?? 0, part.position[1] ?? 0, part.position[2] ?? 0], rotationY: part.rotationY }
}

const round = (n: number): number => Math.round(n * 1000) / 1000

// the part's frame from the world's and back: turned rotationY about +Y, then placed at its position
const toLocal = (r: PlacedRobot, w: Vec3): Vec3 => {
  const d: Vec3 = [w[0] - r.position[0], w[1] - r.position[1], w[2] - r.position[2]]
  const c = Math.cos(r.rotationY)
  const s = Math.sin(r.rotationY)
  return [c * d[0] - s * d[2], d[1], s * d[0] + c * d[2]]
}
const toWorldDir = (r: PlacedRobot, v: Vec3): Vec3 => {
  const c = Math.cos(r.rotationY)
  const s = Math.sin(r.rotationY)
  return [c * v[0] + s * v[2], v[1], -s * v[0] + c * v[2]]
}
const toWorld = (r: PlacedRobot, v: Vec3): Vec3 => {
  const d = toWorldDir(r, v)
  return [d[0] + r.position[0], d[1] + r.position[1], d[2] + r.position[2]]
}

/** A waypoint row (Inspector units: degrees, millimetres for a sliding joint) as native joint values, and back. */
const rowToValues = (kin: RobotKinematics, row: readonly number[]): Record<string, number> =>
  Object.fromEntries(kin.joints.map((j, i) => [j.name, (row[i] ?? 0) / robotUnit(j.type)]))
const valuesToRow = (kin: RobotKinematics, values: Readonly<Record<string, number>>): number[] =>
  kin.joints.map((j) => Math.round((values[j.name] ?? 0) * robotUnit(j.type) * 100) / 100)

/** The waypoint columns' names and units, for a row's reader. */
export const robotRowColumns = (r: PlacedRobot): string[] => r.kin.joints.map((j) => `${j.name} ${j.type === 'prismatic' ? 'mm' : '°'}`)

const rows = (r: PlacedRobot, key: string): number[][] => (Array.isArray(r.params[key]) ? (r.params[key] as unknown as number[][]) : [])

/** The row a question starts from: a waypoint by index, else the idle pose. */
export function robotStartRow(r: PlacedRobot, waypoint: number | undefined): number[] {
  if (waypoint !== undefined) {
    const row = rows(r, 'waypoints')[waypoint]
    if (!row) throw new RobotPoseError(`waypoint ${waypoint} does not exist (the robot has ${rows(r, 'waypoints').length})`)
    return row
  }
  return rows(r, 'pose')[0] ?? r.kin.joints.map(() => 0)
}

/** The tool's X axis (the plate's length, the clamp's closing direction, a TCP's X), in its approach link's frame:
 *  which way the tool faces, read and set as a yaw */
const FACE_AXIS: Vec3 = [1, 0, 0]

/** A heading in the world's horizontal plane, degrees counter-clockwise seen from above from +X (90 = -Z), as a
 *  direction in the part's frame. */
const yawToLocal = (r: PlacedRobot, deg: number): Vec3 => {
  const a = (deg * Math.PI) / 180 - r.rotationY
  return [Math.cos(a), 0, -Math.sin(a)]
}

/** Where a joint row puts the grip point and which way the tool points and faces, in the world. */
export function robotToolAt(r: PlacedRobot, row: readonly number[]) {
  if (row.length !== r.kin.joints.length) throw new RobotPoseError(`a row has ${r.kin.joints.length} numbers, one per column (${robotRowColumns(r).join(', ')}), not ${row.length}`)
  return toolAtValues(r, rowToValues(r.kin, row))
}

function toolAtValues(r: PlacedRobot, values: Readonly<Record<string, number>>) {
  const poses = rigWorldPoses(r.kin.geometry, values, undefined, r.scale, r.params as RigParams)
  const grip = poses.get(r.kin.end)!
  const ap = r.kin.approach ? poses.get(r.kin.approach.link) : undefined
  const dir = ap && r.kin.approach ? toWorldDir(r, qApply(ap.quat, r.kin.approach.axis)) : null
  const face = ap ? toWorldDir(r, qApply(ap.quat, FACE_AXIS)) : null
  // a yaw only means something while the tool's X lies near the horizontal (a tool pointing down, or sideways)
  const yaw = face && Math.hypot(face[0], face[2]) > 0.5 ? round((Math.atan2(-face[2], face[0]) * 180) / Math.PI) : undefined
  return {
    grip: toWorld(r, grip.pos).map(round),
    ...(dir ? { approach: dir.map(round), tiltFromDownDeg: round((Math.acos(Math.max(-1, Math.min(1, -dir[1]))) * 180) / Math.PI) } : {}),
    ...(yaw !== undefined ? { yawDeg: yaw } : {}),
  }
}

export interface RobotPoseAsk {
  /** where the grip point goes, world metres, y up */
  target: Vec3
  /** point the tool straight down (default true) */
  down?: boolean
  /** the row whose arm configuration is kept: a waypoint by index (`from`), or a row given outright (`start`).
   *  Neither = the idle pose. */
  from?: number
  start?: readonly number[]
  /** which way the tool faces: its X axis heading, degrees counter-clockwise from world +X seen from above */
  yawDeg?: number
  /** allow another configuration than the start's where that one cannot reach the point */
  anyConfiguration?: boolean
}

/** Solve a pose for the grip point at `ask.target`, keeping the start's arm configuration (elbow up stays elbow up,
 *  the wrist keeps its side) unless `anyConfiguration` lets it change. */
export function solveRobotPoseFor(r: PlacedRobot, ask: RobotPoseAsk) {
  const down = ask.down ?? true
  if (down && !r.kin.approach) throw new RobotPoseError('this robot has no tool frame to point down: ask again with down false')
  if (ask.yawDeg !== undefined && !(down && r.kin.approach)) throw new RobotPoseError('yawDeg sets which way a tool pointing down faces: ask with down left true, on a robot with a tool frame')
  if (ask.start && ask.start.length !== r.kin.joints.length) throw new RobotPoseError(`a start row has ${r.kin.joints.length} numbers, one per column (${robotRowColumns(r).join(', ')}), not ${ask.start.length}`)
  // the given start first, then the robot's other waypoints (another configuration is looked for among them and the
  // solver's own spread of starts)
  const first = ask.start ? [...ask.start] : robotStartRow(r, ask.from)
  const starts = [first, ...rows(r, 'waypoints').filter((_, i) => ask.start !== undefined || i !== ask.from)].map((row) => rowToValues(r.kin, row))
  const goal: Parameters<typeof solveRobotIkKeeping>[0] = {
    geometry: r.kin.geometry,
    params: r.params as RigParams,
    scale: r.scale,
    joints: r.kin.joints.map((j) => j.name),
    end: r.kin.end,
    target: toLocal(r, ask.target),
    ...(down && r.kin.approach ? { approach: { ...r.kin.approach, toward: [0, -1, 0] as Vec3 } } : {}),
    ...(ask.yawDeg !== undefined && r.kin.approach ? { face: { link: r.kin.approach.link, axis: FACE_AXIS, toward: yawToLocal(r, ask.yawDeg) } } : {}),
  }
  const hits = (x: RobotIkResult): boolean => x.miss < IK_REACHED.miss && x.turn < IK_REACHED.turn
  // the start's configuration first; another only when asked for, or to say whether one exists
  const kept = solveRobotIkKeeping(goal, starts[0]!)
  const other = hits(kept) ? null : solveRobotIkFrom(goal, starts)
  const otherReaches = other !== null && hits(other)
  const switched = otherReaches && ask.anyConfiguration === true
  const result = switched ? other : kept
  const reached = hits(result)
  return {
    row: valuesToRow(r.kin, result.values),
    columns: robotRowColumns(r),
    reached,
    missMm: round(result.miss * 1000),
    ...(down ? { tiltDeg: round((result.turn * 180) / Math.PI) } : {}),
    ...toolAtValues(r, result.values),
    ...(reached ? { configuration: switched ? ('changed' as const) : ('kept' as const) } : {}),
    /** when not reached: whether another arm configuration than the start's reaches the point */
    ...(reached ? {} : { otherConfigurationReaches: otherReaches }),
  }
}
