import { ident } from '../../core/geometry/affine'
import { VERTEX_WORDS, type Mesh } from './mesh'
import {
  rustOir2AddDraw,
  rustOir2AddMesh,
  rustOir2Begin,
  rustOir2Finish,
} from './sceneMeshKernel'
import type { Color, Layer, Surface } from './surface'

/** Native and web consume the same typed records. Mesh indices in a packet are local to that packet. */
export interface Pose {
  model: readonly number[]
  color: Color
  visible: boolean
  reflectedOnly?: boolean
}

export interface BatchRow extends Pose {
  surface: Surface
}

export interface Batch {
  mesh: Mesh
  slots: readonly (BatchRow | null)[]
  capacity: number
  surface: Surface
}

const identity = ident()
const HIGH_BIT = 0x80000000
const COUNT = 0xffffff

export function writePose(out: Float32Array, o: number, pose: Pose | null) {
  const model = pose?.model ?? identity
  for (let j = 0; j < 16; j++) out[o + j] = model[j]!
  if (pose?.visible || pose?.reflectedOnly) {
    const color = pose.color
    out[o + 16] = color[0]
    out[o + 17] = color[1]
    out[o + 18] = color[2]
    // Automatic cutaways leave the physical enclosure in the floor reflection.
    out[o + 19] = pose.visible ? color[3] : -color[3]
  } else out.fill(0, o + 16, o + 20)
}

function layer(value?: Layer) {
  if (typeof value === 'object') throw Error('Unbound texture')
  return value ?? 0
}

export function writeSurface(out: Uint32Array, o: number, mat: Surface) {
  out[o] = mat.uvRate === undefined
    ? layer(mat.map) | layer(mat.normalMap) << 8 | layer(mat.ormMap) << 16 | layer(mat.emissionMap) << 24
    : layer(mat.map) | (mat.uvRate * 65536) << 8
  // Negative zero in the unused second scale distinguishes a drive row
  // from static triplanar UVs and from a capture with an inline rotation.
  out[o + 1] = mat.roller === undefined ? layer(mat.lightMap) : (layer(mat.lightMap) & 0xffff) | 0x80000000
  out[o + 2] = mat.flags
  out[o + 3] = mat.roller ?? mat.light
}

const scratchSurf = new Uint32Array(4)

/** Captures keep full rows. Live edits send placement runs for Rust to expand into the resident tables. */
export function packet(groups: readonly Batch[], samples: 1 | 4, shadow: boolean,
  resident?: (mesh: Mesh) => number | undefined): Uint8Array {
  rustOir2Begin(samples, shadow, !!resident)
  const meshes = new Map<Mesh, number>()
  for (const g of groups) {
    if (resident && g.capacity > COUNT) throw Error('Too many instances in a draw')
    let id = meshes.get(g.mesh)
    if (id === undefined) {
      const draw = resident?.(g.mesh)
      id = draw !== undefined ? (HIGH_BIT | draw) >>> 0 : rustOir2AddMesh(g.mesh.vertices, g.mesh.indices)
      meshes.set(g.mesh, id)
    }
    const cap = g.capacity
    const provided = Math.min(g.slots.length, cap)
    const flags = new Uint32Array(provided)
    const models = new Float32Array(provided * 16)
    const colors = new Float32Array(provided * 4)
    const surfaces = new Uint32Array(provided * 4)
    writeSurface(scratchSurf, 0, g.surface)
    const defFlags = (g.surface.uvRate !== undefined ? 8 : 0) | (g.surface.roller !== undefined ? 16 : 0)
    for (let j = 0; j < provided; j++) {
      const slot = g.slots[j]
      if (!slot) continue
      const s = slot.surface
      flags[j] = 1 | (slot.visible ? 2 : 0) | (slot.reflectedOnly ? 4 : 0)
        | (s.uvRate !== undefined ? 8 : 0) | (s.roller !== undefined ? 16 : 0)
      models.set(slot.model, j * 16)
      colors.set(slot.color, j * 4)
      writeSurface(surfaces, j * 4, s)
    }
    rustOir2AddDraw(
      id,
      g.mesh.indices.length,
      g.mesh.vertices.length / VERTEX_WORDS,
      cap,
      [scratchSurf[0]!, scratchSurf[1]!, scratchSurf[2]!, scratchSurf[3]!],
      defFlags,
      flags,
      models,
      colors,
      surfaces,
    )
  }
  return rustOir2Finish()
}
