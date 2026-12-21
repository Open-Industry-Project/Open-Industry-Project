import { readFileSync } from 'node:fs'
import { shippedBehavior } from './shippedParts.node'
import { describe, expect, it } from 'vitest'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { oipController } from '../core/parts/oipCompiler'
import { createRobot, type RobotJoint } from '../core/robot/robotController'
import type { ParamValue } from '../core/parts/partApi'

// The six-axis robot's jobs, run through its shipped behavior with the
// PLC side played by hand: a command number, an Execute edge, and whatever the job's inputs read. What is pinned
// is the contract a PLC programmer relies on: the job runs its steps in order by itself, Done drops for the job
// and comes back when it is over, the vacuum and outputs follow the steps, a Wait for holds on its input, and
// Enable holds the arm where it is.

const SOURCE = shippedBehavior('six-axis-robot')
const JOINTS = (JSON.parse(readFileSync(new URL('../../examples/parts/six-axis-robot/rig.json', import.meta.url), 'utf8')) as { geometry: { joints: RobotJoint[] } }).geometry.joints
const DT = 1 / 60
const R2D = 180 / Math.PI
const MOVE = 1
const VACUUM = 2
const WAIT = 3
const WAIT_FOR = 4
const SET_OUT = 5

const WAYPOINTS = [
  [0, -45, 90, 25, 75, 0], // 0 home
  [0, -15, 55, 0, 80, 0], // 1 above pick
  [0, -5, 55, 0, 80, 0], // 2 pick
  [90, -15, 55, 0, 80, 0], // 3 above place
]

function robot(overrides: Record<string, ParamValue> = {}) {
  const { def } = instantiatePartScript(SOURCE)
  if (!def?.robot || oipController(def)?.kind !== 'robot') throw new Error('robot behavior did not load')
  const params = resolvePartParams(def.params, {
    commandTag: 'Cmd',
    executeTag: 'Exec',
    doneTag: 'Done',
    waypoints: WAYPOINTS,
    ...overrides,
  })
  const tags: Record<string, number | boolean> = {}
  const reported: Record<string, number | boolean> = {}
  const joints: Record<string, number> = {}
  const grips: Record<string, boolean> = {}
  let exec = false
  let prevExec = false
  // the tags as the last tick left them, for an edge on any tag but Execute
  let before: Record<string, number | boolean> = {}
  // what the vacuum holds, as the sim would report it: how far the load reaches, or undefined for nothing
  const held: { reach: number | undefined } = { reach: undefined }
  // the part holds the robot, as its own step would with ctx.robot.step({ hold: true })
  const hold = { on: false }
  const ctx = {
    params, dt: DT, joints, grips, lamps: {} as Record<string, boolean>,
    setJoint(name: string, value: number) { joints[name] = value },
    setGrip(name: string, on: boolean) { grips[name] = on },
    setEmissive(name: string, on: boolean) { this.lamps[name] = on },
    rising: (t: string) => (t === 'Exec' ? exec && !prevExec : tags[t] === true && before[t] !== true),
    readNumber: (t: string) => Number(tags[t] ?? 0),
    readTag: (t: string) => tags[t] === true,
    // a tag the test sets stands for a program driving it (an enable tag counts only while driven)
    tagDriven: (t: string) => t in tags,
    writeTag: (t: string, v: number | boolean) => { tags[t] = v },
    report: (p: string, v: number | boolean) => { reported[p] = v },
    approach: (c: number, t: number, max: number) => (t - c > max ? c + max : t - c < -max ? c - max : t),
  }
  // the host's controller, over the rig's joints, as sim/embeddedBehavior.ts gives it to the part
  const controller = createRobot(def.robot === true ? {} : def.robot, JOINTS)
  const tick = (): number[] => {
    controller.step(ctx, { heldReach: () => held.reach, hold: hold.on })
    prevExec = exec
    before = { ...tags }
    return ['j1', 'j2', 'j3', 'j4', 'j5', 'j6'].map((j) => joints[j]! * R2D)
  }
  tick()
  return {
    tags, reported, grips, held, hold, tick,
    /** set the command, pulse Execute for one tick, and return the poses of that tick */
    run(cmd: number): number[] {
      tags['Cmd'] = cmd
      exec = true
      const q = tick()
      exec = false
      return q
    },
    /** tick until Done, returning every pose on the way (throws if it never comes) */
    untilDone(limit = 60 * 60): number[][] {
      const poses: number[][] = []
      do {
        poses.push(tick())
        if (poses.length > limit) throw new Error('the job never finished')
      } while (tags['Done'] !== true)
      return poses
    },
  }
}

/** where the arm stands when a one-step job is over */
function robotAt(step: number[]): number[] {
  const r = robot({ jobs: [step] })
  r.run(1)
  return r.untilDone().at(-1)!
}

const near = (q: readonly number[], pose: readonly number[], tol = 0.01) => q.every((v, i) => Math.abs(v - pose[i]!) < tol)

describe('six-axis robot jobs', () => {
  it('runs a job by number, all of its moves, and reports Done only when it is over', () => {
    const r = robot({ jobs: [[1, MOVE, 1, 0], [1, MOVE, 3, 0]], jobNames: 'Swing' })
    expect(r.tags['Done']).toBe(false) // no job has ended yet
    r.run(1)
    expect(r.tags['Done']).toBe(false)
    const poses = r.untilDone()
    expect(poses.some((q) => near(q, WAYPOINTS[1]!, 0.05))).toBe(true) // it stopped on the first move's pose
    expect(near(poses.at(-1)!, WAYPOINTS[3]!)).toBe(true)
  })

  it('moves a step at its own share of the joint speed, and a step with no speed at all of it', () => {
    // home to above place turns j1 90 degrees; the joint speed is 120 deg/s
    const run = (step: number[]): { ticks: number; top: number } => {
      const r = robot({ jobs: [step] })
      const poses = [r.run(1), ...r.untilDone()]
      const top = Math.max(...poses.slice(1).map((q, i) => Math.abs(q[0]! - poses[i]![0]!) / DT))
      return { ticks: poses.length, top }
    }
    const full = run([1, MOVE, 3, 0, 100])
    expect(full.top).toBeCloseTo(120, 0)
    // a row written before a Move had a speed, and one padded with 0 on load, run as they did
    expect(run([1, MOVE, 3, 0])).toEqual(full)
    expect(run([1, MOVE, 3, 0, 0])).toEqual(full)
    const half = run([1, MOVE, 3, 0, 50])
    expect(half.top).toBeCloseTo(60, 0)
    expect(half.ticks).toBeGreaterThan(full.ticks * 1.5)
    expect(near([...robotAt([1, MOVE, 3, 0, 50])], WAYPOINTS[3]!)).toBe(true)
  })

  it('runs its first job on Execute alone when no command tag is named', () => {
    const r = robot({ commandTag: '', jobs: [[1, MOVE, 3, 0], [2, MOVE, 1, 0]] })
    r.run(0)
    expect(r.tags['Done']).toBe(false)
    expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
    // with no jobs and no tag, Execute still moves to the first waypoint row, as before
    const bare = robot({ commandTag: '', pose: [WAYPOINTS[3]!] })
    bare.run(0)
    expect(near(bare.untilDone().at(-1)!, WAYPOINTS[0]!)).toBe(true)
  })

  it('ignores a command with no job behind it, and a waypoint number once it has jobs', () => {
    const r = robot({ jobs: [[1, MOVE, 3, 0]] })
    for (const cmd of [0, 2, -1]) {
      r.run(cmd)
      expect(r.tags['Done']).toBe(false)
    }
    expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true)
  })

  it('switches its own vacuum on its steps, and ignores the vacuum tag while it has jobs', () => {
    const r = robot({ gripperTag: 'Vac', jobs: [[1, MOVE, 2, 0], [1, VACUUM, 1, 0], [1, MOVE, 1, 0], [1, VACUUM, 0, 0]] })
    r.tags['Vac'] = true
    r.tick()
    expect(r.grips['gripper']).toBe(false)
    r.run(1)
    let heldWhileLifting = false
    let tick = 0
    do {
      const q = r.tick()
      if (r.grips['gripper'] && !near(q, WAYPOINTS[2]!, 0.05)) heldWhileLifting = true
      if (++tick > 3600) throw new Error('never finished')
    } while (r.tags['Done'] !== true)
    expect(heldWhileLifting).toBe(true)
    expect(r.grips['gripper']).toBe(false) // released by the last step
  })

  it('waits the time a Wait step says, and only then moves on', () => {
    const r = robot({ jobs: [[1, WAIT, 0.5, 0], [1, MOVE, 1, 0]] })
    r.run(1)
    const poses = r.untilDone()
    const firstMoved = poses.findIndex((q) => !near(q, WAYPOINTS[0]!, 1e-6))
    expect(firstMoved * DT).toBeGreaterThanOrEqual(0.5 - DT)
    expect(firstMoved * DT).toBeLessThan(0.5 + 3 * DT)
  })

  it('holds on a Wait for until its input reads the state it wants, and sets its outputs', () => {
    const r = robot({
      in2Tag: 'PalletIn',
      out1Tag: 'TableClear',
      jobs: [[1, SET_OUT, 0, 1], [1, WAIT_FOR, 1, 1], [1, MOVE, 1, 0], [1, SET_OUT, 0, 0]],
    })
    r.run(1)
    for (let i = 0; i < 60; i++) r.tick()
    expect(r.tags['TableClear']).toBe(true)
    expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true) // still waiting: nothing moved
    expect(r.tags['Done']).toBe(false)
    r.tags['PalletIn'] = true
    r.untilDone()
    expect(r.tags['TableClear']).toBe(false)
  })

  it('brakes to a stop and holds while not enabled, then carries on from there', () => {
    const r = robot({ enableTag: 'Safe', jobs: [[1, MOVE, 3, 0]] })
    r.tags['Safe'] = true
    r.run(1)
    for (let i = 0; i < 40; i++) r.tick() // under way
    r.tags['Safe'] = false
    let prev = r.tick()
    let still = 0
    for (let i = 0; i < 120; i++) {
      const q = r.tick()
      still = q.every((v, j) => v === prev[j]) ? still + 1 : 0
      prev = q
    }
    expect(still).toBeGreaterThan(30) // it came to rest...
    expect(near(prev, WAYPOINTS[3]!, 1)).toBe(false) // ...short of the pose
    expect(r.tags['Done']).toBe(false)
    r.tags['Safe'] = true
    expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
  })

  it('blends a pass-through move into the next without stopping, within the joints speed and accel budget', () => {
    const accel = 240
    const r = robot({ accel, speed: 60, jobs: [[1, MOVE, 1, 1], [1, MOVE, 3, 0]] })
    r.run(1)
    const poses = r.untilDone()
    // never at rest between the two moves: a stop would show as a tick with no motion at all
    const firstMoving = poses.findIndex((q, i) => i > 0 && q.some((v, j) => v !== poses[i - 1]![j]))
    const stoppedMidway = poses.slice(firstMoving + 1, -1).some((q, i) => q.every((v, j) => Math.abs(v - poses[firstMoving + i]![j]!) < 1e-9))
    expect(stoppedMidway).toBe(false)
    // no joint jumps: the speed hands over (each move stays within accel; overlapped, at most twice that), and the
    // speed limit holds through the corner
    let peakV = 0
    let peakA = 0
    for (let i = 2; i < poses.length; i++) {
      for (let j = 0; j < 6; j++) {
        const v1 = (poses[i]![j]! - poses[i - 1]![j]!) / DT
        const v0 = (poses[i - 1]![j]! - poses[i - 2]![j]!) / DT
        peakV = Math.max(peakV, Math.abs(v1))
        if (i < poses.length - 2) peakA = Math.max(peakA, Math.abs(v1 - v0) / DT)
      }
    }
    expect(peakV).toBeLessThanOrEqual(60 + 1e-6)
    expect(peakA).toBeLessThanOrEqual(2 * accel + 1)
  })

  it('reports the job row being run, and -1 when idle', () => {
    const r = robot({ jobs: [[1, MOVE, 1, 0], [2, WAIT, 1, 0], [1, WAIT, 0.3, 0]] })
    expect(r.reported['jobs']).toBe(-1)
    r.run(1)
    expect(r.reported['jobs']).toBe(0)
    let sawWait = false
    do {
      r.tick()
      if (r.reported['jobs'] === 2) sawWait = true // job 1's second step is table row 2, past job 2's row
    } while (r.tags['Done'] !== true)
    expect(sawWait).toBe(true)
    expect(r.reported['jobs']).toBe(-1)
  })

  it('ends a job at a step whose waypoint is gone, rather than guessing a pose', () => {
    const r = robot({ jobs: [[1, MOVE, -1, 0], [1, MOVE, 3, 0]] })
    r.run(1)
    r.untilDone()
    expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true)
  })

  describe('status and fault', () => {
    const STATUS = { readyTag: 'Ready', busyTag: 'Busy', homeTag: 'Home' }
    const FAULT = { faultTag: 'Fault', resetTag: 'Reset' }
    const ticks = (r: ReturnType<typeof robot>, count: number): void => {
      for (let i = 0; i < count; i++) r.tick()
    }

    it('reads Ready and At home while idle at home, Busy for the whole job, and At home again only once back', () => {
      const r = robot({ ...STATUS, jobs: [[1, MOVE, 3, 1], [1, MOVE, 0, 0]] })
      expect([r.tags['Ready'], r.tags['Busy'], r.tags['Home']]).toEqual([true, false, true])
      r.run(1)
      let homeMidJob = 0
      do {
        r.tick()
        expect(r.tags['Busy']).toBe(r.tags['Done'] !== true)
        expect(r.tags['Ready']).toBe(r.tags['Done'])
        if (r.tags['Done'] !== true && r.tags['Home'] === true) homeMidJob++
      } while (r.tags['Done'] !== true)
      // the arm leaves home within a tick or two of the Execute and is away for the rest of the job
      expect(homeMidJob).toBeLessThan(3)
      expect(r.tags['Home']).toBe(true)
    })

    it('is not At home standing anywhere else, and is on a joint a whole turn from the taught angle', () => {
      const away = robot({ ...STATUS, jobs: [[1, MOVE, 3, 0]] })
      away.run(1)
      away.untilDone()
      expect(away.tags['Home']).toBe(false)
      const turned = robot({ ...STATUS, pose: [[0, -45, 90, 25, 75, 360]] })
      expect(turned.tags['Home']).toBe(true)
    })

    it('is not Ready while not enabled', () => {
      const r = robot({ ...STATUS, enableTag: 'Safe' })
      r.tags['Safe'] = false
      r.tick()
      expect(r.tags['Ready']).toBe(false)
      r.tags['Safe'] = true
      r.tick()
      expect(r.tags['Ready']).toBe(true)
    })

    it('held by its part, brakes to a stop and is not Ready, then carries on', () => {
      const r = robot({ ...STATUS, jobs: [[1, MOVE, 3, 0]] })
      r.run(1)
      ticks(r, 40)
      r.hold.on = true
      ticks(r, 120)
      const stopped = r.tick()
      expect(r.tick()).toEqual(stopped)
      expect(near(stopped, WAYPOINTS[3]!)).toBe(false)
      expect([r.tags['Ready'], r.tags['Busy']]).toEqual([false, true])
      r.hold.on = false
      expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
      r.hold.on = true
      r.tick()
      expect(r.tags['Ready']).toBe(false)
    })

    it('faults on a Wait for that runs past its limit, and holds the fault until Reset', () => {
      const r = robot({ ...STATUS, ...FAULT, in1Tag: 'PalletIn', jobs: [[1, WAIT_FOR, 0, 1, 0.5], [1, MOVE, 3, 0]] })
      r.run(1)
      ticks(r, 20)
      expect(r.tags['Fault']).toBe(false)
      ticks(r, 20)
      expect([r.tags['Fault'], r.tags['Done'], r.tags['Ready'], r.tags['Busy']]).toEqual([true, false, false, false])
      // the job stopped at the step that failed
      expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true)
      // Execute is ignored while in fault
      r.tags['PalletIn'] = true
      r.run(1)
      ticks(r, 30)
      expect(r.tags['Fault']).toBe(true)
      expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true)
      r.tags['Reset'] = true
      r.tick()
      // the job that failed did not finish, so Done stays false until one does
      expect([r.tags['Fault'], r.tags['Done'], r.tags['Ready']]).toEqual([false, false, true])
      r.run(1)
      expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
    })

    it('stops the limit clock of a Wait for while not enabled', () => {
      const r = robot({ ...FAULT, enableTag: 'Safe', in1Tag: 'PalletIn', jobs: [[1, WAIT_FOR, 0, 1, 0.5]] })
      r.tags['Safe'] = true
      r.run(1)
      ticks(r, 10)
      r.tags['Safe'] = false
      ticks(r, 120)
      expect(r.tags['Fault']).toBe(false)
      r.tags['Safe'] = true
      ticks(r, 40)
      expect(r.tags['Fault']).toBe(true)
    })

    it('never faults a Wait for with no limit', () => {
      const r = robot({ ...FAULT, in1Tag: 'PalletIn', jobs: [[1, WAIT_FOR, 0, 1]] })
      r.run(1)
      ticks(r, 60 * 30)
      expect([r.tags['Fault'], r.tags['Done']]).toEqual([false, false])
    })

    it('faults on a checked Vacuum that lifted nothing, and passes one as soon as it holds', () => {
      const jobs = [[1, VACUUM, 1, 1], [1, MOVE, 3, 0]]
      const empty = robot({ ...FAULT, jobs })
      empty.run(1)
      ticks(empty, 30)
      expect(empty.tags['Fault']).toBe(true)
      // the vacuum stays as the job left it
      expect(empty.grips['gripper']).toBe(true)
      expect(near(empty.tick(), WAYPOINTS[0]!)).toBe(true)

      const full = robot({ ...FAULT, jobs })
      full.run(1)
      ticks(full, 3)
      full.held.reach = 0.2
      expect(near(full.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
      expect(full.tags['Fault']).toBe(false)
    })

    it('does not check a Vacuum step that does not ask for it', () => {
      const r = robot({ ...FAULT, jobs: [[1, VACUUM, 1], [1, MOVE, 3, 0]] })
      r.run(1)
      expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
      expect(r.tags['Fault']).toBe(false)
    })

    it('faults on a Move whose waypoint is gone', () => {
      const r = robot({ ...FAULT, jobs: [[1, MOVE, -1, 0], [1, MOVE, 3, 0]] })
      r.run(1)
      ticks(r, 30)
      expect([r.tags['Fault'], r.tags['Done']]).toEqual([true, false])
    })

    it('with a Fault tag and no Reset tag, clears the fault on the next Execute and runs it', () => {
      const r = robot({ faultTag: 'Fault', in1Tag: 'PalletIn', jobs: [[1, WAIT_FOR, 0, 1, 0.2], [1, MOVE, 3, 0]] })
      r.run(1)
      ticks(r, 30)
      expect(r.tags['Fault']).toBe(true)
      r.tags['PalletIn'] = true
      r.run(1)
      expect(r.tags['Fault']).toBe(false)
      expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
    })

    it('with neither tag named, a failed step ends the job and the robot takes the next', () => {
      const r = robot({ in1Tag: 'PalletIn', jobs: [[1, WAIT_FOR, 0, 1, 0.2], [1, MOVE, 3, 0]] })
      r.run(1)
      r.untilDone()
      expect(near(r.tick(), WAYPOINTS[0]!)).toBe(true)
      r.tags['PalletIn'] = true
      r.run(1)
      expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
    })
  })

  it('moves a joint to the angle taught, on the turn it was taught on, and wraps only an angle outside the limits', () => {
    // j6 turns from -360 to 360: 350 is a taught angle, not 10 short of zero the other way
    const taught = robot({ waypoints: [...WAYPOINTS, [0, -45, 90, 25, 75, 350]], jobs: [[1, MOVE, 4, 0]] })
    taught.run(1)
    expect(taught.untilDone().at(-1)![5]).toBeCloseTo(350, 3)
    // j1 stops at 180 either way: 350 can only be the same angle a turn back
    const wrapped = robot({ waypoints: [...WAYPOINTS, [350, -45, 90, 25, 75, 0]], jobs: [[1, MOVE, 4, 0]] })
    wrapped.run(1)
    expect(wrapped.untilDone().at(-1)![0]).toBeCloseTo(-10, 3)
  })

  it('without jobs, still takes a waypoint number and the vacuum tag (single-move mode)', () => {
    const r = robot({ gripperTag: 'Vac' })
    r.tags['Vac'] = true
    r.run(3)
    expect(near(r.untilDone().at(-1)!, WAYPOINTS[3]!)).toBe(true)
    expect(r.grips['gripper']).toBe(true)
  })
})
