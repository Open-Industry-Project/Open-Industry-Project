// @unlocked-realm Draco decoding runs outside the part sandbox.
/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { assetUrl } from '../scene/assets'
import { Finishes } from '../scene/finishes'
import { decodeGlb } from '../scene/glb'
import { modelMeshes } from '../scene/model'
import { writeSurface } from '../scene/packet'
import { PHYSICAL } from '../scene/surface'
import { examplePart, type RigGeo } from './examplePart'

describe('shipped equipment finishes', () => {
  it.each(['oip.six-axis-robot', 'oip.agv'])('binds one set of maps across the driven links on %s', async id => {
    const { head, behavior, geometry, materials, assets } = examplePart<RigGeo>(id)
    const pkg: PartPackage = { ...head, format: PACKAGE_FORMAT, behavior, geometry, materials, assets, params: {} }
    const file = assetUrl(assets.find(a => a.id === 'glb')!)
    const model = await decodeGlb(readFileSync('public' + file))
    // Door markings, face plates and fasteners stay in the parent primitive.
    for (const mesh of model.meshes) expect(mesh).toHaveLength(1)
    const layers = new Map<string, number>()
    function layer(key: string) {
      if (!layers.has(key)) layers.set(key, layers.size + 1)
      return layers.get(key)!
    }
    const paints = new Finishes({ map: a => layer(assetUrl(a)), embedded: layer, pattern: () => 0 }, pkg, {})
    const channels = new Set<number>()
    for (const link of geometry.links) {
      if (link.shape.kind !== 'mesh') continue
      const parts = modelMeshes(model, link.shape)
      expect(parts.length).toBeGreaterThan(0)
      for (const part of parts) {
        const words = new Uint32Array(4)
        writeSurface(words, 0, paints.model(file, model, part, link))
        expect(words[2]! & PHYSICAL).toBe(PHYSICAL)
        expect((words[2]! >>> 10) & 0xffff).toBe(0xffff)
        expect(words[0]! & 255).toBeGreaterThan(0)
        expect((words[0]! >>> 16) & 255).toBeGreaterThan(0)
        if (id === 'oip.agv') expect((words[0]! >>> 8) & 255).toBeGreaterThan(0)
        channels.add(words[0]!)
      }
    }
    expect(channels.size).toBe(1)
    expect(layers.size).toBe(id === 'oip.agv' ? 3 : 2)
  })
})
