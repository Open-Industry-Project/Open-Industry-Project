// Small hardware uses the parent primitive and its material. Reusing a
// single socket face gives a 16 mm fastener more than one atlas texel.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { GLB_BUFFER, NodeIO } from '@gltf-transform/core'
import { ALL_EXTENSIONS } from '@gltf-transform/extensions'

const io = new NodeIO().registerExtensions(ALL_EXTENSIONS)
const cross = ([a, b, c], [d, e, f]) => [b * f - c * e, c * d - a * f, a * e - b * d]
const circle = (n, r, x = 0, y = 0) => Array.from({ length: n }, (_, i) =>
  [x + r * Math.cos(i * 2 * Math.PI / n), y + r * Math.sin(i * 2 * Math.PI / n)])

// Read the archived images without decoding the compressed geometry.
export async function unpack(bytes) {
  const { json, resources } = await io.binaryToJSON(bytes)
  const images = {}
  for (const { name, bufferView } of json.images ?? []) {
    const { byteOffset = 0, byteLength } = json.bufferViews[bufferView]
    images[name] = Buffer.from(resources[GLB_BUFFER].subarray(byteOffset, byteOffset + byteLength))
  }
  return { images, nodes: json.nodes }
}

// UV coordinates inside unused islands, measured at 2048. The coloured
// polygons use constant UVs, so their edges remain sharp under magnification.
export function palette(p, cx, cy) {
  const uv = {}
  for (const [i, [key, rgb]] of Object.entries({
    black: [32, 37, 39], yellow: [255, 198, 21], white: [232, 234, 232],
    steel: [171, 178, 182, 83, 232], seal: [42, 45, 48, 148, 0, 154],
  }).entries()) {
    const x = cx + 35 * (i - 2)
    p.rect(x, cy - 65, 28, 28, offset => p.put(offset, ...rgb))
    uv[key] = [x / 2048, (cy - 65) / 2048]
  }
  p.rect(cx, cy + 17, 128, 128, (i, x, y) => {
    const r = Math.max(Math.abs(x), .5 * Math.abs(x) + .866 * Math.abs(y))
    if (r < 19) p.put(i, 28, 32, 36, 153, 0, 118)
    else if (r < 23) p.put(i, 95, 102, 111, 82, 210)
    else p.put(i, 187, 193, 202, 79, 229)
  })
  uv.socket = ([x, y]) => [(cx + 55 * x) / 2048, (cy + 17 + 55 * y) / 2048]
  return uv
}

// Keep all authored data in the GLB. Only the marked suffix of the
// attributes and index list is generated. Verify the authored prefix on
// read and again after serialization, including all original UVs.
function authored(doc, signature) {
  const hash = createHash('sha256')
  for (const node of doc.getRoot().listNodes()) {
    const p = node.getMesh().listPrimitives()[0]
    const base = p.getExtras().hardwareBase
    hash.update(node.getName())
    function keep(accessor, count) {
      if (base) accessor.setArray(accessor.getArray().slice(0, count * accessor.getElementSize()))
      hash.update(accessor.getArray())
    }
    for (const name of p.listSemantics().sort()) keep(p.getAttribute(name), base?.vertices)
    keep(p.getIndices(), base?.indices)
  }
  assert.equal(hash.digest('hex'), signature, 'Recheck the hardware placement and UV islands')
}

function append(primitive, { positions, normals, uvs, tangents, indices }) {
  const pos = primitive.getAttribute('POSITION')
  const before = [pos.getMin([]), pos.getMax([])]
  const vertices = pos.getCount()
  primitive.setExtras({ ...primitive.getExtras(), hardwareBase: { vertices, indices: primitive.getIndices().getCount() } })
  function extend(accessor, values) {
    const a = accessor.getArray()
    const b = new a.constructor(a.length + values.length)
    b.set(a)
    b.set(values, a.length)
    accessor.setArray(b)
  }
  for (const name of primitive.listSemantics()) {
    const a = primitive.getAttribute(name)
    const values = { POSITION: positions, NORMAL: normals, TEXCOORD_0: uvs, TANGENT: tangents }[name]
    extend(a, values ?? new Array(positions.length / 3 * a.getElementSize()).fill(name.startsWith('COLOR') ? 65535 : 0))
  }
  assert.ok(pos.getCount() < 65536)
  extend(primitive.getIndices(), indices.map(i => vertices + i))
  assert.deepEqual([pos.getMin([]), pos.getMax([])], before, 'Hardware outside the original rig bounds')
}

export async function decorate(bytes, signature, uv, draw, images) {
  const doc = await io.readBinary(bytes)
  authored(doc, signature)
  for (const image of doc.getRoot().listTextures()) image.setImage(images[image.getName()])
  const parts = new Map()
  function face(name, origin, right, up) {
    const primitive = doc.getRoot().listNodes().find(n => n.getName() === name).getMesh().listPrimitives()[0]
    if (!parts.has(primitive)) parts.set(primitive, { positions: [], normals: [], uvs: [], tangents: [], indices: [] })
    const { positions, normals, uvs, tangents, indices } = parts.get(primitive)
    const normal = cross(right, up)
    // Local millimetres on a plane with outward-facing winding.
    function polygon(color, z, points) {
      const first = positions.length / 3
      for (const [i, [x, y]] of points.entries()) {
        for (let a = 0; a < 3; a++) positions.push((origin[a] + x * right[a] + y * up[a] + z * normal[a]) / 1000)
        normals.push(...normal)
        tangents.push(...right, 1)
        uvs.push(...(typeof color === 'string' ? uv[color] : color[i]))
        if (i >= 2) indices.push(first, first + i - 1, first + i)
      }
    }
    const rect = (color, z, x, y, w, h) => polygon(color, z, [[x, y], [x + w, y], [x + w, y + h], [x, y + h]])
    function screw(x, y, radius, z = 0) {
      polygon('seal', z + .5, circle(10, radius * 1.28, x, y))
      polygon(circle(6, 1).map(uv.socket), z + 1.3, circle(6, radius, x, y))
    }
    function ring(radius, count, size, z = 0) {
      for (const [x, y] of circle(count, radius)) screw(x, y, size, z)
    }
    function plate(x, y, width) {
      const s = width / 100
      const block = (color, z, u, v, w, h) => rect(color, z, x + u * s, y + v * s, w * s, h * s)
      block('black', 1, 0, 0, 100, 40)
      block('yellow', 1.6, 2, 2, 37, 36)
      polygon('black', 2.2, [[5, 6], [36, 6], [20.5, 34]].map(([u, v]) => [x + u * s, y + v * s]))
      block('yellow', 2.8, 19, 15, 3, 10)
      block('yellow', 2.8, 19, 10, 3, 3)
      block('white', 1.6, 44, 6, 49, 2)
      block('white', 1.6, 44, 11, 35, 2)
      for (const u of [44, 50, 53, 56, 62, 68, 71, 75, 78, 82, 88, 91]) block('white', 1.6, u, 18, u % 2 ? 1 : 2, 15)
    }
    return { polygon, rect, screw, ring, plate }
  }
  draw(face)
  for (const [primitive, detail] of parts) append(primitive, detail)
  const result = await io.writeBinary(doc)
  authored(await io.readBinary(result), signature)
  return result
}
