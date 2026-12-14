import type { BoxFrame } from '../../core/frame'
import { RecordingEncoder, type RecordedWatch } from '../../core/live/recording'

export interface RecordAsk {
  patch: Partial<BoxFrame>
  watch: RecordedWatch | null
  gap: boolean
  budget: number
}

const encoder = new RecordingEncoder()
const frame = {} as BoxFrame
self.onmessage = ({ data }: MessageEvent<RecordAsk>) => {
  Object.assign(frame, data.patch)
  const packet = encoder.encode(frame, data.watch, data.gap, data.budget)
  self.postMessage(packet, { transfer: [packet.bytes.buffer] })
}
