import type { BoxFrame } from '../core/frame'
import type { PartFrameChanges } from './behaviorBus'
import type { BehaviorRecord } from './worldTypes'

type Outputs = Pick<BoxFrame, 'joints' | 'subPoses' | 'copySpeeds' | 'lamps' | 'values' | 'displays' | 'tags' | 'basePoses' | 'conveyorSpeeds' | 'beamHits'>

function nonempty<T extends object>(value: T | undefined): T | undefined {
  return value && Object.keys(value).length ? value : undefined
}

function basePose(b: BehaviorRecord) {
  return b.mobile ? { pos: b.pos, yaw: Math.atan2(-b.fwd[2], b.fwd[0]) } : undefined
}

function speed(b: BehaviorRecord, speeds: ReadonlyMap<string, number>) {
  return b.entry || b.conveyorEntries ? speeds.get(b.partId!) : undefined
}

/** Reuse a table only while the same parts write it. A new writer may precede
 * existing writers in attach order, even when its first command came later. */
function replace<T>(table: Record<string, T> | undefined, id: string, value: T | undefined): boolean {
  if (value === undefined) return table?.[id] === undefined
  if (!table || table[id] === undefined) return false
  table[id] = value
  return true
}

export function partOutputs(behaviors: readonly BehaviorRecord[], speeds: ReadonlyMap<string, number>): Outputs {
  const out: Outputs = {}
  for (const b of behaviors) {
    const id = b.partId
    if (!id) continue
    if (b.joints && Object.keys(b.joints).length) (out.joints ??= {})[id] = b.joints
    if (b.subPoses && Object.keys(b.subPoses).length) (out.subPoses ??= {})[id] = b.subPoses
    if (b.copySpeeds) (out.copySpeeds ??= {})[id] = b.copySpeeds
    if (b.lamps && Object.keys(b.lamps).length) (out.lamps ??= {})[id] = b.lamps
    if (b.values && Object.keys(b.values).length) (out.values ??= {})[id] = b.values
    if (b.displays && Object.keys(b.displays).length) (out.displays ??= {})[id] = b.displays
    if (b.tags && Object.keys(b.tags).length) (out.tags ??= {})[id] = b.tags
    if (b.beamHits && Object.keys(b.beamHits).length) (out.beamHits ??= {})[id] = b.beamHits
    const pose = basePose(b)
    if (pose) (out.basePoses ??= {})[id] = pose
    const v = speed(b, speeds)
    if (v !== undefined) (out.conveyorSpeeds ??= {})[id] = v
  }
  return out
}

/** Private working tables for one encoder. Never attach them to a retained frame. */
export class PartFrames {
  private readonly index = new Map<string, BehaviorRecord>()
  private outputs?: Outputs
  private unique = false

  update(behaviors: readonly BehaviorRecord[], speeds: ReadonlyMap<string, number>, changes?: PartFrameChanges): Outputs {
    if (!changes || !this.outputs) {
      this.index.clear()
      this.unique = true
      for (const b of behaviors) {
        if (!b.partId) continue
        if (this.index.has(b.partId)) this.unique = false
        this.index.set(b.partId, b)
      }
    } else if (this.unique && this.patch(this.outputs, speeds, changes)) return this.outputs
    this.outputs = partOutputs(behaviors, speeds)
    return this.outputs
  }

  private patch(out: Outputs, speeds: ReadonlyMap<string, number>, changes: PartFrameChanges): boolean {
    for (const id of changes.commands) {
      const b = this.index.get(id)
      if (!b) continue
      if (!replace(out.joints, id, nonempty(b.joints)) ||
          !replace(out.subPoses, id, nonempty(b.subPoses)) ||
          !replace(out.copySpeeds, id, b.copySpeeds) ||
          !replace(out.lamps, id, nonempty(b.lamps)) ||
          !replace(out.values, id, nonempty(b.values)) ||
          !replace(out.displays, id, nonempty(b.displays)) ||
          !replace(out.basePoses, id, basePose(b))) return false
    }
    for (const id of changes.tags) if (!replace(out.tags, id, nonempty(this.index.get(id)?.tags))) return false
    for (const id of changes.beams) if (!replace(out.beamHits, id, nonempty(this.index.get(id)?.beamHits))) return false
    for (const id of changes.speeds) {
      const b = this.index.get(id)
      if (b && !replace(out.conveyorSpeeds, id, speed(b, speeds))) return false
    }
    return true
  }
}
