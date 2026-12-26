import { describe, expect, it } from 'vitest'
import { drawnElsewhere, meshLinkBox, type MeshShapeLike } from '../core/glbBox'
import { fitRigToModel } from '../core/parts/modelFit'
import type { RigLink } from '../core/parts/partPackage'
import { leaveOutChoices, leaveOutPieces, putBackPieces } from './rigLeaveOut'
import { splitRigNode } from './rigSplit'
import type { RigGeometry } from './rigTree'

// Machine draws nothing itself and holds a frame, a drum with a collider box under it, a carton that sticks out past
// the frame, a second collider and a marker with no mesh. Each mesh is a 1 m cube from its node's origin.
const json = {
  scene: 0,
  scenes: [{ nodes: [0] }],
  nodes: [
    { name: 'Machine', children: [1, 2, 4, 5, 6] },
    { name: 'Frame', mesh: 0 },
    { name: 'Drum', mesh: 0, translation: [1, 0, 0], children: [3] },
    { name: 'COL_Drum', mesh: 0, translation: [0, 0, 1] },
    { name: 'Carton', mesh: 0, translation: [0, 3, 0] },
    { name: 'COL_Frame', mesh: 0, translation: [0, 0, -1] },
    { name: 'PORT_In' },
  ],
  meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }],
  accessors: [{ min: [0, 0, 0], max: [1, 1, 1] }],
}
const body: RigLink = { name: 'body', shape: { kind: 'mesh', asset: 'm' }, offset: [0, 0, 0] }
const rig = (...links: RigLink[]): RigGeometry => ({ kind: 'rig', links, joints: [] })
const hidden = (g: RigGeometry, name: string) => (g.links.find((l) => l.name === name)!.shape as MeshShapeLike).hideNodes
const drawn = (g: RigGeometry, name: string) => {
  const link = g.links.find((l) => l.name === name)!
  return meshLinkBox(json, { ...(link.shape as MeshShapeLike), drawnElsewhere: drawnElsewhere(g.links, link) })
}

describe('leaving pieces of a model out', () => {
  it('offers the pieces that draw something, never the one that holds them all', () => {
    expect(leaveOutChoices(json, rig(body), 'm')).toEqual({ pieces: ['Frame', 'Drum', 'COL_Drum', 'Carton', 'COL_Frame'], leftOut: [], gone: new Set() })
  })

  it('leaves out several at once and puts one or all of them back', () => {
    const out = leaveOutPieces(json, rig(body), 'm', ['COL_Drum', 'COL_Frame'])!
    expect(hidden(out, 'body')).toEqual(['COL_Drum', 'COL_Frame'])
    expect(leaveOutChoices(json, out, 'm')).toMatchObject({ pieces: ['Frame', 'Drum', 'Carton'], leftOut: ['COL_Drum', 'COL_Frame'] })
    expect(hidden(putBackPieces(json, out, 'm', ['COL_Drum'])!, 'body')).toEqual(['COL_Frame'])
    expect(putBackPieces(json, out, 'm', ['COL_Drum', 'COL_Frame'])).toEqual(rig(body))
  })

  it('takes a piece under a left-out one with it, and offers neither again', () => {
    const out = leaveOutPieces(json, rig(body), 'm', ['Drum'])!
    expect(leaveOutChoices(json, out, 'm')).toEqual({ pieces: ['Frame', 'Carton', 'COL_Frame'], leftOut: ['Drum'], gone: new Set(['Drum', 'COL_Drum']) })
  })

  it('refuses to leave out everything', () => {
    expect(leaveOutPieces(json, rig(body), 'm', ['Frame', 'Drum', 'Carton', 'COL_Frame'])).toBeNull()
  })

  it('keeps a piece left out of a node split off before or after', () => {
    const splitFirst = leaveOutPieces(json, splitRigNode(rig(body), 'body', 'Drum', 'body')!.geometry, 'm', ['COL_Drum'])!
    const outFirst = splitRigNode(leaveOutPieces(json, rig(body), 'm', ['COL_Drum'])!, 'body', 'Drum', 'body')!.geometry
    for (const g of [splitFirst, outFirst]) expect(drawn(g, 'Drum')).toEqual({ min: [1, 0, 0], max: [2, 1, 1] })
    expect(hidden(putBackPieces(json, splitFirst, 'm', ['COL_Drum'])!, 'Drum')).toBeUndefined()
  })

  it('still draws a split-off piece when the piece around it is left out', () => {
    const split = splitRigNode(rig(body), 'body', 'COL_Drum', 'body')!.geometry
    const out = leaveOutPieces(json, split, 'm', ['Drum'])!
    expect(drawn(out, 'COL_Drum')).toEqual({ min: [1, 0, 1], max: [2, 1, 2] })
    expect(leaveOutChoices(json, out, 'm').pieces).toEqual(['Frame', 'Carton', 'COL_Frame'])
  })
})

describe('the size of a part that is just its model', () => {
  const fitted = fitRigToModel(rig(body), 'body', meshLinkBox(json, {})!)!

  it('follows what is left, and comes back with the piece', () => {
    expect(fitted.bounds).toMatchObject({ top: 4 })
    const out = leaveOutPieces(json, fitted, 'm', ['Carton'])!
    expect(out.bounds).toEqual({ length: 2, width: 3, top: 1 })
    expect(out.links.find((l) => l.name === 'collider')!.shape).toEqual({ kind: 'box', size: [2, 1, 3] })
    expect(putBackPieces(json, out, 'm', ['Carton'])).toEqual(fitted)
  })

  it('is left alone once the author has changed it', () => {
    const own = { ...fitted, bounds: { ...fitted.bounds!, top: 1.5 } }
    const out = leaveOutPieces(json, own, 'm', ['Carton'])!
    expect(out.bounds).toEqual(own.bounds)
    expect(out.links[0]!.offset).toEqual(own.links[0]!.offset)
    expect(out.links[1]).toEqual(own.links[1])
  })
})
