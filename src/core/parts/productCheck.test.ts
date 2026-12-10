// A product param names a cargo part of the project. Anything else makes nothing in a run and raises nothing there,
// so it is refused where it is written and reported where it stands.

import { beforeEach, describe, expect, it } from 'vitest'
import { editPartParams } from './partEdit'
import { PACKAGE_FORMAT, type PartPackage } from './partPackage'
import { clearPackages, registerPackage } from './partRegistry'
import { productFindings, productProblem } from './productCheck'
import type { PartInstance, SdkPart } from '../types'

const rig: PartPackage['geometry'] = { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0, 0] }], joints: [] }
const pkg = (id: string, more: Partial<PartPackage>): PartPackage => ({ format: PACKAGE_FORMAT, id, name: id, params: {}, behavior: 'definePart(() => ({}))', geometry: rig, ...more })

const FEED = 'acme.feed'
const CRATE = 'acme.crate'
const BELT = 'acme.belt'

beforeEach(() => {
  clearPackages()
  registerPackage(pkg(FEED, { params: { product: { type: 'string', product: true, default: CRATE }, note: { type: 'string', default: '' } } as PartPackage['params'] }))
  registerPackage(pkg(CRATE, { cargo: {} }))
  registerPackage(pkg(BELT, {}))
})

const feed = (params: Record<string, unknown>): SdkPart => ({ id: 'f', type: 'part', packageId: FEED, position: [0, 0, 0], rotationY: 0, params }) as unknown as SdkPart

describe('productProblem', () => {
  it('passes a cargo part of the project and no product at all', () => {
    expect(productProblem(CRATE)).toBeNull()
    expect(productProblem('')).toBeNull()
  })

  it('names an id the project does not hold, and a part that is not cargo', () => {
    expect(productProblem('acme.missing')).toMatch(/"acme.missing" is not a part of this project/)
    expect(productProblem(BELT)).toMatch(/is not cargo/)
  })
})

describe('a product param', () => {
  it('is refused when written with something that is not a cargo part, and other text params are left alone', () => {
    expect(() => editPartParams(feed({}), 'product=acme.missing')).toThrow(/product: "acme.missing" is not a part of this project/)
    expect(() => editPartParams(feed({}), `product=${BELT}`)).toThrow(/is not cargo/)
    expect(editPartParams(feed({}), 'note=acme.missing').params.note).toBe('acme.missing')
    expect(editPartParams(feed({ product: '' }), `product=${CRATE}`).params.product).toBe(CRATE)
  })

  it('is reported on a placed part, by its own value or the default it falls back to', () => {
    const parts = [feed({ product: 'acme.gone' }), { ...feed({}), id: 'ok' }] as PartInstance[]
    expect(productFindings(parts).map((f) => `${f.partId} ${f.key} ${f.product}`)).toEqual(['f product acme.gone'])
    clearPackages()
    registerPackage(pkg(FEED, { params: { product: { type: 'string', product: true, default: CRATE } } as PartPackage['params'] }))
    // the default's part is gone from the project
    expect(productFindings([feed({})] as PartInstance[]).map((f) => f.product)).toEqual([CRATE])
  })

  it('takes a unit load on a spawner, and reports one on a part that stores single items', () => {
    const LOAD = 'acme.load'
    const RACK = 'acme.rack'
    registerPackage(pkg(LOAD, { unit: {} }))
    registerPackage(pkg(RACK, { holds: { part: CRATE, partParam: 'product' } as PartPackage['holds'], params: { product: { type: 'string', product: true, default: CRATE } } as PartPackage['params'] }))
    expect(productProblem(LOAD)).toBeNull()
    expect(editPartParams(feed({}), `product=${LOAD}`).params.product).toBe(LOAD)
    const rack = { ...feed({ product: LOAD }), id: 'r', packageId: RACK }
    const found = productFindings([feed({ product: LOAD }), rack] as PartInstance[])
    expect(found.map((f) => f.partId)).toEqual(['r'])
    expect(found[0]!.why).toMatch(/is a unit load, and this part stores single items/)
  })
})
