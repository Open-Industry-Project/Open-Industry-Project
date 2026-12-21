import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest } from '../core/parts/partPackage'
import { describe, expect, it } from 'vitest'
import type { PartInstance, SdkPart } from '../core/types'
import type { PartPackage } from '../core/parts/partPackage'
import { createSdkPart } from '../core/scene/scene'
import { registerPackage } from '../core/parts/partRegistry'
import { buildPackage } from './buildPackage'
import { computeSceneOpenings, deriveGuardOpenings } from '../core/guards/guardOpenings'
import { computeSceneExtents, deriveGuardExtents } from '../core/guards/guardExtents'
import { isConveyorLike, partFootprint } from '../core/parts/partGeometry'

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = shippedBehavior(dir)
  if (!manifest) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(
    { id: manifest.id, name: manifest.name, geometry: manifest.geometry, ...(manifest.materials ? { materials: manifest.materials } : {}), ...(manifest.conveyor ? { conveyor: manifest.conveyor } : {}) },
    behavior,
  )
  registerPackage(pkg)
  return pkg
}
const ROLLER_PKG = loadPkg('roller-conveyor')
const BELT_PKG = loadPkg('belt-conveyor')
const SPUR_PKG = loadPkg('spur-conveyor')

function roller(id: string, x: number, z: number, length: number, rotationY = 0): SdkPart {
  const p = createSdkPart(ROLLER_PKG, id, [x, 0.75, z], rotationY)
  Object.assign(p.params, { length, width: 0.6, speed: 1, leftGuard: true, rightGuard: true })
  return p
}
function belt(id: string, x: number, z: number, length: number, rotationY = 0): SdkPart {
  const p = createSdkPart(BELT_PKG, id, [x, 0.75, z], rotationY)
  Object.assign(p.params, { segments: [[length, 0]], width: 0.6, height: 0.5, speed: 1, leftGuard: true, rightGuard: true, legs: false })
  return p
}
function spur(id: string, x: number, z: number, rotationY: number): SdkPart {
  return createSdkPart(SPUR_PKG, id, [x, 0.75, z], rotationY)
}

/**
 * A scene mixing every interaction the grid must not lose: a long butted host line, spurs and belts meeting
 * its sides at both ±Z, perpendicular T-merges, parts sharing a cell, parts straddling cell boundaries
 * (GRID_CELL is 4 m, so the 4/8/12 m positions sit exactly on seams), and far-away parts that must be culled.
 */
function mixedScene(): PartInstance[] {
  const out: PartInstance[] = []
  for (let i = 0; i < 8; i++) out.push(roller(`host${i}`, i * 3, 0, 3)) // butted line through the cell seams
  out.push(spur('spurA', 4, 1.2, Math.PI / 2))
  out.push(spur('spurB', 8, -1.2, -Math.PI / 2))
  out.push(spur('spurC', 12.01, 1.2, Math.PI / 2)) // just off a 4 m cell boundary
  out.push(belt('beltA', 6, 1.3, 2, Math.PI / 2))
  out.push(belt('beltB', 15, 0, 3)) // in line with the host run
  out.push(roller('perp', 9, -1.3, 2, Math.PI / 2))
  out.push(roller('far', 500, 500, 3)) // must be culled, must not appear
  out.push(belt('far2', -400, 300, 3))
  return out
}

describe('footprint grid is a pure speed optimization (grid == naive scan)', () => {
  // The grid is only sound if it can never drop a real contact. These compare each resolver's gridded output
  // against the exhaustive scan it replaced, on a scene built to stress cell boundaries and mixed families.
  const parts = mixedScene()
  const conveyors = parts.filter((p) => isConveyorLike(p))

  it('computeSceneOpenings matches an exhaustive host x opener scan', () => {
    const gridded = computeSceneOpenings(parts)
    for (const host of parts) {
      const naive = deriveGuardOpenings(host, parts)
      const hasNaive = naive.left.length > 0 || naive.right.length > 0
      if (!hasNaive) {
        expect(gridded.get(host.id)).toBeUndefined()
        continue
      }
      expect(gridded.get(host.id)).toEqual(naive)
    }
  })

  it('computeSceneExtents matches an exhaustive mover x host scan', () => {
    const gridded = computeSceneExtents(parts)
    for (const mover of conveyors) {
      const naive = deriveGuardExtents(mover, conveyors)
      const hasNaive = Object.keys(naive).length > 0
      if (!hasNaive) {
        expect(gridded.get(mover.id)).toBeUndefined()
        continue
      }
      expect(gridded.get(mover.id)).toEqual(naive)
    }
  })

  it('the scene actually exercises both resolvers (guards the guard)', () => {
    // a vacuous pass would be worthless - assert the fixture really produces openings and extents
    expect(computeSceneOpenings(parts).size).toBeGreaterThan(0)
    expect(computeSceneExtents(parts).size).toBeGreaterThan(0)
  })
})

// A rig's declared footprint follows the params that resize its links: placement, selection and the layout checks
// read the footprint as where the part is, and bounds written as fixed numbers must not leave it at the default size.
describe('a rig footprint follows its links', () => {
  type Geo = { links: { name: string }[]; bounds?: { params?: unknown } }
  function build(dir: string, id: string, change: (geo: Geo) => void): PartPackage {
    const manifest = structuredClone(RIGS[`../../examples/parts/${dir}/rig.json`]!)
    change(manifest.geometry as unknown as Geo)
    const pkg = buildPackage({ ...manifest, id }, shippedBehavior(dir))
    registerPackage(pkg)
    return pkg
  }
  function box(pkg: PartPackage, params: Record<string, number>): number[] {
    const base = createSdkPart(pkg, 'footprint-follow-probe', [0, 0, 0])
    const f = partFootprint({ ...base, params: { ...base.params, ...params } } as PartInstance)
    return [(f.cx ?? 0) - f.hx, (f.cx ?? 0) + f.hx, f.y0, f.y1, (f.cz ?? 0) - f.hz, (f.cz ?? 0) + f.hz].map((v) => Math.round(v * 1000) / 1000)
  }

  // the despawner's bounds as fixed numbers (2 x 2 x 1), and only its box link
  const fixed = build('despawner', 'test.fixed-bounds-despawner', (geo) => {
    delete geo.bounds!.params
    geo.links = geo.links.filter((l) => l.name === 'mouth')
  })
  // the same with its label link, which core cannot measure
  const withLabel = build('despawner', 'test.fixed-bounds-despawner-label', (geo) => {
    delete geo.bounds!.params
  })

  it('is the declared box at the default params', () => {
    expect(box(fixed, {})).toEqual([-1, 1, 0, 1, -1, 1])
    expect(box(withLabel, {})).toEqual([-1, 1, 0, 1, -1, 1])
  })

  it('moves each side as far as the links moved it, outward and inward', () => {
    expect(box(fixed, { length: 4, width: 3, height: 2 })).toEqual([-2, 2, 0, 2, -1.5, 1.5])
    expect(box(fixed, { length: 0.2, width: 0.2, height: 0.2 })).toEqual([-0.1, 0.1, 0, 0.2, -0.1, 0.1])
  })

  it('only moves a side outward when the rig has a link core cannot measure', () => {
    expect(box(withLabel, { length: 4, width: 3, height: 2 })).toEqual([-2, 2, 0, 2, -1.5, 1.5])
    expect(box(withLabel, { length: 0.2, width: 0.2, height: 0.2 })).toEqual([-1, 1, 0, 1, -1, 1])
  })

  it('leaves a side its bounds tie to a param to that entry', () => {
    // the gantry's bounds are its frame plus a margin, each field tied: the links growing must not be added again
    const gantry = build('gantry', 'test.tied-bounds-gantry', () => {})
    const at = box(gantry, {})
    const grown = box(gantry, { frameLength: 8 })
    expect(grown[1]! - grown[0]!).toBeCloseTo(8.6, 3)
    expect(grown.slice(2)).toEqual(at.slice(2))
  })
})
