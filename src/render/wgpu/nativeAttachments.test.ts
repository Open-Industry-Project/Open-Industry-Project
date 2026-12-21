import { expect, it } from 'vitest'
import { fromTRS } from '../../core/geometry/affine'
import { compactAttachments } from './nativeAttachments'

it('packs translated diagonal matrices by binding index, preserving double precision', () => {
  const slots = Uint32Array.of(19, 3, 81, 6)
  const local = Float64Array.of(
    ...fromTRS(),
    ...fromTRS([0, 1.001, 0], undefined, [.75, .25, 1.5]),
    ...fromTRS(undefined, undefined, [.49, .5, .01]),
    ...fromTRS([-2, 0, .125], undefined, [-1, 2, 3]),
  )
  const { scales, offsets } = compactAttachments(slots, local)!
  expect([...scales]).toEqual([1, 1, 1, .75, .25, 1.5, .49, .5, .01, -1, 2, 3])
  expect([...offsets]).toEqual([1, 0, 1.001, 0, 3, -2, 0, .125])
  expect(scales.byteLength + offsets.byteLength).toBeLessThan(local.byteLength)
})

it('leaves compact, empty, malformed and non-diagonal bindings on the original path', () => {
  const slots = Uint32Array.of(6)
  expect(compactAttachments(new Uint32Array(), new Float64Array())).toBeUndefined()
  expect(compactAttachments(slots, Float64Array.of(.25, .25, .25))).toBeUndefined()
  expect(compactAttachments(slots, new Float64Array(15))).toBeUndefined()
  for (const [i, value] of [[1, .25], [7, 1], [15, 0], [5, NaN], [14, Infinity]] as const) {
    const local = new Float64Array(fromTRS())
    local[i] = value
    expect(compactAttachments(slots, local)).toBeUndefined()
  }
})
