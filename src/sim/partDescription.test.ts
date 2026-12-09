import { describe, expect, it } from 'vitest'
import { catalogEntry, formatEntry } from '../core/parts/partCatalog'
import type { PackageManifest } from '../core/parts/partPackage'
import { validatePartPackage } from '../core/parts/partValidate'
import { buildPackage } from './buildPackage'

// A manifest's `description` says what the part is and `attribution` credits a model's author. Both ride the
// package, and the catalog prints them, so a credit a licence asks for has one place to live.

const manifest = (extra: Partial<PackageManifest> = {}): PackageManifest => ({
  id: 'acme.stand',
  name: 'Stand',
  geometry: { kind: 'rig', links: [{ name: 'post', shape: { kind: 'box', size: [0.1, 1, 0.1] }, offset: [0, 0.5, 0] }], joints: [], bounds: { length: 0.1, width: 0.1, top: 1 } },
  ...extra,
})
const BEHAVIOR = 'definePart({ params: {}, step(){} })'

describe('a part description and attribution', () => {
  it('ride the package into the catalog', () => {
    const pkg = buildPackage(manifest({ description: 'A post that holds a sensor.', attribution: 'Model by Acme, CC BY 4.0' }), BEHAVIOR)
    expect(pkg.description).toBe('A post that holds a sensor.')
    expect(pkg.attribution).toBe('Model by Acme, CC BY 4.0')
    const entry = catalogEntry(pkg)
    expect(formatEntry(entry, false).join('\n')).toContain('A post that holds a sensor.')
    expect(formatEntry(entry, false).join('\n')).not.toContain('credit:')
    expect(formatEntry(entry, true).join('\n')).toContain('credit: Model by Acme, CC BY 4.0')
  })

  it('are left off a package that has none', () => {
    const pkg = buildPackage(manifest(), BEHAVIOR)
    expect('description' in pkg).toBe(false)
    expect('attribution' in pkg).toBe(false)
  })

  it('must be text of a bounded length', () => {
    const pkg = buildPackage(manifest(), BEHAVIOR)
    const fields = (p: unknown) => validatePartPackage(p).map((x) => x.field)
    expect(fields({ ...pkg, description: '  ' })).toEqual(['description'])
    expect(fields({ ...pkg, attribution: 7 })).toEqual(['attribution'])
    expect(fields({ ...pkg, description: 'x'.repeat(601) })).toEqual(['description'])
    expect(fields({ ...pkg, attribution: 'y'.repeat(300) })).toEqual([])
  })
})
