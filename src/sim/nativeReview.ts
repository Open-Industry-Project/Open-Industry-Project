import { toSimRate } from '../core/types'
import { hasModule, localPrograms } from './nativePlcPlan'
import { canCompileScene, hasCallbacks, nativeScene } from './nativeScene'
import { decodeFullFrame, readWorldPacket } from './nativeWorldFrame'
import type { MainToWorker, NativePorts } from './protocol'
import { initialCommands, readLog } from './readRunPort'
import type { StateProbe } from './stateAt'
import type { RetestProgram } from './retest'
import { encodeWorldCommand } from '../core/replayState'
import type { ReplayRequest } from './replaySession'
import type { RunLog } from './runLog'

interface Transport {
  open(world: boolean): Promise<void>
  close(): Promise<void>
  send(body: Uint8Array<ArrayBuffer>): Promise<void>
  prepare(start: Extract<MainToWorker, { type: 'start' }>, commands: MainToWorker[], ports?: NativePorts): Promise<Uint8Array<ArrayBuffer> | null>
  compat(msg: unknown): void
  /** Have a worker ready for a controller module. The browser starts none while Rust runs. */
  prepareModules?(): Promise<void>
}
type Seek = Extract<ReplayRequest, { seek: unknown }>
type Report = { analysis: true; program?: RetestProgram; probe?: StateProbe }
type Request = (ReplayRequest | Report) & { port?: MessagePort; log?: RunLog }

function listed(values: Record<string, unknown>) {
  const keys = Object.keys(values)
  return keys.length <= 200 ? { values }
    : { values: Object.fromEntries(keys.slice(0, 200).map(k => [k, values[k]])), total: keys.length }
}

function sourceAt(log: RunLog, step: number) {
  let source: string | undefined
  for (const row of log.inputs) {
    if (row.step >= step) break
    const input = row.input
    if (input.type === 'stopProgram') source = undefined
    if (input.type === 'applyProgram') source = input.source
    if (input.type === 'runProgram') {
      const run = input.runs[0]
      source = input.runs.length === 1 && run && !run.device && !run.machinePlc && !run.module ? run.source : undefined
    }
  }
  return source
}

// The replay port is separate from Play. It returns one complete sample, with
// ordinary editor columns and no reference to the live motion buffer.
export class NativeReview {
  private log?: RunLog
  private ports?: NativePorts
  private last?: Seek
  private branchWatches = false
  private branchSource?: string
  private embedded = false
  private pending?: ReplayRequest
  private reply?: (bytes: Uint8Array) => void
  private branch?: Request

  constructor(private readonly io: Transport) {}

  async command(msg: Request) {
    if (this.embedded) return this.io.compat(msg)
    const first = !this.log
    if (msg.port) {
      this.log = await readLog(msg.port, ports => { this.ports = ports })
      delete msg.port
    } else if (msg.log) {
      this.log = msg.log
      delete msg.log
    }
    const log = this.log
    if (!log) return this.fallback(msg)
    if (first && (!canCompileScene(log.scene) || hasCallbacks(log.scene) ||
      log.inputs.some(({ input }) => input.type === 'runProgram' && !localPrograms(input.runs)))) return this.fallback(msg)
    if ('analysis' in msg) {
      try { await this.open() } catch { return this.fallback(msg) }
      try {
        const { analyzeRecording } = await import('./replayAnalysis')
        const answer = await analyzeRecording(log, msg.probe, msg.program, {
          prepare: (...args) => this.io.prepare(...args),
          exchange: bytes => new Promise((resolve, reject) => {
            this.reply = resolve
            this.io.send(bytes).catch(reject)
          }),
        }, this.ports)
        if (!answer) return this.fallback(msg)
        self.postMessage({ value: { physics: log.physics, ...answer } })
      } catch (error) {
        self.postMessage({ error: error instanceof Error ? error.message : String(error) })
      } finally {
        this.reply = undefined
      }
      return
    }
    if ('branch' in msg) {
      if (first || !this.last) return this.fallback(msg)
      this.pending = msg
      const b = msg.branch
      let request: unknown
      if ('start' in b) {
        this.branchWatches = b.variables.length > 0
        this.branchSource = sourceAt(log, b.start)
        request = { type: 'branchStart', step: b.start, variables: b.variables }
      } else if ('advance' in b) {
        request = { type: 'branchAdvance', steps: b.advance }
      } else {
        request = { type: 'branchSource', source: b.source }
      }
      return this.io.send(encodeWorldCommand(request))
    }
    const step = Math.round(msg.seek.time * log.hz)
    if (first) {
      try { await this.open() } catch { return this.fallback(msg) }
    }
    const { scene, ...data } = log
    this.pending = msg
    const { variables } = msg.seek
    const request = first
      ? { type: 'review', rebind: true, step, variables, hz: log.hz, ports: this.ports, scene: nativeScene(scene, true), log: data }
      : { type: 'seek', step, variables }
    return this.io.send(encodeWorldCommand(request))
  }

  private async open() {
    await this.io.open(true)
    if (this.log && hasModule(this.log.inputs.map(row => row.input))) await this.io.prepareModules?.()
  }

  private async fallback(request: Request) {
    this.embedded = true
    await this.io.close()
    await this.io.open(false)
    // The branch command consumes a verified cursor in the same process.
    const previous = 'branch' in request && this.last
    if (previous) this.branch = request
    this.io.compat({ ...(previous || request), log: this.log })
    this.log = undefined
  }

  resumeBranch(reply: { error?: unknown }) {
    const next = this.branch
    this.branch = undefined
    if (next && !reply.error) {
      this.io.compat(next)
      return true
    }
    return false
  }

  async receive(bytes: Uint8Array) {
    if (this.reply) {
      const resolve = this.reply
      this.reply = undefined
      resolve(bytes)
      return
    }
    const request = this.pending
    this.pending = undefined
    const log = this.log
    if (!log || !request) throw Error('Unsolicited native review sample')
    const { message: m, payload } = readWorldPacket(bytes)
    if (m.type === 'needsPlan') {
      const hz = toSimRate(log.hz)
      if (hz !== log.hz || 'branch' in request || this.last) return this.fallback(request)
      const commands = initialCommands(log)
      const plan = await this.io.prepare({ type: 'start', scene: log.scene, hz }, commands, this.ports).catch(() => null)
      if (!plan) return this.fallback(request)
      this.pending = request
      return this.io.send(plan)
    }
    if (m.type === 'unsupported') {
      if ('branch' in request && !('start' in request.branch)) {
        self.postMessage({ error: m.reason || 'Branch step requires full simulation host' })
        return
      }
      return this.fallback(request)
    }
    if ('branch' in request) {
      if (m.type !== 'branchFrame') throw Error('Unexpected replay branch reply')
      const frame = decodeFullFrame(m, payload)
      const watch = this.branchWatches ? m.plc?.watch ?? {} : {}
      self.postMessage({ value: {
        step: m.step, frame, watch,
        ...('start' in request.branch && this.branchSource !== undefined ? { source: this.branchSource } : {}),
        ...(m.accepted !== undefined ? { accepted: m.accepted } : {}),
      } })
      return
    }
    if (m.type !== 'frame' || m.step !== Math.round(request.seek.time * log.hz)) throw Error('Unexpected replay step')
    const frame = decodeFullFrame(m, payload)
    let plc = null
    if (m.plc) {
      const names = request.seek.variables
      const watch = m.plc.watch
      if (!watch) return this.fallback(request)
      const missing = names.filter(name => !Object.hasOwn(watch, name))
      plc = { ...(names.length ? { variables: watch } : { listed: listed(watch) }),
        ...(missing.length ? { missing } : {}), inputs: listed(m.plc.inputs), outputs: listed(m.plc.outputs) }
    }
    this.last = request
    self.postMessage({ value: { hz: log.hz, endTime: log.end / log.hz, ...(log.cutoff && { cutoff: log.cutoff, cutoffMessage: log.cutoffMessage }),
      states: [{ step: m.step, time: m.simTime, verified: true, plc }], frame,
      worldHash: m.checkpoint.world, plcHash: m.checkpoint.plc } })
  }
}
