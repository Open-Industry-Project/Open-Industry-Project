import { FlowFactLog } from '../core/flow/flowFactLog'
import type { BoxFrame } from '../core/frame'
import { definitionsUsedBy } from '../core/parts/partPackage'
import { getPackage } from '../core/parts/partRegistry'
import type { ProjectJSON } from '../core/project/project'
import { DEFAULT_SCAN_MS } from '../plc/scanEngine'
import { StError, type SourcePos } from '../plc/types'
import { EngineRecording, FrameRecording } from './engineRecording'
import { nativePorts } from './nativePlcPlan'
import { hasCallbacks } from './nativeScene'
import { WorldFrameDecoder } from './nativeWorldFrame'
import { NativeWorldSession } from './nativeWorldSession'
import { projectPhysics } from './projectPhysics'
import { prepareScene, projectControllers, startProject } from './projectRuntime'
import { encodeWorldCommand as encode } from '../core/replayState'
import { cutoffText, type RunLog } from './runLog'
import { worldCatalog } from './webWorld'
import { openWorld } from './worldModule'

function scanFailure(cause: StError | ({ message: string } & Partial<SourcePos>)) {
  const { line, col } = cause instanceof StError ? cause.pos : cause
  const at = line !== undefined && col !== undefined ? ` (line ${line}, column ${col})` : ''
  return new Error(`PLC scan failed: ${cause.message}${at}`, { cause })
}

/** The first and last steps always belong to the clip. */
function* intervals(steps: number, hz: number) {
  const every = Math.max(1, Math.round(hz / 20))
  for (let from = 0; from < steps;) {
    const end = from ? Math.min(steps, (Math.floor(from / every) + 1) * every) : 1
    yield { end, count: end - from }
    from = end
  }
}

/** Drive the same paused Rust session as Play. It publishes tag changes for
 * intermediate ticks, including pulses absent from both adjacent frames. */
async function linkedRecording(project: ProjectJSON, seconds: number, build: string, replay: boolean) {
  if (project.module) return
  const { scene, hz } = prepareScene(project)
  scene.packages = definitionsUsedBy(scene.parts, getPackage)
  if (hasCallbacks(scene)) return
  const { programs, links, driven } = projectControllers(scene, project.stProgram ?? '', project.controller,
    project.stScanMs ?? DEFAULT_SCAN_MS)
  const recording = new FrameRecording()
  const decoder = new WorldFrameDecoder()
  const facts = new FlowFactLog()
  // A paused batch has a fixed step count. It needn't yield midway to the
  // worker's wall-clock timer when the machine is busy.
  const world = await openWorld(bytes => session.receive(bytes), () => 0)
  world.catalog(await worldCatalog())
  const state: { frame?: BoxFrame; log?: RunLog | null; done: number; fallback?: boolean; fault?: unknown } = { done: 0 }
  function send(bytes: Uint8Array) {
    try { world.command(bytes) }
    catch (error) { state.fault = error; throw error }
  }
  const session = new NativeWorldSession({
    web: true,
    async open() {},
    async close() {},
    async prepare(start, commands, ports) {
      const { prepareNativeWorld } = await import('./nativeWorldPlan')
      const plan = await prepareNativeWorld(start, commands, ports)
      return plan ? encode({ type: 'init', plan, commands, recordInputs: replay, compactIo: true }) : null
    },
    async initialize(bytes) { send(bytes) },
    async world(message) { send(encode(message)) },
    async legacy() {
      if (state.fault) throw state.fault
      state.fallback = true
    },
    // A guided layout can leave its supported region. No callbacks or live
    // inputs have run, so the script host can record from the same start.
    transfer() { state.fallback = true },
    post(message) {
      switch (message.type) {
        case 'error': throw Error(message.message)
        case 'plcFault': throw scanFailure(message)
        case 'tagChanges': recording.tags.accept(message.changes); break
        case 'frame':
          if (message.replayCut) throw Error('Input capture stopped: ' + cutoffText({ cutoff: message.replayCut.reason, cutoffMessage: message.replayCut.message }))
          if (message.tagChanges) recording.tags.accept(message.tagChanges)
          if (message.flowFacts) facts.accept(message.flowFacts, message.flowOverflow)
          state.frame = decoder.accept(message)
          break
        case 'stepped':
          if (message.interrupted || state.done + message.steps !== message.seq) throw Error('Interrupted recording step')
          state.done = message.seq
          break
        case 'runLog': state.log = message.log; break
      }
    },
  })
  await session.command({ type: 'start', scene, hz, deferStepping: true, recordInputs: replay })
  if (driven) {
    await session.command({ type: 'setDrivenTags', tags: driven })
    await session.command({ type: 'runProgram', runs: programs, nativePorts: nativePorts(links) })
  }
  if (!replay) await session.command({ type: 'recordWatch', names: [], epoch: 0, recordTags: true })
  await session.command({ type: 'setPaused', paused: true })
  await session.command({ type: 'beginStepping' })
  if (state.fallback) return
  const steps = Math.ceil(seconds * hz)
  for (const { end, count } of intervals(steps, hz)) {
    await session.command({ type: 'step', steps: count, seq: end })
    world.pump()
    if (state.fallback) return
    if (state.done !== end || !state.frame || Math.round(state.frame.simTime * hz) !== end) {
      throw Error('Missing recording frame at step ' + end)
    }
    recording.capture(state.frame)
  }
  if (replay) {
    await session.command({ type: 'readRun', seq: 1 })
    if (!state.log || state.log.end !== steps || state.log.cutoff) throw Error('Incomplete recording input history')
  }
  const packets = recording.encode(build, facts.all(), state.log ?? null)
  return { backend: 'linked', hz, steps, history: recording.history, packets }
}

export async function recordProject(project: ProjectJSON, seconds: number, build: string, replay = false) {
  const linked = await linkedRecording(project, seconds, build, replay)
  if (linked) return linked
  const compile = await projectPhysics()
  const engine = startProject(compile(project), project, replay)
  try {
    const recording = new EngineRecording(engine)
    const hz = engine.world.hz
    const steps = Math.ceil(seconds * hz)
    for (const { count } of intervals(steps, hz)) {
      for (let i = 0; i < count; i++) engine.step()
      recording.sample()
    }
    if (engine.cutoff) throw Error('Input capture stopped: ' + cutoffText({ cutoff: engine.cutoff.reason, cutoffMessage: engine.cutoff.message }))
    return { backend: 'worker', hz, steps, history: recording.history, packets: recording.file(build, replay) }
  } catch (error) {
    if (error instanceof StError) throw scanFailure(error)
    throw error
  } finally { engine.dispose() }
}
