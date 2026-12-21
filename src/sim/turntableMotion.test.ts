import { afterEach, describe, expect, it } from 'vitest'
import type { ParamValue } from '../core/parts/partApi'
import { create, destroy, error, stepDirect, type BehaviorInput } from './embeddedBehavior'
import { shippedBehavior } from './shippedParts.node'

const D2R = Math.PI / 180
const handles: number[] = []
afterEach(() => {
  for (const handle of handles) destroy(handle)
  handles.length = 0
})

function turntable(overrides: Record<string, ParamValue>, tags: Record<string, number | boolean>, driven: BehaviorInput['driven'] = tags) {
  const params = JSON.stringify(overrides)
  const handle = create(shippedBehavior('turntable-conveyor'), params)
  handles.push(handle)
  function step(pose?: Pick<BehaviorInput, 'position' | 'forward'>) {
    const out = stepDirect(handle, { ...pose, tags, driven }, 1 / 60)
    if (!out) throw Error(error())
    const [x, y, z] = out.surfaceVelocity!
    const arc = out.arc ? { center: { x: out.arc.cx, z: out.arc.cz }, omega: out.arc.omega } : null
    return { joint: out.joints.rotate, sv: { x, y, z }, arc, tags: out.tags, values: out.values, gripped: out.grips.deck === true }
  }
  return { step }
}

describe('Turntable behavior - slew + convey (the committed behavior source)', () => {
  it('wraps the slew delta to ±180°: commanded 350° from 0 takes the −10° path (shortest-path wrap)', () => {
    const t = turntable({ angleTag: 'tt.angle', doneTag: 'tt.done' }, { 'tt.angle': 350 })
    t.step() // seed tick: target = current angle (0) → settled, tag seeded
    const arm = t.step() // first PLC-commanded tick: the deck grips its load and holds still for one tick
    expect(arm.gripped).toBe(true)
    expect(arm.joint!).toBe(0) // …so the host captures the load at the angle the deck is actually at
    let tick = t.step() // motion starts here
    expect(tick.joint!).toBeLessThan(0) // slews negative - the −10° road, not +350
    let lo = tick.joint!
    let hi = tick.joint!
    for (let i = 0; i < 60 && tick.tags['tt.done'] !== true; i++) {
      tick = t.step()
      lo = Math.min(lo, tick.joint!)
      hi = Math.max(hi, tick.joint!)
    }
    expect(tick.tags['tt.done']).toBe(true) // settled well inside the 1 s cap (10° at 45°/s)
    expect(tick.joint!).toBeCloseTo(-10 * D2R, 6) // parked at −10° ≡ 350°
    expect(lo).toBeGreaterThan(-10.001 * D2R) // never overshot …
    expect(hi).toBeLessThan(1e-9) // … and never tried the +350° way
  })

  it('conveys only when settled: the slew holds linear velocity at 0 and spins the platter (arc) instead', () => {
    const t = turntable({ angleTag: 'a', doneTag: 'd' }, { a: 90 })
    const seedTick = t.step() // settled at 0 (target seeds from the current angle) → conveying along +X
    expect(seedTick.arc).toBeNull()
    expect(seedTick.sv!.x).toBeCloseTo(1, 6) // default speed 1 m/s along the deck forward (= part +X at 0°)
    expect(seedTick.sv!.z).toBeCloseTo(0, 6)
    // slewing to 90°: no linear convey. The arc field describes what the plate is doing, and is the fallback
    // for anything the deck grip did not take (cargo that landed mid-turn) - so on the arming tick, with the
    // grip closing and the deck still standing still, it is zero.
    let tick = t.step()
    expect(tick.sv).toEqual({ x: 0, y: 0, z: 0 }) // linear velocity held at 0 (gd hold-until-aligned)
    expect(tick.arc).not.toBeNull()
    expect(tick.arc!.omega).toBe(0) // arming: gripped, but the deck has not moved yet
    expect(tick.arc!.center).toEqual({ x: 0, z: 0 }) // about the part origin (the pivot)
    // …and then the drive ramps, the way a VFD given an acceleration time does. No real deck reaches full
    // speed in one tick, and an instant start tears the load loose before the deck grips it
    const ramp = [t.step().arc!.omega, t.step().arc!.omega, t.step().arc!.omega]
    expect(ramp[0]!).toBeGreaterThan(0)
    expect(ramp[1]!).toBeGreaterThan(ramp[0]!)
    expect(ramp[2]!).toBeGreaterThan(ramp[1]!)
    expect(ramp[2]!).toBeLessThan(20 * D2R) // still climbing toward the 20°/s top rate, not there yet
    for (let i = 0; i < 600 && tick.tags.d !== true; i++) tick = t.step()
    expect(tick.tags.d).toBe(true)
    // settled at 90°: linear convey resumes, along the deck's current forward (+X rotated 90° → −Z)
    expect(tick.arc).toBeNull()
    expect(tick.joint!).toBeCloseTo(90 * D2R, 6)
    expect(tick.sv!.x).toBeCloseTo(0, 6)
    expect(tick.sv!.z).toBeCloseTo(-1, 6)
  })

  it('speedTag (REAL) overrides the speed param for the conveyed velocity (gd speed tag)', () => {
    const tags: Record<string, number | boolean> = { a: 0, s: 2.5 }
    const t = turntable({ angleTag: 'a', speedTag: 's', speed: 1 }, tags)
    const first = t.step() // settled at 0 from the start → conveying
    expect(first.sv!.x).toBeCloseTo(2.5, 6) // the tag, not the 1 m/s param
    tags.s = -1.5 // PLC reverses the rollers
    expect(t.step().sv!.x).toBeCloseTo(-1.5, 6)
  })

  it('reports the commanded FPM and turns about its placed origin', () => {
    const t = turntable({ fpmUnits: true, speedFpmTag: 'fpm', angleTag: 'a' }, { fpm: 150, a: 90 })
    const pose: BehaviorInput = { forward: [0, 0, -1], position: [3, 0, -5] }
    const first = t.step(pose)
    expect(first.sv.z).toBeCloseTo(-150 * 0.00508)
    expect(first.values.speedFpm).toBe(150)
    expect(t.step(pose).arc?.center).toEqual({ x: 3, z: -5 })
  })

  it('seeds the angle tag once at sim start with the current target (gd tag-group init), then read-only', () => {
    const t = turntable({ angleTag: 'a', doneTag: 'd' }, { a: 0 })
    const first = t.step()
    expect(first.tags.a).toBe(0) // the one-shot seed write (a REAL, the current target angle)
    const second = t.step()
    expect('a' in second.tags).toBe(false) // never written again - only the done tag from here on
    expect(second.tags.d).toBe(true)
  })

  it('default (no tags named): starts at the manual deckAngleDeg and holds there', () => {
    const t = turntable({ deckAngleDeg: 45, rotationSpeedDeg: 90 }, {})
    let tick = t.step()
    // the run starts where the stopped scene shows the deck: no turn from 0, nothing gripped, conveying at once
    expect(tick.joint!).toBeCloseTo(45 * D2R, 6)
    expect(tick.gripped).toBe(false)
    expect(tick.arc).toBeNull()
    for (let i = 0; i < 120; i++) tick = t.step()
    expect(tick.joint!).toBeCloseTo(45 * D2R, 6) // parked at the authored angle, not an auto-cycled stop
    // parked = conveying along the rotated deck forward (+X rotated 45°), not the arc-slew field
    expect(tick.arc).toBeNull()
    expect(tick.sv!.x).toBeCloseTo(Math.cos(45 * D2R), 6)
    expect(tick.sv!.z).toBeCloseTo(-Math.sin(45 * D2R), 6)
    // and it holds - a second on it is still 45°, never advancing to a second stop (no self-run)
    for (let i = 0; i < 60; i++) tick = t.step()
    expect(tick.joint!).toBeCloseTo(45 * D2R, 6)
  })

  it('a placed turntable at the defaults sits still (deckAngleDeg 0): no auto-rotation, and never grips', () => {
    const t = turntable({ rotationSpeedDeg: 90 }, {}) // all defaults
    let hi = 0
    let everGripped = false
    for (let i = 0; i < 120; i++) {
      const tick = t.step()
      hi = Math.max(hi, Math.abs(tick.joint ?? 0))
      everGripped = everGripped || tick.gripped
    }
    expect(hi).toBeCloseTo(0, 6) // never turns - a straight cross-feed until commanded, like the built-in
    // a parked plate must not seize what is riding across it: the grip exists only for the turn
    expect(everGripped).toBe(false)
  })

  // The carry. A real turntable holds its load in static contact and hands it over at exactly the deck
  // angle; dragging cargo with a surface-velocity field commands a rate, so slip integrates into the final
  // angle and is never corrected (measured: the same pallet 0.7° out one cycle, 4° the next, and on a bare
  // plate it sometimes stopped tracking entirely). Both ends of the turn are pinned here because getting
  // either wrong adds a step of skew: closing the grip a tick late bakes in one step of rotation, and
  // releasing a tick early drops the load before the final pose is driven onto it.
  it('carries its load: grips one tick before the first move, stays held through the landing tick, then lets go', () => {
    // the deck starts at its authored angle, so the turn is commanded on the angle tag after the first step
    const tags: Record<string, number | boolean> = { a: 0 }
    const t = turntable({ angleTag: 'a', rotationSpeedDeg: 45 }, tags)
    expect(t.step().gripped).toBe(false) // parked at 0: the one step that seeds the tag
    tags.a = 90
    const arm = t.step()
    expect(arm.gripped).toBe(true) // the grip closes…
    expect(arm.joint!).toBe(0) //     …while the deck is still at its start angle
    const first = t.step()
    expect(first.gripped).toBe(true)
    expect(first.joint!).toBeGreaterThan(0) // only now does it turn, with the load already captured

    let tick = first
    for (let i = 0; i < 900 && tick.joint! < 90 * D2R - 1e-9; i++) tick = t.step()
    expect(tick.joint!).toBeCloseTo(90 * D2R, 9) // landed on the commanded angle
    expect(tick.gripped).toBe(true) // still held on the landing tick, so that pose reaches the load
    expect(tick.tags).toEqual({}) // (the angle tag is written once, at the start; no done tag is named)

    // it lets go once the deck has arrived - within a tick or two, since a slew that accumulates exactly
    // onto the target takes one extra tick to register the landing
    let released = t.step()
    for (let i = 0; i < 4 && released.gripped; i++) released = t.step()
    expect(released.gripped).toBe(false)
    expect(released.joint!).toBeCloseTo(90 * D2R, 9) // …and it does not creep on release
    expect(t.step().gripped).toBe(false) // and stays let go while parked
  })

  it('brakes a turn in hand and holds it while its enable is down, waits to begin one, and finishes when it is back', () => {
    const tags: Record<string, number | boolean> = { Ang: 0, En: true }
    const t = turntable({ angleTag: 'Ang', enableTag: 'En', doneTag: 'Done', rotationSpeedDeg: 20 }, tags, { En: true })
    let last = t.step()
    const run = (inputs: Record<string, number | boolean>, steps: number) => {
      Object.assign(tags, inputs)
      for (let s = 0; s < steps; s++) last = t.step()
    }
    const deg = () => (last.joint ?? 0) / D2R
    const done = () => last.tags.Done
    run({ Ang: 0, En: true }, 9)
    expect(done()).toBe(true)
    // commanded while held: it does not begin
    run({ Ang: 90, En: false }, 60)
    expect(deg()).toBe(0)
    expect(done()).toBe(false)
    // enabled: it turns; dropped partway, it stops within a few degrees and holds there
    for (let s = 0; s < 10 * 60 && deg() < 40; s++) run({ Ang: 90, En: true }, 1)
    const atDrop = deg()
    expect(atDrop).toBeGreaterThanOrEqual(40)
    run({ Ang: 90, En: false }, 30)
    const held = deg()
    expect(held - atDrop).toBeGreaterThan(0)
    expect(held - atDrop).toBeLessThan(4)
    run({ Ang: 90, En: false }, 3 * 60)
    expect(deg()).toBe(held)
    expect(done()).toBe(false)
    // back: it finishes the turn
    run({ Ang: 90, En: true }, 10 * 60)
    expect(deg()).toBeCloseTo(90, 3)
    expect(done()).toBe(true)
  })

  it('a named enable tag no program drives does not hold the deck, like every run-style tag', () => {
    const tags: Record<string, number | boolean> = { Ang: 90, En: false }
    // En reads FALSE, but nothing drives it, so the deck is enabled and turns to the commanded angle
    const t = turntable({ angleTag: 'Ang', enableTag: 'En', doneTag: 'Done', rotationSpeedDeg: 20 }, tags, {})
    let last = t.step()
    for (let s = 1; s < 10 * 60; s++) last = t.step()
    expect((last.joint ?? 0) / D2R).toBeCloseTo(90, 3)
  })
})
