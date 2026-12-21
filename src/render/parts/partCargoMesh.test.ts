import { afterEach, describe, expect, it } from 'vitest'
import { CARGO_KIND_PART } from '../../core/frame'
import { fromTRS, ident } from '../../core/geometry/affine'
import { ARRAY_BUFFER, bytesOf, FLOAT, GlbBin, packGlb } from '../../core/glbPack'
import type { RigLink } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { cargoFrame, rigPackage, testFactory } from '../scene/fixture'
import { fixtureGlb } from '../scene/fixtureGlb'
import { decodeGlb } from '../scene/glb'
import { CUBE, mesh, VERTEX_WORDS, type Mesh } from '../scene/mesh'
import { modelMeshes } from '../scene/model'
import { combine } from '../scene/product'
import { BLEND, rgb } from '../scene/surface'

function positions(m: Mesh) {
  return Array.from(m.vertices.filter((_, i) => i % VERTEX_WORDS < 3), v => +v.toFixed(4))
}

async function triangle(data: Int16Array | Float32Array, scale: number, normalized = false, stride?: number) {
  const bin = new GlbBin()
  const bufferView = bin.push(bytesOf(data), ARRAY_BUFFER)
  if (stride) Object.assign(bin.bufferViews[bufferView]!, { byteStride: stride })
  const componentType = data instanceof Int16Array ? 5122 : FLOAT
  const accessors = [{ bufferView, componentType, normalized, count: 3, type: 'VEC3' }]
  if (normalized) accessors.push(
    { bufferView: bin.push(bytesOf(new Int8Array([0, 0, 127, 0, 0, 127, 0, 0, 127]))), componentType: 5120, normalized, count: 3, type: 'VEC3' },
    { bufferView: bin.push(bytesOf(new Uint16Array([0, 0, 32768, 65535, 65535, 0]))), componentType: 5123, normalized, count: 3, type: 'VEC2' },
  )
  const attributes = normalized ? { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 } : { POSITION: 0 }
  const bytes = packGlb({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], accessors,
    nodes: [{ mesh: 0, scale: [scale, scale, scale] }], meshes: [{ primitives: [{ attributes }] }] }, bin)
  const [p] = modelMeshes(await decodeGlb(bytes))
  return { mesh: p!.mesh, local: p!.model }
}
const quantized = () => triangle(new Int16Array([-32767, 0, 0, 0, 32767, 0, 32767, 0, 0]), 2.5, true)

describe('product mesh compilation', () => {
  it('expands normalized integer attributes before transforming them to metres', async () => {
    const out = combine([await quantized()])
    expect(out.vertices).toBeInstanceOf(Float32Array)
    expect(positions(out)).toEqual([-2.5, 0, 0, 0, 2.5, 0, 2.5, 0, 0])
    expect(out.vertices[VERTEX_WORDS * 2 + 6]).toBeCloseTo(1, 4)
    expect(out.vertices[5]).toBeCloseTo(1, 4)
  })

  it('reads unnormalized integer positions whose scale is on the node', async () => {
    const p = await triangle(new Int16Array([0, 0, 0, 250, 0, 0, 0, 750, 0]), .001)
    expect(positions(combine([p]))).toEqual([0, 0, 0, .25, 0, 0, 0, .75, 0])
  })

  it('reads an interleaved attribute through its stride', async () => {
    const p = await triangle(new Float32Array([0, 0, 0, 9, 1, 0, 0, 9, 0, 1, 0, 9]), 1, false, 16)
    p.local = fromTRS([0, 0, 2])
    expect(positions(combine([p]))).toEqual([0, 0, 2, 1, 0, 2, 0, 1, 2])
  })

  it('keeps the index order of a single material group and transforms normals under a reflection', () => {
    const face = CUBE.indices.filter(i => CUBE.vertices[i * VERTEX_WORDS + 4] === 1)
    const out = combine([{ mesh: { ...CUBE, indices: face }, local: fromTRS(undefined, undefined, [-1, 2, 3]) }])
    expect(out.indices).toHaveLength(6)
    expect(out.indices).toEqual(face)
    for (const i of out.indices) {
      expect(out.vertices[i * VERTEX_WORDS]).toBe(-CUBE.vertices[i * VERTEX_WORDS]!)
      expect(out.vertices[i * VERTEX_WORDS + 1]).toBe(1)
      expect(out.vertices[i * VERTEX_WORDS + 4]).toBe(-1)
    }
  })

  it('combines quantized and float pieces without losing colours or crossing index ranges', async () => {
    const plain = mesh({ positions: [0, 0, 0, 1, 0, 0, 0, 1, 0], colors: [1, 0, 0, 0, 1, 0, 0, 0, 1] })
    const out = combine([await quantized(), { mesh: plain, local: ident() }])
    expect(out.vertices).toHaveLength(6 * VERTEX_WORDS)
    expect([...out.indices]).toEqual([0, 1, 2, 3, 4, 5])
    expect(new Uint32Array(out.vertices.buffer)[3 * VERTEX_WORDS + 10]).toBe(0xff0000ff)
  })
})

function pack(jars: number, extra: RigLink[] = []) {
  const array: RigLink['array'] = { copies: jars, step: [.2, 0, 0] }
  const pkg = rigPackage({ kind: 'rig', joints: [], links: [
    { name: 'glass', shape: { kind: 'box', size: [.1, .2, .1] }, offset: [0, 0, 0], color: rgb(0xaaccdd), opacity: .4, array },
    { name: 'lid', shape: { kind: 'box', size: [.1, .02, .1] }, offset: [0, .11, 0], color: rgb(0x333333), array },
    { name: 'tray', shape: { kind: 'box', size: [1, .05, .3] }, offset: [0, -.125, 0], colorParam: 'paint' },
    ...extra,
  ] }, { paint: { type: 'color', default: '#ffffff' } })
  pkg.cargo = { colorParam: 'paint' }
  return pkg
}
function display(pkg: ReturnType<typeof pack>) {
  registerPackage(pkg)
  const f = testFactory()
  const frame = cargoFrame(2)
  frame.kinds.fill(CARGO_KIND_PART)
  frame.shapes = ['pack', 'pack']
  frame.shapeRefs = { pack: { packageId: pkg.id, params: { paint: '#ff0000' } } }
  frame.colors.set([1, 1, 1, 0, 0, 0])
  frame.positions[3] = 4
  const cargo = f.factory.cargo
  cargo.apply(frame)
  return { ...f, frame, cargo, slots: (id = 1) => cargo.bodies.get(id)!.slots }
}

afterEach(clearPackages)
describe('part cargo instances', () => {
  it('merges repeated pieces by appearance, with one glass group and one lid group per pack', () => {
    const f = display(pack(9))
    const pieces = f.slots()
    expect(pieces).toHaveLength(3)
    expect(pieces.map(p => p.item.batch.mesh.indices.length / 3)).toEqual([9 * 12, 9 * 12, 12])
    expect(pieces.map(p => p.tinted)).toEqual([false, false, true])
    expect(pieces[0]!.item.surface.flags & BLEND).toBe(BLEND)
    expect(pieces[0]!.item.batch.mesh.max[0]).toBeCloseTo(1.65)
    for (const [i, p] of pieces.entries()) expect(f.slots(2)[i]!.item.batch).toBe(p.item.batch)
    f.dispose()
  })

  it('keeps a tinted material apart from a fixed material of the same colour across reused frames', () => {
    const f = display(pack(1, [{ name: 'label', shape: { kind: 'box', size: [.1, .1, .01] }, offset: [0, 0, 0], color: [1, 1, 1] }]))
    expect(f.slots()).toHaveLength(4)
    expect(f.slots().filter(p => p.tinted)).toHaveLength(1)
    const tray = f.slots()[2]!.item
    expect(tray.color).toEqual([1, 1, 1, 1])
    expect(f.slots(2)[2]!.item.color).toEqual([0, 0, 0, 1])
    f.frame.colors.set([0, 0, 1])
    f.cargo.apply(f.frame)
    expect(f.slots()[2]!.item).toBe(tray)
    expect(tray.color).toEqual([0, 0, 1, 1])
    expect(f.slots()[3]!.item.color).toEqual([1, 1, 1, 1])
    f.dispose()
  })

  it('distinguishes otherwise identical pieces with different roughness', () => {
    const f = display(pack(1, [.2, .9].map((roughness, i) => ({
      name: 'panel' + i, shape: { kind: 'box', size: [1, 1, 1] }, offset: [0, 0, 0], color: [.5, .5, .5], roughness,
    }))))
    const panels = f.slots().slice(3)
    expect(panels).toHaveLength(2)
    expect(panels[0]!.item.surface.flags).not.toBe(panels[1]!.item.surface.flags)
    f.dispose()
  })

  it('uses the latest pose and tint when a model resolves and ignores a retired owner', async () => {
    const pkg = pack(1, [{ name: 'badge', offset: [0, 0, 0], shape: { kind: 'mesh', asset: 'badge', material: 'ink' }, colorParam: 'paint' }])
    const bytes = fixtureGlb({ nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] },
      [{ min: [0, 0, 0], max: [1, 1, 1] }])
    pkg.assets = [{ id: 'badge', mime: 'model/gltf-binary', data: Buffer.from(bytes).toString('base64') }]
    pkg.materials = [{ id: 'ink', color: [1, 1, 1] }]
    const f = display(pkg)
    expect(f.factory.pending).toBeGreaterThan(0)
    f.frame.count = 1
    f.frame.positions[0] = 5
    f.frame.colors.set([1, 0, 1])
    f.cargo.apply(f.frame)
    await f.cargo.settled()
    expect(f.factory.pending).toBe(0)
    const badge = f.slots().find(s => s.item.owner.link === 'badge')!
    expect(badge.item.model[12]).toBe(5)
    expect(badge.item.color).toEqual([1, 0, 1, 1])
    expect([...f.table.visible()].some(s => s.owner.frameId === 2)).toBe(false)
    f.dispose()
  })
})
