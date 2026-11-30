// A `route` conveyor bed in the sim (conveyor.bed 'route'): its slabs are copies of one posable conveying link, each
// driven by ctx.setSurfaceSpeed(speed, link, i), and the part reports the chain's speed, so a feed interlocked on it
// (ctx.conveyorRunning) holds while it stops. A minimal inline part, not a shipped one.

import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { PackageManifest } from '../core/parts/partPackage'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'

const Jolt = await initJolt()

const manifest: PackageManifest = {
  id: 'acme.route-chain',
  name: 'Route Chain',
  conveyor: { bed: 'route', routeParam: 'segments', widthParam: 'chainWidth', surface: 'belt', speedParam: 'speed' },
  geometry: {
    kind: 'rig',
    links: [
      {
        name: 'slab',
        shape: { kind: 'frame' },
        offset: [0.25, -0.02, 0],
        collision: { box: [0.5, 0.04, 0.1] },
        conveys: true,
        array: { pitch: { axis: 0, spanParam: 'length', pitch: 0.5 }, posable: true },
      },
    ],
    joints: [],
    bounds: { length: 2, width: 0.2, top: 0 },
  },
}
// every slab runs at `speed` while the tag `run` is on
const source = `definePart({ params: {
  segments: { type: 'numberList', columns: ['straight m', 'turn deg', 'radius m'], arity: 3, default: [[2, 0, 0.5]] },
  chainWidth: { type: 'number', default: 0.1 },
  length: { type: 'number', default: 2, min: 0.5, max: 10 },
  speed: { type: 'number', default: 0.3 },
}, step(ctx) { const s = ctx.readTag('run') ? ctx.params.speed : 0; for (let i = 0; i < 4; i++) ctx.setSurfaceSpeed(s, 'slab', i) } })`

describe('route bed in the sim', () => {
  it('reports its chain speed while it runs, and 0 while it stops', { timeout: 60000 }, () => {
    const pkg = buildPackage(manifest, source)
    const res = validateScene({ version: SCENE_VERSION, packages: [pkg], parts: [{ id: 'r', type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {} }] })
    if (!res.ok) throw new Error(`scene invalid: ${res.errors.join('; ')}`)
    const w = new SimWorld(Jolt, res.scene)
    try {
      const speedOf = (): number | undefined => (w as unknown as { bus: { speedSnapshot(): Record<string, number> | undefined } }).bus.speedSnapshot()?.r
      w.setBehaviorInputTags({ run: true })
      for (let i = 0; i < 3; i++) w.step()
      expect(speedOf()).toBeCloseTo(0.3, 6)
      w.setBehaviorInputTags({ run: false })
      for (let i = 0; i < 3; i++) w.step()
      expect(speedOf()).toBe(0)
    } finally {
      w.dispose()
    }
  })
})
