import { describe, expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { bed, carton, HALF, HZ, reference, rust, scene, TOP } from './fixtures/oipBed'
import { validatePart } from './validatePart'

// Items that carry their own belt or gripper, and a part that drives itself. The motion is worked out by hand, and a
// JavaScript part given the same commands must move its cartons the same way.
type Row = Awaited<ReturnType<typeof rust>>
function agree(native: Row, others: Row[], within: number) {
  for (const other of others) other.at.forEach((p, i) => p.forEach((v, k) =>
    expect(Math.abs(v - native.at[i]![k]!), `axis ${k} of carton ${i}`).toBeLessThan(within)))
}
const near = (at: number[], want: number[], within: number) =>
  at.forEach((v, k) => expect(Math.abs(v - want[k]!), `axis ${k}: ${v} for ${want[k]}`).toBeLessThan(within))

describe('a belt on each item of a row', () => {
  // two decks at x = -1 and 1, the second turned a quarter turn so that its belt runs along -Z
  const links = [{ name: 'deck', shape: { kind: 'box', size: [1, 0.04, 1] }, offset: [0, -0.02, 0], conveys: true,
    array: { copies: 2, step: [2, 0, 0], centered: true, posable: true } }]
  const cartons = [carton('a', -1.2, 0), carton('b', 1, 0.2)]

  it('carries a load along the item while the item moves', { timeout: 60000 }, async () => {
    // belts at 0.1 and 0.2 m/s for 2 s, on decks that rise at 0.05 m/s
    const SCRIPT = `oip Decks {
      output height: [real; 2] = "";
      output yaw: [real; 2] = "";
      output speed: [real; 2] = "";
      state t: number = 0;
      next t = t + dt();
      write height = [0.05 * t - 0.02, 0.05 * t - 0.02];
      write yaw = [0, 90];
      write speed = [0.1, 0.2];
      component rowPose { row: "deck", yFrom: "height", ryFrom: "yaw", unit: "deg", speedFrom: "speed" };
    }`
    const JS = `let t = 0; definePart({ params: {}, step(ctx) {
      for (let i = 0; i < 2; i++) {
        ctx.setSubPose('deck', { position: [2 * i - 1, 0.05 * t - 0.02, 0], rotation: [0, i * Math.PI / 2, 0] }, i)
        ctx.setSurfaceSpeed(0.1 * (i + 1), 'deck', i)
      }
      t += ctx.dt
    } })`
    const steps = 2 * HZ
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, steps, {})
    near(native.at[0]!, [-1, TOP + HALF + 0.1, 0], 0.012)
    near(native.at[1]!, [1, TOP + HALF + 0.1, -0.2], 0.012)
    agree(native, [reference(oip, steps, {}), reference(scene(bed(JS, links), cartons), steps, {})], 0.006)
  })

  it('stands still past the end of the speeds and stops when told to', { timeout: 60000 }, async () => {
    const SCRIPT = `oip Decks {
      output speed: [real; 1] = "";
      state t: number = 0;
      next t = t + dt();
      write speed[0] = t < 1 ? 0.2 : 0;
      component rowPose { row: "deck", speedFrom: "speed" };
    }`
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, 2 * HZ, {})
    near(native.at[0]!, [-1, TOP + HALF, 0], 0.012)
    near(native.at[1]!, [1, TOP + HALF, 0.2], 0.003)
    agree(native, [reference(oip, 2 * HZ, {})], 0.006)
  })
})

describe('a gripper on each item of a row', () => {
  it('lifts what it holds and says which items hold a load', { timeout: 60000 }, async () => {
    const links = [
      { name: 'table', shape: { kind: 'box', size: [2, 0.04, 0.6] }, offset: [0, -0.02, 0] },
      { name: 'cup', shape: { kind: 'box', size: [0.08, 0.02, 0.08] }, offset: [0, 0.13, 0],
        grip: { zone: { size: [0.1, 0.08, 0.1], offset: [0, -0.04, 0] } },
        array: { copies: 3, step: [0.6, 0, 0], centered: true, posable: true } },
    ]
    // cups 0 and 2 close at once, the middle one stays open, and nothing is under cup 2
    const cartons = [carton('held', -0.6, 0), carton('left', 0, 0)]
    const SCRIPT = `oip Cups {
      output height: [real; 3] = "";
      output close: [bool; 3] = "";
      output holding: [bool; 3] = "Holding";
      state t: number = 0;
      next t = t + dt();
      for i in 0..3 { write height[i] = 0.13 + 0.1 * max(0, t - 0.5); }
      write close = [true, false, true];
      component rowPose { row: "cup", yFrom: "height", gripFrom: "close", holdingTagParam: "holding" };
    }`
    const JS = `let t = 0; definePart({ params: {}, step(ctx) {
      for (let i = 0; i < 3; i++) {
        ctx.setSubPose('cup', { position: [0.6 * (i - 1), 0.13 + 0.1 * Math.max(0, t - 0.5), 0] }, i)
        ctx.setGrip('cup', i !== 1, i)
      }
      t += ctx.dt
    } })`
    const steps = 2.5 * HZ
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, steps, {})
    near(native.at[0]!, [-0.6, TOP + HALF + 0.2, 0], 0.01)
    near(native.at[1]!, [0, TOP + HALF, 0], 0.003)
    const held = { 'Holding[0]': true, 'Holding[1]': false, 'Holding[2]': false }
    expect(native.tags).toMatchObject(held)
    const second = reference(oip, steps, {})
    expect(second.tags).toMatchObject(held)
    agree(native, [second, reference(scene(bed(JS, links), cartons), steps, {})], 0.006)
  })
})

describe('a vehicle driven by its script', () => {
  const links = [{ name: 'deck', shape: { kind: 'box', size: [1, 0.04, 1] }, offset: [0, -0.02, 0] }]

  it('drives the way it faces and carries its load', { timeout: 60000 }, async () => {
    // speeds up to 0.5 m/s in 1 s and holds it for 2 s: 0.25 + 1 m, along the 30 degrees it was placed at
    const cartons = [carton('load', 0, 0)]
    const SCRIPT = `oip Cart {
      output speed: real = "";
      output turn: real = "";
      output x: real = "X";
      output z: real = "Z";
      output heading: real = "Heading";
      output first: real = "First";
      state v: number = 0;
      state begun: bool = false;
      state start: number = 0;
      next v = approach(v, 0.5, 0.5 * dt());
      next begun = true;
      next start = begun ? start : previous(heading);
      write speed = v;
      write turn = 0;
      write first = start;
      component vehicle { forwardFrom: "speed", turnFrom: "turn", unit: "deg", xTagParam: "x", zTagParam: "z", headingTagParam: "heading" };
    }`
    const JS = `let v = 0; definePart({ params: {}, step(ctx) {
      v = Math.min(0.5, v + 0.5 * ctx.dt); ctx.drive(v, 0)
    } })`
    const steps = 3 * HZ
    const placed = Math.PI / 6
    const oip = scene(bed(SCRIPT, links), cartons, placed)
    const native = await rust(oip, steps, {})
    const [x, z] = [1.25 * Math.cos(placed), -1.25 * Math.sin(placed)]
    near(native.at[0]!, [x, TOP + HALF, z], 0.015)
    const second = reference(oip, steps, {})
    for (const { tags } of [native, second]) {
      expect(tags.X).toBeCloseTo(x, 2)
      expect(tags.Z).toBeCloseTo(z, 2)
      expect(tags.Heading).toBeCloseTo(30, 5)
      expect(tags.First).toBeCloseTo(30, 5)
    }
    agree(native, [second, reference(scene(bed(JS, links), cartons, placed), steps, {})], 0.01)
  })

  it('turns counterclockwise from above', { timeout: 60000 }, async () => {
    // a quarter turn at 30 degrees a second takes a load at +X round to -Z
    const cartons = [carton('load', 0.3, 0)]
    const SCRIPT = `oip Turner {
      output speed: real = "";
      output turn: real = "";
      state t: number = 0;
      next t = t + dt();
      write speed = 0;
      write turn = t < 3 - dt() / 2 ? 30 : 0;
      component vehicle { forwardFrom: "speed", turnFrom: "turn", unit: "deg" };
    }`
    const oip = scene(bed(SCRIPT, links), cartons)
    const native = await rust(oip, 3.5 * HZ, {})
    near(native.at[0]!, [0, TOP + HALF, -0.3], 0.02)
    agree(native, [reference(oip, 3.5 * HZ, {})], 0.01)
  })

  it('turns to a point behind it and stops on it', { timeout: 60000 }, async () => {
    const SCRIPT = `oip Shuttle {
      output toX: real = "";
      output toZ: real = "";
      output x: real = "X";
      output z: real = "Z";
      param speed: number = 0.5;
      param rate: number = 90;
      write toX = -1;
      write toZ = 1;
      component vehicle { xFrom: "toX", zFrom: "toZ", speedParam: "speed", turnRateParam: "rate", unit: "deg", xTagParam: "x", zTagParam: "z" };
    }`
    const oip = scene(bed(SCRIPT, links), [])
    // 135 degrees at 90 a second, then 1.41 m at 0.5 m/s, is 4.3 s at most
    for (const { tags } of [await rust(oip, 5 * HZ, {}), reference(oip, 5 * HZ, {})]) {
      expect(tags.X).toBeCloseTo(-1, 3)
      expect(tags.Z).toBeCloseTo(1, 3)
    }
    // it cannot have covered the distance at its top speed by then
    const early = await rust(oip, 2 * HZ, {})
    expect(Math.hypot(Number(early.tags.X), Number(early.tags.Z))).toBeLessThan(1)
  })
})

describe('what the checks refuse', () => {
  const row = (extra: object) => [{ name: 'item', shape: { kind: 'box', size: [0.2, 0.04, 0.2] }, offset: [0, 0, 0],
    array: { copies: 2, step: [0.5, 0, 0], posable: true }, ...extra }]
  const problems = (script: string, links: object[]) => {
    const manifest = { id: 'test.bed', name: 'Bed', geometry: { kind: 'rig', links, joints: [] } } as unknown as PackageManifest
    const result = validatePart(manifest, script)
    return result.ok ? '' : result.diagnostics.map(d => d.message).join('\n')
  }
  const belts = 'oip A { output v: [real; 2] = ""; write v = [0, 0]; component rowPose { row: "item", speedFrom: "v" }; }'
  const grips = 'oip A { output v: [bool; 2] = ""; write v = [true, true]; component rowPose { row: "item", gripFrom: "v" }; }'

  it('needs a belt or a gripper on the item it commands', () => {
    expect(problems(belts, row({}))).toMatch(/conveys/)
    expect(problems(belts, row({ conveys: true }))).toBe('')
    expect(problems(grips, row({}))).toMatch(/needs a grip/)
    expect(problems(grips, row({ grip: { radius: 0.05 } }))).toBe('')
  })

  it('needs both speeds, or a point with its limits', () => {
    expect(problems('oip A { output v: real = ""; write v = 1; component vehicle { forwardFrom: "v" }; }', row({})))
      .toMatch(/forwardFrom and turnFrom/)
  })
})
