import { expect, it } from 'vitest'
import { corners, fromTRS, ident } from '../../core/geometry/affine'
import { emptyBox, growBox, isEmpty, type Box3Like } from '../../core/glbBox'
import { parcelRestPositions } from '../../core/parcelMesh'
import { TransformedBounds } from './bounds'
import { ParcelMesh } from './mesh'

function addCorners(box: Box3Like, model: number[], local: Box3Like) {
  for (const p of corners(model, local.min, local.max)) growBox(box, p)
}

it.each([1, 63, 64, 65, 4099])('matches eight transformed corners per mesh across %i rows', count => {
  const expected = emptyBox(), bounds = new TransformedBounds()
  const local = { min: [-3, 0.01, -7], max: [2, 1.2, -0.7] }
  for (let i = 0; i < count; i++) {
    const a = (i - 0.1) / 7
    const m = fromTRS([i, 1e8 - i, -a], [0, Math.sin(a), 0, Math.cos(a)], [-3, i % 3, 0.01])
    m[4] = Math.sin(3 * a)
    m[6] = -0.01 * a
    bounds.add(m, local)
    addCorners(expected, m, local)
  }
  expect(bounds.finish()).toStrictEqual(expected)
})

it('keeps staged draws across lazy parcel normal generation and includes fallback points', () => {
  const expected = emptyBox(), bounds = new TransformedBounds()
  expect(isEmpty(bounds.finish())).toBe(true)
  const parcel = new ParcelMesh(parcelRestPositions([1, 2, 3]))
  const model = ident()
  bounds.add(model, parcel)
  addCorners(expected, model, parcel)
  parcel.update(parcelRestPositions([4, 0.1, 5]))
  const point = [70, 0, 0]
  bounds.point(point)
  growBox(expected, point)
  model[12] = 8
  bounds.add(model, parcel)
  addCorners(expected, model, parcel)
  expect(bounds.finish()).toStrictEqual(expected)
})
