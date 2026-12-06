import { DataTexture, LinearFilter, LinearMipmapLinearFilter, NoColorSpace, RGBAFormat, RepeatWrapping } from 'three'

/**
 * The surface of machined aluminium as two small tiled textures made in code: a normal map of fine tool marks and a
 * roughness map. One tile is a patch of a face-milled floor: rows of tool passes (bands), each a run of shallow arcs
 * the cutter's edge left. Lines of constant `s` are the marks. A face samples it with UVs in body-local metres over
 * {@link MARK_TILE}; a wall or a brushed face stretches one axis so the arcs read as straight parallel lines.
 */

/** the size of one tile on a face (m) */
export const MARK_TILE = 0.016
/** texels a side */
const N = 256
/** marks across one tile (0.67 mm apart) */
const MARKS = 24
/** tool passes down one tile (4 mm stepover) */
const BANDS = 4
/** how far a mark bends across one pass, in mark spacings */
const ARC = 1.6
/** value-noise cells a side, for the mottle */
const NOISE = 8

/** height (0..1) of the marked surface at tile point (s, t) in 0..1: a ridge per mark, a small seam between passes */
export function machinedHeight(s: number, t: number): number {
  const tb = t * BANDS
  const band = Math.floor(tb)
  const w = tb - band - 0.5
  const phase = s * MARKS + ARC * 4 * w * w + band * 0.37
  const f = phase - Math.floor(phase)
  const ridge = 1 - (2 * f - 1) ** 2
  const seam = Math.max(0, 1 - Math.abs(w) * 2) ** 12
  return ridge * 0.92 + seam * 0.08
}

/** tileable smooth value noise in 0..1 */
function noiseAt(lattice: Float32Array, s: number, t: number): number {
  const x = s * NOISE, y = t * NOISE
  const i = Math.floor(x), j = Math.floor(y)
  const fx = x - i, fy = y - j
  const ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy)
  const at = (a: number, b: number) => lattice[(((b % NOISE) + NOISE) % NOISE) * NOISE + (((a % NOISE) + NOISE) % NOISE)]!
  const top = at(i, j) + (at(i + 1, j) - at(i, j)) * ux
  const bot = at(i, j + 1) + (at(i + 1, j + 1) - at(i, j + 1)) * ux
  return top + (bot - top) * uy
}

function tiled(data: Uint8Array): DataTexture {
  const tex = new DataTexture(data, N, N, RGBAFormat)
  tex.wrapS = RepeatWrapping
  tex.wrapT = RepeatWrapping
  tex.magFilter = LinearFilter
  tex.minFilter = LinearMipmapLinearFilter
  tex.generateMipmaps = true
  tex.anisotropy = 8
  tex.colorSpace = NoColorSpace
  tex.needsUpdate = true
  return tex
}

// module-lived and shared by every carved body, never retired (2 x 256 KB)
let maps: { normal: DataTexture; roughness: DataTexture } | null = null

/** about the mean of the roughness map: a material's roughness factor of declared / this gives that mean */
export const MARK_ROUGHNESS = 0.3

/** the shared tool-mark normal map and roughness map (roughness in G, 0.24..0.38) */
export function machinedMaps(): { normal: DataTexture; roughness: DataTexture } {
  if (maps) return maps
  // a fixed lattice (a small LCG), so the texture is the same every load
  let seed = 0x2f6b1d
  const lattice = new Float32Array(NOISE * NOISE)
  for (let i = 0; i < lattice.length; i++) {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0
    lattice[i] = (seed >>> 8) / 0xffffff
  }
  const height = new Float32Array(N * N)
  const mottle = new Float32Array(N * N)
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const s = (x + 0.5) / N, t = (y + 0.5) / N
      const m = noiseAt(lattice, s, t) * 0.7 + noiseAt(lattice, s * 3, t * 3) * 0.3
      mottle[y * N + x] = m
      // the mottle stays out of the normals: tiled every MARK_TILE it reads as a grid over a face
      height[y * N + x] = machinedHeight(s, t)
    }
  }
  const nrm = new Uint8Array(N * N * 4)
  const rough = new Uint8Array(N * N * 4)
  // tilt per height step between texels; the material's normalScale trims it further
  const K = 2.2
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      const at = (a: number, b: number) => height[((b + N) % N) * N + ((a + N) % N)]!
      const dx = (at(x + 1, y) - at(x - 1, y)) * 0.5 * K
      const dy = (at(x, y + 1) - at(x, y - 1)) * 0.5 * K
      const inv = 1 / Math.sqrt(dx * dx + dy * dy + 1)
      const o = (y * N + x) * 4
      nrm[o] = Math.round((-dx * inv * 0.5 + 0.5) * 255)
      nrm[o + 1] = Math.round((-dy * inv * 0.5 + 0.5) * 255)
      nrm[o + 2] = Math.round((inv * 0.5 + 0.5) * 255)
      nrm[o + 3] = 255
      // the valleys between marks and the duller mottle patches scatter a little more: about 0.3 overall
      const ridge = machinedHeight((x + 0.5) / N, (y + 0.5) / N)
      const r = Math.min(0.38, Math.max(0.24, 0.27 + (1 - ridge) * 0.06 + (mottle[y * N + x]! - 0.5) * 0.05))
      const g = Math.round(r * 255)
      rough[o] = g
      rough[o + 1] = g
      rough[o + 2] = g
      rough[o + 3] = 255
    }
  }
  maps = { normal: tiled(nrm), roughness: tiled(rough) }
  return maps
}
