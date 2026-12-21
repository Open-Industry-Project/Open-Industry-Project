import { geometry } from '../core/cargoGeometry'
import { posedInstanceInto, rigLinkIndex } from '../core/rig/rigPose'
import type { BeamEmitter } from './cargoSensing'
import type { RigidWorld } from './rigidWorld'
import type { RigInstance } from './worldTypes'

const CAPACITY = 256
const HEADER = 5
const Mount = { link: 0, offset: 1, copy: 2 } as const
type Source = Pick<RigInstance, 'geo' | 'scale' | 'params' | 'inclineRad' | 'bodies' | 'applied'>

interface Copy {
  row: number
  at: number
  link: number
  name: string
  instance: number
  id: number
  rest: readonly number[]
}

/** Bind names and fixed mounts once per rig. The local pose of a commanded
 * copy and the world link poses are supplied on each drive. */
export function bindRigTargets(rig: Source, emitters?: BeamEmitter[]) {
  const index = rigLinkIndex(rig.geo)
  const mounts: number[] = []
  const rays: number[] = []
  const local: number[] = []
  const copies: Copy[] = []
  const beams: BeamEmitter[] = []
  for (const { id, name, instance, offset, rest } of rig.bodies) {
    const link = index.get(name)
    if (link === undefined) continue
    if (instance !== undefined) {
      copies.push({ row: mounts.length / 4, at: local.length, link, name, instance, id, rest: rest! })
      mounts.push(link, id, Mount.copy, local.length)
      local.push(rest![0], rest![1], rest![2], 0, 0, 0, 1)
    } else if (offset) {
      mounts.push(link, id, Mount.offset, local.length)
      local.push(offset[0], offset[1], offset[2])
    } else mounts.push(link, id, Mount.link, 0)
  }
  if (emitters) for (const e of emitters) {
    const link = index.get(e.link ?? e.name)
    if (link === undefined) continue
    const s = rig.scale
    rays.push(link, (e.offset?.[0] ?? 0) * s, (e.offset?.[1] ?? 0) * s, (e.offset?.[2] ?? 0) * s, e.axis[0], e.axis[1], e.axis[2])
    beams.push(e)
  }
  const count = mounts.length / 4
  const at = HEADER + mounts.length + rays.length
  for (const copy of copies) copy.at += at
  const packet = new Float64Array(at + local.length)
  packet.set([local.length, rig.geo.links.length, count, beams.length, rig.scale])
  packet.set(mounts, HEADER)
  packet.set(rays, HEADER + mounts.length)
  packet.set(local, at)
  return { packet, count, copies, emitters, beams }
}

export class KinematicTargets {
  private readonly plans = new WeakMap<Source, ReturnType<typeof bindRigTargets>>()
  private readonly instance = new Float64Array(7)
  private readonly beams: BeamEmitter[] = []
  private readonly places: number[] = []
  private rows = new Float64Array(0)
  private used = 0
  private count = 0

  constructor(private readonly bodies: RigidWorld, private readonly batch: boolean) {}

  drive(rig: Source, poses: Float64Array, emitters: BeamEmitter[] | undefined, initial: boolean): void {
    if (!rig.bodies.length && !emitters?.length) return
    let plan = this.plans.get(rig)
    if (!plan || plan.emitters !== emitters) {
      plan = bindRigTargets(rig, emitters)
      this.plans.set(rig, plan)
    }
    const { packet, count, copies, beams } = plan
    if (!count && !beams.length) return
    const end = this.used + packet.length + poses.length
    if (end > this.rows.length) {
      const next = new Float64Array(Math.max(end, 256, 2 * this.rows.length))
      next.set(this.rows)
      this.rows = next
    }
    this.rows.set(packet, this.used)
    this.rows.set(poses, this.used + packet.length)
    for (const copy of copies) {
      if (initial) this.places.push(this.count + copy.row, copy.id)
      const { joints, subPoses } = rig.applied!
      const pose = subPoses[copy.name]?.instances?.[copy.instance]
      if (!pose) continue
      posedInstanceInto(this.instance, rig.geo, copy.link, joints, subPoses, rig.params, rig.inclineRad, pose, copy.rest)
      this.rows.set(this.instance, this.used + copy.at)
    }
    for (const beam of beams) this.beams.push(beam)
    this.used = end
    this.count += count
    if (!this.batch || this.count + this.beams.length >= CAPACITY) this.flush()
  }

  flush(): void {
    if (!this.used) return
    const { beams, count, places } = this
    // Rust writes the contact solver's eight-word rows and six f64 values
    // per ray before the packets. No borrowed view survives this call.
    const data = geometry.data(4 * count + 6 * beams.length + this.used)
    data.set(this.rows.subarray(0, this.used), 4 * count + 6 * beams.length)
    if (!geometry.wasm.rig_targets(count, beams.length)) throw new Error('Invalid rig target batch')
    const out = new Float32Array(data.buffer, data.byteOffset, count * 8)
    // Place copies at their first scripted pose to avoid a sweep from rest.
    for (let i = 0; i < places.length; i += 2) {
      const o = places[i]! * 8
      this.bodies.place(places[i + 1]!, [out[o + 1]!, out[o + 2]!, out[o + 3]!], [out[o + 4]!, out[o + 5]!, out[o + 6]!, out[o + 7]!])
    }
    let start = 0
    for (let i = 0; i <= places.length; i += 2) {
      const end = places[i] ?? count
      while (start < end) {
        const n = this.batch ? Math.min(CAPACITY, end - start) : 1
        this.bodies.targets(start ? out.subarray(start * 8) : out, n)
        start += n
      }
      start = end + 1
    }
    // Sensor bounds are cached by the identity of both vectors.
    let o = 4 * count
    for (const e of beams) {
      const x = data[o++]!, y = data[o++]!, z = data[o++]!
      const a = data[o++]!, b = data[o++]!, c = data[o++]!
      if (e.origin[0] !== x || e.origin[1] !== y || e.origin[2] !== z) e.origin = [x, y, z]
      if (e.dir[0] !== a || e.dir[1] !== b || e.dir[2] !== c) e.dir = [a, b, c]
    }
    this.clear()
  }

  clear(): void {
    this.used = this.count = 0
    this.beams.length = this.places.length = 0
  }
}
