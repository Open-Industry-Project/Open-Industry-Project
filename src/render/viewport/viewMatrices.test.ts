import { describe, expect, it, onTestFinished } from 'vitest'
import { registerPackage } from '../../core/parts/partRegistry'
import type { RigGeometry } from '../../core/parts/partPackage'
import { mount, recordPort, rigPackage } from '../scene/fixture'
import { fixtureGlb } from '../scene/fixtureGlb'
import { rowOf } from '../scene/table'

function arm(model = false) {
  const rig: RigGeometry = {
    kind: 'rig',
    links: [
      { name: 'base', offset: [0, 1, 0], shape: { kind: 'box', size: [1, 1, 1] } },
      { name: 'elbow', parent: 'base', offset: [1, 1, 0], shape: { kind: 'box', size: [1, 1, 1] } },
      { name: 'wrist', parent: 'elbow', offset: [1, 0, 0], shape: { kind: 'box', size: [1, 1, 1] } },
      { name: 'tool', parent: 'wrist', offset: [1, 0, 0], shape: model
        ? { kind: 'mesh', asset: 'tip' } : { kind: 'box', size: [1, 1, 1] } },
      { name: 'rack', parent: 'base', offset: [-2, 0, 0], shape: { kind: 'box', size: [1, 1, 1] } },
    ],
    joints: [
      { name: 'extend', type: 'prismatic', link: 'wrist', axis: [1, 0, 0], min: 0, max: 4 },
      { name: 'turn', type: 'revolute', link: 'elbow', axis: [0, 1, 0], min: -Math.PI, max: Math.PI },
    ],
  }
  const pkg = rigPackage(rig)
  if (model) {
    const bytes = fixtureGlb({ nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] },
      [{ min: [0, 0, 0], max: [1, 1, 1] }])
    pkg.assets = [{ id: 'tip', mime: 'model/gltf-binary', data: Buffer.from(bytes).toString('base64') }]
  }
  const f = mount(pkg)
  onTestFinished(f.dispose)
  const { events, port } = recordPort()
  f.table.flush(port)
  const slot = (name: string) => f.machine().slots.find(s => s.slot.owner.link === name)!.slot
  const position = (link: string) => slot(link).model.slice(12, 15).map(x => Math.round(x * 1e6) / 1e6 || 0)
  function changed(...links: string[]) {
    events.length = 0
    f.table.flush(port)
    const rows = links.map(k => rowOf(slot(k))).sort((a, b) => a - b)
    expect(events).toEqual(links.length ? [['pose', rows, expect.any(Number), 1]] : [])
  }
  return { ...f, slot, changed, position, pkg, rig, port }
}

describe('machine poses published to the renderer', () => {
  it('updates only a moving joint and its descendants', () => {
    const f = arm()
    const rack = f.slot('rack').model
    const base = f.model.world('base')
    f.model.pose({ extend: 0.625 })
    f.changed('wrist', 'tool')
    expect(f.slot('rack').model).toBe(rack)
    expect(f.model.world('base')).toBe(base)
    expect(f.position('tool')).toEqual([3.625, 2, 0])
    expect(f.position('rack')).toEqual([-2, 1, 0])
    f.model.pose({ extend: 0.625 })
    f.changed()
    f.model.pose({})
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([3, 2, 0])
  })

  for (const parentFirst of [true, false]) {
    it('composes simultaneous joint changes ' + (parentFirst ? 'parent first' : 'child first'), () => {
      const f = arm()
      const turn = Math.PI / 2
      const joints = parentFirst ? { turn, extend: 0.5 } : { extend: 0.5, turn }
      f.advance(0.1, { joints: { a: joints } })
      f.changed('elbow', 'wrist', 'tool')
      expect(f.position('wrist')).toEqual([1, 2, -1.5])
      expect(f.position('tool')).toEqual([1, 2, -2.5])
      f.advance(0.1, { joints: { a: joints }, subPoses: { a: { tool: { position: [0, 1, 0] } } } })
      f.changed('tool')
      expect(f.position('tool')).toEqual([1, 3, -1.5])
    })
  }

  it('places every descendant after a root move, including a hidden branch', () => {
    const f = arm()
    f.sync({ ...f.part, visible: false })
    f.table.flush(f.port)
    f.sync({ ...f.part, visible: false, position: [10, 4, 0], rotationY: Math.PI / 2 })
    expect(f.slot('tool').visible).toBe(false)
    expect(f.position('tool')).toEqual([10, 6, -3])
    expect(f.position('rack')).toEqual([10, 5, 2])
    f.table.flush(f.port)
    f.sync({ ...f.part, position: [10, 4, 0], rotationY: Math.PI / 2 })
    f.changed('base', 'elbow', 'wrist', 'tool', 'rack')
    expect(f.slot('tool').visible).toBe(true)
  })

  it('restores the authored pose on stop and backward seek', () => {
    const f = arm()
    f.advance(1, { joints: { a: { extend: 1 } }, basePoses: { a: { pos: [4, 2, 0], yaw: Math.PI } } })
    f.changed('base', 'elbow', 'wrist', 'tool', 'rack')
    expect(f.position('tool')).toEqual([0, 4, 0])
    f.advance(-0.75)
    expect(f.factory.frame?.simTime).toBe(0.25)
    f.changed('base', 'elbow', 'wrist', 'tool', 'rack')
    expect(f.position('tool')).toEqual([3, 2, 0])
    f.advance(0.25, { subPoses: { a: { wrist: { position: [1, 0, 2] } } } })
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([3, 2, 2])
    f.factory.stop()
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([3, 2, 0])
  })

  it('reuses geometry through a rest edit and refreshes an attached child', () => {
    const f = arm()
    const slot = f.slot('tool')
    const links = f.rig.links.slice()
    links[1] = { ...links[1]!, offset: [2, 3, 1] }
    registerPackage({ ...f.pkg, geometry: { ...f.rig, links } })
    f.sync(f.part)
    expect(f.slot('tool')).toBe(slot)
    f.changed('elbow', 'wrist', 'tool')
    expect(f.position('tool')).toEqual([4, 4, 1])
    expect(f.model.gizmo('tool')!.worldPos).toEqual([4, 4, 1])
  })

  it('brings a late GLB into the current joint frame before its first draw', async () => {
    const f = arm(true)
    expect(f.model.pending).toBe(1)
    f.model.pose({ extend: 0.5 })
    await Promise.all(f.machine().template.models)
    f.table.flush(f.port)
    expect(f.position('tool')).toEqual([3.5, 2, 0])
    f.model.pose({ extend: 0.75 })
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([3.75, 2, 0])
  })

  it('does not publish a temporary editor pose to the other instance', () => {
    const f = arm()
    f.sync(f.part, { ...f.part, id: 'other' })
    f.table.flush(f.port)
    f.factory.setHandPosed(['a'])
    f.model.jog({ extend: 0.4 })
    f.advance(0.1, { joints: { a: { extend: 1 }, other: {} } })
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([3.4, 2, 0])
    expect(f.machine('other').world('tool').slice(12, 15)).toEqual([3, 2, 0])
    f.factory.setHandPosed([])
    f.advance(0.1, { joints: { a: { extend: 1 }, other: {} } })
    f.changed('wrist', 'tool')
    expect(f.position('tool')).toEqual([4, 2, 0])
  })
})

it('keeps roller rows on a transverse move and shifts their local phase on a longitudinal move', () => {
  const f = mount(rigPackage({
    kind: 'rig', joints: [], links: [{
      name: 'roller', offset: [0, 0, 0], shape: { kind: 'box', size: [0.08, 0.08, 0.5] },
      array: { distribute: { axis: 0, spanParam: 'length', maxSpacing: 0.25, worldPhase: true } },
    }],
  }, { length: { type: 'number', default: 1 } }))
  onTestFinished(f.dispose)
  const rows = () => f.machine().slots.map(({ slot }) => slot)
  const initial = rows()
  const { port, events } = recordPort()
  f.table.flush(port)
  events.length = 0
  expect(initial.map(s => s.model[12])).toEqual([-0.5, -0.25, 0, 0.25])
  f.sync({ ...f.part, position: [0, 1, 0.125] })
  f.table.flush(port)
  expect(rows().every((s, i) => s === initial[i])).toBe(true)
  expect(rows().map(s => s.model.slice(13, 15))).toEqual(Array(4).fill([1, 0.125]))
  expect(events).toEqual([['pose', initial.map(rowOf), -0.5, 1]])
  f.sync({ ...f.part, position: [0.125, 1, 0.125] })
  expect(rows().map(s => s.model[12])).toEqual([-0.25, 0, 0.25, 0.5])
})
