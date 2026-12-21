import type { SceneCapture } from '../src/render/embedded/format'
import type { Pose } from '../src/render/scene/projection'

export interface Replay {
  capture: SceneCapture
  names: Record<string, string>
  camera: Pose
  stats: { fps: number; start: number; duration: number; pick: number; place: number }
}

// This is private to one HTML build. The player and the capture ship together.
// Keep the large numeric arrays out of JSON and align them for zero-copy reads.
export async function pack(replay: Replay) {
  let length = 0
  const data: BlobPart[] = []
  const header = new TextEncoder().encode(JSON.stringify(replay, (_, value) => {
    if (!ArrayBuffer.isView(value)) return value
    const offset = length
    const padding = (4 - value.byteLength % 4) % 4
    data.push(value as ArrayBufferView<ArrayBuffer>)
    if (padding) data.push(new Uint8Array(padding))
    length += value.byteLength + padding
    return { array: value.constructor.name, offset, bytes: value.byteLength }
  }))
  const blob = new Blob([new Uint32Array([header.length]), header, new Uint8Array((4 - header.length % 4) % 4), ...data])
  return new Response(blob.stream().pipeThrough(new CompressionStream('gzip'))).blob()
}

export async function unpack(blob: Blob): Promise<Replay> {
  const buffer = await new Response(blob.stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer()
  const length = new DataView(buffer).getUint32(0, true)
  const header = new TextDecoder().decode(new Uint8Array(buffer, 4, length))
  const start = 4 + Math.ceil(length / 4) * 4
  return JSON.parse(header, (_, value) => {
    switch (value?.array) {
      case 'Uint8Array': return new Uint8Array(buffer, start + value.offset, value.bytes)
      case 'Uint32Array': return new Uint32Array(buffer, start + value.offset, value.bytes / 4)
      case 'Float32Array': return new Float32Array(buffer, start + value.offset, value.bytes / 4)
      default: return value
    }
  })
}
