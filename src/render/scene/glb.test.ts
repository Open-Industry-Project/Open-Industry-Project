// @unlocked-realm The GLB decoder runs inside a dedicated worker, outside the part sandbox.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { emptyBox, growBox, meshLinkBox, parseGlb, type MeshShapeLike } from '../../core/glbBox'
import { corners } from '../../core/geometry/affine'
import { decodeGlb } from './glb'
import { modelMeshes } from './model'

describe('direct model import', () => {
  const files = [...readdirSync('public/part-assets').filter(f => f.endsWith('.glb')).map(f => 'public/part-assets/' + f),
    'public/models/building/Wall_A.glb', 'public/models/SixAxisRobot.glb']
  it.each(files)('retains the placement and bounds of %s', async path => {
    const file = readFileSync(path)
    const doc = parseGlb(file).json
    const model = await decodeGlb(file)
    const named = model.nodes.find(n => n.name && n.mesh !== undefined)
    function check(shape: MeshShapeLike) {
      const result = emptyBox()
      const expected = meshLinkBox(doc, shape)!
      const parts = modelMeshes(model, shape)
      expect(parts.length).toBeGreaterThan(0)
      for (const { model: placement, mesh } of parts) {
        for (const corner of corners(placement, mesh.min, mesh.max)) growBox(result, corner)
      }
      for (const key of ['min', 'max'] as const) for (let i = 0; i < 3; i++) {
        expect(result[key][i]).toBeCloseTo(expected[key][i]!, 2)
      }
    }
    check({})
    if (named) check({ node: named.name })
    check({ fitHeight: 2 })
  })
})
