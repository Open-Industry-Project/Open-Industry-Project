/// <reference lib="webworker" />
import '../core/lockdownBoot'
import { partSandboxActive, NO_SANDBOX } from '../core/parts/partSandbox'
import type { RunLog } from './runLog'
import { replayResult, type RetestProgram } from './retest'
import { probeReplays, stateAt, type StateProbe } from './stateAt'
import type { JoltModule } from './world'

self.onmessage = async ({ data }: MessageEvent<{ port: MessagePort; program?: RetestProgram; probe?: StateProbe }>) => {
  try {
    if (!partSandboxActive()) throw new Error(NO_SANDBOX)
    const { log, threaded } = await new Promise<{ log: RunLog | null; threaded: boolean } | null>(resolve => {
      data.port.onmessage = e => resolve(e.data)
    }) ?? {}
    if (!log) throw new Error('No recorded inputs. Enable recording before Play.')
    if (data.probe && !probeReplays(data.probe)) return void self.postMessage({ value: stateAt(null, log, data.probe) })
    const init = threaded ? (await import('jolt-physics/wasm-multithread')).default : (await import('jolt-physics/wasm')).default
    const jolt = await init() as unknown as JoltModule
    self.postMessage({ value: data.probe ? stateAt(jolt, log, data.probe) : replayResult(jolt, log, data.program) })
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : String(err) })
  }
}
