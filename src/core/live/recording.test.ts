import { describe, expect, it } from 'vitest'
import { LiveFrameDecoder } from './liveFrameWire'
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
