import { Box3, CubeCamera, HalfFloatType, InstancedMesh, LinearMipmapLinearFilter, Matrix4, Mesh, Scene, Vector3 } from 'three'
import type { Color, Light, Material, Object3D, Texture } from 'three'
import { CubeRenderTarget } from 'three/webgpu'
import type { Renderer } from 'three/webgpu'
import { notifyBundleStructureChanged } from './bundleGroups'
import { FLOOR_UNDER_WALLS, buildingFloors } from './parts/building'
import type { FloorProbeSlot } from './parts/floorNodeMaterial'

/**
 * The building's shell for its floor to reflect: the walls, their columns and bracing, the doors and the roof,
 * drawn into a cube map from a point inside the building. The floor material mirrors its view ray, finds where
 * it leaves the building's box and reads the cube map there (floorNodeMaterial.ts).
 *
 * The screen-space reflections (viewport/floorReflection.ts) cannot do this. They mirror the lowest metres of
 * what is on screen, so a wall's reflection ended in a line across the floor, and they leave the walls out.
 * The cube map holds the whole shell whatever the camera sees. It is drawn again only when the shell changes.
 *
 * WebGPU only, like the screen-space reflections. Parts are not in it, and a part does not block it.
 */

/** the cube map's face size in pixels. Its mip levels are how the reflection is blurred. */
const SIZE = 256
const TICK_MS = 1000
/** the interior column grid stands inside the box, so the box would place it wrongly. It reflects as a part does. */
const NOT_SHELL = new Set(['InteriorColumns', 'InteriorColumnGuards'])

export interface FloorProbeStats {
  /** captures since the view started, and the last one's cost on this thread */
  captures: number
  ms: number
  meshes: number
}

interface Probe {
  target: CubeRenderTarget
  /** the shell's signature when the cube map was drawn */
  drawn: number | null
  /** the frame the slot was last handed: a rebuilt floor material starts without one */
  slot: FloorProbeSlot | null
  toFloor: Matrix4
  half: Vector3
  centre: Vector3
}

const slotOf = (floor: Mesh): FloorProbeSlot | undefined =>
  (floor.material as Material).userData?.['floorProbe'] as FloorProbeSlot | undefined

function isShell(o: Object3D, floor: Mesh): o is Mesh {
  const mesh = o as Mesh
  if (!mesh.isMesh || mesh === floor || NOT_SHELL.has(mesh.name)) return false
  const mats = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]) as Array<Material & { emissiveMap?: unknown }>
  // the lamps have their own reflection (floorLampMap.ts)
  return !mats.some((mat) => mat?.emissiveMap)
}

/** A number that changes when the shell would look different: its meshes, where they stand, their colour, and
 *  a texture or a lightmap arriving. The lights are read too, since the columns are lit live. */
function signature(scene: Scene, floor: Mesh, lights: readonly Light[]): number {
  let h = 0
  const mix = (n: number): void => {
    h = (Math.imul(h, 31) + Math.round(n * 1000)) | 0
  }
  const box = floor.geometry.boundingBox
  if (box) { mix(box.max.x); mix(box.max.z) }
  floor.parent?.traverse((o) => {
    if (!isShell(o, floor)) return
    const e = o.matrixWorld.elements
    mix(o.geometry.id); mix(e[0]!); mix(e[12]!); mix(e[13]!); mix(e[14]!)
    const inst = o as unknown as InstancedMesh
    if (inst.isInstancedMesh) { mix(inst.count); mix(inst.instanceMatrix.version) }
    for (const mat of (Array.isArray(o.material) ? o.material : [o.material]) as Array<Material & { color?: Color; map?: Texture | null; lightMap?: Texture | null; lightMapIntensity?: number }>) {
      mix(mat.id); mix(mat.version)
      if (mat.color) mix(mat.color.getHex() / 1000)
      if (mat.map) mix(mat.map.version)
      if (mat.lightMap) { mix(mat.lightMap.version); mix(mat.lightMapIntensity ?? 1) }
    }
  })
  for (const light of lights) { mix(light.intensity); mix(light.color.getHex() / 1000) }
  const bg = scene.background as Color | null
  if (bg?.isColor) mix(bg.getHex() / 1000)
  return h
}

const _box = new Box3()
const _m = new Matrix4()

/** Draw the shell of `floor`'s building into its cube map. False when there is no shell yet. */
function capture(renderer: Renderer, scene: Scene, floor: Mesh, probe: Probe, lights: readonly Light[], stats: FloorProbeStats): boolean {
  const building = floor.parent
  const footprint = floor.geometry.boundingBox
  if (!building || !footprint) return false

  // A copy of the shell in a scene of its own. The view's scene is not drawn from here, so its visibility (the
  // roof and the near walls hide themselves) and its render bundles are left alone.
  const shell = new Scene()
  shell.background = scene.background
  shell.environment = scene.environment
  probe.toFloor.copy(floor.matrixWorld).invert()
  let top = 0
  building.traverse((o) => {
    if (!isShell(o, floor)) return
    const inst = o as unknown as InstancedMesh
    let copy: Mesh
    if (inst.isInstancedMesh) {
      if (inst.count === 0) return
      const c = new InstancedMesh(o.geometry, o.material, 0)
      c.instanceMatrix = inst.instanceMatrix
      c.instanceColor = inst.instanceColor
      c.count = inst.count
      copy = c
      if (!inst.boundingBox) inst.computeBoundingBox()
      _box.copy(inst.boundingBox!)
    } else {
      copy = new Mesh(o.geometry, o.material)
      if (!o.geometry.boundingBox) o.geometry.computeBoundingBox()
      _box.copy(o.geometry.boundingBox!)
    }
    copy.frustumCulled = false
    copy.matrixAutoUpdate = false
    copy.matrix.copy(o.matrixWorld)
    shell.add(copy)
    top = Math.max(top, _box.applyMatrix4(_m.multiplyMatrices(probe.toFloor, o.matrixWorld)).max.y)
  })
  const meshes = shell.children.length
  if (meshes === 0 || top <= 0) return false
  for (const light of lights) {
    const copy = light.clone(false)
    copy.castShadow = false
    light.getWorldPosition(copy.position)
    const aim = (light as unknown as { target?: Object3D }).target
    const copyAim = (copy as unknown as { target?: Object3D }).target
    if (aim && copyAim) {
      aim.getWorldPosition(copyAim.position)
      shell.add(copyAim)
    }
    shell.add(copy)
  }

  probe.half.set(footprint.max.x - FLOOR_UNDER_WALLS, top, footprint.max.z - FLOOR_UNDER_WALLS)
  // from half way up, so the walls and the roof get a like share of the cube map
  probe.centre.set(0, top / 2, 0)
  const camera = new CubeCamera(0.1, 1000, probe.target)
  camera.position.copy(probe.centre).applyMatrix4(floor.matrixWorld)
  shell.add(camera)
  shell.updateMatrixWorld(true)
  const t0 = performance.now()
  camera.update(renderer as never, shell)
  stats.ms = Math.round(performance.now() - t0)
  stats.captures++
  stats.meshes = meshes
  return true
}

/**
 * Keep each building's cube map in step with its shell. It looks once a second, and draws when the shell has
 * changed and then held still for one look, so a building being resized is drawn once at the end. Returns the
 * stop function.
 */
export function watchFloorProbe(renderer: Renderer, scene: Scene): () => void {
  const probes = new Map<Mesh, Probe>()
  const seen = new Map<Mesh, number>()
  const stats: FloorProbeStats = { captures: 0, ms: 0, meshes: 0 }
  ;(globalThis as { __oipFloorProbe?: FloorProbeStats }).__oipFloorProbe = stats
  const drop = (floor: Mesh): void => {
    // disposed outright: the cube map is bound only through the floor's material, which is gone with the floor
    probes.get(floor)?.target.dispose()
    probes.delete(floor)
    seen.delete(floor)
  }
  const timer = setInterval(() => {
    const floors = buildingFloors()
    for (const floor of probes.keys()) if (!floors.has(floor)) drop(floor)
    if (floors.size === 0) return
    const lights: Light[] = []
    scene.traverse((o) => {
      if ((o as Light).isLight) lights.push(o as Light)
    })
    for (const floor of floors) {
      const slot = slotOf(floor)
      if (!slot) continue
      let probe = probes.get(floor)
      if (!probe) {
        const target = new CubeRenderTarget(SIZE, { type: HalfFloatType, generateMipmaps: true, minFilter: LinearMipmapLinearFilter })
        probe = { target, drawn: null, slot: null, toFloor: new Matrix4(), half: new Vector3(), centre: new Vector3() }
        probes.set(floor, probe)
      }
      const sig = signature(scene, floor, lights)
      const settled = seen.get(floor) === sig
      seen.set(floor, sig)
      let rebind = false
      if (sig !== probe.drawn && settled) {
        try {
          if (capture(renderer, scene, floor, probe, lights, stats)) {
            probe.drawn = sig
            rebind = true
          }
        } catch (e) {
          console.warn('the building was not drawn for its floor to reflect', e)
          probe.drawn = sig
        }
      }
      // a floor material built since (the floor was hidden and shown, or resized) is handed the map again
      if (probe.drawn !== null && (rebind || probe.slot !== slot) && probe.half.y > 0) {
        slot.set(probe.target.texture, probe.toFloor, probe.half, probe.centre)
        probe.slot = slot
        // a render bundle keeps the bindings it recorded, so the floor is recorded again
        notifyBundleStructureChanged()
      }
    }
  }, TICK_MS)
  return () => {
    clearInterval(timer)
    for (const floor of [...probes.keys()]) drop(floor)
  }
}
