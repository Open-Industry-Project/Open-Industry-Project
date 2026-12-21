import { isCargoPart, type BoxFrame } from '../core/frame'
import { getPackage, withProjectPackages } from '../core/parts/partRegistry'
import { NO_SANDBOX, partSandboxActive } from '../core/parts/partSandbox'
import type { ProjectJSON } from '../core/project/project'
import { testActions } from '../core/project/testActions'
import { validateScene } from '../core/scene/scene'
import type { SignalValue } from '../core/signalImage'
import { toSimRate, type SceneJSON } from '../core/types'
import type { LocalPlcLink } from '../plc/link/plcLink'
import type { FixedRun } from './fixedRun'
import { PlcGroup } from './plcGroup'
import type { MachinePlcStatus } from './plcHost'
import { saveProjectRun, type ProjectCheckpoint } from './projectCheckpoint'
import { projectPhysics, type ProjectFactory, type ProjectWorld } from './projectPhysics'
import { declinedEdit, projectEdit, startProject } from './projectRuntime'
import { validatePlcActions, validateUse } from './projectTestActions'
import { replayInto } from './replayRun'
import type { RunInput } from './runInputs'
import { cutoffText, type RunLog } from './runLog'
import { prepareReplayScripts } from './scriptCompiler'

export type RuntimeInput = Extract<RunInput, { type: 'usePart' | 'dispense' | 'moveBody' | 'freezeBody' |
  'setTags' | 'setDrivenTags' | 'forceTag' | 'setForces' | 'writePlcVars' | 'controlMachinePlc' | 'setScanPeriod' }>
  | { type: 'rebindProgram'; controller?: string; wired: { inputs: string[]; outputs: string[] } }
  | { type: 'applyProgram'; source: string; warm?: boolean }

export interface RuntimeState {
  step: number
  hz: number
  scans: number
  worldHash: number
  plcHash: number | null
  tags: Record<string, SignalValue>
  machinePlcs?: MachinePlcStatus[]
  physicsErrors?: { steps: number; flags: number }
}

export interface RuntimeCheckpoint extends Pick<ProjectCheckpoint, 'step' | 'method' | 'fallback'> {
  restore(): RuntimeInstance
  dispose(): void
}

export interface RuntimeInstance {
  step(steps: number): void
  input(input: RuntimeInput): void
  inspect(tags?: readonly string[]): RuntimeState
  frame(): BoxFrame
  motion(): { ids: Uint32Array; poses: Float32Array }
  recording(): RunLog & { finalPlc: number | null }
  checkpoint(): RuntimeCheckpoint
  dispose(): void
}

type Run = FixedRun<ProjectWorld>
type Layout = Pick<ProjectJSON, 'scene' | 'packages'> & {
  /** Binds an online edit as the run was bound. A replayed recording has no task table to bind it with. */
  edit?: (source: string) => string
}

/** The session owns the immutable revision and its compiled physics factory.
 * Only idle programs may be restarted. Each active world has its own PLC memory. */
export class RuntimePlan {
  private readonly layout: Layout

  constructor(private readonly project: ProjectJSON, private readonly create: ProjectFactory,
    private readonly kept = new Map<string, LocalPlcLink>()) {
    // A legacy scene can still carry definitions when the host has no catalog.
    const { scene, packages } = project
    this.layout = { scene, packages: scene.packages?.length ? [...scene.packages, ...(packages ?? [])] : packages ?? [],
      edit: source => projectEdit(project, source) }
    if (this.layout.packages !== packages) Object.freeze(this.layout.packages)
  }

  start(): RuntimeInstance {
    if (!partSandboxActive()) throw Error(NO_SANDBOX)
    const { project, create, kept, layout } = this
    return withProjectPackages(layout, () => {
      const lease = new Map(kept)
      let run: Run
      try {
        run = startProject(create, project, true, lease)
      } finally {
        // A cold restart returns a fresh link to the same arena. Remove
        // every arena touched by the attach, even on a failed bind.
        for (const [key, link] of lease) {
          if (kept.get(key) === link) lease.delete(key)
          else kept.delete(key)
        }
      }
      return instance(run, layout, create, () => {
        for (const [key, link] of lease) if (!kept.has(key)) kept.set(key, link)
        lease.clear()
      })
    })
  }
}

function point(saved: ProjectCheckpoint, layout: Layout, create: ProjectFactory): RuntimeCheckpoint {
  let closed = false
  return {
    step: saved.step, method: saved.method, fallback: saved.fallback,
    restore() {
      if (closed) throw Error('Checkpoint has been disposed')
      return withProjectPackages(layout, () => instance(saved.restore(), layout, create))
    },
    dispose() {
      if (closed) return
      closed = true
      saved.dispose?.()
    },
  }
}

function instance(run: Run, layout: Layout, create: ProjectFactory, release?: () => void): RuntimeInstance {
  let closed = false
  let failed = false
  const use = <T>(fn: () => T) => {
    if (closed) throw Error('Simulation has been disposed')
    if (failed) throw Error('Simulation failed. Restore a checkpoint or start a new run.')
    return withProjectPackages(layout, fn)
  }
  const { world } = run
  return {
    step(steps) {
      if (!Number.isSafeInteger(steps) || steps < 1 || !Number.isSafeInteger(world.stepCount + steps))
        throw Error('Expected a positive whole number of simulation steps')
      use(() => {
        // A scan fault can detach the PLC or leave a partially executed
        // step. Never let a later request continue with that state.
        failed = true
        try {
          for (let i = 0; i < steps; i++) if (!run.step()) throw Error('Step interrupted')
          failed = false
        } catch (error) {
          throw Error(`Simulation failed at step ${world.stepCount + 1}: ${error instanceof Error ? error.message : error}`, { cause: error })
        }
      })
    },
    input(input) {
      use(() => {
        const command = structuredClone(input)
        checkInput(command, layout.scene, run)
        if (command.type === 'applyProgram') {
          if (!layout.edit) throw Error('Start the project to edit its program. A replayed recording cannot bind an edit.')
          command.source = layout.edit(command.source)
          if (!run.applyProgram(command.source, command.warm)) throw declinedEdit(command.source)
          return
        }
        failed = true
        run.input(command)
        failed = false
      })
    },
    inspect(names = []) {
      return use(() => {
        if (!Array.isArray(names) || names.some(n => typeof n !== 'string' || !n)) throw Error('Expected tag names')
        const tags: RuntimeState['tags'] = Object.create(null)
        const plc = run.controller
        const scans = plc?.perf.scans ?? 0
        if (names.length) {
          const values = plc instanceof PlcGroup ? plc.readTags(names) : undefined
          const signals = world.behaviorSignals()
          const table = signals ? undefined : world.behaviorTagWrites()
          for (const [i, name] of names.entries()) {
            const device = signals ? signals.read(signals.slot(name)) : table && Object.hasOwn(table, name) ? table[name] : undefined
            const value = scans ? values?.[i] ?? device : device ?? values?.[i]
            if (value !== undefined) tags[name] = value
          }
        }
        const machinePlcs = plc instanceof PlcGroup && plc.machineStates()
        return {
          step: world.stepCount, hz: world.hz, scans, worldHash: world.stateHash(), plcHash: plc?.stateHash() ?? null, tags,
          ...(machinePlcs && { machinePlcs }),
          ...(world.physicsErrors?.steps && { physicsErrors: { ...world.physicsErrors } }),
        }
      })
    },
    motion() {
      return use(() => {
        // Borrow the solver columns only while packing the linked world's
        // transfer format. No lamps, part records or appearance data leave it.
        const frame = world.probeFrame?.([]) ?? world.frame()
        const { count, positions, quats } = frame
        const packet = new ArrayBuffer(32 * count)
        const ids = new Uint32Array(packet, 0, count)
        const poses = new Float32Array(packet, 4 * count, 7 * count)
        ids.set(frame.ids)
        for (let i = 0; i < count; i++) {
          for (let j = 0; j < 3; j++) poses[7 * i + j] = positions[3 * i + j]!
          for (let j = 0; j < 4; j++) poses[7 * i + 3 + j] = quats[4 * i + j]!
        }
        return { ids, poses }
      })
    },
    frame() {
      return use(() => {
        const frame = world.frame()
        if (run.physics === 'guided') return structuredClone(frame)
        // SimWorld already exports independent packed columns. The nested
        // tag and shape records can still point into a device or its library.
        const { ids, positions, quats, halfExtents, colors, kinds, caps, ...records } = frame
        return { ...structuredClone(records), ids, positions, quats, halfExtents, colors, kinds, caps }
      })
    },
    recording() {
      return use(() => {
        const log = run.readRun()
        if (!log || log.cutoff) throw Error('Incomplete recording: ' + cutoffText(log ?? {}))
        return { ...structuredClone(log), finalPlc: run.controller?.stateHash() ?? null }
      })
    },
    checkpoint: () => use(() => point(saveProjectRun(run, create), layout, create)),
    dispose() {
      if (closed) return
      closed = true
      try { withProjectPackages(layout, () => run.dispose()) } finally { if (!failed) release?.() }
    },
  }
}

function tagNames(names: unknown) {
  return Array.isArray(names) && names.every(name => typeof name === 'string' && name.trim().length > 0)
}

/** Use the project test action parser at this boundary too. Live edits and
 * controller attachment belong to the plan and must never reach run.input. */
function checkInput(input: RunInput, scene: SceneJSON, run: Run) {
  const invalid = () => Error('Invalid simulation input: ' + input?.type)
  if (!input || typeof input !== 'object' || Object.hasOwn(input, 'at')) throw invalid()
  switch (input.type) {
    case 'usePart': case 'dispense': {
      if (Object.keys(input).some(k => k !== 'type' && k !== 'partId' && k !== 'link') ||
          ((input.type === 'dispense' || input.link !== undefined) && (typeof input.link !== 'string' || !input.link))) throw invalid()
      if (input.type === 'usePart') return validateUse(scene.parts, input.partId, input.link)
      const part = scene.parts.find(p => p.id === input.partId)
      const rig = part?.type === 'part' ? getPackage(part.packageId)?.geometry : undefined
      if (rig?.kind !== 'rig' || !rig.links.some(l => l.name === input.link && l.magazine)) {
        throw Error(`No magazine "${input.link}" on part "${input.partId}"`)
      }
      return
    }
    case 'moveBody': case 'freezeBody': {
      const part = scene.parts.find(p => p.id === input.partId)
      if (!part || !isCargoPart(part)) throw Error('Expected cargo: ' + input.partId)
      break
    }
    case 'setScanPeriod':
      if (Object.keys(input).some(k => k !== 'type' && k !== 'periodSec') ||
          !Number.isFinite(input.periodSec) || input.periodSec <= 0 ||
          !(run.controller instanceof PlcGroup && run.controller.hasProjectProgram)) throw invalid()
      return
    case 'applyProgram':
      if (Object.keys(input).some(k => k !== 'type' && k !== 'source' && k !== 'warm') || typeof input.source !== 'string' ||
          (input.warm !== undefined && typeof input.warm !== 'boolean') || !run.controller) throw invalid()
      return
    case 'rebindProgram':
      if (Object.keys(input).some(k => k !== 'type' && k !== 'wired' && k !== 'controller') ||
          (input.controller !== undefined && (typeof input.controller !== 'string' || !input.controller.trim())) ||
          !input.wired || Object.keys(input.wired).some(k => k !== 'inputs' && k !== 'outputs') ||
          !tagNames(input.wired.inputs) || !tagNames(input.wired.outputs) ||
          !(run.controller instanceof PlcGroup && run.controller.canSelectPorts(input.controller ?? null))) throw invalid()
      return
    case 'setDrivenTags':
      if (Object.keys(input).some(k => k !== 'type' && k !== 'tags') || !tagNames(input.tags)) throw invalid()
      return
    case 'setTags':
      if (Object.keys(input).some(k => k !== 'type' && k !== 'tags') ||
          !testActions([{ at: 0, type: 'writePlcVars', values: input.tags }], 1, []).length) throw invalid()
      return
    case 'forceTag': case 'setForces': case 'writePlcVars': case 'controlMachinePlc': break
    default: throw invalid()
  }
  const actions = testActions([{ at: 0, ...input }], 1, [])
  if (!actions.length) throw invalid()
  validatePlcActions(actions, run.controller instanceof PlcGroup ? run.controller : undefined)
}

/** Rebuild just the startup commands sent by startProject. Subsequent
 * interventions must pass the same checks as a live request. */
export async function replayRuntime(recording: RunLog & { finalPlc?: number | null }): Promise<RuntimeInstance> {
  if (!partSandboxActive()) throw Error(NO_SANDBOX)
  const log = structuredClone(recording)
  if (!log || !log.physics || log.cutoff || log.hz !== toSimRate(log.hz) ||
      !Number.isSafeInteger(log.end) || log.end < 0 || !log.scene || !Array.isArray(log.inputs) || !Array.isArray(log.checks))
    throw Error('Invalid or incomplete recording')
  if (log.checks.length !== Math.floor(log.end / log.hz) || log.checks.some((c, i) => c.step !== (i + 1) * log.hz))
    throw Error('Missing or misplaced recording checkpoint')
  const [compile] = await Promise.all([projectPhysics(undefined, log.physics), prepareReplayScripts(log)])
  const checked = validateScene(log.scene, new Set(log.scene.packages?.map(pkg => pkg.id)))
  if (!checked.ok) throw Error('Invalid recorded scene: ' + checked.errors.join('; '))
  log.scene = checked.scene
  const layout = { scene: log.scene, packages: log.scene.packages ?? [] }
  Object.freeze(layout.packages)
  return withProjectPackages(layout, () => {
    const create = compile(layout)
    const run = create(log.scene, { hz: log.hz, recordInputs: true })
    try {
      const result = replayInto(run, log, undefined, false, {
        steps: [], stopAt: log.end, at() {},
        beforeInput(index) {
          const { input, step } = log.inputs[index]!
          if (input.type === 'runProgram' && !step && index === 1 && log.inputs[0]!.input.type === 'setDrivenTags'
              && !input.nativePorts && Array.isArray(input.runs) && input.runs.length && input.runs.every(r => r && !r.module
                && typeof r.source === 'string' && (r.controller === null || typeof r.controller === 'string')
                && Number.isFinite(r.periodSec) && r.periodSec! > 0)) return
          checkInput(input, log.scene, run)
        },
      })
      if (result.mismatch) throw Error(`Replay diverged at step ${result.step} in ${result.mismatch}`)
      if (log.finalPlc !== undefined && log.finalPlc !== (run.controller?.stateHash() ?? null))
        throw Error(`Replay diverged at step ${log.end} in PLC memory`)
      if (run.cutoff) throw Error('Restored recording exceeded its budget')
      return instance(run, layout, create)
    } catch (error) {
      run.dispose()
      throw error
    }
  })
}
