import { beamTint, castBeamFrame, castsCrossRows, changedCargoRows } from '../../core/beamCast'
import type { BoxFrame } from '../../core/frame'
import { times, unit } from '../../core/geometry/affine'
import { copyGripName, type RigGeometry } from '../../core/parts/partPackage'
import { beamCopyOffsets, type RigParams, type Vec3 } from '../../core/rig/rigPose'
import { cylinder } from './mesh'
import type { Target } from './piece'
import { rustBeamAim, rustBeamTransform } from './sceneMeshKernel'
import { finish, FRONT, rgb, UNLIT } from './surface'
import type { Instance, SceneTable } from './table'

const beam = cylinder(8)
const clear = finish(0x00ff00, FRONT | UNLIT)
const blocked = 0xff3322
const colors = [...rgb(0x00ff00), ...rgb(blocked)]
const origin: Vec3 = [0, 0, 0]
const radius = 0.006

interface Ray {
  link: string
  mount: { index: number; count: number }
  name: string
  offset: Vec3
  axis: Vec3
  range: number
  colored: boolean
  slot: Instance<Target>
  world?: number[]
  start: Vec3
  dir: Vec3
  length: number
  color: number
}

export function beamAim(world: number[], axis: Vec3, offset: Vec3) {
  // Scale moves the lens with the link. The cast follows the link's rotation.
  return rustBeamAim(world, axis, offset)
}

function transform(start: Vec3, dir: Vec3, length: number) {
  return rustBeamTransform(start, dir, length, radius)
}

/** Live and replayed sensors use the same readings as the controller. Only idle previews cast rays. */
export class Beams {
  private rays: Ray[] = []
  private idle?: BoxFrame
  private casts: number[] = []
  private visible = true
  private readonly fixed: boolean
  private owner?: string
  private moving = false

  constructor(private table: SceneTable<Target>, rig: RigGeometry, params: RigParams, private world: (link: string) => number[],
    private scale = 1) {
    this.fixed = !rig.joints.length
    for (const [i, link] of rig.links.entries()) {
      const spec = link.beam
      if (!spec || (spec.showParam && params[spec.showParam] === false)) continue
      const value = spec.rangeParam && params[spec.rangeParam]
      const range = typeof value === 'number' && value > 0 ? value : spec.range
      const row = link.array && !link.array.posable
      const offsets = row ? beamCopyOffsets(link, params) ?? [] : [origin]
      const mount = { index: i, count: rig.links.length }
      offsets.forEach((offset, index) => {
        this.rays.push({
          link: link.name, mount, name: row ? copyGripName(link.name, index) : link.name,
          offset, range, axis: spec.axis ?? [0, 0, 1], colored: spec.tint === 'hit',
          slot: table.add({ ignorePick: true }, beam, clear, undefined, false),
          start: origin, dir: origin, length: -1, color: 0x00ff00,
        })
      })
    }
  }

  show(on: boolean) {
    this.visible = on
    for (const ray of this.rays) {
      this.table.show(ray.slot, on && ray.length > 0)
      this.bind(ray)
    }
  }

  // Bind moving sensors in link space once. The published link already
  // includes the scale of its origin. Only the lens offset still needs it.
  private bind(ray: Ray) {
    const { slot, name, range } = ray
    if (this.owner && this.visible) {
      const start = this.moving ? times(ray.offset, this.scale) : ray.start
      const dir = this.moving ? unit(ray.axis) : ray.dir
      this.table.beam(slot, { part: this.owner, name, link: this.moving ? ray.mount : undefined,
        shape: [range, radius, ...start, ...dir, ...colors, +ray.colored] })
    } else this.table.beam(slot)
  }

  reposition() {
    if (this.idle) this.probe(this.idle)
  }

  probe(frame: BoxFrame, partId?: string, delta?: { before?: BoxFrame; rows: number[] | null }) {
    const before = this.idle
    this.idle = partId === undefined ? frame : undefined
    const idle = this.idle !== undefined
    if (idle && before && this.rays.every(r => this.world(r.link) === r.world)) {
      if (frame === before) return
      const rows = delta?.before === before ? delta.rows : changedCargoRows(before, frame)
      if (rows && !castsCrossRows(this.casts, before, rows) && !castsCrossRows(this.casts, frame, rows)) return
    }
    const hits = partId === undefined ? undefined : frame.beamHits?.[partId]
    const moving = !this.fixed || !!(partId && frame.basePoses?.[partId])
    const rebind = partId !== this.owner || moving !== this.moving
    this.owner = partId
    this.moving = moving
    this.casts.length = 0
    for (const ray of this.rays) {
      const world = this.world(ray.link)
      const moved = world !== ray.world
      if (moved) {
        ray.world = world
        const aim = beamAim(world, ray.axis, ray.offset)
        ray.start = aim.start
        ray.dir = aim.dir
      }
      if (rebind || (moved && !moving)) this.bind(ray)
      const { start, dir, range, slot } = ray
      let length = range, color = 0x00ff00
      if (idle) {
        this.casts.push(...start, ...dir, range)
        const h = castBeamFrame(start, dir, range, frame)
        if (h) {
          const c = frame.colors, i = h.index * 3
          length = h.distance
          color = ray.colored ? beamTint(c[i]!, c[i + 1]!, c[i + 2]!) : blocked
        }
      } else {
        const h = hits?.[ray.name]
        if (h?.hit && h.distance <= range) {
          length = h.distance
          color = ray.colored ? beamTint(h.color[0]!, h.color[1]!, h.color[2]!) : blocked
        }
      }
      if (!moved && color === ray.color && length === ray.length) continue
      if (color !== ray.color) slot.color = [...rgb(color), 1]
      this.table.show(slot, this.visible && length > 0)
      if (length > 0) this.table.move(slot, transform(start, dir, length))
      ray.length = length
      ray.color = color
    }
  }

  /** Recast independently of the dirty rows without changing the displayed beams. */
  audit(frame: BoxFrame, partId?: string) {
    for (const ray of this.rays) {
      const { start, dir } = beamAim(this.world(ray.link), ray.axis, ray.offset)
      let length = ray.range, color = 0x00ff00
      if (partId === undefined) {
        const h = castBeamFrame(start, dir, ray.range, frame)
        if (h) {
          const i = h.index * 3
          length = h.distance
          color = ray.colored ? beamTint(frame.colors[i]!, frame.colors[i + 1]!, frame.colors[i + 2]!) : blocked
        }
      } else {
        const hit = frame.beamHits?.[partId]?.[ray.name]
        if (hit?.hit && hit.distance <= ray.range) {
          length = hit.distance
          color = ray.colored ? beamTint(...hit.color) : blocked
        }
      }
      const slot = ray.slot
      if (slot.visible !== (this.visible && length > 0) || rgb(color).some((c, i) => c !== slot.color[i]) ||
          (length > 0 && transform(start, dir, length).some((x, i) => x !== slot.model[i]))) return ray.name
    }
  }

  dispose() {
    for (const ray of this.rays) this.table.remove(ray.slot)
  }
}
