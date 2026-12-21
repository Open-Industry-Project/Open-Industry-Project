import { isCargoPart } from '../../core/frame'
import { column, dot, minus, plus, times } from '../../core/geometry/affine'
import { isEmpty, type Box3Like } from '../../core/glbBox'
import { partFootprint, toWorldXZ } from '../../core/parts/partGeometry'
import type { Vec3 } from '../../core/rig/rigPose'
import { silhouetteOverlapsRect } from '../../core/selection'
import type { PartInstance } from '../../core/types'
import type { BoxPick } from '../api'
import { TransformedBounds } from './bounds'
import type { Factory } from './factory'
import type { Target } from './piece'
import { rayPlane, type Projection, type Ray } from './projection'
import type { SceneTable } from './table'

export interface Hit extends Target {
  point: Vec3
  normal: Vec3
  distance: number
}

export function centre(box: Box3Like): Vec3 {
  return [(box.min[0]! + box.max[0]!) / 2, (box.min[1]! + box.max[1]!) / 2, (box.min[2]! + box.max[2]!) / 2]
}

export function radius(box: Box3Like): number {
  return Math.hypot(...box.max.map((v, i) => v - box.min[i]!)) / 2
}

type Cast = (ox: number, oy: number, oz: number, dx: number, dy: number, dz: number, far: number) => Float32Array

function belowRay(part: PartInstance): Ray & { ceiling: number } {
  const fp = partFootprint(part)
  const { x, z } = toWorldXZ(part, fp.cx ?? 0, fp.cz ?? 0)
  return { origin: [x, part.position[1] + fp.y1 + 0.02, z], direction: [0, -1, 0],
    ceiling: part.position[1] + fp.y0 + 0.001 }
}

/** Queries and drawing share the same rows. Resolve owners only after uploading any pending layout changes. */
export class Queries {
  running = false
  constructor(
    private readonly factory: Factory,
    private readonly table: SceneTable<Target>,
    private readonly projection: () => Projection,
    private readonly castRay: Cast,
    private readonly castRays?: (data: Float32Array) => Float32Array[] | undefined,
  ) {}

  cast(ray: Ray, max = Infinity) {
    return this.resolve(ray, this.castRay(...ray.origin, ...ray.direction, max), max)
  }

  private resolve(ray: Ray, values: Float32Array, max: number) {
    const hits: Hit[] = []
    // The renderer returns world distances even for an unnormalised controller ray.
    const length = values.length ? Math.hypot(...ray.direction) : 1
    for (let i = 0; i < values.length; i += 5) {
      const distance = values[i + 1]!
      if (distance > max) break
      const slot = this.table.instance(values[i]!)
      if (!slot?.visible) continue
      const o = slot.owner
      if (this.running && o.volume === 'cargo') continue
      if (o.ignorePick || o.overlay || (o.partId && !this.available(o.partId))) continue
      hits.push({ ...o, distance, point: plus(ray.origin, times(ray.direction, distance / length)),
        normal: [values[i + 2]!, values[i + 3]!, values[i + 4]!] })
    }
    return hits
  }

  private available(id: string) {
    return id !== this.factory.staging && !this.factory.hidden.has(id)
  }

  private selectable(id: string) {
    const part = this.factory.parts.get(id)
    return part !== undefined && !part.locked && this.available(id)
  }

  hits(x: number, y: number) { return this.cast(this.projection().ray(x, y)) }

  pickPartsAt(x: number, y: number): string[] {
    const ids = new Set<string>()
    for (const h of this.hits(x, y)) {
      if (h.volume === 'deck') continue
      if (h.partId && (!this.running || h.frameId === undefined) && this.selectable(h.partId)) ids.add(h.partId)
    }
    return [...ids]
  }

  pickPart(x: number, y: number) { return this.pickPartsAt(x, y)[0] ?? null }

  pickRigLink(x: number, y: number, id: string) {
    return this.hits(x, y).find(h => h.partId === id && h.link !== undefined)?.link ?? null
  }

  pickBox(x: number, y: number) {
    const id = this.hits(x, y).find(h => h.frameId !== undefined)?.frameId
    return id === undefined ? null : this.factory.cargo.pick(id)
  }

  groundPoint(x: number, y: number) {
    const p = rayPlane(this.projection().ray(x, y), [0, 0, 0], [0, 1, 0])
    return p ? { x: p[0], z: p[2] } : null
  }

  private support(h: Hit, exclude?: ReadonlySet<string>) {
    if (h.building || (h.partId && exclude?.has(h.partId))) return false
    if (h.frameId !== undefined && this.running) return true
    return !h.partId || !this.factory.supports.has(h.partId) || h.volume === 'deck' || h.volume === 'cargo'
  }
  surfaceAt(x: number, y: number, exclude?: ReadonlySet<string>) {
    const hit = this.hits(x, y).find(h => this.support(h, exclude))
    return hit ? { point: hit.point, normal: hit.normal, partId: hit.partId } : null
  }

  measurePoint(x: number, y: number): Vec3 | null {
    const hit = this.surfaceAt(x, y)
    if (hit) return hit.point
    const g = this.groundPoint(x, y)
    return g ? [g.x, 0, g.z] : null
  }

  private below(ray: ReturnType<typeof belowRay>, exclude: ReadonlySet<string>, values?: Float32Array) {
    const hits = values ? this.resolve(ray, values, Infinity) : this.cast(ray)
    return hits.find(h => this.support(h, exclude) && h.point[1] <= ray.ceiling) ?? null
  }

  surfaceBelow(part: PartInstance, exclude: ReadonlySet<string>) {
    return this.below(belowRay(part), exclude)
  }

  surfacesBelow(parts: readonly PartInstance[], exclude: ReadonlySet<string>) {
    if (!this.castRays || parts.length < 2) return parts.map(p => this.surfaceBelow(p, exclude))
    // Keep the original origins for hit points. Only the renderer receives rounded coordinates.
    const rays = parts.map(belowRay)
    const data = new Float32Array(rays.length * 7)
    rays.forEach((ray, i) => {
      data.set(ray.origin, i * 7)
      data.set(ray.direction, i * 7 + 3)
      data[i * 7 + 6] = Infinity
    })
    const rows = this.castRays(data)
    return rays.map((ray, i) => this.below(ray, exclude, rows?.[i]))
  }

  private cargoBand(left: number, top: number, right: number, bottom: number, transient: boolean) {
    const picks: BoxPick[] = []
    const camera = this.projection()
    for (const b of this.factory.cargo.bodies.values()) {
      if ((b.partId === null) !== transient) continue
      const p = camera.project(column(b.model, 3))
      if (!p.visible || p.x < left || p.x > right || p.y < top || p.y > bottom) continue
      const pick = this.factory.cargo.pick(b.id)
      if (pick) picks.push(pick)
    }
    return picks
  }

  cargoBodiesInRect(x: number, y: number, u: number, v: number) {
    return this.cargoBand(Math.min(x, u), Math.min(y, v), Math.max(x, u), Math.max(y, v), true)
  }

  partsInRect(x: number, y: number, u: number, v: number) {
    const left = Math.min(x, u), right = Math.max(x, u), top = Math.min(y, v), bottom = Math.max(y, v)
    const camera = this.projection()
    const ids: string[] = []
    for (const [id, part] of this.factory.parts) {
      if (part.type === 'building' || !this.selectable(id) || (this.running && isCargoPart(part))) continue
      // Select against the footprint at floor level. A tall rack must not cover adjacent floor in plan.
      const fp = partFootprint(part)
      if (!fp.hx && !fp.hz) continue
      const pts = []
      for (const dx of [-fp.hx, fp.hx]) for (const dz of [-fp.hz, fp.hz]) {
        const world = toWorldXZ(part, (fp.cx ?? 0) + dx, (fp.cz ?? 0) + dz)
        const p: Vec3 = [world.x, part.position[1] + fp.y0, world.z]
        if (dot(minus(p, camera.eye), camera.forward) > 0) pts.push(camera.project(p))
      }
      if (silhouetteOverlapsRect(pts, left, top, right, bottom)) ids.push(id)
    }
    if (this.running) for (const { partId } of this.cargoBand(left, top, right, bottom, false)) {
      if (partId && this.selectable(partId)) ids.push(partId)
    }
    return ids
  }

  private ownedBody(id: string) {
    const bodies = this.factory.cargo.owned(id)
    if (!bodies) return undefined
    let best = bodies[0]
    for (let i = 1; i < bodies.length; i++) {
      const b = bodies[i]!
      if (b.row >= 0 && (best!.row < 0 || b.row < best!.row)) best = b
    }
    return best
  }

  partWorldPosition(id: string): Vec3 | null {
    const m = this.factory.machines.get(id)
    if (m) return column(m.root, 3)
    const authored = this.factory.parts.get(id)
    if (!this.running && authored) return [...authored.position]
    const owned = this.ownedBody(id)
    if (owned) return column(owned.model, 3)
    return authored ? [...authored.position] : null
  }

  /**
   * The frame rows partWorldPosition reads for these ids, and how many of the ids have a position. The follow camera
   * averages `count` positions; only the rows can move between editor frames.
   */
  followRows(ids: readonly string[]): { rows: Uint32Array; count: number } {
    const rows: number[] = []
    let count = 0
    for (const id of ids) {
      if (this.factory.machines.has(id) || (!this.running && this.factory.parts.has(id))) {
        count++
        continue
      }
      const body = this.ownedBody(id)
      if (body) {
        if (body.row >= 0) rows.push(body.row)
        count++
      } else if (this.factory.parts.has(id)) count++
    }
    return { rows: Uint32Array.from(rows), count }
  }

  bounds(ids: readonly string[], link?: string): Box3Like | null {
    const bounds = new TransformedBounds()
    const all = ids.length === 0
    const pending = all ? new Set(this.factory.parts.keys()) : link ? new Set(ids) : this.factory.members(ids)
    // Include every member of a live load, excluding its parked authored bounds.
    const cargo = this.factory.cargo
    for (const b of all ? cargo.bodies.values() : cargo.members(pending)) {
      if (b.partId) {
        pending.delete(b.partId)
        if (this.factory.hidden.has(b.partId)) continue
      }
      let drawn = false
      for (const { item } of b.slots) if (item.visible && (!link || item.owner.link === link)) {
        bounds.add(item.model, item.batch.mesh)
        drawn = true
      }
      if (!drawn && !link) bounds.point(column(b.model, 3))
    }
    for (const id of pending) {
      if (this.factory.hidden.has(id)) continue
      const m = this.factory.machines.get(id)
      let drawn = false
      if (m?.visible) for (const { slot } of m.slots) if (slot.visible && !slot.owner.volume && (!link || slot.owner.link === link)) {
        bounds.add(slot.model, slot.batch.mesh)
        drawn = true
      }
      // Notes, groups and models still loading must contribute even in a mixed selection.
      if (drawn || link) continue
      const part = this.factory.parts.get(id)
      if (!part) continue
      const fp = partFootprint(part)
      for (const dx of [-fp.hx, fp.hx]) for (const dz of [-fp.hz, fp.hz]) {
        const { x, z } = toWorldXZ(part, (fp.cx ?? 0) + dx, (fp.cz ?? 0) + dz)
        bounds.point([x, part.position[1] + fp.y0, z])
        bounds.point([x, part.position[1] + fp.y1, z])
      }
    }
    const box = bounds.finish()
    return isEmpty(box) ? null : box
  }
}
