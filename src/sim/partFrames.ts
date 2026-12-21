import { motionTrig } from '../core/motionTrig'
import type { BoxFrame, ConveyorMotion } from '../core/frame'
import type { BehaviorBus, PartFrameChanges } from './behaviorBus'
import type { BehaviorRecord } from './worldTypes'

type Outputs = Pick<BoxFrame, 'joints' | 'subPoses' | 'copySpeeds' | 'lamps' | 'squash' | 'values' | 'displays' | 'tags' | 'basePoses' | 'conveyorSpeeds' | 'conveyorMotion' | 'beamHits'>

function nonempty<T extends object>(value: T | undefined): T | undefined {
  if (value) for (const key in value) if (Object.hasOwn(value, key)) return value
  return undefined
}

function basePose(b: BehaviorRecord) {
  return b.mobile ? { pos: b.pos, yaw: motionTrig.atan2(-b.fwd[2], b.fwd[0]) } : undefined
}

function speed(b: BehaviorRecord, speeds: Pick<ReadonlyMap<string, number>, 'get'>) {
  return b.entry || b.conveyorEntries ? speeds.get(b.partId!) : undefined
}

export function partOutputs(behaviors: readonly BehaviorRecord[], speeds: Pick<ReadonlyMap<string, number>, 'get'>,
  motion?: ReadonlyMap<string, ConveyorMotion>): Outputs {
  const out: Outputs = {}
  for (const b of behaviors) {
    const id = b.partId
    if (!id) continue
    if (b.joints && Object.keys(b.joints).length) (out.joints ??= {})[id] = b.joints
    if (b.subPoses && Object.keys(b.subPoses).length) (out.subPoses ??= {})[id] = b.subPoses
    if (b.copySpeeds) (out.copySpeeds ??= {})[id] = b.copySpeeds
    if (b.lamps && Object.keys(b.lamps).length) (out.lamps ??= {})[id] = b.lamps
    if (nonempty(b.squash)) (out.squash ??= {})[id] = b.squash!
    if (b.values && Object.keys(b.values).length) (out.values ??= {})[id] = b.values
    if (b.displays && Object.keys(b.displays).length) (out.displays ??= {})[id] = b.displays
    if (b.tags && Object.keys(b.tags).length) (out.tags ??= {})[id] = b.tags
    if (b.beamHits && Object.keys(b.beamHits).length) (out.beamHits ??= {})[id] = b.beamHits
    const pose = basePose(b)
    if (pose) (out.basePoses ??= {})[id] = pose
    const v = speed(b, speeds)
    if (v !== undefined) {
      (out.conveyorSpeeds ??= {})[id] = v
      const edge = motion?.get(id)
      if (edge) (out.conveyorMotion ??= {})[id] = edge
    }
  }
  return out
}

/** Private working tables for one encoder. Never attach them to a retained frame. */
export class PartFrames {
  private outputs?: Outputs

  update(bus: BehaviorBus, changes?: PartFrameChanges): Outputs {
    if (changes && this.outputs) {
      const { byId, unique } = bus.partIndex()
      if (unique) {
        this.patch(this.outputs, byId, bus, changes)
        return this.outputs
      }
    }
    this.outputs = partOutputs(bus.behaviors, bus.conveyorSpeeds, bus.conveyorMotion)
    return this.outputs
  }

  private patch(out: Outputs, index: ReadonlyMap<string, BehaviorRecord>, bus: BehaviorBus, changes: PartFrameChanges): void {
    let reorder: Set<keyof Outputs> | undefined
    const tables: Partial<Record<keyof Outputs, Record<string, unknown>>> = out
    function put<K extends keyof Outputs>(field: K, id: string, value: NonNullable<Outputs[K]>[string] | undefined) {
      const table = tables[field]
      if (value === undefined) {
        if (table && Object.hasOwn(table, id)) {
          delete table[id]
          ;(reorder ??= new Set()).add(field)
        }
      } else if (table && Object.hasOwn(table, id)) {
        table[id] = value
      } else {
        ;(tables[field] ??= Object.create(null))[id] = value
        ;(reorder ??= new Set()).add(field)
      }
    }

    for (const id of changes.commands) {
      const b = index.get(id)
      if (!b) continue
      put('joints', id, nonempty(b.joints))
      put('subPoses', id, nonempty(b.subPoses))
      put('copySpeeds', id, b.copySpeeds)
      put('values', id, nonempty(b.values))
      put('displays', id, nonempty(b.displays))
      put('basePoses', id, basePose(b))
    }
    // A suction cup changes its compression target only on a lamp edge.
    for (const id of changes.lamps) {
      const b = index.get(id)
      if (!b) continue
      put('lamps', id, nonempty(b.lamps))
      put('squash', id, nonempty(b.squash))
    }
    for (const id of changes.tags) put('tags', id, nonempty(index.get(id)?.tags))
    for (const id of changes.beams) put('beamHits', id, nonempty(index.get(id)?.beamHits))
    for (const id of changes.speeds) {
      const b = index.get(id)
      if (!b) continue
      const v = speed(b, bus.conveyorSpeeds)
      put('conveyorSpeeds', id, v)
      put('conveyorMotion', id, v === undefined ? undefined : bus.conveyorMotion.get(id))
    }

    // A first command can arrive in any order. Restore attach order in just
    // the affected tables, without reading any sleeping part's outputs.
    if (reorder) for (const field of reorder) {
      const table = tables[field]!
      let ordered: Record<string, unknown> | undefined
      for (const id of index.keys()) if (Object.hasOwn(table, id)) {
        ;(ordered ??= Object.create(null))[id] = table[id]
      }
      tables[field] = ordered
    }
  }
}
