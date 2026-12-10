/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Box3, BufferAttribute, BufferGeometry, Group, Mesh, PropertyBinding, type Object3D } from 'three'
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js'
import { describe, expect, it } from 'vitest'
import { drawnElsewhere, meshLinkBox, parseGlb } from '../../core/glbBox'
import type { PartAsset, PartPackageGeometry, RigLink } from '../../core/parts/partPackage'
import { prepareMeshInstance, type CarvedMeshShape } from './sdk/materials'

// check-part says where a mesh link's model sits from core's meshLinkBox, which follows by hand what the renderer
// does to the loaded model (prepareMeshInstance: which nodes a link draws, in which frame, at what size). This
// puts the same model through both and compares the boxes, so the checker cannot describe a part the view does
// not draw.

type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Box = number[]

/**
 * The scene the model loader hands the renderer, as far as carving reads it: each node under the name the loader
 * gives it (cleaned, and numbered when taken) with the file's own kept in `userData.name`, its transform, and a box
 * per primitive.
 */
function sceneOf(json: Json): Object3D {
  const used = new Map<string, number>()
  const unique = (raw: string): string => {
    const s = PropertyBinding.sanitizeNodeName(raw)
    const n = used.get(s)
    used.set(s, n === undefined ? 0 : n + 1)
    return n === undefined ? s : `${s}_${n + 1}`
  }
  const names: string[] = (json.nodes ?? []).map((n: Json) => (n.name ? unique(n.name) : ''))
  const build = (i: number): Object3D => {
    const n = json.nodes[i]
    const meshes: Mesh[] = []
    for (const prim of n.mesh != null ? (json.meshes[n.mesh].primitives ?? []) : []) {
      const a = json.accessors?.[prim.attributes?.POSITION]
      if (!a?.min || !a?.max) continue
      const pos = new Float32Array(24)
      for (let k = 0; k < 8; k++) pos.set([k & 1 ? a.max[0] : a.min[0], k & 2 ? a.max[1] : a.min[1], k & 4 ? a.max[2] : a.min[2]], k * 3)
      const g = new BufferGeometry()
      g.setAttribute('position', new BufferAttribute(pos, 3))
      meshes.push(new Mesh(g))
    }
    // one primitive is the node itself; several hang under it as a group
    const o: Object3D = meshes.length === 1 ? meshes[0]! : new Group()
    if (meshes.length > 1) for (const m of meshes) o.add(m)
    o.name = names[i]!
    if (n.name) o.userData.name = n.name
    if (n.matrix) {
      o.matrix.fromArray(n.matrix)
      o.matrix.decompose(o.position, o.quaternion, o.scale)
    } else {
      if (n.translation) o.position.fromArray(n.translation)
      if (n.rotation) o.quaternion.fromArray(n.rotation)
      if (n.scale) o.scale.fromArray(n.scale)
    }
    for (const c of n.children ?? []) o.add(build(c))
    return o
  }
  const scene = new Group()
  for (const r of json.scenes?.[json.scene ?? 0]?.nodes ?? []) scene.add(build(r))
  return scene
}

/** each mesh link's box as the checker measures it and as the renderer draws it; null where there is nothing */
function boxes(json: Json, links: readonly Pick<RigLink, 'name' | 'shape'>[]): { link: string; checker: Box | null; drawn: Box | null }[] {
  const referenced = new Set(links.flatMap((l) => (l.shape.kind === 'mesh' && l.shape.node ? [l.shape.node] : [])))
  return links.flatMap((l) => {
    if (l.shape.kind !== 'mesh') return []
    const elsewhere = drawnElsewhere(links, l)
    const carved: CarvedMeshShape = elsewhere ? { ...l.shape, drawnElsewhere: elsewhere } : l.shape
    const core = meshLinkBox(json, carved)
    const inst = prepareMeshInstance(sceneOf(json), carved, undefined, undefined, referenced)
    let drawn: Box | null = null
    if (inst) {
      inst.updateMatrixWorld(true)
      const b = new Box3().setFromObject(inst)
      if (Number.isFinite(b.min.x)) drawn = [b.min.x, b.min.y, b.min.z, b.max.x, b.max.y, b.max.z]
    }
    return [{ link: l.name, checker: core ? [...core.min, ...core.max] : null, drawn }]
  })
}

const r3 = (b: Box | null): Box | null => b && b.map((v) => Math.round(v * 1000) / 1000 + 0)
function expectSame(json: Json, links: readonly Pick<RigLink, 'name' | 'shape'>[]): void {
  const got = boxes(json, links)
  expect(got.map((g) => ({ link: g.link, box: r3(g.checker) }))).toEqual(got.map((g) => ({ link: g.link, box: r3(g.drawn) })))
}

/** a model: a base with a turned arm on it, a hand on the arm, a cover beside the base, and a collider cube */
const cube = (min: number[], max: number[]): Json => ({ min, max })
const MODEL: Json = {
  scene: 0,
  scenes: [{ nodes: [0] }],
  accessors: [cube([-0.5, 0, -0.4], [0.5, 0.2, 0.4]), cube([-0.05, 0, -0.05], [0.05, 0.6, 0.05]), cube([-0.1, -0.02, -0.1], [0.1, 0.02, 0.1]), cube([-0.3, 0, -0.01], [0.3, 0.4, 0.01]), cube([-0.2, -0.2, -0.2], [0.2, 0.2, 0.2])],
  meshes: [0, 1, 2, 3, 4].map((a) => ({ primitives: [{ attributes: { POSITION: a } }] })),
  nodes: [
    { name: 'Root', translation: [1, 0.5, -2], scale: [2, 2, 2], children: [1, 4, 5] },
    { name: 'Base', mesh: 0, children: [2] },
    { name: 'Arm', mesh: 1, translation: [0.2, 0.2, 0], rotation: [0, 0, Math.SQRT1_2, Math.SQRT1_2], children: [3] },
    { name: 'Hand', mesh: 2, translation: [0, 0.6, 0] },
    { name: 'Cover', mesh: 3, translation: [0, 0, 0.5] },
    { name: 'COL_Arm', mesh: 4, translation: [0.2, 0.5, 0] },
  ],
}
const mesh = (name: string, shape: Record<string, unknown>): Pick<RigLink, 'name' | 'shape'> => ({ name, shape: { kind: 'mesh', asset: 'm', ...shape } as RigLink['shape'] })

describe('a mesh link draws what check-part measures', () => {
  it('the test model has something for every link to draw', () => {
    const got = boxes(MODEL, [mesh('all', {}), mesh('arm', { node: 'Arm' })])
    for (const g of got) expect(g.drawn, g.link).not.toBeNull()
  })

  it('a whole-scene link, fitted to a height, scaled, or as it is', () => {
    expectSame(MODEL, [mesh('all', {})])
    expectSame(MODEL, [mesh('all', { fitHeight: 1.5 })])
    expectSame(MODEL, [mesh('all', { scale: 0.25 })])
  })

  it('hideNodes takes subtrees out, and the fit still measures the whole model', () => {
    expectSame(MODEL, [mesh('all', { hideNodes: ['COL_Arm', 'Arm'] })])
    expectSame(MODEL, [mesh('all', { fitHeight: 1, hideNodes: ['COL_Arm', 'Cover'] })])
  })

  it('a piece split off with keepNode, and the link it was split from', () => {
    expectSame(MODEL, [mesh('body', { fitHeight: 1 }), mesh('cover', { fitHeight: 1, keepNode: 'Cover' })])
    expectSame(MODEL, [mesh('body', { fitHeight: 1 }), mesh('arm', { fitHeight: 1, keepNode: 'Arm' }), mesh('hand', { fitHeight: 1, keepNode: 'Hand' })])
  })

  it('node links, each in its own frame, leaving out the nodes other links name', () => {
    expectSame(MODEL, [mesh('base', { node: 'Base' }), mesh('arm', { node: 'Arm' }), mesh('hand', { node: 'Hand' })])
    expectSame(MODEL, [mesh('base', { node: 'Base', hideNodes: ['Hand'] })])
    expectSame(MODEL, [mesh('root', { node: 'Root', hideNodes: ['COL_Arm'] }), mesh('hand', { node: 'Hand' })])
  })

  it('a whole-scene link beside node links of the same model', () => {
    expectSame(MODEL, [mesh('body', {}), mesh('arm', { node: 'Arm' })])
    expectSame(MODEL, [mesh('body', { hideNodes: ['Arm'] }), mesh('arm', { node: 'Arm' }), mesh('hand', { node: 'Hand' })])
  })

  it('a node whose name the loader rewrites', () => {
    const renamed = { ...MODEL, nodes: MODEL.nodes.map((n: Json) => (n.name === 'Arm' ? { ...n, name: 'Left Arm.001' } : n)) }
    expectSame(renamed, [mesh('arm', { node: 'Left Arm.001' })])
    expectSame(renamed, [mesh('body', { hideNodes: ['Left Arm.001'] })])
    expectSame(renamed, [mesh('body', {}), mesh('arm', { keepNode: 'Left Arm.001' })])
  })

  it('the real loader keeps the name a manifest uses, and the link is found by it', async () => {
    const file = { asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: 'Root', children: [1, 2, 3] }, { name: 'Left Arm.001' }, { name: 'Twin' }, { name: 'Twin' }] }
    const loaded = await new Promise<{ scene: Object3D }>((resolve, reject) => new GLTFLoader().parse(JSON.stringify(file), '', resolve, reject))
    const names: string[] = []
    loaded.scene.traverse((o) => names.push(`${o.name}=${String(o.userData.name)}`))
    expect(names).toEqual(['=undefined', 'Root=Root', 'Left_Arm001=Left Arm.001', 'Twin=Twin', 'Twin_1=Twin'])
    const shape = (node: string): CarvedMeshShape => ({ kind: 'mesh', asset: 'm', node })
    expect(prepareMeshInstance(loaded.scene, shape('Left Arm.001'), undefined, undefined, new Set())).not.toBeNull()
    // the cleaned name still finds it, for a part written before the file's name did
    expect(prepareMeshInstance(loaded.scene, shape('Left_Arm001'), undefined, undefined, new Set())).not.toBeNull()
    expect(prepareMeshInstance(loaded.scene, shape('Right Arm'), undefined, undefined, new Set())).toBeNull()
    // a node another link names is left out by the file's name too
    const root = prepareMeshInstance(loaded.scene, shape('Root'), undefined, undefined, new Set(['Root', 'Left Arm.001']))!
    expect(root.children.map((c) => c.userData.name)).toEqual(['Twin', 'Twin'])
  })

  it('a node that is not in the model draws nothing', () => {
    expectSame(MODEL, [mesh('gone', { node: 'Nope' })])
  })

  // every shipped part with a model, read as the app serves it
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const RIGS = import.meta.glob('../../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; geometry: PartPackageGeometry; assets?: PartAsset[] }>
  const shipped = Object.values(RIGS).filter((m) => m.geometry.kind === 'rig' && m.geometry.links.some((l) => l.shape.kind === 'mesh'))
  it('finds shipped parts with a model', () => {
    expect(shipped.length).toBeGreaterThan(1)
  })
  for (const m of shipped) {
    it(`${m.id}: every mesh link`, () => {
      if (m.geometry.kind !== 'rig') return
      const byAsset = new Map<string, RigLink[]>()
      for (const l of m.geometry.links) if (l.shape.kind === 'mesh') byAsset.set(l.shape.asset, [...(byAsset.get(l.shape.asset) ?? []), l])
      for (const [id, links] of byAsset) {
        const asset = (m.assets ?? []).find((a) => a.id === id)
        const file = asset?.url ? join(repo, 'public', asset.url) : ''
        const bytes = asset?.data ? new Uint8Array(Buffer.from(asset.data, 'base64')) : existsSync(file) ? new Uint8Array(readFileSync(file)) : null
        expect(bytes, `the model of asset "${id}"`).not.toBeNull()
        const got = boxes(parseGlb(bytes!).json, links)
        expect(got.some((g) => g.drawn !== null)).toBe(true)
        expect(got.map((g) => ({ link: g.link, box: r3(g.checker) }))).toEqual(got.map((g) => ({ link: g.link, box: r3(g.drawn) })))
      }
    })
  }
})
