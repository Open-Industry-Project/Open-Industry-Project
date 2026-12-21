import { expect, it } from 'vitest'
import { motionTrig } from '../motionTrig'
import { compileScript } from '../parts/oipBackend'
import { evalPartGeometry } from './geometryEval'
import { createGeometryBuilder } from './geometryBuilder'
import { drawProcedural, prepareDrawing, type DrawProgram } from './procedural'

const g = createGeometryBuilder()

function fixture(): DrawProgram {
  const result = JSON.parse(compileScript(`oip Fixture {
    param count: number = 1;
    param edge: number = 2;
    draw {
      mesh panel { material: "blue", doubleSided: true };
      mesh spare { instanced: true, omitEmpty: true };
      mesh mount { finish: "frame", instanced: true };
      box mount(vec3(edge, 1, 1), vec3(0, 2, 0));
      vertex panel(vec3(0, 0, 0), 0.25, 0.5);
      box spare(vec3(1, 1, 1), vec3(0, 0, 0));
      vertex panel(vec3(edge, 0, 0), 1, 0.5);
      for i in 0..count {
        instance mount(vec3(i, 0, 1), axisAngle(vec3(0, 1, 0), 0.5), vec3(1, 2, 3));
      }
      lathe mount("z", 6, 0.25, false, [[1, -1], [1, 1]]);
      vertex panel(vec3(0, 1, 0), 0.25, 1);
      triangle panel(0, 1, 2);
    }
  }`))
  if (result.error) throw Error(result.error)
  return result.draw
}

it('keeps declaration order and surface UVs when solids and instances interrupt a face', () => {
  const parts = drawProcedural(fixture(), {})
  const box = g.box([2, 1, 1], [0, 2, 0])
  const hub = g.lathe([[1, -1], [1, 1]], { axis: 'z', segments: 6, startAngle: 0.25, smooth: false })
  expect(parts).toStrictEqual([
    { material: 'blue', doubleSided: true, desc: {
      positions: [0, 0, 0, 2, 0, 0, 0, 1, 0], indices: [0, 1, 2], uvs: [0.25, 0.5, 1, 0.5, 0.25, 1],
    } },
    { finish: 'frame', desc: g.merge(box, hub), instances: [{
      position: [0, 0, 1], quaternion: [0, motionTrig.sin(0.25), 0, motionTrig.cos(0.25)], scale: [1, 2, 3],
    }] },
  ])
})

it('returns independent arrays across a large draw and later reuse of the same buffers', () => {
  const program = fixture()
  const prepared = prepareDrawing(program)
  const first = prepared({})
  const saved = structuredClone(first)
  const many = prepared({ count: 4096, edge: 3 })
  expect(many[1]!.instances![4095]!.position).toEqual([4095, 0, 1])
  expect(many[0]!.desc.positions[3]).toBe(3)
  many[0]!.desc.uvs[0] = 2
  many[1]!.desc.indices[0] = 17
  many[1]!.instances![0]!.scale = [4, 4, 4]
  expect(first).toStrictEqual(saved)
  expect(prepared({})).toStrictEqual(saved)
  expect(drawProcedural(program, {})).toStrictEqual(saved)
})

it('maps lathe UVs by profile distance through a repeated ring and starts each band at the requested angle', () => {
  const shape = g.lathe([[1, 0], [1, 1], [1, 1], [1, 4]], { axis: 'x', center: [2, 3, 4], segments: 4, startAngle: Math.PI / 2 })
  expect(shape.positions.slice(0, 6)).toEqual([2, 3, 5, 3, 3, 5])
  expect(shape.uvs.slice(0, 8)).toEqual([0, 0, 0, 0.25, 0.25, 0, 0.25, 0.25])
  expect(shape.uvs.slice(16, 20)).toEqual([0, 0.25, 0, 1])
  expect(shape.uvs).toHaveLength(32)
})

it('normalizes a non-unit rotation after nonuniform scaling and copies UVs and topology through a merge', () => {
  const face = { positions: [1, 2, 3, -1, 0, 0, 0, -1, 2], uvs: [-0, 1, 0.5, 0.25, 1, 1], indices: [0, 1, 2] }
  const turned = g.transform(face, { scale: [2, 3, 4], rotate: [0, 0, 2, 0], translate: [5, 7, 11] })
  expect(turned.positions).toEqual([3, 1, 23, 7, 7, 11, 5, 10, 19])
  const both = g.merge(face, turned)
  turned.uvs[0] = 4
  turned.indices[0] = 2
  expect(face.uvs[0]).toBe(-0)
  expect(face.indices[0]).toBe(0)
  expect(both.uvs).toStrictEqual([...face.uvs, ...face.uvs])
  expect(both.indices).toEqual([0, 1, 2, 3, 4, 5])
})

it('keeps each compiled placement independent when later reads reuse the same program', () => {
  const source = `oip Placed {
    param width: number = 1;
    draw {
      mesh bars { instanced: true };
      box bars(vec3(width,1,1),vec3(0,0,0));
      instance bars(gridPoint(0));
    }
  }`
  const first = evalPartGeometry(source, { width: 2 }, undefined, { deltas: [[1, 0, 3]] })!
  const saved = structuredClone(first)
  const second = evalPartGeometry(source, {})!
  expect(second[0]!.instances).toEqual([{ position: [0, 0, 0] }])
  expect(second[0]!.desc.positions[0]).toBe(0.5)
  second[0]!.desc.positions[0] = 12
  second[0]!.instances![0]!.position = [9, 0, 0]
  expect(first).toStrictEqual(saved)
  expect(evalPartGeometry(source, { width: 2 }, undefined, { deltas: [[1, 0, 3]] })).toStrictEqual(saved)
})

it('copies results retained by a JavaScript part even if it declares drawing metadata', () => {
  const source = `
    let saved
    definePart({
      draw: {}, drawing: 'fixture',
      geometry(g, p) {
        if (!saved) saved = g.box([1, 1, 1], [0, 0, 0])
        saved.positions[0] = p.width
        return saved
      },
      step() {},
    })
  `
  const first = evalPartGeometry(source, { width: 2 })!
  const next = evalPartGeometry(source, { width: 4 })!
  expect(next[0]!.desc.positions[0]).toBe(4)
  expect(first[0]!.desc.positions[0]).toBe(2)
})

it('checks surface references at build and isolates the result of each build', () => {
  const surface = g.surface()
  surface.triangle(0, 1, 2)
  surface.vertex(0, 0, 0)
  surface.vertex(0, 1, 0)
  expect(() => surface.build()).toThrow(/index/)
  surface.vertex(1, 0, 0)
  const triangle = surface.build()
  surface.vertex(1, 1, 0)
  surface.triangle(1, 3, 2)
  expect(surface.build().indices).toEqual([0, 1, 2, 1, 3, 2])
  expect(triangle.indices).toEqual([0, 1, 2])
  expect(() => g.merge({ ...triangle, indices: [0, 1, 3] }, triangle)).toThrow(/index/)
})
