import { describe, expect, it, onTestFinished } from 'vitest'
import { subtreeIds } from '../../core/scene/hierarchy'
import type { GroupPart, SdkPart } from '../../core/types'
import { cargoFrame, mount, recordPort, rigPackage } from '../scene/fixture'
import { Queries } from '../scene/queries'
import { Selection } from '../scene/selection'
import { rowOf } from '../scene/table'
import { Warehouse } from '../scene/warehouse'

const group: GroupPart = { type: 'group', id: 'set', position: [0, 0, 0], rotationY: 0, params: {} }

function fixture() {
  const f = mount(rigPackage({
    kind: 'rig', bounds: { length: 1, width: 1, bottom: 0, top: 2 },
    links: [
      { name: 'foot', offset: [0, 0, 0], shape: { kind: 'box', size: [1, 1, 1] } },
      { name: 'shaft', offset: [0, 1, 0], shape: { kind: 'cylinder', radius: 0.2, height: 1 } },
      { name: 'limit', hidden: true, offset: [0, 2, 0], shape: { kind: 'box', size: [1, 2, 1] } },
    ], joints: [],
  }))
  const { factory, table } = f
  const { assets, textures } = factory.templates
  const warehouse = new Warehouse(table, assets, textures, () => {})
  const selection = new Selection(factory, warehouse, table)
  const { port } = recordPort()
  const uploads: Uint32Array[] = []
  function flush() {
    table.flush(port)
    selection.flush({ highlight(words) { uploads.push(words.slice()) } })
    const entries = uploads.at(-1) ?? []
    const rows = []
    for (let i = 0; i < entries.length; i += 2) {
      const row = entries[i]!
      if (i && row <= entries[i - 2]!) throw Error('Selection rows must be sorted and unique')
      const slot = table.instance(row)!
      if (slot.owner.volume) throw Error('Selected an invisible query volume')
      rows.push({ id: slot.owner.partId, name: slot.owner.link, body: slot.owner.frameId, tint: entries[i + 1] })
    }
    return rows
  }
  const none = (): never => { throw Error('Unexpected camera read') }
  const query = new Queries(factory, table, none, none)
  const a = f.part
  const b: SdkPart = { ...a, id: 'b', position: [5, 0, 0] }
  onTestFinished(() => { warehouse.dispose(); f.dispose() })
  return { ...f, a, b, selection, query, uploads, flush }
}

describe('selection mask instance addresses', () => {
  it('grows the selection buffer, then returns to a small selection after compaction', () => {
    const f = fixture()
    const line = Array.from({ length: 2048 }, (_, i) => ({ ...f.a, id: 'item' + i, parent: group.id }))
    f.sync(group, ...line)
    f.selection.choose([group.id])
    const rows = f.flush()
    expect(rows).toHaveLength(4096)
    expect(new Set(rows.map(r => r.id))).toEqual(new Set(line.map(p => p.id)))
    f.sync(group, line[952]!)
    f.table.releaseUnused()
    expect(f.flush().map(r => r.id)).toEqual(['item952', 'item952'])
    expect(f.table.stats.reserved).toBeLessThan(100)
  })

  it('keeps the highlight on the same shaft when a preceding batch grows', () => {
    const f = fixture()
    f.selection.highlight({ partId: 'a', linkName: 'shaft' })
    const selected = f.flush()
    expect(selected).toMatchObject([{ id: 'a', name: 'shaft' }])
    const before = f.uploads[0]![0]!
    f.sync(f.a, ...Array.from({ length: 200 }, (_, i) => ({ ...f.b, id: 'b' + i })))
    expect(f.flush()).toEqual(selected)
    expect(f.uploads[1]![0]).toBeGreaterThan(before)
  })

  it('binds each drawn row once during repeated edits, removal and slot reuse', () => {
    const f = fixture()
    f.selection.choose(['a'])
    for (let i = 0; i < 40; i++) {
      f.sync(...(i % 2 ? [f.a, f.b] : [f.b]))
      expect(f.flush().map(r => r.id)).toEqual(i % 2 ? ['a', 'a'] : [])
      if (i % 2) {
        const expected = f.machine().slots.filter(m => !m.slot.owner.volume).map(m => rowOf(m.slot)).sort((x, y) => x - y)
        expect([...f.uploads.at(-1)!].filter((_, j) => !(j % 2))).toEqual(expected)
      }
    }
  })

  it('does not resend the mask for repeated UI state, pose or paint changes', () => {
    const f = fixture()
    f.selection.choose(['a'])
    f.selection.highlight({ partId: 'a', linkName: 'shaft' })
    const rows = f.flush()
    for (let i = 1; i <= 25; i++) {
      f.sync({ ...f.a, position: [i, 0, 0] })
      const slot = f.machine().slots[0]!.slot
      f.table.paint(slot, { ...slot.surface, color: [i / 25, 0.5, 0, 1] })
      f.selection.choose(['a'])
      f.selection.highlight({ partId: 'a', linkName: 'shaft' })
      expect(f.flush()).toEqual(rows)
    }
    expect(f.uploads).toHaveLength(1)
  })

  it('follows nested edits under the same selection, including cycles and dangling parents', () => {
    const f = fixture()
    f.selection.choose([group.id])
    const other = { ...group, id: 'child', parent: group.id }
    const child = { ...f.b, parent: other.id }
    for (const root of [group, { ...group, parent: other.id }, undefined]) {
      const parts = root ? [root, f.a, other, child] : [f.a, other, child]
      f.sync(...parts)
      expect(f.factory.members([group.id])).toEqual(new Set(subtreeIds(parts, [group.id])))
      expect(f.flush().map(r => r.id)).toEqual(root ? ['b', 'b'] : [])
    }
    f.sync(group, f.a, other, child)
    expect(f.flush().map(r => r.id)).toEqual(['b', 'b'])
    f.sync(group, { ...f.a, parent: other.id }, other, f.b)
    expect(f.flush().map(r => r.id)).toEqual(['a', 'a'])
  })

  it('frames and outlines all bodies in one load and drops removed members', () => {
    const f = fixture()
    f.sync({ ...group, position: [100, 0, 0] })
    f.selection.choose([group.id])
    const frame = cargoFrame(3)
    frame.positions.set([-8, 1, 0, 12, 1, 0, 25, 1, 0])
    f.advance(0.01, { ...frame, partIds: [group.id, group.id, null] })
    expect(f.flush().map(r => r.body)).toEqual([1, 2])
    const box = f.query.bounds([group.id])!
    expect(box.min[0]).toBeCloseTo(-8.25)
    expect(box.max[0]).toBeCloseTo(12.25)
    const next = cargoFrame(2)
    next.ids.set([3, 2])
    next.positions.set([25, 1, 0, 13, 1, 0])
    f.advance(0.01, { ...next, partIds: [null, group.id] })
    expect(f.flush().map(r => r.body)).toEqual([2])
    expect(f.query.bounds([group.id])!.min[0]).toBeCloseTo(12.75)
    f.query.running = true
    expect(f.query.partWorldPosition(group.id)).toEqual([13, 1, 0])
    f.advance(0.01, { ...next, partIds: [null, null] })
    expect(f.flush()).toEqual([])
    expect(f.query.partWorldPosition(group.id)).toEqual([100, 0, 0])
  })
})
