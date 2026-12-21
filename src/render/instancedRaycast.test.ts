import { describe, expect, it } from 'vitest'
import { partOf, recordPort, testFactory } from './scene/fixture'
import { CUBE } from './scene/mesh'
import type { Target } from './scene/piece'
import { poseOf, Projection } from './scene/projection'
import { Queries } from './scene/queries'
import { finish } from './scene/surface'
import { rowOf } from './scene/table'

function hits(...owners: Target[]) {
  const f = testFactory()
  const slots = owners.map(owner => {
    if (owner.partId) f.factory.parts.set(owner.partId, partOf('box', {}, owner.partId))
    return f.table.add(owner, CUBE, finish(0xffffff))
  })
  f.table.flush(recordPort().port)
  const camera = new Projection(poseOf([0, 0, 10], [0, 0, 0]), 'perspective', { left: 0, top: 0, width: 2, height: 2 })
  const casts: number[][] = []
  const q = new Queries(f.factory, f.table, () => camera, (...params) => {
    casts.push(params)
    return Float32Array.from(slots.flatMap((slot, i) => [rowOf(slot), i + 1, 0, 0, 1]))
  })
  return { ...f, slots, casts, q }
}

describe('renderer instance queries', () => {
  it('sends reach in metres to Rust and includes hits exactly at reach', () => {
    const { q, casts } = hits({ partId: 'a' }, { partId: 'b' }, { partId: 'c' })
    const ray = { origin: [1, 2, 10], direction: [0, 0, -3] } as const
    const picked = q.cast({ origin: [...ray.origin], direction: [...ray.direction] }, 2)
    expect(picked).toHaveLength(2)
    expect(picked[1]).toEqual({ partId: 'b', distance: 2, point: [1, 2, 8], normal: [0, 0, 1] })
    expect(q.pickPartsAt(1, 1)).toEqual(['a', 'b', 'c'])
    expect(casts).toEqual([[1, 2, 10, 0, 0, -3, 2], [0, 0, 10, 0, 0, -1, Infinity]])
  })

  it('drops hidden, staged, removed, overlay and excluded rows before selection', () => {
    const { q, factory, table, slots } = hits({ partId: 'hidden' }, { partId: 'stage' }, { partId: 'removed' },
      { partId: 'off' }, { partId: 'tool', overlay: true }, { partId: 'arrow', ignorePick: true }, { partId: 'visible' })
    factory.hidden.add('hidden')
    factory.staging = 'stage'
    table.remove(slots[2]!)
    table.show(slots[3]!, false)
    expect(q.hits(1, 1).map(h => h.partId)).toEqual(['visible'])
    expect(q.pickPart(1, 1)).toBe('visible')
  })

  it('keeps nearest link order and allows a locked machine to support a drop', () => {
    const { q, factory } = hits({ partId: 'floor' }, { partId: 'line', link: 'head' }, { partId: 'line', link: 'base' })
    factory.parts.get('floor')!.locked = true
    expect(q.pickPartsAt(1, 1)).toEqual(['line'])
    expect(q.pickRigLink(1, 1, 'line')).toBe('head')
    expect(q.surfaceAt(1, 1)?.partId).toBe('floor')
    expect(q.surfaceAt(1, 1, new Set(['floor']))?.point).toEqual([0, 0, 8])
  })

  it('uses the support plane for drops and omits it for selection', () => {
    const { q, factory, table } = hits({ building: true }, { partId: 'line' }, { partId: 'line', volume: 'deck' })
    const line = partOf('box', {}, 'line')
    factory.supports.sync(line, true, line, false)
    table.flush(recordPort().port)
    expect(q.pickPartsAt(1, 1)).toEqual(['line'])
    expect(q.surfaceAt(1, 1)?.point).toEqual([0, 0, 7])
  })

  it('resolves a group of downward rays in order with the same origins and support filtering as individual casts', () => {
    const { factory, table, slots } = hits({ partId: 'moving' }, { partId: 'hidden' }, { building: true },
      { partId: 'platform' }, { partId: 'above' })
    factory.hidden.add('hidden')
    const exclude = new Set(['moving'])
    const parts = [1.1, 2.2, 3.3].map(x => {
      const p = partOf('box')
      p.position = [x, 4.23456789, 0]
      return p
    })
    const row = (i: number, d: number) => [rowOf(slots[i]!), d, 0, 1, 0]
    const results = [Float32Array.from([...row(4, 0.001), ...row(0, 1), ...row(1, 2), ...row(2, 3), ...row(3, 4)]),
      new Float32Array(), Float32Array.from(row(3, 2))]
    const origin = () => { throw Error('no camera needed') }
    const scalar: number[] = []
    let i = 0
    const individual = new Queries(factory, table, origin, (...args) => {
      scalar.push(...args)
      return results[i++]!
    })
    const expected = individual.surfacesBelow(parts, exclude)
    expect(expected.map(h => h?.distance)).toEqual([4, undefined, 2])
    let batches = 0
    const grouped = new Queries(factory, table, origin, () => { throw Error('unexpected single ray') }, data => {
      batches++
      expect(data).toEqual(new Float32Array(scalar))
      return results
    })
    expect(grouped.surfacesBelow(parts, exclude)).toEqual(expected)
    expect(batches).toBe(1)
  })

  it('keeps live cargo separate from authoring picks and skips its authored volume during Play', () => {
    const { q } = hits({ partId: 'case', volume: 'cargo' }, { partId: 'case', frameId: 20 }, { partId: 'base' })
    expect(q.pickPartsAt(1, 1)).toEqual(['case', 'base'])
    q.running = true
    expect(q.pickPartsAt(1, 1)).toEqual(['base'])
    expect(q.surfaceAt(1, 1)).toMatchObject({ partId: 'case', point: [0, 0, 8] })
  })

  it('handles an empty table', () => {
    const { q } = hits()
    expect(q.pickPart(1, 1)).toBeNull()
    expect(q.surfaceAt(1, 1)).toBeNull()
  })
})
