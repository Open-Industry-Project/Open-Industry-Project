import type { BoxFrame } from '../frame'
import { replayModule } from '../replayModule'

interface PoseModule {
  memory: { buffer: ArrayBuffer }
  pose_prepare(a: number, b: number, coordinates: number): number
  pose_values(): number
  pose_sample(t: number): number
}

function prepare(a: BoxFrame, b: BoxFrame) {
  const meshes: number[] = []
  let coordinates = 0
  const from = new Map(a.deformations?.map(mesh => [mesh.id, mesh.positions]))
  b.deformations?.forEach(({ id, positions }, i) => {
    const start = from.get(id)
    if (!start || start === positions || start.length !== positions.length) return
    meshes.push(i)
    coordinates += positions.length
  })
  const count = a.count + b.count
  const wasm = replayModule() as PoseModule
  const address = wasm.pose_prepare(a.count, b.count, coordinates)
  const ids = new Uint32Array(wasm.memory.buffer, address, count)
  ids.set(a.ids)
  ids.set(b.ids, a.count)
  const length = 7 * count + 2 * coordinates
  const values = new Float32Array(wasm.memory.buffer, wasm.pose_values(), length)
  values.set(a.positions)
  values.set(a.quats, 3 * a.count)
  values.set(b.positions, 7 * a.count)
  values.set(b.quats, 7 * a.count + 3 * b.count)
  let offset = 7 * count
  for (const i of meshes) {
    const { id, positions } = b.deformations![i]!
    values.set(from.get(id)!, offset)
    values.set(positions, offset + coordinates)
    offset += positions.length
  }
  return { a: new WeakRef(a), b: new WeakRef(b), meshes, coordinates }
}

// The recording and live decoders publish immutable samples. Do not keep a
// recording alive just to reuse its two inputs across display frames.
let pair: ReturnType<typeof prepare> | undefined

export function blendPoses(a: BoxFrame, b: BoxFrame, t: number, simTime: number): BoxFrame {
  if (!a.count || !b.count) return { ...b, simTime }
  if (pair?.a.deref() !== a || pair.b.deref() !== b) {
    pair = undefined
    pair = prepare(a, b)
  }
  // Looking up a changed layout can grow Wasm memory. Read the buffer
  // afterwards and give the renderer an immutable copy of the result.
  let offset = 7 * b.count
  const wasm = replayModule() as PoseModule
  const address = wasm.pose_sample(t)
  const data = new Float32Array(wasm.memory.buffer, address, offset + pair.coordinates).slice()
  const positions = data.subarray(0, 3 * b.count)
  const quats = data.subarray(3 * b.count, offset)
  const out: BoxFrame = { ...b, simTime, positions, quats }
  if (pair.meshes.length) {
    const meshes = b.deformations!.slice()
    for (const i of pair.meshes) {
      const mesh = meshes[i]!
      const end = offset + mesh.positions.length
      meshes[i] = { id: mesh.id, positions: data.subarray(offset, end) }
      offset = end
    }
    out.deformations = meshes
  }
  return out
}
