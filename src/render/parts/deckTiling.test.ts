import { describe, expect, it } from 'vitest'
import { boxFaceExtent } from '../scene/finishes'
import { mount } from '../scene/fixture'
import { CUBE, VERTEX_WORDS } from '../scene/mesh'
import { pair } from '../scene/surface'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { clearPackages } from '../../core/parts/partRegistry'

// A walking surface tiles by the face you see: a slab's top, a plate's front. Tiling a riser by its top face (or
// every link of a stair by the last one's size) squeezes the tread plate's lugs into slivers.
describe('boxFaceExtent', () => {
  it("takes a slab's top face: U along X, V along Z", () => {
    expect(boxFaceExtent([0.305, 0.005, 1.2])).toEqual([0.305, 1.2]) // a stair tread
    expect(boxFaceExtent([13.5, 0.006, 1.9])).toEqual([13.5, 1.9]) // a platform deck
  })
  it("takes a plate's front face when it is thinnest along X: U along Z, V along Y", () => {
    expect(boxFaceExtent([0.03, 0.178, 1.2])).toEqual([1.2, 0.178]) // a riser
  })
  it('takes the ±Z face when it is thinnest along Z: U along X, V along Y', () => {
    expect(boxFaceExtent([1, 0.5, 0.02])).toEqual([1, 0.5])
  })
})

it('keeps the tile directions aligned to the face extents in the uploaded cube', () => {
  const v = CUBE.vertices
  for (let o = 0; o < v.length; o += VERTEX_WORDS) {
    const x = v[o]!, y = v[o + 1]!, z = v[o + 2]!
    const nx = v[o + 3]!, ny = v[o + 4]!, nz = v[o + 5]!
    expect(v[o + 6]).toBe(0.5 + (nx ? -nx * z : nz ? nz * x : x))
    expect(v[o + 7]).toBe(0.5 + (ny ? -ny * z : y))
  }
})

it.each(['deck', 'tread'] as const)('keeps two tiles per metre and a normal map on a rectangular %s', finish => {
  const f = mount({
    format: PACKAGE_FORMAT, id: 'test.walk', name: 'Platform', params: {}, behavior: 'definePart({step(){}})',
    geometry: { kind: 'rig', links: [
      { name: 'plate', finish, offset: [0, 0, 0], shape: { kind: 'box', size: [3, 0.01, 1.25] } },
    ], joints: [] },
  })
  const paint = f.model.slots[0]!.slot.surface
  expect(paint.lightMap).toBe(pair(6, 2.5))
  expect(paint.normalMap).toBeGreaterThan(0)
  f.dispose()
  clearPackages()
})
