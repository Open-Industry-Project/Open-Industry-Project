import * as geometryEval from '../../core/geometry/geometryEval'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { PoseStream } from '../../core/cargoChanges'
import { apply, column } from '../../core/geometry/affine'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { cargoFrame, mount, partOf, recordPort, testFactory } from '../scene/fixture'
import { pair } from '../scene/surface'

const behavior = `definePart({
  params: { speed: { type: 'number', default: 1 }, fan: { type: 'number', default: 0.5 } },
  geometry(g) {
    return [
      { desc: g.box([1, 0.1, 0.1], [0, 0, 0]), material: 'links', scroll: { tilesPerMeter: 16, speed: 'speed' } },
      { desc: g.box([0.1, 0.1, 0.1], [0, 1, 0]), material: 'plain', spin: { axis: [0, 0, 2], radius: 0.25, center: [0, 1, 0], speed: 'fan' } },
      { desc: g.box([0.2, 0.2, 0.2], [2, 0, 0]), material: 'plain' },
    ]
  },
  step(ctx) {},
})`

const pkg = (): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: 'acme.animated',
    name: 'Animated',
    params: { speed: { type: 'number', default: 1 }, fan: { type: 'number', default: 0.5 } },
    behavior,
    assets: [{ id: 'tex', mime: 'image/webp', url: '/textures/ChainLink.webp' }],
    materials: [{ id: 'links', albedo: 'tex', metalness: 0, roughness: 1 }, { id: 'plain', color: [0.5, 0.5, 0.5] }],
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }) as PartPackage


afterEach(() => {
  clearPackages()
  vi.restoreAllMocks()
})

describe('geometry() animation channels', () => {
  it.each(['rig', 'drawn'])('skips %s mesh emission for unread wiring but observes dependent parameters', kind => {
    const source = pkg()
    const emit = vi.spyOn(geometryEval, 'evalPartGeometry')
    const { sync, machine, part, model, dispose } = mount({
      ...source, geometry: kind === 'rig' ? source.geometry : { kind: 'drawn' },
      behavior: behavior.replace('geometry(g)', 'geometry(g, p)').replace('g.box([1,', 'g.box([p.length,'),
    } as PartPackage, { tag: 'Up', length: 1 })
    const first = model.slots[0]!.slot.batch
    const calls = emit.mock.calls.length
    expect(calls).toBeGreaterThan(0)
    sync({ ...part, params: { tag: 'Changed', length: 1 } })
    expect(emit).toHaveBeenCalledTimes(calls)
    expect(machine().slots[0]!.slot.batch).toBe(first)
    expect(machine().slots[0]!.slot.batch.mesh).toBe(first.mesh)
    sync({ ...part, params: { tag: 'Changed', length: 2 } })
    expect(emit).toHaveBeenCalledTimes(calls + 1)
    expect(machine().slots[0]!.piece.mesh.max[0]).toBe(1)
    dispose()
  })

  it('shares a texture and its batch while keeping independent offsets, pivots and fixed rows', () => {
    const f = testFactory()
    registerPackage(pkg())
    f.sync(partOf(pkg().id), partOf(pkg().id, {}, 'b'))
    const [scroller, spinner, still] = f.machine().slots.map(s => s.slot)
    const [other, wheel] = f.machine('b').slots.map(s => s.slot)
    expect(other!.batch).toBe(scroller!.batch)
    expect(scroller!.surface.map).toBeGreaterThan(0)
    expect(other!.surface.map).toEqual(scroller!.surface.map)
    const pose = still!.model
    f.advance(0.1, { values: { b: { speed: 0, fan: 0 } } })
    expect(scroller!.surface.light).toBe(pair(-0.6, 0))
    expect(other!.surface.light).toBe(0)
    expect(wheel!.model).not.toEqual(spinner!.model)
    expect(still!.model).toBe(pose)
    f.dispose()
  })

  it('scrolls toward +U at speed times tilesPerMeter, then freezes and drops stale reports', () => {
    const f = mount(pkg())
    const s = f.model.slots[0]!.slot
    f.advance(0.1)
    expect(s.surface.light).toBe(pair(-0.6, 0))
    f.advance(0.05, { values: { a: { speed: 0.25 } } })
    expect(s.surface.light).toBe(pair(-0.8, 0))
    f.advance(0)
    expect(s.surface.light).toBe(pair(-0.8, 0))
    f.factory.stop()
    expect(s.surface.light).toBe(0)
    f.advance(0.1)
    expect(s.surface.light).toBe(pair(-0.6, 0))
    f.dispose()
  })

  it.each(['rig','drawn'])('%s spins its geometry, right handed about the declared centre', kind => {
    const f = mount(kind === 'rig' ? pkg() : { ...pkg(), geometry: { kind: 'drawn' } } as PartPackage)
    const spinner = f.model.slots[1]!.slot
    const rest = spinner.model
    const angle = kind === 'rig' ? Math.PI / 2 : 1
    f.advance(0.5, kind === 'rig' ? { values: { a: { fan: Math.PI / 4 } } } : {})
    const rotated = spinner.model
    expect(column(rotated, 0)).toEqual([expect.closeTo(Math.cos(angle), 6), expect.closeTo(Math.sin(angle), 6), 0])
    expect(apply(rotated, [0, 1, 0])).toEqual([expect.closeTo(0, 9), expect.closeTo(1, 9), 0])
    f.advance(0)
    expect(spinner.model).toBe(rotated)
    f.factory.stop()
    expect(spinner.model).toEqual(rest)
    f.dispose()
  })
})

const bankBehavior = `definePart({
  params: { speed: { type: 'number', default: 0.5 } },
  geometry(g) {
    var rollers = [], bolts = []
    for (var i = 0; i < 4; i++) {
      rollers.push({ position: [i * 0.1, 0, 0], scale: [0.02, 0.02, 0.5] })
      bolts.push({ position: [i * 0.1, -0.1, 0], scale: [0.01, 0.01, 0.01] })
    }
    return [
      { desc: g.lathe([[0, -0.5], [1, -0.5], [1, 0.5], [0, 0.5]], { axis: 'z', segments: 12 }), finish: 'roller', link: 'bed', instances: rollers, spin: { axis: [0, 0, -1], radius: 0.02, speed: 'speed' } },
      { desc: g.box([1, 1, 1], [0, 0, 0]), finish: 'bolt', link: 'bed', instances: bolts },
    ]
  },
  step(ctx) {},
})`
const bankPkg = (kind: 'rig' | 'drawn'): PartPackage =>
  ({
    format: PACKAGE_FORMAT,
    id: `acme.bank-${kind}`,
    name: 'Bank',
    params: { speed: { type: 'number', default: 0.5 } },
    behavior: bankBehavior,
    geometry: kind === 'rig' ? { kind: 'rig', links: [{ name: 'bed', shape: { kind: 'frame' }, offset: [0, 0.3, 0] }], joints: [] } : { kind: 'drawn' },
  }) as PartPackage


describe('geometry() instanced banks and spin', () => {
  for (const kind of ['rig', 'drawn'] as const) {
    it(kind + ' shares each bank at its own transforms on the link', () => {
      const f = mount(bankPkg(kind))
      const bank = f.model.slots[2]!.slot
      const bolts = f.model.slots[6]!.slot
      expect(bank.batch.slots).toHaveLength(4)
      expect(bolts.batch.slots).toHaveLength(4)
      expect(bank.batch).not.toBe(bolts.batch)
      expect(column(bank.model, 3)).toEqual([0.2, kind === 'rig' ? 0.3 : 0, 0])
      expect(bank.owner.link).toBe('bed')
      expect([0, 1, 2].map(k => Math.hypot(...column(bank.model, k)))).toEqual([0.02, 0.02, 0.5])
      f.dispose()
    })
    it(kind + ' moves only the grain at speed divided by radius and holds when paused', () => {
      const f = mount(bankPkg(kind))
      const poses = f.model.slots.map(m => m.slot.model)
      const bank = f.model.slots[0]!
      f.advance(0.01)
      expect(f.table.rollers.angle(bank.bank!)).toBeCloseTo(0.25, 9)
      const turn = pair(Math.cos(0.25) - 1, Math.sin(0.25))
      f.model.slots.forEach((m, i) => {
        expect(m.slot.surface.roller === undefined ? m.slot.surface.light : f.table.rollers.get(m.slot.surface.roller)).toBe(i < 4 ? turn : 0)
        expect(m.slot.model).toBe(poses[i])
      })
      f.advance(0)
      expect(f.table.rollers.get(bank.slot.surface.roller!)).toBe(turn)
      f.factory.stop()
      expect(f.table.rollers.get(bank.slot.surface.roller!)).toBe(0)
      f.dispose()
    })
  }

  it('publishes a single phase for every roller on a drive, including a stop and a reused row', () => {
    const f = mount(bankPkg('rig'))
    const { events, port } = recordPort()
    const drives = () => f.machine().slots.filter(m => m.piece.grain).map(m => m.slot.surface.roller)
    expect(drives()).toEqual([0, 0, 0, 0])
    f.table.flush(port)
    events.length = 0
    for (let i = 0; i < 4; i++) f.advance(0.01)
    f.table.flush(port)
    expect(events).toEqual([['rollers', pair(Math.cos(1) - 1, Math.sin(1))]])
    events.length = 0
    f.advance(1, { values: { a: { speed: 0 } } })
    f.table.flush(port)
    expect(events).toEqual([])
    f.sync()
    f.sync(f.part)
    expect(drives()).toEqual([0, 0, 0, 0])
    f.table.flush(port)
    expect(events).toContainEqual(['rollers', 0])
    f.dispose()
  })

  it('advances both banks while dispatching just a patched command and resyncs after a skipped frame', () => {
    const f = mount(bankPkg('rig'))
    f.sync(f.part, { ...f.part, id: 'b' })
    const stream = new PoseStream()
    const a = f.machine().slots[0]!.bank!, b = f.machine('b').slots[0]!.bank!
    const unchanged = { a: { speed: 0.2 }, b: { speed: 0.4 } }
    const send = (simTime: number, values: typeof unchanged, changed?: Partial<typeof unchanged>, skip = false) => {
      const frame = { ...cargoFrame(0), simTime, values }
      stream.publish(frame, undefined, changed ? { values: { set: changed } } : {})
      if (!skip) f.factory.apply(frame)
    }
    send(.01, unchanged)
    const first = vi.spyOn(f.machine(), 'frame')
    const second = vi.spyOn(f.machine('b'), 'frame')
    send(.02, unchanged)
    const stop = { ...unchanged, a: { speed: 0 } }
    send(.03, stop, { a: stop.a })
    expect(first).toHaveBeenCalledTimes(1)
    expect(second).not.toHaveBeenCalled()
    expect(f.table.rollers.angle(a)).toBeCloseTo(.2, 9)
    expect(f.table.rollers.angle(b)).toBeCloseTo(.6, 9)
    send(.04, unchanged, { a: unchanged.a }, true)
    send(.05, unchanged)
    expect(f.table.rollers.angle(a)).toBeCloseTo(.4, 9)
    expect(f.table.rollers.angle(b)).toBeCloseTo(1, 9)
    send(.01, stop)
    expect(f.table.rollers.angle(a)).toBe(0)
    expect(f.table.rollers.angle(b)).toBe(0)
    f.dispose()
  })

  it('uses the reported speed and responds to a reversal', () => {
    const f = mount(bankPkg('rig'))
    const roller = f.model.slots[0]!
    f.advance(0.01, { values: { a: { speed: 0.2 } } })
    expect(f.table.rollers.angle(roller.bank!)).toBeCloseTo(0.1, 9)
    f.advance(0.02, { values: { a: { speed: -0.2 } } })
    expect(f.table.rollers.angle(roller.bank!)).toBeCloseTo(-0.1, 9)
    f.dispose()
  })
})

const squashBehavior = `definePart({
  lamps: ['vac'],
  geometry(g) {
    var cups = []
    for (var i = 0; i < 3; i++) cups.push({ position: [i * 0.1, -0.1, 0] })
    return [{ desc: g.box([0.05, 0.05, 0.05], [0, -0.025, 0]), material: 'plain', link: 'tool', instances: cups, squash: { amount: 0.2, lamp: 'vac' } }]
  },
  step(ctx) {},
})`

describe('geometry() squash', () => {
  beforeEach(() => {
    registerPackage({
      format: PACKAGE_FORMAT,
      id: 'acme.squash',
      name: 'Squash',
      params: {},
      behavior: squashBehavior,
      materials: [{ id: 'plain', color: [0.5, 0.5, 0.5] }],
      geometry: { kind: 'rig', links: [{ name: 'tool', shape: { kind: 'frame' }, offset: [0, 1, 0] }], joints: [] },
    } as PartPackage)
  })
  afterEach(() => clearPackages())

  it('shares a moving cup bank, keeping the rim fixed as the wrist turns, pauses and rewinds', () => {
    const f = mount({
      id: 'acme.wrist', name: 'Wrist', format: PACKAGE_FORMAT, params: {}, behavior: squashBehavior,
      materials: [{ id: 'plain', color: [0.5, 0.5, 0.5] }],
      geometry: { kind: 'rig', links: [{ name: 'tool', shape: { kind: 'frame' }, offset: [0, 1, 0] }],
        joints: [{ name: 'turn', link: 'tool', axis: [0, 0, 1], type: 'revolute', min: -Math.PI, max: Math.PI }] },
    } as PartPackage)
    const { port } = recordPort()
    const slots = f.model.slots
    expect(slots[0]!.attached).toBeDefined()
    for (const m of slots) expect(m.attached).toBe(slots[0]!.attached)
    const send = vi.spyOn(port, 'link_poses')
    f.table.flush(port)
    const poses = new PoseStream()
    const turn = Math.PI / 2
    const base = { ...cargoFrame(0), simTime: 0, joints: { a: { turn: 0 } } }
    poses.publish(base)
    f.factory.apply(base)
    const rotated = { ...base, simTime: 1, joints: { a: { turn } }, lamps: { a: { vac: true } } }
    const block = { poses: Float64Array.of(7, 0, 1, 0, 0, 0, Math.sin(turn / 2), Math.cos(turn / 2)), offsets: { a: 0 } }
    poses.publish(rotated, undefined, { joints: { set: rotated.joints } }, block)
    f.factory.apply(rotated)
    f.table.flush(port)
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.lastCall![1]).toEqual(block.poses.subarray(1))
    expect(send.mock.lastCall![2]).toHaveLength(4)
    const rim = () => slots.map(({ slot }) => apply(slot.model, [0, -0.05, 0]))
    const expected = slots.map((_, i) => [expect.closeTo(.15, 7), expect.closeTo(1 + i * .1, 7), expect.closeTo(0, 7)])
    expect(rim()).toEqual(expected)
    f.factory.apply(rotated)
    f.table.flush(port)
    expect(send).toHaveBeenCalledTimes(1)
    const release = { ...rotated, simTime: 1.2, lamps: { a: { vac: false } } }
    f.factory.apply(release)
    f.table.flush(port)
    expect(send).toHaveBeenCalledTimes(2)
    expect(rim()).toEqual(expected)
    f.factory.apply(base)
    f.table.flush(port)
    expect(slots[0]!.slot.model[5]).toBe(1)
    expect(rim()[0]![1]).toBeCloseTo(.85, 7)
    expect(block.poses[0]).toBe(7)
    f.dispose()
  })

  it('samples vacuum compression at the frame time after skipped frames and seeks', () => {
    const f = testFactory()
    f.sync(partOf('acme.squash'))
    const height = () => f.machine().slots[0]!.slot.model[5]
    const pressed = { lamps: { a: { vac: true } }, squash: { a: { vac: { time: 1, from: 0, target: 1 as const } } } }
    const released = { lamps: { a: { vac: false } }, squash: { a: { vac: { time: 2, from: 1, target: 0 as const } } } }
    f.advance(2.05, released)
    expect(height()).toBeCloseTo(1 - 0.2 * Math.exp(-1), 8)
    f.advance(-1, pressed)
    expect(height()).toBeCloseTo(0.8 + 0.2 * Math.exp(-1), 8)
    f.advance(1, released)
    expect(height()).toBeCloseTo(1 - 0.2 * Math.exp(-1), 8)
    f.dispose()
  })

  it('compresses around the common lowest point, eases with the lamp and relaxes on stop', () => {
    const f = testFactory()
    f.sync(partOf('acme.squash'))
    const slots = f.machine().slots
    expect(slots).toHaveLength(3)
    const rim = () => slots.map(({ slot }) => apply(slot.model, [0, -0.05, 0])[1])
    const seated = Array(3).fill(expect.closeTo(0.85, 8))
    expect(slots[0]!.piece.squash).toEqual({ amount: 0.2, lamp: 'vac', anchor: expect.closeTo(-0.15, 6) })
    const held = { lamps: { a: { vac: true } } }
    f.advance(0.05, held)
    expect(slots[0]!.slot.model[5]).toBeCloseTo(0.8 + 0.2 * Math.exp(-1), 8)
    expect(rim()).toEqual(seated)
    f.advance(10, held)
    expect(slots[0]!.slot.model[5]).toBeCloseTo(0.8, 6)
    expect(rim()).toEqual(seated)
    f.advance(0.05, { lamps: { a: { vac: false } } })
    expect(slots[0]!.slot.model[5]).toBeCloseTo(1 - 0.2 * Math.exp(-1), 8)
    f.factory.stop()
    f.factory.relax(10)
    expect(slots[0]!.slot.model[5]).toBe(1)
    expect(rim()).toEqual(seated)
    f.dispose()
  })

  it('releases the cups when a replacement script stops reporting the vacuum lamp', () => {
    const f = testFactory()
    f.sync(partOf('acme.squash'))
    const cup = f.machine().slots[0]!.slot
    f.advance(10, { lamps: { a: { vac: true } } })
    expect(cup.model[5]).toBeCloseTo(0.8, 6)
    f.advance(0.05)
    expect(cup.model[5]).toBeCloseTo(1 - 0.2 * Math.exp(-1), 8)
    f.advance(10)
    expect(cup.model[5]).toBe(1)
    f.dispose()
  })
})
