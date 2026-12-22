import { expect, it } from 'vitest'
import type { PackageManifest, RigJoint, RigLink } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from '../sim/buildPackage'
import { nativeScene } from '../sim/nativeScene'
import { readWorldPacket } from '../sim/nativeWorldFrame'
import { worldCatalog } from '../sim/webWorld'
import { openWorld } from '../sim/worldModule'
import { jointPlcBehavior, type JointPlcMode } from './jointPlcControl'

// The script the Part Editor's PLC control writes, compiled and run by the Rust world a project runs in. The expected
// positions are worked out by hand.
const HZ = 60
const TURN = 2 * Math.PI

async function run(mode: JointPlcMode, joint: RigJoint, params: Record<string, string>, tags: Record<string, number | boolean>, steps: number) {
  const links: RigLink[] = [
    { name: 'body', shape: { kind: 'frame' }, offset: [0, 0, 0] },
    { name: 'tool', parent: 'body', shape: { kind: 'frame' }, offset: [0, 0, 0] },
  ]
  const manifest: PackageManifest = { id: 'test.panel', name: 'Panel', geometry: { kind: 'rig', links, joints: [joint] } }
  const pkg = buildPackage(manifest, jointPlcBehavior('Panel', { axis: mode }, [joint]))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [{ id: 'p', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params }] }
  let now = 0
  let ready = false
  const state = { joints: {} as Record<string, number>, tags: {} as Record<string, unknown> }
  const world = await openWorld((bytes) => {
    const { message } = readWorldPacket(bytes)
    if (message.type === 'ready') ready = true
    for (const key of ['joints', 'tags'] as const) Object.assign(state[key], message[key]?.p, message.recordPatches?.[key]?.set?.p)
  }, () => now)
  world.catalog(await worldCatalog())
  world.send({ type: 'compile', scene: nativeScene(scene, true), hz: HZ, commands: [] })
  expect(ready).toBe(true)
  world.send({ type: 'setDrivenTags', tags: Object.keys(tags) })
  world.send({ type: 'setTags', tags })
  for (let i = 1; i <= steps; i++) {
    now = i * 1000 / HZ + 0.1
    world.pump()
  }
  return { at: state.joints.axis!, tags: state.tags }
}

it('drives a joint with limits at the speed its travel time gives', async () => {
  const slide: RigJoint = { name: 'axis', link: 'tool', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 0.05 }
  const params = { axisTarget: 'Target', axisActual: 'Actual', axisInPosition: 'InPos' }
  // 0.05 m in 0.5 s is 0.1 m/s: half of 0.02 m after 0.1 s, all of it after 0.2 s
  const half = await run({ mode: 'position', time: 0.5 }, slide, params, { Target: 0.02 }, 6)
  expect(half.at).toBeCloseTo(0.01, 9)
  expect(half.tags.InPos).toBe(false)
  const there = await run({ mode: 'position', time: 0.5 }, slide, params, { Target: 0.02 }, 12)
  expect(there.at).toBeCloseTo(0.02, 9)
  expect(there.tags.InPos).toBe(true)
})

it('spins a servo at the speed the PLC asks for', async () => {
  const spindle: RigJoint = { name: 'axis', link: 'tool', type: 'revolute', axis: [0, 1, 0], min: 0, max: TURN, servo: { maxVelocity: TURN, maxAccel: TURN * 10, modulo: TURN } }
  const params = { axisRun: 'Run', axisSpeed: 'Speed', axisAtSpeed: 'AtSpeed' }
  // 30 rpm is half a turn a second, reached in 0.05 s: a second more adds half a turn
  const first = await run({ mode: 'spin' }, spindle, params, { Run: true, Speed: 30 }, 30)
  const later = await run({ mode: 'spin' }, spindle, params, { Run: true, Speed: 30 }, 90)
  expect(later.at - first.at).toBeCloseTo(TURN / 2, 4)
  expect(later.tags.AtSpeed).toBe(true)
})
