import { describe, expect, it } from 'vitest'
import { fixtureGlb } from '../../scene/fixtureGlb'
import { decodeGlb } from '../../scene/glb'
import { modelMeshes } from '../../scene/model'
import { modelSurface } from '../../scene/finishes'
import { BLEND } from '../../scene/surface'

function surface(name: string, transmission?: number, opacity = 1) {
  return {
    name, alphaMode: opacity < 1 ? 'BLEND' : 'OPAQUE',
    pbrMetallicRoughness: { baseColorFactor: [0.8, 0.9, 1, opacity], roughnessFactor: 0.05, metallicFactor: 0 },
    extensions: transmission === undefined ? {} : { KHR_materials_transmission: { transmissionFactor: transmission } },
  }
}

async function readSurfaces(materials: object[]) {
  const primitives = materials.map((_, material) => ({ attributes: { POSITION: 0 }, material }))
  const doc = { materials, nodes: [{ name: 'window', mesh: 0 }], meshes: [{ primitives }] }
  const model = await decodeGlb(fixtureGlb(doc, [{ min: [-1, -1, 0], max: [1, 1, 0.1] }]))
  const textures = { map: () => 0, embedded: () => 0, pattern: () => 0 }
  return modelMeshes(model).map(p => ({ ...p.material, surface: modelSurface(textures, 'window', model, p) }))
}

describe('transmissive glTF materials', () => {
  it('keeps the name and finish while drawing glass in the translucent pass', async () => {
    const [glass] = await readSurfaces([surface('Glass - Default', 1)])
    expect(glass!.name).toBe('Glass - Default')
    expect(glass!.roughness).toBe(0.05)
    expect(glass!.surface.color).toEqual([0.8, 0.9, 1, 0.25])
    expect(glass!.surface.flags & BLEND).toBe(BLEND)
  })

  it('leaves opaque, alpha-blended and zero-transmission materials alone', async () => {
    const materials = await readSurfaces([surface('Metal'), surface('Tint', undefined, 0.4), surface('Coat', 0)])
    expect(materials.map(m => [m.name, m.surface.color[3], m.surface.flags & BLEND]))
      .toEqual([['Metal', 1, 0], ['Tint', 0.4, BLEND], ['Coat', 1, 0]])
  })

  it('handles a pane and frame in one mesh and keeps the lower authored opacity', async () => {
    const [frame, pane] = await readSurfaces([surface('Frame'), surface('Pane', 0.4, 0.5)])
    expect(frame!.surface.flags & BLEND).toBe(0)
    expect(pane!.name).toBe('Pane')
    expect(pane!.surface.color[3]).toBe(0.5)
    expect(pane!.surface.flags & BLEND).toBe(BLEND)
  })
})
