import { expect, it } from 'vitest'
import { eyeMatrix } from './headset'

it('reverses WebXR depth without changing the asymmetric frustum of either eye', () => {
  const near = .05, far = 2000
  const rig = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -4, 0, -10, 1]
  for (const sign of [-1, 1]) {
    const offset = sign * .032
    const view = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, -offset, 0, 0, 1])
    const projection = new Float32Array([
      1, 0, 0, 0, 0, 1, 0, 0,
      sign * .1, 0, (far + near) / (near - far), -1,
      0, 0, 2 * near * far / (near - far), 0,
    ])
    const m = eyeMatrix(projection, view, rig)
    for (const d of [near, far]) {
      const clip = (k: number) => m[k]! * (4 + offset) + m[k + 8]! * (10 - d) + m[k + 12]!
      expect(clip(0) / clip(3)).toBeCloseTo(-sign * .1, 6)
      expect(clip(2) / clip(3)).toBeCloseTo(d === near ? 1 : 0, 6)
    }
  }
})
