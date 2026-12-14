import { describe, expect, it } from 'vitest'
import { CargoPoseChanges } from './cargoPoseChanges'

describe('cargo snapshot changes', () => {
  it('expands a rotating unit to every member and keeps row order', () => {
    const changes = new CargoPoseChanges()
    const ends = [1, 4, 5, 6]
    const poses = new Float32Array(ends.length * 7)
    const bits = new Uint32Array(poses.buffer)
    changes.update(bits, ends, true)
    expect(changes.full).toBe(true)
    changes.update(bits, ends, false)
    expect(changes.full).toBe(false)
    expect(changes.length).toBe(0)
    poses[7 + 4] = 0.5
    poses[21] = 3
    changes.update(bits, ends, false)
    expect([...changes.rows.slice(0, changes.length)]).toEqual([1, 2, 3, 5])
    expect([...changes.runs.slice(0, changes.runCount)]).toEqual([1, 3])
    changes.update(bits, ends, false)
    expect(changes.length).toBe(0)
    changes.update(bits, [1, 2, 5, 6], true)
    expect(changes.full).toBe(true)
  })

  it('keeps the entire new snapshot when movement switches to a full scan', () => {
    const changes = new CargoPoseChanges()
    const ends = Array.from({ length: 128 }, (_, i) => i + 1)
    const bits = new Uint32Array(ends.length * 7)
    changes.update(bits, ends, true)
    bits.fill(1)
    changes.update(bits, ends, false)
    expect(changes.full).toBe(true)
    changes.update(bits, ends, false)
    expect(changes.full).toBe(false)
    expect(changes.length).toBe(0)
    bits[bits.length - 1] = 2
    changes.update(bits, ends, false)
    expect(changes.length).toBe(1)
    expect(changes.rows[0]).toBe(127)
  })
})
