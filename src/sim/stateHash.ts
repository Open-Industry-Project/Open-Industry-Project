import type { BehaviorRecord, LiveBox } from './worldTypes'

// FNV-1a over bytes. Checkpoints detect drift, not equality of hidden script or solver state.
export function hashBytes(bytes: Uint8Array, hash = 0x811c9dc5): number {
  for (let i = 0; i < bytes.length; i++) hash = Math.imul(hash ^ bytes[i]!, 16777619)
  return hash
}

const encoder = new TextEncoder()

// Use the packed poses directly. Unit loads share one velocity across all their pieces.
export function hashWorld(step: number, poses: Float32Array, boxes: readonly LiveBox[],
  behaviors: readonly BehaviorRecord[], speeds: ReadonlyMap<string, number>): number {
  let hash = hashBytes(new Uint8Array(poses.buffer, poses.byteOffset, boxes.length * 7 * 4))
  const motion = new Float32Array(boxes.length * 6)
  const units = new Map<number, number>()
  let n = 0
  for (const box of boxes) {
    hash = Math.imul(hash ^ box.id, 16777619)
    if (box.unit) {
      const first = units.get(box.key)
      hash = Math.imul(hash ^ (first ?? box.id), 16777619)
      if (first !== undefined) continue
      units.set(box.key, box.id)
    }
    const v = box.body.GetLinearVelocity()
    motion[n++] = v.GetX()
    motion[n++] = v.GetY()
    motion[n++] = v.GetZ()
    const r = box.body.GetAngularVelocity()
    motion[n++] = r.GetX()
    motion[n++] = r.GetY()
    motion[n++] = r.GetZ()
  }
  hash = hashBytes(new Uint8Array(motion.buffer, 0, n * 4), hash)
  const outputs = behaviors.map(b => [
    b.partId, b.tags, b.joints, b.subPoses, b.copySpeeds, b.lamps, b.values, b.displays,
    b.mobile ? b.pos : null, b.mobile ? b.fwd : null, b.partId ? speeds.get(b.partId) : null,
  ])
  return hashBytes(encoder.encode(JSON.stringify([step, outputs])), hash)
}
