import { afterEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage, type RigLamp, type RigMeshShape } from '../../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../../core/parts/partRegistry'
import { partOf, testFactory } from '../../scene/fixture'
import { fixtureGlb } from '../../scene/fixtureGlb'
import { BLEND, GLOW, rgb, UNLIT } from '../../scene/surface'

const brown = rgb(0x331100), grey = rgb(0x808080)
function part(options: { lamp?: Partial<RigLamp>; shape?: Partial<RigMeshShape>; unlit?: boolean; tint?: string } = {}) {
  const materials = [grey, brown].map((v, i) => ({
    name: i ? 'Lens' : 'Body',
    pbrMetallicRoughness: { baseColorFactor: [...v, 1], roughnessFactor: 0.2, metallicFactor: 0 },
    extensions: options.unlit && i ? { KHR_materials_unlit: {} } : {},
  }))
  const primitives = materials.map((_, material) => ({ attributes: { POSITION: 0 }, material }))
  const bytes = fixtureGlb({ materials, nodes: [{ mesh: 0 }], meshes: [{ primitives }] }, [{ min: [0, 0, 0], max: [1, 1, 1] }])
  const pkg: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.signal', name: 'Signal',
    params: { tint: { type: 'color', default: '#000000' } }, behavior: 'definePart({step(){}})',
    assets: [{ id: 'model', mime: 'model/gltf-binary', data: Buffer.from(bytes).toString('base64') }],
    materials: [{ id: 'override', color: [0.12, 0, 0] }],
    geometry: { kind: 'rig', joints: [], links: [{
      name: 'lamp', offset: [0, 0, 0], shape: { kind: 'mesh', asset: 'model', ...options.shape },
      lamps: [{ material: 'Lens', emissive: [1, 0.5, 0], ...options.lamp }],
      colorParam: options.tint && 'tint',
    }] },
  }
  registerPackage(pkg)
  const f = testFactory()
  const a = partOf(pkg.id, options.tint ? { tint: options.tint } : {})
  f.sync(a, { ...a, id: 'b' })
  const lens = (id = 'a') => f.machine(id).slots[1]!.slot
  const body = (id = 'a') => f.machine(id).slots[0]!.slot
  const light = (on: boolean) => f.advance(0.01, { lamps: { a: { lamp: on } } })
  const loaded = Promise.all(f.machine().template.models)
  return { ...f, loaded, light, lens, body }
}

afterEach(clearPackages)

describe('mesh lamps', () => {
  it('owns each lens color independently while sharing the imported mesh and finish', async () => {
    const f = part()
    await f.loaded
    expect(f.body().surface).toBe(f.body('b').surface)
    expect(f.lens().batch).toBe(f.lens('b').batch)
    expect((f.lens().surface.flags >>> 18) & 255).toBe(Math.round(0.2 * 255))
    expect(f.lens().color).toEqual([...brown, 1])
    f.light(true)
    expect(f.lens().surface.flags & GLOW).toBe(GLOW)
    expect(f.lens().color).toEqual([1, 0.5, 0, 1])
    expect(f.lens('b').surface.flags & GLOW).toBe(0)
    expect(f.lens('b').color).toEqual([...brown, 1])
    expect(f.body().color).toEqual([...grey, 1])
    f.light(false)
    expect(f.lens().color).toEqual([...brown, 1])
    expect(f.lens().surface.flags & GLOW).toBe(0)
    f.dispose()
  })

  it('uses the authored off color and applies lens opacity while lit', async () => {
    const f = part({ lamp: { offColor: [0, 0, 1], opacity: 0.5 } })
    await f.loaded
    expect(f.lens().color).toEqual([0, 0, 1, 1])
    f.light(true)
    expect(f.lens().surface.flags & BLEND).toBe(BLEND)
    expect(f.lens().color).toEqual([1, 0.5, 0, 0.5])
    f.light(false)
    expect(f.lens().color).toEqual([0, 0, 1, 1])
    f.dispose()
  })

  it('keeps the signal state if the model arrives after the lamp was lit', async () => {
    const f = part()
    f.light(true)
    await f.loaded
    expect(f.lens().surface.flags & GLOW).toBe(GLOW)
    expect(f.lens('b').surface.flags & GLOW).toBe(0)
    f.dispose()
  })

  it('uses the base color of an unlit lens', async () => {
    const f = part({ unlit: true })
    await f.loaded
    expect(f.lens().surface.flags & UNLIT).toBe(UNLIT)
    expect(f.lens().color).toEqual([...brown, 1])
    f.dispose()
  })

  it('applies named overrides to a lamp, while a whole-model override leaves the owned lens alone', async () => {
    const a = part({ shape: { materials: { Lens: 'override' } } })
    await a.loaded
    expect(a.lens().color).toEqual([0.12, 0, 0, 1])
    expect(a.body().color).toEqual([...grey, 1])
    a.light(true)
    expect(a.lens().surface.flags & GLOW).toBe(GLOW)
    a.dispose()
    const b = part({ shape: { material: 'override' } })
    await b.loaded
    expect(b.body().color).toEqual([0.12, 0, 0, 1])
    expect(b.lens().color).toEqual([...brown, 1])
    b.dispose()
  })

  it('follows a named tint when the lens is both lit and dark', async () => {
    const f = part({ tint: '#4514ccff' })
    await f.loaded
    expect(f.lens().color).toEqual([...rgb(0x4514cc), 1])
    f.light(true)
    expect(f.lens().color).toEqual([...rgb(0x4514cc), 1])
    expect(f.lens().surface.flags & GLOW).toBe(GLOW)
    f.dispose()
  })
})
