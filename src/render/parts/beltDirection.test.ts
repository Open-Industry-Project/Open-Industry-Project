import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Object3D } from 'three'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { BELT_TEX_PERIOD } from './common'
import { examplePart } from './examplePart'
import { createCustomVisual } from './sdkPart'

// The arrows weave points toward +u, the belt's authored travel. A belt running the other way samples it mirrored,
// so the chevrons point where the cargo goes, and its scroll advance flips with the mirror so the fabric still moves
// with the cargo (functionMesh.ts, the u-direction note). A curve reversed by the snap's hidden `reverse` flag is the
// case that showed it: its chevrons pointed back at the entrance while the fabric ran to the exit.

const register = (id: string): void => {
  const { head, geometry, materials, assets, behavior } = examplePart(id)
  const { def } = instantiatePartScript(behavior)
  registerPackage({ format: PACKAGE_FORMAT, ...head, params: def?.params ?? {}, behavior, geometry, materials, assets } as PartPackage)
}

const visual = (packageId: string, params: Record<string, unknown>) =>
  createCustomVisual({ id: 'cv_1', type: 'part', packageId, position: [0, 0, 0], rotationY: 0, params: { beltTexture: 'alternate', ...params } } as SdkPart)

interface Ud { tick: (dt: number, running: boolean) => boolean; applyConveyorSpeed: (v: number) => void }

/** the swept bed's own uv transform (createBeltSurface's material.userData.beltUv) */
const sweptUv = (root: Object3D): { offset: { x: number }; repeat: { x: number } } => {
  let uv: { offset: { x: number }; repeat: { x: number } } | null = null
  root.traverse((o) => {
    const m = (o as { material?: { userData?: { beltUv?: typeof uv } } }).material
    if (!uv && m?.userData?.beltUv) uv = m.userData.beltUv
  })
  if (!uv) throw new Error('no swept belt surface')
  return uv
}

/** a fabric bank's first instance: [uMul, rate] */
const bank = (root: Object3D): { uMul: number; rate: number } => {
  let out: { uMul: number; rate: number } | null = null
  root.traverse((o) => {
    if (out || !(o.userData as { beltFabricBank?: boolean }).beltFabricBank) return
    const g = (o as unknown as { geometry: { getAttribute(n: string): { array: ArrayLike<number> } } }).geometry
    out = { uMul: g.getAttribute('fabricUv').array[0]!, rate: g.getAttribute('fabricScroll').array[1]! }
  })
  if (!out) throw new Error('no fabric bank')
  return out
}

beforeEach(() => {
  clearPackages()
  // the weave is an <img> the browser decodes; node has none, and nothing here needs its pixels
  vi.stubGlobal('Image', class { src = ''; complete = false; addEventListener(): void {} })
})
afterEach(() => vi.unstubAllGlobals())

describe('belt arrows point where the belt runs', () => {
  it('a curve samples the weave mirrored when reversed by the snap or by a negative speed, and unmirrored when both cancel', () => {
    register('oip.curved-conveyor')
    const cases: [Record<string, unknown>, number][] = [
      [{ speed: 1, fpmUnits: false }, 1],
      [{ speed: 1, fpmUnits: false, reverse: true }, -1],
      [{ speed: -1, fpmUnits: false }, -1],
      [{ speed: -1, fpmUnits: false, reverse: true }, 1],
    ]
    for (const [params, sign] of cases) {
      const v = visual('oip.curved-conveyor', params)
      ;(v.object.userData as Ud).tick(1 / 60, false)
      expect(sweptUv(v.object).repeat.x, JSON.stringify(params)).toBeCloseTo(sign / BELT_TEX_PERIOD, 12)
      v.dispose()
    }
  })

  it('a curve whose speed a bound tag commands shows its stopped direction from reverse alone', () => {
    register('oip.curved-conveyor')
    // a run replaces the −394 with the tag's value, so the authored sign is not what runs
    const v = visual('oip.curved-conveyor', { fpmUnits: true, speedFpm: -394, speed: -2, reverse: true, speedFpmTag: 'L2_TranSpd' })
    ;(v.object.userData as Ud).tick(1 / 60, false)
    expect(sweptUv(v.object).repeat.x).toBeLessThan(0)
    v.dispose()
  })

  it("a reversed curve's fabric still moves with the cargo, and turns round with the live speed", () => {
    register('oip.curved-conveyor')
    const v = visual('oip.curved-conveyor', { speed: 1, fpmUnits: false, reverse: true })
    const ud = v.object.userData as Ud
    const uv = sweptUv(v.object)
    // the sampled u of a fixed point of the image is (texU − offset)·period/uSign, so the image moves along u at
    // −Δoffset·period/uSign: it must equal the belt's signed speed
    const along = (omega: number): number => {
      ud.applyConveyorSpeed(omega)
      ud.tick(0, true)
      const before = uv.offset.x
      ud.tick(0.01, true)
      return (-(uv.offset.x - before) * BELT_TEX_PERIOD) / Math.sign(uv.repeat.x) / 0.01
    }
    expect(along(-1)).toBeLessThan(0) // the PLC drives it with the snap's reversal: runs toward −u, mirrored
    expect(uv.repeat.x).toBeLessThan(0)
    expect(along(1)).toBeGreaterThan(0) // driven the authored way: unmirrored, toward +u
    expect(uv.repeat.x).toBeGreaterThan(0)
    v.dispose()
  })

  it('a straight belt bank mirrors its u terms and its scroll rate together', () => {
    register('oip.belt-conveyor')
    const v = visual('oip.belt-conveyor', { speed: -1, fpmUnits: false })
    const ud = v.object.userData as Ud
    ud.tick(1 / 60, false)
    expect(bank(v.object).uMul).toBeLessThan(0) // stopped, it shows its authored (negative) direction
    ud.applyConveyorSpeed(-1)
    ud.tick(1 / 60, true)
    // the shader samples u·uMul + base + rate·clock, so a point of the image moves along u at −rate/uMul
    let { uMul, rate } = bank(v.object)
    expect(uMul).toBeLessThan(0)
    expect(-rate / uMul).toBeLessThan(0)
    ud.applyConveyorSpeed(1)
    ud.tick(1 / 60, true)
    ;({ uMul, rate } = bank(v.object))
    expect(uMul).toBeGreaterThan(0)
    expect(-rate / uMul).toBeGreaterThan(0)
    v.dispose()
  })
})
