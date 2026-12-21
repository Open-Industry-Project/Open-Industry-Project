// A CLI process and a browser worker load the same Rust review module.
// On desktop the existing worker pipe carries these requests to oip-headless.
import { toSimRate } from '../core/types'
import { localPrograms } from './nativePlcPlan'
import { canCompileScene, hasCallbacks, nativeScene } from './nativeScene'
import { readWorldPacket } from './nativeWorldFrame'
import type { MainToWorker, NativePorts } from './protocol'
import { initialCommands } from './readRunPort'
import { encodeWorldCommand as encode } from '../core/replayState'
import type { ReplayReport } from './reproduce'
import { retestInputs, verificationResult, type RetestProgram } from './retest'
import type { RunLog } from './runLog'
import { probeReplays, probeSteps, stateAt, verifiedSamples, type StateAtTime, type StateProbe } from './stateAt'

type Start = Extract<MainToWorker, { type: 'start' }>
export interface AnalysisTransport {
  exchange(bytes: Uint8Array<ArrayBuffer>): Promise<Uint8Array>
  prepare(start: Start, commands: MainToWorker[], ports?: NativePorts): Promise<Uint8Array<ArrayBuffer> | null>
}

interface Result {
  type: 'analysis'
  step: number
  checked: number
  mismatch: 'plc' | 'world' | null
  report: ReplayReport
  states?: StateAtTime[]
}

async function wasmAnalysis(): Promise<AnalysisTransport> {
  const [{ openWorld }, { worldCatalog }] = await Promise.all([import('./worldModule'), import('./webWorld')])
  let response: Uint8Array | undefined
  const [world, catalog] = await Promise.all([openWorld(bytes => { response = bytes }), worldCatalog()])
  world.catalog(catalog)
  return {
    async exchange(bytes) {
      response = undefined
      world.command(bytes)
      if (!response) throw Error('Missing recording analysis reply')
      return response
    },
    async prepare(start, commands, ports) {
      const { prepareNativeWorld } = await import('./nativeWorldPlan')
      const plan = await prepareNativeWorld(start, commands, ports)
      return plan ? encode({ type: 'init', plan, commands }) : null
    },
  }
}

/** A missing result asks for the script worker. A mismatch is a result. */
export async function analyzeRecording(log: RunLog, probe?: StateProbe, program?: RetestProgram,
  transport?: AnalysisTransport, ports?: NativePorts) {
  if (probe && !probeReplays(probe)) return stateAt(null, log, probe)
  if ((log.physics !== 'rust' && log.physics !== 'industrial') || !canCompileScene(log.scene) || hasCallbacks(log.scene) ||
      log.inputs.some(({ input }) => input.type === 'runProgram' && !localPrograms(input.runs))) return
  const hz = toSimRate(log.hz)
  if (hz !== log.hz) return
  const steps = probe && probeSteps(log, probe)
  const io = transport ?? await wasmAnalysis().catch(error => {
    if (error instanceof WebAssembly.RuntimeError) throw error
    return undefined
  })
  if (!io) return
  const { scene, ...data } = log
  const layout = nativeScene(scene, true)
  const run = async (mode: 'verify' | 'compare' | 'probe', inputs: RunLog['inputs'], hints?: NativePorts): Promise<Result | undefined> => {
    const analysis = probe ? { mode, steps, include: probe.include, cargo: probe.cargo, parts: probe.parts, match: probe.match } : { mode }
    const request = encode({ type: 'review', step: steps?.at(-1) ?? log.end, rebind: true, scene: layout, hz, analysis,
      variables: probe?.variables, ports: hints, log: { ...data, inputs } })
    let { message } = readWorldPacket(await io.exchange(request))
    if (message.type === 'needsPlan') {
      const commands = initialCommands({ ...log, inputs })
      const plan = await io.prepare({ type: 'start', scene, hz }, commands, hints).catch(() => null)
      if (!plan) return
      message = readWorldPacket(await io.exchange(plan)).message
    }
    if (message.type === 'unsupported') return
    if (message.type !== 'analysis') throw Error('Unexpected recording analysis reply')
    return message as Result
  }
  const result = await run(probe ? 'probe' : 'verify', log.inputs, ports)
  if (!result) return
  const { step, checked, mismatch, report, states } = result
  if (probe) {
    if (!states || states.length !== steps!.length || states.some((s, i) => s.step !== steps![i])) throw Error('Incomplete replay observations')
    return verifiedSamples(log, probe, states, report, step)
  }
  const info = verificationResult(log, { step, checked, mismatch }, report)
  if (!program || !info.verified) return info
  // Only retest needs to compose a replacement and check its interface.
  const { compiler, installCompiler } = await import('../plc/rustCompiler')
  if (!compiler()) installCompiler((await import('../plc/rustCompilerWasm')).wasmCompiler())
  const { inputs, ...changes } = retestInputs(log, program)
  const replacement = await run('compare', inputs)
  return replacement && { ...info, ...changes, retest: replacement.report }
}
