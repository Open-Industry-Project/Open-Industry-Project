import { expect, it } from 'vitest'
import { motionTrig } from './motionTrig'
import { instantiatePartScript } from './parts/partScript'
import type { PartContext } from './parts/partApi'

const bits = (value: number) => new BigUint64Array(Float64Array.of(value).buffer)[0]

it('keeps repeated part rotations bit-identical to the native motion functions', () => {
  let angle = 0
  for (let i = 0; i < 20000; i++) {
    angle = motionTrig.atan2(motionTrig.sin(angle + .2), motionTrig.cos(angle + .2))
  }
  expect(bits(angle)).toBe(0xc0031cc15b48637cn)
  expect(bits(motionTrig.sin(1e300))).toBe(0xbfea2c16b010e385n)
  const { def, error } = instantiatePartScript(`definePart({
    step(ctx) {
      const { sin, cos, atan2 } = Math
      let a = 0
      for (let i = 0; i < 20000; i++) a = atan2(sin(a + .2), cos(a + .2))
      ctx.writeNumber('angle', a)
    }
  })`)
  expect(error).toBe('')
  let wheel: number | undefined
  def!.step!({ writeNumber(_name: string, v: number) { wheel = v } } as PartContext)
  expect(wheel).toBe(angle)
})

it('preserves the side of a wrap and handles non-finite angles', () => {
  expect(motionTrig.sin(-0)).toBe(-0)
  expect(motionTrig.atan2(-0, -1)).toBe(-Math.PI)
  expect(motionTrig.atan2(0, -1)).toBe(Math.PI)
  expect(motionTrig.atan2(Infinity, -Infinity)).toBe(.75 * Math.PI)
  expect(motionTrig.cos(Infinity)).toBeNaN()
  expect(motionTrig.sin(NaN)).toBeNaN()
})
