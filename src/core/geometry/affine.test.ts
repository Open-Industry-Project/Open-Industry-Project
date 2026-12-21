import { describe, expect, it } from 'vitest'
import { apply, direction, eulerXYZ, fromTRS, ident, inverse, mul, orientation } from './affine'
import { qApply, qFromEulerXYZ, type Vec3 } from '../rig/rigPose'

const near = (a: number[], b: number[]) => {
  expect(a).toHaveLength(b.length)
  for (let i = 0; i < a.length; ++i) expect(a[i]).toBeCloseTo(b[i]!, 9)
}

describe('world and rig frames', () => {
  for (const angles of [[0.51, 0.34, -0.9], [3, 0, 0], [0, -3, 0], [0, 0, 3], [1.2, Math.PI / 2, 0.4]] satisfies Vec3[]) {
    it('resolves a scaled basis at ' + angles.join(', '), () => {
      const q = qFromEulerXYZ(angles)
      const m = fromTRS([4, 5, 6], q, [-2, 3, 0.2])
      const probe: Vec3 = [-5, 8, 3]
      near(mul(m, inverse(m)!), ident())
      near(apply(inverse(m)!, apply(m, probe)), probe)
      near(direction(inverse(m)!, direction(m, probe)), probe)
      near(qApply(orientation(m), probe), qApply(q, probe))
      near(qApply(qFromEulerXYZ(eulerXYZ(q)), probe), qApply(q, probe))
    })
  }
  it('rejects a collapsed parent instead of writing an invalid drag', () => {
    expect(inverse(fromTRS(undefined, undefined, [1, 0, 1]))).toBeNull()
  })
})
