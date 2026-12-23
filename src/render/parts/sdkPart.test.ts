import { beforeEach, describe, expect, it } from 'vitest'
import { column, unit } from '../../core/geometry/affine'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import { PACKAGE_FORMAT, type PartPackage, type RigLink } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import type { SdkPart } from '../../core/types'
import { fabricPhase, mount, partOf, recordPort, testFactory } from '../scene/fixture'
import { fixtureGlb } from '../scene/fixtureGlb'
import { VERTEX_WORDS } from '../scene/mesh'
import { Robot } from '../scene/robot'
import { BLEND, CAST, GLOW, pair, QUERY_ONLY, RECEIVE, rgb } from '../scene/surface'
import { examplePart, type RigGeo } from './examplePart'

const pkg = (length: number, width: number): PartPackage => ({
  format: PACKAGE_FORMAT,
  id: 'acme.deck',
  name: 'Deck',
  params: {},
  behavior: 'definePart({ step(){} })',
  geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [length, 0.1, width] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length, width, top: 0.05, bottom: -0.1 } },
})

const part = (): SdkPart => ({ id: 'cp_1', type: 'part', packageId: 'acme.deck', position: [1, 2, 3], rotationY: 0, params: {} })

beforeEach(() => clearPackages())

describe('SDK machine placement', () => {
  it('places a registered deck at the part and picks up a resized package on reload', () => {
    const f = testFactory()
    const p = part()
    registerPackage(pkg(6, 2))
    f.sync(p)
    const deck = () => f.machine(p.id).slots[0]!.slot.model
    expect(column(f.machine(p.id).root, 3)).toEqual([1, 2, 3])
    expect(column(deck(), 3)).toEqual([1, 1.95, 3])
    expect([deck()[0], deck()[10]]).toEqual([6, 2])
    registerPackage(pkg(10, 3))
    f.sync(p)
    expect([deck()[0], deck()[10]]).toEqual([10, 3])
    f.dispose()
  })

  it('keeps a missing package selectable with a unit deck until it loads', () => {
    const f = testFactory()
    const p = part()
    f.sync(p)
    const deck = f.machine(p.id).slots[0]!.slot
    expect(deck.owner.partId).toBe(p.id)
    expect([deck.model[0], deck.model[10]]).toEqual([1, 1])
    expect([...f.table.visible()]).toContain(deck)
    registerPackage(pkg(3, 4))
    f.sync(p)
    expect([...f.table.visible()]).not.toContain(deck)
    expect(f.machine(p.id).slots[0]!.slot.model[0]).toBe(3)
    f.dispose()
  })
})

const rigPkg = (over: Record<string, unknown> = {}, top: Record<string, unknown> = {}): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'acme.arm',
    name: 'Arm',
    params: {},
    behavior: 'definePart({ step(){} })',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'base', shape: { kind: 'cylinder', radius: 0.2, height: 0.3 }, offset: [0, 0, 0] },
        { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.8] }, offset: [0, 0.3, 0] },
      ],
      joints: [{ name: 'shoulder', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -Math.PI, max: Math.PI }],
      ...over,
    },
    ...top,
  }) as PartPackage

function arm(changes: Partial<RigLink> = {}, opts: Partial<PartPackage> = {}) {
  const [base, arm] = (rigPkg().geometry as RigGeo).links
  return rigPkg({ links: [base, { ...arm, ...changes }] }, opts)
}

const lift = { name: 'lift', link: 'arm', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 }
function capture(f: ReturnType<typeof testFactory>) {
  const { port, events } = recordPort()
  f.table.flush(port)
  return () => {
    events.length = 0
    f.table.flush(port)
    return (events as string[][]).filter(e => e[0] === 'pose').length
  }
}

const round = (v: readonly number[]) => v.map(x => Math.round(x * 1e9) / 1e9)

describe('SDK rig geometry', () => {
  it('places the arm on its parent, rotates about the joint axis and clamps to limits', () => {
    const f = mount(rigPkg())
    const axis = () => round(unit(column(f.model.world('arm'), 2)))
    expect(column(f.model.world('base'), 3)).toEqual([0, 0, 0])
    expect(column(f.model.world('arm'), 3)).toEqual([0, 0.3, 0])
    const updates = capture(f)
    f.model.pose({ shoulder: Math.PI / 2 })
    expect(axis()).toEqual([1, 0, 0])
    expect(updates()).toBe(1)
    f.model.pose({ shoulder: 100 })
    expect(axis()).toEqual([0, 0, -1])
    f.dispose()
  })

  it('applies the prismatic pose in metres in the editor and during simulation', () => {
    const f = mount(rigPkg({ joints: [lift], posable: true }), { pose: [[0.5]] })
    expect(f.model.world('arm')[13]).toBeCloseTo(0.8, 6)
    f.advance(0.1, { joints: { a: { lift: 0.25 } } })
    expect(f.model.world('arm')[13]).toBeCloseTo(0.55, 6)
    f.dispose()
  })

  it('only invalidates real links, keeps the last subpose across edits and releases it at Stop', () => {
    const f = mount(rigPkg())
    const updates = capture(f)
    f.model.pose({}, { unknown: { position: [4, 5, 6] } })
    expect(updates()).toBe(0)
    f.advance(0.1, { subPoses: { a: { arm: { position: [1, 2, 3] } } } })
    expect(updates()).toBe(1)
    expect(column(f.model.world('arm'), 3)).toEqual([1, 2, 3])
    f.sync({ ...f.part, params: { speed: 2 } })
    expect(column(f.machine().world('arm'), 3)).toEqual([1, 2, 3])
    updates()
    f.factory.stop()
    expect(column(f.machine().world('arm'), 3)).toEqual([0, 0.3, 0])
    expect(updates()).toBe(1)
    f.dispose()
  })

  it.each([[false, false, false], [true, false, true], [true, true, false]])(
    'shows a gizmo for a posable rig with controllable joints (posable %s, cosmetic %s)', (posable, cosmetic, shown) => {
      const f = mount(rigPkg({ posable, joints: [{ ...lift, cosmetic }] }))
      expect(new Robot(id => f.machine(id)).has('a')).toBe(shown)
      f.dispose()
    })

  it('keeps independent colors and physical properties on attached links', () => {
    const f = mount(arm({ color: [1, 0, 0], metalness: 0, roughness: 0.8 }))
    const base = f.model.slots[0]!.slot, link = f.model.slots[1]!.slot
    expect(base.color).toEqual([...rgb(0x9aa3ad), 1])
    expect(link.color).toEqual([1, 0, 0, 1])
    expect((link.surface.flags >>> 10) & 255).toBe(0)
    expect((link.surface.flags >>> 18) & 255).toBe(204)
    expect((base.surface.flags >>> 10) & 255).toBe(102)
    expect(link.surface).not.toBe(base.surface)
    f.dispose()
  })

  it('receives shadows on translucent cues without casting a solid shadow', () => {
    const f = mount(arm({ color: [0.2, 0.45, 0.69], opacity: 0.3 }))
    const [base, marker] = f.model.slots.map(m => m.slot.surface.flags)
    expect(marker! & (BLEND | CAST | RECEIVE)).toBe(BLEND | RECEIVE)
    expect(base! & CAST).toBe(CAST)
    f.dispose()
  })

  it('hides an entire subtree from color and shadows while keeping its query volumes', () => {
    const pkg = arm({ hidden: true })
    const g = pkg.geometry as RigGeo
    const f = mount(rigPkg({ links: [...g.links, { ...g.links[1], name: 'finger', parent: 'arm', hidden: false }] }))
    expect([...f.table.visible()].map(s => s.owner.link)).toEqual(['base'])
    expect(f.model.slots.filter(m => m.slot.surface.flags & QUERY_ONLY).map(m => m.piece.link)).toEqual(['arm', 'finger'])
    f.dispose()
  })

  it('repositions an edited link without remounting, and replaces a resized link', () => {
    const f = mount(rigPkg())
    const { events, port } = recordPort()
    f.table.flush(port)
    const link = f.model.slots[1]!.slot
    expect(column(link.model, 3)).toEqual([0, 0.3, 0])
    registerPackage(arm({ offset: [0.4, 0.5, 0] }))
    f.sync(f.part)
    expect(f.machine().slots[1]!.slot).toBe(link)
    expect(column(link.model, 3)).toEqual([0.4, 0.5, 0])
    events.length = 0
    f.table.flush(port)
    expect((events as string[][]).map(e => e[0])).toEqual(['pose'])
    registerPackage(arm({ offset: [0.4, 0.5, 0], shape: { kind: 'box', size: [0.2, 0.2, 1.2] } }))
    f.sync(f.part)
    expect(f.machine().slots[1]!.slot === link).toBe(false)
    expect(f.machine().slots[1]!.slot.model[10]).toBe(1.2)
    f.dispose()
  })

  it.each([false, true])('replaces the model when bytes change under one asset ID (hashed %s)', async hashed => {
    const f = mount(model(1, hashed))
    await Promise.all(f.model.template.models)
    const first = f.model.slots.at(-1)!.slot
    expect(first.batch.mesh.max[1]).toBe(1)
    registerPackage(model(1, hashed, 0.8))
    f.sync(f.part)
    await Promise.all(f.machine().template.models)
    expect(f.machine().slots.at(-1)!.slot).toBe(first)
    expect(first.model[13]).toBe(0.8)
    registerPackage(model(2, hashed, 0.8))
    f.sync(f.part)
    await Promise.all(f.machine().template.models)
    const next = f.machine().slots.at(-1)!.slot
    expect(next === first).toBe(false)
    expect(next.batch.mesh.max[1]).toBe(2)
    f.dispose()
  })

  it('drives the primitive lamp from its default, an edit and frame data', () => {
    const f = mount(arm({ lamps: [{ emissive: [0, 1, 0], param: 'on' }] }, { params: { on: { type: 'boolean', default: true } } }))
    const slot = () => f.machine().slots[1]!.slot
    expect(slot().color).toEqual([0, 1, 0, 1])
    expect(slot().surface.flags & GLOW).toBe(GLOW)
    f.sync({ ...f.part, params: { on: false } })
    expect(slot().surface.flags & GLOW).toBe(0)
    f.advance(0.1, { lamps: { a: { arm: true } } })
    expect(slot().surface.flags & GLOW).toBe(GLOW)
    f.advance(0.1, { lamps: { a: { arm: false } } })
    expect(slot().surface.flags & GLOW).toBe(0)
    f.dispose()
  })

  it('lights and darkens a red lens with independent emissive color and opacity', () => {
    const f = mount(arm({ lamps: [{ emissive: [1, 0, 0], offColor: [0.448, 0.448, 0.448], opacity: 235 / 255 }] }))
    const slot = f.model.slots[1]!.slot
    expect(slot.color).toEqual([0.448, 0.448, 0.448, 1])
    expect(slot.surface.flags & GLOW).toBe(0)
    f.advance(0.1, { lamps: { a: { arm: true } } })
    expect(slot.color).toEqual([1, 0, 0, 235 / 255])
    expect(slot.surface.flags & (GLOW | BLEND)).toBe(GLOW | BLEND)
    f.advance(0.1, { lamps: { a: { arm: false } } })
    expect(slot.surface.flags & GLOW).toBe(0)
    expect(slot.color).toEqual([0.448, 0.448, 0.448, 1])
    f.dispose()
  })

  it('attaches a procedural submesh to the named link, leaving the untagged one at the root', () => {
    const behavior = `definePart({ geometry(g) { return [
      { desc: g.box([0.2,0.2,0.2], [0,0,0]), link:'arm', finish:'mesh' },
      { desc: g.box([0.1,0.1,0.1], [0,0,0]), finish:'mesh' }
    ] }, step(){} })`
    const f = mount(arm({ shape: { kind: 'frame' } }, { behavior }))
    const rows = f.model.slots
    expect(rows.map(r => r.piece.link)).toEqual(['base', 'arm', undefined])
    const root = rows[2]!.slot.model
    f.model.pose({ shoulder: Math.PI / 2 })
    expect(round(column(rows[1]!.slot.model, 2))).toEqual([1, 0, 0])
    expect(rows[2]!.slot.model).toBe(root)
    f.dispose()
  })

  it('renders the wire mesh on the visible hinge and keeps the collision leaf hidden', () => {
    const gate = examplePart<RigGeo>('oip.safety-gate')
    const f = mount({ format: PACKAGE_FORMAT, id: gate.head.id, name: gate.head.name, params: {}, behavior: gate.behavior,
      geometry: gate.geometry, materials: gate.materials, assets: gate.assets } as PartPackage)
    const visible = [...f.table.visible()]
    const hinge = visible.filter(s => s.owner.link === 'hinge')
    expect(Math.max(...hinge.map(s => s.batch.mesh.vertices.length / VERTEX_WORDS))).toBeGreaterThan(500)
    expect(visible.some(s => s.owner.link === 'leaf')).toBe(false)
    expect(f.model.slots.some(m => m.piece.link === 'leaf' && m.slot.owner.volume === 'solid')).toBe(true)
    f.dispose()
  })
})

function model(height: number, hashed: boolean, y = 0, roller = false) {
  const bytes = fixtureGlb({ nodes: [{ mesh: 0 }], meshes: [{ primitives: [{ attributes: { POSITION: 0 } }] }] },
    [{ min: [0, 0, 0], max: [1, height, 1] }])
  return arm({ shape: { kind: 'mesh', asset: 'model' }, offset: [0, y, 0], finish: roller ? 'roller' : undefined }, {
    assets: [{ id: 'model', mime: 'model/gltf-binary', data: Buffer.from(bytes).toString('base64'),
      sha256: hashed ? String(height).repeat(64) : undefined }],
  })
}

describe('conveyor motion', () => {
  it('draws the shipped roller conveyor with its own roller radius', () => {
    const { geometry, behavior } = examplePart<RigGeo>('oip.roller-conveyor')
    expect(geometry.links.some(l => (l.shape.kind as string) === 'roller')).toBe(false)
    const tubes = (evalPartGeometry(behavior, { length: 2, width: 1 }) ?? []).find(p => p.finish === 'roller' && p.instances)
    expect(tubes?.spin?.radius).toBeCloseTo(0.024, 9)
  })

  it('spins a cylinder roller at its resolved radius', () => {
    const f = mount(arm({ finish: 'roller', shape: {
      kind: 'cylinder', radius: 0.05, height: 1, sizeParams: [{ axis: 0, param: 'rollerRadius' }],
    } }))
    expect(f.model.slots[1]!.piece.spin?.radius).toBeCloseTo(0.05, 9)
    f.sync({ ...f.part, params: { rollerRadius: 0.09 } })
    expect(f.machine().slots[1]!.piece.spin?.radius).toBeCloseTo(0.09, 9)
    f.dispose()
  })

  it('spins the grain on an imported roller at its own radius', async () => {
    const f = mount(model(1, true, 0, true))
    await Promise.all(f.model.template.models)
    const roller = f.model.slots[1]!
    // the fixture is 1 m across, so its radius is 0.5 m
    expect(roller.piece.grain).toBeCloseTo(1 / 0.5, 9)
    const before = roller.slot.model
    f.advance(0.5, { conveyorSpeeds: { a: 1 } })
    expect(roller.slot.model).toBe(before)
    expect(f.table.rollers.get(roller.slot.surface.roller!)).toBe(pair(Math.cos(1) - 1, Math.sin(1)))
    f.dispose()
  })

  const BELT_BEHAVIOR = `definePart({
    params: { length: { type: 'number', default: 2 } },
    geometry(g) { return [{ desc: g.box([0.6, 0.01, 0.4], [0, 0.05, 0]), finish: 'belt', link: 'carrier' }] },
    step() {},
  })`
  const register = (): void => {
    registerPackage({
      format: PACKAGE_FORMAT,
      id: 'test.belts',
      name: 'Belts',
      params: { length: { type: 'number', default: 2 } },
      behavior: BELT_BEHAVIOR,
      geometry: {
        kind: 'rig',
        links: [{ name: 'carrier', shape: { kind: 'frame' }, offset: [0, 0, 0], collision: { box: [0.6, 0.1, 0.4] }, conveys: true, array: { pitch: { axis: 0, spanParam: 'length', pitch: 1 }, posable: true } }],
        joints: [],
      },
    } as PartPackage)
  }

  it('scrolls each copy at its own speed and stops both on reset', () => {
    register()
    const f = testFactory()
    f.sync(partOf('test.belts'))
    const offsets = () => f.machine().slots.map(m => pair(fabricPhase(m.slot.surface, f.factory.frame?.simTime ?? 0), 0))
    expect(offsets()).toEqual([0, 0])
    f.advance(1 / 60, { copySpeeds: { a: { carrier: [0, 1.5] } } })
    expect(offsets()).toEqual([0, pair(-1.5 / 60, 0)])
    expect(f.machine().slots.map(m => m.slot.surface.uvRate)).toEqual([0, -1.5])
    f.factory.stop()
    expect(f.machine().slots.map(m => m.slot.surface.uvRate)).toEqual([0, 0])
    expect(offsets()).toEqual([0, 0])
    f.dispose()
  })
})
