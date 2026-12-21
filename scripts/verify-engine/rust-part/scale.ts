import { createHash } from 'node:crypto'
import { expect } from 'vitest'
import { allPartDiagnostics, clearPartDiagnostics } from '../../../src/core/parts/partDiagnostics'
import type { PartPackage } from '../../../src/core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../../../src/core/types'
import type { ContactModule } from '../../../src/sim/contactModule'
import { SimWorld } from '../../../src/sim/world'
import { distribution } from '../../bench-factory/line.mjs'

const placements = 1000
const hz = 60

function measure(contacts: ContactModule, pkg: PartPackage, times: number[]) {
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [] }
  for (let i = 0; i < placements; i++) {
    scene.parts.push({
      type: 'part', packageId: pkg.id, id: 'device' + i, rotationY: 0,
      position: [i % 50, 0.75, Math.floor(i / 50) * 2], params: { tag: i % 2 ? 'Raise' : 'Other' },
    })
  }
  clearPartDiagnostics()
  globalThis.gc?.()
  const world = new SimWorld(contacts, scene, { hz })
  try {
    world.setBehaviorDrivenTags(['Raise', 'Other'])
    const digest = createHash('sha256')
    const positions = new Float64Array(placements)
    const endpoints = new Uint8Array(placements)
    for (let tick = 0; tick < 6 * hz; tick++) {
      world.setBehaviorInputTags({ Raise: tick % 24 < 12, Other: tick % 32 < 16 })
      const start = performance.now()
      world.step()
      if (tick >= hz) times.push(performance.now() - start)

      // Compare physical outputs in placement order, independent of the implementation's private state.
      if (tick % 6 !== 5) continue
      const joints = world.frame().joints!
      for (let i = 0; i < placements; i++) {
        const height = positions[i] = joints['device' + i]!.raise!
        if (!Number.isFinite(height)) throw Error('Missing blade position for device' + i)
        endpoints[i]! |= height > 0.08 ? 1 : height < 0.001 ? 2 : 0
      }
      digest.update(positions)
    }
    expect(endpoints.every(mask => mask === 3)).toBe(true)
    expect(world.physicsErrors.steps).toBe(0)
    expect(allPartDiagnostics()).toEqual([])
    return digest.digest('hex')
  } finally { world.dispose() }
}

export function compareSteps(contacts: ContactModule[], oip: PartPackage, rust: PartPackage) {
  const times = { oip: [] as number[], rust: [] as number[] }
  const hashes = new Set<string>()
  // Each implementation runs once on each Wasm instance.
  for (const order of [['oip', 'rust'], ['rust', 'oip']] as const) {
    for (const [i, key] of order.entries()) hashes.add(measure(contacts[i]!, { oip, rust }[key], times[key]))
  }
  expect(hashes.size).toBe(1)
  const summary = (ms: number[]) => ({ samples: ms.length, p50: ms.sort((a, b) => a - b)[ms.length / 2], ...distribution(ms) })
  console.log(placements, 'blades, ms/step', { oip: summary(times.oip), rust: summary(times.rust), fingerprint: [...hashes][0] })
}
