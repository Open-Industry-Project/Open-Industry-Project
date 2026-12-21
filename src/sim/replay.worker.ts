/// <reference lib="webworker" />
import '../core/lockdownBoot'
import { prepareCoreWasm } from '../core/wasmStore'
import { partSandboxActive, NO_SANDBOX } from '../core/parts/partSandbox'
import { installCompiler } from '../plc/rustCompiler'
import { wasmCompiler } from '../plc/rustCompilerWasm'
import { readLog } from './readRunPort'
import type { RunLog } from './runLog'
import type { RetestProgram } from './retest'
import type { StateProbe } from './stateAt'
import { replayInScriptHost, replayRecording } from './replayRecording'
import { projectPhysics } from './projectPhysics'
import { prepareReplayScripts } from './scriptCompiler'
import { ReplayCursor } from './replayCursor'
import { ReplayBranch } from './replayBranch'
import type { ReplayRequest } from './replaySession'

type Request = ({ port: MessagePort; log?: never } | { port?: never; log: RunLog }) & { program?: RetestProgram; probe?: StateProbe }
  | (ReplayRequest & { port?: MessagePort; log?: RunLog })

installCompiler(wasmCompiler())

const coreWasmReady = prepareCoreWasm()
void coreWasmReady.catch(() => {})

let cursor: ReplayCursor | undefined
let branch: ReplayBranch | undefined

self.onmessage = async ({ data }: MessageEvent<Request>) => {
  try {
    await coreWasmReady
    if (!partSandboxActive()) throw new Error(NO_SANDBOX)
    if (!('seek' in data || 'branch' in data)) {
      const value = data.log
        ? await replayInScriptHost(data.log, undefined, data.probe, data.program)
        : await replayRecording(await readLog(data.port), undefined, data.probe, data.program)
      self.postMessage({ value })
      return
    }
    if (data.port || data.log) {
      const log = data.log ?? await readLog(data.port!)
      const [compile] = await Promise.all([projectPhysics(undefined, log.physics), prepareReplayScripts(log)])
      cursor = new ReplayCursor(log, compile({ scene: log.scene }))
      branch = new ReplayBranch(cursor)
    }
    if (!cursor || !branch) throw Error('Replay session unavailable')
    if ('seek' in data) {
      branch.dispose()
      self.postMessage({ value: cursor.seek(data.seek.time, data.seek.variables) })
    } else self.postMessage({ value: branch.run(data.branch) })
  } catch (err) {
    self.postMessage({ error: err instanceof Error ? err.message : String(err) })
  }
}
