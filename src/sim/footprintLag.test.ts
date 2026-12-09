import { describe, expect, it } from 'vitest'
import type { PackageManifest, PartPackage } from '../core/parts/partPackage'
import { footprintLag } from '../core/parts/footprintLag'
import { registerPackage } from '../core/parts/partRegistry'
import { buildPackage } from './buildPackage'

// A part's footprint must follow the params that resize its links: placement, selection and the layout checks read
// the footprint as where the part is.

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, PackageManifest>
const BEHAVIORS = import.meta.glob('../../examples/parts/*/behavior.ts', { eager: true, query: '?raw', import: 'default' }) as Record<string, string>
function build(dir: string, change?: (m: PackageManifest) => PackageManifest): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = BEHAVIORS[`../../examples/parts/${dir}/behavior.ts`]
  if (!manifest || behavior === undefined) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(change ? change(structuredClone(manifest)) : manifest, behavior.replace(/\r\n/g, '\n'))
  registerPackage(pkg)
  return pkg
}
const DIRS = Object.keys(RIGS).map((k) => k.split('/').at(-2)!).filter((d) => BEHAVIORS[`../../examples/parts/${d}/behavior.ts`] !== undefined)

describe('footprintLag', () => {
  it.each(DIRS)('%s: no param resizes the links and leaves the footprint behind', (dir) => {
    expect(footprintLag(build(dir)).map((l) => `${l.param} ${l.side}`)).toEqual([])
  })

  it('names each param whose links outgrow fixed bounds, and the side that moved', () => {
    const fixed = build('despawner', (m) => {
      const geo = m.geometry as { bounds?: { params?: unknown } }
      delete geo.bounds!.params
      return { ...m, id: 'test.fixed-bounds-despawner' }
    })
    expect(footprintLag(fixed).map((l) => `${l.param} ${l.side} ${l.links} ${l.footprint}`)).toEqual([
      'length x0 -1 0',
      'length x1 1 0',
      'width z0 -1 0',
      'width z1 1 0',
      'height y1 1 0',
    ])
  })

  it('leaves out a part whose footprint is read from its conveyor bed', () => {
    expect(footprintLag(build('roller-conveyor'))).toEqual([])
  })
})
