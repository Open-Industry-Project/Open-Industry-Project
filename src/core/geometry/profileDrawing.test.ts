import { expect, it } from 'vitest'
import { compileScript } from '../parts/oipBackend'
import { createGeometryBuilder } from './geometryBuilder'
import { prepareDrawing, type DrawProgram } from './procedural'

const g = createGeometryBuilder()
const section = [[-0.1, -0.02], [0.1, -0.02], [0.1, 0.02], [-0.1, 0.02]] as const
const small = [[-0.04, -0.01], [0.04, -0.01], [0.04, 0.01], [-0.04, 0.01]] as const
const s = JSON.stringify(section)
const t = JSON.stringify(small)
const corners = '[vec3(0,0,0), vec3(span,0,0), vec3(span+1,1,0)]'

function drawing(body: string) {
  const result = JSON.parse(compileScript(`oip Profiles {
    param span: number = 2;
    draw { mesh beam {}; ${body} }
  }`))
  if (result.error) throw Error(result.error)
  return prepareDrawing(result.draw as DrawProgram)
}

it('samples fillets and per-station lofts after each edit, including multiple pieces in a bank', () => {
  const draw = drawing(`
    sweep beam(${s}, fillet(${corners}, 0.2, 4), true);
    loft beam([${s}, ${t}, ${s}], ${corners}, true, "transport");
  `)
  for (const span of [2, 5, 1]) {
    const path = [[0, 0, 0], [span, 0, 0], [span + 1, 1, 0]] as const
    expect(draw({ span })[0]!.desc).toStrictEqual(g.merge(
      g.sweep(section, g.fillet(path, 0.2, 4), { caps: true }),
      g.loft([section, small, section], path, { caps: true, frame: 'transport' }),
    ))
  }
})

it('uses the same arc, curve degrees, rise and distance interpolation as the SDK', () => {
  const draw = drawing(`
    sweep beam(${s}, arc(vec3(span,1,2), 1, 0, 1.5, 12), false, "transport");
    loft beam([${s},${t}], sweptPath([[span,0,0],[90,-2,1],[45,1,-0.2]], 8), true);
  `)
  expect(draw({})[0]!.desc).toStrictEqual(g.merge(
    g.sweep(section, g.arc([2, 1, 2], 1, 0, 1.5, 12), { frame: 'transport' }),
    g.loft([section, small], g.sweptPath([[2, 0, 0], [90, -2, 1], [45, 1, -0.2]], 8), { caps: true }),
  ))
})

it('transforms only geometry emitted so far, including holes, bevels and custom surfaces', () => {
  const outline = [[0, 0], [2, 0], [2, 2], [0, 2]] as const
  const holes = [[[0.6, 0.6], [1, 0.6], [1, 1], [0.6, 1]]] as const
  const draw = drawing(`
    extrude beam("y", 0, 0.2, ${JSON.stringify(outline)}, ${JSON.stringify(holes)}, 0.01);
    transform beam(vec3(1,2,3), quat(0,0,1,0), vec3(2,3,4));
    box beam(vec3(1,1,1),vec3(0,0,0));
    mesh panel {};
    triangle panel(vec3(0,0,0),vec3(1,0,0),vec3(1,1,0));
    transform panel(vec3(0,span,0));
  `)
  const parts = draw({})
  expect(parts[0]!.desc).toStrictEqual(g.merge(
    g.transform(g.extrude(outline, 0, 0.2, { axis: 'y', holes, bevel: 0.01 }),
      { translate: [1, 2, 3], rotate: [0, 0, 1, 0], scale: [2, 3, 4] }),
    g.box([1, 1, 1], [0, 0, 0]),
  ))
  expect(parts[1]!.desc.positions).toEqual([0, 2, 0, 1, 2, 0, 1, 3, 0])
})

it('keeps one triangle per side at a collapsed loft tip', () => {
  const draw = drawing(`loft beam([${s}, [[0,0],[0,0],[0,0],[0,0]]], [vec3(0,0,0),vec3(1,0,0)], true);`)
  expect(draw({})[0]!.desc.indices).toHaveLength(18)
})

it('checks dynamic dimensions and charges repeated transforms against the draw budget', () => {
  const plate = drawing(`extrude beam("x", 0, span, ${s});`)
  expect(() => plate({ span: 0 })).toThrow(/extrusion/)
  expect(plate({})[0]!.desc.indices.length).toBeGreaterThan(0)
  const path = drawing(`sweep beam(${s}, sweptPath([[span,1,0]]));`)
  expect(() => path({ span: 11521 })).toThrow(/32 turns/)
  const scale = drawing('box beam(vec3(1,1,1),vec3(0,0,0)); transform beam(vec3(0,0,0),vec3(1,span,1));')
  expect(() => scale({ span: 0 })).toThrow(/scale/)
  const loop = drawing(`
    sweep beam(${s}, arc(vec3(0,0,0), 2, 0, 1, 256));
    for i in 0..4096 { transform beam(vec3(0,1,0)); }
  `)
  expect(() => loop({})).toThrow(/instruction budget/)
})
