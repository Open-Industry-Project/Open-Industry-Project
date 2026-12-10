import { describe, expect, it } from 'vitest'
import { BoxGeometry, Group, Mesh, MeshBasicMaterial, MeshStandardMaterial } from 'three'
import type { Material } from 'three'
import type { RigShape } from '../../../core/parts/partPackage'
import { prepareMeshInstance } from './materials'
import type { OwnedModelMaterial } from './materials'
import { ownedMeshLamp, paintLamp } from './rigLamps'
import type { LampMat } from './rigLamps'

// A mesh lamp on a material its link does not remap. The loaded model is one object shared by every part that uses
// it, so the lamp must light a material of the part's own.

const shape = { kind: 'mesh', asset: 'model' } as Extract<RigShape, { kind: 'mesh' }>

function model(): { scene: Group; body: MeshStandardMaterial; lens: MeshStandardMaterial } {
  const body = new MeshStandardMaterial({ name: 'Body', color: 0x808080 })
  const lens = new MeshStandardMaterial({ name: 'Lens', color: 0x331100, roughness: 0.2 })
  const scene = new Group()
  scene.add(new Mesh(new BoxGeometry(), body), new Mesh(new BoxGeometry(), lens))
  return { scene, body, lens }
}

/** one part's draw of the model, as rig.ts makes it for a lamp on the model's own `Lens` */
function part(scene: Group, lamp: Parameters<typeof ownedMeshLamp>[0] = { emissive: [1, 0.5, 0] }): { lm: LampMat; mats: Material[] } {
  const { lm, adopt } = ownedMeshLamp(lamp, 'lamp')
  const owned = new Map<string, OwnedModelMaterial>([['Lens', { mat: lm.mat, adopt }]])
  const inst = prepareMeshInstance(scene, shape, undefined, undefined, new Set(), owned)!
  return { lm, mats: inst.children.map((c) => (c as Mesh).material as Material) }
}

describe('a mesh lamp on a model material the link does not remap', () => {
  it('lights one part and leaves another part on the same model dark', () => {
    const { scene, body, lens } = model()
    const a = part(scene)
    const b = part(scene)
    // each part draws the lens through its own copy, and the rest through the model's material
    expect(a.mats[0]).toBe(body)
    expect(a.mats[1]).toBe(a.lm.mat)
    expect(b.mats[1]).toBe(b.lm.mat)
    expect(a.lm.mat).not.toBe(b.lm.mat)
    expect(a.lm.mat).not.toBe(lens)
    // the copy takes the model material's look, and its colour is the lamp's dark colour
    expect(a.lm.mat.roughness).toBe(0.2)
    expect(a.lm.off.getHex()).toBe(0x331100)

    paintLamp(a.lm, true)
    expect(a.lm.mat.emissiveIntensity).toBe(1)
    expect(a.lm.mat.color.getHex()).toBe(a.lm.color.getHex())
    expect(b.lm.mat.emissiveIntensity).toBe(0)
    expect(b.lm.mat.color.getHex()).toBe(0x331100)
    expect(lens.color.getHex()).toBe(0x331100)
    expect(lens.emissive.getHex()).toBe(0)

    paintLamp(a.lm, false)
    expect(a.lm.mat.color.getHex()).toBe(0x331100)
  })

  it('keeps an authored offColor over the model colour', () => {
    const { scene } = model()
    const a = part(scene, { emissive: [1, 0, 0], offColor: [0, 0, 1] })
    expect(a.lm.off.getHex()).toBe(0x0000ff)
    expect(a.lm.mat.color.getHex()).toBe(0x0000ff)
  })

  it('stays lit when the model arrives after the lamp was lit', () => {
    const { scene } = model()
    const { lm, adopt } = ownedMeshLamp({ emissive: [0, 1, 0] }, 'lamp')
    paintLamp(lm, true)
    prepareMeshInstance(scene, shape, undefined, undefined, new Set(), new Map([['Lens', { mat: lm.mat, adopt }]]))
    expect(lm.mat.emissiveIntensity).toBe(1)
    expect(lm.mat.color.getHex()).toBe(0x00ff00)
    expect(lm.off.getHex()).toBe(0x331100)
  })

  it('takes the colour of a model material that is not a standard one', () => {
    const scene = new Group()
    scene.add(new Mesh(new BoxGeometry(), new MeshBasicMaterial({ name: 'Lens', color: 0x112233 })))
    const a = part(scene)
    expect(a.lm.off.getHex()).toBe(0x112233)
    expect(a.lm.mat.isMeshStandardMaterial).toBe(true)
  })
})

describe('a mesh lamp on a remapped material', () => {
  it('draws as before: the remap swaps the named material and the model keeps the rest', () => {
    const { scene, body, lens } = model()
    const mine = new MeshStandardMaterial({ color: 0x220000 })
    const inst = prepareMeshInstance(scene, shape, undefined, new Map<string, Material>([['Lens', mine]]), new Set())!
    expect(inst.children.map((c) => (c as Mesh).material)).toEqual([body, mine])
    const lm: LampMat = { name: 'lamp', mat: mine, color: mine.color.clone().setHex(0xff0000), off: mine.color.clone() }
    paintLamp(lm, true)
    expect(mine.emissiveIntensity).toBe(1)
    expect(lens.color.getHex()).toBe(0x331100)
    // a link with one package material over every mesh keeps it beside an owned lamp
    const over = new MeshStandardMaterial()
    const { lm: own, adopt } = ownedMeshLamp({ emissive: [1, 0, 0] }, 'lamp')
    const both = prepareMeshInstance(scene, shape, over, undefined, new Set(), new Map([['Lens', { mat: own.mat, adopt }]]))!
    expect(both.children.map((c) => (c as Mesh).material)).toEqual([over, own.mat])
  })
})
