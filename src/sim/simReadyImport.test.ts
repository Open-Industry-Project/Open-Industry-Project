import { describe, expect, it } from 'vitest'
import { simReadyBehavior, simReadyPart } from '../core/parts/simReadyRig'
import type { PackageManifest } from '../core/parts/partPackage'
import { validatePart } from './validatePart'

// A freshly imported sim-ready model must load as it is: the behavior the import writes declares every param the
// model's manifest names, so check-part passes before anyone edits the script.

/** a frame mesh, the origin mid-deck on the deck top, and a hidden deck; `conveyor` is the scene's declaration */
function model(conveyor: Record<string, unknown>) {
  const boxes: [number[], number[]][] = [
    [[-0.6, 0, -0.3], [0.6, 1.2, 0.3]],
    [[-0.5, -0.01, -0.2], [0.5, 0.01, 0.2]],
  ]
  return {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0], extras: { oip: { v: 1, id: 'acme.belt', name: 'Belt', origin: 'Origin', conveyor } } }],
    nodes: [
      { name: 'Machine', mesh: 0, children: [1, 2] },
      { name: 'Origin', translation: [0, 0.8, 0] },
      { name: 'COL_Deck', mesh: 1, translation: [0, 0.79, 0], extras: { oip: { hidden: true, conveys: true } } },
    ],
    meshes: boxes.map((_, i) => ({ primitives: [{ attributes: { POSITION: i } }] })),
    accessors: boxes.map(([min, max]) => ({ type: 'VEC3', componentType: 5126, count: 8, min, max })),
  }
}

/** the part folder import-model writes, checked as check-part checks it */
function imported(conveyor: Record<string, unknown>) {
  const r = simReadyPart(model(conveyor))
  if (!r.ok) throw new Error(r.problems.join('\n'))
  const behavior = simReadyBehavior(r.part, 'Belt')
  const manifest = {
    format: 7,
    id: 'acme.belt',
    name: 'Belt',
    category: 'Equipment',
    geometry: r.part.geometry,
    conveyor: r.part.header.conveyor,
    assets: [{ id: 'model', mime: 'model/gltf-binary', data: 'Z2xURg==' }],
  } as unknown as PackageManifest
  return { behavior, result: validatePart(manifest, behavior) }
}

describe('a sim-ready import', () => {
  it('declares the params its conveyor names, so the part loads as written', () => {
    const { behavior, result } = imported({ bed: 'straight', surface: 'roller', speedParam: 'beltSpeed', frictionParam: 'grip' })
    expect(result.ok, result.diagnostics.map((d) => d.message).join('\n')).toBe(true)
    const params = result.package!.params as Record<string, { type: string; default: unknown }>
    expect(params.beltSpeed).toMatchObject({ type: 'number', default: 0 })
    expect(params.grip).toMatchObject({ type: 'number', default: 0.42 })
    expect(params.length).toMatchObject({ type: 'number', default: 1 })
    expect(behavior).toMatch(/beltSpeed: \{ type: 'number'/)
  })

  it('declares nothing more for a conveyor that names no param', () => {
    const { result } = imported({ bed: 'straight', surface: 'belt' })
    expect(result.ok).toBe(true)
    expect(Object.keys(result.package!.params).sort()).toEqual(['length', 'width'])
  })
})
