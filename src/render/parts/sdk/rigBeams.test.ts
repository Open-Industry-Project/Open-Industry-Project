import { describe, expect, it } from 'vitest'
import { fromTRS, minus, mul, plus, unit } from '../../../core/geometry/affine'
import { qApply, qFromEulerXYZ, qMul, type Vec3 } from '../../../core/rig/rigPose'
import { beamAim } from '../../scene/beams'

// beamAim reads a beam's origin and direction off its frame's world matrix.
// The direction must stay normalized even under a scaled or mirrored parent.

function seeded(seed: number): () => number {
  let s = seed
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0
    return s / 2 ** 32
  }
}

describe('beamAim', () => {
  it('transforms the lens through three links and keeps the ray independent of lens scale', () => {
    const rnd = seeded(7)
    const r = (a: number, b: number): number => a + (b - a) * rnd()
    for (let n = 0; n < 200; n++) {
      const random = (s: number): Vec3 => [r(-s, s), r(-s, s), r(-s, s)]
      const a = random(5), b = random(5), c = random(5)
      const u = qFromEulerXYZ(random(3)), v = qFromEulerXYZ(random(3)), w = qFromEulerXYZ(random(3))
      const scale: Vec3 = [r(0.2, 3) * (n % 4 ? 1 : -1), r(0.2, 3), r(0.2, 3)]
      const world = mul(mul(fromTRS(a, u), fromTRS(b, v)), fromTRS(c, w, scale))
      const axis = unit(random(1))
      const offset: Vec3 = n % 2 ? [0, 0, 0] : random(1)
      const { start, dir } = beamAim(world, axis, offset)
      const scaled: Vec3 = [offset[0] * scale[0], offset[1] * scale[1], offset[2] * scale[2]]
      const lens = plus(c, qApply(w, scaled))
      const at = plus(a, qApply(u, plus(b, qApply(v, lens))))
      expect(Math.hypot(...minus(start, at))).toBeLessThan(1e-9)
      expect(Math.hypot(...minus(dir, qApply(qMul(u, qMul(v, w)), axis)))).toBeLessThan(1e-9)
    }
  })
})
