import type { FlowFact } from '../core/flow/flowFacts'
import type { TagTrace, TestObservationReport, TestResult, TestSpec, TraceWindow } from '../core/project/projectTest'
import type { ProjectJSON } from '../core/project/project'
import type { ModuleHostOptions } from '../plc/moduleHost'
import type { CargoSnapshot } from '../core/project/projectProbe'
import { readWorldPacket } from './nativeWorldFrame'
import { projectInstances } from './webProjectInstances'
import { worldCatalog } from './webWorld'
import { openWorld } from './worldModule'

export class ProjectRejected extends Error {}

export interface ProjectSummary {
  name: string
  version: number
  hz: number
  parts: number
  packages: number
  tests: number
}

export interface TrialObservations {
  trace?: 'all' | readonly string[]
  windows?: readonly TraceWindow[]
  cargo?: readonly number[]
}

export interface TrialSamples {
  traces?: TagTrace[][]
  cargo?: CargoSnapshot[]
  cargoMissed?: number[]
}

export interface ProjectVerdict extends TestResult, TrialSamples {
  name: string | null
  report: TestObservationReport
  facts: FlowFact[]
  factsOverflow: number
  steps: number
  hz: number
  scans: number
  final: { step: number; world: number; plc: number | null }
}

interface ExperimentVerdict extends ProjectVerdict {
  production: { spawned: number; live: number; completed: number; cycleSeconds: number }
}

function sampled<T extends ProjectVerdict>(verdict: T, observations?: TrialObservations): T {
  if (observations?.trace && verdict.traces?.length !== (observations.windows?.length ?? 1)) {
    throw Error('Incomplete project test trace')
  }
  if (observations?.cargo && (verdict.cargo?.length ?? -1) + (verdict.cargoMissed?.length ?? -1) !== observations.cargo.length) {
    throw Error('Incomplete project test cargo snapshots')
  }
  // The script runner displays traces in the host locale.
  for (const window of verdict.traces ?? []) window.sort((a, b) => a.tag.localeCompare(b.tag))
  return verdict
}

type Variant = Pick<TestSpec, 'inputs' | 'uses' | 'actions' | 'faults'> & { name: string }

async function projectChannel(receive: (packet: Uint8Array) => void, modules?: ModuleHostOptions) {
  const [world, catalog] = await Promise.all([openWorld(receive, undefined, modules), worldCatalog()])
  world.catalog(catalog)
  return { world, send: world.send }
}

interface PartInterval {
  steps: number
  inputs: Record<string, boolean | number>
  params?: object
  select?: string[]
}

interface PartSamples {
  hz: number
  samples: Record<string, string | boolean | number>[]
}

/** Only unsupported placements can move to the script host. Preserve the
 * engine's diagnostic for a failure after the trial has started. */
export async function webComponentSequence(project: ProjectJSON, checkpoints: PartInterval[]): Promise<PartSamples | undefined> {
  let packet: Uint8Array | undefined
  const { send } = await projectChannel(bytes => { packet = bytes })
  try {
    send({ type: 'componentSequence', project, checkpoints })
  } catch (error) {
    if (!packet) throw error
  }
  if (!packet) throw Error('Missing part trial reply')
  const { message } = readWorldPacket(packet)
  if (message.type === 'needsPlan') return
  if (message.type !== 'componentSequence' || message.result?.samples?.length !== checkpoints.length)
    throw Error(message.message ?? 'Incomplete part trial reply')
  return message.result
}

/** Standalone, synchronous runs in a dedicated worker. The editor continues
 * to compile its live scene, including changes made since the file opened. A project with a controller module
 * says so in `module`, since the module's thread has to start first. */
export async function openWebProject(bytes: Uint8Array, options: ModuleHostOptions & { module?: boolean } = {}) {
  let packet: Uint8Array | undefined
  let session: ((packet: Uint8Array) => void) | undefined
  const { world, send } = await projectChannel(bytes => {
    if (session) session(bytes)
    else packet = bytes
  }, options)
  if (options.module) await world.prepareModules()

  function reply(type: string, issue: () => void) {
    if (session) throw Error('This project is already running')
    packet = undefined
    try { issue() } catch (cause) {
      if (!packet) throw cause
    }
    if (!packet) throw Error('Missing project reply')
    const result = readWorldPacket(packet)
    const { message } = result
    if (message.type !== type) throw new ProjectRejected(message.message ?? message.reason ?? 'Unexpected project reply')
    return result
  }

  const ask = (type: string, issue: () => void) => reply(type, issue).message
  function instanceError(): never {
    const failure = packet && readWorldPacket(packet).message
    throw new ProjectRejected(failure?.message ?? 'Invalid project instance')
  }
  const instances = projectInstances(
    request => reply('instance', () => send({ type: 'instance', ...request })),
    (id, steps) => {
      packet = undefined
      if (!world.stepInstance(id, steps)) instanceError()
    },
    id => {
      packet = undefined
      return world.instanceMotion(id) ?? instanceError()
    },
  )
  const summary: ProjectSummary = ask('project', () => world.project(bytes)).summary
  return {
    summary,
    instance: instances.start,
    replay: instances.replay,
    /** Cases use one-based manifest order, just as in the native CLI. */
    test(index: number, variant?: Variant, observations?: TrialObservations): ProjectVerdict {
      return sampled(ask('projectTest', () => send({ type: 'projectTest', case: index, variant, observations })).result, observations)
    },
    /** The run may have its own schedule and no checks. Saved cases stay unchanged. */
    experiment(spec: TestSpec, observations?: TrialObservations): ExperimentVerdict {
      return sampled(ask('projectExperiment', () => send({ type: 'projectExperiment', spec, observations })).result, observations)
    },
    /** A session consumes the plan. The host chooses when to pump its clock. */
    start(receive: (packet: Uint8Array) => void, options: { paused?: boolean; recordInputs?: boolean } = {}) {
      if (session) throw Error('This project is already running')
      if (instances.active()) throw Error('Dispose project instances and checkpoints before starting live playback')
      session = receive
      send({ type: 'startProject', paused: options.paused, recordInputs: options.recordInputs })
      return { send, pump: world.pump }
    },
  }
}
