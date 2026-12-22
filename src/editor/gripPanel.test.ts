import { expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { gripConfigKey, jointPlcBehavior } from './jointPlcControl'
import { buildPackage } from '../sim/buildPackage'
import initContacts from '../sim/contactModule'
import { SimulationEngine } from '../sim/engine'

// The Part Editor's Grip tag, closed on a real box: it hangs in the air, then falls.
const hand = { name: 'hand', parent: 'body', shape: { kind: 'frame' as const }, offset: [0, 1, 0] as [number, number, number], grip: { zone: { size: [0.4, 0.4, 0.4] as [number, number, number] } } }
const manifest: PackageManifest = {
  id: 'test.grip', name: 'Grip',
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'frame' }, offset: [0, 0, 0] }, hand], joints: [] },
}

async function run(wired: boolean) {
  const pkg = buildPackage(manifest, jointPlcBehavior('Grip', { [gripConfigKey('hand')]: { mode: 'grip' } }, [], [hand]))
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [
    { id: 'p', type: 'part', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: wired ? { gripHandClose: 'Grip', gripHandHolding: 'Holding' } : {} },
  ] }
  const engine = new SimulationEngine(await initContacts(), scene, { hz: 60 })
  const world = engine.world
  try {
    if (wired) engine.input({ type: 'setDrivenTags', tags: ['Grip'] })
    const box = world.spawnBoxAt(0, 1, 0, 0.1, 0.1, 0.1)
    const trace: { holding: unknown; y: number }[] = []
    for (let i = 0; i < 90; i++) {
      if (wired) engine.input({ type: 'setTags', tags: { Grip: i >= 2 && i < 40 } })
      engine.step()
      const f = world.frame()
      trace.push({ holding: world.behaviorTagWrites().Holding, y: f.positions[f.ids.indexOf(box) * 3 + 1]! })
    }
    return trace
  } finally { engine.dispose() }
}

it('holds a box while the tag is TRUE and lets it go', async () => {
  const trace = await run(true)
  // held in the air while the tag is TRUE, then it falls
  expect(trace[20]!.holding).toBe(true)
  expect(trace[39]!.y).toBeCloseTo(trace[10]!.y, 3)
  expect(trace[89]!.holding).toBe(false)
  expect(trace[89]!.y).toBeLessThan(0.3)
})

it('stays open with no tag wired', async () => {
  const trace = await run(false)
  expect(trace[89]!.y).toBeLessThan(0.3)
})
