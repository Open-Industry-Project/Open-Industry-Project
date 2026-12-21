import { expect, it } from 'vitest'
import { flexStations } from '../conveyor/flexPath'
import { compileScript } from '../parts/oipBackend'
import type { ParamValue } from '../parts/partApi'
import { meshShape } from './drawKernel'
import { createGeometryBuilder } from './geometryBuilder'
import { drawProcedural, type DrawProgram } from './procedural'

const g = createGeometryBuilder()

function program(draw: string, params = ''): DrawProgram {
  const result = JSON.parse(compileScript(`oip Test { ${params} draw { ${draw} } }`))
  if (result.error) throw Error(result.error)
  return result.draw
}

it('loops over a placement grid and starts with fresh defaults on each evaluation', () => {
  const p = program(`
    mesh bars { instanced: true, omitEmpty: true, link: "base", finish: "frame", castShadow: false };
    box bars(vec3(width, 1, 1), vec3(0, 0, 0));
    for i in 0..gridCount() { instance bars(gridPoint(i)); }
    if buttHead() { instance bars(vec3(gridPitch(), buttTail() ? 1 : 0, 0)); }
  `, 'param width: number = 0.5;')
  const deltas = [[-1, 2, 3], [1, 5, 6]] as const
  expect(drawProcedural(p, { width: 2 }, { deltas, pitch: 0.1, butt: { head: true, tail: true } })).toEqual([{
    link: 'base', finish: 'frame', castShadow: false, desc: g.box([2, 1, 1], [0, 0, 0]),
    instances: [{ position: deltas[0] }, { position: deltas[1] }, { position: [0.1, 1, 0] }],
  }])
  expect(drawProcedural(p, {})).toEqual([])
  expect(drawProcedural(p, {}, { deltas })[0]!.desc).toEqual(g.box([0.5, 1, 1], [0, 0, 0]))
  expect(() => drawProcedural(p, { width: Infinity })).toThrow(/parameter/)
})

it('merges turned pieces and preserves rotation, scale and signed zero in the instance bank', () => {
  const p = program(`
    mesh roller { instanced: true, spin: 0.024, finish: "roller" };
    lathe roller("z", 10, 0, true, [[1, -half], [1, half]]);
    lathe roller("z", 6, half, false, [[2, half], [0, half]]);
    instance roller(vec3(1, 0, -zero), vec3(2, 2, 1));
    instance roller(vec3(0, 0, 0), quat(0, 1, 0, 0));
    instance roller(vec3(2, 2, 2), quat(0, 0, 0, 1), vec3(1, 2, 1));
  `, 'param zero: number = 0; param half: number = 0.5;')
  expect(drawProcedural(p, {})).toEqual([{
    desc: g.merge(g.lathe([[1, -0.5], [1, 0.5]], { axis: 'z', segments: 10 }),
      g.lathe([[2, 0.5], [0, 0.5]], { axis: 'z', segments: 6, startAngle: 0.5, smooth: false })),
    finish: 'roller', spin: { axis: [0, 0, -1], radius: 0.024 },
    instances: [
      { position: [1, 0, -0], scale: [2, 2, 1] },
      { position: [0, 0, 0], quaternion: [0, 1, 0, 0] },
      { position: [2, 2, 2], quaternion: [0, 0, 0, 1], scale: [1, 2, 1] },
    ],
  }])
})

it('uses mesh-local face indices for indexed and inline surfaces and retains UVs', () => {
  const p = program(`
    mesh both { doubleSided: true };
    mesh strip { material: "band" };
    mesh unused { omitEmpty: true };
    let a = vec3(0, 0, 0);
    let b = vec3(1, 0, 0);
    let c = vec3(1, 1, 0);
    quad both(a, b, c, vec3(0, 1, 0));
    triangle both(0, 2, 3);
    triangle strip(a, b, c);
    vertex strip(vec3(0, 1, 0), 0, 1);
    quad strip(0, 1, 2, last);
  `, 'param last: number = 3;')
  const parts = drawProcedural(p, {})
  expect(parts).toHaveLength(2)
  expect(parts[0]).toMatchObject({ doubleSided: true, desc: { indices: [0, 1, 2, 0, 2, 3, 0, 2, 3] } })
  expect(parts[1]).toMatchObject({ material: 'band', desc: {
    positions: [0, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0],
    indices: [0, 1, 2, 0, 1, 2, 0, 2, 3], uvs: [0, 0, 0, 0, 0, 0, 0, 1],
  } })
  for (const last of [0.5, -1, 4]) expect(() => drawProcedural(p, { last })).toThrow(/index/)
})

it('draws the solids of the SDK with every optional argument', () => {
  const p = program(`
    mesh m {};
    let outline = [[0, 0], [2, 0], [2, 1], [0, 1]];
    bevelBox m(vec3(1, 2, 3), vec3(4, 5, 6), 0.1, ["y-", "x+"]);
    lathe m("y", 8, 0.25, true, [[1, 0], [1, 1]], vec3(5, 6, 7));
    extrude m("z", 0, 1, outline, [], 0.1, [0]);
  `)
  expect(drawProcedural(p, {})).toEqual([{ desc: g.merge(
    g.bevelBox([1, 2, 3], [4, 5, 6], 0.1, ['y-', 'x+']),
    g.lathe([[1, 0], [1, 1]], { axis: 'y', segments: 8, startAngle: 0.25, center: [5, 6, 7] }),
    g.extrude([[0, 0], [2, 0], [2, 1], [0, 1]], 0, 1, { bevel: 0.1, square: [0] }),
  ) }])
})

it('samples a path as the SDK does when the script leaves out the segments', () => {
  const section = [[-0.1, -0.02], [0.1, -0.02], [0.1, 0.02], [-0.1, 0.02]] as const
  const p = program(`
    mesh m {};
    let section = ${JSON.stringify(section)};
    sweep m(section, fillet([vec3(0, 0, 0), vec3(2, 0, 0), vec3(3, 1, 0)], 0.2));
    sweep m(section, arc(vec3(0, 0, 0), 2, 0, 1));
    sweep m(section, sweptPath([[1, 0, 0], [90, 1, 0.2]]));
  `)
  expect(drawProcedural(p, {})).toEqual([{ desc: g.merge(
    g.sweep(section, g.fillet([[0, 0, 0], [2, 0, 0], [3, 1, 0]], 0.2)),
    g.sweep(section, g.arc([0, 0, 0], 2, 0, 1)),
    g.sweep(section, g.sweptPath([[1, 0, 0], [90, 1, 0.2]])),
  ) }])
})

it('puts the faces of a mesh after its solids', () => {
  const p = program(`
    mesh plate {};
    box plate(vec3(1, 1, 1), vec3(0, 0, 0));
    triangle plate(vec3(2, 0, 0), vec3(3, 0, 0), vec3(2, 1, 0));
    lathe plate("x", 8, 0, true, [[1, 4], [1, 5]]);
  `)
  expect(drawProcedural(p, {})).toEqual([{ desc: g.merge(
    g.box([1, 1, 1], [0, 0, 0]),
    g.lathe([[1, 4], [1, 5]], { axis: 'x', segments: 8 }),
    { positions: [2, 0, 0, 3, 0, 0, 2, 1, 0], uvs: [0, 0, 0, 0, 0, 0], indices: [0, 1, 2] },
  ) }])
})

it('rejects invalid sizes, radii, rotations, scales and indices before publishing a mesh', () => {
  const params = 'param n: number = 1;'
  for (const [body, n, error] of [
    ['box m(vec3(1, n, 1), vec3(0, 0, 0));', -1, /dimensions/],
    ['lathe m("x", 8, 0, true, [[n, 0], [1, 1]]);', -1, /radius/],
    ['lathe m(n, 8, 0, true, [[1, 0], [1, 1]]);', 3, /axis/],
    ['lathe m("x", n + 7, 0, true, [[1, 0], [1, 1]]);', 1.5, /whole segments/],
    ['instance m(vec3(0, 0, 0), quat(0, 0, 0, n));', 0, /quaternion/],
    ['instance m(vec3(0, 0, 0), vec3(1, n, 1));', -1, /scale/],
    ['let list = [1, 2]; list[n] = 3;', 2, /index/],
    ['mesh pair[2] { omitEmpty: true }; box pair[n](vec3(1, 1, 1), vec3(0, 0, 0));', 2, /index/],
  ] as const) {
    const p = program(`mesh m { instanced: true }; box m(vec3(1, 1, 1), vec3(0, 0, 0)); ${body}`, params)
    expect(drawProcedural(p, {}), body).not.toEqual([])
    expect(() => drawProcedural(p, { n }), body).toThrow(error)
  }
})

it('rejects missing, unreferenced and collinear surface geometry', () => {
  const draw = (body: string) => () => drawProcedural(program('mesh m {}; ' + body), {})
  expect(draw('triangle m(0, 1, 2);')).toThrow(/index/)
  expect(draw('vertex m(vec3(0, 0, 0));')).toThrow(/at least one face/)
  expect(draw('triangle m(vec3(0, 0, 0), vec3(1, 1, 1), vec3(2, 2, 2));')).toThrow(/nonzero area/)
})

it('bounds repeated instances and faces even when the vertex count stays small', () => {
  const draw = (body: string) => () => drawProcedural(program(`
    mesh m { instanced: true };
    triangle m(vec3(0, 0, 0), vec3(1, 0, 0), vec3(0, 1, 0));
    while true { ${body} }
  `), {})
  expect(draw('instance m(vec3(0, 1, 2));')).toThrow(/instance budget/)
  expect(draw('triangle m(0, 1, 2);')).toThrow(/index budget/)
  expect(draw('')).toThrow(/instruction budget/)
})

it('bounds the vertices of one mesh and of all meshes together', () => {
  const ring = JSON.stringify(Array.from({ length: 64 }, (_, i) => [1, i % 2]))
  const p = program(`
    mesh m[8] { omitEmpty: true };
    for i in 0..count { lathe m[spread ? i : 0]("x", 256, 0, false, ${ring}); }
  `, 'param count: number = 1; param spread: bool = true;')
  // Each lathe has 64512 vertices.
  expect(drawProcedural(p, { count: 8 })).toHaveLength(8)
  expect(() => drawProcedural(p, { count: 4, spread: false })).toThrow(/vertex budget: \d+ > 200000/)
  const full = program(`mesh m[13] {}; for i in 0..13 { lathe m[i]("x", 256, 0, false, ${ring}); }`)
  expect(() => drawProcedural(full, {})).toThrow(/800000/)
})

it('draws again after a request that stops the module', () => {
  const p = program('mesh m {}; box m(vec3(1, 1, 1), vec3(0, 0, 0));')
  // No memory holds this many numbers.
  expect(() => meshShape(0, { length: 2 ** 31 } as unknown as Float64Array)).toThrow()
  expect(drawProcedural(p, {})).toEqual([{ desc: g.box([1, 1, 1], [0, 0, 0]) }])
})

it('gives a mesh its options in the form of the SDK', () => {
  const p = program(`
    mesh bay[2] {
      link: "bay{i}", material: "steel", colorParam: "tint", collision: "box", friction: 0.5,
      lamps: [{ name: "ready", emissive: [0, 1, 0.5] }], omitEmpty: true
    };
    mesh fan { spin: { radius: 0.2, speed: "fanSpeed", axis: [1, 0, 0] }, scroll: { tilesPerMeter: 4, speed: "fanSpeed" } };
    for i in 0..2 { box bay[i](vec3(1, 1, 1), vec3(i, 0, 0)); }
    box fan(vec3(1, 1, 1), vec3(0, 0, 0));
  `, 'param tint: color = "#336699";')
  const bay = (i: number) => ({
    link: 'bay' + i, material: 'steel', colorParam: 'tint', collision: 'box', friction: 0.5,
    lamps: [{ name: 'ready', emissive: [0, 1, 0.5] }], desc: g.box([1, 1, 1], [i, 0, 0]),
  })
  expect(drawProcedural(p, {})).toEqual([bay(0), bay(1), {
    spin: { radius: 0.2, speed: 'fanSpeed', axis: [1, 0, 0] }, scroll: { tilesPerMeter: 4, speed: 'fanSpeed' },
    desc: g.box([1, 1, 1], [0, 0, 0]),
  }])
})

it('moves the shapes and the surfaces that a place block draws', () => {
  const p = program(`
    mesh frame {};
    mesh panel {};
    fn bracket(width: number) {
      box frame(vec3(width, 1, 1), vec3(0, 0, 0));
      triangle panel(vec3(0, 0, 0), vec3(width, 0, 0), vec3(0, 1, 0));
    }
    bracket(1);
    place (vec3(5, 0, 0), quat(0, 1, 0, 0)) { bracket(2); }
  `)
  const turn = { translate: [5, 0, 0], rotate: [0, 1, 0, 0] } as const
  const face = (width: number) => ({ positions: [0, 0, 0, width, 0, 0, 0, 1, 0], uvs: [0, 0, 0, 0, 0, 0], indices: [0, 1, 2] })
  expect(drawProcedural(p, {})).toEqual([
    { desc: g.merge(g.box([1, 1, 1], [0, 0, 0]), g.transform(g.box([2, 1, 1], [0, 0, 0]), turn)) },
    { desc: g.merge(face(1), g.transform(face(2), turn)) },
  ])
})

it('sends choices, opacities and hinge turns as numbers', () => {
  const p = program(`
    mesh m { instanced: true };
    box m(vec3(1, 1, 1), vec3(0, 0, 0));
    instance m(vec3(mode == "cone" ? 1 : 0, mode != "cone" ? 1 : 0, opacity(tint)));
    let turns = hingeTurns(points);
    for i in 0..5 { instance m(vec3(turns[i], 0, 0)); }
  `, `
    param mode: enum = "cone" { options: [{ value: "box", label: "Box" }, { value: "cone", label: "Cone" }] };
    param tint: color = "#336699";
    param length: number = 4;
    param points: numberList = [[2, 0], [4, 0]] { arity: 2, handle: { kind: "flexPath", lengthParam: "length", sections: 4 } };
  `)
  const draw = (params: Record<string, ParamValue>) => drawProcedural(p, params)[0]!.instances!.map(i => i.position)
  expect(draw({})).toEqual([[1, 0, 1], ...Array(5).fill([0, 0, 0])])
  expect(draw({ mode: 'box', tint: '#33669980' })[0]).toEqual([0, 1, 128 / 255])
  // A saved part can hold an option that the part no longer has.
  expect(draw({ mode: 'sphere', tint: '#336699zz' })[0]).toEqual([0, 1, 1])
  const points = [[2, 0], [3, -1], [3, -3]]
  const { turns } = flexStations(points, 4)
  expect(Math.max(...turns)).toBeGreaterThan(0.5)
  expect(draw({ points }).slice(1)).toEqual([...turns, 0].map(turn => [turn, 0, 0]))
})
