import { interiorColumns, interiorColumnHeight, INTERIOR_COLUMN_SIZE } from '../../core/building/buildingColumns'
import { DOCK_OPENING_HEIGHT, dockOpenings, perimeterCells, wallRuleAt } from '../../core/building/buildingDocks'
import { apply, fromTRS, inverse, mul } from '../../core/geometry/affine'
import { partRootQuat } from '../../core/rig/partRoot'
import { qFromAxisAngle, type Vec3 } from '../../core/rig/rigPose'
import { defaultBuilding } from '../../core/scene/scene'
import { BUILDING_FULL_WALL_HEIGHT, BUILDING_HALF_WALL_HEIGHT, BUILDING_SECTION_SIZE as S, buildingEaveHeight,
  ROOF_HIDE_PITCH_DEG, type BuildingPart, type SceneJSON } from '../../core/types'
import { TRIM_END, TRIM_START, trimmedEnds } from './corners'
import { WALL_SIDES_NONE_HIDDEN, wallAutoHide, wallSidesDiffer, wantsWallAutoHide, type WallSide } from '../parts/wallAutoHide'
import type { Assets, SheetTile, Textures } from './assets'
import { TransformedBounds } from './bounds'
import { CUBE, VERTEX_WORDS, mesh, type Mesh } from './mesh'
import { rustPanelCoordinates, rustWarehouseColumns, rustWarehouseDockLeaf, rustWarehouseTileFit } from './sceneMeshKernel'
import { modelMeshes, type Model, type PlacedMesh } from './model'
import type { Target } from './piece'
import { FLOOR, FRONT, RECEIVE, SHELL, UNLIT, finish, floatWord, physical, volumeSurface, type Surface, type TextureRef } from './surface'
import type { Instance, SceneTable } from './table'

export const WALL_LIGHTMAP_RANGE = 4
const floorFinish = (surface: Surface, roughness = 0.35) =>
  physical({ ...surface, flags: FLOOR | FRONT | RECEIVE }, 0, roughness)
const wallSets: Record<string, string> = { Wall_01: 'Panel', Wall_02: 'Panel', Framing_01: 'Framing_01',
  Framing_02: 'Framing_02', Window_Glass: 'Framing_01', Roof_01: 'Roof_01', Mat_Fan: 'Fan_A' }
const dockSets: Record<string, string> = { DockDoor: 'DockDoor_Door', Container: 'Container', Interior: 'Interior', Chassis: 'Chassis' }
const sideOf = (yaw: number): WallSide => yaw === 0 ? 'nz' : yaw === Math.PI ? 'pz' : yaw > 0 ? 'nx' : 'px'
const sides: WallSide[] = ['nz', 'nx', 'pz', 'px']
const backdrop = defaultBuilding('__backdrop')
const yTurn = (yaw: number) => qFromAxisAngle([0, 1, 0], yaw)
const wallTexture = (name: string) => '/models/building/textures/BuildingPart_' + name + '_BaseColor.webp'
const dockTexture = (name: string) => '/models/dockDoor/textures/' + name + '_BaseColor.webp'
type Section = WallSide | 'floor' | 'roof' | 'column' | 'trailer'
const face = { nz: 1, nx: 2, pz: 3, px: 4, roof: 5 }
interface Tile { children: (PlacedMesh & { trimmed?: Mesh[] | null })[]; fit: number[] }
interface Placed { local: number[]; item: Instance<Target> }
interface Leaf {
  amount: number
  moving: { placed: Placed; base: number[]; part: string; mesh: number[] }[]
}

// The pressed courses are 1.5625 m high with a joint at 6 m. Tile only the colour
// coordinates. The separate light UVs keep shadows registered to each wall module.
function panelCoordinates(p: PlacedMesh): PlacedMesh {
  if (wallSets[p.material.name] !== 'Panel') return p
  const trim = p.material.name === 'Wall_01' ? 0.185 : 0.25
  const vertices = rustPanelCoordinates(p.mesh.vertices, p.model, trim)
  return { ...p, mesh: { ...p.mesh, vertices } }
}

function analyze(model: Model, wall: boolean): Tile {
  const children = modelMeshes(model).map(panelCoordinates)
  const bounds = new TransformedBounds()
  for (const c of children) bounds.add(c.model, c.mesh)
  const box = bounds.finish()
  const { width, anchor, fit } = rustWarehouseTileFit(box.min, box.max, S, BUILDING_HALF_WALL_HEIGHT)
  const pieces = wall ? children.map(p => /^Framing/.test(p.material.name)
    ? { ...p, trimmed: trimmedEnds(p.mesh, p.model, anchor[0], anchor[0] + width) } : p) : children
  return { children: pieces, fit }
}

function floor(l: number, w: number) {
  const x = l * S / 2 + 0.25, z = w * S / 2 + 0.25, e = 0.25 / S
  return mesh({
    positions: [x, 0, z, x, 0, -z, -x, 0, z, -x, 0, -z],
    uvs: [-w - e, l + e, e, l + e, -w - e, -e, e, -e],
    indices: [0, 1, 3, 0, 3, 2],
  })
}

const tileFiles = [
  'building/Wall_A', 'building/Wall_B', 'building/Wall_C', 'building/Wall_D',
  'building/Roof_A', 'building/Roof_B', 'building/Roof_A_Wall',
  'building/Dock_Wall_A', 'building/Dock_Wall_B', 'building/Personnel_Door',
]

async function modules(assets: Assets) {
  const tiles = new Map<string, Tile>()
  await Promise.all(tileFiles.map(async path => {
    const name = path.slice('building/'.length)
    tiles.set(name, analyze(await assets.model('/models/' + path + '.glb'), name.startsWith('Wall_')))
  }))
  const roof = tiles.get('Roof_A')!
  const bandMats = new Set(tiles.get('Wall_C')!.children.map(c => c.material.name))
  roof.children = roof.children.filter(c => !bandMats.has(c.material.name))
  tiles.get('Roof_A_Wall')!.fit = roof.fit
  tiles.get('Personnel_Door')!.fit = tiles.get('Wall_D')!.fit
  return tiles
}

/** Perimeter cells are the same cells used for collision and the wall-rule editor. */
export class Warehouse {
  private rows = new Map<Section, Placed[]>()
  private leaves = new Map<string, Leaf>()
  private signature = ''
  private source?: Promise<Map<string, Tile>>
  private tiles?: Map<string, Tile>
  private dockModels = new Map<string, PlacedMesh[]>()
  private retained = new Set<TextureRef>()
  private generation = 0
  private root = fromTRS()
  private local = fromTRS()
  private sides = WALL_SIDES_NONE_HIDDEN
  private roofHidden = false
  private hidden = false
  private part: BuildingPart = backdrop
  private target: Target = {}
  private open = new Set<string>()
  private pending?: Promise<void>

  constructor(private table: SceneTable<Target>, private assets: Assets, private textures: Textures, private wake: () => void) {}

  get building() { return this.part }
  get loading() { return this.pending }
  *instances() { for (const group of this.rows.values()) for (const { item } of group) yield item }

  /** A player can cut away the near walls without the project or its assets. */
  get cutaway() {
    const { lengthSections, widthSections, heightSections } = this.part.params
    const sections = []
    for (const [side, group] of this.rows) {
      if (side !== 'floor' && side !== 'column' && side !== 'trailer') sections.push({ side, slots: group.map(p => p.item) })
    }
    return { local: this.local.slice(), hx: lengthSections * S / 2, hz: widthSections * S / 2,
      eave: buildingEaveHeight(heightSections), sections }
  }

  private map(url: string, selection?: SheetTile) {
    const layer = this.textures.map(url, selection)
    // Keep warehouse textures alive across scene swaps so returning to a resident building draws without re-fetching.
    if (typeof layer === 'object') this.retained.add(layer)
    return layer
  }

  private visible(group: Section, cutaway = true) {
    if (this.hidden) return false
    const p = this.part.params
    if (group === 'floor') return p.floorVisible
    if (group === 'column') return true
    if (group === 'roof') return p.roofVisible && (!cutaway || !this.roofHidden)
    return p.wallsVisible && (!cutaway || group === 'trailer' || !this.sides[group])
  }

  private add(section: Section, mesh: Mesh, local: number[], surface: Surface, target = this.target, fixed = true) {
    if (fixed && section !== 'floor' && section !== 'column' && section !== 'trailer' && surface !== volumeSurface) {
      surface = { ...surface, flags: surface.flags | SHELL | (face[section] << 10) }
    }
    const item = this.table.add(target, mesh, surface, mul(this.root, local), this.visible(section))
    if (!item.visible && (surface.flags & SHELL) && this.visible(section, false)) item.reflectedOnly = true
    let group = this.rows.get(section)
    if (!group) this.rows.set(section, group = [])
    const placed = { item, local }
    group.push(placed)
    return placed
  }

  private show() {
    for (const [key, group] of this.rows) {
      const visible = this.visible(key)
      const reflect = !visible && this.visible(key, false)
      for (const { item } of group) this.table.show(item, visible, reflect && !!(item.surface.flags & SHELL))
    }
  }

  private clear() {
    for (const group of this.rows.values()) for (const { item } of group) this.table.remove(item)
    this.rows.clear()
    this.leaves.clear()
  }

  sync(scene: SceneJSON, hidden: Set<string>) {
    const next = scene.parts.find((p): p is BuildingPart => p.type === 'building') ?? backdrop
    if (this.signature && this.part === next && this.hidden === hidden.has(next.id)) return
    const previous = this.part
    const wasHidden = this.hidden
    const priorRoot = this.root
    this.part = next
    this.hidden = hidden.has(next.id)
    this.target = { building: true, partId: next === backdrop ? undefined : next.id }
    this.root = fromTRS(next.position, partRootQuat(next))
    this.local = inverse(this.root)!
    const { lengthSections: l, widthSections: w, heightSections: h, rules, columnSpacing, openDoors, floorRoughness } = next.params
    this.open = new Set(openDoors ?? [])
    const key = JSON.stringify([next.id, l, w, h, rules, columnSpacing, Math.round(next.rotationY * 2 / Math.PI)])
    if (key === this.signature) {
      if (this.root.some((value, i) => value !== priorRoot[i])) {
        for (const group of this.rows.values()) for (const { item, local } of group) this.table.move(item, mul(this.root, local))
      }
      if (floorRoughness !== previous.params.floorRoughness) {
        const slab = this.rows.get('floor')![0]!.item
        this.table.paint(slab, floorFinish(slab.surface, floorRoughness))
      }
      if (this.hidden !== wasHidden || previous.params.floorVisible !== next.params.floorVisible ||
        previous.params.wallsVisible !== next.params.wallsVisible || previous.params.roofVisible !== next.params.roofVisible) {
        this.show()
      }
      return
    }
    this.signature = key
    this.clear()
    const generation = ++this.generation
    const slab = floorFinish(finish(0xe1e4ea, 0, 1, this.map(wallTexture('Floor_A'))), floorRoughness)
    slab.light = floatWord(interiorColumnHeight(next))
    slab.lightMap = this.map(wallTexture('FloorMacro'))
    this.add('floor', floor(l, w), fromTRS(), slab)
    this.columns(next)
    const hasDocks = !!rules?.some(rule => rule.wall === 'dock_door')
    if (this.tiles) {
      this.layout(this.tiles, l, w, h)
      if (!hasDocks) {
        this.pending = undefined
        return
      }
      const openings = this.dockOpeningsFor(next)
      const door = this.dockModels.get('dockDoor/DockDoor')
      const leveler = this.dockModels.get('dockDoor/AutoLeveler')
      const needsTrailer = openings.some(o => o.trailer)
      const trailer = needsTrailer ? this.dockModels.get('dockDoor/ContainerTrailer') : []
      if (!openings.length || (door && leveler && trailer)) {
        if (openings.length) this.placeDocks(openings, door!, leveler!, trailer!)
        this.pending = undefined
        return
      }
      const docks = this.docks(next, generation, Promise.resolve())
      this.pending = docks.catch(error => {
        if (!this.assets.signal.aborted) console.warn('Warehouse model load failed', error)
      }).finally(() => {
        if (this.generation !== generation) return
        this.pending = undefined
        this.wake()
      })
      return
    }
    this.source ??= modules(this.assets).then(tiles => (this.tiles = tiles))
    const layout = this.source.then(tiles => {
      if (this.generation === generation) this.layout(tiles, l, w, h)
    })
    const docks = hasDocks ? this.docks(next, generation, layout) : layout
    this.pending = docks.catch(error => {
      if (!this.assets.signal.aborted) console.warn('Warehouse model load failed', error)
    }).finally(() => {
      if (this.generation !== generation) return
      this.pending = undefined
      this.wake()
    })
  }

  private columns(part: BuildingPart) {
    const height = interiorColumnHeight(part)
    const size = INTERIOR_COLUMN_SIZE
    const steel = physical(finish(0xaab6c1), 0.48, 0.43), guard = physical(finish(0xffbd1a), 0, 0.34)
    const mats = rustWarehouseColumns(interiorColumns(part), height, size)
    for (let i = 0; i < mats.length; i += 64) {
      this.add('column', CUBE, Array.from(mats.subarray(i, i + 16)), steel)
      this.add('column', CUBE, Array.from(mats.subarray(i + 16, i + 32)), steel)
      this.add('column', CUBE, Array.from(mats.subarray(i + 32, i + 48)), steel)
      this.add('column', CUBE, Array.from(mats.subarray(i + 48, i + 64)), guard)
    }
  }

  private material(part: PlacedMesh, side?: WallSide, dock?: string) {
    const { material: m } = part
    const wall = wallSets[m.name], outside = dock ?? dockSets[m.name]
    const glass = m.name === 'Window_Glass' || m.name === 'Door_Glass'
    const light = m.name === 'Mat_Light' || m.name.startsWith('Exit_')
    const layer = m.name === 'Mat_Light' ? this.map('/models/building/textures/BuildingPart_Light_A_Emissive.webp')
      : outside ? this.map(dockTexture(outside)) : wall ? this.map(wallTexture(wall)) : 0
    const flags = (m.doubleSided ? 0 : FRONT) | (light ? UNLIT : RECEIVE)
    const paint = finish(glass && wall ? [12, 12, 12] : layer ? 0xffffff : m.color, flags, glass ? 0.4 : m.alpha, layer)
    if (dock === 'DockDoor_Door') return physical(paint, 0.06, 0.39)
    if (side && !light && !glass) {
      const turns = Math.round(this.part.rotationY * 2 / Math.PI)
      const lit = sides[(sides.indexOf(side) + turns % 4 + 4) % 4]!
      // Every vertex in this primitive addresses the same tile. The repeat
      // sampler uses the fractional UVs within that layer, including on trimmed ends.
      const { vertices, indices } = part.mesh
      const uv = indices[0]! * VERTEX_WORDS + 8
      paint.lightMap = this.map('/models/building/lightmaps/walls-' + lit + '.webp',
        { column: Math.floor(vertices[uv]!), row: Math.floor(vertices[uv + 1]!) })
      paint.light = floatWord(WALL_LIGHTMAP_RANGE * (1 - (wall ? 0.15 : m.metalness)))
    }
    return paint
  }

  private layout(tiles: Map<string, Tile>, l: number, w: number, h: number) {
    const eave = buildingEaveHeight(h)
    const place = (name: string, x: number, y: number, z: number, yaw: number, trim = 0, roof = false) => {
      const tile = tiles.get(name)!
      const frame = mul(fromTRS([x, y, z], yTurn(yaw)), tile.fit)
      const side = sideOf(yaw)
      for (const p of tile.children) {
        const shape = p.trimmed?.[trim] ?? p.mesh
        if (shape.indices.length === 0) continue
        const paint = this.material(p, roof ? undefined : side)
        this.add(roof ? 'roof' : side, shape, mul(frame, p.model), paint,
          roof ? { ...this.target, ignorePick: true } : this.target)
      }
    }
    const cells = perimeterCells(l, w)
    for (const { x, z, yaw, idx } of cells) {
      const gable = idx >= 2 * l
      const j = gable ? (idx - 2 * l) % w : -1
      const left = sideOf(yaw) === 'nx'
      const trim = (j === 0 ? left ? TRIM_END : TRIM_START : 0) |
        (j === w - 1 ? left ? TRIM_START : TRIM_END : 0)
      const rule = wallRuleAt(this.part.params.rules ?? [], idx, cells.length)
      for (let layer = 0; layer < h; layer++) {
        let variant = rule?.wall ?? 'D'
        if (variant === 'dock_door') {
          if (!layer) {
            place(rule!.doorCount === 2 ? 'Dock_Wall_B' : 'Dock_Wall_A', x, 0, z, yaw)
            continue
          }
          variant = 'A'
        } else if (variant === 'personnel_door') {
          if (!layer) place('Personnel_Door', x, 0, z, yaw)
          variant = 'D'
        }
        place('Wall_' + variant, x, layer * BUILDING_FULL_WALL_HEIGHT, z, yaw, trim)
      }
      if (gable) place('Wall_C', x, eave, z, yaw, trim)
      else {
        place('Roof_A_Wall', x, eave, z, yaw)
        place('Roof_A', x, eave, z, yaw, 0, true)
      }
    }
    for (let x = 0; x < l; x++) for (let z = 1; z < w - 1; z++) place('Roof_B', (x - l / 2) * S, eave, (z - w / 2) * S, 0, 0, true)
  }

  private dockOpeningsFor(part: BuildingPart) {
    const { lengthSections, widthSections, rules } = part.params
    const perimeter = 2 * (lengthSections + widthSections)
    return dockOpenings(part).map(o => ({
      ...o, trailer: wallRuleAt(rules ?? [], Number(o.key.split(':')[0]), perimeter)?.trailer,
    }))
  }

  private async docks(part: BuildingPart, generation: number, layout: Promise<void>) {
    const openings = this.dockOpeningsFor(part)
    if (!openings.length) return layout
    // Load in parallel with the walls, then place all pieces in a stable order.
    const load = async (name: string) => {
      const cached = this.dockModels.get(name)
      if (cached) return cached
      const meshes = modelMeshes(await this.assets.model('/models/' + name + '.glb'))
      this.dockModels.set(name, meshes)
      return meshes
    }
    const models = Promise.all([load('dockDoor/DockDoor'), load('dockDoor/AutoLeveler'),
      openings.some(o => o.trailer) ? load('dockDoor/ContainerTrailer') : []] as const)
    const [result, walls] = await Promise.allSettled([models, layout])
    if (generation !== this.generation) return
    if (walls.status === 'rejected') throw walls.reason
    if (result.status === 'rejected') throw result.reason
    const [door, leveler, trailer] = result.value
    this.placeDocks(openings, door, leveler, trailer)
  }

  private placeDocks(openings: ReturnType<Warehouse['dockOpeningsFor']>, door: PlacedMesh[], leveler: PlacedMesh[], trailer: PlacedMesh[]) {
    for (const { key, x, z, yaw, trailer: parked } of openings) {
      const base = fromTRS([x, 0, z], yTurn(yaw))
      const side = sideOf(yaw)
      const leaf: Leaf = { amount: this.open.has(key) ? 1 : 0, moving: [] }
      this.leaves.set(key, leaf)
      for (const p of [...door.filter(p => p.name === 'Door'), ...leveler]) {
        const paint = this.material(p, undefined, p.name === 'Door' ? 'DockDoor_Door' : 'AutoLeveler')
        if (p.name === 'Bollard') {
          // Bollards stand 25 cm inside the wall; mirror them as equipment to avoid flat-wall parallax.
          for (const dx of [-1.75, 1.75]) this.add(side, p.mesh, mul(mul(base, fromTRS([dx, 0, 0.25])), p.model), paint, this.target, false)
          continue
        }
        const leafTarget = p.name === 'Door' ? { ...this.target, node: key } : this.target
        const local = mul(base, p.model)
        // Keep Use reachable in the opening after the door rises.
        if (p.name === 'Door' && this.target.partId) this.add(side, p.mesh, local, volumeSurface, { ...leafTarget, volume: 'interact' })
        // Moving hardware shares the reflected machine pass. The wall stays cached while the door lifts.
        const moving = p.name === 'Door' || p.name.startsWith('Lift_')
        const placed = this.add(side, p.mesh, local, paint, leafTarget, !moving)
        if (moving) leaf.moving.push({ placed, base, part: p.name, mesh: p.model })
      }
      this.setAmount(leaf)
      if (parked) {
        const local = mul(base, fromTRS([0, -1.62, -6.16], yTurn(Math.PI)))
        for (const p of trailer) this.add('trailer', p.mesh, mul(local, p.model), this.material(p))
      }
    }
  }

  private setAmount(leaf: Leaf) {
    for (const { placed, base, mesh, part } of leaf.moving) {
      const kind: 0 | 1 | 2 = part === 'Door' ? 0 : part === 'Lift_Main' ? 1 : 2
      placed.local = rustWarehouseDockLeaf(base, mesh, leaf.amount, DOCK_OPENING_HEIGHT, kind)
      this.table.move(placed.item, mul(this.root, placed.local))
    }
  }

  update(eye: Vec3, direction: Vec3, ortho: boolean, dt: number, walking = false) {
    const p = this.part.params
    const [x, y, z] = apply(this.local, eye)
    const roof = y > buildingEaveHeight(p.heightSections) && (ortho || -direction[1] >= Math.sin(ROOF_HIDE_PITCH_DEG * Math.PI / 180))
    const sides = walking || !wantsWallAutoHide() ? WALL_SIDES_NONE_HIDDEN : wallAutoHide(x, z, p.lengthSections * S / 2, p.widthSections * S / 2, Object.values(this.sides).some(Boolean), ortho)
    if (roof !== this.roofHidden || wallSidesDiffer(this.sides, sides)) {
      this.sides = sides
      this.roofHidden = roof
      this.show()
    }
    for (const [key, leaf] of this.leaves) {
      const goal = this.open.has(key) ? 1 : 0
      if (leaf.amount === goal) continue
      leaf.amount += Math.sign(goal - leaf.amount) * Math.min(Math.abs(goal - leaf.amount), 1.3 * dt)
      this.setAmount(leaf)
      this.wake()
    }
  }

  dispose() {
    this.generation++
    this.clear()
    this.retained.clear()
  }
}
