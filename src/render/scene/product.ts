import { fromTRS, mul } from '../../core/geometry/affine'
import { rigPoseBuffer, rigWorldPosesInto, type RigParams } from '../../core/rig/rigPose'
import { VERTEX_WORDS, type Mesh } from './mesh'
import type { Piece } from './piece'
import { rustCombineMeshes } from './sceneMeshKernel'
import { TRIPLANAR, WORLD, type Surface } from './surface'
import type { Template } from './templates'

export interface ProductPiece extends Pick<Piece, 'mesh' | 'surface' | 'link' | 'name'> {
  local?: number[]
  tinted: boolean
}

export interface Product {
  parts: ProductPiece[]
  models: Promise<ProductPiece[]>[]
}

function material(s: Surface, tinted: boolean) {
  return [s.flags, s.map, s.normalMap, s.ormMap, s.emissionMap, s.lightMap, s.light, ...s.color, tinted]
    .map(x => typeof x === 'object' ? 't' + x.id : x).join(',')
}

/** Rigid copies move as a single instance. Keep UV seams, vertex colours,
 * winding and the normal transform of each source, even for reflected nodes. */
export function combine(pieces: readonly Pick<Piece, 'mesh' | 'local'>[]): Mesh {
  const packed = rustCombineMeshes(pieces.map(p => ({ vertices: p.mesh.vertices, indices: p.mesh.indices, local: p.local })))
  const sphere: Mesh['sphere'] = [0, 0, 0, -1]
  return {
    vertices: packed.vertices,
    indices: packed.indices,
    min: packed.min,
    max: packed.max,
    get sphere() {
      if (sphere[3] < 0) {
        const x = (packed.min[0] + packed.max[0]) / 2
        const y = (packed.min[1] + packed.max[1]) / 2
        const z = (packed.min[2] + packed.max[2]) / 2
        let r2 = 0
        for (let o = 0; o < packed.vertices.length; o += VERTEX_WORDS) {
          const dx = packed.vertices[o]! - x, dy = packed.vertices[o + 1]! - y, dz = packed.vertices[o + 2]! - z
          r2 = Math.max(r2, dx * dx + dy * dy + dz * dz)
        }
        sphere[0] = x; sphere[1] = y; sphere[2] = z; sphere[3] = Math.sqrt(r2)
      }
      return sphere
    },
  }
}

/** Resolve the rest pose once per product. The colour channel is independent
 * of the collision shape, so a single compiled product serves every tint. */
export function product(t: Template, color: string): Product {
  const scale = t.scale === 1 ? undefined : fromTRS(undefined, undefined, [t.scale, t.scale, t.scale])
  const poses = t.rig && rigWorldPosesInto(rigPoseBuffer(t.rig), t.rig, t.idle, undefined, 1, t.params as RigParams, t.incline)
  const compile = (parts: Piece[]) => {
    const groups = new Map<string, Piece[]>()
    const out: ProductPiece[] = []
    for (const p of parts) {
      if (p.volume) continue
      const link = p.link ? t.indices.get(p.link) : undefined
      let local = p.local
      if (link !== undefined && poses) {
        const o = link * 7
        local = mul(fromTRS(Array.from(poses.subarray(o, o + 3)), Array.from(poses.subarray(o + 3, o + 7))), local)
      }
      if (scale) local = mul(scale, local)
      const tinted = p.surface.tintParam === color
      // Local grain depends on the original object space.
      if ((p.surface.flags & (TRIPLANAR | WORLD)) === TRIPLANAR) {
        out.push({ ...p, local, tinted })
        continue
      }
      const key = material(p.surface, tinted)
      let group = groups.get(key)
      if (!group) groups.set(key, group = [])
      group.push({ ...p, local })
    }
    for (const group of groups.values()) {
      const first = group[0]!
      const { surface, link, name } = first
      const tinted = surface.tintParam === color
      if (group.length === 1) out.push({ ...first, tinted })
      else out.push({ mesh: combine(group), surface, tinted,
        link: group.every(p => p.link === link) ? link : undefined,
        name: group.every(p => p.name === name) ? name : undefined })
    }
    return out
  }
  return { parts: compile(t.guards ? [...t.pieces, ...t.guards()] : t.pieces), models: t.models.map(p => p.then(compile)) }
}
