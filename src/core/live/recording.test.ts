import { describe, expect, it } from 'vitest'
import { LiveFrameDecoder } from './liveFrameWire'
import { PARCEL_VERTICES } from '../parcelMesh'
import { Recording, RecordingEncoder } from './recording'

function record(times: number[], budget?: number, gapAt?: number) {
  const h = new Recording(budget)
  const encoder = new RecordingEncoder()
  for (const time of times) {
    const frame = {
      count: 1, ids: Uint32Array.of(7), positions: Float32Array.of(time, 0, 0),
      quats: Float32Array.of(0, 0, 0, 1), halfExtents: Float32Array.of(1, 1, 1),
      colors: Float32Array.of(1, 1, 1), kinds: Uint8Array.of(0), partIds: [null],
      tags: { sensor: { detected: time > 1 } }, simTime: time,
    }
    const packet = encoder.encode(frame, { speed: time }, time === gapAt, h.budget)
    if (!h.accept(packet)) break
  }
  return h
}

describe('rolling history', () => {
  it('interpolates signed travel and distance across a missed belt reversal', () => {
    const base = record([0]).sample(0)!.frame
    const history = new Recording()
    const encoder = new RecordingEncoder()
    // Between these samples the belt ran backwards from 1.125 to 1.5 s.
    for (const simTime of [1, 2]) {
      const belt = simTime === 1 ? { time: 0, travel: 0, distance: 0, reverse: false }
        : { time: 1.5, travel: .75, distance: 1.5, reverse: false }
      const frame = { ...base, simTime, conveyorSpeeds: { belt: 1 }, conveyorMotion: { belt } }
      expect(history.accept(encoder.encode(frame, null, false, history.budget))).toBe(true)
    }
    for (const time of [1.25, 2, 1.5, 1, 1.75, 1.25]) {
      const sample = history.sample(time)!.frame
      const { travel, distance, time: start } = sample.conveyorMotion!.belt!
      expect(distance + time - start).toBe(time)
      expect(travel + time - start).toBe(time < 1.5 ? 1 - (time - 1) * .5 : time - .75)
    }
  })

  it('keeps small robot movements through seeking and mid-segment clip export', () => {
    const base = record([0]).sample(0)!.frame
    const history = new Recording()
    const encoder = new RecordingEncoder()
    const pose = (t: number) => ({ turn: 110 * Math.PI / 180, tilt: -0.0000031 * t })
    for (const simTime of [0, 1, 2, 5, 6]) {
      const frame = { ...base, simTime, joints: { arm: pose(simTime) } }
      expect(history.accept(encoder.encode(frame, null, false, history.budget))).toBe(true)
    }
    const check = (arm: Record<string, number>, time: number) => {
      expect(arm.turn).toBeCloseTo(pose(time).turn, 7)
      expect(arm.tilt).toBeCloseTo(pose(time).tilt, 7)
    }
    for (const time of [1.5, 6, 0, 3.5, 1]) check(history.sample(time)!.frame.joints!.arm!, time)
    const clip = history.clip(1, 6)
    expect(clip.times).toEqual([1, 2, 5, 6])
    const decoder = new LiveFrameDecoder()
    for (const [i, packet] of clip.packets.entries()) {
      expect(decoder.apply(packet)).toBe('applied')
      check(decoder.frame().joints!.arm!, clip.times[i]!)
    }
  })

  it('retains mobile base and link poses when an exported clip starts between snapshots', () => {
    const base = record([0]).sample(0)!.frame
    const history = new Recording()
    const encoder = new RecordingEncoder()
    const x = -.671980207, yaw = -Math.PI / 40
    for (const simTime of [0, 1, 2]) {
      const pos: [number, number, number] = [x * simTime, 0, -5.651980207]
      const basePoses = { truck: { pos, yaw: yaw * simTime } }
      const subPoses = { truck: { forks: { position: pos } } }
      const frame = { ...base, simTime, basePoses, subPoses }
      expect(history.accept(encoder.encode(frame, null, false, history.budget))).toBe(true)
    }
    const moving = history.sample(1.5)!.frame.basePoses!.truck!
    expect(moving.pos[0]).toBeCloseTo(1.5 * x, 7)
    expect(moving.yaw).toBeCloseTo(1.5 * yaw, 7)
    const decoder = new LiveFrameDecoder()
    for (const [i, packet] of history.clip(1, 2).packets.entries()) {
      expect(decoder.apply(packet)).toBe('applied')
      const frame = decoder.frame()
      expect(frame.basePoses!.truck!.pos[0]).toBeCloseTo(x * (i + 1), 7)
      expect(frame.basePoses!.truck!.yaw).toBeCloseTo(yaw * (i + 1), 7)
      expect(frame.subPoses!.truck!.forks!.position![0]).toBeCloseTo(x * (i + 1), 7)
    }
  })

  it('seeks, interpolates and clips parcel meshes across a keyframe and removal', () => {
    const base = record([0]).sample(0)!.frame
    const history = new Recording()
    const encoder = new RecordingEncoder()
    for (const simTime of [0, 1, 5, 6]) {
      const deformations = simTime < 6 ? [{ id: 7, positions: new Float32Array(3 * PARCEL_VERTICES).fill(simTime) }] : undefined
      const frame = { ...base, simTime, deformations }
      const packet = encoder.encode(frame, null, false, history.budget, simTime ? new Uint32Array() : undefined)
      expect(history.accept(packet)).toBe(true)
    }
    for (const time of [3, 6, 1, 0, 5.5, 4, 5]) {
      const mesh = history.sample(time)!.frame.deformations?.[0]
      expect(mesh?.positions[1]).toBe(time === 6 ? undefined : Math.min(time, 5))
    }
    const d = new LiveFrameDecoder()
    for (const [i, packet] of history.clip(1, 6).packets.entries()) {
      expect(d.apply(packet)).toBe('applied')
      expect(d.frame().deformations?.[0]?.positions[1]).toBe([1, 5, undefined][i])
    }
  })

  it('keeps skipped changes when advancing from an interpolated or exact sample', () => {
    const h = record([0, 1, 2, 3, 4, 5], undefined, 3)
    for (const t of [0.5, 3, 1, 3.5, 4.5, 5]) {
      const sample = h.sample(t)!
      expect(sample.frame.positions[0]).toBeCloseTo(t)
      expect(sample.watch.speed).toBe(Math.floor(t))
      expect(sample.frame.tags?.sensor?.detected).toBe(t >= 2)
      expect(sample.gap).toBe(t === 3)
    }
  })

  it('interpolates poses across snapshots and holds sampled values until their timestamp', () => {
    const h = record([0, 1, 2, 5, 6])
    for (const t of [0.5, 1, 1.2, 4, 5.5, 0, 6, 1.5]) {
      expect(h.sample(t)?.frame.positions[0]).toBeCloseTo(t)
    }
    expect(h.sample(1.5)?.watch.speed).toBe(1)
    expect(h.sample(1.5)?.frame.tags?.sensor?.detected).toBe(false)
    expect(h.adjacent(5, -1)).toBe(2)
    expect(h.adjacent(2, 1)).toBe(5)
    expect(h.sample(7)).toBeNull()
  })

  it('marks missing intervals and exports a self-contained mid-segment clip', () => {
    const h = record([0, 1, 2, 5, 6], undefined, 5)
    expect(h.sample(3)?.gap).toBe(true)
    expect(h.sample(3)?.frame.positions[0]).toBe(2)
    const clip = h.clip(0.9, 5)
    expect(clip.times).toEqual([1, 2, 5])
    expect(clip.gaps).toEqual([5])
    const d = new LiveFrameDecoder()
    for (const [i, packet] of clip.packets.entries()) {
      d.apply(packet)
      expect(d.position(7)?.[0]).toBeCloseTo(clip.times[i]!)
      expect(d.watch().speed).toBe(clip.times[i])
      expect(d.tag('sensor', 'detected')).toBe(i > 0)
    }
    expect([...h.range(2, 5)].map(p => p.time)).toEqual([2, 5])
  })

  it('evicts complete segments by time and bytes and refuses oversized snapshots', () => {
    const h = record([0, 1, 5, 600, 601])
    expect(h.start).toBe(5)
    const small = record(Array.from({ length: 60 }, (_, i) => i / 20), 1200)
    expect(small.bytes).toBeLessThanOrEqual(1200)
    expect(small.start).toBeGreaterThan(0)
    expect(small.sample(small.start)?.frame.positions[0]).toBeCloseTo(small.start)
    expect(record([0], 1).count).toBe(0)
    small.clear()
    expect(small.sample(0)).toBeNull()
    expect(small.bytes).toBe(0)
  })
})
