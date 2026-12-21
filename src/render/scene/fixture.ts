// Exercise the same scene compiler and instance rows as the editor in a headless test.
import { fromTRS, mul } from '../../core/geometry/affine'
import { buildAuthoredCargoFrame, type BoxFrame } from '../../core/frame'
import { PACKAGE_FORMAT, type RigGeometry, type PartPackage } from '../../core/parts/partPackage'
import { registerPackage } from '../../core/parts/partRegistry'
import { emptyScene } from '../../core/scene/scene'
import type { PartInstance, SdkPart } from '../../core/types'
import { Assets, assetUrl, type Textures } from './assets'
import { Factory } from './factory'
import { fabricTime } from './fabric'
import { VERTEX_WORDS } from './mesh'
import { writeSurface } from './packet'
import { TILED, TRIPLANAR, WORLD, type Surface } from './surface'
import type { Target } from './piece'
import { OPENING_ROWS, SceneTable, type ScenePort } from './table'

/** Read the strip offset from the four words sent to the vertex shader. */
export function fabricPhase(surface: Surface, seconds: number) {
  const words = new Uint32Array(4)
  writeSurface(words, 0, surface)
  const lo = words[3]! & 0xffff
  const exp = (lo >>> 10) & 31
  const mag = (lo & 1023) + (exp ? 1024 : 0)
  const base = (lo & 32768 ? -mag : mag) * 2 ** (Math.max(1, exp) - 25)
  const animated = (words[2]! & (WORLD | TRIPLANAR | TILED)) === (WORLD | TILED)
  const rate = animated ? (words[0]! >> 8) / 65536 : 0
  return base + Math.fround(rate * Math.fround(fabricTime(seconds)))
}

export function cargoFrame(count: number): BoxFrame {
  const quats = new Float32Array(count * 4)
  for (let i = 0; i < count; i++) quats[4 * i + 3] = 1
  return {
    count, ids: Uint32Array.from({ length: count }, (_, i) => i + 1),
    positions: new Float32Array(count * 3), quats, colors: new Float32Array(count * 3),
    halfExtents: new Float32Array(count * 3).fill(0.25), kinds: new Uint8Array(count),
    partIds: Array(count).fill(null), simTime: 0,
  }
}

export function partOf(packageId: string, params: SdkPart['params'] = {}, id = 'a'): SdkPart {
  return { type: 'part', packageId, params, id, position: [0, 0, 0], rotationY: 0 }
}

export function testFactory(assets = new Assets()) {
  const table = new SceneTable<Target>(1, true)
  table.opening()
  const layers = new Map<string, number>()
  const index = (url: string) => {
    if (!layers.has(url)) layers.set(url, layers.size + 1)
    return layers.get(url)!
  }
  const textures: Textures = { map: source => index(assetUrl(source)), pattern: p => index(JSON.stringify(p)), embedded: index }
  const factory = new Factory(table, assets, textures, () => {})
  const sync = (...parts: PartInstance[]) => factory.sync({ ...emptyScene(), parts })
  const machine = (id = 'a') => factory.machines.get(id)!
  const advance = (dt: number, fields: Partial<BoxFrame> = {}) => factory.apply({
    ...buildAuthoredCargoFrame([]), ...fields, simTime: (factory.frame?.simTime ?? 0) + dt,
  })
  return { layers, table, factory, sync, advance, machine, dispose: () => factory.dispose() }
}

export function mount(pkg: PartPackage, params?: SdkPart['params'], assets?: Assets) {
  registerPackage(pkg)
  const test = testFactory(assets)
  const part = partOf(pkg.id, params)
  test.sync(part)
  return { ...test, part, model: test.machine() }
}

export function rigPackage(geometry: RigGeometry, params: PartPackage['params'] = {}): PartPackage {
  return { format: PACKAGE_FORMAT, id: 'test.rig', name: 'Machine', behavior: 'export default {}', params, geometry }
}

/** Independent expansion of the link bindings for tests that compare final draw rows. */
export class LinkMirror {
  private groups: { row: number; local: number[] }[][] = []
  bind(ends: Uint32Array, slots: Uint32Array, local: Float64Array) {
    let at = 0
    this.groups = Array.from(ends, end => {
      const entries = []
      while (at < end) {
        entries.push({ row: slots[at]!, local: [...local.subarray(16 * at, 16 * at + 16)] })
        at++
      }
      return entries
    })
    if (at !== slots.length || local.length !== 16 * at) throw Error('Mismatched attachments')
  }
  expand(rows: Uint32Array, values: Float64Array, visual: Float64Array) {
    const n = rows.length || this.groups.length
    if (values.length !== n * 7) throw Error('Mismatched transforms')
    const writes = []
    let at = 0
    for (let i = 0; i < n; i++) {
      const o = i * 7
      let scale = 1, shrink = 0, anchor = 0
      if (visual[at] === i) {
        scale = visual[at + 1]!
        shrink = visual[at + 2]!
        anchor = visual[at + 3]!
        at += 4
      }
      const world = fromTRS([values[o]!, values[o + 1]!, values[o + 2]!],
        [values[o + 3]!, values[o + 4]!, values[o + 5]!, values[o + 6]!], [scale, scale, scale])
      const base = shrink ? mul(world, fromTRS([0, anchor * shrink, 0], undefined, [1, 1 - shrink, 1])) : world
      for (const { row, local } of this.groups[rows[i] ?? i]!) writes.push({ row, model: mul(base, local).map(Math.fround) })
    }
    if (at !== visual.length) throw Error('Mismatched link adjustments')
    return writes.sort((a,b) => a.row - b.row)
  }
}

/** Read live runs and full capture rows independently of the writer. */
export function publishedRows(bytes: Uint8Array, visit: (pose: number[], material: number[]) => void) {
  const u = new Uint32Array(bytes.buffer, bytes.byteOffset, bytes.byteLength / 4)
  const f = new Float32Array(bytes.buffer, bytes.byteOffset, u.length)
  const n = u[4]!
  let at = (u[7]! & 1 ? 48 : 32) + VERTEX_WORDS * u[1]! + u[2]! + 8 * u[3]!
  if (!(u[7]! & 16)) {
    const materials = at + n * 20
    for (let i = 0; i < n; i++) visit([...f.subarray(at + 20 * i, at + 20 * (i + 1))],
      [...u.subarray(materials + 4 * i, materials + 4 * (i + 1))])
    return
  }
  const recent: { pose: number[], material: number[] }[] = []
  for (let row = 0; row < n;) {
    const run = u[at++]!, count = run & 0xffffff, pattern = run >>> 24
    if (!count || row + count > n) throw Error('Invalid placement run')
    if (pattern && pattern !== 128) {
      for (let i = 0; i < count; i++, row++) {
        const entry = recent[(row - pattern) & 31]!
        const pose = entry.pose.slice()
        for (let j = 12; j < 15; j++) pose[j] = f[at++]!
        recent[row & 31] = entry
        visit(pose, entry.material.slice())
      }
      continue
    }
    const surface = [...u.subarray(at, at + 4)]
    at += 4
    const pose = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0]
    const visible = pattern === 0
    if (visible) {
      for (let i = 16; i < 20; i++) pose[i] = f[at++]!
      for (let i = 0; i < 12; i++) if (i % 4 !== 3) pose[i] = f[at++]!
    }
    const entry = { pose, material: surface }
    for (let i = 0; i < count; i++) {
      recent[(row + i) & 31] = entry
      if (visible) for (let j = 12; j < 15; j++) pose[j] = f[at++]!
      visit(pose.slice(), surface.slice())
    }
    row += count
  }
  if (at + u[6]! !== u.length) throw Error('Incorrect placement payload length')
}

export function recordPort() {
  const links = new LinkMirror()
  const opacity = new Array<number>(OPENING_ROWS).fill(0)
  const events: unknown[] = []
  const port: ScenePort = {
    geometry(bytes, clear) {
      const words = new Uint32Array(bytes.buffer)
      if (clear) opacity.length = 0
      publishedRows(bytes, pose => opacity.push(pose[19]!))
      events.push([clear ? 'clear' : 'append', ...words.slice(1, 5)])
    },
    shells(draws) { for (const draw of draws) events.push(['vertices', draw]) },
    deform(draw) { events.push(['vertices', draw]) },
    grow(rows) {
      for (let i = rows.length - 2; i >= 0; i -= 2) opacity.splice(rows[i]! + 1, 0, ...Array(rows[i+1]!).fill(0) as number[])
      events.push(['grow', ...rows])
    },
    update(rows, poses) {
      rows.forEach((row, i) => { opacity[row] = poses[i * 20 + 19]! })
      events.push(['pose', [...rows], poses[12], poses[19]])
    },
    link_poses(rows, values, visual) {
      const entries = links.expand(rows, values, visual)
      const first = entries[0]!
      events.push(['pose', entries.map(e => e.row), first.model[12], opacity[first.row]])
    },
    bind_motion(machine, ends, slots, local) {
      if (machine) links.bind(ends, slots, local)
      else events.push(['bind', [...ends], [...slots], [...local]])
    },
    body_poses(rows, positions, rotations) { events.push(['motion', [...rows], [...positions], [...rotations]]) },
    materials(rows) { events.push(['paint', ...rows]) },
    rollers(words) { events.push(['rollers', ...words]) },
    fabric(rows, values) { events.push(['scroll', ...rows, ...values]) },
  }
  return { events, port }
}
