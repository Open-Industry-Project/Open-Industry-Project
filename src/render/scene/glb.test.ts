// @unlocked-realm The GLB decoder runs inside a dedicated worker, outside the part sandbox.
/// <reference types="node" />
import { readdirSync, readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { emptyBox, growBox, meshLinkBox, parseGlb, type MeshShapeLike } from '../../core/glbBox'
import { corners } from '../../core/geometry/affine'
import { decodeGlb } from './glb'
import { VERTEX_WORDS } from './mesh'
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

/** a GLB container holding `doc` and one binary chunk */
function glb(doc: object, bin: Buffer): Uint8Array {
  const json = JSON.stringify(doc)
  const text = Buffer.from(json.padEnd(Math.ceil(json.length / 4) * 4))
  const head = Buffer.alloc(20), mid = Buffer.alloc(8)
  head.write('glTF')
  head.writeUInt32LE(2, 4)
  head.writeUInt32LE(28 + text.length + bin.length, 8)
  head.writeUInt32LE(text.length, 12)
  head.write('JSON', 16)
  mid.writeUInt32LE(bin.length, 0)
  mid.write('BIN\0', 4)
  return new Uint8Array(Buffer.concat([head, text, mid, bin]))
}

/** A GLB of one Draco triangle whose 8-bit vertex colors are `rgba`; `flagged` marks them normalized inside the
 *  Draco data as well as in the accessor, which exporters do or leave out. */
async function dracoTriangle(rgba: number[], flagged: boolean): Promise<Uint8Array> {
  const draco = createRequire(import.meta.url)('draco3dgltf')
  const m = await draco.createEncoderModule({})
  const encoder = new m.Encoder(), builder = new m.MeshBuilder(), shape = new m.Mesh(), out = new m.DracoInt8Array()
  builder.AddFacesToMesh(shape, 1, new Uint32Array([0, 1, 2]))
  const position = builder.AddFloatAttributeToMesh(shape, m.POSITION, 3, 3, new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0]))
  const color = builder.AddUInt8Attribute(shape, m.COLOR, 3, 4, new Uint8Array([...rgba, ...rgba, ...rgba]))
  if (flagged) builder.SetNormalizedFlagForAttribute(shape, color, true)
  const size = encoder.EncodeMeshToDracoBuffer(shape, out)
  const bin = Buffer.alloc(Math.ceil(size / 4) * 4)
  for (let i = 0; i < size; i++) bin[i] = out.GetValue(i) & 255
  for (const owned of [out, shape, builder, encoder]) m.destroy(owned)
  return glb({
    asset: { version: '2.0' },
    extensionsUsed: ['KHR_draco_mesh_compression'],
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: 'Triangle' }],
    meshes: [{ primitives: [{
      attributes: { POSITION: 0, COLOR_0: 1 }, indices: 2,
      extensions: { KHR_draco_mesh_compression: { bufferView: 0, attributes: { POSITION: position, COLOR_0: color } } },
    }] }],
    accessors: [
      { type: 'VEC3', componentType: 5126, count: 3, min: [0, 0, 0], max: [1, 1, 0] },
      { type: 'VEC4', componentType: 5121, normalized: true, count: 3 },
      { type: 'SCALAR', componentType: 5125, count: 3 },
    ],
    bufferViews: [{ buffer: 0, byteLength: size }],
    buffers: [{ byteLength: bin.length }],
  }, bin)
}

describe('KHR_node_visibility', () => {
  const hidden = { KHR_node_visibility: { visible: false } }
  /** one triangle drawn by a node, a child of it, and a separate node */
  function threeNodes(flagged: string[]): Uint8Array {
    const points = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
    const node = (name: string, more: object = {}) => ({ name, mesh: 0, ...more, ...(flagged.includes(name) ? { extensions: hidden } : {}) })
    return glb({
      asset: { version: '2.0' },
      extensionsUsed: ['KHR_node_visibility'],
      scenes: [{ nodes: [0, 2] }],
      nodes: [node('Guard', { children: [1] }), node('Bolt'), node('Frame')],
      meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
      accessors: [{ bufferView: 0, type: 'VEC3', componentType: 5126, count: 3, min: [0, 0, 0], max: [1, 1, 0] }],
      bufferViews: [{ buffer: 0, byteLength: points.byteLength }],
      buffers: [{ byteLength: points.byteLength }],
    }, Buffer.from(points.buffer))
  }
  const drawn = async (flagged: string[], shape: MeshShapeLike = {}) => modelMeshes(await decodeGlb(threeNodes(flagged)), shape).map((p) => p.name)

  it('does not draw a node marked not visible, or anything under it', async () => {
    expect(await drawn([])).toEqual(['Guard', 'Bolt', 'Frame'])
    expect(await drawn(['Bolt'])).toEqual(['Guard', 'Frame'])
    expect(await drawn(['Guard'])).toEqual(['Frame'])
    expect(await drawn(['Guard'], { keepNode: 'Bolt' })).toEqual([])
  })
})

describe('Draco vertex colors', () => {
  // an alpha scaled down twice is nearly 0, and the renderer leaves out what it takes for see-through
  it.each([true, false])('are scaled to 0..1 once (normalized inside the Draco data: %s)', async (flagged) => {
    const model = await decodeGlb(await dracoTriangle([255, 51, 0, 255], flagged))
    const { vertices } = modelMeshes(model, {})[0]!.mesh
    const packed = new Uint8Array(vertices.buffer, vertices.byteOffset + 4 * (VERTEX_WORDS - 1), 4)
    expect([...packed]).toEqual([255, 51, 0, 255])
  })
})
