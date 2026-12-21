import { ARRAY_BUFFER, bytesOf, FLOAT, GlbBin, packGlb } from '../../core/glbPack'
import { CUBE, VERTEX_WORDS } from './mesh'

/** Real binary primitives with the declared bounds, suitable for testing both readers of a model. */
export function fixtureGlb(doc: object, bounds: readonly { min: number[]; max: number[] }[]) {
  const bin = new GlbBin()
  const accessors = bounds.map(({ min, max }) => {
    const vertices = new Float32Array(3 * CUBE.indices.length)
    for (const [i, index] of CUBE.indices.entries()) {
      for (let j = 0; j < 3; j++) vertices[i * 3 + j] = CUBE.vertices[VERTEX_WORDS * index + j]! < 0 ? min[j]! : max[j]!
    }
    const bufferView = bin.push(bytesOf(vertices), ARRAY_BUFFER)
    return { min, max, componentType: FLOAT, count: CUBE.indices.length, type: 'VEC3', bufferView }
  })
  return packGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], ...doc, accessors }, bin)
}
