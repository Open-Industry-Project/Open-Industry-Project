import { column, plus, unit } from '../../core/geometry/affine'
import { cameraId, resolveCamera } from '../../core/parts/partCamera'
import type { CameraFeedInfo, CameraFrame } from '../api'
import type { Factory } from './factory'
import { poseOf, Projection } from './projection'

type Capture = (view: Float32Array, width: number, height: number) => Promise<Uint8Array<ArrayBuffer>>
type CaptureDepth = (view: Float32Array, width: number, height: number, far: number, noise: number, seed: number) => Promise<Uint16Array<ArrayBuffer>>

/** A camera is attached to its live rig link, looking down local +Z. Sensors never include editor overlays. */
export class Feeds {
  private pending = new Map<string, Promise<CameraFrame | null>>()
  private cameras = new Map<string, CameraFeedInfo>()
  private parts = new Map<string, string[]>()

  constructor(private factory: Factory, private read: Capture, private readDepth: CaptureDepth) {}

  sync(ids: Iterable<string>) {
    for (const partId of ids) {
      const previous = this.parts.get(partId)
      if (previous) {
        for (const id of previous) this.cameras.delete(id)
        this.parts.delete(partId)
      }
      const machine = this.factory.machines.get(partId)
      if (!machine?.template.rig) continue
      for (const link of machine.template.rig.links) {
        if (!link.camera) continue
        const id = cameraId(partId, link.name)
        this.cameras.set(id, { id, partId, link: link.name, ...resolveCamera(link.camera, machine.template.params) })
        let rows = this.parts.get(partId)
        if (!rows) this.parts.set(partId, rows = [])
        rows.push(id)
      }
    }
  }

  list() { return [...this.cameras.values()] }

  capture(id: string): Promise<CameraFrame | null> {
    const previous = this.pending.get(id)
    if (previous) return previous
    const camera = this.cameras.get(id)
    const machine = camera && this.factory.machines.get(camera.partId)
    if (!camera || !machine) return Promise.resolve(null)
    const { width, height, fovDeg, near, far, depth, noise } = camera
    const world = machine.world(camera.link)
    const eye = column(world, 3)
    const pose = poseOf(eye, plus(eye, unit(column(world, 2))))
    const p = new Projection(pose, 'perspective', { left: 0, top: 0, width, height }, fovDeg, unit(column(world, 1)), near, far)
    const promise = (depth
      ? this.readDepth(p.matrix, width, height, far, noise, (Math.random() * 0xffffffff) >>> 0)
          .then((mm): CameraFrame | null => this.cameras.get(id) === camera ? { camera, mm } : null)
      : this.read(p.matrix, width, height)
          .then((rgba): CameraFrame | null => this.cameras.get(id) === camera ? { camera, rgba } : null)
    ).finally(() => this.pending.delete(id))
    this.pending.set(id, promise)
    return promise
  }
}
