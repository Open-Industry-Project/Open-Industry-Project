// The `route` conveyor bed (core/conveyor/routePath.ts, conveyorBeds.ts routeBed): a level path of straights and turns
// from the part origin, its rows in a `numberList` param. Its ends follow the path, its footprint follows the turns,
// it carries along its heading, a track part seats across its chain (snapTrackOnRoute), and a track part that opts in
// with `track.onBelt` seats along a level belt conveyor (snapTrackOnBelt). The route conveyor and the track part here
// are minimal inline parts, so these pin the engine and not any shipped part.

import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { conveyingSurfaceAt, conveyorSurfaceVelocity } from '../core/conveyor/conveyorSurface'
import { routeNearest, routePieces } from '../core/conveyor/routePath'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { validatePartPackage } from '../core/parts/partValidate'
import { conveyorEndsOf, partFootprint } from '../core/parts/partGeometry'
import { createSdkPart } from '../core/scene/scene'
import { findSnap } from '../core/snap/snapFeatures'
import type { SdkPart } from '../core/types'
import { buildPackage } from '../sim/buildPackage'
import { bundledBehaviors, bundledManifests } from './parts/bundledExamples'

/** a route conveyor: a chain `chainWidth` wide whose path is the `segments` rows */
const ROUTE: PackageManifest = {
  id: 'acme.route-conveyor',
  name: 'Route Conveyor',
  conveyor: { bed: 'route', routeParam: 'segments', widthParam: 'chainWidth', surface: 'belt', speedParam: 'speed' },
  geometry: {
    kind: 'rig',
    links: [{ name: 'chain', hidden: true, conveys: true, shape: { kind: 'box', size: [1.5, 0.04, 0.1] }, offset: [0.75, -0.02, 0] }],
    joints: [],
    bounds: { length: 1.6, width: 0.2, top: 0.0 },
  },
}
const ROUTE_BEHAVIOR = `definePart({ params: {
  segments: { type: 'numberList', columns: ['straight m', 'turn deg', 'radius m'], arity: 3, default: [[1.5, 0, 0.5]] },
  chainWidth: { type: 'number', default: 0.1 },
  speed: { type: 'number', default: 0.3 },
}, step(ctx) { ctx.setSurfaceSpeed(ctx.params.speed) } })`

/** a track part that sits on the conveying surface and fits its width to it; `onBelt` opts in to belt conveyors */
function stationManifest(id: string, onBelt: boolean): PackageManifest {
  return {
    id,
    name: id,
    snap: { track: { fitWidthParam: 'laneWidth', ...(onBelt ? { onBelt: true } : {}) } },
    geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [0.3, 0.3, 0.3] }, offset: [0, 0.15, 0] }], joints: [], bounds: { length: 0.3, width: 0.3, top: 0.3 } },
  }
}
const STATION_BEHAVIOR = "definePart({ params: { laneWidth: { type: 'number', default: 0.2, min: 0.01, max: 2 } }, step() {} })"

const pkgs = new Map<string, PartPackage>()
beforeAll(() => {
  const add = (pkg: PartPackage): void => {
    registerPackage(pkg)
    pkgs.set(pkg.id, pkg)
  }
  add(buildPackage(ROUTE, ROUTE_BEHAVIOR))
  add(buildPackage(stationManifest('acme.station', false), STATION_BEHAVIOR))
  add(buildPackage(stationManifest('acme.belt-station', true), STATION_BEHAVIOR))
  const belt = bundledManifests().find((m) => m.id === 'oip.belt-conveyor')!
  add(buildPackage(belt, bundledBehaviors().get(belt.id)!))
})
afterAll(() => clearPackages())

function conveyor(id: string, segments: number[][], at: [number, number, number], rotationY = 0): SdkPart {
  const c = createSdkPart(pkgs.get('acme.route-conveyor')!, id, at, rotationY) as SdkPart
  Object.assign(c.params, { segments })
  return c
}
const near = (a: number, b: number, eps = 1e-6): boolean => Math.abs(a - b) < eps

describe('route path', () => {
  it('lays rows out as straights and turns, left positive', () => {
    const ps = routePieces([[1, 90, 0.5], [2, 0, 0.5]])
    expect(ps.map((p) => p.arc)).toEqual([false, true, false])
    const last = ps[2]!
    // after a left quarter turn on 0.5 m the chain heads -Z from (1.5, -0.5)
    expect(last.arc).toBe(false)
    if (!last.arc) {
      expect(near(last.x, 1.5) && near(last.z, -0.5) && near(last.h, Math.PI / 2)).toBe(true)
    }
    const n = routeNearest(ps, 1.5 + 0.5 * Math.cos(Math.PI / 4) - 0.02, -0.5 + 0.5 * Math.sin(Math.PI / 4))
    expect(n && n.s > 1 && n.s < 1 + Math.PI / 4).toBe(true)
  })

  it('turns right on a negative turn and clamps a radius under the minimum', () => {
    const ps = routePieces([[0, -90, 0.01]])
    const arc = ps[0]!
    expect(arc.arc).toBe(true)
    if (arc.arc) expect(arc.r).toBeCloseTo(0.15, 6)
  })
})

describe('route bed', () => {
  it('validates, and names its path table and width', () => {
    expect(validatePartPackage(pkgs.get('acme.route-conveyor')).filter((p) => p.field.startsWith('conveyor'))).toEqual([])
    const bare = { ...pkgs.get('acme.route-conveyor')!, conveyor: { bed: 'route', surface: 'belt' } }
    expect(validatePartPackage(bare).some((p) => p.field === 'conveyor.bed')).toBe(true)
  })

  it('puts the front end where the path ends, facing along it', () => {
    const c = conveyor('a', [[1.5, 90, 0.5], [1.5, 0, 0.5]], [10, 1, 5])
    const ends = conveyorEndsOf(c)
    const front = ends.find((e) => e.end === 'front')!
    const back = ends.find((e) => e.end === 'back')!
    expect(near(back.x, 10) && near(back.z, 5) && near(back.outX, -1) && near(back.outZ, 0)).toBe(true)
    expect(near(front.x, 12) && near(front.z, 3) && near(front.outX, 0) && near(front.outZ, -1)).toBe(true)
    expect(front.y).toBe(1)
  })

  it('has a footprint that follows the turn', () => {
    const fp = partFootprint(conveyor('a', [[1.5, 90, 0.5], [1.5, 0, 0.5]], [0, 1, 0]))
    // plan x 0..2 and z -2..0, widened by the cross-section's half width (0.1) each side
    expect(fp.cx! - fp.hx).toBeCloseTo(-0.05, 3) // the frame's end pad past the tail
    expect(fp.cx! + fp.hx).toBeCloseTo(2.1, 3)
    expect(fp.cz! - fp.hz).toBeLessThan(-2)
    expect(fp.cz! + fp.hz).toBeCloseTo(0.1, 3)
  })

  it('carries along the path and has its surface only on the chain', () => {
    const c = conveyor('a', [[1, 90, 0.5]], [0, 1, 0])
    c.params.speed = 0.4
    // half way round the turn about (1, -0.5): heading 45 degrees left of +X
    const x = 1 + 0.5 * Math.sin(Math.PI / 4)
    const z = -0.5 + 0.5 * Math.cos(Math.PI / 4)
    const v = conveyorSurfaceVelocity(c, x, z)!
    expect(near(v.vx, 0.4 * Math.SQRT1_2, 1e-3) && near(v.vz, -0.4 * Math.SQRT1_2, 1e-3)).toBe(true)
    expect(conveyingSurfaceAt(c, x, z)?.y).toBe(1)
    expect(conveyingSurfaceAt(c, x + 0.2, z)).toBeNull()
  })

  it('joins a second conveyor to the end of the first, after its curve', () => {
    const a = conveyor('a', [[1.5, 90, 0.5], [1.5, 0, 0.5]], [0, 1, 0])
    const b = conveyor('b', [[2, 0, 0.5]], [0, 1, 0])
    // dropped near a's front end (2, -2), roughly heading -Z
    const snap = findSnap(b, { position: [2.1, 1, -2.15], rotationY: Math.PI / 2 - 0.2 }, [a])
    expect(snap?.targetId).toBe('a')
    expect(near(snap!.pose.position[0], 2) && near(snap!.pose.position[2], -2)).toBe(true)
    expect(near(snap!.pose.rotationY, Math.PI / 2)).toBe(true)
  })

  it('seats a track part across the chain, turned to the path, with the chain width fitted', () => {
    const a = conveyor('a', [[1.5, 90, 0.5], [1.5, 0, 0.5]], [0, 0.9, 0])
    const st = createSdkPart(pkgs.get('acme.station')!, 's', [2.05, 1.2, -1.2], 0)
    const snap = findSnap(st, { position: [2.05, 1.2, -1.2], rotationY: 1.4 }, [a])
    expect(snap?.targetId).toBe('a')
    // on the last straight (x = 2), at the drop's distance along it, at the chain top, its +X along the flow (-Z)
    expect(near(snap!.pose.position[0], 2) && near(snap!.pose.position[2], -1.2) && near(snap!.pose.position[1], 0.9)).toBe(true)
    expect(near(snap!.pose.rotationY, Math.PI / 2)).toBe(true)
    expect(snap!.paramOverrides?.laneWidth).toBeCloseTo(0.1, 6)
  })
})

describe('track.onBelt', () => {
  const belt = (): SdkPart => {
    const b = createSdkPart(pkgs.get('oip.belt-conveyor')!, 'b', [1, 0.8, 2], 0) as SdkPart
    Object.assign(b.params, { segments: [[3, 0]], width: 0.4 })
    return b
  }

  it('seats a track part that opts in on a level belt, on its centreline at the belt top', () => {
    const st = createSdkPart(pkgs.get('acme.belt-station')!, 's', [2.2, 1.1, 2.3], 0)
    const snap = findSnap(st, { position: [2.2, 1.1, 2.3], rotationY: 0.2 }, [belt()])
    expect(snap?.targetId).toBe('b')
    // 1.2 m along the belt, its centreline z = 2, the belt surface y = 0.8, its +X along the flow
    expect(near(snap!.pose.position[0], 2.2) && near(snap!.pose.position[2], 2) && near(snap!.pose.position[1], 0.8)).toBe(true)
    expect(near(snap!.pose.rotationY, 0)).toBe(true)
    expect(snap!.paramOverrides?.laneWidth).toBeCloseTo(0.4, 6)
  })

  it('does not seat a track part that has not opted in', () => {
    const st = createSdkPart(pkgs.get('acme.station')!, 's', [2.2, 1.1, 2.3], 0)
    expect(findSnap(st, { position: [2.2, 1.1, 2.3], rotationY: 0 }, [belt()])).toBeNull()
  })

  it('does not seat it on a tilted belt', () => {
    const b = belt()
    b.params.segments = [[1.5, 0], [1.5, 10]]
    const st = createSdkPart(pkgs.get('acme.belt-station')!, 's', [2.2, 1.1, 2.3], 0)
    expect(findSnap(st, { position: [2.2, 1.1, 2.3], rotationY: 0 }, [b])).toBeNull()
  })
})
