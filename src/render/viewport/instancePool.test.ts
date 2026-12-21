import { describe, expect, it } from 'vitest'
import { column, fromTRS } from '../../core/geometry/affine'
import type { RigGeometry } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { LinkMirror, mount, publishedRows, rigPackage } from '../scene/fixture'
import { CUBE } from '../scene/mesh'
import type { Target } from '../scene/piece'
import { Selection } from '../scene/selection'
import { BLEND, CAST, finish, FRONT, GLOW, physical, QUERY_ONLY, RECEIVE, rgb, UNLIT } from '../scene/surface'
import { rowOf, SceneTable, type ScenePort } from '../scene/table'
import { Warehouse } from '../scene/warehouse'

// Read the same packets as the native renderer. A slot in the host can look
// right while its last published pose or material belongs to an earlier owner.
class Published implements ScenePort {
  poses: number[][] = []
  paints: number[][] = []
  moved: number[] = []
  painted: number[] = []
  uploads = 0
  draws = 0

  geometry(bytes: Uint8Array, clear: boolean) {
    const u = new Uint32Array(bytes.buffer)
    expect(u[0]).toBe(0x3252494f)
    this.uploads++
    if (clear) {
      this.poses = []
      this.paints = []
      this.draws = 0
    }
    this.draws += u[3]!
    publishedRows(bytes, (pose, material) => {
      this.poses.push(pose)
      this.paints.push(material)
    })
  }

  grow(pairs: Uint32Array) {
    for (let i = pairs.length - 2; i >= 0; i -= 2) {
      const row = pairs[i]!, n = pairs[i + 1]!
      this.poses.splice(row + 1, 0, ...Array.from({ length: n }, () => Array(20).fill(0) as number[]))
      this.paints.splice(row + 1, 0, ...Array.from({ length: n }, () => this.paints[row]!.slice()))
    }
  }

  update(rows: Uint32Array, values: Float32Array) {
    this.moved.push(...rows)
    rows.forEach((row, i) => { this.poses[row] = [...values.subarray(i * 20, i * 20 + 20)] })
  }

  materials(rows: Uint32Array, values: Uint32Array) {
    this.painted.push(...rows)
    rows.forEach((row, i) => { this.paints[row] = [...values.subarray(i * 4, i * 4 + 4)] })
  }

  links = new LinkMirror()
  bind_motion(links: boolean, ends: Uint32Array, slots: Uint32Array, local: Float64Array) {
    expect(links).toBe(true)
    this.links.bind(ends, slots, local)
  }
  link_poses(rows: Uint32Array, values: Float64Array, visual: Float64Array) {
    for (const { row, model } of this.links.expand(rows, values, visual)) {
      this.poses[row] = [...model, ...this.poses[row]!.slice(16)]
      this.moved.push(row)
    }
  }
  body_poses() { throw Error('Unexpected motion in static instance pool') }
  rollers() {}
  fabric(rows: Uint32Array, offsets: Uint32Array) {
    rows.forEach((row, i) => { this.paints[row]![3] = offsets[i]! })
  }

  shells() { throw Error('Shared mesh was deformed') }
  deform() { throw Error('Shared mesh was rewritten') }

  check<T>(table: SceneTable<T>) {
    expect(table.audit()).toBeUndefined()
    expect(this.draws).toBe(table.stats.draws)
    expect(this.poses.length).toBe(table.stats.reserved)
    let n = 0
    for (let i = 0; i < this.poses.length; i++) {
      const s = table.instance(i)
      if (!s) {
        expect(this.poses[i]![19]).toBe(0)
        continue
      }
      n++
      expect(rowOf(s)).toBe(i)
      const color = s.visible ? s.color : [0, 0, 0, 0]
      expect(this.poses[i]).toEqual([...s.model, ...color].map(Math.fround))
      const m = s.surface
      const maps = Number(m.map) | Number(m.normalMap) << 8 | Number(m.ormMap) << 16 | Number(m.emissionMap) << 24
      expect(this.paints[i]).toEqual([maps >>> 0, m.lightMap, m.flags >>> 0, m.light])
    }
    expect(n).toBe(table.stats.instances)
  }

  flush<T>(table: SceneTable<T>) {
    this.moved.length = this.painted.length = 0
    table.flush(this)
    this.check(table)
  }
}

function twinMachines() {
  const box = { kind: 'box', size: [1, 2, 3] }
  const f = mount(rigPackage({
    kind: 'rig', bounds: { length: 1, width: 1, bottom: 0, top: 2 },
    links: [
      { name: 'stand', offset: [0, 0, 0], shape: box, colorParam: 'paint', finish: 'frame' },
      { name: 'end', parent: 'stand', offset: [0, 2, 0], shape: box, colorParam: 'paint', finish: 'frame' },
    ],
    joints: [{ name: 'slide', link: 'end', axis: [1, 0, 0], type: 'prismatic', min: 0, max: 1 }],
  } as RigGeometry, { paint: { type: 'color', default: '#112233' } }), { paint: '#112233' })
  const a = f.part
  const b: SdkPart = { ...a, id: 'b', position: [5, 0, 0] }
  f.sync(a, b)
  const t = f.table
  const gpu = new Published()
  // Opening geometry is installed by the host before the first scene load.
  gpu.geometry(new SceneTable<Target>(1, true).opening(), true)
  gpu.flush(t)
  const { assets, textures } = f.factory.templates
  const hall = new Warehouse(t, assets, textures, () => {})
  const selection = new Selection(f.factory, hall, t)
  const highlight = (ids: string[]) => {
    selection.choose(ids)
    const rows: number[] = []
    selection.flush({ highlight(pairs) { for (let i = 0; i < pairs.length; i += 2) rows.push(pairs[i]!) } })
    return rows
  }
  const slots = (id: string) => f.machine(id).slots.map(s => s.slot)
  const rows = (id: string) => slots(id).map(rowOf).sort((x, y) => x - y)
  return { ...f, t, gpu, a, b, slots, rows, highlight }
}

describe('shared machine draws', () => {
  it('keeps one row for each owner, including moving links and sole survivors', () => {
    const f = twinMachines()
    const first = f.slots('a')[0]!
    const all = [...f.t.visible()]
    expect(all).toHaveLength(4)
    expect(new Set(all.map(s => s.batch)).size).toBe(1)
    expect(new Set(all.map(s => s.owner.partId))).toEqual(new Set(['a', 'b']))
    expect(f.rows('a')).not.toEqual(f.rows('b'))
    f.sync(f.a)
    f.gpu.flush(f.t)
    expect([...f.t.visible()]).toHaveLength(2)
    expect(f.slots('a')[0]).toBe(first)
    expect(f.gpu.moved).toHaveLength(2)
    f.dispose()
    f.gpu.flush(f.t)
    expect(f.t.stats.instances).toBe(0)
  })

  it('selects exact rendered geometry and keeps it in the same draw', () => {
    const f = twinMachines()
    const before = f.t.revision
    expect(f.highlight(['b'])).toEqual(f.rows('b'))
    expect(f.highlight(['a', 'b'])).toEqual([...f.rows('a'), ...f.rows('b')])
    expect(f.highlight([])).toEqual([])
    f.gpu.flush(f.t)
    expect(f.gpu.moved).toEqual([])
    expect(f.gpu.painted).toEqual([])
    expect(f.t.revision).toBe(before)
    f.dispose()
  })

  it('writes just the dragged rows and restores their poses on an aborted drag', () => {
    const f = twinMachines()
    const start = f.gpu.poses.slice()
    const others = f.slots('b').map(s => s.model)
    const chosen = f.highlight(['a'])
    const count = f.gpu.uploads
    for (const x of [0.4, -0.4, 0]) {
      f.sync({ ...f.a, rotationY: x, position: [x, 0, 0] }, f.b)
      f.gpu.flush(f.t)
      expect(f.gpu.moved).toEqual(chosen)
      expect(f.gpu.painted).toEqual([])
      expect(f.gpu.uploads).toBe(count)
      for (const [i, slot] of f.slots('b').entries()) expect(slot.model).toBe(others[i])
      const model = f.slots('a')[0]!.model
      expect(column(model, 3)[0]).toBe(x)
      expect(column(model, 0)[2]).toBeCloseTo(-Math.sin(x), 7)
    }
    expect(f.gpu.poses).toEqual(start)
    f.dispose()
  })

  it('moves a joint without changing membership or touching its stationary twin', () => {
    const f = twinMachines()
    const [base, tip] = f.slots('a')
    const other = f.slots('b')[1]!
    const rev = f.t.revision
    expect(tip!.batch).toBe(other.batch)
    f.advance(1 / 120, { joints: { a: { slide: 0.78 } } })
    f.gpu.flush(f.t)
    expect(f.gpu.moved).toEqual([rowOf(tip!)])
    expect(column(tip!.model, 3)).toEqual([0.78, 2, 0])
    expect(column(other.model, 3)).toEqual([5, 2, 0])
    expect(base!.model[12]).toBe(0)
    expect(f.t.revision).toBe(rev)
    f.factory.stop()
    f.gpu.flush(f.t)
    expect(column(tip!.model, 3)).toEqual([0, 2, 0])
    f.dispose()
  })

  it('hides authored rows independently and restores them at their new position', () => {
    const f = twinMachines()
    const a = f.slots('a')
    const hidden: SdkPart = { ...f.a, visible: false }
    f.sync(hidden, f.b)
    f.gpu.flush(f.t)
    expect([...f.t.visible()].map(s => s.owner.partId)).toEqual(['b', 'b'])
    f.sync({ ...hidden, position: [0, 0, 1] }, f.b)
    f.gpu.flush(f.t)
    expect(f.slots('a').every(s => !s.visible)).toBe(true)
    f.sync({ ...f.a, position: [0, 0, 1] }, f.b)
    f.gpu.flush(f.t)
    for (const [i, s] of f.slots('a').entries()) {
      expect(s).toBe(a[i])
      expect(s.visible).toBe(true)
      expect(s.model[14]).toBe(1)
    }
    f.dispose()
  })

  it('retains held rows across a catalog session and releases discarded owners', () => {
    const f = twinMachines()
    const head = f.machine('a')
    const reserved = f.t.stats.reserved
    f.factory.hold(true)
    f.sync()
    f.gpu.flush(f.t)
    expect(f.factory.machines.size).toBe(0)
    expect([...f.t.visible()]).toHaveLength(0)
    f.factory.hold(false)
    f.sync(f.a)
    f.gpu.flush(f.t)
    expect(f.machine('a')).toBe(head)
    expect(f.t.stats.reserved).toBe(reserved)
    expect(f.t.stats.instances).toBe(2)
    f.dispose()
  })

  it('uses per-row paint for a long colour scrub and never allocates a draw per shade', () => {
    const f = twinMachines()
    const twin = f.slots('b')[0]!
    const batch = twin.batch
    const draws = f.gpu.draws
    const reserved = f.t.stats.reserved
    for (let i = 0; i < 100; i++) {
      const paint = '#' + (i * 1337).toString(16).padStart(6, '0')
      f.sync({ ...f.a, params: { paint } }, f.b)
      f.gpu.flush(f.t)
      expect(f.gpu.draws).toBe(draws)
      expect(f.t.stats.reserved).toBe(reserved)
      expect(f.gpu.painted).toEqual(f.rows('a'))
      expect(f.slots('a')[0]!.batch).toBe(batch)
      // The formed profile compensates for the reflectance of its zinc strip.
      expect(f.slots('a')[0]!.color).toEqual([...rgb(paint).map(v => v * 3.4), 1])
      expect(twin.color).toEqual([...rgb('#112233').map(v => v * 3.4), 1])
    }
    f.sync(f.a, f.b)
    f.gpu.flush(f.t)
    expect(f.slots('a')[0]!.color).toEqual(twin.color)
    f.dispose()
  })

  it('grows in place and compacts on a project load without stale owners', () => {
    const f = twinMachines()
    const twins: SdkPart[] = Array.from({ length: 50 }, (_, i) => ({ ...f.b, id: 't' + i, position: [i + 3, 0, 0] }))
    const batch = f.slots('a')[0]!.batch
    for (const count of [4, 20, 3, 50, 0, 49, 1]) {
      f.sync(f.a, ...twins.slice(0, count))
      f.gpu.flush(f.t)
      expect(f.t.stats.instances).toBe((1 + count) * 2)
      expect([...f.t.visible()].every(s => s.batch === batch)).toBe(true)
    }
    const kept = f.slots('a')[0]!
    f.factory.sync({ ...f.factory.scene, parts: [f.a] }, true)
    f.gpu.flush(f.t)
    expect(f.gpu.draws).toBe(1)
    expect(f.t.instance(rowOf(kept))).toBe(kept)
    expect(f.t.stats.reserved).toBe(3)
    expect(f.highlight(['a'])).toEqual(f.rows('a'))
    f.dispose()
  })
})

describe('GPU batch compatibility', () => {
  it('separates the passes and keeps the shader parameters in the instance', () => {
    const table = new SceneTable<string>(4, true)
    const gpu = new Published()
    const add = (flags: number, map = 0) => table.add('', CUBE, finish(0xffffff, flags, 1, map))
    const main = add(CAST | FRONT | RECEIVE)
    const peers = [add(FRONT | RECEIVE), add(RECEIVE), add(BLEND), add(UNLIT | FRONT),
      add(UNLIT | FRONT, 1), add(QUERY_ONLY | FRONT)]
    expect(new Set([main, ...peers].map(s => s.batch)).size).toBe(7)
    expect([...table.visible()]).toHaveLength(6)
    expect(table.stats.triangles).toBe(6 * 12)
    expect(add(main.surface.flags | GLOW).batch).toBe(main.batch)
    const matte = table.add('matte', CUBE, physical(finish(0x999999), 0.2, 0.8))
    const polished = table.add('polished', CUBE, physical(finish(0xaa9922), 1, 0.1))
    expect(matte.batch).toBe(polished.batch)
    gpu.flush(table)
    expect(gpu.paints[rowOf(matte)]).not.toEqual(gpu.paints[rowOf(polished)])
  })

  it('detects bad draw flags and non-finite transforms in the idle audit', () => {
    const t = new SceneTable<number>(1, true)
    const a = t.add(1, CUBE, finish(0))
    const gpu = new Published()
    gpu.flush(t)
    a.surface.flags ^= CAST
    expect(t.audit()).toMatch(/batch/)
    a.surface.flags ^= CAST
    t.move(a, fromTRS([NaN, 0, 0]))
    expect(t.audit()).toMatch(/pose/)
    t.move(a, fromTRS())
    gpu.flush(t)
  })
})
