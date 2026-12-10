import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { partFootprint } from '../core/parts/partGeometry'
import { registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import type { PartInstance } from '../core/types'
import { buildPackage } from './buildPackage'

// A rig's declared footprint follows the params that resize its links: placement, selection and the layout checks
// read the footprint as where the part is, and bounds written as fixed numbers must not leave it at the default size.

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
type Geo = { links: { name: string }[]; bounds?: { params?: unknown } }
function build(dir: string, id: string, change: (geo: Geo) => void): PartPackage {
  const manifest = structuredClone(RIGS[`../../examples/parts/${dir}/rig.json`]!)
  change(manifest.geometry as unknown as Geo)
  const pkg = buildPackage({ ...manifest, id }, BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]!.replace(/\r\n/g, '\n'))
  registerPackage(pkg)
  return pkg
}
function box(pkg: PartPackage, params: Record<string, number>): number[] {
  const base = createSdkPart(pkg, 'footprint-follow-probe', [0, 0, 0])
  const f = partFootprint({ ...base, params: { ...base.params, ...params } } as PartInstance)
  return [(f.cx ?? 0) - f.hx, (f.cx ?? 0) + f.hx, f.y0, f.y1, (f.cz ?? 0) - f.hz, (f.cz ?? 0) + f.hz].map((v) => Math.round(v * 1000) / 1000)
}

describe('a rig footprint follows its links', () => {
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
