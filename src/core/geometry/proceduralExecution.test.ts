import { deepStrictEqual } from 'node:assert'
import { expect, it } from 'vitest'
import { motionTrig } from '../motionTrig'
import { compileScript } from '../parts/oipBackend'
import { drawProcedural, type DrawProgram } from './procedural'

function program(body: string, params = ''): DrawProgram {
  const compiled = JSON.parse(compileScript(`oip Test {
    ${params}
    draw {
      mesh posts { instanced: true };
      box posts(vec3(1, 1, 1), vec3(0, 0, 0));
      ${body}
    }
  }`))
  if (compiled.error) throw Error(compiled.error)
  return compiled.draw
}

it('preserves signed zero in scalar results and on either side of the atan2 cut', () => {
  const p = program(`
    let z = -zero;
    instance posts(vec3(min(z, zero), min(zero, z), max(z, z)));
    instance posts(vec3(max(z, zero), max(zero, z), abs(z)));
    instance posts(vec3(z / 2, mod(-6, 3), ceil(-0.5)));
    instance posts(vec3(atan2(z, -1), atan2(zero, -1), atan2(z, 1)));
    instance posts(vec3(sin(z), sqrt(z), clamp(z, 0, 1)));
  `, 'param zero: number = 0;')
  expect(drawProcedural(p, {})[0]!.instances!.map(v => v.position)).toStrictEqual([
    [-0, -0, -0], [0, 0, 0], [-0, -0, -0], [-Math.PI, Math.PI, -0], [-0, -0, -0],
  ])
})

it('clears nonfinite results before the next operation and uses the motion kernel for angles', () => {
  const p = program(`
    instance posts(vec3(1 / zero + 5, mod(1, zero) + 6, sqrt(-1) + 7));
    instance posts(vec3(-7 / 2, mod(-7, 2), mod(7, -2)));
    instance posts(vec3(floor(-1.2), ceil(1.2), hypot(3, -4)));
    instance posts(vec3(approach(1, 5, -3), approach(2, -1, 1), approach(2, -1, 4)));
    instance posts(vec3(clamp(4, -2, 3), clamp(-3, -2, 3), sqrt(16)));
    instance posts(vec3(sin(angle), cos(angle), tan(angle)));
    instance posts(vec3(atan2(-2, 3), atan2(2, -3), atan2(-2, -3)));
  `, 'param zero: number = 0; param angle: number = 0;')
  const angle = -0.37
  expect(drawProcedural(p, { angle })[0]!.instances!.map(v => v.position)).toStrictEqual([
    [5, 6, 7], [-3.5, -1, 1], [-2, 2, 5], [4, 1, -1], [3, -2, 4],
    [motionTrig.sin(angle), motionTrig.cos(angle), Math.tan(angle)],
    [motionTrig.atan2(-2, 3), motionTrig.atan2(2, -3), motionTrig.atan2(-2, -3)],
  ])
})

it('allows a finite double as an intermediate but rejects a position that overflows a float', () => {
  const p = program(`
    instance posts(vec3(x / x, x * 2 + 1, show ? x : 0));
  `, 'param x: number = 1; param show: bool = false;')
  const x = Number.MAX_VALUE
  expect(drawProcedural(p, { x })[0]!.instances).toStrictEqual([{ position: [1, 1, 0] }])
  expect(() => drawProcedural(p, { x, show: true })).toThrow(/drawing coordinate/)
})

it('returns zero for fractional, absent and out-of-range grid points without reusing a previous grid', () => {
  const p = program(`
    instance posts(gridPoint(-1));
    instance posts(gridPoint(0.5));
    instance posts(gridPoint(gridCount()));
    instance posts(gridPoint(4294967296));
    instance posts(gridPoint(0));
    instance posts(gridPoint(gridCount() - 1));
    instance posts(vec3(gridCount(), gridPitch(), buttHead() ? 1 : buttTail() ? -1 : 0));
  `)
  const deltas = [[1, -0, 3], [-4, 5, -6]] as const
  const zero = [0, 0, 0]
  const context = { deltas, pitch: 0.075, butt: { head: false, tail: true } }
  expect(drawProcedural(p, {}, context)[0]!.instances!.map(v => v.position)).toStrictEqual([
    zero, zero, zero, zero, ...deltas, [2, 0.075, -1],
  ])
  expect(drawProcedural(p, {})[0]!.instances!.map(v => v.position)).toStrictEqual(Array(7).fill(zero))
})

it('preserves mixed command sizes, conditional jumps and locals in large loops', () => {
  const p = program(`
    let sum = 0;
    for i in 0..gridCount() {
      let point = gridPoint(i);
      if enabled && !(i == 0 || i >= gridCount() - 1) && mod(i, 2) != 0 {
        sum = sum + i;
        instance posts(point, vec3(1, i, 2));
      } else {
        instance posts(point);
      }
    }
    instance posts(vec3(sum, gridCount(), -sum));
  `, 'param enabled: bool = false;')
  const deltas = Array.from({ length: 4098 }, (_, i) => [i, -i, i * 0.25] as const)
  const instances = drawProcedural(p, { enabled: true }, { deltas })[0]!.instances!
  const expected = deltas.map((position, i) => i % 2 && i < deltas.length - 1 ? { position, scale: [1, i, 2] } : { position })
  // The first 2048 odd numbers sum to 2048 squared.
  deepStrictEqual(instances, [...expected, { position: [2048 ** 2, deltas.length, -(2048 ** 2)] }])
  const small = deltas.slice(0, 3)
  expect(drawProcedural(p, {}, { deltas: small })[0]!.instances).toStrictEqual([
    ...small.map(position => ({ position })), { position: [0, 3, -0] },
  ])
})

it('isolates a nested draw during parameter binding from the enclosing placement', () => {
  const p = program(`
    for i in 0..count { instance posts(vec3(count, i, i + 1)); }
  `, 'param count: number = 1;')
  const outer = drawProcedural(p, {
    get count() {
      const inner = drawProcedural(p, {})
      expect(inner[0]!.instances).toStrictEqual([{ position: [1, 0, 1] }])
      return 2500
    },
  })
  deepStrictEqual(outer[0]!.instances, Array.from({ length: 2500 }, (_, i) => ({ position: [2500, i, i + 1] })))
})

it('charges nested loops against one budget and discards partial output on failure', () => {
  const p = program(`
    let total = 0;
    for i in 0..count {
      for k in 0..128 { total = total + 1; }
      instance posts(vec3(i, total, 0));
    }
  `, 'param count: number = 1;')
  const before = drawProcedural(p, {})
  expect(() => drawProcedural(p, { count: 8192 })).toThrow(/instruction budget/)
  expect(before[0]!.instances).toStrictEqual([{ position: [0, 128, 0] }])
  expect(drawProcedural(p, {})).toStrictEqual(before)
})

it('charges all rings of a maximum-length lathe command even when they produce no vertices', () => {
  const profile = Array.from({ length: 64 }, (_, i) => [0, i])
  const p = program(`
    for i in 0..count {
      lathe posts("z", 256, i, true, ${JSON.stringify(profile)});
    }
    instance posts(vec3(count, 0, 0));
  `, 'param count: number = 200;')
  // Each profile costs 64 × 256 steps against the four million step budget.
  expect(() => drawProcedural(p, { count: 250 })).toThrow(/instruction budget/)
  expect(drawProcedural(p, {})[0]!.instances).toStrictEqual([{ position: [200, 0, 0] }])
})
