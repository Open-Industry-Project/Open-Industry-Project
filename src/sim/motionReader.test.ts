import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { PoseCursor } from '../core/cargoChanges'
import type { BoxFrame } from '../core/frame'
import { SCENE_VERSION, type SceneJSON } from '../core/types'
import { buildPackage } from './buildPackage'
import type { MotionSample } from './motionReader'
import { SimWorld } from './world'

const J = await initContacts()
const cargoOnly = { links: [], beams: [], lamps: [] }

function expectCargo(sample: MotionSample, frame: BoxFrame) {
  for (const key of ['count', 'simTime', 'ids', 'kinds', 'positions', 'quats', 'halfExtents', 'colors', 'dressings'] as const) {
    expect(sample[key], key).toEqual(frame[key])
  }
}

it('lets readers skip different steps without draining cargo changes from a shared frame', () => {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, { hz: 60 })
  const fast = world.bindMotion(cargoOnly)
  const slow = world.bindMotion(cargoOnly)
  const cursor = new PoseCursor()
  try {
    for (let i = 0; i < 80; i++) {
      const id = world.spawnBoxAt(i, 3, 0, .1, .1, .1, i / 10)
      if (i !== 43) world.pinBody(id, true)
    }
    world.step()
    const first = world.frame(true)
    cursor.read(first)
    const held = slow.read()
    expectCargo(held, first)
    const start = fast.read()
    expect(start.moved).toBeUndefined()
    expect(start.positions.buffer).not.toBe(held.positions.buffer)
    expect(fast.read().moved).toHaveLength(0)
    for (let i = 0; i < 4; i++) {
      world.step()
      const probe = world.probeFrame([])
      const tick = fast.read()
      expect(probe.positions).toEqual(tick.positions)
      expect(probe.quats).toEqual(tick.quats)
      expect(tick.ids).toBe(start.ids)
      expect(tick.moved).toEqual(Uint32Array.of(43))
      expect(tick.positions[130]).toBeLessThan(held.positions[130]!)
    }
    expectCargo(held, first)
    const next = world.frame(true)
    expect(cursor.read(next)).toEqual(Uint32Array.of(43))
    const caughtUp = slow.read()
    expect(caughtUp.moved).toBeUndefined()
    expectCargo(caughtUp, next)
    expectCargo(fast.read(), next)
  } finally { world.dispose() }
  expect(() => fast.read()).toThrow('disposed')
})

it('borrows the rigid motion columns across rebuilds without lending them to a retained frame', () => {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] })
  const direct = world.bindMotion({ ...cargoOnly, borrowUntilStep: true })
  const stable = world.bindMotion(cargoOnly)
  try {
    world.spawnBoxAt(2, 2, 0, .2, .3, .4)
    const frame = world.frame(true)
    const a = direct.read()
    expect(a.positions.buffer).toBe(J.memory.buffer)
    expect(a.quats.buffer).toBe(J.memory.buffer)
    expect(frame.quats.buffer).toBeInstanceOf(SharedArrayBuffer)
    expectCargo(a, frame)
    const slow = stable.read()
    for (let i = 0; i < 4; i++) world.step()
    const next = direct.read()
    expect(next.positions[1]).toBeLessThan(2)
    expectCargo(next, world.frame(true))
    expectCargo(slow, frame)
    expect(frame.positions[1]).toBe(2)
    J.memory.grow(1)
    const fresh = direct.read()
    expect(fresh.positions.buffer).toBe(J.memory.buffer)
    expect(fresh.moved).toHaveLength(0)
    expectCargo(fresh, world.frame())
    world['cargo'].removeBox(0)
    world.spawnBoxAt(4, 3, 0, .25, .4, .25, .5)
    expectCargo(direct.read(), world.frame(true))
  } finally { world.dispose() }
})

it('shares a live probe layout without changing retained loads or owners', () => {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] })
  try {
    world.spawnBoxAt(2, 2, 0, .2, .3, .4)
    const c = world['cargo']
    const first = world.frame(true)
    const probe = world.probeFrame([])
    expect(probe.positions.buffer).toBe(c.motionColumns()!.positions.buffer)
    expect(probe.partIds).toEqual(first.partIds)
    c.setLoad(c.boxes[0]!, 'batch')
    const loaded = world.probeFrame([])
    expect(loaded.ids).toBe(probe.ids)
    expect(loaded.loads).toEqual(['batch'])
    expect(world.frame(true).loads).toEqual(loaded.loads)
    c.setLoad(c.boxes[0]!, null)
    c.adopt(c.boxes[0]!, 'second')
    const adopted = world.probeFrame([])
    expect(adopted.partIds).toEqual(['second'])
    expect(world.frame(true).partIds).toEqual(adopted.partIds)
    expect(adopted.loads).toBeUndefined()
    expect(loaded.loads).toEqual(['batch'])
    expect(first.loads).toBeUndefined()
    expect(probe.partIds).toEqual(first.partIds)
  } finally { world.dispose() }
})

it('borrows joined and externally driven rows across handoffs, heap growth and unchanged layouts', () => {
  let driving = false, product = -1
  const input = Float32Array.of(9, 2, -0, 0, 0, 0, .9999, .25, 0, 0, 0, 0, 0)
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, {
    hz: 120, physicsRegion: () => (_dt, publish) => { if (driving) publish(product, input, 0) },
  })
  try {
    world.spawnBoxAt(0, 2, 0, .2, .3, .4)
    product = world.spawnBoxAt(3, 2, 0, .2, .3, .4)
    world.spawnBoxAt(1, 2, 0, .2, .3, .4)
    const cargo = world['cargo']
    const unit = cargo.joinRows([0, 2])!
    const reader = world.bindMotion({ ...cargoOnly, borrowUntilStep: true })
    const owned = world.bindMotion(cargoOnly)
    const check = () => {
      const frame = world.frame(true)
      const live = reader.read()
      expect(live.positions.buffer).toBe(J.memory.buffer)
      expect(live.quats.buffer).toBe(J.memory.buffer)
      expectCargo(live, frame)
      expect(reader.read().moved).toHaveLength(0)
      expectCargo(owned.read(), frame)
      return frame
    }
    const first = check()
    driving = true
    world.step()
    const mixed = check()
    expect(mixed.positions[3]).toBe(9)
    expect(mixed.positions[5]).toBe(-0)
    expect(mixed.quats[7]).toBe(input[6])
    J.memory.grow(1)
    check()
    driving = false
    world.step()
    expect(check().positions[3]).toBeGreaterThan(9)
    cargo.splitUnit(unit)
    check()
    expect(first.positions[3]).toBe(3)
    expect(mixed.positions[3]).toBe(9)
  } finally { world.dispose() }
})

it('replaces the layout on same-count cargo turnover, including colour and size', () => {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] })
  try {
    const reader = world.bindMotion(cargoOnly)
    expect(reader.read().count).toBe(0)
    world.spawnBoxAt(1, 2, 0, .1, .1, .1)
    const first = reader.read()
    world['cargo'].removeBox(0)
    const id = world.spawnBoxAt(2, 5, 0, .2, .3, .4, .8, 1, [.25, .5, .75])
    const next = reader.read()
    expect(next.ids).not.toBe(first.ids)
    expect(next.ids[0]).toBe(id)
    expect(next.colors).toEqual(Float32Array.of(.25, .5, .75))
    expect(next.moved).toBeUndefined()
    expectCargo(next, world.frame())
    world['cargo'].removeBox(0)
    expectCargo(reader.read(), world.frame())
  } finally { world.dispose() }
})

it('binds only requested beam and lamp rows and follows replacement of their owner', () => {
  const eye = buildPackage({ id: 'test.motion.eye', name: 'Eye',
    geometry: { kind: 'rig', links: [{ name: 'lens', offset: [0, .3, 0], shape: { kind: 'frame' },
      lamps: [{ name: 'led', emissive: [1, 0, 0] }], beam: { range: 4 } }], joints: [] },
  }, "definePart({ lamps: ['led'], react(ctx) { ctx.lamps.led = ctx.sense('lens').hit } })")
  const source: SceneJSON = { version: SCENE_VERSION, packages: [eye], parts: [0, 10].map(x => ({
    id: 'eye' + x, type: 'part' as const, packageId: eye.id, position: [x, 0, 0] as [number, number, number], rotationY: 0, params: {},
  })) }
  const world = new SimWorld(J, source)
  const reader = world.bindMotion({
    links: [],
    lamps: ['eye10', 'eye0'].map(partId => ({ partId, name: 'led' })),
    beams: ['eye0', 'eye10'].map(partId => ({ partId, name: 'lens' })),
  })
  try {
    world.step()
    expect([...reader.read().distances]).toEqual([Infinity, Infinity])
    const id = world.spawnBoxAt(0, .3, 1, .1, .1, .1)
    world.pinBody(id, true)
    world.step()
    const hit = reader.read()
    expect(hit.signalsChanged).toBe(true)
    expect([...hit.lamps]).toEqual([0, 1])
    expect(hit.distances[0]).toBeCloseTo(.9)
    expect(hit.distances[1]).toBe(Infinity)
    expect(reader.read().signalsChanged).toBe(false)
    const other = world.bindMotion({ ...cargoOnly, lamps: [{ partId: 'eye0', name: 'led' }] })
    const bus = world['bus']
    const duplicate = { ...bus.partIndex().byId.get('eye10')! }
    bus.add(duplicate)
    try {
      expect([...other.read().lamps]).toEqual([1])
      expect(() => reader.read()).toThrow('Ambiguous signal owner eye10')
    } finally { bus.detach([duplicate]) }
    expect([...reader.read().lamps]).toEqual([0, 1])
    world.updateScene({ ...source, parts: source.parts.slice(1) })
    expect(() => reader.read()).toThrow('eye0')
    world.updateScene(source)
    world.step()
    expect([...reader.read().lamps]).toEqual([0, 1])
  } finally { world.dispose() }
})

it('publishes both edges of a pulse between samples at the physics clock', () => {
  const tool = buildPackage({ id: 'test.motion.tool', name: 'Tool',
    geometry: { kind: 'rig', links: [{ name: 'cup', offset: [0, 0, 0], shape: { kind: 'frame' },
      lamps: [{ name: 'vac', emissive: [1, 0, 0] }] }], joints: [] },
  }, `definePart({
    lamps: ['vac'],
    params: { compress: { type: 'boolean', default: false } },
    geometry(g, p) {
      const piece = { desc:g.box([.1,.1,.1], [0,0,0]), link:'cup' }
      if (p.compress) piece.squash = {amount:.25, lamp:'vac'}
      return [piece]
    },
    step(ctx) { ctx.lamps.vac = ctx.simTime < .05 || ctx.simTime >= .1 }
  })`)
  const world = new SimWorld(J, {version:SCENE_VERSION, packages:[tool], parts:[
    {id:'lamp', type:'part', packageId:tool.id, position:[1,0,0], rotationY:0, params:{}},
    {id:'a', type:'part', packageId:tool.id, position:[0,0,0], rotationY:0, params:{compress:true}},
  ]}, { hz:60 })
  const request = { ...cargoOnly, lamps:[{partId:'a', name:'vac', squash:true}] }
  const slow = world.bindMotion(request)
  const fast = world.bindMotion(request)
  try {
    for (let i=0; i<6; i++) { world.step(); fast.read() }
    const dropped = world.frame().squash?.a?.vac
    expect(dropped).toMatchObject({ time:.05, target:0 })
    expect(dropped!.from).toBeCloseTo(1 - Math.exp(-1),10)
    expect(slow.read().squash).toEqual([dropped])
    world.step()
    const picked = fast.read().squash?.[0]
    expect(world.frame().lamps?.lamp?.vac).toBe(true)
    expect(world.frame().squash?.lamp).toBeUndefined()
    expect(picked).toMatchObject({ time:.1, target:1 })
    expect(picked!.from).toBeCloseTo(dropped!.from * Math.exp(-1),10)
    expect(slow.read().squash).toEqual([picked])
    expect(dropped!.target).toBe(0)
  } finally { world.dispose() }
})
