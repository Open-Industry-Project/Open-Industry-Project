/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { parseParamArgs, withParamArgs } from '../core/parts/partParamArgs'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { buildPackage } from './buildPackage'
import type { PackageManifest } from './buildPackage'

// A product's settings given on a command line (core/parts/partParamArgs.ts withProductSettings), against the
// shipped spawner and pallet: `productSettings.<param>=value` needs no quoting in any shell, each value is checked
// against the product's own param, and the part stores the JSON text it reads.

const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..')
const example = (dir: string) => {
  const manifest = JSON.parse(readFileSync(join(repo, 'examples', 'parts', dir, 'rig.json'), 'utf8')) as PackageManifest
  return buildPackage(manifest, readFileSync(join(repo, 'examples', 'parts', dir, 'behavior.ts'), 'utf8'))
}

describe('product settings as --params', () => {
  const spawner = example('box-spawner')
  beforeAll(() => {
    for (const pkg of [spawner, example('pallet'), example('box')]) registerPackage(pkg)
  })
  afterAll(() => clearPackages())
  const fresh = () => createSdkPart(spawner, 'sp', [0, 0, 0], 0, { placed: true })
  const apply = (part: ReturnType<typeof fresh>, text: string) => withParamArgs(part, parseParamArgs(text))

  it('takes the settings one at a time, checked against the product, and stores them as the JSON the part reads', () => {
    const part = apply(fresh(), 'product=oip.pallet,productSettings.size=1200x800,productSettings.mass=100')
    expect(part.params.product).toBe('oip.pallet')
    expect(JSON.parse(part.params.productSettings as string)).toEqual({ size: '1200x800', mass: 100 })
  })

  it('lays a later setting over the ones the part has, and starts again when the product changes', () => {
    const part = apply(apply(fresh(), 'product=oip.pallet,productSettings.size=1200x800'), 'productSettings.mass=50')
    expect(JSON.parse(part.params.productSettings as string)).toEqual({ size: '1200x800', mass: 50 })
    const whole = apply(part, 'productSettings={"mass":20}')
    expect(JSON.parse(whole.params.productSettings as string)).toEqual({ mass: 20 })
    expect(apply(part, 'productSettings=""').params.productSettings).toBe('')
  })

  it('refuses a name the product lacks, a value out of its range, and text that is not an object', () => {
    const part = apply(fresh(), 'product=oip.pallet')
    expect(() => apply(part, 'productSettings.mas=50')).toThrow(/oip\.pallet has no param "mas" \(it has .*mass/)
    expect(() => apply(part, 'productSettings.mass=5000')).toThrow(/productSettings\.mass=5000 does not fit/)
    expect(() => apply(part, 'productSettings={size:1200x800}')).toThrow(/one at a time instead: productSettings\.<param>=value/)
  })

  it('refuses a setting the spawner takes from its own param for this product, which would be stored and never read', () => {
    // a Box is sized by the spawner's own Box length / width / height / mass, not by its settings
    expect(() => apply(fresh(), 'productSettings.length=0.162')).toThrow(/productSettings\.length: while product="oip\.box", oip\.box-spawner sets it with its own param: give length=<value> instead/)
    expect(() => apply(fresh(), 'productSettings={"mass":1}')).toThrow(/give mass=<value> instead/)
    // the same names are the product's own settings once it is another product
    expect(JSON.parse(apply(fresh(), 'product=oip.pallet,productSettings.mass=20').params.productSettings as string)).toEqual({ mass: 20 })
  })
})
