import type { BoxFrame } from '../../core/frame'
import { RecordingEncoder, type RecordedWatch } from '../../core/live/recording'
import { prepareCoreWasm } from '../../core/wasmStore'
import { applyPoses, type RecordedPoses } from './recordingPoses'

export interface RecordAsk {
  patch: Partial<BoxFrame>
  poses?: RecordedPoses
  poseRows?: Uint32Array
  watch: RecordedWatch | null
  gap: boolean
  budget: number
}

const encoder = new RecordingEncoder()
const frame = {} as BoxFrame
const coreWasmReady = prepareCoreWasm(['recording'])
let queue: Promise<void> = coreWasmReady.catch(() => {})

self.onmessage = ({ data }: MessageEvent<RecordAsk>) => {
  queue = queue.then(async () => {
    await coreWasmReady
    Object.assign(frame, data.patch)
    if (data.poses) applyPoses(frame, data.poses)
    const packet = encoder.encode(frame, data.watch, data.gap, data.budget, data.poseRows, data.patch)
    self.postMessage(packet, { transfer: [packet.bytes.buffer] })
  }).catch((error: unknown) => self.reportError(error))
}
