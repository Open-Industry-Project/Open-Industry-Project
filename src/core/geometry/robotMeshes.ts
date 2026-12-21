import type { UrdfGeometry } from '../urdf'
import type { LinkPiece } from '../urdfGlb'
import type { RawMesh } from './weld'
import { ident } from './affine'
import { rustPrimitiveGeometry, rustReadObj, rustReadStl } from './modelImportKernel'

export interface RobotSurface {
  color: LinkPiece['color']
  map?: string
}

export interface FileMesh extends RobotSurface {
  geometry: RawMesh
  matrix: number[]
}

export function srgbColor(r: number, g: number, b: number, a = 1): LinkPiece['color'] {
  const linear = (c: number) => c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  return [linear(r), linear(g), linear(b), a]
}

/** URDF primitives are centred in the link frame. A cylinder extends along local Z. */
export function primitiveGeometry(g: Exclude<UrdfGeometry, { kind: 'mesh' }>): RawMesh | null {
  if (g.kind === 'box') return rustPrimitiveGeometry('box', g.size[0], g.size[1], g.size[2])
  if (g.kind === 'cylinder') return rustPrimitiveGeometry('cylinder', g.radius, g.length)
  return rustPrimitiveGeometry('sphere', g.radius)
}

export function readStl(data: ArrayBuffer): RawMesh {
  return rustReadStl(data)
}

function* records(src: string): Generator<[string, string]> {
  for (const line of src.replace(/\\\r?\n/g, ' ').split(/[\r\n]+/)) {
    const item = /^(\S+)\s+(.+)$/.exec(line.split('#', 1)[0]!.trim())
    if (item) yield [item[1]!.toLowerCase(), item[2]!.trim()]
  }
}

export function readMtl(text: string): Map<string, RobotSurface> {
  const materials = new Map<string, RobotSurface>()
  let m: RobotSurface | undefined
  for (const [key, value] of records(text)) {
    if (key === 'newmtl') {
      m = { color: [1, 1, 1, 1] }
      materials.set(value, m)
    } else if (m) {
      if (key === 'kd') {
        const [r, g, b] = value.split(/\s+/).map(Number)
        if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) m.color = srgbColor(r!, g!, b!, m.color[3])
      }
      if (key === 'd' || key === 'tr') {
        const a = Number(value.replace(/^-halo\s+/, ''))
        if (Number.isFinite(a)) m.color[3] = key === 'd' ? a : 1 - a
      }
      if (key === 'map_kd') {
        m.map = value.replace(/-(?:s|o|t)\s+(?:[-+.\deE]+\s+){1,3}/g, '')
          .replace(/-mm\s+\S+\s+\S+\s+/g, '').replace(/-\w+\s+\S+\s+/g, '').trim().replace(/^"|"$/g, '')
      }
    }
  }
  return materials
}

export function readObj(text: string, materials: ReadonlyMap<string, RobotSurface>): FileMesh[] {
  return rustReadObj(text).map((g) => {
    const geometry: RawMesh = { pos: g.pos, ...(g.nrm ? { nrm: g.nrm } : {}), ...(g.uv ? { uv: g.uv } : {}) }
    const surface = materials.get(g.material)
    return { geometry, matrix: ident(), ...surface, color: surface?.color ?? [1, 1, 1, 1] }
  })
}
