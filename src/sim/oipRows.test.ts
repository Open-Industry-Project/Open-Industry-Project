import { describe, expect, it } from 'vitest'
import { bed, carton, HALF, HZ, reference, rust, scene, TOP } from './fixtures/oipBed'

// The items of a row, each moved on its own by the script. The motion is worked out by hand, and the JavaScript part
// that poses the same items must carry its cartons the same way.
const plate = (size: number[], count: number, pitch: number) => ({
  name: 'plate', shape: { kind: 'box', size }, offset: [0, -size[1]! / 2, 0],
  array: { copies: count, step: [pitch, 0, 0], centered: true, posable: true },
})

describe('a row whose items move one by one', () => {
  it('lifts each at its own speed and leaves the rest alone', { timeout: 60000 }, async () => {
    // four plates at x = -0.9, -0.3, 0.3 and 0.9. The first three rise at 0.05, 0.1 and 0.15 m/s.
    const links = [plate([0.4, 0.04, 0.4], 4, 0.6)]
    const cartons = [-0.9, -0.3, 0.3, 0.9].map((x, i) => carton('c' + i, x, 0))
    const SCRIPT = `oip Lifts {
      output height: [real; 3] = "";
      state t: number = 0;
      next t = t + dt();
      for i in 0..3 { write height[i] = 0.05 * (i + 1) * t - 0.02; }
      component rowPose { row: "plate", yFrom: "height" };
    }`
    const JS = `let t = 0; definePart({ params: {}, step(ctx) {
      for (let i = 0; i < 3; i++) ctx.setSubPose('plate', { position: [-0.9 + 0.6 * i, 0.05 * (i + 1) * t - 0.02, 0] }, i)
      t += ctx.dt
    } })`
    const steps = 2 * HZ
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, steps, {})
    native.at.forEach(([x, y, z], i) => {
      const rise = i < 3 ? 0.05 * (i + 1) * 2 : 0
      expect(Math.abs(y! - (TOP + HALF + rise)), `height of carton ${i}`).toBeLessThan(0.008)
      expect(x).toBeCloseTo(cartons[i]!.position[0]!, 2)
      expect(z).toBeCloseTo(0, 2)
    })
    for (const other of [reference(oip, steps, {}), reference(scene(bed(JS, links), cartons), steps, {})])
      other.at.forEach((p, i) => p.forEach((v, k) => expect(Math.abs(v - native.at[i]![k]!), `axis ${k} of carton ${i}`).toBeLessThan(0.004)))
  })

  it('turns an item about its own centre', { timeout: 60000 }, async () => {
    // the plate at x = 0.6 turns a quarter turn in 3 s, so the carton 0.3 m along it ends 0.3 m to its side
    const links = [plate([0.8, 0.04, 0.8], 2, 1.2)]
    const cartons = [carton('still', -0.3, 0), carton('turned', 0.9, 0)]
    const SCRIPT = `oip Turner {
      output yaw: [real; 2] = "";
      state t: number = 0;
      next t = t + dt();
      write yaw = [0, min(t, 3) * 30];
      component rowPose { row: "plate", ryFrom: "yaw", unit: "deg" };
    }`
    const JS = `let t = 0; definePart({ params: {}, step(ctx) {
      ctx.setSubPose('plate', { position: [0.6, -0.02, 0], rotation: [0, Math.min(t, 3) * Math.PI / 6, 0] }, 1)
      t += ctx.dt
    } })`
    const steps = 3.5 * HZ
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, steps, {})
    const [still, turned] = native.at as [number[], number[]]
    expect(Math.hypot(still[0]! + 0.3, still[2]!)).toBeLessThan(0.005)
    expect(Math.hypot(turned[0]! - 0.6, turned[2]! + 0.3)).toBeLessThan(0.02)
    expect(turned[1]).toBeCloseTo(TOP + HALF, 2)
    for (const other of [reference(oip, steps, {}), reference(scene(bed(JS, links), cartons), steps, {})])
      other.at.forEach((p, i) => p.forEach((v, k) => expect(Math.abs(v - native.at[i]![k]!), `axis ${k} of carton ${i}`).toBeLessThan(0.006)))
  })
})
