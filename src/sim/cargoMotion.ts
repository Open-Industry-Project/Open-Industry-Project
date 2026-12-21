import type { RigidWorld } from './rigidWorld'
import type { CargoSlots } from './cargoSlots'
import type { LiveBox, PlaceBody } from './worldTypes'

/** Position XYZ, quaternion XYZW, linear and angular velocity XYZ in world space.
 * The producer can reuse or grow its heap as soon as publish returns. */
export type PublishMotion = (id: number, samples: Float32Array, offset: number) => void
export type AdvanceRegion = (dt: number, publish: PublishMotion) => void

interface Sample {
  box: LiveBox
  state: Float32Array
  pose: Float32Array
  row: number
  tick: number
}

/** A region owns a loose case while it supplies a sample every tick. Its rigid
 * proxy handles collisions while readers get the solver's actual pose and speed. */
export class CargoMotion {
  private readonly samples = new Map<number, Sample>()
  private tick = 0
  private dt = 0
  revision = 0

  constructor(
    private readonly bodies: RigidWorld,
    private readonly slots: CargoSlots,
    private readonly held: (id: number) => boolean,
    private readonly place: PlaceBody,
  ) {}

  bind(advance: AdvanceRegion): (dt: number) => void {
    return dt => {
      this.dt = dt
      this.tick++
      try {
        advance(dt, this.publish)
      } finally {
        this.dt = 0
      }
      for (const s of this.samples.values()) if (s.tick !== this.tick) this.release(s.box)
    }
  }

  private readonly publish: PublishMotion = (id, data, at) => {
    const box = this.slots.get(id)
    if (!this.dt || !box || box.soft || box.unit || this.held(id)) throw Error('Cannot drive cargo ' + id)
    if (!Number.isInteger(at) || at < 0 || at + 13 > data.length) throw Error('Incomplete cargo motion')
    for (let i = at; i < at + 13; i++) if (!Number.isFinite(data[i])) throw Error('Nonfinite cargo motion')
    const x = data[at+3]!, y = data[at+4]!, z = data[at+5]!, w = data[at+6]!
    if (Math.abs(x*x + y*y + z*z + w*w - 1) > 0.001) throw Error('Invalid cargo rotation')
    let s = this.samples.get(box.key)
    if (!s) {
      const state = new Float32Array(13)
      s = { box, state, pose: state.subarray(0, 7), tick: -1, row: -1 }
      this.samples.set(box.key, s)
      this.revision++
      this.bodies.mode(box.body.id, 'kinematic')
    }
    if (s.tick === this.tick) throw Error('Duplicate cargo motion for ' + id)
    s.tick = this.tick
    for (let i = 0; i < 13; i++) s.state[i] = data[at+i]!
    this.bodies.move(box.body.id, [s.state[0]!, s.state[1]!, s.state[2]!], [x, y, z, w])
  }

  forget(box: LiveBox): void {
    if (this.samples.delete(box.key)) this.revision++
  }

  releaseBody(id: number): void {
    const sample = this.samples.get(id)
    if (sample) this.release(sample.box)
  }

  /** A grab, edit or missing sample returns control before the contact solve. The
   * proxy's finite difference velocity can differ from the release velocity. */
  release(box: LiveBox): void {
    const sample = this.samples.get(box.key)
    if (!sample) return
    this.forget(box)
    const p = sample.state, id = box.body.id
    this.bodies.mode(id, 'dynamic')
    this.place(id, [p[0]!, p[1]!, p[2]!], [p[3]!, p[4]!, p[5]!, p[6]!])
    this.bodies.velocity(id, [p[7]!, p[8]!, p[9]!], [p[10]!, p[11]!, p[12]!])
  }

  get mixed(): boolean { return this.samples.size !== 0 }

  /** Supply the original commanded poses in cargo order. The kinematic
   * proxies may normalize rotations, and cannot replace these samples. */
  bindRows(boxes: readonly LiveBox[]) {
    if (!this.samples.size) return
    const rows: Sample[] = []
    for (let row = 0; row < boxes.length; row++) {
      const sample = this.samples.get(boxes[row]!.key)
      if (sample) {
        sample.row = row
        rows.push(sample)
      }
    }
    return rows
  }

  velocity(box: LiveBox, out: Float32Array, at: number, angular: boolean): void {
    const s = this.samples.get(box.key)
    if (s) {
      for (let i = 0; i < (angular ? 6 : 3); i++) out[at+i] = s.state[i+7]!
      return
    }
    const v = box.body.linear
    out[at] = v[0]
    out[at+1] = v[1]
    out[at+2] = v[2]
    if (angular) {
      const r = box.body.angular
      out[at+3] = r[0]
      out[at+4] = r[1]
      out[at+5] = r[2]
    }
  }
}
