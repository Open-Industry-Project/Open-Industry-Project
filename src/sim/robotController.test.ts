import { shippedBehavior } from './shippedParts.node'
import { describe, expect, it } from 'vitest'
import { parseUrdf } from '../core/urdf'
import { urdfToRig } from '../core/urdfRig'
import { robotBehavior } from '../core/robot/robotPart'
import { createRobot, ROBOT_OP } from '../core/robot/robotController'
import { FINGER_TRAVEL, ROBOT_TOOL_LAMP, ROBOT_TOOL_MATERIALS, TOOL_GRIP_Y } from '../core/robot/robotTools'
import { evalPartGeometry } from '../core/geometry/geometryEval'
import { resolvePartParams } from '../core/parts/partScript'
import { qApply } from '../core/rig/rigPose'
import { showParamShows } from '../core/rig/rigLinkBody'
import { robotKinematicsOf } from '../core/robot/robotIk'
import { rigJointsJson } from '../core/parts/partPackage'
import { create, destroy, stepDirect } from './embeddedBehavior'
import { validatePart } from './validatePart'

// A robot made by a URDF import runs the host's controller (core/robot/robotController.ts) through the behavior
// runtime: the import declares the robot and its params, and the PLC's job number and Execute move the arm.

const DT = 1 / 60

const URDF = `<robot name="mini">
  <link name="base"/><link name="arm"/><link name="tool0"/><link name="finger_a"/><link name="finger_b"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
  <joint name="reach" type="prismatic"><parent link="arm"/><child link="tool0"/><origin xyz="0.3 0 0"/><axis xyz="1 0 0"/><limit lower="0" upper="0.2"/></joint>
  <joint name="fa" type="prismatic"><parent link="tool0"/><child link="finger_a"/><axis xyz="0 1 0"/><limit lower="0" upper="0.03"/></joint>
  <joint name="fb" type="prismatic"><parent link="tool0"/><child link="finger_b"/><axis xyz="0 -1 0"/><limit lower="0" upper="0.03"/><mimic joint="fa"/></joint>
</robot>`

function robotPart() {
  const rig = urdfToRig(parseUrdf(URDF), { drawn: new Set() })
  const decl = rig.robot!
  const arm = decl.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
  return { geometry: rig.geometry, decl, behavior: robotBehavior('mini', decl, arm, { tools: !rig.hand }) }
}

describe('a URDF robot', () => {
  it('drives the arm between the root and the tool, grips with the tool, and opens the finger with the grip', () => {
    const { decl, geometry } = robotPart()
    expect(geometry.tool).toBe('tool0')
    expect(decl).toEqual({ joints: ['yaw', 'reach'], gripper: 'tool0', gripJoint: { name: 'fa', open: 0.03, closed: 0 } })
    // its own hand grips: a zone at the tool frame, between the fingers, and no app tool
    expect(geometry.links.find((l) => l.name === 'tool0')!.grip?.zone?.size).toEqual([0.08, 0.08, 0.08])
    expect(decl.tool).toBeUndefined()
  })

  it('builds as a package', () => {
    const { geometry, behavior } = robotPart()
    const result = validatePart({ id: 'user.mini', name: 'mini', geometry }, behavior)
    expect(result.diagnostics).toEqual([])
    expect(result.package?.params.waypoints).toMatchObject({ type: 'numberList', columns: ['J1 °', 'J2 mm'], arity: 2 })
  })

  it('runs a job from the PLC: moves, grips, and reports Done', () => {
    const { geometry, behavior } = robotPart()
    const params = {
      commandTag: 'Cmd',
      executeTag: 'Exec',
      doneTag: 'Done',
      waypoints: [
        [0, 0],
        [90, 150],
      ],
      jobs: [
        [1, ROBOT_OP.move, 1, 0],
        [1, ROBOT_OP.grip, 1, 0],
      ],
    }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    expect(h).toBeGreaterThan(0)
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags }, DT)!
    const idle = tick({ Cmd: 1, Exec: false })
    expect(idle.tags.Done).toBe(false) // no job has ended yet
    expect(idle.joints.fa).toBe(0.03) // open while the grip is off
    const started = tick({ Cmd: 1, Exec: true })
    expect(started.tags.Done).toBe(false)
    let out = started
    for (let i = 0; i < 60 * 10 && out.tags.Done !== true; i++) out = tick({ Cmd: 1, Exec: true })
    expect(out.tags.Done).toBe(true)
    expect(out.joints.yaw).toBeCloseTo(Math.PI / 2, 9)
    expect(out.joints.reach).toBeCloseTo(0.15, 9)
    expect(out.grips.tool0).toBe(true)
    // the finger closes over GRIP_SEC once the grip is on
    for (let i = 0; i < 30; i++) out = tick({ Cmd: 1, Exec: true })
    expect(out.joints.fa).toBe(0)
    destroy(h)
  })

  it('moves by index to the waypoint the index tag held at Execute, and fails one past the last', () => {
    const { geometry, behavior } = robotPart()
    const params = {
      commandTag: 'Cmd',
      indexTag: 'Slot',
      executeTag: 'Exec',
      doneTag: 'Done',
      faultTag: 'Fault',
      waypoints: [
        [0, 0],
        [30, 50],
        [60, 100],
        [90, 150],
      ],
      jobs: [[1, ROBOT_OP.moveIndexed, 1, 0]],
    }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags }, DT)!
    const runTo = (slot: number, after: number) => {
      tick({ Cmd: 1, Slot: slot, Exec: false })
      let out = tick({ Cmd: 1, Slot: slot, Exec: true })
      // the program moves on to the next slot while the job runs: the job keeps the one it started with
      for (let i = 0; i < 60 * 10 && out.tags.Done !== true && out.tags.Fault !== true; i++) out = tick({ Cmd: 1, Slot: after, Exec: true })
      return out
    }
    const first = runTo(2, 0)
    expect(first.tags.Done).toBe(true)
    expect(first.joints.yaw).toBeCloseTo((90 * Math.PI) / 180, 9)
    expect(first.joints.reach).toBeCloseTo(0.15, 9)
    const back = runTo(0, 2)
    expect(back.joints.yaw).toBeCloseTo((30 * Math.PI) / 180, 9)
    // waypoint 1 + 3 is past the last: the step fails and the arm stays where it was
    const past = runTo(3, 3)
    expect(past.tags.Fault).toBe(true)
    expect(past.joints.yaw).toBeCloseTo((30 * Math.PI) / 180, 9)
    destroy(h)
  })

  it('latches a safety stop: brakes, holds the job, and takes it up again only after Reset and an Execute', () => {
    const { geometry, behavior } = robotPart()
    const params = {
      commandTag: 'Cmd',
      executeTag: 'Exec',
      doneTag: 'Done',
      readyTag: 'Ready',
      faultTag: 'Fault',
      resetTag: 'Reset',
      stopTag: 'SafeOk',
      stoppedTag: 'Stopped',
      speed: 30,
      waypoints: [
        [0, 0],
        [90, 150],
        [0, 150],
      ],
      // job 1 goes out to waypoint 1, then back over to waypoint 2; job 2 goes to waypoint 0
      jobs: [
        [1, ROBOT_OP.move, 1, 0],
        [1, ROBOT_OP.move, 2, 0],
        [2, ROBOT_OP.move, 0, 0],
      ],
    }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    // the program drives the circuit
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags, driven: { SafeOk: true } }, DT)!
    const run = (n: number, tags: Record<string, number | boolean>, each?: (yaw: number) => void) => {
      let out = tick(tags)
      each?.(out.joints.yaw!)
      for (let i = 1; i < n; i++) {
        out = tick(tags)
        each?.(out.joints.yaw!)
      }
      return out
    }
    const base = { Cmd: 1, Exec: false, Reset: false, SafeOk: true }
    run(2, base)
    run(2, { ...base, Exec: true })
    // out to waypoint 1, then partway back: the circuit opens in the second move, and the stop latches
    let peak = 0
    run(60 * 8, base, (yaw) => (peak = Math.max(peak, yaw)))
    expect(peak).toBeCloseTo(Math.PI / 2, 6)
    const opened = run(120, { ...base, SafeOk: false })
    const where = opened.joints.yaw!
    expect(where).toBeGreaterThan(0)
    expect(where).toBeLessThan(Math.PI / 2 - 0.05)
    expect(opened.tags).toMatchObject({ Fault: true, Stopped: true, Ready: false, Done: false })
    // closing it does not move the arm, Execute is ignored, and Reset does nothing while it is open
    expect(run(60, base).joints.yaw).toBe(where)
    run(2, { ...base, Exec: true })
    expect(run(60, base).joints.yaw).toBe(where)
    run(2, { ...base, SafeOk: false })
    run(2, { ...base, SafeOk: false, Reset: true })
    expect(run(2, base).tags).toMatchObject({ Fault: true, Stopped: true })
    // Reset with the circuit closed clears it; the arm stands where it braked until the next Execute
    run(2, { ...base, Reset: true })
    const reset = run(60, base)
    expect(reset.tags).toMatchObject({ Fault: false, Stopped: false, Ready: true, Done: false })
    expect(reset.joints.yaw).toBe(where)
    // Execute takes job 1 up at its second step: straight on to waypoint 2, never back out to waypoint 1
    let most = 0
    run(2, { ...base, Exec: true }, (yaw) => (most = Math.max(most, yaw)))
    const done = run(60 * 10, base, (yaw) => (most = Math.max(most, yaw)))
    expect(most).toBeLessThanOrEqual(where + 1e-9)
    expect(done.tags.Done).toBe(true)
    expect(done.joints.yaw).toBeCloseTo(0, 9)
    destroy(h)
  })

  it('starts another job, not the one a safety stop cut off, when Execute names it', () => {
    const { geometry, behavior } = robotPart()
    const params = {
      commandTag: 'Cmd',
      executeTag: 'Exec',
      doneTag: 'Done',
      resetTag: 'Reset',
      stopTag: 'SafeOk',
      speed: 30,
      waypoints: [
        [0, 0],
        [90, 150],
        [45, 0],
      ],
      jobs: [
        [1, ROBOT_OP.move, 1, 0],
        [2, ROBOT_OP.move, 2, 0],
        [3, ROBOT_OP.move, 0, 0],
      ],
    }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags, driven: { SafeOk: true } }, DT)!
    const run = (n: number, tags: Record<string, number | boolean>) => {
      let out = tick(tags)
      for (let i = 1; i < n; i++) out = tick(tags)
      return out
    }
    const base = { Cmd: 1, Exec: false, Reset: false, SafeOk: true }
    run(2, base)
    run(30, { ...base, Exec: true })
    run(60, { ...base, SafeOk: false })
    run(2, { ...base, Reset: true })
    run(2, base)
    // job 2 runs from where the arm stands, and job 1 is dropped: a later Execute for job 1 starts it from its start
    run(2, { ...base, Cmd: 2, Exec: true })
    const two = run(60 * 10, { ...base, Cmd: 2 })
    expect(two.tags.Done).toBe(true)
    expect(two.joints.yaw).toBeCloseTo(Math.PI / 4, 9)
    destroy(h)
  })

  it('counts an undriven safety stop as closed', () => {
    const { geometry, behavior } = robotPart()
    const params = { commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', stopTag: 'SafeOk', waypoints: [[0, 0], [90, 150]], jobs: [[1, ROBOT_OP.move, 1, 0]] }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    const tick = (tags: Record<string, number | boolean>) => stepDirect(h, { simTime: 0, tags }, DT)!
    tick({ Cmd: 1, Exec: false })
    let out = tick({ Cmd: 1, Exec: true })
    for (let i = 0; i < 60 * 10 && out.tags.Done !== true; i++) out = tick({ Cmd: 1, Exec: true })
    expect(out.tags.Done).toBe(true)
    destroy(h)
  })

  it('counts a driven safety stop as closed until the program has written it', () => {
    const { geometry, behavior } = robotPart()
    const params = { commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', faultTag: 'Fault', stopTag: 'SafeOk', waypoints: [[0, 0], [90, 150]], jobs: [[1, ROBOT_OP.move, 1, 0]] }
    const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
    // the parts' first step: the program drives SafeOk but its outputs have not arrived
    let out = stepDirect(h, { simTime: 0, tags: { Cmd: 1, Exec: false }, driven: { SafeOk: true } }, DT)!
    expect(out.tags.Fault).toBe(false)
    const tick = (Exec: boolean) => stepDirect(h, { simTime: 0, tags: { Cmd: 1, Exec, SafeOk: true }, driven: { SafeOk: true } }, DT)!
    out = tick(true)
    for (let i = 0; i < 60 * 10 && out.tags.Done !== true; i++) out = tick(true)
    expect(out.tags.Done).toBe(true)
    destroy(h)
  })

  it('paces a move by the joint whose own speed needs the longest', () => {
    const { geometry, behavior } = robotPart()
    // yaw turns 90° and reach slides 45 mm: the dominant joint is yaw, at 90 °/s the move takes about a second
    const seconds = (extra: Record<string, unknown>): number => {
      const params = { executeTag: 'Exec', doneTag: 'Done', speed: 90, accel: 3000, waypoints: [[0, 0], [90, 45]], jobs: [[1, ROBOT_OP.move, 1, 0]], ...extra }
      const h = create(behavior, JSON.stringify(params), rigJointsJson(geometry))
      const tick = (Exec: boolean) => stepDirect(h, { simTime: 0, tags: { Exec } }, DT)!
      tick(false)
      let out = tick(true)
      let ticks = 0
      for (; ticks < 60 * 20 && out.tags.Done !== true; ticks++) out = tick(true)
      expect(out.joints.yaw).toBeCloseTo(Math.PI / 2, 9)
      expect(out.joints.reach).toBeCloseTo(0.045, 9)
      destroy(h)
      return ticks * DT
    }
    const plain = seconds({})
    expect(plain).toBeGreaterThan(0.95)
    expect(plain).toBeLessThan(1.15)
    // a row of zeros leaves every joint at the joint speed, tick for tick
    expect(seconds({ jointSpeeds: [[0, 0]], jointAccels: [[0, 0]] })).toBe(plain)
    // reach limited to 15 mm/s needs 3 s for its 45 mm, so the whole move takes that long
    const slowReach = seconds({ jointSpeeds: [[0, 15]] })
    expect(slowReach).toBeGreaterThan(2.95)
    expect(slowReach).toBeLessThan(3.15)
    // yaw allowed 180 °/s halves the move: reach still has the joint speed, and 45 mm at 90 mm/s is no limit
    const fastYaw = seconds({ jointSpeeds: [[180, 0]] })
    expect(fastYaw).toBeGreaterThan(0.45)
    expect(fastYaw).toBeLessThan(0.65)
    // a joint's own acceleration stretches the ramps the same way
    expect(seconds({ jointAccels: [[90, 0]] })).toBeGreaterThan(1.9)
  })

  it('gives an arm without a hand the app tools: a mount along tool0 +Z, a vacuum plate or a clamp that opens with the grip', () => {
    const r = parseUrdf(URDF.replace(/<joint name="f[ab]"[\s\S]*?<\/joint>/g, ''))
    const rig = urdfToRig(r, { drawn: new Set() })
    const decl = rig.robot!
    expect(rig.hand).toBe(false)
    expect(decl).toEqual({ joints: ['yaw', 'reach'], gripper: 'gripper', lamp: ROBOT_TOOL_LAMP, tool: 'toolMount', gripJoint: { name: 'toolGrip', open: FINGER_TRAVEL, closed: -FINGER_TRAVEL } })
    // the mount turns tool0's +Z (outward) into the tool frame's -Y (the way the tool hangs)
    const mount = rig.geometry.links.find((l) => l.name === 'toolMount')!
    qApply(mount.quat!, [0, -1, 0]).forEach((v, i) => expect(v).toBeCloseTo([0, 0, 1][i]!, 12))
    const arm = decl.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
    const behavior = robotBehavior('bare', decl, arm, { tools: true })
    const result = validatePart({ id: 'user.bare', name: 'bare', geometry: rig.geometry, materials: ROBOT_TOOL_MATERIALS }, behavior)
    expect(result.diagnostics).toEqual([])
    // the vacuum plate by default, the clamp's paddles on the finger links when picked
    const linksOf = (tool: string) => new Set((evalPartGeometry(behavior, resolvePartParams(result.package!.params, { tool })) ?? []).map((m) => m.link))
    expect(linksOf('vacuum')).toEqual(new Set(['toolMount']))
    expect(linksOf('gripper')).toEqual(new Set(['toolMount', 'fingerA', 'fingerB']))
    expect(evalPartGeometry(behavior, resolvePartParams(result.package!.params, { tool: 'none' }))).toBeNull()
    // the clamp opens while the grip is off and closes on the load when it comes on
    const h = create(behavior, JSON.stringify({ tool: 'gripper', gripperTag: 'G' }), rigJointsJson(rig.geometry))
    expect(stepDirect(h, { simTime: 0, tags: { G: false } }, DT)!.joints.toolGrip).toBe(FINGER_TRAVEL)
    let out = stepDirect(h, { simTime: 0, tags: { G: true } }, DT)!
    for (let i = 0; i < 30; i++) out = stepDirect(h, { simTime: 0, tags: { G: true } }, DT)!
    expect(out.joints.toolGrip).toBe(-FINGER_TRAVEL) // holding nothing, it closes fully
    expect(out.grips.gripper).toBe(true)
    destroy(h)
  })

  it('refuses a robot joint the rig does not have', () => {
    expect(() => createRobot({ joints: ['nope'] }, [])).toThrow(/not a joint of the rig/)
  })
})

describe('an arm with a hand of its own on its flange', () => {
  // the hand is fixed to the flange, so it can come off: the app's tools mount on the flange in its place
  const HANDED = `<robot name="handed">
    <link name="base"/><link name="arm"/><link name="flange"/><link name="hand"/><link name="tcp"/><link name="finger_a"/><link name="finger_b"/>
    <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
    <joint name="pitch" type="revolute"><parent link="arm"/><child link="flange"/><origin xyz="0.3 0 0"/><axis xyz="0 1 0"/><limit lower="-2" upper="2"/></joint>
    <joint name="hand_mount" type="fixed"><parent link="flange"/><child link="hand"/><origin xyz="0 0 0.05"/></joint>
    <joint name="hand_tcp" type="fixed"><parent link="hand"/><child link="tcp"/><origin xyz="0 0 0.1"/></joint>
    <joint name="fa" type="prismatic"><parent link="hand"/><child link="finger_a"/><axis xyz="0 1 0"/><limit lower="0" upper="0.03"/></joint>
    <joint name="fb" type="prismatic"><parent link="hand"/><child link="finger_b"/><axis xyz="0 -1 0"/><limit lower="0" upper="0.03"/><mimic joint="fa"/></joint>
  </robot>`
  const rig = urdfToRig(parseUrdf(HANDED), { drawn: new Set() })
  const decl = rig.robot!
  const arm = decl.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
  const behavior = robotBehavior('handed', decl, arm, { tools: true, hand: true })
  const link = (name: string) => rig.geometry.links.find((l) => l.name === name)!

  it('keeps its hand, and takes the app tools on the flange, the hand there only while the tool is the hand', () => {
    expect(rig.hand).toBe(true)
    expect(decl).toEqual({
      joints: ['yaw', 'pitch'],
      gripper: 'gripper',
      lamp: ROBOT_TOOL_LAMP,
      tool: 'toolMount',
      gripJoint: { name: 'toolGrip', open: FINGER_TRAVEL, closed: -FINGER_TRAVEL },
      hand: { gripper: 'tcp', gripJoint: { name: 'fa', open: 0.03, closed: 0 } },
    })
    expect(link('toolMount').parent).toBe('flange')
    expect(['hand', 'tcp', 'finger_a', 'finger_b'].map((n) => link(n).showParam)).toEqual(Array(4).fill('tool=hand'))
    expect(['flange', 'toolMount', 'gripper'].map((n) => link(n).showParam)).toEqual([undefined, undefined, undefined])
    const result = validatePart({ id: 'user.handed', name: 'handed', geometry: rig.geometry, materials: ROBOT_TOOL_MATERIALS }, behavior)
    expect(result.diagnostics).toEqual([])
    const tool = result.package!.params.tool as { default: string; options: { value: string }[] }
    expect([tool.default, tool.options.map((o) => o.value)]).toEqual(['hand', ['hand', 'vacuum', 'gripper', 'none']])
    // its own hand draws no app tool; a picked one draws on the mount
    expect(evalPartGeometry(behavior, resolvePartParams(result.package!.params, {}))).toBeNull()
    expect(new Set((evalPartGeometry(behavior, resolvePartParams(result.package!.params, { tool: 'vacuum' })) ?? []).map((m) => m.link))).toEqual(new Set(['toolMount']))
  })

  it('takes its grip point from the tool it carries', () => {
    expect(robotKinematicsOf(rig.geometry, decl)).toMatchObject({ end: 'tcp', approach: { link: 'tcp', axis: [0, 0, 1] } })
    expect(robotKinematicsOf(rig.geometry, decl, { tool: 'vacuum' })).toMatchObject({ end: 'gripper', approach: { link: 'toolMount', axis: [0, -1, 0] } })
  })

  it('grips with the hand, or with the tool picked in its place while the hand stands open', () => {
    const run = (params: Record<string, unknown>) => {
      const h = create(behavior, JSON.stringify({ ...params, gripperTag: 'G' }), rigJointsJson(rig.geometry))
      let out = stepDirect(h, { simTime: 0, tags: { G: true } }, DT)!
      for (let i = 0; i < 30; i++) out = stepDirect(h, { simTime: 0, tags: { G: true } }, DT)!
      destroy(h)
      return { grips: out.grips, fa: out.joints.fa, toolGrip: out.joints.toolGrip, lamp: out.lamps[ROBOT_TOOL_LAMP] }
    }
    expect(run({})).toEqual({ grips: { gripper: false, tcp: true }, fa: 0, toolGrip: FINGER_TRAVEL, lamp: false })
    expect(run({ tool: 'gripper' })).toEqual({ grips: { gripper: true, tcp: false }, fa: 0.03, toolGrip: -FINGER_TRAVEL, lamp: true })
  })

  it('reads a link\'s showParam as a boolean switch or as an enum value', () => {
    expect([showParamShows(undefined, {}), showParamShows('guard', { guard: false }), showParamShows('guard', {})]).toEqual([true, false, true])
    expect([showParamShows('tool=hand', { tool: 'hand' }), showParamShows('tool=hand', { tool: 'vacuum' }), showParamShows('tool=hand', {})]).toEqual([true, false, true])
  })
})

describe('the clamp gripper in the sim', () => {
  it('closes to the case width, carries it through a quarter turn and leaves it when released', async ({ onTestFinished }) => {
    const { default: initContacts } = await import('./contactModule')
    const { readFileSync } = await import('node:fs')
    const { buildPackage } = await import('./buildPackage')
    const { SimWorld } = await import('./world')
    const { validateScene } = await import('../core/scene/scene')
    const { SCENE_VERSION } = await import('../core/types')
    const Contacts = await initContacts()
    // one yawing arm whose tool0 points straight down, its grip point 0.2 m up: inside a 0.4 m case on the floor
    const urdf = parseUrdf(`<robot name="clamp">
      <link name="base"/><link name="arm"/><link name="tool0"/>
      <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 ${0.2 + TOOL_GRIP_Y}"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
      <joint name="flange" type="fixed"><parent link="arm"/><child link="tool0"/><origin xyz="0.5 0 0" rpy="${Math.PI} 0 0"/></joint>
    </robot>`)
    const rig = urdfToRig(urdf, { drawn: new Set() })
    const arm = rig.robot!.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
    const robot = buildPackage({ id: 'user.clamp', name: 'clamp', geometry: rig.geometry, materials: ROBOT_TOOL_MATERIALS }, robotBehavior('clamp', rig.robot!, arm, { tools: true }))
    const boxDir = new URL('../../examples/parts/box/', import.meta.url)
    const boxRig = JSON.parse(readFileSync(new URL('rig.json', boxDir), 'utf8')) as { id: string; name: string; geometry: never }
    const box = buildPackage({ id: boxRig.id, name: boxRig.name, geometry: boxRig.geometry }, shippedBehavior('box'))
    const scene = validateScene({
      version: SCENE_VERSION,
      packages: [robot, box],
      parts: [
        { id: 'r', type: 'part', packageId: robot.id, position: [0, 0, 0], rotationY: 0, params: {
          tool: 'gripper', toolSizeX: 0.5, gripperTag: 'G', commandTag: 'Cmd', executeTag: 'Exec',
          waypoints: [[0], [90]], speed: 60, accel: 360,
        } },
        { id: 'b', type: 'part', packageId: box.id, position: [0.5, 0.2, 0.05], rotationY: 0, params: { length: 0.42, width: 0.3, height: 0.4 } },
      ],
    } as never)
    if (!scene.ok) throw new Error(scene.errors.join('; '))
    const w = new SimWorld(Contacts as never, scene.scene, { hz: 60 })
    onTestFinished(() => w.dispose())
    const advance = (steps: number) => {
      for (let i = 0; i < steps; i++) w.step()
      return w.frame()
    }
    w.setBehaviorInputTags({ G: true, Cmd: 1, Exec: false })
    // the pads stand toolSizeX apart at 0; the case reaches 0.21 either side, so each closes 0.04 in
    expect(advance(60).joints?.r?.toolGrip).toBeCloseTo(0.21 - 0.25, 3)
    w.setBehaviorInputTags({ G: true, Cmd: 1, Exec: true })
    // At 60°/s with 360°/s² ramps, the 90° move takes 100 ticks. The case starts 5 cm off centre.
    const mid = advance(50)
    const yaw = mid.joints!.r!.yaw!
    expect(Math.abs(yaw - Math.PI / 4)).toBeLessThan(0.02) // one tick of travel
    expect(mid.positions[0]).toBeCloseTo(0.5 * Math.cos(yaw) + 0.05 * Math.sin(yaw), 3)
    expect(mid.positions[2]).toBeCloseTo(0.05 * Math.cos(yaw) - 0.5 * Math.sin(yaw), 3)
    const placed = advance(70)
    expect(placed.joints?.r?.yaw).toBeCloseTo(Math.PI / 2, 5)
    expect(placed.positions[0]).toBeCloseTo(0.05, 3)
    expect(placed.positions[1]).toBeCloseTo(0.2, 2)
    expect(placed.positions[2]).toBeCloseTo(-0.5, 3)
    const q = placed.quats
    expect(qApply([q[0]!, q[1]!, q[2]!, q[3]!], [1, 0, 0])[2]).toBeCloseTo(-1, 5)

    w.setBehaviorInputTags({ G: false, Cmd: 0, Exec: false })
    advance(30)
    w.setBehaviorInputTags({ G: false, Cmd: 0, Exec: true })
    const home = advance(120)
    expect(home.joints?.r?.yaw).toBeCloseTo(0, 5)
    expect(home.positions[0]).toBeCloseTo(0.05, 2)
    expect(home.positions[2]).toBeCloseTo(-0.5, 2)
  })

  // The sim reports a hold a step or two after the grip closes, inside the time a checked Grip waits for it.
  it.each([
    { name: 'passes a checked Grip that closed on a case', withCase: true },
    { name: 'faults a checked Grip that closed on nothing', withCase: false },
  ])('$name', async ({ withCase }) => {
    const { default: initContacts } = await import('./contactModule')
    const { readFileSync } = await import('node:fs')
    const { buildPackage } = await import('./buildPackage')
    const { SimWorld } = await import('./world')
    const { validateScene } = await import('../core/scene/scene')
    const { SCENE_VERSION } = await import('../core/types')
    const Contacts = await initContacts()
    const urdf = parseUrdf(`<robot name="clamp">
      <link name="base"/><link name="arm"/><link name="tool0"/>
      <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 ${0.2 + TOOL_GRIP_Y}"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
      <joint name="flange" type="fixed"><parent link="arm"/><child link="tool0"/><origin xyz="0.5 0 0" rpy="${Math.PI} 0 0"/></joint>
    </robot>`)
    const rig = urdfToRig(urdf, { drawn: new Set() })
    const arm = rig.robot!.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
    const robot = buildPackage({ id: 'user.clamp', name: 'clamp', geometry: rig.geometry, materials: ROBOT_TOOL_MATERIALS }, robotBehavior('clamp', rig.robot!, arm, { tools: true }))
    const boxDir = new URL('../../examples/parts/box/', import.meta.url)
    const boxRig = JSON.parse(readFileSync(new URL('rig.json', boxDir), 'utf8')) as { id: string; name: string; geometry: never }
    const box = buildPackage({ id: boxRig.id, name: boxRig.name, geometry: boxRig.geometry }, shippedBehavior('box'))
    const jobs = [[1, ROBOT_OP.grip, 1, 1], [1, ROBOT_OP.setOutput, 0, 1]]
    const scene = validateScene({
      version: SCENE_VERSION,
      packages: [robot, box],
      parts: [
        { id: 'r', type: 'part', packageId: robot.id, position: [0, 0, 0], rotationY: 0, params: { tool: 'gripper', toolSizeX: 0.5, jobs, executeTag: 'X', faultTag: 'F', out1Tag: 'Held' } },
        ...(withCase ? [{ id: 'b', type: 'part', packageId: box.id, position: [0.5, 0.2, 0], rotationY: 0, params: { length: 0.42, width: 0.3, height: 0.4 } }] : []),
      ],
    } as never)
    if (!scene.ok) throw new Error(scene.errors.join('; '))
    const w = new SimWorld(Contacts as never, scene.scene)
    w.setBehaviorInputTags({ X: false })
    w.step()
    w.setBehaviorInputTags({ X: true })
    for (let i = 0; i < 60; i++) w.step()
    const tags = w.frame().tags?.r ?? {}
    // the Fault tag says only that it failed: the run's flow facts say which step and why
    const failed = w.flowFactsOf().facts.filter((f) => f.kind === 'failed')
    w.dispose()
    expect(tags.F).toBe(!withCase)
    expect(tags.Held).toBe(withCase)
    expect(failed.map((f) => [f.part, f.message])).toEqual(withCase ? [] : [['r', expect.stringMatching(/job 1 step 1 \(checked grip\) failed: the gripper held nothing 0\.3 s after it closed\. The job ended there$/)]])
  })
})
