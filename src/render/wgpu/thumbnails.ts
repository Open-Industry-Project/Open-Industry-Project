import { buildAuthoredCargoFrame } from '../../core/frame'
import { fromTRS, plus, times, unit } from '../../core/geometry/affine'
import { isCargoPackage, type PartPackage } from '../../core/parts/partPackage'
import { createPart, createSdkPart, emptyScene } from '../../core/scene/scene'
import { PART_DEFS, type PartType } from '../../core/types'
import { runSpeculativeWarm } from '../assetActivity'
import { TransformedBounds } from '../scene/bounds'
import { Cargo } from '../scene/cargo'
import { Machine } from '../scene/machine'
import { CUBE } from '../scene/mesh'
import type { Target } from '../scene/piece'
import { poseOf, Projection } from '../scene/projection'
import { centre, radius } from '../scene/queries'
import { finish } from '../scene/surface'
import { rowOf, SceneTable, type Instance, type ScenePort } from '../scene/table'
import type { Templates } from '../scene/templates'
import { Warehouse } from '../scene/warehouse'
import type { Thumbnails } from '../thumbnails'
import type { Atlas, TexturePort } from './atlas'

type PreviewDevice = ScenePort & TexturePort & {
  preview(camera: Float32Array, width: number, height: number, rows: Uint32Array): Promise<Uint8Array>
}

const noop = () => {}
const fov = 35
const dir = unit([1, 0.7, 1])
const rect = { width: 120, height: 120, left: 0, top: 0 }

function frame(slots: Instance<Target>[]) {
  const bounds = new TransformedBounds()
  for (const slot of slots) bounds.add(slot.model, slot.batch.mesh)
  const box = bounds.finish()
  const c = centre(box), r = Math.max(0.05, radius(box))
  const d = r / Math.sin(fov * Math.PI / 360) * 1.15
  return new Projection(poseOf(plus(c, times(dir, d)), c), 'perspective', rect, fov, undefined, Math.max(0.01, d - 2 * r), d + 2 * r)
}

function png(pixels: Uint8Array, size: number) {
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = size
  const ctx = canvas.getContext('2d')!
  const data = ctx.createImageData(size, size)
  // Resolve produces premultiplied edge samples. ImageData expects straight alpha.
  for (let i = 0; i < pixels.length; i += 4) {
    const a = pixels[i + 3]!
    if (a && a < 255) for (let j = i; j < i + 3; j++) pixels[j] = Math.min(255, Math.round(pixels[j]! * 255 / a))
  }
  data.data.set(pixels)
  ctx.putImageData(data, 0, 0)
  return canvas.toDataURL()
}

export class CatalogImages implements Thumbnails {
  private parts?: Promise<Map<PartType, string>>
  constructor(private table: SceneTable<Target>, private device: () => PreviewDevice | undefined, private templates: Templates, private atlas: Atlas) {}

  getPartThumbnails() {
    return this.parts ??= this.builtIns()
  }

  private async builtIns() {
    const result = new Map<PartType, string>()
    const building = new SceneTable<Target>(1, false)
    const hall = new Warehouse(building, this.templates.assets, this.atlas, noop)
    runSpeculativeWarm(() => hall.sync({ ...emptyScene(), parts: [createPart('building', '__thumb', [0, 0, 0], 0)] }, new Set()))
    try {
      await hall.loading
      const image = await this.capture(building)
      if (image) result.set('building', image)
    } finally {
      hall.dispose()
    }
    const deck = new SceneTable<Target>(1, false)
    deck.add({}, CUBE, finish(0x46484c), fromTRS([0, -0.05, 0], undefined, [1, 0.1, 1]))
    deck.add({}, CUBE, finish(0xf2bd0f), fromTRS([0.43, 0.008, 0], undefined, [0.07, 0.012, 0.8]))
    const image = await this.capture(deck)
    if (image) result.set('part', image)
    return result
  }

  private async prepare(pkg: PartPackage) {
    const part = createSdkPart(pkg, '__thumb_' + pkg.id, [0, PART_DEFS.part.defaultY, 0], 0)
    const scratch = new SceneTable<Target>(1, false)
    if (pkg.unit || isCargoPackage(pkg)) {
      const cargo = new Cargo(scratch, this.templates, noop)
      cargo.apply(buildAuthoredCargoFrame([part]))
      await cargo.settled()
    } else {
      const template = this.templates.get(part, pkg)
      new Machine(scratch, part, pkg, template, noop)
      await Promise.allSettled(template.models)
    }
    return scratch
  }

  async renderPackageThumbnails(pkgs: readonly PartPackage[]) {
    const result = new Map<string, string>()
    for (const pkg of pkgs) {
      if (this.templates.assets.signal.aborted) break
      try {
        const scratch = await runSpeculativeWarm(() => this.prepare(pkg))
        const image = await this.capture(scratch)
        if (image) result.set(pkg.id, image)
      } catch (error) {
        if (!this.templates.assets.signal.aborted) console.warn('Thumbnail failed for ' + pkg.id, error)
      }
      await new Promise(resolve => setTimeout(resolve, 0))
    }
    return result
  }

  private async capture(scratch: SceneTable<Target>) {
    await this.atlas.settled()
    if (this.templates.assets.signal.aborted) return
    const size = Math.round(rect.width * Math.min(2, devicePixelRatio))
    const slots: Instance<Target>[] = []
    let read: Promise<Uint8Array>
    // No await while transient rows are present. The regular frame, picks and
    // camera feeds cannot observe them, even during an interactive drag.
    try {
      for (const slot of scratch.visible()) {
        // The thumbnail has its own drive rows. Draw its rollers at rest in the main table.
        const s = slot.surface
        const surface = s.roller === undefined ? s : { ...s, roller: undefined, light: 0 }
        slots.push(this.table.add({ overlay: true }, slot.batch.mesh, surface, slot.model))
      }
      if (!slots.length) return
      const viewer = this.device()
      if (!viewer) return
      this.atlas.flush(viewer)
      this.table.flush(viewer)
      read = viewer.preview(frame(slots).matrix, size, size, Uint32Array.from(slots, rowOf).sort())
    } finally {
      for (const slot of slots) this.table.remove(slot)
    }
    return png(await read, size)
  }
}
