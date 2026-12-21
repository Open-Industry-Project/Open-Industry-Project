import initContacts from './contactModule'
import { expect, it } from 'vitest'
import { SCENE_VERSION } from '../core/types'
import type { AdvanceRegion, PublishMotion } from './cargoMotion'
import { hashBytes, hashState } from '../core/replayState'
import { SimWorld } from './world'

const J = await initContacts()

function line(advance: AdvanceRegion, count: number) {
  const world = new SimWorld(J, { version: SCENE_VERSION, parts: [] }, { hz: 120, physicsRegion: () => advance })
  const ids = Array.from({ length: count }, (_, i) => world.spawnBoxAt(i, 2, 0, .1, .1, .1))
  return { world, ids, cargo: world['cargo'] }
}

function sample(x: number) {
  return Float32Array.of(x, 2, 0, 0, 0, 0, 1, .75, 0, 0, 0, .5, 0)
}

it('hashes the first member of a reversed unit once and preserves commanded angular speed', () => {
  const { world, cargo, ids } = line((_dt, publish) => publish(ids[1]!, sample(1), 0), 3)
  try {
    expect(cargo.joinRows([2, 0])).not.toBeNull()
    world.step()
    const poses = cargo.stepSnapshot()
    let hash = hashBytes(new Uint8Array(poses.buffer, poses.byteOffset, 3 * 7 * 4))
    // Recording order is id then first observed unit id at each joined member.
    for (const id of [1, 1, 2, 3, 1]) hash = Math.imul(hash ^ id, 16_777_619)
    const body = cargo.boxes[0]!.body
    const speeds = Float32Array.of(...body.linear, ...body.angular, .75, 0, 0, 0, .5, 0)
    hash = hashBytes(new Uint8Array(speeds.buffer), hash)
    expect(world.stateHash()).toBe(hashState([1, []], hash))
    const published = world.cargoVelocities()
    expect([...published.ids]).toEqual(ids)
    expect([...published.velocities]).toEqual([...body.linear, .75, 0, 0, ...body.linear])
    cargo.removeBox(1)
    expect([...world.cargoVelocities().ids]).toEqual([1, 3])
    expect([...published.ids]).toEqual(ids)
  } finally {
    world.dispose()
  }
})

it('merges scattered solver poses with a joined load and preserves the sensor heap and older frames', () => {
  const data = new Float32Array(26)
  let shift = 0
  const { world, cargo, ids } = line((_dt, publish) => {
    for (const row of [7, 4, 3, 0]) {
      data.set(sample(row + shift), 13)
      publish(ids[row]!, data, 13)
      data.fill(NaN)
    }
  }, 8)
  try {
    expect(cargo.joinRows([1, 2])).not.toBeNull()
    expect(world.pinBody(ids[1]!, true)).toBe(true)
    for (const i of [5, 6]) expect(world.pinBody(ids[i]!, true)).toBe(true)
    world.frame(true)
    world.step()
    const before = world.frame(true)
    expect(cargo.stepSnapshot()[7 * 2]).toBe(before.positions[3 * 2])
    const rev = cargo.changes.revision
    world.frame(true)
    expect(cargo.changes.revision).toBe(rev)
    shift = .03125
    world.step()
    const after = world.frame(true)
    for (let i = 0; i < 8; i++) {
      expect(before.positions[3*i]).toBe(i)
      expect(after.positions[3*i]).toBe(i + ([0, 3, 4, 7].includes(i) ? shift : 0))
    }
    const delta = cargo.changes.since(rev)!
    expect(Array.from(delta.rows.subarray(0, delta.length))).toEqual([0, 3, 4, 7])
    expect(cargo.rowVelocity(4)).toEqual([.75, 0, 0])
    expect(cargo.rowVelocity(8)).toEqual([0, 0, 0])
    expect(world.cargoVelocities().velocities[12]).toBe(.75)
    expect(cargo.wrapBodies()[4]!.pos[0]).toBe(4 + shift)
  } finally {
    world.dispose()
  }
})

it('returns a missing sample to Contacts with its last velocity even when the proxy was stationary', () => {
  let tick = 0
  const { world, cargo, ids } = line((_dt, publish) => {
    if (++tick <= 2) publish(ids[0]!, sample(0), 0)
  }, 1)
  try {
    world.step()
    world.step()
    expect(cargo.motion.mixed).toBe(true)
    expect(world.frame(true).positions[0]).toBe(0)
    expect(world.cargoVelocities().velocities[0]).toBe(.75)
    world.step()
    expect(cargo.motion.mixed).toBe(false)
    expect(world.frame(true).positions[0]).toBeCloseTo(.75 / 120, 4)
    expect(cargo.boxes[0]!.body.angular[1]).toBeCloseTo(.5, 2)
    expect(cargo.changes.rows.length).toBeGreaterThan(ids.length)
  } finally {
    world.dispose()
  }
})

it('merges interleaved changes in row order and skips unchanged solver poses', () => {
  let tick = 0
  const { world, cargo, ids } = line((_dt, publish) => {
    tick++
    for (const i of [50, 20]) {
      const p = sample(i + (tick >= 2 ? .125 : 0))
      if (tick === 3) p[7] = 1
      publish(ids[i]!, p, 0)
    }
  }, 80)
  try {
    for (let i = 0; i < ids.length; i++) {
      if (![10, 20, 30, 50, 60].includes(i)) world.pinBody(ids[i]!, true)
    }
    world.step()
    world.frame(true)
    expect(cargo.changes.rows.length).toBeGreaterThan(ids.length)
    const rev = cargo.changes.revision
    world.step()
    const second = world.frame(true)
    const delta = cargo.changes.since(rev)!
    expect([...delta.rows.subarray(0, delta.length)]).toEqual([10, 20, 30, 50, 60])
    expect(second.positions[3*50]).toBe(50.125)
    expect(second.positions[3*60+1]).toBeLessThan(2)
    world.step()
    cargo.stepSnapshot()
    const next = cargo.changes.since(rev + 1)!
    expect([...next.rows.subarray(0, next.length)]).toEqual([10, 30, 60])
    expect(cargo.rowVelocity(20)).toEqual([1, 0, 0])
    expect(cargo.rowsNear(50, -.1, 51, .1)).toContain(50)
  } finally {
    world.dispose()
  }
})

it('transfers to a pin, an edit and a joined load, and never reuses a removed sample', () => {
  let first = true
  const { world, cargo, ids } = line((_dt, publish) => {
    if (first) for (let i = 0; i < ids.length; i++) publish(ids[i]!, sample(i), 0)
    first = false
  }, 5)
  const point: [number,number,number] = [10, 2, 0]
  try {
    world.step()
    world.frame(true)
    expect(world.pinBody(ids[0]!, true)).toBe(true)
    expect(cargo.rowVelocity(0)).toEqual([0, 0, 0])
    cargo.placeBody(cargo.boxes[1]!.body.id, point, null)
    expect(world.frame(true).positions[3]).toBe(10)
    expect(cargo.joinRows([2, 3])).not.toBeNull()
    expect(cargo.rowVelocity(3)).toEqual([.75, 0, 0])
    cargo.removeBox(4)
    expect(cargo.motion.mixed).toBe(false)
    const next = world.spawnBoxAt(7, 2, 0, .1, .1, .1)
    expect(next).not.toBe(ids[4])
    expect(cargo.rowVelocity(4)).toEqual([0, 0, 0])
    world.step()
    expect(world.frame(true).positions[12]).toBe(7)
  } finally {
    world.dispose()
  }
})

it('rejects conflicting or invalid motion without claiming a case', () => {
  let late: PublishMotion
  const { world, cargo, ids } = line((_dt, publish) => {
    late = publish
    const p = sample(0)
    expect(() => publish(ids[1]!, p, 0)).toThrow('Cannot drive')
    expect(() => publish(-1, p, 0)).toThrow('Cannot drive')
    expect(() => publish(ids[0]!, p, 1)).toThrow('Incomplete')
    expect(() => publish(ids[0]!, new Float32Array(13), 0)).toThrow('rotation')
    expect(() => publish(ids[0]!, sample(NaN), 0)).toThrow('Nonfinite')
    expect(cargo.motion.mixed).toBe(false)
    publish(ids[0]!, p, 0)
    expect(() => publish(ids[0]!, p, 0)).toThrow('Duplicate')
  }, 2)
  try {
    world.pinBody(ids[1]!, true)
    world.step()
    expect(() => late(ids[0]!, sample(0), 0)).toThrow('Cannot drive')
  } finally {
    world.dispose()
  }
})
