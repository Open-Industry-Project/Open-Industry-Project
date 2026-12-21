import initContacts from './contactModule'
import {RigidWorld, type Body} from './rigidWorld'
import type {Quat,Vec3} from '../core/rig/rigPose'
import { describe, expect, it } from 'vitest'
import { BELT_FRICTION, BOX_FRICTION, DEFAULT_SIM_HZ } from '../core/types'

const J = await initContacts()
const DT = 1 / DEFAULT_SIM_HZ
const G = 9.81
const GROUND_FRICTION = 0.6 // mirrors bodyFactory.ts
const DECK_END_X = 8 // deck runs to +/- this in x
const GROUND_TOP_Y = -1 // 1 m below the deck top, so a discharge is a real drop

// the solver's default combine is the geometric mean, so this is the traction coefficient available
// between cargo and a belt deck. Every closed-form number below is derived from it.
const MU = Math.sqrt(BELT_FRICTION * BOX_FRICTION)
/** peak tangential force a belt can transmit to a resting mass, N */
const tractionN = (mass: number): number => MU * mass * G
/** traction-limited acceleration of cargo being picked up by a faster belt, m/s^2 */
const PICKUP_ACCEL = MU * G
/** the incline angle at which cargo starts to slide on a stopped belt, rad */
const SLIP_ANGLE = Math.atan(MU)

// Cargo geometry used throughout: the shipped 0.6 x 0.4 x 0.4 m, 10 kg box.
const HX = 0.3, HY = 0.2, HZ = 0.2, MASS = 10
/**
 * Lever arm central friction uses for the torsional friction budget. It sums |r| * lambda_n over the manifold
 * points, and its box-vs-box manifold reduction parks all four points on the footprint corners -
 * so the arm is the corner radius, not the area-mean a real pressure patch integrates to.
 */
const CORNER_RADIUS = Math.hypot(HX, HZ)
/**
 * Lever arm the pressure model uses (the fork's patches/README.md): 0.92 of the footprint's radius of gyration, about
 * 0.19 m for this box, about half the corner radius.
 */
const PRESSURE_LEVER = 0.92 * Math.sqrt((4 * HX * HX + 4 * HZ * HZ) / 12)

// Native ConveyorContactListener facet table, mirroring conveyorthe solver.ts. A body advertises its block in
// its slot range in the drive registry.
interface Opts {
  beltSpeed?: number
  pressure?: boolean
  inclineRad?: number
  allowSleeping?: boolean
  nativeSurfaceNormal?: Vec3
  arc?: { omega: number; cx: number; cz: number }
}

type Harness = ReturnType<typeof harness>

function harness(o: Opts = {}) {
  const system = new RigidWorld(J)
  if (o.pressure === false) J.reference_friction(system.world)
  const moving: Body[] = []
  const incline = o.inclineRad ?? 0
  const tilt: Quat = [0, 0, Math.sin(incline / 2), Math.cos(incline / 2)]
  const onPlane = ([x,y,z]: Vec3): Vec3 =>
    [x*Math.cos(incline)-y*Math.sin(incline), x*Math.sin(incline)+y*Math.cos(incline), z]
  const addStatic = (half: Vec3, position: Vec3, friction: number, rotation: Quat = [0,0,0,1]) =>
    system.add({ kind:'fixed', shape:[{kind:'box',half}], position, rotation, friction })
  addStatic([80, 0.5, 80], [0, GROUND_TOP_Y - 0.5, 0], GROUND_FRICTION)
  const deck = addStatic([DECK_END_X, 0.25, 1], onPlane([0,-0.25,0]), BELT_FRICTION, tilt)
  const drive = (v: number, omega = 0, cx = 0, cz = 0) => {
    system.reserveDrives(1).set([omega ? 2 : 1, ...onPlane([v,0,0]), omega, cx, cz,
      ...(o.nativeSurfaceNormal ?? [0,1,0]), 1, 0, 0])
  }
  drive(o.beltSpeed ?? 0, o.arc?.omega, o.arc?.cx, o.arc?.cz)
  system.deck(deck.id, 0, 1)
  return {
    system,
    blocker(x: [number,number], y: [number,number], z: [number,number], friction = GROUND_FRICTION) {
      addStatic([x,y,z].map(([a,b]) => (b-a)/2) as Vec3, [x,y,z].map(([a,b]) => (a+b)/2) as Vec3, friction)
    },
    cargo(half: Vec3, pos: Vec3, mass = MASS) {
      const b = system.add({ kind:'dynamic', shape:[{kind:'box',half}], position:onPlane(pos), rotation:tilt, mass, friction:BOX_FRICTION })
      moving.push(b)
      return b
    },
    step(seconds: number, each?: (t: number) => void) {
      for (let n = Math.round(seconds / DT), i = 0; i < n; i++) {
        if (o.allowSleeping === false) for (const b of moving) system.wake(b.id)
        system.step(DT)
        each?.((i + 1) * DT)
      }
    },
    setBelt: (v: number) => drive(v),
    setArc: (omega: number,cx = 0,cz = 0) => drive(0,omega,cx,cz),
    activate: (b: Body) => system.wake(b.id),
    destroy: () => system.dispose(),
  }
}

it('tracks disjoint rows of one body through a wake, move and sleep between snapshots', () => {
  const h = harness()
  const a = h.cargo([0.1, 0.1, 0.1], [0, 1, 0])
  const b = h.cargo([0.1, 0.1, 0.1], [2, 1, 0])
  const rows = Array.from({ length: 34 }, (_, i) => ({
    key: i === 0 || i === 31 || i === 33 ? a.id : b.id, local: null,
  }))
  const tracked = new Float32Array(rows.length * 7), changes = new Uint32Array(rows.length+1)
  const fill = (init = false) => h.system.sample(rows, init, tracked, changes)
  const reference = () => new Float32Array(rows.flatMap(({ key }) => {
    const body = h.system.body(key)!
    return [...body.position,...body.rotation]
  }))
  try {
    h.system.sleep(a.id)
    expect(fill(true)).toBe(rows.length)
    expect(fill()).toBe(0)
    h.system.place(a.id, [3,2,1], null)
    h.system.sleep(a.id)
    expect(fill()).toBe(3)
    expect([...changes.slice(0,3)]).toEqual([0,31,33])
    expect(fill()).toBe(0)
    expect(tracked).toEqual(reference())
    h.activate(a)
    h.step(0.2)
    fill()
    expect(tracked).toEqual(reference())
  } finally {
    h.destroy()
  }
})

const yawDeg = (b: Body): number => {
  const q = b.rotation
  const x = q[0], y = q[1], z = q[2], w = q[3]
  return (Math.atan2(2 * (w * y + x * z), 1 - 2 * (y * y + z * z)) * 180) / Math.PI
}
/** tilt of the body's up axis away from world up, degrees */
const tiltDeg = (b: Body): number => {
  const q = b.rotation
  const x = q[0], z = q[2]
  return (Math.acos(Math.max(-1, Math.min(1, 1 - 2 * (x * x + z * z)))) * 180) / Math.PI
}

const SLOW = { timeout: 30000 }

// ---------------------------------------------------------------------------------------------
describe('closed form: what a belt can do to cargo', () => {
  it('picks cargo up at the traction-limited rate mu*g', SLOW, () => {
    // Cargo at rest on a belt already running: the deck slips under it, so friction saturates and
    // the box accelerates at exactly mu*g until it matches belt speed. This one number validates
    // the friction combine, gravity and the surface-velocity drive together.
    const h = harness({ beltSpeed: 1.5 })
    const box = h.cargo([HX, HY, HZ], [-2, HY + 0.001, 0])
    let tLow = -1
    let tHigh = -1
    h.step(2, (t) => {
      const v = box.linear[0]
      if (tLow < 0 && v >= 0.2) tLow = t
      if (tHigh < 0 && v >= 1.2) tHigh = t
    })
    expect(tLow).toBeGreaterThan(0)
    expect(tHigh).toBeGreaterThan(tLow)
    const measured = 1.0 / (tHigh - tLow)
    // PICKUP_ACCEL = 5.80 m/s^2 for belt 0.7 / box 0.5
    expect(measured).toBeGreaterThan(PICKUP_ACCEL * 0.85)
    expect(measured).toBeLessThan(PICKUP_ACCEL * 1.15)
    h.destroy()
  })

  it('carries matched cargo at belt speed with no creep', SLOW, () => {
    const h = harness({ beltSpeed: 1.5 })
    const box = h.cargo([HX, HY, HZ], [-6, HY + 0.001, 0])
    h.step(2) // let it match
    const samples: number[] = []
    h.step(1.5, () => samples.push(box.linear[0]))
    const mean = samples.reduce((a, b) => a + b, 0) / samples.length
    expect(Math.abs(mean - 1.5)).toBeLessThan(0.02)
    h.destroy()
  })

  it('holds on an incline below the slip angle and slides above it', SLOW, () => {
    // Coulomb: cargo holds iff tan(theta) < mu. SLIP_ANGLE = 30.6 deg here, so 20 deg must hold and
    // 40 deg must slide. Asserting both sides pins the coefficient, not just "friction exists".
    expect((SLIP_ANGLE * 180) / Math.PI).toBeGreaterThan(20)
    expect((SLIP_ANGLE * 180) / Math.PI).toBeLessThan(40)

    const below = harness({ inclineRad: (20 * Math.PI) / 180 })
    const held = below.cargo([HX, HY, HZ], [0, HY + 0.001, 0])
    const y0 = held.position[1]
    below.step(2)
    expect(Math.abs(held.position[1] - y0)).toBeLessThan(0.02)
    below.destroy()

    const above = harness({ inclineRad: (40 * Math.PI) / 180 })
    const slid = above.cargo([HX, HY, HZ], [0, HY + 0.001, 0])
    const y1 = slid.position[1]
    above.step(2)
    expect(y1 - slid.position[1]).toBeGreaterThan(0.2) // ran away downhill
    above.destroy()
  })
})

// ---------------------------------------------------------------------------------------------
describe('spin while sliding (the OIP pressure model)', () => {
  it('separates the distributed and central contact models', () => {
    expect(typeof J.reference_friction).toBe('function')
    expect(typeof J.change).toBe('function')
  })

  /**
   * Stall cargo against a frictionless narrow post on the lane centreline, then probe it with a yaw
   * torque and report how far it turned.
   *
   * The post matters. A box stalled flush against a flat wall cannot rotate about its centre without
   * driving a front corner into that wall, so a wall blocks yaw geometrically and the probe measures
   * nothing about friction. A narrow centreline post still blocks linear travel (so the belt slides
   * under the box) while leaving yaw free, which is what isolates the friction behaviour. Frictionless
   * so the post itself adds no resistance, and centred so it adds no torque of its own.
   */
  function yawUnderTorque(pressure: boolean, torque: number, beltSpeed: number): number {
    const h = harness({ beltSpeed, pressure, allowSleeping: false })
    h.blocker([3.0, 3.4], [-0.2, 0.9], [-0.03, 0.03], 0)
    const box = h.cargo([HX, HY, HZ], [2.6, HY + 0.001, 0])
    h.step(1.5) // settle against the post
    const before = yawDeg(box)
    h.step(2, () => h.system.torqueImpulse(box.id,[0,torque*DT,0]))
    const after = yawDeg(box)
    h.destroy()
    return Math.abs(after - before)
  }

  it('lets a box the belt slides under turn, where central friction holds it', SLOW, () => {
    // Sliding and spinning draw on one friction limit, so a box the belt is already sliding under has little left
    // to resist yaw. A torque at a quarter of central friction's torsional limit turns it with the pressure model
    // (measured ~37 deg) and does not budge it on central friction, which clamps the two apart.
    const probe = 0.25 * tractionN(MASS) * CORNER_RADIUS // ~5.2 N.m
    expect(yawUnderTorque(true, probe, 0.5)).toBeGreaterThan(10)
    expect(yawUnderTorque(false, probe, 0.5)).toBeLessThan(0.5)
  })

  it('still resists yaw when the belt is not slipping (static grip is intact)', SLOW, () => {
    // The joint limit must not degenerate into "cargo spins freely". With the deck stopped nothing slides, so the
    // whole torsional limit stands. Same rig, same probe torque, belt off: the control for the test above.
    const probe = 0.25 * tractionN(MASS) * CORNER_RADIUS
    expect(yawUnderTorque(true, probe, 0)).toBeLessThan(0.5)
  })

  it('takes the torsional budget over the footprint, where central friction takes it at the corners', SLOW, () => {
    // Central friction puts every contact point at the footprint's corner radius (0.361 m); a pressure patch integrates to
    // about 0.19 m (PRESSURE_LEVER). Riding at belt speed, nothing slipping, so the whole budget resists a torque.
    const stock = tractionN(MASS) * CORNER_RADIUS
    const patch = tractionN(MASS) * PRESSURE_LEVER
    expect(stock).toBeGreaterThan(20)
    expect(stock).toBeLessThan(22)
    const turned = (pressure: boolean, torque: number): number => {
      const h = harness({ beltSpeed: 0.5, pressure, allowSleeping: false })
      const box = h.cargo([HX, HY, HZ], [-6, HY + 0.001, 0])
      h.step(2)
      const before = yawDeg(box)
        h.step(1.5, () => h.system.torqueImpulse(box.id,[0,torque*DT,0]))
        const out = Math.abs(yawDeg(box) - before)
      h.destroy()
      return out
    }
    expect(turned(true, 0.7 * patch)).toBeLessThan(1) // 70% of its own budget cannot turn it
    expect(turned(true, 1.3 * patch)).toBeGreaterThan(10) // 130% does
    expect(turned(false, 1.3 * patch)).toBeLessThan(1) // which central friction's corner budget still holds
  })
})

// ---------------------------------------------------------------------------------------------
describe('the stopped->running edge (what wakeCargoOn has to survive)', () => {
  /**
   * Production leaves the solver's sleeping on, so cargo standing on a stopped deck falls asleep and stops
   * receiving contact callbacks entirely: a surface velocity cannot reach a sleeping body at all.
   * world.ts answers that with an edge-triggered wake of the cargo on the deck that started
   * (`wakeCargoOn`). These tests ask whether that one wake is enough, separately for the two fields a
   * deck can command, because the answer differs and the turntable is the case where it differs.
   */
  const OMEGA = (20 * Math.PI) / 180 // the turntable part's default top rate, 20 deg/s

  interface Started {
    /** did the box actually sleep on the stopped deck? (the precondition the wake exists for) */
    sleptBeforeStart: boolean
    /** seconds after the start at which it fell asleep again, or -1 if it stayed awake */
    sleptAt: number
    /** yaw it turned after the start, degrees (the signal for a torsional drive) */
    turnedDeg: number
    /** distance it travelled after the start, m (the signal for a linear drive) */
    movedM: number
    /** angle its centre swept about the origin (the turntable's axis) after the start, degrees */
    sweptDeg: number
  }

  /** settle cargo on a stopped deck, start the deck, wake the box the way world.ts does, then watch. */
  function afterStart(
    drive: (h: Harness) => void,
    pos: [number, number, number],
    seconds = 4,
    allowSleeping = true,
    wake = true,
  ): Started {
    const h = harness({ allowSleeping })
    const box = h.cargo([HX, HY, HZ], pos)
    h.step(2) // stand on the stopped deck, well past the solver's 0.5 s sleep timer
    const sleptBeforeStart = !box.active
    const y0 = yawDeg(box)
    const p0 = box.position
    const x0 = p0[0], z0 = p0[2]
    drive(h)
    if (wake) h.activate(box) // the deck-start wake, on this one body
    let sleptAt = -1
    h.step(seconds, (t) => { if (sleptAt < 0 && !box.active) sleptAt = t })
    const p1 = box.position
    const out: Started = {
      sleptBeforeStart,
      sleptAt,
      turnedDeg: ((yawDeg(box) - y0 + 540) % 360) - 180,
      movedM: Math.hypot(p1[0] - x0, p1[2] - z0),
      sweptDeg: ((Math.atan2(z0, x0) - Math.atan2(p1[2], p1[0])) * 180) / Math.PI,
    }
    h.destroy()
    return out
  }

  it('without the wake sweep, sleeping cargo ignores a starting deck', SLOW, () => {
    // Skip the ActivateBody sweep and nothing happens, in either field: the box is already asleep when
    // the deck starts, gets no contact callback, and so is never told the surface is moving. It sleeps
    // again on the very first step (0.017 s) and sits there for the whole window: 0 m, 0 deg. Nothing
    // recovers it: a sleeping body's contacts are not re-evaluated, so it never sees the surface move.
    // world.ts `wakeCargoOn` exists for this, so dropping it would not be a micro-optimisation.
    for (const drive of [(h: Harness) => h.setBelt(0.5), (h: Harness) => h.setArc(OMEGA, 0, 0)]) {
      const r = afterStart(drive, [0, HY + 0.001, 0], 4, true, false)
      expect(r.sleptBeforeStart).toBe(true) // the precondition: a resting box does sleep on a stopped deck
      expect(r.sleptAt).toBeLessThan(0.05) // still asleep from the first step
      expect(r.movedM).toBeLessThan(1e-6)
      expect(Math.abs(r.turnedDeg)).toBeLessThan(1e-6)
    }
  })

  it('one wake is enough for a linear start: the box rides away and never re-sleeps', SLOW, () => {
    const r = afterStart((h) => h.setBelt(0.5), [-4, HY + 0.001, 0])
    expect(r.sleptBeforeStart).toBe(true)
    expect(r.sleptAt).toBe(-1) // stayed awake for the whole window
    // 0.5 m/s x 4 s = 2.00 m less the mu*g pickup ramp; measured 1.98 m
    expect(r.movedM).toBeGreaterThan(1.9)
    expect(r.movedM).toBeLessThan(2.0)
  })

  it('one wake is enough for a purely torsional start too (the turntable case)', SLOW, () => {
    // The case the linear tests never reach: a box standing on the arc centre sees zero surface velocity
    // at its own centre of mass and is driven by nothing but the rotational field. Such a body might not
    // break static friction before the solver's 0.5 s sleep timer puts it back down, leaving it unresponsive
    // again: an inferred failure mode for "the plate spun under the load and it stopped
    // tracking". It does not happen: over an 80.00 deg plate turn the box turns 80.00003 deg (3e-5 deg
    // of slip) and never re-sleeps. Rotation registers in the solver's sleep test, which samples points on the
    // body's bounding sphere rather than its linear velocity, so a spinning body keeps itself awake.
    const plateDeg = ((OMEGA * 180) / Math.PI) * 4
    const r = afterStart((h) => h.setArc(OMEGA, 0, 0), [0, HY + 0.001, 0])
    expect(r.sleptBeforeStart).toBe(true)
    expect(r.sleptAt).toBe(-1)
    expect(Math.abs(r.turnedDeg - plateDeg)).toBeLessThan(0.02)
    expect(r.movedM).toBeLessThan(0.001) // a centred load turns in place

    // Control that names sleep as a non-variable: with sleeping disabled outright the same run ends at
    // the same angle to 5 decimal places. Whatever slip the arc field has, it is not a sleep artefact.
    const noSleep = afterStart((h) => h.setArc(OMEGA, 0, 0), [0, HY + 0.001, 0], 4, false)
    expect(Math.abs(noSleep.turnedDeg - r.turnedDeg)).toBeLessThan(0.01)
  })

  it('the arc field leaves an off-centre load behind by its pickup - why the turntable grips its load', SLOW, () => {
    // The characterisation behind the turntable part's grip. A centred load tracks the field exactly (above). An
    // off-centre one has to be brought up to the plate's speed at its radius by friction, so its centre falls behind
    // by the pickup: at r = 0.9 m it has swept 79.61 deg of an 80.00 deg plate turn, 0.39 deg short, while it turns
    // in yaw with the plate to the last 0.01 deg. The field commands a rate, so that lag is never made up, and it
    // grows with the radius (the pickup distance goes as the square of the speed there).
    // e2e/verify-turntable-square-exit.mjs budgets 0.5 deg for a load leaving the plate, which a field-dragged load
    // only just meets at 0.9 m. That is the argument for the deck gripping its load for the duration of the turn.
    const plateDeg = ((OMEGA * 180) / Math.PI) * 4
    const off = afterStart((h) => h.setArc(OMEGA, 0, 0), [0.9, HY + 0.001, 0])
    expect(off.sleptAt).toBe(-1) // again: awake throughout, so this is slip, not sleep
    const lag = plateDeg - off.sweptDeg
    expect(lag).toBeGreaterThan(0.3) // pinned; measured 0.39 deg
    expect(lag).toBeLessThan(0.5)
    expect(Math.abs(off.turnedDeg - plateDeg)).toBeLessThan(0.02)
    // and it really did travel the arc, so the drive was reaching it: chord = 2r sin(79.6/2 deg) = 1.15 m
    expect(off.movedM).toBeGreaterThan(1.1)
    expect(off.movedM).toBeLessThan(1.2)
  })
})

// ---------------------------------------------------------------------------------------------
describe('conveying behaviour the domain depends on', () => {
  /** drive cargo into an obstruction that blocks only the z >= edgeZ side of the lane */
  function cornerCatch(pressure: boolean, edgeZ: number, beltSpeed = 0.5): { x: number; yaw: number } {
    const h = harness({ beltSpeed, pressure })
    h.blocker([3.0, 4.0], [-0.2, 0.6], [edgeZ, edgeZ + 2])
    const box = h.cargo([HX, HY, HZ], [1.5, HY + 0.001, 0])
    h.step(10)
    const out = { x: box.position[0], yaw: yawDeg(box) }
    h.destroy()
    return out
  }

  it('pivots cargo off a corner catch instead of dead-stopping it', SLOW, () => {
    // The bug this suite was written for: a box whose corner catches a hard edge must rotate off it and
    // carry on. Front face meets the blocker at x = 2.70, so clearing means getting well past that.
    //
    // Only the depths that clear reliably are asserted. A block covering half the width (edgeZ = 0) sits on the
    // threshold: the couple driving the pivot is the drive force times the offset of the catch centroid from the
    // centreline, and at half-width that offset is only 0.1 m, the smallest couple of any catch geometry. Whether it
    // clears flips with lane width and belt speed.
    for (const edgeZ of [0.15, 0.1]) {
      const r = cornerCatch(true, edgeZ)
      expect(r.x, `edge at z ${edgeZ}`).toBeGreaterThan(3.5)
      expect(Math.abs(r.yaw), `edge at z ${edgeZ}`).toBeGreaterThan(10)
    }
  })

  it('dead-stops on a corner catch on central friction', SLOW, () => {
    // Confirm that disabling pressure changes this same corner catch.
    const r = cornerCatch(false, 0.1)
    expect(r.x).toBeLessThan(2.8)
    expect(Math.abs(r.yaw)).toBeLessThan(2)
  })

  it('accumulates a line of cargo square against a stop', SLOW, () => {
    // Boxes stalled on a running belt are exactly the state in which the belt slides under them and their spin
    // friction gives way, so this is where it would show up as splay. They must sit square and stay in lane.
    const h = harness({ beltSpeed: 0.5 })
    h.blocker([6.8, 7.2], [-0.2, 0.6], [-0.5, 0.5])
    const boxes = [0, 1, 2, 3, 4, 5].map((i) => h.cargo([HX, HY, HZ], [5.5 - i * 0.75, HY + 0.001, 0]))
    h.step(12)
    for (const b of boxes) {
      expect(Math.abs(yawDeg(b))).toBeLessThan(1)
      expect(Math.abs(b.position[2])).toBeLessThan(0.02)
    }
    h.destroy()
  })

  it('keeps tall cargo upright over a low lip', SLOW, () => {
    // Regression guard on rotational response generally. Scaling cargo inverse inertia at the deck
    // contact also produces the pivot, but topples this box at 90 deg because it loosens pitch/roll
    // along with yaw. Anything reintroducing that fails here.
    for (const lipH of [0.03, 0.05, 0.08]) {
      const h = harness({ beltSpeed: 1.0 })
      h.blocker([3.0, 3.5], [0, lipH], [-2, 2])
      const box = h.cargo([0.2, 0.25, 0.2], [1.0, 0.251, 0])
      let peak = 0
      h.step(6, () => {
        peak = Math.max(peak, tiltDeg(box))
      })
      expect(peak).toBeLessThan(30)
      h.destroy()
    }
  })
})

// ---------------------------------------------------------------------------------------------
describe('characterisation: known simplifications, pinned so we notice if they change', () => {
  it('discharges cargo over the belt end near the statics prediction', SLOW, () => {
    // the solver applies both tangent constraints at one averaged friction point, so traction always acts
    // through the footprint centroid however load is really distributed. Discharge over an edge is
    // where that should show up first. Tipping onset is a statics result (COM crossing the edge, here
    // x = 8) so it should land near that regardless; what a per-contact-point friction model would
    // change is the attitude and lateral behaviour on the way over. Pinned here as the 'before'.
    const h = harness({ beltSpeed: 0.5 })
    const box = h.cargo([HX, HY, HZ], [6.0, HY + 0.001, 0])
    let tipX = Number.NaN
    h.step(10, () => {
      if (Number.isNaN(tipX) && tiltDeg(box) > 5) tipX = box.position[0]
    })
    expect(tipX).toBeGreaterThan(DECK_END_X - 0.5)
    expect(tipX).toBeLessThan(DECK_END_X + 0.5)
    expect(Math.abs(box.position[2])).toBeLessThan(0.1) // went over square, not sideways
    h.destroy()
  })

  it('holds lane and heading on a straight run', SLOW, () => {
    const h = harness({ beltSpeed: 1.0 })
    const box = h.cargo([HX, HY, HZ], [-6, HY + 0.001, 0])
    h.step(6)
    expect(Math.abs(box.position[2])).toBeLessThan(0.005)
    expect(Math.abs(yawDeg(box))).toBeLessThan(1)
    h.destroy()
  })
})

// ---------------------------------------------------------------------------------------------
describe('running-surface gate (the OIP facet normal)', () => {
  it('binds the running-surface normal to the deck', () => {
    expect(typeof J.deck).toBe('function')
    const h = harness({nativeSurfaceNormal:[0,0,1]})
    expect([...h.system.drives.values.slice(7,10)]).toEqual([0,0,1])
    h.destroy()
  })

  /**
   * Press cargo against the deck's side and report how far the deck drags it along the flow.
   *
   * The press is what makes this measure anything: a vertical flank contact carries no normal
   * force of its own, so without one there is no friction for a surface velocity to act through
   * and both answers would be zero. Cargo sits on a frictionless pad so the drag it does pick up
   * is not masked by ground friction, and the pad is separate from the deck so the only driven
   * contact in the scene is the flank itself.
   *
   * This is the diverter-kick geometry from the real bug: cargo pushed sideways off a bed into
   * the flank of the deck beside it, which must wall it rather than sweep it downstream.
   */
  function flankDrag(normal: [number, number, number]): number {
    const h = harness({ beltSpeed: 2, nativeSurfaceNormal: normal })
    const CARGO_HY = 0.35
    const PAD_TOP = -0.6 // cargo then spans y -0.6..0.1, overlapping the deck's -0.5..0 flank
    h.blocker([-8, 8], [GROUND_TOP_Y, PAD_TOP], [1.02, 4], 0)
    const box = h.cargo([HX, CARGO_HY, HZ], [0, PAD_TOP + CARGO_HY, 1 + HZ + 0.001], MASS)
    const x0 = box.position[0]
    h.step(3, () => h.system.impulse(box.id,[0,0,-200*DT]))
    const dx = box.position[0] - x0
    h.destroy()
    return dx
  }

  it('a flank does not convey, while the same deck undeclared does', SLOW, () => {
    // This is what the gate is for, and the A/B that keeps it from going vacuous: one deck, one contact,
    // the declared normal the only difference. Undeclared, the gate is off: surface
    // velocity belongs to the whole solid, so the side of a deck drags cargo as readily as its top.
    const undeclared = flankDrag([0, 0, 0])
    const declared = flankDrag([0, 1, 0])
    expect(undeclared).toBeGreaterThan(0.5) // swept downstream by a face cargo merely leans on
    expect(declared).toBeLessThan(0.05) // walled: held where it was pressed
  })

  it('still conveys the running surface it declares, at the commanded speed', SLOW, () => {
    // The other half: a gate that rejected everything would pass the test above and break the app.
    const h = harness({ beltSpeed: 1, nativeSurfaceNormal: [0, 1, 0] })
    const box = h.cargo([HX, HY, HZ], [-6, HY + 0.001, 0])
    h.step(4)
    expect(box.linear[0]).toBeCloseTo(1, 2)
    h.destroy()
  })

  it('conveys whichever face is declared, not whichever face points up', SLOW, () => {
    // The listener reads the facet's declared vector rather than assuming world up, which is what
    // lets an author drive a side-grip or a squaring face, and what makes the body-local storage
    // meaningful, since a rig link can carry its running surface to any orientation. Declaring the
    // deck's +Z face exactly inverts the pair above: the flank drives, the top does not.
    expect(flankDrag([0, 0, 1])).toBeGreaterThan(0.5)

    const h = harness({ beltSpeed: 1, nativeSurfaceNormal: [0, 0, 1] })
    const box = h.cargo([HX, HY, HZ], [-6, HY + 0.001, 0])
    h.step(4)
    expect(Math.abs(box.linear[0])).toBeLessThan(0.05) // rides an inert deck
    h.destroy()
  })
})
