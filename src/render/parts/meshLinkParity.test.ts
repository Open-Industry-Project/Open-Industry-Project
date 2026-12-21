/// <reference types="node" />
import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { corners } from '../../core/geometry/affine'
import { fixtureGlb } from '../scene/fixtureGlb'
import { decodeGlb } from '../scene/glb'
import { modelMeshes } from '../scene/model'
import { describe, expect, it } from 'vitest'
import { drawnElsewhere, emptyBox, growBox, isEmpty, meshLinkBox, parseGlb } from '../../core/glbBox'
import type { PartAsset, PartPackageGeometry, RigLink } from '../../core/parts/partPackage'

// Compare the checker's accessor bounds with the transformed primitives the renderer submits.
type Json = Record<string, any> // eslint-disable-line @typescript-eslint/no-explicit-any
type Box = number[]

async function boxes(file: Uint8Array, links: readonly Pick<RigLink, 'name' | 'shape'>[]) {
  const json = parseGlb(file).json
  const model = await decodeGlb(file)
  return links.flatMap(l => {
    if (l.shape.kind !== 'mesh') return []
    const carved = { ...l.shape, drawnElsewhere: drawnElsewhere(links, l) }
    const core = meshLinkBox(json, carved)
    const b = emptyBox()
    for (const { model: placement, mesh } of modelMeshes(model, carved)) {
      for (const point of corners(placement, mesh.min, mesh.max)) growBox(b, point)
    }
    const drawn = isEmpty(b) ? null : [...b.min, ...b.max]
    return [{ link: l.name, checker: core ? [...core.min, ...core.max] : null, drawn }]
  })
}

const r3 = (b: Box | null): Box | null => b && b.map((v) => Math.round(v * 1000) / 1000 + 0)
async function expectSame(json: Json, links: readonly Pick<RigLink, 'name' | 'shape'>[]) {
  const got = await boxes(fixtureGlb(json, json.accessors), links)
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
  it('the test model has something for every link to draw', async () => {
    const got = await boxes(fixtureGlb(MODEL, MODEL.accessors), [mesh('all', {}), mesh('arm', { node: 'Arm' })])
    for (const g of got) expect(g.drawn, g.link).not.toBeNull()
  })

  it('a whole-scene link, fitted to a height, scaled, or as it is', async () => {
    await expectSame(MODEL, [mesh('all', {})])
    await expectSame(MODEL, [mesh('all', { fitHeight: 1.5 })])
    await expectSame(MODEL, [mesh('all', { scale: 0.25 })])
    await expectSame(MODEL, [mesh('all', { fitHeight: 1.5, scale: 0.25 })])
  })

  it('hideNodes takes subtrees out, and the fit still measures the whole model', async () => {
    await expectSame(MODEL, [mesh('all', { hideNodes: ['COL_Arm', 'Arm'] })])
    await expectSame(MODEL, [mesh('all', { fitHeight: 1, hideNodes: ['COL_Arm', 'Cover'] })])
  })

  it('a piece split off with keepNode, and the link it was split from', async () => {
    await expectSame(MODEL, [mesh('body', { fitHeight: 1 }), mesh('cover', { fitHeight: 1, keepNode: 'Cover' })])
    await expectSame(MODEL, [mesh('body', { fitHeight: 1 }), mesh('arm', { fitHeight: 1, keepNode: 'Arm' }), mesh('hand', { fitHeight: 1, keepNode: 'Hand' })])
  })

  it('node links, each in its own frame, leaving out the nodes other links name', async () => {
    await expectSame(MODEL, [mesh('base', { node: 'Base' }), mesh('arm', { node: 'Arm' }), mesh('hand', { node: 'Hand' })])
    await expectSame(MODEL, [mesh('base', { node: 'Base', hideNodes: ['Hand'] })])
    await expectSame(MODEL, [mesh('root', { node: 'Root', hideNodes: ['COL_Arm'] }), mesh('hand', { node: 'Hand' })])
  })

  it('a whole-scene link beside node links of the same model', async () => {
    await expectSame(MODEL, [mesh('body', {}), mesh('arm', { node: 'Arm' })])
    await expectSame(MODEL, [mesh('body', { hideNodes: ['Arm'] }), mesh('arm', { node: 'Arm' }), mesh('hand', { node: 'Hand' })])
  })

  it('a node whose name the loader rewrites', async () => {
    const renamed = { ...MODEL, nodes: MODEL.nodes.map((n: Json) => (n.name === 'Arm' ? { ...n, name: 'Left Arm.001' } : n)) }
    await expectSame(renamed, [mesh('arm', { node: 'Left Arm.001' })])
    await expectSame(renamed, [mesh('body', { hideNodes: ['Left Arm.001'] })])
    await expectSame(renamed, [mesh('body', {}), mesh('arm', { keepNode: 'Left Arm.001' })])
  })

  it('keeps literal file names and accepts unique aliases from older manifests', async () => {
    const nodes = [{ name: 'Root', children: [1, 2, 3] }, { name: 'Left Arm.001', mesh: 0 }, { name: 'Twin', mesh: 1 }, { name: 'Twin', mesh: 2 }]
    const loaded = await decodeGlb(fixtureGlb({ ...MODEL, nodes }, MODEL.accessors))
    expect(loaded.nodes.map(n => n.name)).toEqual(['Root', 'Left Arm.001', 'Twin', 'Twin'])
    const named = (node: string) => modelMeshes(loaded, { node })
    expect(named('Left Arm.001')).toHaveLength(1)
    expect(named('Left_Arm001')).toEqual(named('Left Arm.001'))
    expect(named('Right Arm')).toHaveLength(0)
    expect(named('Twin_1')[0]!.mesh).toBe(loaded.meshes[2]![0]!.mesh)
    const carved = modelMeshes(loaded, { node: 'Root', drawnElsewhere: ['Left Arm.001'] })
    expect(carved.map(c => c.name)).toEqual(['Twin', 'Twin'])
    await expectSame({ ...MODEL, nodes }, [mesh('old', { node: 'Left_Arm001' }), mesh('twin', { node: 'Twin_1' })])
  })

  it('a node that is not in the model draws nothing', async () => {
    await expectSame(MODEL, [mesh('gone', { node: 'Nope' })])
  })

  // every shipped part with a model, read as the app serves it
  const repo = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
  const RIGS = import.meta.glob('../../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<string, { id: string; geometry: PartPackageGeometry; assets?: PartAsset[] }>
  const shipped = Object.values(RIGS).filter((m) => m.geometry.kind === 'rig' && m.geometry.links.some((l) => l.shape.kind === 'mesh'))
  it('finds shipped parts with a model', () => {
    expect(shipped.length).toBeGreaterThan(1)
  })
  for (const m of shipped) {
    it(`${m.id}: every mesh link`, async () => {
      if (m.geometry.kind !== 'rig') return
      const byAsset = new Map<string, RigLink[]>()
      for (const l of m.geometry.links) if (l.shape.kind === 'mesh') byAsset.set(l.shape.asset, [...(byAsset.get(l.shape.asset) ?? []), l])
      for (const [id, links] of byAsset) {
        const asset = (m.assets ?? []).find((a) => a.id === id)
        const file = asset?.url ? join(repo, 'public', asset.url) : ''
        const bytes = asset?.data ? new Uint8Array(Buffer.from(asset.data, 'base64')) : existsSync(file) ? new Uint8Array(readFileSync(file)) : null
        expect(bytes, `the model of asset "${id}"`).not.toBeNull()
        const got = await boxes(bytes!, links)
        expect(got.some((g) => g.drawn !== null)).toBe(true)
        expect(got.map((g) => ({ link: g.link, box: r3(g.checker) }))).toEqual(got.map((g) => ({ link: g.link, box: r3(g.drawn) })))
      }
    })
  }
})
