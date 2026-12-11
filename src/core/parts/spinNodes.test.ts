import { describe, expect, it } from 'vitest'
import { validatePartPackage } from './partValidate'

// A mesh link's spinNodes (partPackage.ts MeshNodeSpin): what loads.

const rig = (spinNodes: unknown, link: object = {}): object => ({
  id: 'acme.rollers',
  name: 'Rollers',
  format: 7,
  params: {},
  behavior: 'definePart({ step() {} })',
  assets: [{ id: 'model', kind: 'glb', data: '' }],
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'mesh', asset: 'model', spinNodes }, offset: [0, 0, 0], ...link }], joints: [] },
})
const fields = (spinNodes: unknown, link: object = {}): string[] =>
  validatePartPackage(rig(spinNodes, link) as never)
    .map((p) => p.field)
    .filter((f) => f.includes('spinNodes'))

describe('a mesh link with spinNodes', () => {
  it('loads with nodes, an axis and a radius, and with a named speed', () => {
    expect(fields([{ nodes: ['Roller_01', 'Roller_02'], axis: [0, 0, -1], radius: 0.025 }])).toEqual([])
    expect(fields([{ nodes: ['Fan'], axis: [0, 1, 0], radius: 0.2, speed: 'fanSpeed' }])).toEqual([])
  })

  it('refuses an empty list, no nodes, a zero axis, a radius of 0 and an empty speed name', () => {
    expect(fields([])).toEqual(['geometry.links[0].shape.spinNodes'])
    expect(fields([{ nodes: [], axis: [0, 0, 0], radius: 0, speed: '' }])).toEqual([
      'geometry.links[0].shape.spinNodes[0].nodes',
      'geometry.links[0].shape.spinNodes[0].axis',
      'geometry.links[0].shape.spinNodes[0].radius',
      'geometry.links[0].shape.spinNodes[0].speed',
    ])
  })

  it('refuses it on an arrayed link, whose copies are clones of one model', () => {
    expect(fields([{ nodes: ['Roller_01'], axis: [0, 0, 1], radius: 0.1 }], { array: { copies: 3, step: [0.1, 0, 0] } })).toEqual(['geometry.links[0].shape.spinNodes'])
  })
})
