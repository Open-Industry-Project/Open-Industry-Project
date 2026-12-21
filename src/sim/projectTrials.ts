import { testTiming } from '../core/observationModule'
import type { ProjectJSON } from '../core/project/project'
import { CargoSnapshots, type ProbeSampler } from '../core/project/projectProbe'
import { TraceRecorder, type SampleValue, type TestEvaluator, type TestSpec } from '../core/project/projectTest'
import { toSimRate } from '../core/types'
import { FixedRun } from './fixedRun'
import type { PlcGroup } from './plcGroup'
import type { ProjectTestBus } from './projectTestBus'
import type { ProjectPhysics, ProjectWorld } from './projectPhysics'
import { runProjectTestWithEngine, type ProjectTestFactory, type ProjectTestOptions } from './projectTestRunner'

type Tags = Record<string, SampleValue>
interface Cursor {
  unscanned: boolean
  prevSample: Tags | null
}

interface Trial {
  world: ProjectWorld
  physics?: ProjectPhysics
  group?: PlcGroup
  bus: ProjectTestBus
  probes: ProbeSampler
  evaluator: TestEvaluator
  trace?: TraceRecorder
  cargo?: CargoSnapshots
  heldTags: Tags
  jams: { body: number | null; caught: boolean }[]
}

/** One prefix per worker. The restore functions own their snapshots and
 * never retain a running world or the compiled program's live memory. */
export class TrialPrefix {
  private saved?: ReturnType<typeof capture>
  constructor(readonly step: number) {}

  resume() {
    return this.saved && new FixedRun(this.saved.world(), { physics: this.saved.physics })
  }

  restore(trial: Trial): Cursor | undefined {
    return this.saved?.restore(trial)
  }

  save(trial: Trial, cursor: Cursor) {
    this.dispose()
    this.saved = capture(trial, cursor)
  }

  dispose() {
    this.saved?.dispose?.()
    this.saved = undefined
  }
}

function capture(t: Trial, cursor: Cursor) {
  const plc = t.group?.captureLocal()
  if (t.group && !plc) return
  const contact = t.physics === 'rust' ? t.world.captureContactTrial?.() : null
  const world = contact?.restore ?? t.world.captureLocal?.()
  if (!world) return
  const step = t.world.stepCount, digest = t.world.stateHash(), program = t.group?.stateHash()
  const bus = t.bus.capture(), probes = t.probes.capture(), evaluator = t.evaluator.capture()
  const trace = t.trace?.capture(), cargo = t.cargo?.capture()
  const held = { ...t.heldTags }
  const jams = t.jams.map(({ body, caught }) => ({ body, caught }))
  return {
    world, physics: t.physics, dispose: contact?.dispose,
    restore(fresh: Trial) {
      plc?.(fresh.group!)
      if (fresh.world.stepCount !== step || fresh.world.stateHash() !== digest || fresh.group?.stateHash() !== program)
        throw Error('Simulation diverged at the experiment branch')
      bus(fresh.bus)
      probes(fresh.probes)
      evaluator(fresh.evaluator)
      trace?.(fresh.trace!)
      cargo?.(fresh.cargo!)
      Object.assign(fresh.heldTags, held)
      jams.forEach((j, i) => Object.assign(fresh.jams[i]!, j))
      return cursor
    },
  }
}

// A future fault can have an idle status bit or a trace entry from step zero.
// Include all faults and only the inputs and actions already delivered.
function signature(spec: TestSpec, last: number) {
  const { duration, scanMs, checks, faults = [], inputs = [], uses = [], actions = [] } = spec
  const before = (event: { at: number }) => event.at <= last + 1e-9
  return fingerprint([duration, scanMs, checks, faults, inputs.filter(before), uses.filter(before), actions.filter(before)])
}

// JSON renders both signs of zero as 0. They can drive different PLC arithmetic.
function fingerprint(value: unknown) {
  return JSON.stringify(value, (_, v) => Object.is(v, -0) ? { '-0': true } : v)
}

function firstChange(a: TestSpec, b: TestSpec) {
  let at = Infinity
  for (const key of ['inputs', 'uses', 'actions'] as const) {
    const left = [...(a[key] ?? [])].sort((x, y) => x.at - y.at)
    const right = [...(b[key] ?? [])].sort((x, y) => x.at - y.at)
    for (let i = 0; i < Math.max(left.length, right.length); i++) {
      if (fingerprint(left[i]) === fingerprint(right[i])) continue
      at = Math.min(at, left[i]?.at ?? Infinity, right[i]?.at ?? Infinity)
      break
    }
  }
  return at
}

/** Last complete step shared by the first test and its compatible variants.
 * Each run still checks its own history before restoring the prefix. */
export function commonTrialStep(tests: readonly TestSpec[], hz: number): number {
  if (tests.length < 2) return 0
  const first = tests[0]!
  const plan = signature(first, -1)
  let at = Infinity
  for (let i = 1; i < tests.length; i++) {
    const test = tests[i]!
    if (signature(test, -1) !== plan) continue
    const time = firstChange(first, test)
    if (time > 1e-9) at = Math.min(time, at)
  }
  const step = testTiming().first_step(at, hz)
  return step < testTiming().steps(first.duration, hz) ? step : 0
}

/** The source, trace and cargo requests stay fixed for this series. */
export function projectTrials(create: ProjectTestFactory, project: ProjectJSON, base: TestSpec, options: {
  step?: number
  cargo?: readonly number[]
  trace?: readonly string[]
  compiled?: Pick<ProjectTestOptions, 'module' | 'onStep'>
  kept: ProjectTestOptions['kept']
}) {
  const { step = 0, cargo, trace, kept } = options
  const last = (step - 1) / toSimRate(project.simHz)
  const prefix = step > 0 && !options.compiled ? new TrialPrefix(step) : undefined
  const common = prefix && signature(base, last)
  const run = (spec: TestSpec, onFinish?: ProjectTestOptions['onFinish'], timing?: ProjectTestOptions['timing']) => {
    const snaps = cargo ? new CargoSnapshots(cargo) : undefined
    const tags = trace ? new TraceRecorder(trace) : undefined
    const result = runProjectTestWithEngine(create, project, spec, {
      kept, ...options.compiled, trace: tags, cargo: snaps, onFinish, timing,
      trial: prefix && signature(spec, last) === common ? prefix : undefined,
    })
    return { result, trace: tags?.result(), cargo: snaps?.snapshots, cargoMissed: snaps?.missed() }
  }
  return Object.assign(run, { dispose: () => prefix?.dispose() })
}
