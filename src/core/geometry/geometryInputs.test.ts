import { expect, it } from 'vitest'
import { GeometryInputs } from './geometryInputs'

it('replaces conditional dependencies and keeps the host data isolated', () => {
  const inputs = new GeometryInputs()
  const params = { a: 1, b: 2, pickA: true, rows: [[1, 2]] }
  const first = inputs.changed(params)!
  expect(first.pickA ? first.a : first.b).toBe(1)
  expect(inputs.changed({ ...params, b: 3 })).toBeUndefined()
  const next = { ...params, pickA: false }
  const second = inputs.changed(next)!
  expect(second.pickA ? second.a : second.b).toBe(2)
  expect(first.a).toBe(1)
  expect(inputs.changed({ ...next, a: 5 })).toBeUndefined()
  const third = inputs.changed({ ...next, b: 4 })!
  ;(third.rows as number[][])[0]![0] = 9
  expect(params.rows).toEqual([[1, 2]])
  expect(inputs.changed({ ...next, rows: [[1, 2]] })).toBeUndefined()
  expect(inputs.changed({ ...next, rows: [[1, 3]] })).toBeDefined()
})

it('tracks property existence, enumeration and changes to the source or seam context', () => {
  const inputs = new GeometryInputs()
  expect('missing' in inputs.changed({}, 'a')!).toBe(false)
  const params = { missing: 'wired' }
  const second = inputs.changed(params, 'a')!
  expect(Object.keys(second)).toEqual(['missing'])
  expect(inputs.changed(params, 'a')).toBeUndefined()
  expect(inputs.changed({ ...params, extra: 1 }, 'a')).toBeDefined()
  expect(inputs.changed({ ...params, extra: 1 }, 'b')).toBeDefined()
})
