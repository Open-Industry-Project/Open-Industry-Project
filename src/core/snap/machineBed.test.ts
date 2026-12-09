import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from '../parts/partPackage'
import type { PartPackage } from '../parts/partPackage'
import { floorRestPose, partFootprint } from '../parts/partGeometry'
import { clearPackages, registerPackage } from '../parts/partRegistry'
import { FRAME_WALL_THICKNESS } from '../types'
import type { PartInstance, SdkPart } from '../types'
import { findSnapToTarget } from './snapFeatures'

// A machine from a model: a rig with a straight bed and the bounds of its body. The origin is on the deck's top at
// mid-deck, the deck stands 0.8 m up, and the body is wider than the bed, further out on the left (-Z) than the right.
const DECK = 0.8

function pkg(id: string, bounds: Record<string, number> | undefined, width = 0.4): PartPackage {
  return {
    format: PACKAGE_FORMAT,
    id,
    name: id,
    conveyor: { bed: 'straight', surface: 'roller', speedParam: 'speed' },
    params: {
      length: { type: 'number', default: 1, handle: { kind: 'face', axis: 'x' } },
      width: { type: 'number', default: width, handle: { kind: 'face', axis: 'z' } },
      speed: { type: 'number', default: 0.4 },
    },
    behavior: 'definePart({ step(){} })',
    geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.04, width] }, conveys: true }], joints: [], ...(bounds ? { bounds } : {}) },
  } as unknown as PartPackage
}
const place = (id: string, packageId: string, position: [number, number, number], rotationY = 0, params: Record<string, unknown> = {}): SdkPart =>
  ({ id, type: 'part', packageId, position, rotationY, params }) as unknown as SdkPart

describe('a machine with a bed and a body', () => {
  beforeEach(() => {
    registerPackage(pkg('acme.machine', { length: 1, width: 0.9, top: 0.6, bottom: -DECK, centerZ: -0.05 }))
    registerPackage(pkg('acme.lane', undefined, 0.5))
    // bounds with no bottom, wider and taller than the bed, as the built-in conveyors declare them: not a body
    registerPackage(pkg('acme.plain', { length: 4, width: 1.6, top: 2.3 }))
  })
  afterEach(() => clearPackages())

  it('rests on the floor on its body\'s underside, not the bed\'s', () => {
    const m = place('m', 'acme.machine', [0, 0, 0])
    expect(floorRestPose(m as PartInstance, 2, 3)).toEqual([2, DECK, 3])
    const fp = partFootprint(m as PartInstance)
    expect(fp.y0).toBe(-DECK)
    expect(fp.y1).toBe(0.6)
    // the plan stays the bed's, which the end joins and the layout check read
    expect(fp.hx).toBe(0.5)
    expect(fp.hz).toBe(0.2)
  })

  it('keeps the bed\'s own height range for a conveyor whose bounds declare no underside', () => {
    const fp = partFootprint(place('p', 'acme.plain', [0, DECK, 0]) as PartInstance)
    expect(fp.y0).toBe(-0.4)
    expect(fp.y1).toBe(0.05)
  })

  // a 1.2 m lane turned to run along Z, proposed near a side of the host; its seated end is 0.6 m from its centre
  const sideSnap = (hostPkg: string, z: number): number => {
    const host = place('h', hostPkg, [0, DECK, 0])
    const lane = place('l', 'acme.lane', [0, DECK, z], Math.PI / 2, { length: 1.2 })
    const c = findSnapToTarget(lane as PartInstance, { position: [0, DECK, z], rotationY: Math.PI / 2 }, host as PartInstance)
    expect(c).not.toBeNull()
    return Math.abs(c!.pose.position[2]) - 0.6
  }

  it('takes a side merge against the side of its body, each side at its own distance', () => {
    expect(sideSnap('acme.machine', -1.2)).toBeCloseTo(0.5, 6) // 0.9 / 2 + 0.05
    expect(sideSnap('acme.machine', 1.1)).toBeCloseTo(0.4, 6) // 0.9 / 2 - 0.05
  })

  it('seats a side merge on the frame wall of a conveyor whose bounds declare no underside', () => {
    expect(sideSnap('acme.plain', -0.9)).toBeCloseTo(0.2 + FRAME_WALL_THICKNESS, 6)
  })
})
