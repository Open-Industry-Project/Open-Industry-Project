/// <reference lib="webworker" />
import '../core/lockdownBoot'
import { prepareCoreWasm } from '../core/wasmStore'
import { encodeWorldCommand } from '../core/replayState'
import { prepareNativeWorld } from './nativeWorldPlan'
import type { MainToWorker, NativePorts } from './protocol'

type Request = { start: Extract<MainToWorker, { type: 'start' }>; commands: MainToWorker[]; ports?: NativePorts; publishPorts: boolean }

const coreWasmReady = prepareCoreWasm()
void coreWasmReady.catch(() => {})

// The binding pass uses the browser scene compiler and scratch Wasm memory.
// Transfer only the encoded plan. The entire compiler realm can then exit.
self.onmessage = async ({ data: { start, commands, ports, publishPorts } }: MessageEvent<Request>) => {
  try {
    await coreWasmReady
    const plan = await prepareNativeWorld(start, commands, ports, publishPorts ? ports => self.postMessage({ ports }) : undefined)
    if (!plan) return self.postMessage(null)
    const bytes = encodeWorldCommand({
      type: 'init', plan, commands, recordInputs: !!start.recordInputs, compactIo: true,
    })
    self.postMessage(bytes, [bytes.buffer])
  } catch (error) {
    self.postMessage({ reason: String(error) })
  }
}
