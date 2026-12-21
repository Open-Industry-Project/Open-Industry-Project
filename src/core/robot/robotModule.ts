import { coreWasmModule } from '../wasmStore'
import { jointLimits, rigIterationPlan, rigLinkIndex, type RigParams, type Vec3 } from '../rig/rigPose'
import type { RobotIkGoal, RobotIkResult, RobotKinematics } from './robotIk'

declare const WebAssembly: {
  Instance: new (module: object) => { exports: unknown }
}

interface Kernel {
  memory: { buffer: ArrayBuffer }
  buffer(size: number): number
  result_len(): number
  plan(mode: number, joints: number, links: number, count: number): number
  offset(index: number): number
  path_row(n: number, t: number): number
  solids(bodies: number, scale: number, carrying: boolean): number
  reach(n: number): number
  samples(n: number, fine: number, from: number, to: number): number
  clash_groups(groups: number): number
  land(): number
  robot_load(n: number, poses: number, blends: number, jobs: number): void
  robot_checkpoint(): number
  robot_restore(): number
  robot_tick(): number
  robot_solved(length: number): number
}

/** The input and output buffers are borrowed until the next call. A solve
 * can grow memory, so acquire the output view after it returns. */
export class RobotModule {
  readonly wasm: Kernel

  constructor() {
    this.wasm = new WebAssembly.Instance(coreWasmModule('robot')).exports as Kernel
  }

  input(size: number): Float64Array {
    const at = this.wasm.buffer(size)
    return new Float64Array(this.wasm.memory.buffer, at, size)
  }

  output(at: number): Float64Array {
    return new Float64Array(this.wasm.memory.buffer, at, this.wasm.result_len())
  }

  load(n: number, poses: number, blends: number, jobs: number): void {
    this.wasm.robot_load(n, poses, blends, jobs)
  }

  checkpoint(): Float64Array {
    return this.output(this.wasm.robot_checkpoint()).slice()
  }

  restore(data: Float64Array): void {
    this.input(data.length).set(data)
    if (!this.wasm.robot_restore()) throw Error('Invalid robot checkpoint')
  }

  tick(): Float64Array {
    return this.output(this.wasm.robot_tick())
  }

  solved(length: number): Float64Array {
    return this.output(this.wasm.robot_solved(length))
  }
}

let shared: RobotModule | undefined
export function planner(): RobotModule {
  return shared ??= new RobotModule()
}

type Seed = Readonly<Record<string, number>>
type Goal = Omit<RobotIkGoal, 'seed'>
const mode = { solve: 0, keeping: 1, search: 2, ready: 3, slot: 4, line: 5 } as const

type Arm = Pick<RobotKinematics, 'geometry' | 'joints' | 'end'>
type Target = Omit<Goal, 'geometry' | 'joints' | 'end'>

function planInput(kin: Arm, goal: Target, seeds: readonly Seed[], rows: readonly (readonly number[])[], owned: boolean) {
  const { geometry, joints } = kin
  const n = joints.length
  const { scale = 1, params = {} } = goal
  const indices = rigLinkIndex(geometry)
  const index = (link: string) => indices.get(link) ?? -1
  const rig = rigIterationPlan(geometry, joints, params, seeds)
  const size = 21 + (7 + seeds.length + rows.length) * n + rig.length
  const input = owned ? new Float64Array(size) : planner().input(size)
  input.set([index(kin.end), scale, ...goal.target, goal.tolerance?.miss ?? 1e-4, goal.tolerance?.turn ?? 1e-4])
  // NaN means unconstrained. A missing named link (-1) fails the solve.
  const constraint = (at: number, a: Goal['approach']) => {
    if (a) input.set([index(a.link), ...a.axis, ...a.toward], at)
    else input[at] = NaN
  }
  constraint(7, goal.approach)
  constraint(14, goal.face)
  let at = 21
  for (const j of joints) {
    input.set([index(j.link), Number(j.type === 'revolute'), ...jointLimits(j, params), ...j.axis], at)
    at += 7
  }
  for (const seed of seeds) for (const j of joints) input[at++] = seed[j.name] ?? 0
  for (const row of rows) for (let i = 0; i < n; i++) input[at++] = row[i] ?? 0

  input.set(rig, at)
  return input
}

function plan(kind: keyof typeof mode, kin: Arm, goal: Target, seeds: readonly Seed[], rows: readonly (readonly number[])[]) {
  planInput(kin, goal, seeds, rows, false)
  const n = kin.joints.length
  const links = kin.geometry.links.length
  const kernel = planner()
  return kernel.output(kernel.wasm.plan(mode[kind], n, links, seeds.length))
}

export function solve(kind: 'solve' | 'keeping' | 'search', goal: Goal, seeds: readonly Seed[]): RobotIkResult {
  const joints = goal.joints.map((name) => goal.geometry.joints.find((j) => j.name === name)).filter((j) => j !== undefined)
  const result = plan(kind, { geometry: goal.geometry, end: goal.end, joints }, goal, seeds, [])
  const values = { ...seeds[result[2]!] }
  joints.forEach((j, i) => { values[j.name] = result[i + 3]! })
  return { values, miss: result[0]!, turn: result[1]! }
}

function rowGoal(kin: RobotKinematics, params: Readonly<Record<string, unknown>>, target: Vec3) {
  return {
    scale: typeof params.scale === 'number' && params.scale > 0 ? params.scale : 1,
    params: params as RigParams, target,
    ...(kin.approach ? { approach: { ...kin.approach, toward: [0, 0, 0] as Vec3 } } : {}),
  }
}

/** Static packet for the native job controller. It inserts a target and the requested rows on demand. */
export function robotPlanTemplate(kin: RobotKinematics, params: Readonly<Record<string, unknown>>) {
  return planInput(kin, rowGoal(kin, params, [0, 0, 0]), [], [], true)
}

/** A ready pose needs only the tool axis. A slot holds its taught direction,
 * and a line turns the tool between the two taught rows. */
export function planRows(kind: 'ready' | 'line' | 'slot', kin: RobotKinematics, params: Readonly<Record<string, unknown>>, rows: readonly (readonly number[])[], target: Vec3 = [0, 0, 0]) {
  return plan(kind, kin, rowGoal(kin, params, target), [], rows)
}

interface Limit { min: number; max: number; revolute: boolean }

export function landing(limits: readonly Limit[], from: readonly number[], to: readonly number[]): number[] {
  const data = planner().input(limits.length * 5)
  let at = 0
  for (const [i, limit] of limits.entries()) {
    data[at++] = limit.min
    data[at++] = limit.max
    data[at++] = Number(limit.revolute)
    data[at++] = from[i] ?? 0
    data[at++] = to[i] ?? from[i] ?? 0
  }
  const kernel = planner()
  return Array.from(kernel.output(kernel.wasm.land()))
}
