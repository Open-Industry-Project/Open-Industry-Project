import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { evalPartGeometry, resolvePartParams } from '../core/geometry/geometryEval'
import { builtInScript, compiledDrawings } from '../core/parts/oipBuiltins.generated'
import { compileScript } from '../core/parts/oipBackend'
import { EMPTY_OIP_PART } from '../core/parts/oipSource'
import type { GeometryContext, MeshPart, ParamSchema, ParamValue } from '../core/parts/partApi'
import { buildPackage } from './buildPackage'
import { archivedPartNames, shippedBehavior } from './shippedParts.node'

const pairs = archivedPartNames.map(dir => {
  const rig = JSON.parse(readFileSync('examples/parts/' + dir + '/rig.json', 'utf8'))
  const current = buildPackage(rig, shippedBehavior(dir))
  return { dir, current }
})

type ParamCase = [string, Record<string, ParamValue>]

const CURVE_CASES: ParamCase[] = [
  ['tight turn on a single stand', { sweepDeg: 15, innerRadius: 0.4, width: 0.5, standHeight: 0.6, outerGuard: false }],
  ['two stands at the minimum span between end insets', {
    sweepDeg: 45, width: 0.3, innerRadius: (2 * 0.15 + 0.16) / (Math.PI / 4) - 0.15,
  }],
  ['inner and outer panels at shared and separate heights', {
    sweepDeg: 120, guardHoles: [[1.2, 0.08, 1], [0.7, 0.08, -1], [0.35, 0.05, 1], [0.01, 0.08, -1]],
  }],
  ['low outside guard and a frame too low for legs', {
    innerGuard: false, standHeight: 0.2, guardHeight: 0.1, guardHoles: [[0.6, 0.04, 1], [0.6, 0.04, -1]],
  }],
]

const SPUR_CASES: ParamCase[] = [
  ['a sliver between guard gaps at the cut tolerance', {
    angleFrontDeg: 0, guardGaps: [[-0.1, 0.05, -1], [0.05 + 0.0001, 0.3, -1]],
  }],
  ['mitred ends, rail cuts and gaps on both sides', {
    length: 3, width: 0.8, angleFrontDeg: 35, angleBackDeg: -20,
    guardExtents: [[-1, -1.25, 1.15], [1, -1.55, 1.65]],
    railCuts: [[-1.25, -0.4, -1], [1.15, 0, -1], [1.65, 1.2, 1]],
    guardMitres: [[-1.25, 0.8, -1], [1.15, 1, -1], [1.65, 0.45, 1]],
    guardGaps: [[0.2, 0.5, -1], [0, 0.25, -1], [-1.8, -1.2, 1]],
    guardHoles: [[-0.5, 0.08, 1], [-0.5, 0.08, -1], [0.3, 0.05, -1], [1, 0.06, 1]],
  }],
  ['long bed with intermediate braces and a low guard', {
    length: 8, width: 1.1, angleFrontDeg: -45, angleBackDeg: 15, standHeight: 1.2,
    rightGuard: false, guardHeight: 0.1, guardHoles: [[1.4, 0.05, -1], [0.2, 0.04, -1]],
  }],
]

const EXTRA_DRAW_CASES: Record<string, ParamCase[]> = {
  'belt-conveyor': [
    ['sloped modular belt with raised feet', {
      segments: [[8, 9]], beltTexture: 'modular', width: 0.6, legRests: [[0, 2, 0.12], [5, 8, 0.25]],
      exclusionStart: 2, exclusionEnd: 4,
    }],
    ['openings crossing bends and sensor panels on both sides', {
      segments: [[2, 0], [3, 12], [2, -12]], guardOpenings: [[1.9, 2.1, -1], [4.9, 5.2, 0], [5, 5.4, 1]],
      guardHoles: [[1, 0.08, -1], [1, 0.08, 1], [2, 0.06, 1], [3, 0.04, -1], [5.3, 0.08, 1]],
    }],
    ['retracted rails and mitres at both ends', {
      guardExtents: [[-1, 0.15, 3.95], [1, 0.07, 3.85]],
      guardMitres: [[0.15, 1.3, -1], [3.95, 0.4, -1], [0.07, 0.7, 1], [3.85, 1, 1]],
      railCuts: [[0.15, 1, -1], [3.95, -0.42, -1], [0.07, 0, 1], [3.85, 0.33, 1]],
      guardHoles: [[1, 0.06, 1], [2.5, 0.08, -1]],
    }],
    ['low guard without rails, with heights grouped to tenths of a millimetre', {
      frameRails: false, rightGuard: false, legs: false, guardHeight: 0.1,
      guardHoles: [[0.2, 0.03125, -1], [0.8, 0.0313, -1], [1.2, 0.0312, -1], [1.8, 0.06, 1]],
    }],
    ['short chords and a steep bend', {
      segments: [[0.5, 0], [0.032, 32], [0.5, -15], [0.05, 40]], height: 0.32, tailLeg: false,
    }],
  ],
  'curved-conveyor': [...CURVE_CASES, ['deep end drums', { height: 0.35, sweepDeg: 55 }]],
  'curved-roller': [...CURVE_CASES, ['shallow frame on a wide bed', { frameHeight: 0.1, width: 2 }]],
  'spur-conveyor': [
    ...SPUR_CASES,
    ['one strip with square ends', { angleFrontDeg: 0, conveyorCount: 1 }],
    ['no space between strip insets', { width: 0.2, conveyorCount: 20 }],
    ['metric UVs across a modular belt', { beltTexture: 'modular', width: 1.2, angleBackDeg: 45, conveyorCount: 6 }],
    ['short strips dropped at the splay', { length: 0.8, width: 1, angleFrontDeg: 55, conveyorCount: 9, height: 0.25 }],
  ],
  'spur-roller-conveyor': [
    ...SPUR_CASES,
    ['medium rollers clipped on both ends', { rollerClass: 'medium', angleFrontDeg: -40, angleBackDeg: -20 }],
    ['heavy rollers on a shallow frame', { rollerClass: 'heavy', frameHeight: 0.1, angleFrontDeg: 60 }],
    ['clipped rollers without room for drive bands', {
      rollerClass: 'heavy', length: 0.6, width: 0.6, angleFrontDeg: -45, angleBackDeg: 45,
    }],
  ],
}

function expectValidGeometry(meshes: MeshPart[] | null, label: string): void {
  expect(meshes, label).not.toBeNull()
  for (const m of meshes!) {
    const verts = m.desc.positions.length / 3
    expect(verts, `${label}: empty mesh`).toBeGreaterThan(0)
    expect(m.desc.indices.length % 3, `${label}: triangle index count`).toBe(0)
    let nonFinite = 0
    for (let i = 0; i < m.desc.positions.length; i++) if (!Number.isFinite(m.desc.positions[i])) nonFinite++
    let outOfRange = 0
    for (let i = 0; i < m.desc.indices.length; i++) if (m.desc.indices[i]! >= verts) outOfRange++
    expect(nonFinite, `${label}: finite positions`).toBe(0)
    expect(outOfRange, `${label}: valid indices`).toBe(0)
  }
}

it.each([
  ...pairs.map(({ dir, current }) => ({ dir, source: current.behavior })),
  { dir: 'New Part', source: EMPTY_OIP_PART },
])('ships the exact Rust compiler result for $dir', ({ dir, source }) => {
  // The cache leaves out the source line of each drawing command.
  const compiled = compileScript(source).replace(/"drawLines":\[[\d,]*\],/, '')
  expect(builtInScript(source)).toBe(compiled)
  expect(builtInScript(source + ' ')).toBeUndefined()
  if (JSON.parse(compiled).draw) {
    const key = dir.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    expect(compiledDrawings[key]).toBe(compiled)
  }
})

/**
 * The defaults, then each choice, switch and end of a range on its own. Some parameters matter only together, so for
 * each choice three more settings change all of them at once, the first with every switch the other way.
 */
function settings(schema: ParamSchema): [string, Record<string, ParamValue>][] {
  const defaults = resolvePartParams(schema, {})
  const rows: [string, Record<string, ParamValue>][] = [['defaults', defaults]]
  for (const [key, spec] of Object.entries(schema)) {
    const values: (ParamValue | undefined)[] = spec.type === 'boolean' ? [!spec.default]
      : spec.type === 'enum' ? (spec.options ?? []).map(o => o.value)
      : spec.type === 'number' ? [spec.min, spec.max]
      : spec.type === 'color' && spec.alpha ? ['#10203000']
      : spec.type === 'numberList' && spec.handle?.kind === 'flexPath' ? [[[4, 1.5], [7, 5]], [[1, 0]]] : []
    for (const value of values)
      if (value !== undefined && value !== defaults[key]) rows.push([`${key} ${JSON.stringify(value)}`, { ...defaults, [key]: value }])
  }
  let seed = 22
  const random = () => (seed = seed * 48271 % 2147483647) / 2147483647
  for (const [label, base] of rows.filter(([, row]) => row === defaults || Object.keys(schema).some(key => schema[key]!.type === 'enum' && row[key] !== defaults[key])))
    for (let i = 1; i <= 3; i++) {
      const mixed = { ...base }
      for (const [key, { type, min = 0, max, step = 0.001, default: start }] of Object.entries(schema)) {
        if (type === 'boolean') mixed[key] = i === 1 ? !start : random() < 0.5
        if (type === 'number') mixed[key] = min + Math.round(random() * ((max ?? 3 * Number(start)) - min) / step) * step
      }
      rows.push([`${label}, mixed ${i} ${JSON.stringify(mixed)}`, mixed])
    }
  return rows
}

describe('a draw block', () => {
  const drawn = pairs.filter(({ current }) => JSON.parse(builtInScript(current.behavior)!).draw)

  it.each(drawn)('evaluates the $dir draw block cleanly at the ends of every parameter', ({ dir, current }) => {
    const rows: [string, Record<string, ParamValue>][] = [
      ...settings(current.params),
      ...(EXTRA_DRAW_CASES[dir] ?? []).map(([label, overrides]): [string, Record<string, ParamValue>] => [
        label, resolvePartParams(current.params, overrides),
      ]),
    ]
    for (const [label, params] of rows)
      expectValidGeometry(evalPartGeometry(current.behavior, params), label)
  })

  // Projects hold older copies of these scripts, which have the name of the drawing in place of the block.
  it.each(drawn)('draws $dir in a project that only names the drawing', ({ dir, current }) => {
    const name = dir.replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
    const saved = current.behavior
      .replace(/^ {2}record [^\n]*\n/gm, '')
      .replace(/^ {2}fn [^\n]*\{.*?^ {2}\}\n*/gms, '')
      .replace(/^ {2}draw \{.*?^ {2}\}$/ms, `  drawing ${name};`)
    expect(saved).not.toBe(current.behavior)
    const params = resolvePartParams(current.params, {})
    expect(evalPartGeometry(saved, params)).toEqual(evalPartGeometry(current.behavior, params))
  })

  it('keeps catalog, example and named roller drawings identical across shared grids and seams', () => {
    const catalog = pairs.find(({ dir }) => dir === 'roller-conveyor')!.current
    const example = readFileSync('examples/oip-script/roller-conveyor/behavior.oips', 'utf8')
    const named = `oip Selection {
      param length: number = 4;
      param width: number = 1.524;
      param skew: number = 0;
      param speed: number = 1;
      passive;
      drawing rollerConveyor;
    }`
    const grid = (phase: number, head: boolean, tail: boolean): GeometryContext => {
      const pitch = 0.075
      const deltas = Array.from({ length: 40 }, (_, i): [number, number, number] => [(i - 19.5) * pitch + phase, 0, 0])
      return { pitch, deltas, butt: { head, tail } }
    }
    const gap = grid(0, false, false)
    gap.deltas = gap.deltas!.filter((_, i) => i !== 17 && i !== 18)
    const cases: [string, number, number, number, GeometryContext?][] = [
      ['straight', 4, 1.524, 0],
      ['missing stations', 3, 0.6, 0, gap],
      ['narrow', 0.5, 0.2, 20],
      ['wide', 1, 2.5, -20],
      ['shallow skew', 3, 0.6, 0.0004],
      ['single station', 0.5, 0.6, -12, { deltas: [[0, 0, 0]], pitch: 0.075 }],
      ['both seams', 3, 1.524, 10, grid(0, true, true)],
      ['head seam', 3, 1.524, -15, grid(0.018, true, false)],
      ['tail seam', 3, 1.524, 15, grid(-0.018, false, true)],
    ]
    for (const [label, length, width, skew, ctx] of cases) {
      const params = resolvePartParams(catalog.params, { length, width, skew })
      const expected = evalPartGeometry(catalog.behavior, params, undefined, ctx)
      expectValidGeometry(expected, label)
      expect(expected!.length, label).toBeGreaterThan(0)
      for (const source of [example, named])
        expect(evalPartGeometry(source, params, undefined, ctx), label).toEqual(expected)
    }
  })
})
