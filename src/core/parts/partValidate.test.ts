import { describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT } from './partPackage'
import { validatePartPackage } from './partValidate'

function minimalPackage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    format: PACKAGE_FORMAT,
    id: 'acme.part',
    name: 'Part',
    params: {},
    behavior: 'definePart({ step() {} })',
    geometry: { kind: 'rig', links: [], joints: [] },
    ...over,
  }
}

// What an assembly declaration (partPackage.ts AssemblyDecl) must be to load.
describe('an assembly declaration', () => {
  const base = minimalPackage({
    id: 'acme.base',
    name: 'Base',
    params: { mass: { type: 'number', default: 1 } },
    geometry: { kind: 'cargo', cargoKind: 'box', size: { length: 0.1, width: 0.1, height: 0.02 } },
  })
  const slot = (name: string, extra: object = {}): object => ({ name, part: 'acme.piece', at: [0, 0.02, 0], ...extra })
  const fields = (assembly: unknown, over: object = {}): string[] => validatePartPackage({ ...base, ...over, assembly } as never).map((p) => p.field)

  it('loads with slots, an order, a fixture slot, a product name and what it becomes', () => {
    expect(fields({ product: 'phone', slots: [slot('a'), slot('b', { after: ['a'], reach: 0.01, maxTurn: 20, tolerance: 0.002, quat: [0, 0, 0, 1] }), slot('nest', { hold: true })], becomes: { part: 'acme.whole', at: [0, 0.01, 0] } })).toEqual([])
    expect(fields({ mode: 'loose', slots: [slot('a')] })).toEqual([])
  })

  it('is refused on a part that is not cargo, and when it is not an object with slots', () => {
    expect(fields({ slots: [slot('a')] }, { geometry: { kind: 'rig', links: [], joints: [] } })).toContain('assembly')
    expect(fields({})).toEqual(['assembly'])
    expect(fields({ slots: [slot('a')], mode: 'glued' })).toEqual(['assembly.mode'])
  })

  it('refuses a slot with no name, a name used twice, or the name of a mark the assembly sets', () => {
    expect(fields({ slots: [slot('')] })).toEqual(['assembly.slots[0].name'])
    expect(fields({ slots: [slot('a'), slot('a')] })).toEqual(['assembly.slots[1].name'])
    expect(fields({ slots: [slot('assembled')] })).toEqual(['assembly.slots[0].name'])
    expect(fields({ slots: [slot('occupied')] })).toEqual(['assembly.slots[0].name'])
  })

  it('refuses a place, a turn or a limit that is not what it must be', () => {
    expect(fields({ slots: [{ name: 'a', part: '', at: [0, 0] }] })).toEqual(['assembly.slots[0].part', 'assembly.slots[0].at'])
    expect(fields({ slots: [slot('a', { quat: [0, 0, 0, 2] })] })).toEqual(['assembly.slots[0].quat'])
    expect(fields({ slots: [slot('a', { tolerance: -1, reach: 0, maxTurn: 181, hold: 'yes' })] })).toEqual(['assembly.slots[0].tolerance', 'assembly.slots[0].reach', 'assembly.slots[0].maxTurn', 'assembly.slots[0].hold'])
    expect(fields({ slots: [slot('a', { symmetry: 100 })] })).toEqual(['assembly.slots[0].symmetry'])
    expect(fields({ slots: [slot('a', { symmetry: 360 })] })).toEqual(['assembly.slots[0].symmetry'])
    expect(fields({ slots: [slot('a', { symmetry: 180 }), slot('b', { symmetry: 90 })] })).toEqual([])
  })

  it('refuses an order that names no other slot, or that comes back to itself', () => {
    expect(fields({ slots: [slot('a', { after: ['z'] })] })).toEqual(['assembly.slots'])
    expect(fields({ slots: [slot('a', { after: ['a'] })] })).toEqual(['assembly.slots'])
    expect(fields({ slots: [slot('a', { after: ['b'] }), slot('b', { after: ['a'] })] })).toEqual(['assembly.slots'])
  })

  it('refuses a product named as a slot or a mark, and a becomes that cannot be', () => {
    expect(fields({ product: 'a', slots: [slot('a')] })).toEqual(['assembly.product'])
    expect(fields({ product: 'assembled', slots: [slot('a')] })).toEqual(['assembly.product'])
    expect(fields({ slots: [slot('a')], becomes: {} })).toEqual(['assembly.becomes'])
    expect(fields({ slots: [slot('a')], becomes: { part: 'acme.base' } })).toEqual(['assembly.becomes.part'])
    expect(fields({ mode: 'loose', slots: [slot('a')], becomes: { part: 'acme.whole' } })).toEqual(['assembly.becomes'])
  })
})

// Validation of a package material's `pattern` (PartMaterial.pattern): the two-colour texture the host paints in
// place of an albedo image. A pattern is data an agent writes by hand, so every field it can get wrong is named.
describe('material pattern validation', () => {
  const withMaterials = (materials: unknown[], assets: unknown[] = []): unknown =>
    minimalPackage({
      id: 'acme.marked-post',
      name: 'Marked Post',
      materials,
      assets,
      geometry: {
        kind: 'rig',
        links: [{ name: 'post', shape: { kind: 'box', size: [0.1, 1, 0.1] }, offset: [0, 0.5, 0] }],
        joints: [],
      },
    })
  const problems = (pkg: unknown): string[] => validatePartPackage(pkg).map((p) => `${p.field}: ${p.message}`)
  const hazard = { kind: 'stripes', colors: [[1, 0.6, 0], [0.02, 0.02, 0.02]], angle: 45 }

  it('accepts stripes and a checker, alone or projected by triplanar', () => {
    expect(problems(withMaterials([
      { id: 'tape', pattern: hazard },
      { id: 'tape3d', pattern: { ...hazard, ratio: 0.3 }, triplanar: { space: 'object', scale: 5 } },
      { id: 'flag', pattern: { kind: 'checker', colors: [[1, 1, 1], [0, 0, 0]] }, metalness: 0.1 },
    ]))).toEqual([])
  })

  it('names each malformed field', () => {
    const got = problems(withMaterials([
      { id: 'a', pattern: { kind: 'dots', colors: [[1, 1, 1], [0, 0, 0]] } },
      { id: 'b', pattern: { kind: 'stripes', colors: [[1, 1, 1]] } },
      { id: 'c', pattern: { ...hazard, ratio: 1 } },
      { id: 'd', pattern: { ...hazard, angle: 30 } },
      { id: 'e', pattern: 'stripes' },
    ]))
    expect(got).toEqual([
      "materials[0].pattern.kind: pattern.kind must be 'stripes' or 'checker'",
      'materials[1].pattern.colors: pattern.colors must be two [r, g, b] colours',
      'materials[2].pattern.ratio: pattern.ratio must be a number between 0 and 1',
      'materials[3].pattern.angle: pattern.angle must be 0, 45, 90 or 135',
      'materials[4].pattern: pattern must be an object',
    ])
  })

  it('takes an albedo or a pattern, not both, and lets triplanar project either', () => {
    const asset = { id: 'img', mime: 'image/webp', data: 'AAAA' }
    expect(problems(withMaterials([{ id: 'x', albedo: 'img', pattern: hazard }], [asset]))).toEqual([
      'materials[0].pattern: a material takes an albedo texture or a pattern, not both',
    ])
    expect(problems(withMaterials([{ id: 'x', triplanar: { space: 'world', scale: 2 } }]))).toEqual([
      'materials[0].triplanar: triplanar needs an albedo texture or a pattern to sample',
    ])
  })
})

// A mesh link's spinNodes (partPackage.ts MeshNodeSpin) and slideNodes (MeshNodeSlide): what loads.
const meshNodeFields = (nodes: unknown, link: object = {}, key = 'spinNodes'): string[] =>
  validatePartPackage(
    minimalPackage({
      id: 'acme.rollers',
      name: 'Rollers',
      assets: [{ id: 'model', kind: 'glb', data: '' }],
      geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'mesh', asset: 'model', [key]: nodes }, offset: [0, 0, 0], ...link }], joints: [] },
    }) as never,
  )
    .map((p) => p.field)
    .filter((f) => f.includes(key))

describe('a mesh link with spinNodes', () => {
  it('loads with nodes, an axis and a radius, and with a named speed', () => {
    expect(meshNodeFields([{ nodes: ['Roller_01', 'Roller_02'], axis: [0, 0, -1], radius: 0.025 }])).toEqual([])
    expect(meshNodeFields([{ nodes: ['Fan'], axis: [0, 1, 0], radius: 0.2, speed: 'fanSpeed' }])).toEqual([])
  })

  it('refuses an empty list, no nodes, a zero axis, a radius of 0 and an empty speed name', () => {
    expect(meshNodeFields([])).toEqual(['geometry.links[0].shape.spinNodes'])
    expect(meshNodeFields([{ nodes: [], axis: [0, 0, 0], radius: 0, speed: '' }])).toEqual([
      'geometry.links[0].shape.spinNodes[0].nodes',
      'geometry.links[0].shape.spinNodes[0].axis',
      'geometry.links[0].shape.spinNodes[0].radius',
      'geometry.links[0].shape.spinNodes[0].speed',
    ])
  })

  it('refuses it on an arrayed link, whose copies are clones of one model', () => {
    expect(meshNodeFields([{ nodes: ['Roller_01'], axis: [0, 0, 1], radius: 0.1 }], { array: { copies: 3, step: [0.1, 0, 0] } })).toEqual(['geometry.links[0].shape.spinNodes'])
  })
})

describe('a mesh link with slideNodes', () => {
  const slide = (v: unknown, link: object = {}): string[] => meshNodeFields(v, link, 'slideNodes')
  it('loads with nodes, an axis and a pitch, and with a named speed', () => {
    expect(slide([{ nodes: ['Belt'], axis: [1, 0, 0], pitch: 0.0253 }])).toEqual([])
    expect(slide([{ nodes: ['Chain'], axis: [0, 0, -1], pitch: 0.0254, speed: 'chainSpeed' }])).toEqual([])
  })

  it('refuses an empty list, no nodes, a zero axis, a pitch of 0 and an empty speed name, and an arrayed link', () => {
    expect(slide([])).toEqual(['geometry.links[0].shape.slideNodes'])
    expect(slide([{ nodes: [], axis: [0, 0, 0], pitch: 0, speed: '' }])).toEqual([
      'geometry.links[0].shape.slideNodes[0].nodes',
      'geometry.links[0].shape.slideNodes[0].axis',
      'geometry.links[0].shape.slideNodes[0].pitch',
      'geometry.links[0].shape.slideNodes[0].speed',
    ])
    expect(slide([{ nodes: ['Belt'], axis: [1, 0, 0], pitch: 0.02 }], { array: { copies: 3, step: [0.1, 0, 0] } })).toEqual(['geometry.links[0].shape.slideNodes'])
  })
})
