import { beforeEach, describe, expect, it } from 'vitest'
import { testFactory } from '../scene/fixture'
import { BLEND, GLOW, rgb } from '../scene/surface'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import type { PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { examplePart, type RigGeo } from './examplePart'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'

// A rig's primitive lamp links that share a unit geometry + parent draw as one InstancedMesh (lampBank.ts),
// with paintLamp's two states carried per instance: albedo in instanceColor, glow + opacity in `lampGlow`.
// The stack light is the main case: without the bank its 8 lens tiers are 8 materials and 8 draws.

const { behavior, geometry } = examplePart<RigGeo>('oip.stack-light')
const stackLight = (): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'oip.stack-light',
    name: 'Stack Light',
    params: { segments: { type: 'number', default: 3, min: 1, max: 8, step: 1 } },
    behavior,
    geometry,
  }) as PartPackage
const part = (segments?: number): SdkPart => ({ id: 's', type: 'part', packageId: 'oip.stack-light', position: [0, 0, 0], rotationY: 0, params: segments === undefined ? {} : { segments } })
const TIERS = ['seg1', 'seg2', 'seg3', 'seg4', 'seg5', 'seg6', 'seg7', 'seg8']

function stack(segments = 3) {
  registerPackage(stackLight())
  const f = testFactory()
  f.sync(part(segments))
  const tiers = () => f.machine('s').slots.filter(m => TIERS.includes(m.piece.link!)).map(m => m.slot)
  const tierY = (i: number) => {
    const m = tiers()[i]!.model
    return { y: m[13], h: Math.hypot(m[4]!, m[5]!, m[6]!) }
  }
  return { ...f, tiers, tierY }
}

beforeEach(() => clearPackages())

describe('a stack light draws all tiers as one instanced mesh', () => {
  it('includes all eight links once in link order', () => {
    const f = stack()
    const bank = f.tiers()
    expect(bank.map(t => t.owner.link)).toEqual(TIERS)
    expect(new Set(bank.map(t => t.batch)).size).toBe(1)
    f.dispose()
  })

  it('lights one translucent tier and keeps the others at their dark colors', () => {
    const f = stack()
    const bank = f.tiers()
    const lamp = geometry.links.find(l => l.name === 'seg2')!.lamps![0]!
    const dark = bank.map(t => t.color)
    expect(dark[1]).toEqual([...lamp.offColor!, 1])
    f.advance(0.05, { lamps: { s: { seg2: true } } })
    expect(bank[1]!.color).toEqual([...lamp.emissive, lamp.opacity])
    expect(bank[1]!.surface.flags & (GLOW | BLEND)).toBe(GLOW | BLEND)
    for (const [i, slot] of bank.entries()) if (i !== 1) {
      expect(slot.surface.flags & GLOW).toBe(0)
      expect(slot.color).toEqual(dark[i])
    }
    f.advance(0.05, { lamps: { s: { seg2: false } } })
    expect(bank[1]!.surface.flags & GLOW).toBe(0)
    expect(bank[1]!.color).toEqual(dark[1])
    f.dispose()
  })

  it('re-places the instances when the segment count changes (param offsets + sizes reach the bank)', () => {
    const v = stack()
    const { tierY } = v
    const LENS_BOTTOM = 0.196 + 0.025, SEG = 0.05
    expect(tierY(2).h).toBeCloseTo(SEG, 6) // tier 3 used
    expect(tierY(2).y).toBeCloseTo(LENS_BOTTOM + 2.5 * SEG, 6)
    expect(tierY(4).h).toBeLessThan(0.001) // tier 5 parked as a sliver
    v.sync(part(5))
    expect(tierY(4).h).toBeCloseTo(SEG, 6)
    expect(tierY(4).y).toBeCloseTo(LENS_BOTTOM + 4.5 * SEG, 6)
    v.dispose()
  })

  it('a lone lamp link keeps its own mesh (a bank of one saves no draw)', () => {
    registerPackage({
      format: PACKAGE_FORMAT,
      id: 'acme.led',
      name: 'LED',
      params: {},
      behavior: 'definePart({ lamps: [\'led\'], step(){} })',
      geometry: { kind: 'rig', joints: [], links: [{ name: 'led', shape: { kind: 'box', size: [0.01, 0.01, 0.01] }, offset: [0, 0, 0], lamps: [{ emissive: [1, 0, 0] }] }] },
    } as PartPackage)
    const v = testFactory()
    v.sync({ ...part(), packageId: 'acme.led' })
    expect(v.machine('s').slots).toHaveLength(1)
    expect(v.machine('s').slots[0]!.slot.color).toEqual([...rgb(0x2a2d31), 1])
    v.dispose()
  })
})
