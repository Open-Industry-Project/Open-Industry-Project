import { hashBytes, hashMotion, hashState } from '../core/replayState'
import type { BehaviorRecord } from './worldTypes'
import type { CargoRegistry } from './cargoRegistry'

// Hash the solver's packed poses directly. Each unit contributes one velocity.
export function hashWorld(step: number, cargo: Pick<CargoRegistry, 'boxes' | 'stepSnapshot' | 'motionBytes'>,
  behaviors: readonly BehaviorRecord[], speeds: Pick<ReadonlyMap<string, number>, 'get'>): number {
  const poses = cargo.stepSnapshot()
  const seed = hashBytes(new Uint8Array(poses.buffer, poses.byteOffset, cargo.boxes.length * 7 * 4))
  const hash = hashMotion(cargo.motionBytes(), seed)
  const outputs = behaviors.map(b => [
    b.partId, b.tags, b.joints, b.subPoses, b.copySpeeds, b.lamps, b.values, b.displays,
    b.mobile ? b.pos : null, b.mobile ? b.fwd : null, b.partId ? speeds.get(b.partId) : null,
  ])
  return hashState([step, outputs], hash)
}
