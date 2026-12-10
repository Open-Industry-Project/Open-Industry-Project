import { describe, expect, it } from 'vitest'
import { partAdvice } from '../core/parts/partAdvice'
import { undeclaredParamReads, unknownCommandNames } from '../core/parts/partAuthoringChecks'
import type { ParamSchema } from '../core/parts/partApi'
import type { PackageManifest } from '../core/parts/partPackage'
import { validatePart } from './validatePart'

// A name a part's author misspells is taken without an error by the host: a param reads undefined, a joint write
// moves nothing, a hidden node stays drawn. Each of these says so where the author can fix it.

const speed = { type: 'number', default: 1 } as ParamSchema[string]

describe('a param read through another name', () => {
  it('sees a read through a name bound to ctx.params', () => {
    const src = ['const p = ctx.params', 'const v = p.sped + p.speed', "const w = p['hieght']", 'p?.lenght'].join('\n')
    expect(undeclaredParamReads(src, { speed }).map((r) => [r.name, r.line, r.column, r.near])).toEqual([
      ['sped', 2, 13, 'speed'],
      ['hieght', 3, 14, undefined],
      ['lenght', 4, 4, undefined],
    ])
  })

  it('sees the keys of a destructuring, by key and not by local name', () => {
    const src = 'const { speed, sped: s, lenght = 2, ...rest } = ctx.params\nconst p = ctx.params\nlet { hieght } = p'
    expect(undeclaredParamReads(src, { speed }).map((r) => [r.name, r.line, r.column])).toEqual([
      ['sped', 1, 16],
      ['lenght', 1, 25],
      ['hieght', 3, 7],
    ])
  })

  it('leaves a name alone that the script also binds to something else', () => {
    // `p` is a callback parameter, a loop variable, a method parameter: a read through it may be of anything
    expect(undeclaredParamReads('const p = ctx.params\nitems.map((p) => p.x)', {})).toEqual([])
    expect(undeclaredParamReads('const p = ctx.params\nitems.map(p => p.x)', {})).toEqual([])
    expect(undeclaredParamReads('const p = ctx.params\nfor (const p of pts) p.x', {})).toEqual([])
    expect(undeclaredParamReads('const p = ctx.params\nfunction f(a, p) { return p.x }', {})).toEqual([])
    // bound to the params in two functions is still the params
    expect(undeclaredParamReads('init(ctx) { const p = ctx.params; p.a }\nstep(ctx) { const p = ctx.params; p.b }', {}).map((r) => r.name)).toEqual(['a', 'b'])
  })

  it('does not take a call, another object or a value of the params for a read', () => {
    const src = ['const p = ctx.params', 'p.hasOwnProperty(k)', 'q.p.x', 'const n = ctx.params.speed', 'n.toFixed', 'sp.x', '// p.gone', "'p.gone'"].join('\n')
    expect(undeclaredParamReads(src, { speed })).toEqual([])
  })
})

describe('a joint, lamp or gripper the script names', () => {
  const known = { joints: ['lift'], lamps: ['red', 'green'], grips: ['hand'] }

  it('reports a name the part does not have, with the near one', () => {
    const src = ['ctx.joints.lfit = 1', 'ctx.joints.lift = 1', 'ctx.lamps.rde = true', "ctx.grips['hnad'] = true", 'const j = ctx.joints', 'j.tilt = 2'].join('\n')
    expect(unknownCommandNames(src, known).map((r) => [r.bag, r.name, r.line, r.near])).toEqual([
      ['joints', 'lfit', 1, 'lift'],
      ['lamps', 'rde', 3, 'red'],
      ['grips', 'hnad', 4, 'hand'],
      ['joints', 'tilt', 6, 'lift'],
    ])
  })

  it('checks only the bags it is given, and no computed name', () => {
    expect(unknownCommandNames('ctx.servos.x.moveTo(1)\nctx.joints[name] = 1\nctx.joints["j" + i] = 1', { joints: [] })).toEqual([])
  })
})

const deck: PackageManifest = {
  id: 'test.deck',
  name: 'Deck',
  geometry: {
    kind: 'rig',
    bounds: { length: 1, width: 1, top: 1 },
    links: [
      { name: 'base', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, 0, 0], lamps: [{ name: 'red', emissive: [1, 0, 0] }] },
      { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.5, 0.1] }, offset: [0, 0.3, 0] },
    ],
    joints: [{ name: 'lift', link: 'arm', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 }],
  },
} as unknown as PackageManifest

describe('validatePart', () => {
  const script = (body: string): string => `definePart({\n  joints: ['lift'],\n  lamps: ['red'],\n  params: { speed: { type: 'number', default: 1 } },\n  step(ctx) {\n    const p = ctx.params\n    ${body}\n  },\n})`

  it('passes the part with every name right', () => {
    const r = validatePart(deck, script('ctx.joints.lift = p.speed; ctx.lamps.red = true'))
    expect(r.diagnostics).toEqual([])
  })

  it('refuses a param misread through a bound name, on its line', () => {
    const r = validatePart(deck, script('ctx.joints.lift = p.sped'))
    expect(r.ok).toBe(false)
    expect(r.diagnostics.map((d) => [d.kind, d.line, d.message])).toEqual([['package', 7, 'ctx.params.sped is not a param of this part, so it reads undefined (did you mean "speed"?)']])
  })

  it('refuses a joint and a lamp the rig lacks', () => {
    const r = validatePart(deck, script('ctx.joints.lfit = 1; ctx.lamps.amber = true'))
    expect(r.diagnostics.map((d) => [d.kind, d.line, d.message])).toEqual([
      ['rig', 7, 'ctx.joints.lfit: the part has no joint "lfit", so the write does nothing (did you mean "lift"?)'],
      ['rig', 7, 'ctx.lamps.amber: the part has no lamp "amber", so the write does nothing (it has: red)'],
    ])
  })
})

/** a binary glTF holding only its JSON: enough for the checker, which reads names and boxes */
function glbOf(json: unknown): string {
  let text = JSON.stringify(json)
  while (text.length % 4 !== 0) text += ' '
  const body = new TextEncoder().encode(text)
  const out = new Uint8Array(20 + body.length)
  const view = new DataView(out.buffer)
  view.setUint32(0, 0x46546c67, true)
  view.setUint32(4, 2, true)
  view.setUint32(8, out.length, true)
  view.setUint32(12, body.length, true)
  view.setUint32(16, 0x4e4f534a, true)
  out.set(body, 20)
  return btoa(String.fromCharCode(...out))
}

describe('a model node or material a mesh link names', () => {
  const model = glbOf({
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ name: 'Body', mesh: 0, children: [1, 2] }, { name: 'Arm', mesh: 0 }, { name: 'COL_Body_01', mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0 }, material: 0 }] }],
    materials: [{ name: 'Paint' }],
    accessors: [{ min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] }],
  })
  const part = (shapes: Record<string, unknown>[]): PackageManifest =>
    ({
      id: 'test.model',
      name: 'Model',
      assets: [{ id: 'model', mime: 'model/gltf-binary', data: model }],
      materials: [{ id: 'red', color: [1, 0, 0] }],
      geometry: { kind: 'rig', bounds: { length: 1, width: 1, top: 1 }, links: shapes.map((shape, i) => ({ name: `l${i}`, offset: [0, 0, 0], shape: { kind: 'mesh', asset: 'model', ...shape } })), joints: [] },
    }) as unknown as PackageManifest
  const warnings = (shapes: Record<string, unknown>[]): string[] => {
    const r = validatePart(part(shapes), 'definePart({ step() {} })')
    expect(r.diagnostics).toEqual([])
    return partAdvice(r.package!, (a) => (a.data ? Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)) : null)).warnings.filter((w) => w.includes('of the model'))
  }

  it('says nothing when every name is in the file', () => {
    expect(warnings([{ hideNodes: ['COL_Body_01', 'Arm'], materials: { Paint: 'red' } }, { node: 'Arm' }])).toEqual([])
    expect(warnings([{ hideNodes: ['Arm'] }, { keepNode: 'Arm' }])).toEqual([])
  })

  it('warns about each one that is not, with what the host does about it', () => {
    expect(warnings([{ hideNodes: ['COL_Bodi_01'] }])).toEqual(['link "l0": hideNodes names "COL_Bodi_01", which is not a node of the model (did you mean "COL_Body_01"?): it hides nothing'])
    expect(warnings([{ node: 'arm' }])).toEqual(['link "l0": node names "arm", which is not a node of the model (did you mean "Arm"?): the link draws nothing'])
    expect(warnings([{}, { keepNode: 'Wrist' }])).toEqual(['link "l1": keepNode names "Wrist", which is not a node of the model: the link draws the whole model'])
    expect(warnings([{ materials: { Piant: 'red' } }])).toEqual(['link "l0": materials names "Piant", which is not a material of the model (did you mean "Paint"?): nothing is remapped'])
  })

  it("warns about a lamp on a material the model does not have", () => {
    const lit = (material: string, materials?: Record<string, string>): string[] => {
      const m = part([materials ? { materials } : {}])
      const link = (m.geometry as unknown as { links: Record<string, unknown>[] }).links[0]!
      link.lamps = [{ material, emissive: [1, 0, 0] }]
      const r = validatePart(m, 'definePart({ step() {} })')
      expect(r.diagnostics).toEqual([])
      return partAdvice(r.package!, (a) => (a.data ? Uint8Array.from(atob(a.data), (c) => c.charCodeAt(0)) : null)).warnings.filter((w) => w.includes('of the model'))
    }
    expect(lit('Paint')).toEqual([])
    expect(lit('Paint', { Paint: 'red' })).toEqual([])
    expect(lit('Piant')).toEqual(['link "l0": lamp material names "Piant", which is not a material of the model (did you mean "Paint"?): lamp "l0" lights nothing'])
  })
})
