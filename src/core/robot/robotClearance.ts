// Job and part names stay in the project. Rust samples the same paths as
// playback and checks the arm and held load against nearby solids.

import { getPackage } from '../parts/partRegistry'
import { isCargoPackage, type PartPackage } from '../parts/partPackage'
import type { ParamValue } from '../parts/partApi'
import { resolvePartParams } from '../parts/partScript'
import { bedView } from '../parts/partGeometry'
import { conveyorDeckSubs } from '../geometry/collisionShapes'
import { beltGuardWalls } from '../guards/beltGuards'
import { movedBy, restDecks } from '../rig/rigDecks'
import { jointLimits, rigWorldPoses, type Quat, type RigParams, type Vec3 } from '../rig/rigPose'
import { rigSolids } from '../rig/rigSolids'
import type { PartInstance } from '../types'
import { ROBOT_OP, robotMoveIsLine, robotUnit, type RobotDecl, type RobotPath } from './robotController'
import { robotDeclOfScript, robotKinematicsOf, type RobotKinematics } from './robotIk'
import { robotLineSolver, robotPathRow } from './robotLine'
import { robotPatternOf, robotPatternSlots, robotSlotSolver } from './robotPattern'
import { landing, planner } from './robotModule'

interface Obstacle {
  partId: string
  solid: string
  box: number[]
}

const MAX_SLOTS = 64

interface RobotPose {
  where: string
  row: number[]
  holding?: boolean
  sweep?: number
  stretch?: Stretch
}

interface Stretch {
  rows: Float64Array
  t0: number
  t1: number
}

/** the `link` of a clash made by the load the robot carries, not by the arm */
export const ROBOT_LOAD = '(load)'

/** One clash: a robot link inside another part's solid, at a pose. */
export interface RobotClash {
  partId: string
  /** the other part's solid (its link name, or 'deck', 'guard') */
  solid: string
  /** the robot's link */
  link: string
  where: string
}

const IDENTITY: Quat = [0, 0, 0, 1]

/** Rigs and belt decks supply local boxes. Guards already use world coordinates. */
function obstaclesOf(part: PartInstance, pkg: PartPackage): Obstacle[] {
  const out: Obstacle[] = []
  const add = (solid: string, pos: Vec3, half: Vec3, quat: Quat, world = false) => {
    const placement = world ? [0, 0, 0, 0] : [...part.position, part.rotationY ?? 0]
    out.push({ partId: part.id, solid, box: [...pos, ...half, ...quat, ...placement] })
  }
  if (pkg.geometry.kind === 'rig') {
    const geo = pkg.geometry
    const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>) as unknown as RigParams
    for (const s of rigSolids(geo, params, params as unknown as Record<string, unknown>)) {
      if (!s.posable) add(s.link, s.pos, s.he, s.quat)
    }
    for (const { name, box: { min, max } } of restDecks(geo, params)) {
      add(name, [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
        [(max[0] - min[0]) / 2, (max[1] - min[1]) / 2, (max[2] - min[2]) / 2], IDENTITY)
    }
    return out
  }
  const belt = bedView(part, 'path')
  if (!belt) return out
  for (const s of conveyorDeckSubs(part)) {
    if (s.box) add('deck', [s.lx, s.ly, s.lz], [s.box.hx, s.box.hy, s.box.hz], [s.qx, s.qy, s.qz, s.qw])
  }
  for (const w of beltGuardWalls(part, pkg)) add('guard', w.pos, [w.halfLen, w.hy, w.hz], w.quat, true)
  return out
}

/** A robot part as this check reads it, or null for a part that is not a robot. */
interface Arm {
  part: PartInstance
  pkg: PartPackage & { geometry: { kind: 'rig' } }
  kin: RobotKinematics
  params: Record<string, ParamValue>
  scale: number
}

// a package's robot declaration, read once: reading it runs the part script's top level, and this check asks of every
// part on every scene edit
const declOf = new WeakMap<PartPackage, RobotDecl | null>()

function armOf(part: PartInstance): Arm | null {
  if (part.type !== 'part') return null
  const pkg = getPackage(part.packageId)
  if (!pkg || pkg.geometry.kind !== 'rig' || pkg.geometry.joints.length === 0) return null
  let decl = declOf.get(pkg)
  if (decl === undefined) declOf.set(pkg, (decl = robotDeclOfScript(pkg.behavior)))
  if (!decl) return null
  const params = resolvePartParams(pkg.params, (part.params ?? {}) as Record<string, ParamValue>)
  const kin = robotKinematicsOf(pkg.geometry, decl, params)
  if (!kin) return null
  const scale = typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1
  return { part, pkg: pkg as Arm['pkg'], kin, params, scale }
}

const rowsOf = (v: unknown): number[][] => (Array.isArray(v) ? (v as number[][]).filter((r) => Array.isArray(r)) : [])

interface LocalSolid {
  link: string
  box: Float64Array
}

/** A rig with no moving colliders uses the joint chain for its skeleton. */
function poseSolidsLocal(arm: Arm, pose: RobotPose, load: Vec3 | null): LocalSolid[] {
  const { kin, params, scale } = arm
  const geo = kin.geometry
  const values = Object.fromEntries(kin.joints.map((j, i) => [j.name, (pose.row[i] ?? 0) / robotUnit(j.type)]))
  const bodies = rigSolids(geo, params as RigParams, params as Record<string, unknown>, values)
  const moves = movedBy(geo)
  const byName = new Map(geo.links.map((l) => [l.name, l]))
  const colliders = bodies.some((b) => moves(byName.get(b.link)!))
  const carrying = pose.holding && load
  const poses = !colliders || carrying ? rigWorldPoses(geo, values, undefined, scale, params as RigParams) : null
  const links = colliders ? bodies.map((b) => b.link) : [...kin.joints.map((j) => j.link), kin.end]
  const input = colliders
    ? bodies.flatMap((b) => [...b.pos, ...b.he, ...b.quat])
    : links.flatMap((link) => poses!.get(link)?.pos ?? [NaN, NaN, NaN])
  const grip = carrying && poses?.get(kin.end)
  if (grip && carrying) {
    const tool = kin.approach ? poses!.get(kin.approach.link) : undefined
    input.push(...carrying, ...grip.pos, ...(tool?.quat ?? IDENTITY), ...(tool && kin.approach ? kin.approach.axis : [0, -1, 0]))
  }
  const kernel = planner()
  kernel.input(input.length).set(input)
  const data = kernel.output(kernel.wasm.solids(colliders ? bodies.length : 0, scale, !!grip)).slice()
  const out: LocalSolid[] = []
  for (let i = 0; i < data.length; i += 11) {
    const id = data[i]!
    out.push({ link: id < 0 ? ROBOT_LOAD : links[id]!, box: data.subarray(i + 1, i + 11) })
  }
  return out
}

function jointReach(arm: Arm, load: Vec3 | null): number[] {
  const { joints, end, geometry } = arm.kin
  const poses = rigWorldPoses(geometry, {}, undefined, arm.scale, arm.params as RigParams)
  const parent = new Map(geometry.links.map((l) => [l.name, l.parent]))
  const jointOf = new Map(joints.map((j, i) => [j.link, i]))
  const ownJoint = (link: string): number => {
    for (let l: string | undefined = link; l !== undefined; l = parent.get(l)) {
      const i = jointOf.get(l)
      if (i !== undefined) return i
    }
    return -1
  }
  const data = joints.flatMap((j) => poses.get(j.link)?.pos ?? [0, 0, 0])
  const rest = { where: '', row: joints.map(() => 0) }
  for (const solid of poseSolidsLocal(arm, rest, null)) {
    data.push(ownJoint(solid.link), ...solid.box.subarray(0, 6), 1)
  }
  const grip = poses.get(end)
  if (grip) data.push(ownJoint(end), ...grip.pos, ...(load ?? [0, 0, 0]), 0)
  const kernel = planner()
  kernel.input(data.length).set(data)
  const reach = kernel.output(kernel.wasm.reach(joints.length))
  return joints.map((j, i) => j.type === 'prismatic' ? -1 : reach[i]!)
}

/** Coarse samples bound travel by joint reach. The overlap check requests
 * a second pass only for stretches near another solid. */
function samples(n: number, stretch: Stretch, reach: number[], fine = 0) {
  const kernel = planner()
  const input = kernel.input(reach.length + stretch.rows.length)
  input.set(reach)
  input.set(stretch.rows, reach.length)
  return kernel.output(kernel.wasm.samples(n, fine, stretch.t0, stretch.t1)).slice()
}

/**
 * The poses a robot's taught motion takes it through: its idle pose, every waypoint, every slot of a Move in pattern,
 * and the moves of each job, sampled. A job's first move is taken from the idle pose and from where each job ends,
 * since a program may run them in any order. A Move by index is read at its base waypoint only: the index is the
 * program's. A move made after a Grip closes and before it opens is `holding`, and so is where it ends. A straight-line
 * move is read along the path the controller solves for it (robotLine.ts); one the arm cannot follow goes into
 * `unfollowable`, naming its job and step, and is not sampled.
 */
function robotPoses(arm: Arm, load: Vec3 | null = null, unfollowable: string[] = []): RobotPose[] {
  const { kin, params } = arm
  const reach = jointReach(arm, load)
  const n = kin.joints.length
  const waypoints = rowsOf(params.waypoints)
  const names = typeof params.waypointNames === 'string' ? params.waypointNames.split('\n') : []
  const wpName = (i: number): string => `waypoint ${i}${names[i] ? ` (${names[i]})` : ''}`
  const rest = rowsOf(params.pose)[0] ?? new Array<number>(n).fill(0)
  const out: RobotPose[] = [{ where: 'at rest', row: [...rest] }]
  waypoints.forEach((row, i) => out.push({ where: `at ${wpName(i)}`, row: [...row] }))

  const decl = declOf.get(arm.pkg) ?? robotDeclOfScript(arm.pkg.behavior)
  const slot = decl ? robotSlotSolver(arm.pkg.geometry, decl, params) : null
  const line = decl ? robotLineSolver(arm.pkg.geometry, decl, params) : null
  const pattern = robotPatternOf(params)
  const slots = pattern ? Math.min(robotPatternSlots(pattern), MAX_SLOTS) : 0
  const limits = kin.joints.map((j) => {
    const [lo, hi] = jointLimits(j, params as RigParams)
    const u = robotUnit(j.type)
    return { min: lo * u, max: hi * u, revolute: j.type !== 'prismatic' }
  })

  // each job's targets in order, one list per pattern slot when the job moves in a pattern
  const jobs = new Map<number, number[][]>()
  for (const r of rowsOf(params.jobs)) {
    const job = r[0]!
    if (!jobs.has(job)) jobs.set(job, [])
    jobs.get(job)!.push(r)
  }
  /** a place a job moves to; `line` when the move there runs straight, with the job step that asks for it (from 1) */
  type Target = { row: number[]; name: string; holding?: boolean; line?: number }
  const runs: { job: number; label: string; targets: Target[] }[] = []
  for (const [job, steps] of [...jobs].sort((a, b) => a[0] - b[0])) {
    const patterned = steps.some((s) => s[1] === ROBOT_OP.movePattern)
    for (let index = 0; index < (patterned ? Math.max(slots, 1) : 1); index++) {
      const targets: Target[] = []
      let holding = false
      for (const [k, [, op, a = 0, corner = 0]] of steps.entries()) {
        const straight = robotMoveIsLine(corner) ? { line: k + 1 } : {}
        if (op === ROBOT_OP.grip) holding = a === 1
        if (op === ROBOT_OP.move || op === ROBOT_OP.moveIndexed) {
          const row = waypoints[a]
          if (row) targets.push({ row, name: wpName(a), holding, ...straight })
        } else if (op === ROBOT_OP.movePattern && slot) {
          const taught = waypoints[a]
          if (!taught) continue
          const s = slot(taught, index)
          if ('row' in s) {
            targets.push({ row: s.row, name: `slot ${index} of ${wpName(a)}`, holding, ...straight })
            if (index > 0) out.push({ where: `at slot ${index} of ${wpName(a)}`, row: s.row })
          }
        }
      }
      if (targets.length > 0) runs.push({ job, label: patterned ? `job ${job}, slot ${index}` : `job ${job}`, targets })
    }
  }
  // a job starts with its grip open, wherever it starts from
  const starts: Target[] = [{ row: [...rest], name: 'rest' }]
  for (const run of runs) starts.push({ ...run.targets[run.targets.length - 1]!, holding: false })
  const sample = (from: Target, to: Target, label: string): number[] => {
    let goal = landing(limits, from.row, to.row)
    // a straight-line move runs the solved path; one the arm cannot follow fails at that step when the job runs
    let path: RobotPath | undefined
    if (to.line !== undefined && line) {
      const solved = line(from.row, goal)
      if ('error' in solved) {
        unfollowable.push(`${label}, step ${to.line}: the straight line from ${from.name} to ${to.name} cannot be followed (${solved.error})`)
        return goal
      }
      path = solved.path
      goal = robotPathRow(path, 1)
    }
    const carrying = to.holding === true
    const where = carrying ? `moving from ${from.name} to ${to.name} in ${label}, carrying its load` : `moving from ${from.name} to ${to.name} in ${label}`
    const rows = path?.rows ?? Float64Array.from([...limits.map((_, i) => from.row[i] ?? 0), ...goal])
    const data = samples(n, { rows, t0: 0, t1: 1 }, reach)
    for (let i = 0; i < data.length; i += n + 3) {
      const row = Array.from(data.subarray(i + 3, i + n + 3))
      const stretch = { rows, t0: data[i]!, t1: data[i + 1]! }
      out.push({ where, row, sweep: data[i + 2]!, stretch, holding: carrying })
    }
    if (carrying) out.push({ where, row: goal, holding: true })
    return goal
  }
  const moveKey = (a: Target, b: Target) => `${a.row.join(',')}>${b.row.join(',')}|${!!b.line}|${!!b.holding}`
  const seen = new Set<string>()
  for (const run of runs) {
    for (const start of starts) {
      const key = moveKey(start, run.targets[0]!)
      if (seen.has(key)) continue
      seen.add(key)
      sample(start, run.targets[0]!, run.label)
    }
    let at = run.targets[0]!
    for (const to of run.targets.slice(1)) {
      const key = moveKey(at, to)
      const goal = seen.has(key) ? to.row : sample(at, to, run.label)
      seen.add(key)
      at = { row: goal, name: to.name, holding: to.holding }
    }
  }
  return out
}

/** a pose's boxes in the robot's frame, and, once a stretch from it has been sampled finely, those samples' */
interface LocalPose {
  pose: RobotPose
  solids: LocalSolid[]
  fine?: LocalSolid[]
}
// Kept per object a scene edit replaces only for the parts it touches: Problems runs this check on every edit. The
// arm's poses (most of the cost: a pattern's slots are solved by inverse kinematics) are kept by its params object
// and package, so dragging the robot only places them again, and a part's solids by the part and its package.
const posedOf = new WeakMap<object, { pkg: PartPackage; load: string; local: LocalPose[]; unfollowable: string[] }>()
const obstaclesKept = new WeakMap<PartInstance, { pkg: PartPackage; solids: Obstacle[] }>()

function keptObstacles(part: PartInstance, pkg: PartPackage): Obstacle[] {
  const kept = obstaclesKept.get(part)
  if (kept && kept.pkg === pkg) return kept.solids
  const solids = obstaclesOf(part, pkg)
  obstaclesKept.set(part, { pkg, solids })
  return solids
}

/** A negative obstacle index requests a second pass along a stretch.
 * The cache lives with the pose, so dragging a robot keeps its samples. */
function clashesOfPosed(arm: Arm, all: readonly LocalPose[], parts: readonly PartInstance[], load: Vec3 | null): RobotClash[] {
  const obstacles: Obstacle[] = []
  for (const other of parts) {
    if (other === arm.part || other.type !== 'part') continue
    const pkg = getPackage(other.packageId)
    if (pkg && !isCargoPackage(pkg)) {
      for (const o of keptObstacles(other, pkg)) obstacles.push(o)
    }
  }
  if (!obstacles.length) return []
  const hits: RobotClash[][] = all.map(() => [])
  const refine: [number, number][] = []
  const check = (groups: { pose: number; grow: number; solids: LocalSolid[] }[]) => {
    const n = groups.reduce((sum, g) => sum + g.solids.length, 0)
    if (!n) return
    const kernel = planner()
    const input = kernel.input(4 + 2 * groups.length + 10 * n + 14 * obstacles.length)
    input.set(arm.part.position)
    input[3] = arm.part.rotationY ?? 0
    let at = 4
    for (const group of groups) {
      input[at++] = group.solids.length
      input[at++] = group.grow
      for (const { box } of group.solids) {
        input.set(box, at)
        at += 10
      }
    }
    for (const o of obstacles) {
      input.set(o.box, at)
      at += 14
    }
    const pairs = kernel.output(kernel.wasm.clash_groups(groups.length))
    for (let i = 0; i < pairs.length; i += 3) {
      const { pose, solids } = groups[pairs[i]!]!
      const other = pairs[i + 2]!
      if (other < 0) refine.push([pose, -other])
      else {
        const { partId, solid } = obstacles[other]!
        hits[pose]!.push({ partId, solid, link: solids[pairs[i + 1]!]!.link, where: all[pose]!.pose.where })
      }
    }
  }
  check(all.map(({ pose, solids }, i) => ({ pose: i, solids, grow: pose.sweep ?? 0 })))
  const n = arm.kin.joints.length
  if (refine.length) check(refine.map(([i, count]) => {
    const local = all[i]!
    if (!local.fine) {
      const data = samples(n, local.pose.stretch!, [], count)
      local.fine = []
      for (let at = 0; at < data.length; at += n + 3) {
        const row = Array.from(data.subarray(at + 3, at + n + 3))
        for (const box of poseSolidsLocal(arm, { ...local.pose, row }, load)) local.fine.push(box)
      }
    }
    return { pose: i, grow: 0, solids: local.fine }
  }))
  return hits.flat()
}

/** Where a robot's taught motion takes its arm, or the load it carries, through another part's solids: one entry per
 *  robot link (or {@link ROBOT_LOAD}), solid and pose. `load` is the size (x, height, z, m) of what its grip carries,
 *  the product that reaches it; without one the load is not checked. Empty for a part that is not a robot. */
export function robotClashes(robot: PartInstance, parts: readonly PartInstance[], load: Vec3 | null = null): RobotClash[] {
  const arm = armOf(robot)
  if (!arm) return []
  const kept = keptPoses(arm, load)
  return clashesOfPosed(arm, kept.local, parts, load)
}

function keptPoses(arm: Arm, load: Vec3 | null): { local: LocalPose[]; unfollowable: string[] } {
  const key: object = arm.part.params ?? arm.part
  const loadKey = load ? load.join(',') : ''
  let kept = posedOf.get(key)
  if (!kept || kept.pkg !== arm.pkg || kept.load !== loadKey) {
    const unfollowable: string[] = []
    const local = robotPoses(arm, load, unfollowable).map((p) => ({ pose: p, solids: poseSolidsLocal(arm, p, load) }))
    kept = { pkg: arm.pkg, load: loadKey, local, unfollowable }
    posedOf.set(key, kept)
  }
  return kept
}

/** The straight-line moves a robot's jobs make that its arm cannot follow, one line each naming the job and step. The
 *  run fails that step; this says so where the job is taught. Empty for a part that is not a robot. */
export function robotUnfollowableLines(robot: PartInstance, load: Vec3 | null = null): string[] {
  const arm = armOf(robot)
  return arm ? keptPoses(arm, load).unfollowable : []
}

/** Where one joint row puts a robot's arm through another part's solids (solve-robot-pose's answer). */
export function robotRowClashes(robot: PartInstance, row: readonly number[], parts: readonly PartInstance[], where = 'at the solved pose'): RobotClash[] {
  const arm = armOf(robot)
  if (!arm) return []
  const pose = { where, row: [...row] }
  return clashesOfPosed(arm, [{ pose, solids: poseSolidsLocal(arm, pose, null) }], parts, null)
}

/** What a joint row's arm stands in, one line per robot link and solid: `"link_3" in sideBelt's "guard"`. Empty when
 *  the pose is clear, or the part is not a robot. */
export function rowPassesThrough(robot: PartInstance, row: readonly number[], parts: readonly PartInstance[]): string[] {
  const lines = robotRowClashes(robot, row, parts).map((c) => `"${c.link}" in ${c.partId}'s "${c.solid}"`)
  return [...new Set(lines)]
}

/**
 * What `row`, taught as waypoint `waypoint`, makes a robot pass through: the clashes of {@link robotClashes} at that
 * waypoint, at the pattern slots built on it, and on every move its jobs make into or out of it, with the load hung
 * under the tool on a move that carries one. Clashes elsewhere in its motion are not the row's and are left out.
 * Without a waypoint, the pose alone. One line per robot link, solid and place, as `"link_3" in sideBelt's "guard"
 * moving from waypoint 0 to waypoint 1 in job 1`. Empty = the row is clear. The solver takes only a row that answers
 * empty (robotPoseSolve.ts).
 */
export function rowClashJudge(robot: PartInstance, parts: readonly PartInstance[], waypoint: number | undefined, load: Vec3 | null): (row: readonly number[]) => string[] {
  const others = parts.filter((p) => p.id !== robot.id)
  const line = (c: RobotClash): string => `"${c.link}" in ${c.partId}'s "${c.solid}" ${c.where}`
  if (waypoint === undefined) return (row) => [...new Set(robotRowClashes(robot, row, [robot, ...others]).map(line))]
  // a place that names this waypoint: "waypoint 1" and "waypoint 1 (Above pick)", not "waypoint 12"
  const mine = new RegExp(`\\bwaypoint ${waypoint}(?!\\d)`)
  return (row) => {
    const waypoints = rowsOf((robot.params as Record<string, unknown> | undefined)?.waypoints).map((r) => [...r])
    waypoints[waypoint] = [...row]
    const taught = { ...robot, params: { ...robot.params, waypoints } } as PartInstance
    // the taught robot stands in the parts in place of the robot, so the line graph still joins it to what it serves
    return [...new Set(robotClashes(taught, [taught, ...others], load).filter((c) => mine.test(c.where)).map(line))]
  }
}

/** Is this part a robot this check reads (a rig that declares the robot controller)? */
export const isRobot = (part: PartInstance): boolean => armOf(part) !== null
