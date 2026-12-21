import { describe, expect, it } from 'vitest'
import { apply, cross, dot, fromTRS, minus } from './affine'
import { bakeMesh, type MeshArrays } from './importMesh'
import { primitiveGeometry, readMtl, readObj, readStl } from './robotMeshes'
import { weld } from './weld'
import { readCollada } from './collada'
import type { UrdfVec3 } from '../urdf'

function expectWinding(mesh: MeshArrays) {
  const at = (corner: number, field: Float32Array): UrdfVec3 => {
    const i = mesh.idx[corner]! * 3
    return [field[i]!, field[i + 1]!, field[i + 2]!]
  }
  let min = Infinity
  for (let i = 0; i < mesh.idx.length; i += 3) {
    const a = at(i, mesh.pos)
    const area = cross(minus(at(i + 1, mesh.pos), a), minus(at(i + 2, mesh.pos), a))
    for (let k = 0; k < 3; k++) min = Math.min(min, dot(area, at(i + k, mesh.nrm)))
  }
  expect(min).toBeGreaterThan(0)
}

describe('robot import geometry', () => {
  it('keeps outward faces on primitives and mirrored nonuniformly scaled visuals', () => {
    for (const [spec, triangles] of [
      [{ kind: 'box', size: [1, 2, 3] }, 12],
      [{ kind: 'sphere', radius: 2 }, 720],
      [{ kind: 'cylinder', length: 1, radius: 0.5 }, 128],
    ] as const) {
      const mesh = weld(primitiveGeometry(spec.kind === 'box' ? { ...spec, size: [...spec.size] } : spec)!)
      expect(mesh.idx.length).toBe(triangles * 3)
      expectWinding(mesh)
      expectWinding(bakeMesh(mesh, fromTRS([0.4, 0, 0], undefined, [-2, 3, 1])))
    }
  })

  it('reads ASCII STL and reconstructs missing normals', () => {
    const stl = 'solid hand\nfacet normal 0 0 0\nouter loop\nvertex 0 0 0\nvertex 2e-1 0 0\nvertex 0 0.3 0\nendloop\nendfacet\nendsolid'
    const mesh = weld(readStl(new TextEncoder().encode(stl).buffer))
    expect(mesh.pos[3]).toBeCloseTo(0.2)
    expect(mesh.nrm[2]).toBe(1)
    expect(() => readStl(new ArrayBuffer(86))).toThrow()
  })

  it('triangulates relative OBJ faces and retains diffuse maps with options and spaces', () => {
    const mtl = readMtl('newmtl part\nTr 0.25\nKd 1 0 0\nmap_Kd -s 1 1 1 -clamp on panel view.png')
    const [part] = readObj('v 0 0 0\nv 1 0 0\nv 1 1 0\nv 0 1 0\nvt 0 0\nvt 1 0\nvt 1 1\nvt 0 1\nusemtl part\nf -4/1 -3/2 -2/3 -1/4', mtl)
    expect(part!.color).toEqual([1, 0, 0, 0.75])
    expect(part!.map).toEqual('panel view.png')
    const welded = weld(part!.geometry)
    expect(welded.idx.length).toBe(6)
    expect(welded.uv?.length).toBe(8)
    expectWinding(welded)
    expect(() => readObj('v 0 0 0\nf 1 1 2', mtl)).toThrow()
  })

  it('preserves COLLADA instancing, bind symbols, independently indexed UVs, transforms, units and up axis', () => {
    const dae = `<COLLADA>
      <asset><unit meter="0.01"/><up_axis>Y_UP</up_axis></asset>
      <library_images><image id="paint"><init_from>paint.png</init_from></image></library_images>
      <library_effects><effect id="fx"><profile_COMMON>
        <newparam sid="s"><surface><init_from>paint</init_from></surface></newparam>
        <newparam sid="sampler"><sampler2D><source>s</source></sampler2D></newparam>
        <technique><phong><diffuse><texture texture="sampler"/></diffuse></phong></technique>
      </profile_COMMON></effect></library_effects>
      <library_materials><material id="mat"><instance_effect url="#fx"/></material></library_materials>
      <library_geometries><geometry id="mesh"><mesh>
        <source id="points"><float_array>0 0 0  10 0 0  10 10 0  0 10 0</float_array></source>
        <source id="st"><float_array>0 0  1 0  1 1  0 1</float_array><technique_common><accessor stride="2"/></technique_common></source>
        <vertices id="v"><input source="#points" semantic="POSITION"/></vertices>
        <polylist material="coat"><input source="#v" offset="0" semantic="VERTEX"/><input source="#st" offset="1" semantic="TEXCOORD"/>
          <vcount>4</vcount><p>0 1  1 0  2 3  3 2</p></polylist>
      </mesh></geometry></library_geometries>
      <library_nodes><node id="part"><matrix>1 0 0 5  0 1 0 0  0 0 1 0  0 0 0 1</matrix>
        <instance_geometry url="#mesh"><bind_material><technique_common>
          <instance_material symbol="coat" target="#mat"/>
        </technique_common></bind_material></instance_geometry></node></library_nodes>
      <library_visual_scenes><visual_scene id="scene">
        <node><translate>0 100 0</translate><rotate>0 0 1 90</rotate><instance_node url="#part"/></node>
        <node><instance_node url="#part"/></node>
      </visual_scene></library_visual_scenes><scene><instance_visual_scene url="#scene"/></scene>
    </COLLADA>`
    const [first, second] = readCollada(dae)
    expect(first!.map).toBe('paint.png')
    expect(second!.geometry).toBe(first!.geometry)
    expect(first!.geometry.pos.length).toBe(18)
    expect([...first!.geometry.uv!.slice(0, 4)]).toEqual([1, 0, 0, 0])
    expect(apply(first!.matrix, [10, 0, 0])[2]).toBeCloseTo(1.15)
    expect(apply(second!.matrix, [0, 0, 0])[0]).toBeCloseTo(0.05)
    expect(() => readCollada(dae.replace('<node id="part">', '<node id="part"><instance_node url="#part"/>'))).toThrow()
  })
})
