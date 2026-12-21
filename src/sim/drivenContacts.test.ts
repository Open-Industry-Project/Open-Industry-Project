import { expect, it } from 'vitest'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../core/types'
import { buildPackage } from './buildPackage'
import initContacts from './contactModule'
import { SimWorld } from './world'

const contacts = await initContacts()

function crossing(throughDeck: boolean) {
  const arm = buildPackage({
    id: 'test.blade', name: 'Blade', geometry: {
      kind: 'rig', links: [
        { name: 'slider', offset: [0, 0, 0], shape: { kind: 'box', size: [0.1, 0.15, 0.1] }, throughDeck },
      ], joints: [{ name: 'x', link: 'slider', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 }],
    },
  }, `definePart({
    params: { on: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'On' } },
    joints: ['x'],
    components: [{ kind: 'jointActuator', joint: 'x', tagParam: 'on', travelSeconds: 0.5, stroke: 1 }],
  })`)
  const belt = buildPackage({
    id: 'test.conveyor', name: 'Conveyor', geometry: {
      kind: 'rig', links: [
        { name: 'bed', offset: [0.3, 0, 0], shape: { kind: 'box', size: [0.2, 0.1, 1] }, conveys: true },
        { name: 'guard', offset: [0.7, 0, 0], shape: { kind: 'box', size: [0.1, 0.2, 1] } },
      ], joints: [],
    },
  }, 'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0, y: 0, z: 0 }) } })')
  const host: SdkPart = { id: 'line', type: 'part', packageId: belt.id, params: {}, position: [0, 1, 0], rotationY: 0 }
  const blade: SdkPart = { ...host, id: 'stop', packageId: arm.id, parent: 'line' }
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [arm, belt], parts: [host, blade] }
  const world = new SimWorld(contacts, scene)
  world.setBehaviorDrivenTags(['On'])
  const run = (on: boolean) => {
    world.setBehaviorInputTags({ On: on })
    for (let i = 0; i < 90; i++) world.step()
    return world.drainFlowFacts().filter(f => f.kind === 'through')
  }
  return { host, blade, scene, world, run }
}

it.each([true, false])('keeps the guard when the blade crosses the bed (throughDeck=%s)', allowed => {
  const { world, run, scene, host, blade } = crossing(allowed)
  try {
    expect(run(false)).toEqual([])
    const hits = run(true)
    expect(hits.map(h => h.against)).toEqual(allowed ? [['line (guard)']] : [['line (bed)'], ['line (guard)']])
    for (const hit of hits) {
      expect(hit).toMatchObject({ part: 'stop', link: 'slider', seated: true })
      expect(hit.depth).toBeGreaterThan(0.005)
    }
    expect(run(true)).toEqual([])
    world.updateScene({ ...scene, parts: [{ ...host, position: [0, 1, 3] }, blade] })
    expect(run(false)).toEqual([])
    world.updateScene(scene)
    expect(run(true).some(h => h.against?.includes('line (guard)'))).toBe(true)
  } finally { world.dispose() }
})

it('reports the product carried through a guard and ignores the holder and other products', () => {
  const lift = buildPackage({
    id: 'test.pick', name: 'Lift', geometry: {
      kind: 'rig', links: [
        { name: 'housing', shape: { kind: 'box', size: [0.5, 0.1, 0.5] }, offset: [0, 0.85, 0] },
        { name: 'hand', shape: { kind: 'frame' }, offset: [0, 0.5, 0], grip: { zone: { size: [0.5, 0.4, 0.5] } } },
      ], joints: [{ name: 'y', link: 'hand', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 2 }],
    },
  }, `let h = 0
    definePart({ joints: ['y'], grippers: ['hand'],
      step(ctx) { ctx.grips.hand = true; h += ctx.dt; ctx.joints.y = h }
    })`)
  const product = buildPackage({
    id: 'test.product', name: 'Case', geometry: {
      kind: 'cargo', cargoKind: 'box', size: { length: 0.1, width: 0.1, height: 0.1 },
    },
  }, 'definePart({ step() {} })')
  const guard = buildPackage({
    id: 'test.guard', name: 'Guard', geometry: {
      kind: 'rig', links: [{ name: 'wall', shape: { kind: 'box', size: [0.6, 0.1, 0.6] }, offset: [0, 0, 0] }], joints: [],
    },
  }, 'definePart({ step() {} })')
  const part = (id: string, packageId: string, y: number): SdkPart =>
    ({ id, packageId, type: 'part', position: [0, y, 0], rotationY: 0, params: {} })
  const world = new SimWorld(contacts, {
    version: SCENE_VERSION, packages: [lift, product, guard],
    parts: [part('lift', lift.id, 0), part('held', product.id, 0.5), part('other', product.id, 1), part('bar', guard.id, 1.4)],
  })
  try {
    world.setBehaviorInputTags({})
    const frame = world.frame()
    const id = frame.ids[frame.partIds.indexOf('held')]
    expect(id).toBeDefined()
    for (let i = 0; i < 180; i++) world.step()
    const hits = world.drainFlowFacts().filter(f => f.kind === 'through')
    expect(hits).toHaveLength(1)
    expect(hits[0]).toMatchObject({ part: 'lift', cargo: id, against: ['bar'] })
    expect(hits[0]!.depth).toBeGreaterThan(0.005)
  } finally { world.dispose() }
})
