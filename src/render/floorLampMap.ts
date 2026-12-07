import { DataTexture, LinearFilter, LinearMipmapLinearFilter, Matrix3, Matrix4 } from 'three'
import type { BufferGeometry, InstancedMesh, Material, Mesh, Object3D, Scene } from 'three'
import { notifyBundleStructureChanged } from './bundleGroups'
import { retireTexture } from './gpuRetire'
import { FLOOR_UNDER_WALLS, setFloorLamps } from './parts/building'
import type { FloorLampSlot } from './parts/building'

/**
 * The hall's lamps for the floor to reflect. For each building floor it draws the lamps as seen
 * from below into a small texture over the floor's footprint, and hands it to the floor material, which reads
 * it where its mirrored view ray reaches the lamps' height. Drawn on the CPU, so both backends share it.
 */

/** texture cell size in metres, coarsened for a hall too big for the cap below */
const CELL = 0.1
const MAX_CELLS = 1536
/** how often the scene is looked at until the first map is drawn, and how many of those ticks pass per look after */
const TICK_MS = 250
const TICKS_PER_LOOK = 4
const FAST_TICKS = 80
/** a glowing surface lower than this is a part's indicator, not one of the hall's lamps */
const LAMP_MIN_HEIGHT = 2

export interface FloorLampStats {
  ms: number
  floors: number
  /** texture cells with a lamp over them, and the lamps' height */
  lampCells: number
  lampHeight: number
}

interface Floor {
  mesh: Mesh
  slot: FloorLampSlot
  lengthM: number
  widthM: number
}

function floorsOf(scene: Scene): Floor[] {
  const floors: Floor[] = []
  scene.traverseVisible((o) => {
    const mesh = o as Mesh
    if (!mesh.isMesh || mesh.name !== 'Floor') return
    const slot = (mesh.material as Material).userData?.floorLamps as FloorLampSlot | undefined
    const box = mesh.geometry.boundingBox
    if (!slot || !box) return
    const lengthM = (box.max.x - FLOOR_UNDER_WALLS) * 2
    const widthM = (box.max.z - FLOOR_UNDER_WALLS) * 2
    if (lengthM > 0 && widthM > 0) floors.push({ mesh, slot, lengthM, widthM })
  })
  return floors
}

/** whether an object and everything above it is visible */
function shown(o: Object3D): boolean {
  for (let at: Object3D | null = o; at; at = at.parent) if (!at.visible) return false
  return true
}

/** a lamp: the hall's light fixtures glow through an emissive map (building.ts) */
function isLamp(mesh: Mesh): boolean {
  if (!mesh.isMesh || !mesh.geometry?.attributes['position']) return false
  const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Array<Material & { emissiveMap?: unknown }>
  return mats.some((mat) => mat?.emissiveMap)
}

/**
 * A number that changes when a floor or a lamp moves, appears or goes. A hidden lamp counts like a shown one:
 * the roof hides itself, and its lamps with it, when the camera looks down on the hall, and the floor's
 * reflections must not switch off with it.
 */
function sceneSignature(scene: Scene): number {
  let h = 0
  const mix = (n: number): void => {
    h = (Math.imul(h, 31) + Math.round(n * 1000)) | 0
  }
  scene.traverse((o) => {
    const mesh = o as Mesh
    if (!mesh.isMesh) return
    const e = o.matrixWorld.elements
    if (o.name === 'Floor') {
      if (!shown(o)) return
      mix(e[12]!); mix(e[14]!); mix(e[0]!)
      const box = mesh.geometry.boundingBox
      if (box) { mix(box.max.x); mix(box.max.z) }
    } else if (isLamp(mesh)) {
      mix(mesh.geometry.id); mix(e[0]!); mix(e[12]!); mix(e[13]!); mix(e[14]!)
      const inst = o as unknown as InstancedMesh
      if (inst.isInstancedMesh) { mix(inst.count); mix(inst.instanceMatrix.version) }
    }
  })
  return h
}

const _toFloor = new Matrix4()
const _m = new Matrix4()
const _inst = new Matrix4()

function drawLamps(scene: Scene, floor: Floor, stats: FloorLampStats, reuse: DataTexture | null): DataTexture {
  const cell = Math.max(CELL, Math.max(floor.lengthM, floor.widthM) / MAX_CELLS)
  const w = Math.max(2, Math.ceil(floor.lengthM / cell))
  const d = Math.max(2, Math.ceil(floor.widthM / cell))
  // world to the texture's frame: the floor's local frame, moved so the footprint's corner is the origin
  _toFloor.copy(floor.mesh.matrixWorld).invert()
  const ox = floor.lengthM / 2
  const oz = floor.widthM / 2

  const lampMap = new Float32Array(w * d)
  let heightSum = 0
  let samples = 0
  const splat = (gx: number, y: number, gz: number): void => {
    const i = Math.floor(gx)
    const j = Math.floor(gz)
    // the outermost cells stay dark, so a reflection that leaves the map fades out
    if (y < LAMP_MIN_HEIGHT || i < 1 || j < 1 || i >= w - 1 || j >= d - 1) return
    lampMap[j * w + i] = 1
    heightSum += y
    samples++
  }

  /** drop one mesh, placed by `m` (its geometry to the texture's frame), into the map, a sample every half cell */
  const rasterize = (geo: BufferGeometry, m: Matrix4): void => {
    const pos = geo.attributes['position']!
    const n = pos.count
    const grid = new Float32Array(n * 3)
    const e = m.elements
    for (let i = 0; i < n; i++) {
      const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i)
      grid[i * 3] = (e[0]! * x + e[4]! * y + e[8]! * z + e[12]! + ox) / cell
      grid[i * 3 + 1] = e[1]! * x + e[5]! * y + e[9]! * z + e[13]!
      grid[i * 3 + 2] = (e[2]! * x + e[6]! * y + e[10]! * z + e[14]! + oz) / cell
    }
    const index = geo.index?.array
    const tris = (index ? index.length : n) / 3
    for (let t = 0; t < tris; t++) {
      const a = (index ? index[t * 3]! : t * 3) * 3
      const b = (index ? index[t * 3 + 1]! : t * 3 + 1) * 3
      const c = (index ? index[t * 3 + 2]! : t * 3 + 2) * 3
      const ax = grid[a]!, ay = grid[a + 1]!, az = grid[a + 2]!
      const bx = grid[b]!, by = grid[b + 1]!, bz = grid[b + 2]!
      const cx = grid[c]!, cy = grid[c + 1]!, cz = grid[c + 2]!
      const span = Math.max(Math.abs(bx - ax), Math.abs(bz - az), Math.abs(cx - ax), Math.abs(cz - az), Math.abs(cx - bx), Math.abs(cz - bz))
      const steps = Math.min(256, Math.max(1, Math.ceil(span * 2)))
      for (let i = 0; i <= steps; i++) {
        const u = i / steps
        for (let j = 0; j <= steps - i; j++) {
          const v = j / steps
          const s = 1 - u - v
          splat(ax * s + bx * u + cx * v, ay * s + by * u + cy * v, az * s + bz * u + cz * v)
        }
      }
    }
  }

  // hidden lamps too (sceneSignature)
  scene.traverse((o) => {
    const mesh = o as Mesh
    if (!isLamp(mesh)) return
    const inst = o as unknown as InstancedMesh
    const count = inst.isInstancedMesh ? inst.count : 1
    for (let i = 0; i < count; i++) {
      _m.multiplyMatrices(_toFloor, mesh.matrixWorld)
      if (inst.isInstancedMesh) { inst.getMatrixAt(i, _inst); _m.multiply(_inst) }
      rasterize(mesh.geometry, _m)
    }
  })

  // soften: a 1-4-6-4-1 blur each way hides the cells' edges
  const blurred = new Float32Array(w * d)
  const pass = (src: Float32Array, dst: Float32Array, stepI: number, stepJ: number): void => {
    for (let j = 0; j < d; j++) {
      for (let i = 0; i < w; i++) {
        let sum = 0
        for (let t = -2; t <= 2; t++) {
          const si = Math.min(w - 1, Math.max(0, i + t * stepI))
          const sj = Math.min(d - 1, Math.max(0, j + t * stepJ))
          sum += src[sj * w + si]! * (t === 0 ? 6 : Math.abs(t) === 1 ? 4 : 1)
        }
        dst[j * w + i] = sum / 16
      }
    }
  }
  pass(lampMap, blurred, 1, 0)
  pass(blurred, lampMap, 0, 1)

  const same = reuse && reuse.image.width === w && reuse.image.height === d
  const data = same ? (reuse.image.data as Uint8Array) : new Uint8Array(w * d * 4)
  for (let k = 0; k < w * d; k++) {
    const byte = Math.round(Math.min(1, lampMap[k]!) * 255)
    data[k * 4] = byte
    data[k * 4 + 1] = byte
    data[k * 4 + 2] = byte
    data[k * 4 + 3] = 255
    if (lampMap[k]! > 0.5) stats.lampCells++
  }
  let tex = reuse
  if (!same || !tex) {
    retireTexture(reuse)
    tex = new DataTexture(data, w, d)
    tex.magFilter = LinearFilter
    // mip levels are how a lamp's reflection spreads with distance
    tex.minFilter = LinearMipmapLinearFilter
    tex.generateMipmaps = true
  }
  tex.needsUpdate = true
  const height = samples > 0 ? heightSum / samples : 0
  stats.lampHeight = height
  const frame = { turn: new Matrix3().setFromMatrix4(_toFloor), height, cell }
  floor.slot.set(tex, floor.lengthM, floor.widthM, frame)
  setFloorLamps({ tex, lengthM: floor.lengthM, widthM: floor.widthM, frame })
  // a render bundle keeps the bindings it recorded, so the floor is recorded again
  notifyBundleStructureChanged()
  return tex
}

/**
 * Keep the floors' lamp maps in step with the scene. Until the first map is drawn it looks four times a second
 * and draws as soon as a floor is there. After that it looks once a second, and draws again when a floor or a
 * lamp has changed and then held still for one look. Returns the stop function.
 */
export function watchFloorLamps(scene: Scene): () => void {
  const textures = new Map<Mesh, DataTexture>()
  let drawn: number | null = null
  let seen: number | null = null
  let tick = 0
  const timer = setInterval(() => {
    tick++
    // the quick looks stop after a while, for a scene that has no hall floor at all
    const first = textures.size === 0 && tick <= FAST_TICKS
    if (!first && tick % TICKS_PER_LOOK !== 0) return
    const sig = sceneSignature(scene)
    const settled = sig === seen
    seen = sig
    if (sig === drawn || (!first && !settled)) return
    drawn = sig
    const t0 = performance.now()
    const stats: FloorLampStats = { ms: 0, floors: 0, lampCells: 0, lampHeight: 0 }
    for (const floor of floorsOf(scene)) {
      stats.floors++
      textures.set(floor.mesh, drawLamps(scene, floor, stats, textures.get(floor.mesh) ?? null))
    }
    stats.ms = Math.round(performance.now() - t0)
    ;(globalThis as { __oipFloorLamps?: FloorLampStats }).__oipFloorLamps = stats
  }, TICK_MS)
  return () => {
    clearInterval(timer)
    setFloorLamps(null)
    for (const tex of textures.values()) retireTexture(tex)
  }
}
