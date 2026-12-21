import { beforeEach, describe, expect, it } from 'vitest'
import { column, fromTRS, mul } from '../../core/geometry/affine'
import { clearPackages } from '../../core/parts/partRegistry'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { mount, recordPort } from '../scene/fixture'
import { GLOW } from '../scene/surface'
import { rowOf } from '../scene/table'

const pkg = (behavior = 'definePart({ step(){} })'): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'acme.table',
    name: 'Table', conveyor: { bed: 'turntable', surface: 'roller' },
    params: {},
    behavior,
    geometry: {
      kind: 'rig',
      links: [
        { name: 'leg', shape: { kind: 'box', size: [0.1, 0.9, 0.1] }, offset: [0.5, -0.5, 0], color: [0.5, 0.5, 0.5] },
        { name: 'foot', parent: 'leg', shape: { kind: 'box', size: [0.2, 0.02, 0.2] }, offset: [0, -0.45, 0], color: [0.5, 0.5, 0.5] },
        { name: 'deck', shape: { kind: 'cylinder', radius: 0.7, height: 0.05 }, offset: [0, 0, 0], color: [0.3, 0.3, 0.3] },
        { name: 'motor', parent: 'deck', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0.6, 0.05, 0], color: [0.1, 0.1, 0.1] },
      ],
      joints: [{ name: 'rotate', link: 'deck', type: 'revolute', axis: [0, 1, 0], min: -Math.PI, max: Math.PI }],
    },
  }) as PartPackage

beforeEach(clearPackages)

describe('articulated instance batches', () => {
  it('combines both tables and sends only the moving deck and motor', () => {
    const f = mount(pkg())
    f.sync(f.part, { ...f.part, id: 'b', position: [3, 0, 0] })
    const { events, port } = recordPort()
    f.table.flush(port)
    const slots = f.model.slots.map(m => m.slot)
    expect(slots.map(s => s.owner.link)).toEqual(['leg', 'foot', 'deck', 'motor'])
    expect(new Set(slots.map(s => s.batch)).size).toBe(2)
    for (const [i, slot] of slots.entries()) expect(slot.batch).toBe(f.machine('b').slots[i]!.slot.batch)
    events.length = 0
    f.advance(0.05, { joints: { a: { rotate: Math.PI / 2 } } })
    f.table.flush(port)
    expect(events).toHaveLength(1)
    expect((events[0] as unknown[]).slice(0, 2)).toEqual(['pose', slots.slice(2).map(rowOf).sort((a, b) => a - b)])
    expect(slots[3]!.model[14]).toBeCloseTo(-0.6)
    expect(f.machine('b').slots[3]!.slot.model[12]).toBeCloseTo(3.6)
    f.dispose()
  })

  it('moves a script-controlled leg with its foot inside a common batch', () => {
    const f = mount(pkg("definePart({ step(ctx){ ctx.setSubPose('leg', { y: 0.1 }) } })"))
    const [leg, foot, deck] = f.model.slots.map(m => m.slot)
    const fixed = deck!.model
    f.advance(0.1, { subPoses: { a: { leg: { position: [0.5, 0.1, 0] } } } })
    expect(leg!.model[13]).toBe(0.1)
    expect(foot!.model[13]).toBeCloseTo(-0.35)
    expect(deck!.model).toBe(fixed)
    f.dispose()
  })
})

const bankPkg = (): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'acme.table',
    name: 'Table', conveyor: { bed: 'turntable', surface: 'roller' },
    params: { width: { type: 'number', default: 1 } },
    behavior: 'definePart({ step(){} })',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'deck', shape: { kind: 'cylinder', radius: 0.7, height: 0.05 }, offset: [0, 0, 0], color: [0.3, 0.3, 0.3] },
        { name: 'pivot', parent: 'deck', shape: { kind: 'frame' }, offset: [0.5, 0.1, 0] },
        { name: 'finA', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01], sizeParams: [{ axis: 0, param: 'width', scale: 0.1 }] }, offset: [0, 0, 0], color: [0.1, 0.2, 0.3], collision: 'none' },
        { name: 'finB', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01] }, offset: [0, 0.05, 0], rotation: [0.5, 0, 0], color: [0.1, 0.2, 0.3], collision: 'none' },
        { name: 'finC', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01] }, offset: [0, -0.05, 0], color: [0.1, 0.2, 0.3], collision: 'none' },
        { name: 'cap', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01] }, offset: [0.2, 0, 0], color: [0.9, 0.9, 0.9], collision: 'none' }, // lone look
        { name: 'solid', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01] }, offset: [0.3, 0, 0], color: [0.1, 0.2, 0.3] }, // collides
        { name: 'gated', parent: 'pivot', shape: { kind: 'box', size: [0.1, 0.01, 0.01] }, offset: [0.4, 0, 0], color: [0.1, 0.2, 0.3], collision: 'none', showParam: 'x' },
      ],
      joints: [{ name: 'rotate', link: 'deck', type: 'revolute', axis: [0, 1, 0], min: -Math.PI, max: Math.PI }],
    },
  }) as PartPackage

describe('decoration riding a moving link', () => {
  it('coalesces fins, cap and solid, keeping their own color and visibility', () => {
    const f = mount(bankPkg(), { x: true })
    const rows = f.model.slots.slice(1).map(m => m.slot)
    expect(rows.map(s => s.owner.link)).toEqual(['finA', 'finB', 'finC', 'cap', 'solid', 'gated'])
    expect(new Set(rows.map(s => s.batch)).size).toBe(1)
    expect(rows[0]!.color).not.toEqual(rows[3]!.color)
    f.sync({ ...f.part, params: { x: false } })
    expect(f.machine().slots.map(m => m.piece.link)).toEqual(['deck', 'finA', 'finB', 'finC', 'cap', 'solid'])
    f.dispose()
  })

  it('poses each piece at the link transform before and after rotation', () => {
    const f = mount(bankPkg())
    for (const turn of [0, 1.2]) {
      f.model.pose({ rotate: turn })
      for (const { slot } of f.model.slots.slice(1, 4)) {
        const expected = mul(f.model.world(slot.owner.link), fromTRS(undefined, undefined, [0.1, 0.01, 0.01]))
        for (let i = 0; i < 16; i++) expect(slot.model[i]).toBeCloseTo(expected[i]!, 6)
        expect(slot.model[14]).toBeCloseTo(-0.5 * Math.sin(turn), 6)
      }
    }
    f.dispose()
  })

  it('adjusts the scale with its size parameter', () => {
    const f = mount(bankPkg())
    const size = () => Math.hypot(...column(f.machine().slots[1]!.slot.model, 0))
    expect(size()).toBeCloseTo(0.1, 6)
    f.sync({ ...f.part, params: { width: 3 } })
    expect(size()).toBeCloseTo(0.3, 6)
    f.dispose()
  })
})

const dressPkg = (): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'acme.dressed',
    name: 'Dressed',
    params: {},
    behavior: `definePart({
      step(){},
      geometry(g) {
        return [
          { desc: g.box([0.2, 0.2, 0.2], [0, 0.5, 0]), finish: 'frame' },
          { desc: g.box([0.1, 0.1, 0.1], [0, 0.8, 0]), lamps: [{ name: 'led', emissive: [1, 1, 1] }] },
          { desc: g.box([0.1, 0.1, 0.1], [0, 0.1, 0]), finish: 'frame', link: 'arm' },
        ]
      },
    })`,
    geometry: {
      kind: 'rig',
      links: [
        { name: 'base', shape: { kind: 'box', size: [0.4, 0.1, 0.4] }, offset: [0, 0, 0], color: [0.5, 0.5, 0.5] },
        { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.5] }, offset: [0, 0.3, 0], color: [0.5, 0.5, 0.5] },
      ],
      joints: [{ name: 'swing', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
    },
  }) as PartPackage

it('keeps static dressing still while a lamp lights and dressing moves with the arm', () => {
  const f = mount(dressPkg())
  const [frame, lamp, attached] = f.model.slots.slice(2).map(m => m.slot)
  expect(frame!.owner.link).toBeUndefined()
  expect(lamp!.surface.flags & GLOW).toBe(0)
  expect(attached!.owner.link).toBe('arm')
  const fixed = frame!.model, before = attached!.model
  f.advance(0.1, { lamps: { a: { led: true } }, joints: { a: { swing: 0.5 } } })
  expect(frame!.model).toBe(fixed)
  expect(lamp!.surface.flags & GLOW).toBe(GLOW)
  expect(attached!.model).not.toEqual(before)
  f.dispose()
})
