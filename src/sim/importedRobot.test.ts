import { describe, expect, it } from 'vitest'
import { parseUrdf } from '../core/urdf'
import { urdfToRig } from '../core/urdfRig'
import type { PartPackage } from '../core/parts/partPackage'
import { robotBehavior } from '../core/robot/robotPart'
import { ROBOT_MOVE, ROBOT_OP } from '../core/robot/robotController'
import { FINGER_TRAVEL, ROBOT_TOOL_MATERIALS, TOOL_GRIP_Y } from '../core/robot/robotTools'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import { nativeScene } from './nativeScene'
import { NativeWorldFrames, readWorldPacket, WorldFrameDecoder } from './nativeWorldFrame'
import { shippedParts } from './shippedParts.node'
import { worldCatalog } from './webWorld'
import { openWorld } from './worldModule'

// An imported arm, compiled and run by the Rust world a project runs in. The expected positions and times are worked
// out by hand from the arm's joints and speeds.
const HZ = 60

type Tags = Record<string, number | boolean>

function importArm(urdf: string): PartPackage {
  const rig = urdfToRig(parseUrdf(urdf), { drawn: new Set() })
  const decl = rig.robot!
  const arm = decl.joints!.map((n) => rig.geometry.joints.find((j) => j.name === n)!)
  return buildPackage(
    { id: 'user.arm', name: 'arm', geometry: rig.geometry, materials: decl.tool ? ROBOT_TOOL_MATERIALS : [] },
    robotBehavior('arm', decl, arm, { tools: decl.tool !== undefined, hand: rig.hand }),
  )
}

async function openArm(pkg: PartPackage, params: Record<string, unknown>, first: Tags, load?: { params: Record<string, unknown>; position: number[] }) {
  const box = load ? [shippedParts().find((p) => p.id === 'oip.box')!] : []
  const parts = [
    { id: 'r', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params },
    ...(load ? [{ id: 'b', type: 'part', packageId: 'oip.box', rotationY: 0, ...load }] : []),
  ]
  const scene = { version: SCENE_VERSION, packages: [pkg, ...box], parts } as unknown as SceneJSON
  let now = 0
  let tick = 0
  let error = ''
  const state = { joints: {} as Record<string, number>, tags: {} as Record<string, unknown>, load: [] as number[] }
  const frames = new NativeWorldFrames(0)
  const decoder = new WorldFrameDecoder()
  const world = await openWorld((bytes) => {
    const { message, payload } = readWorldPacket(bytes)
    if (load && message.type === 'frame') state.load = Array.from(decoder.accept(frames.frame(message, payload)).positions.slice(0, 3))
    if (message.type === 'error') error = JSON.stringify(message)
    for (const key of ['joints', 'tags'] as const) Object.assign(state[key], message[key]?.r, message.recordPatches?.[key]?.set?.r)
  }, () => now)
  world.catalog(await worldCatalog())
  world.send({ type: 'compile', scene: nativeScene(scene, true), hz: HZ, commands: [] })
  expect(error).toBe('')
  world.send({ type: 'setDrivenTags', tags: Object.keys(first) })
  world.send({ type: 'setTags', tags: first })
  return {
    state,
    set: (tags: Tags) => world.send({ type: 'setTags', tags }),
    step(n: number) {
      for (let i = 0; i < n; i++) {
        now = ++tick * 1000 / HZ + 0.1
        world.pump()
      }
      expect(error).toBe('')
    },
  }
}

// turns about the vertical, then slides along +X from 0.3 m out, with two fingers of its own
const SLIDE = `<robot name="mini">
  <link name="base"/>
  <link name="arm"><collision><origin xyz="0.15 0 0"/><geometry><box size="0.3 0.05 0.05"/></geometry></collision></link>
  <link name="tool0"/><link name="finger_a"/><link name="finger_b"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
  <joint name="reach" type="prismatic"><parent link="arm"/><child link="tool0"/><origin xyz="0.3 0 0"/><axis xyz="1 0 0"/><limit lower="0" upper="0.2"/></joint>
  <joint name="fa" type="prismatic"><parent link="tool0"/><child link="finger_a"/><axis xyz="0 1 0"/><limit lower="0" upper="0.03"/></joint>
  <joint name="fb" type="prismatic"><parent link="tool0"/><child link="finger_b"/><axis xyz="0 -1 0"/><limit lower="0" upper="0.03"/><mimic joint="fa"/></joint>
</robot>`

const HANDED = `<robot name="handed">
  <link name="base"/><link name="arm"/><link name="flange"/><link name="hand"/><link name="tcp"/><link name="finger_a"/><link name="finger_b"/>
  <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
  <joint name="pitch" type="revolute"><parent link="arm"/><child link="flange"/><origin xyz="0.3 0 0"/><axis xyz="0 1 0"/><limit lower="-2" upper="2"/></joint>
  <joint name="hand_mount" type="fixed"><parent link="flange"/><child link="hand"/><origin xyz="0 0 0.05"/></joint>
  <joint name="hand_tcp" type="fixed"><parent link="hand"/><child link="tcp"/><origin xyz="0 0 0.1"/></joint>
  <joint name="fa" type="prismatic"><parent link="hand"/><child link="finger_a"/><axis xyz="0 1 0"/><limit lower="0" upper="0.03"/></joint>
  <joint name="fb" type="prismatic"><parent link="hand"/><child link="finger_b"/><axis xyz="0 -1 0"/><limit lower="0" upper="0.03"/><mimic joint="fa"/></joint>
</robot>`

describe('an imported arm in the Rust world', () => {
  it('turns and slides together at the set speed, then closes its fingers', async () => {
    const arm = await openArm(importArm(SLIDE), {
      commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', speed: 60, accel: 360,
      waypoints: [[0, 0], [90, 45]], jobs: [[1, ROBOT_OP.move, 1, 0, 100], [1, ROBOT_OP.grip, 1, 0, 0]],
    }, { Cmd: 1, Exec: false })
    arm.step(5)
    expect(arm.state.joints).toMatchObject({ yaw: 0, reach: 0, fa: 0.03 })
    arm.set({ Cmd: 1, Exec: true })
    // 90° at 60°/s with 360°/s² ramps takes 1.5 s and one ramp of 1/6 s: 100 steps, halfway after 50
    arm.step(50)
    expect(Math.abs(arm.state.joints.yaw! - Math.PI / 4)).toBeLessThan(Math.PI / 180 + 1e-9) // one step at speed
    expect(arm.state.joints.reach! / 0.045).toBeCloseTo(arm.state.joints.yaw! / (Math.PI / 2), 9)
    expect(arm.state.tags.Done).toBe(false)
    arm.step(80)
    expect(arm.state.joints.yaw).toBeCloseTo(Math.PI / 2, 9)
    expect(arm.state.joints.reach).toBeCloseTo(0.045, 9)
    expect(arm.state.joints.fa).toBe(0)
    expect(arm.state.tags.Done).toBe(true)
  })

  it('moves its grip point along a straight line', async () => {
    const arm = await openArm(importArm(SLIDE), {
      commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', faultTag: 'Fault', lineSpeed: 250,
      // the grip point is 0.3 m and the slide out from the axis
      waypoints: [[-30, 100], [30, 100]], pose: [[-30, 100]], jobs: [[1, ROBOT_OP.move, 1, ROBOT_MOVE.line, 100]],
    }, { Cmd: 1, Exec: false })
    arm.step(5)
    arm.set({ Cmd: 1, Exec: true })
    // the chord between ±30° at 0.4 m passes 0.4 cos 30° from the axis, 46 mm nearer than the arc a joint move takes
    const chord = 0.4 * Math.cos(Math.PI / 6)
    let nearest = Infinity
    for (let i = 0; i < 60 * 8 && arm.state.tags.Done !== true; i++) {
      arm.step(1)
      const { yaw, reach } = arm.state.joints
      expect((0.3 + reach!) * Math.cos(yaw!)).toBeCloseTo(chord, 4)
      nearest = Math.min(nearest, 0.3 + reach!)
    }
    expect(arm.state.tags).toMatchObject({ Done: true, Fault: false })
    expect(nearest).toBeCloseTo(chord, 4)
    expect(arm.state.joints.yaw).toBeCloseTo(Math.PI / 6, 6)
  })

  it('grips with its own hand, or with the tool picked in its place', async () => {
    const pkg = importArm(HANDED)
    const grip = async (params: Record<string, unknown>) => {
      const arm = await openArm(pkg, { ...params, gripperTag: 'G' }, { G: true })
      arm.step(60)
      return { hand: arm.state.joints.fa, tool: arm.state.joints.toolGrip }
    }
    expect(await grip({})).toEqual({ hand: 0, tool: FINGER_TRAVEL })
    expect(await grip({ tool: 'gripper' })).toEqual({ hand: 0.03, tool: -FINGER_TRAVEL })
  })

  // one turning joint whose tool points straight down, its grip point 0.2 m up and 0.5 m out
  const CLAMP = `<robot name="clamp">
    <link name="base"/><link name="arm"/><link name="tool0"/>
    <joint name="yaw" type="revolute"><parent link="base"/><child link="arm"/><origin xyz="0 0 ${0.2 + TOOL_GRIP_Y}"/><axis xyz="0 0 1"/><limit lower="-3" upper="3"/></joint>
    <joint name="flange" type="fixed"><parent link="arm"/><child link="tool0"/><origin xyz="0.5 0 0" rpy="${Math.PI} 0 0"/></joint>
  </robot>`
  const clamp = { tool: 'gripper', toolSizeX: 0.5, commandTag: 'Cmd', executeTag: 'Exec', doneTag: 'Done', faultTag: 'Fault', speed: 60, accel: 360, waypoints: [[0], [90]] }

  it('closes on a case, carries it through a quarter turn and leaves it there', async () => {
    const arm = await openArm(importArm(CLAMP), { ...clamp, jobs: [[1, ROBOT_OP.grip, 1, 1, 0], [1, ROBOT_OP.move, 1, 0, 100], [1, ROBOT_OP.grip, 0, 0, 0], [1, ROBOT_OP.move, 0, 0, 100]] },
      { Cmd: 1, Exec: false }, { position: [0.5, 0.2, 0.05], params: { length: 0.42, width: 0.3, height: 0.4 } })
    arm.step(30)
    expect(arm.state.load[0]).toBeCloseTo(0.5, 3)
    arm.set({ Cmd: 1, Exec: true })
    let closed = 0
    for (let i = 0; i < 600 && arm.state.tags.Done !== true; i++) {
      arm.step(1)
      const { yaw, toolGrip } = arm.state.joints
      // the pads stand 0.5 m apart at 0 and the case is 0.42 m long, so each closes 0.04 m
      if (yaw! > 1 && closed === 0) closed = toolGrip!
    }
    expect(closed).toBeCloseTo(-0.04, 3)
    expect(arm.state.tags).toMatchObject({ Done: true, Fault: false })
    expect(arm.state.joints.yaw).toBeCloseTo(0, 6)
    // a case held 0.05 m off centre at (0.5, 0.05) lands at (0.05, -0.5)
    expect(arm.state.load[0]).toBeCloseTo(0.05, 2)
    expect(arm.state.load[1]).toBeCloseTo(0.2, 2)
    expect(arm.state.load[2]).toBeCloseTo(-0.5, 2)
  })

  it('faults a checked grip that closes on nothing', async () => {
    const arm = await openArm(importArm(CLAMP), { ...clamp, jobs: [[1, ROBOT_OP.grip, 1, 1, 0]] }, { Cmd: 1, Exec: false })
    arm.step(5)
    arm.set({ Cmd: 1, Exec: true })
    arm.step(60)
    expect(arm.state.tags).toMatchObject({ Done: false, Fault: true })
  })
})
