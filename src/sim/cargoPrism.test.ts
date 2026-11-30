// cargo.prism (docs/cargo-bodies.md): a cargo part's cylinder links collide as many-sided convex hulls instead of
// Jolt's round CylinderShape. Upright round cylinders pressed together side by side sink into one another and into
// the guide rails, so a queue of bottles against a stop folds into a zig-zag; prisms hold their place.

import initJolt from 'jolt-physics'
import { afterEach, describe, expect, it } from 'vitest'
import { cargoPieces, cargoShapeKey } from '../core/cargoBody'
import { cargoView } from '../core/frame'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest, PartPackage, RigGeometry } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { PartInstance } from '../core/types'
import { cargoCylinderSides } from './bodyFactory'
import { buildPackage } from './buildPackage'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'

const J = await initJolt()

const R = 0.0325 // a 0.5 l PET bottle
const H = 0.2
const DECK_Y = 1
const LANE = 2 * R + 0.004 // the guide rails' clear gap
const N = 10

function bottleManifest(prism: boolean): PackageManifest {
  return {
    id: prism ? 'acme.bottle-prism' : 'acme.bottle-round',
    name: 'Bottle',
    geometry: { kind: 'rig', links: [{ name: 'shell', shape: { kind: 'cylinder', radius: R, height: H }, offset: [0, 0, 0] }], joints: [] },
    cargo: { friction: 0.3, ...(prism ? { prism: true } : {}) },
  }
}
const BOTTLE = "definePart({ params: { mass: { type: 'number', default: 0.55 } }, step() {} })"

// a belt deck along +X at 0.4 m/s, with guide rails each side of the lane and a stop across it at x = 1
const lane = buildPackage(
  {
    id: 'acme.lane',
    name: 'Lane',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'deck', shape: { kind: 'box', size: [3, 0.04, 0.3] }, offset: [0, -0.02, 0], conveys: true },
        { name: 'railL', shape: { kind: 'box', size: [3, 0.06, 0.01] }, offset: [0, 0.08, -(LANE / 2 + 0.005)] },
        { name: 'railR', shape: { kind: 'box', size: [3, 0.06, 0.01] }, offset: [0, 0.08, LANE / 2 + 0.005] },
        { name: 'stop', shape: { kind: 'box', size: [0.02, 0.1, 0.3] }, offset: [1.01, 0.05, 0] },
      ],
      joints: [],
      bounds: { length: 3, width: 0.3, top: 0.13 },
    },
  },
  'definePart({ step(ctx) { ctx.setSurfaceVelocity({ x: 0.4, y: 0, z: 0 }) } })',
)

function load(m: PackageManifest): PartPackage {
  const pkg = buildPackage(m, BOTTLE)
  registerPackage(pkg)
  return pkg
}

/** the smallest centre distance between neighbours of a queue run up against the stop, and how far any strays across */
function queue(prism: boolean): { gap: number; across: number } {
  const bottle = load(bottleManifest(prism))
  registerPackage(lane)
  const parts: PartInstance[] = [createSdkPart(lane, 'lane', [0, DECK_Y, 0], 0)]
  for (let i = 0; i < N; i++) parts.push(createSdkPart(bottle, `b${i}`, [1 - R - 0.005 - i * (2 * R + 0.01), DECK_Y + H / 2 + 0.002, 0], 0))
  const w = new SimWorld(J, { version: SCENE_VERSION, parts, packages: [lane, bottle] }, { hz: 60 })
  try {
    for (let i = 0; i < 60 * 4; i++) w.step()
    const xs: number[] = []
    let across = 0
    for (const b of (w as unknown as { boxes: LiveBox[] }).boxes) {
      const p = b.body.GetPosition()
      xs.push(p.GetX())
      across = Math.max(across, Math.abs(p.GetZ()))
    }
    xs.sort((a, b) => a - b)
    let gap = Infinity
    for (let i = 1; i < xs.length; i++) gap = Math.min(gap, xs[i]! - xs[i - 1]!)
    return { gap, across }
  } finally {
    w.dispose()
  }
}

describe('cargo.prism', () => {
  afterEach(() => clearPackages())

  it('takes enough sides that its flats sag at most 0.2 mm', () => {
    expect(cargoCylinderSides(R)).toBe(29)
    expect(cargoCylinderSides(0.29)).toBe(85)
    expect(cargoCylinderSides(0.001)).toBe(24)
    expect(cargoCylinderSides(5)).toBe(96)
  })

  it('marks its cylinders and keys them apart from a round one', () => {
    const geo = bottleManifest(true).geometry as RigGeometry
    const round = cargoPieces(geo, {}, {})
    const prism = cargoPieces(geo, {}, {}, true)
    expect(round[0]).not.toHaveProperty('prism')
    expect(prism[0]).toMatchObject({ shape: 'cylinder', prism: true })
    expect(cargoShapeKey('acme.b', round)).toMatch(/^acme\.b\|c/)
    expect(cargoShapeKey('acme.b', prism)).toMatch(/^acme\.b\|p/)
    // the declaration reaches the frame's pieces
    const v = cargoView(createSdkPart(load(bottleManifest(true)), 'b', [0, 1, 0], 0))!
    expect(v.body?.pieces[0]).toMatchObject({ prism: true })
  })

  it('a queue of prism bottles against a stop holds its spacing and stays in the lane, where round ones do not', { timeout: 120000 }, () => {
    const prism = queue(true)
    // neighbours touch within the solver's slop, and none is squeezed across the lane
    expect(prism.gap).toBeGreaterThan(2 * R - 0.005) // PENETRATION_SLOP (world.ts)
    expect(prism.across).toBeLessThan(LANE / 2 - R + 0.002)
    // the same queue of round cylinders: measured, bottles pressed through one another and out over the rails
    const round = queue(false)
    expect(round.across).toBeGreaterThan(LANE / 2)
  })
})
