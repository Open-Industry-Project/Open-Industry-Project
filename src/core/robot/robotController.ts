// The part adapter supplies the rig and a tag snapshot to engine/robot/src/jobs.rs.
// Each arm owns a controller, including its job, PLC handshake, stop state and motion.
// The host resolves named joints, grippers and tag references. The same adapter runs
// for every part whose script calls ctx.robot.step().
//
// It reads its settings from the part's params by fixed names (ROBOT_PARAMS), which the part declares in definePart
// like any other params. Positions are in the Inspector's units: degrees for a revolute joint, millimetres for a
// prismatic one, so `speed` and `accel` are degrees (or millimetres) per second along the dominant joint.
// `jointSpeeds` and `jointAccels` (one row, a value per joint) give a joint a limit of its own in place of `speed` or
// `accel`. A move then runs as fast as its slowest joint allows: the joint that needs the longest sets the pace.
//
// Motion is one scalar per move driving every joint (coordinated: they start and arrive together) on a trapezoidal
// profile with tick-exact braking. A corner is blended by overlap: a move to a via point reports done early, the next
// move ramps up from the via pose while the old one runs on to its stop as a tail, and the arm sits at the sum. Each
// joint's speed hands over instead of jumping, which rounds the corner.
//
// A move step can ask for a straight line instead (ROBOT_MOVE.line in its corner value): the grip point travels the
// straight line to the target and the tool turns evenly on the way. The host solves the line to joint rows before the
// move starts (robotLine.ts), and the move's one scalar is then the grip point's distance along it, on the same
// trapezoidal profile, at a percent of `lineSpeed` (mm/s), slowed where a joint would pass its own speed or
// acceleration. A line the arm cannot follow fails the step with the reason; it never turns into a joint move.

import { RobotModule } from './robotModule'
import { hostCopy } from '../hostCopy'
import type { RobotDeclaration } from '../parts/partPackage'
import { programCountOf } from '../parts/programRows'

/** The job step vocabulary: a step is the row [job, op, a, b, c] of the `jobs` param, its job counted from 1 as the
 *  command tag counts it. A Move is [job, move, waypoint,
 *  corner, speed], its speed a percent of the `speed` param; a row with no fifth value, or one not above 0, moves at
 *  the whole of it, so a job written before a Move had a speed runs as it did. Its corner is 0 (stop) or 1 (blend),
 *  plus 2 for a straight line, whose speed is a percent of `lineSpeed` (ROBOT_MOVE); every Move kind takes it. A Grip is [job, grip, on, check]:
 *  with check 1 a closing grip must hold something within 0.3 s or the step fails. A Wait for is [job, waitFor,
 *  input, state, limit]: with a limit above 0 the step fails after that many seconds. A row without these values
 *  never fails. A Move by index is [job, moveIndexed, base, corner, speed]: a Move to waypoint base + the index, the
 *  number the index tag held when Execute rose, so one job serves a row of places (the slots of a pallet, the lanes
 *  of a rack) taught as consecutive waypoints. A Move in pattern is [job, movePattern, waypoint, corner, speed]: a
 *  Move to the index's slot of the `pattern` grid laid from that waypoint, solved by the host (robotPattern.ts). */
export const ROBOT_OP = { move: 1, grip: 2, wait: 3, waitFor: 4, setOutput: 5, moveIndexed: 6, movePattern: 7 } as const
/** The flags of a move step's `corner` value (its fourth number), added together: `blend` rounds the corner into the
 *  next move instead of stopping, `line` moves the grip point along a straight line (robotLine.ts) at a percent of
 *  `lineSpeed` instead of moving the joints on one profile at a percent of `speed`. So 0 is Stop, 1 Blend, 2 a
 *  straight line that stops, 3 a straight line that blends. */
export const ROBOT_MOVE = { blend: 1, line: 2 } as const
/** Does a move step's corner value ask for a straight line? */
export const robotMoveIsLine = (corner: number): boolean => corner === 2 || corner === 3
/** Does a move step's corner value ask for a blend? */
export const robotMoveBlends = (corner: number): boolean => corner === 1 || corner === 3
/** robot inputs and outputs, as `in1Tag`..`in4Tag` and `out1Tag`..`out4Tag` */
export const ROBOT_IO_COUNT = 4

/** The params the controller reads, by name, with the type each must have. */
export const ROBOT_PARAMS = {
  speed: 'number',
  accel: 'number',
  jointSpeeds: 'numberList',
  jointAccels: 'numberList',
  blendDeg: 'number',
  lineSpeed: 'number',
  lineBlend: 'number',
  payload: 'numberList',
  waypoints: 'numberList',
  waypointNames: 'string',
  blendWaypoints: 'numberList',
  jobs: 'numberList',
  jobNames: 'string',
  pattern: 'numberList',
  pose: 'numberList',
  commandTag: 'tag',
  indexTag: 'tag',
  executeTag: 'tag',
  doneTag: 'tag',
  enableTag: 'tag',
  gripperTag: 'tag',
  readyTag: 'tag',
  busyTag: 'tag',
  homeTag: 'tag',
  faultTag: 'tag',
  resetTag: 'tag',
  stopTag: 'tag',
  stoppedTag: 'tag',
  ...Object.fromEntries(Array.from({ length: ROBOT_IO_COUNT }, (_, i) => [[`in${i + 1}Tag`, 'tag'], [`out${i + 1}Tag`, 'tag']]).flat()),
} as Readonly<Record<string, 'number' | 'numberList' | 'string' | 'tag'>>

/** What a part declares in definePart to be a robot (documented with the SDK type). */
export type RobotDecl = RobotDeclaration

/** A part's `robot` declaration, copied and checked field by field (it is part code's), or null when it has none. */
export function robotDeclOf(raw: unknown): RobotDecl | null {
  const copied: unknown = hostCopy(raw)
  if (copied === undefined || copied === null || copied === false) return null
  if (copied === true) return {}
  if (typeof copied !== 'object') throw new Error('robot must be true or { joints?, gripper?, lamp?, gripJoint?, tool?, hand? }')
  const v = copied as Record<string, unknown>
  const str = (k: string): string | undefined => {
    const x = v[k]
    if (x === undefined) return undefined
    if (typeof x !== 'string' || x === '') throw new Error(`robot.${k} must be a non-empty name`)
    return x
  }
  const decl: RobotDecl = {}
  if (v.joints !== undefined) {
    if (!Array.isArray(v.joints) || v.joints.some((j) => typeof j !== 'string')) throw new Error('robot.joints must be joint names')
    decl.joints = v.joints as string[]
  }
  const gripper = str('gripper')
  if (gripper) decl.gripper = gripper
  const lamp = str('lamp')
  if (lamp) decl.lamp = lamp
  const tool = str('tool')
  if (tool) decl.tool = tool
  const gripJointOf = (g: unknown, at: string): NonNullable<RobotDecl['gripJoint']> => {
    const j = g as { name?: unknown; open?: unknown; closed?: unknown } | null
    if (typeof j !== 'object' || j === null || typeof j.name !== 'string' || !Number.isFinite(j.open) || !Number.isFinite(j.closed)) {
      throw new Error(`${at} must be { name, open, closed }`)
    }
    return { name: j.name, open: j.open as number, closed: j.closed as number }
  }
  if (v.gripJoint !== undefined) decl.gripJoint = gripJointOf(v.gripJoint, 'robot.gripJoint')
  if (v.hand !== undefined) {
    const h = v.hand as { gripper?: unknown; gripJoint?: unknown } | null
    if (typeof h !== 'object' || h === null || typeof h.gripper !== 'string' || h.gripper === '') throw new Error('robot.hand must be { gripper, gripJoint }')
    decl.hand = { gripper: h.gripper, gripJoint: gripJointOf(h.gripJoint, 'robot.hand.gripJoint') }
  }
  return decl
}

/** Does the robot grip with its own hand (`decl.hand`) under these params, rather than the tool its `tool` param picks? */
export function robotUsesHand(decl: RobotDecl, params: Readonly<Record<string, unknown>> | undefined): boolean {
  return decl.hand !== undefined && (params?.tool ?? 'hand') === 'hand'
}

/** A rig joint as the controller needs it: limits in the joint's own units (rad, or m for prismatic). */
export interface RobotJoint {
  name: string
  type: 'revolute' | 'prismatic'
  min: number
  max: number
  servo?: unknown
  cosmetic?: boolean
  mimic?: unknown
}

type TagValue = number | boolean
/** The part context the controller drives: what it reads (params, tags) and writes (joints, grips, lamps, tags). */
export interface RobotIo {
  readonly params: Readonly<Record<string, unknown>>
  readonly dt: number
  setJoint(name: string, value: number): void
  setGrip(name: string, on: boolean): void
  setEmissive(name: string, on: boolean): void
  rising(tag: string): boolean
  readNumber(tag: string): number
  readTag(tag: string): boolean
  tagDriven(tag: string): boolean
  writeTag(tag: string, value: TagValue): void
  report(param: string, value: TagValue): void
}

/** What the host tells the controller beyond the part's ctx. */
export interface RobotHost {
  /** how far the load `gripper` holds reaches from it along its X, either side (m); undefined when it holds none */
  heldReach?(gripper: string): number | undefined
  /** the part holds the robot this tick (`ctx.robot.step({ hold: true })`): it acts as it does with Enable off */
  hold?: boolean
  /** whether `tag` has a value yet. A program's outputs reach the parts a step after its first scan, so a tag it
   *  drives has none before then. A host without it answers yes. */
  hasValue?(tag: string): boolean
  /** a job step failed and ended its job: which step, and why. The sim records it as a flow fact, since a Fault tag
   *  alone does not say which step or why. */
  failed?(message: string): void
  /** the joint row that puts the grip on slot `index` of the pattern laid from waypoint row `row`, or why none does
   *  (robotPattern.ts). A host without it fails every Move in pattern. */
  slot?(row: readonly number[], index: number): { row: number[] } | { error: string }
  /** the joint rows that move the grip point along the straight line from where row `from` puts it to where row `to`
   *  does, or why the arm cannot follow it (robotLine.ts). A host without it fails every straight-line move. */
  line?(from: readonly number[], to: readonly number[]): { path: RobotPath } | { error: string }
}

/** A straight line solved to joint rows: `count` rows (this controller's units) evenly spaced along `length` mm of the
 *  grip point's path, the first the move's start and the last its end, and the most each joint turns per mm of it. */
export interface RobotPath {
  length: number
  count: number
  rows: Float64Array
  rate: readonly number[]
}

interface RobotCheckpoint {
  needsTick: boolean
  job?: Float64Array
}

export interface Robot {
  /** the joints driven, in column order */
  readonly joints: readonly string[]
  /** A job, unfinished blend or moving jaw needs another tick without an input change. */
  readonly needsTick: boolean
  checkpoint(): RobotCheckpoint
  restore(state: RobotCheckpoint, params: RobotIo['params']): void
  /** one tick: take a command, run the job, move the arm, and write joints, grip and tags. `host` is what the sim knows
   *  that the part does not: how far a held load reaches across the gripper, which a clamp closes onto */
  step(io: RobotIo, host?: RobotHost): void
}

/** the grip point's top speed on a straight line (mm/s) and its corner blend window (mm), for a robot whose part
 *  declares no `lineSpeed` or `lineBlend` */
export const LINE_SPEED_MM = 250
export const LINE_BLEND_MM = 20

/** the joints a robot drives when its declaration names none */
export function defaultRobotJoints(joints: readonly RobotJoint[]): string[] {
  return joints.filter((j) => !j.servo && !j.cosmetic && !j.mimic).map((j) => j.name)
}

/** A joint's Inspector unit per native unit: degrees per radian, millimetres per metre. */
export const robotUnit = (type: RobotJoint['type']): number => (type === 'prismatic' ? 1000 : 180 / Math.PI)

// limits in Inspector units, rounded so a limit authored as 180° reads 180 and not 179.9999998 after its radian trip
const round6 = (n: number): number => Math.round(n * 1e6) / 1e6

const inputTags = Array.from({ length: ROBOT_IO_COUNT }, (_, i) => 'in' + (i + 1) + 'Tag')
const outputTags = ['doneTag', 'readyTag', 'busyTag', 'faultTag', 'stoppedTag', 'homeTag',
  ...Array.from({ length: ROBOT_IO_COUNT }, (_, i) => 'out' + (i + 1) + 'Tag')]
const emptyRows: readonly number[][] = []
const numberRows = (v: unknown): readonly number[][] => Array.isArray(v) ? v as number[][] : emptyRows
const tagName = (v: unknown): string => (typeof v === 'string' ? v : '')

/** Can a step of these jobs fail on its own terms: a Grip that checks its hold, or a Wait for with a limit? */
export function robotJobCanFail(rows: readonly (readonly number[])[]): boolean {
  return rows.some((r) => (r[1] === ROBOT_OP.grip && r[2] === 1 && r[3] === 1) || (r[1] === ROBOT_OP.waitFor && (r[4] ?? 0) > 0))
}

/** How many jobs there are: up to the highest one a step belongs to, and every one that has a name. Jobs count from
 *  1, as the command tag does. */
export function robotJobCount(rows: readonly (readonly number[])[], names: unknown): number {
  const n = typeof names === 'string' && names !== '' ? names.split('\n').length : 0
  return rows.length ? programCountOf(rows, n) : n
}

/** Render the controller's failure with the names from the part. */
function failureText(p: RobotIo['params'], failure: Float64Array, error: string | undefined): string {
  const [job, step, row, index, gripSec] = failure
  if (row === -1) {
    const action = job ? `job ${job} held at step ${step}; after Reset, Execute takes it up there` : 'the move ended'
    return `the safety stop ${tagName(p.stopTag)} opened: ${action} and the robot waits for Reset`
  }
  const [, op, a = 0, b = 0, c = 0] = numberRows(p.jobs)[row!]!
  let what: string
  let why: string
  if (op === ROBOT_OP.grip) {
    what = 'checked grip'
    why = `the gripper held nothing ${gripSec} s after it closed`
  } else if (op === ROBOT_OP.waitFor) {
    const tag = tagName(p[`in${a + 1}Tag`])
    const state = b === 1 ? 'on' : 'off'
    what = `wait for input ${a + 1}${tag ? ` ${tag}` : ''} ${state}`
    why = `it was not ${state} within the ${c} s limit`
  } else {
    const to = op === ROBOT_OP.moveIndexed ? a + index! : a
    what = op === ROBOT_OP.movePattern ? `move to slot ${index} of the pattern from waypoint ${a}` : `move to waypoint ${a}`
    if (op === ROBOT_OP.moveIndexed) what += ` + index ${index}`
    if (robotMoveIsLine(b)) what += ' in a straight line'
    why = error ?? `the robot has no waypoint ${to} (it has ${numberRows(p.waypoints).length})`
  }
  return `job ${job} step ${step} (${what}) failed: ${why}. The job ended there`
}

/** Resolve joints and pack the immutable job table for either host. */
export function robotSetup(decl: RobotDecl, rigJoints: readonly RobotJoint[]) {
  const byName = new Map(rigJoints.map((j) => [j.name, j]))
  const names = decl.joints ? [...decl.joints] : defaultRobotJoints(rigJoints)
  const spec = names.map((n) => {
    const j = byName.get(n)
    if (!j) throw new Error(`robot joint "${n}" is not a joint of the rig`)
    const unit = robotUnit(j.type)
    // back to native units by multiplying, as the six-axis script always did (deg * (PI / 180)), so poses match to the bit
    const toNative = j.type === 'prismatic' ? 0.001 : Math.PI / 180
    return { name: n, toNative, revolute: j.type !== 'prismatic', min: round6(j.min * unit), max: round6(j.max * unit) }
  })
  const n = spec.length
  const toolGrip = decl.gripJoint && byName.has(decl.gripJoint.name) ? decl.gripJoint : null
  const handGrip = decl.hand && byName.has(decl.hand.gripJoint.name) ? decl.hand.gripJoint : null
  const bind = (arm: Pick<RobotModule, 'input' | 'load'>, p: RobotIo['params']): void => {
    const num = (k: string, d: number): number => (typeof p[k] === 'number' && Number.isFinite(p[k]) ? p[k] as number : d)
    const poses = numberRows(p.waypoints)
    const blends = numberRows(p.blendWaypoints)
    const jobs = numberRows(p.jobs)
    const idle = numberRows(p.pose)[0]
    const home = poses[0] ?? idle
    const speeds = numberRows(p.jointSpeeds)[0]
    const accels = numberRows(p.jointAccels)[0]
    const data = arm.input(14 + n * (7 + poses.length) + blends.length + jobs.length * 5)
    data.set([
      num('speed', 120), num('accel', 720), num('lineSpeed', LINE_SPEED_MM), num('blendDeg', 12), num('lineBlend', LINE_BLEND_MM),
      num('toolSizeX', NaN), Number(robotUsesHand(decl, p)), Number(!!tagName(p.commandTag)), Number(!!tagName(p.resetTag)),
      Number(!!tagName(p.faultTag)), toolGrip?.open ?? 0, toolGrip?.closed ?? 0, handGrip?.open ?? 0, handGrip?.closed ?? 0,
    ])
    let at = 14
    for (let i = 0; i < n; i++) {
      const j = spec[i]!
      data.set([j.min, j.max, Number(j.revolute), idle?.length === n ? idle[i]! : 0, home?.length === n ? home[i]! : NaN,
        speeds?.[i] ?? NaN, accels?.[i] ?? NaN], at)
      at += 7
    }
    for (const row of poses) for (let i = 0; i < n; i++) data[at++] = row[i] ?? NaN
    for (const row of blends) data[at++] = row[0] ?? NaN
    for (const row of jobs) for (let i = 0; i < 5; i++) data[at++] = row[i] ?? 0
    arm.load(n, poses.length, blends.length, robotJobCount(jobs, p.jobNames))
  }
  return { names, spec, toolGrip, handGrip, bind }
}

/** Build the controller for `decl` over the rig's `rigJoints`. Throws when the declaration names a joint the rig lacks. */
export function createRobot(decl: RobotDecl, rigJoints: readonly RobotJoint[]): Robot {
  const { names, spec, toolGrip, handGrip, bind } = robotSetup(decl, rigJoints)
  const n = spec.length
  // A part edit reattaches the robot. Its taught rows and rig stay fixed for
  // the lifetime of this instance, including a stop and resume.
  const arm = new RobotModule()
  let loaded = false
  let needsTick = false

  const load = (p: RobotIo['params']): void => {
    bind(arm, p)
    loaded = true
  }

  const step = (io: RobotIo, host?: RobotHost): void => {
    const p = io.params
    if (!loaded) load(p)
    const gripper = robotUsesHand(decl, p) ? decl.hand!.gripper : decl.gripper
    const enable = tagName(p.enableTag)
    const stop = tagName(p.stopTag)
    const reset = tagName(p.resetTag)
    const execute = io.rising(tagName(p.executeTag))
    const command = tagName(p.commandTag)
    const index = tagName(p.indexTag)
    const grip = tagName(p.gripperTag)
    let inputs = 0
    for (let i = 0; i < ROBOT_IO_COUNT; i++) {
      const tag = tagName(p[inputTags[i]!])
      if (tag && io.readTag(tag)) inputs |= 1 << i
    }
    // The program writes its first outputs after the parts' first tick. A
    // missing sample is distinct from a circuit the program drove low.
    const sample = arm.input(12)
    sample[0] = io.dt
    sample[1] = Number(host?.hold === true)
    sample[2] = io.tagDriven(enable) ? Number(io.readTag(enable)) : NaN
    sample[3] = stop && io.tagDriven(stop) && host?.hasValue?.(stop) !== false ? Number(io.readTag(stop)) : NaN
    sample[4] = Number(execute)
    sample[5] = Number(!!reset && io.rising(reset))
    sample[6] = execute && command ? io.readNumber(command) : 0
    sample[7] = execute && index ? io.readNumber(index) : 0
    sample[8] = Number(!!grip && io.readTag(grip))
    sample[9] = inputs
    sample[10] = Number(!!gripper && !!host?.heldReach)
    sample[11] = gripper ? host?.heldReach?.(gripper) ?? NaN : NaN

    // The host owns the rig and its solver caches. Return each answer before
    // reading the next request, since a solve can grow Wasm memory.
    let result = arm.tick()
    let error: string | undefined
    while (result[0] !== 0) {
      const solved = result[0] === 1
        ? host?.slot?.(Array.from(result.subarray(2)), result[1]!) ?? { error: 'this host does not solve patterns' }
        : host?.line?.(Array.from(result.subarray(1, 1 + n)), Array.from(result.subarray(1 + n))) ?? { error: 'this host does not solve straight lines' }
      let length: number
      if ('error' in solved) {
        error = solved.error
        length = -2
      } else if ('row' in solved) {
        arm.input(solved.row.length).set(solved.row)
        length = -1
      } else {
        const { rate, rows } = solved.path
        const data = arm.input(n + rows.length)
        data.set(rate)
        data.set(rows, n)
        length = solved.path.length
      }
      result = arm.solved(length)
    }

    const jointStart = 7 + outputTags.length
    if (result.length > jointStart + n) host?.failed?.(failureText(p, result.subarray(jointStart + n), error))
    needsTick = !!result[1]
    for (let i = 0; i < n; i++) io.setJoint(spec[i]!.name, result[jointStart + i]! * spec[i]!.toNative)
    if (toolGrip) io.setJoint(toolGrip.name, result[5]!)
    if (handGrip) io.setJoint(handGrip.name, result[6]!)
    if (decl.gripper) io.setGrip(decl.gripper, !!result[3])
    if (decl.hand) io.setGrip(decl.hand.gripper, !!result[4])
    if (decl.lamp) io.setEmissive(decl.lamp, !!result[3])
    for (let i = 0; i < outputTags.length; i++) {
      const tag = tagName(p[outputTags[i]!])
      if (tag) io.writeTag(tag, !!result[7 + i])
    }
    if ('jobs' in p) io.report('jobs', result[2]!)
  }

  return {
    joints: names, step,
    get needsTick() { return needsTick },
    checkpoint: () => ({ needsTick, job: loaded ? arm.checkpoint() : undefined }),
    restore(state, params) {
      if (state.job) {
        load(params)
        arm.restore(state.job)
      }
      needsTick = state.needsTick
    },
  }
}
