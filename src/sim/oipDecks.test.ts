import { describe, expect, it } from 'vitest'
import { bed, carton, deck, HALF, HZ, reference, rust, scene, TOP } from './fixtures/oipBed'

// A bed of several conveying links, each with a drive of its own. The same bed runs in the Rust world and in the
// reference runner, and beside the JavaScript part it replaces. Distances are worked out from speed and time.
const S45 = Math.SQRT1_2

describe('a rig with several conveying links', () => {
  // two lanes that run opposite ways, and a third across the end, turned a quarter turn so its length points along -Z
  const lanes = [
    deck('left', [4, 0.04, 0.5], [0, -0.02, -1]),
    deck('right', [4, 0.04, 0.5], [0, -0.02, 1]),
    deck('cross', [4, 0.04, 0.5], [4, -0.02, 0], [0, S45, 0, S45]),
  ]
  const cartons = [carton('a', -1.5, -1), carton('b', 1.5, 1), carton('c', 4, 1.5)]
  const SCRIPT = `oip Bed {
    param fast: number = 0.6;
    param slow: number = -0.3;
    param rest: number = 0.45;
    input run: bool = "Run";
    output leftOn: bool = "LeftOn";
    output rightOn: bool = "RightOn";
    output travel: real = "Travel";
    component surfaceDrive { deck: "right", speedParam: "slow", runningTagParam: "rightOn" };
    component encoder { distanceTagParam: "travel" };
    component surfaceDrive { deck: "cross", speedParam: "rest" };
    component surfaceDrive { speedParam: "fast", runTagParam: "run", runningTagParam: "leftOn" };
  }`
  const JS = `definePart({ params: {}, step(ctx) {
    if (ctx.readTag('Run')) ctx.setSurfaceVelocity({ x: 0.6, y: 0, z: 0 }); else ctx.setSurfaceVelocity({ x: 0, y: 0, z: 0 })
    ctx.setDeckDrive('right', { speed: -0.3 })
    ctx.setDeckDrive('cross', { speed: 0.45 })
  } })`

  it.each([true, false])('drives each at its own speed (left lane on: %s)', { timeout: 60000 }, async (Run) => {
    const steps = 3 * HZ
    const oip = scene(bed(SCRIPT, lanes), cartons)
    const native = await rust(oip, steps, { Run })
    // measured over the last 2 s: a carton first slips on the belt until friction brings it to speed
    const early = await rust(oip, HZ, { Run })
    const expected = [[Run ? 1.2 : 0, 0], [-0.6, 0], [0, -0.9]] // 2 s at 0.6, -0.3 and 0.45 m/s
    for (const [i, [dx, dz]] of expected.entries()) {
      const [x, y, z] = native.at[i]!
      const position = early.at[i]!
      expect(Math.abs(x! - position[0]! - dx!), `x of carton ${i}`).toBeLessThan(0.005)
      expect(Math.abs(z! - position[2]! - dz!), `z of carton ${i}`).toBeLessThan(0.005)
      expect(y).toBeCloseTo(TOP + HALF, 2)
    }
    expect(native.tags).toMatchObject({ LeftOn: Run, RightOn: true })
    expect(native.tags.Travel).toBeCloseTo(-0.9, 6)

    const runner = reference(oip, steps, { Run })
    expect(runner.tags).toMatchObject({ LeftOn: Run, RightOn: true })
    const js = reference(scene(bed(JS, lanes), cartons), steps, { Run })
    for (const other of [runner, js]) for (let i = 0; i < 3; i++) for (let k = 0; k < 3; k++)
      expect(Math.abs(other.at[i]![k]! - native.at[i]![k]!), `axis ${k} of carton ${i}`).toBeLessThan(0.004)
  })
})

describe('a pop-up wheel sorter', () => {
  const sorter = [
    deck('infeed', [1, 0.04, 0.5], [-0.8, -0.02, 0]),
    deck('centre', [0.6, 0.04, 0.5], [0, -0.02, 0]),
    deck('outfeed', [1, 0.04, 0.5], [0.8, -0.02, 0]),
    deck('spur', [1, 0.04, 0.5], [0, -0.02, -0.75], [0, S45, 0, S45]),
  ]
  const cartons = [carton('a', -1, 0)]
  const script = (angle: string) => `oip Sorter {
    param speed: number = 0.5;
    param spur: number = 0.6;
    input divert: bool = "Divert";
    ${angle}
    component surfaceDrive { speedParam: "speed" };
    component surfaceDrive { deck: "spur", speedParam: "spur" };
  }`
  const TAG = script(`input turn: real = "Turn"; component surfaceDrive { deck: "centre", speedParam: "speed", angleTagParam: "turn" };`)
  // an output with no tag stays inside the part
  const LOCAL = script(`output turn: real = ""; write turn = divert ? 90 : 0;
    component surfaceDrive { deck: "centre", speedParam: "speed", angleFrom: "turn" };`)
  const JS = `definePart({ params: {}, step(ctx) {
    ctx.setSurfaceSpeed([0.5, 0.5, 0.5, 0.6])
    if (ctx.readTag('Divert')) ctx.setDeckDrive('centre', { velocity: { x: 0, y: 0, z: -0.5 } })
  } })`

  it.each([['tag', TAG], ['script output', LOCAL]])('turns the centre wheels with a %s', { timeout: 60000 }, async (_, source) => {
    for (const Divert of [true, false]) {
      const inputs = { Divert, Turn: Divert ? 90 : 0 }
      const oip = scene(bed(source, sorter), cartons)
      const native = await rust(oip, 4 * HZ, inputs)
      const [x, , z] = native.at[0]!
      if (Divert) {
        expect(Math.abs(x!)).toBeLessThan(0.25) // in the spur's lane
        expect(z).toBeLessThan(-1) // carried on by the spur
      } else {
        expect(x).toBeGreaterThan(0.6)
        expect(Math.abs(z!)).toBeLessThan(0.05)
      }
      const runner = reference(oip, 4 * HZ, inputs)
      const js = reference(scene(bed(JS, sorter), cartons), 4 * HZ, inputs)
      for (const other of [runner, js]) {
        expect(Math.abs(other.at[0]![0]! - x!)).toBeLessThan(0.05)
        expect(Math.abs(other.at[0]![2]! - z!)).toBeLessThan(0.05)
      }
    }
  })
})
