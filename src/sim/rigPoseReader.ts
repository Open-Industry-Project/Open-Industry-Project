import type { RigColumns } from '../core/cargoChanges'
import { POSE_STRIDE, rigLinkIndex, rigPoseBuffer } from '../core/rig/rigPose'
import { writeAppliedPoses, type RigPoseSource } from './rigKinematics'

export interface RigPoseRequest {
  partId: string
  link: string
}

interface Binding {
  partId: string
  links: { name: string; row: number; offset: number }[]
  rig?: RigPoseSource
  seen?: RigPoseSource['applied']
  scratch?: Float64Array
}

/** World positions and quaternions in request order. Each consumer keeps
 * its own table, so a slower reader can skip an arbitrary number of steps. */
export class RigPoseReader {
  readonly poses: Float64Array
  private readonly changed: Uint32Array
  private readonly bindings: Binding[]

  constructor(requests: readonly RigPoseRequest[], private readonly find: (partId: string) => RigPoseSource | undefined) {
    const byPart = new Map<string, Binding>()
    for (const [row, { partId, link }] of requests.entries()) {
      let binding = byPart.get(partId)
      if (!binding) byPart.set(partId, binding = { partId, links: [] })
      binding.links.push({ name: link, row, offset: 0 })
    }
    this.bindings = [...byPart.values()]
    this.poses = new Float64Array(requests.length * POSE_STRIDE)
    this.changed = new Uint32Array(requests.length)
  }

  /** Read after a completed step. The returned rows are borrowed until the next read. */
  read(): Uint32Array {
    try {
      return this.collect()
    } catch (error) {
      // A reload can leave a link absent. Republish even the rows visited
      // before the failure when the binding becomes valid again.
      for (const b of this.bindings) b.rig = undefined
      throw error
    }
  }

  private collect(): Uint32Array {
    let count = 0
    for (const b of this.bindings) {
      const rig = this.find(b.partId)
      if (!rig?.applied) throw new Error('No applied rig pose for ' + b.partId)
      const fresh = b.rig !== rig
      if (!fresh && rig.applied === b.seen) continue
      if (fresh) {
        const indices = rigLinkIndex(rig.geo)
        for (const link of b.links) {
          const index = indices.get(link.name)
          if (index === undefined) throw new Error('Unknown rig link ' + b.partId + '/' + link.name)
          link.offset = index * POSE_STRIDE
        }
        b.rig = rig
        b.scratch = undefined
      }
      const data = rig.poseBuf ?? writeAppliedPoses(rig, b.scratch ??= rigPoseBuffer(rig.geo))
      for (const { row, offset } of b.links) {
        const dest = row * POSE_STRIDE
        let moved = fresh
        for (let i = 0; i < POSE_STRIDE; i++) {
          const value = data[offset + i]!
          if (value !== this.poses[dest + i]) moved = true
          this.poses[dest + i] = value
        }
        if (moved) this.changed[count++] = row
      }
      b.seen = rig.applied
    }
    return this.changed.subarray(0, count)
  }
}

/** Copy only world poses the physics step already solved. Visual-only rigs
 * still use the core resolver at display frequency. */
export function publishRigPoses(commands: Record<string, unknown>, find: (id: string) => RigPoseSource | undefined, shared: boolean): RigColumns | undefined {
  const offsets: Record<string, number> = Object.create(null)
  const runs: Float64Array[] = []
  let words = 0
  for (const id in commands) {
    const rig = find(id)
    if (!rig?.poseBuf || !rig.applied || rig.applied.mobile) continue
    offsets[id] = words
    words += 1 + rig.poseBuf.length
    runs.push(rig.poseBuf)
  }
  if (!words) return
  const poses = shared ? new Float64Array(new SharedArrayBuffer(words * 8)) : new Float64Array(words)
  let at = 0
  for (const run of runs) {
    poses[at++] = run.length
    poses.set(run, at)
    at += run.length
  }
  return { offsets, poses }
}
