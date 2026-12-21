import { expect, it } from 'vitest'
import { fromTRS } from '../../core/geometry/affine'
import { publishedRows } from '../scene/fixture'
import { CUBE, CYLINDER } from '../scene/mesh'
import type { Target } from '../scene/piece'
import { finish, GLOW, volumeSurface } from '../scene/surface'
import { SceneTable } from '../scene/table'
import { CaptureRows } from './capture'

it('preserves cargo identities across slot reuse and resets all moving rows on rewind', () => {
  const table = new SceneTable<Target>(4, true)
  const rows = new CaptureRows()
  const surface = finish(0xffee11)
  const first = table.add({ partId: 'first' }, CUBE, surface)
  const arm = table.add({ partId: 'arm' }, CYLINDER, surface)
  table.add({ partId: 'floor', building: true }, CUBE, surface, fromTRS([200, 0, 0]))
  table.add({ partId: 'probe' }, CUBE, volumeSurface)
  rows.sample(table, 0)
  table.remove(first)
  const second = table.add({ partId: 'second' }, CUBE, surface)
  expect(second.index).toBe(first.index)
  table.paint(arm, { ...surface, flags: surface.flags | GLOW })
  rows.sample(table, 1)
  table.move(second, fromTRS([1, 0, 0]))
  rows.sample(table, 2)
  rows.sample(table, 3)

  const { geometry, partIds, frames, bounds } = rows.finish()
  expect(partIds).toEqual(['first', null, 'second', 'arm'])
  expect(bounds.max[0]).toBeLessThan(200)
  const geometryRows: number[][] = []
  publishedRows(geometry, (pose, material) => geometryRows.push([...pose, ...material]))
  expect(geometryRows.map(row => row[19])).toEqual([1, 1, 0, 1])
  expect(frames.map(frame => [...frame.rows])).toEqual([[0, 2, 3], [0, 2, 3], [2], []])
  expect(frames[1]!.poses[19]).toBe(0)
  expect(frames[1]!.poses[39]).toBe(1)
  expect(frames[1]!.materials[10]! & GLOW).toBe(GLOW)
  expect(frames[2]!.poses[12]).toBe(1)
  const rewind = frames[0]!
  rewind.rows.forEach((row, i) => {
    expect([...rewind.poses.slice(i * 20, i * 20 + 20), ...rewind.materials.slice(i * 4, i * 4 + 4)]).toEqual(geometryRows[row])
  })
})
