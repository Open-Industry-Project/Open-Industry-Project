// Round cargo pressed together along its length: bottles queued upright in a guided lane, drums piled on their sides.
// Two cylinders touch along a line, and the engine has to take both ends of it. Upstream Contacts takes one point anywhere
// on that line, and the cylinders sink into each other (the fork's patches/0003-contact-along-parallel-edges.patch,
// vendor/README.md). An engine bump that loses the patch fails here.

import initContacts from './contactModule'
import { afterEach, describe, expect, it } from 'vitest'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'

const contacts = await initContacts()

const PENETRATION_SLOP = 0.005 // mirrors world.ts
const DECK_Y = 1

type Links = Extract<PackageManifest['geometry'], { kind: 'rig' }>['links']

/** a cylinder of cargo, upright or lying along Z */
function round(radius: number, height: number, mass: number, lying = false): PartPackage {
  return register(
    buildPackage(
      {
        id: 'acme.round',
        name: 'Round',
        geometry: { kind: 'rig', links: [{ name: 'shell', shape: { kind: 'cylinder', radius, height }, offset: [0, 0, 0], ...(lying ? { rotation: [Math.PI / 2, 0, 0] as [number, number, number] } : {}) }], joints: [] },
        cargo: { friction: 0.3 },
      },
      `definePart({ params: { mass: { type: 'number', default: ${mass} } }, step() {} })`,
    ),
  )
}

/** a deck running along +X at `speed`, with whatever fixed links stand on it */
function deck(size: [number, number], speed: number, fixed: Links): PartPackage {
  return register(
    buildPackage(
      {
        id: 'acme.lane',
        name: 'Lane',
        geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [size[0], 0.04, size[1]] }, offset: [0, -0.02, 0], conveys: true }, ...fixed], joints: [], bounds: { length: size[0], width: size[1], top: 0.2 } },
      },
      `definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: ${speed}, y: 0, z: 0 }) } })`,
    ),
  )
}

function register(pkg: PartPackage): PartPackage {
  registerPackage(pkg)
  return pkg
}

/** every cargo body's [x, y, z, how upright its own Y axis is] after `seconds` */
function settle(lane: PartPackage, cargo: PartPackage, at: [number, number, number][], seconds: number): number[][] {
  const parts: PartInstance[] = [createSdkPart(lane, 'lane', [0, DECK_Y, 0], 0), ...at.map((p, i) => createSdkPart(cargo, `c${i}`, p, 0))]
  const w = new SimWorld(contacts, { version: SCENE_VERSION, parts, packages: [lane, cargo] }, { hz: 60 })
  try {
    for (let i = 0; i < 60 * seconds; i++) w.step()
    return (w as unknown as { boxes: LiveBox[] }).boxes.map(({ body }) => {
      // Contacts hands out one temporary per getter, so each is read out before the next call
      const p = body.position
      const pos = [p[0], p[1], p[2]]
      const q = body.rotation
      return [...pos, 1 - 2 * (q[0] ** 2 + q[2] ** 2)]
    })
  } finally {
    w.dispose()
  }
}

/** the deepest any two bodies of `diameter` are in each other, measured across the axes `a` and `b` */
function overlap(bodies: number[][], diameter: number, a: 0 | 1 | 2, b: 0 | 1 | 2): number {
  let worst = 0
  for (let i = 0; i < bodies.length; i++) {
    for (let k = 0; k < i; k++) worst = Math.max(worst, diameter - Math.hypot(bodies[i]![a]! - bodies[k]![a]!, bodies[i]![b]! - bodies[k]![b]!))
  }
  return worst
}

/** `n` upright cylinders carried against a stop at x = 1, between rails `play` wider than they are */
function queue(radius: number, height: number, mass: number, n: number, play: number): { bodies: number[][]; overlap: number; across: number } {
  clearPackages()
  const cargo = round(radius, height, mass)
  const length = 2 * n * (2 * radius + 0.06) + 3
  const half = radius + play / 2
  const rail = (name: string, side: number): Links[number] => ({ name, shape: { kind: 'box', size: [length, height * 0.3, 0.01] }, offset: [0, height * 0.4, side * (half + 0.005)] })
  const lane = deck([length, 2 * half + 0.3], 0.4, [{ name: 'stop', shape: { kind: 'box', size: [0.02, height / 2, 2 * half] }, offset: [1.01, height / 4, 0] }, rail('railL', -1), rail('railR', 1)])
  const at = Array.from({ length: n }, (_, i): [number, number, number] => [1 - radius - 0.005 - i * (2 * radius + 0.05), DECK_Y + height / 2 + 0.002, 0])
  const bodies = settle(lane, cargo, at, 12)
  return { bodies, overlap: overlap(bodies, 2 * radius, 0, 2), across: Math.max(...bodies.map((b) => Math.abs(b[2]!))) - play / 2 }
}

describe('round cargo pressed together', () => {
  afterEach(() => clearPackages())

  // measured without the patch: 15 mm and 133 mm of overlap, and 130 mm in the pile below
  for (const [name, radius, height, mass, n, play] of [
    ['ten bottles', 0.0325, 0.2, 0.55, 10, 0.004],
    ['five 200 kg drums', 0.29, 0.88, 200, 5, 0.02],
  ] as const) {
    it(`a queue of ${name} in a guided lane holds its spacing and stands in the lane`, { timeout: 120000 }, () => {
      const q = queue(radius, height, mass, n, play)
      expect(q.bodies).toHaveLength(n)
      expect(q.overlap).toBeLessThan(PENETRATION_SLOP)
      expect(q.across).toBeLessThan(PENETRATION_SLOP)
      for (const b of q.bodies) expect(b[3]).toBeGreaterThan(0.95)
    })
  }

  it('a 4-3-2-1 pile of drums on their sides keeps its height', { timeout: 120000 }, () => {
    const r = 0.29
    const cargo = round(r, 0.88, 200, true)
    const wall = (name: string, side: number): Links[number] => ({ name, shape: { kind: 'box', size: [0.1, 1, 1.4] }, offset: [side * (4 * r + 0.05), 0.5, 0] })
    const lane = deck([4, 1.4], 0, [wall('wallL', -1), wall('wallR', 1)])
    const at: [number, number, number][] = []
    for (let row = 0; row < 4; row++) for (let i = 0; i < 4 - row; i++) at.push([(i * 2 + row - 3) * r, DECK_Y + r + 0.001 + row * r * Math.sqrt(3), 0])
    const bodies = settle(lane, cargo, at, 10)
    expect(overlap(bodies, 2 * r, 0, 1)).toBeLessThan(PENETRATION_SLOP)
    expect(Math.max(...bodies.map((b) => b[1]!))).toBeGreaterThan(DECK_Y + r + 3 * r * Math.sqrt(3) - 0.02)
  })
})
