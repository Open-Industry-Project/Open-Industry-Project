import { describe, expect, it } from 'vitest'
import type { WrapBody } from '../core/cargoWrap'
import { CARGO_CAP_LOAD_BASE } from '../core/frame'
import { loadInZone } from './cargoLoads'
import type { LiveBox } from './worldTypes'

const body = (y: number, half: [number, number, number]): WrapBody => ({ pos: [0, y, 0], quat: [0, 0, 0, 1], half })

function loadAt(rows: number[], bodies: WrapBody[], pallet = -1) {
  const snap = new Float32Array(bodies.flatMap((b) => [...b.pos, ...b.quat]))
  const boxes = bodies.map(({ half: [hx, hy, hz] }, i) => ({ hx, hy, hz, caps: i === pallet ? CARGO_CAP_LOAD_BASE : 0 }) as LiveBox)
  return loadInZone(rows, snap, boxes)
}

describe('the load in a zone', () => {
  it('is a lone body with its own box to dress, when that body is not a pallet', () => {
    // a load that arrives as one body (a shrink-wrapped stack modelled as a box): it is the load
    const load = loadAt([0], [body(0.8, [0.6, 0.8, 0.4])])
    expect(load!.rows).toEqual([0])
    expect(load!.box!.min[1]).toBeCloseTo(-0.8, 6)
    expect(load!.box!.max[1]).toBeGreaterThan(0.8)
    expect(load!.box!.max[0]).toBeGreaterThan(0.6)
  })

  it('leaves a bare pallet undressed', () => {
    const load = loadAt([0], [body(0.07, [0.6, 0.07, 0.5])], 0)
    expect(load!.rows).toEqual([0])
    expect(load!.box).toBeNull()
  })

  it('wraps a pallet and what stands on it', () => {
    const load = loadAt([0, 1], [body(0.07, [0.6, 0.07, 0.5]), body(0.34, [0.3, 0.2, 0.2])], 0)
    expect(load!.rows).toEqual([0, 1])
    expect(load!.box).not.toBeNull()
  })

  it('keeps pieces outside the zone on a tilted pallet and skips adjacent cargo', () => {
    const pallet = body(1, [0.6, 0.07, 0.5])
    const piece = body(1, [0.3, 0.2, 0.2])
    pallet.quat = piece.quat = [0, 0, Math.SQRT1_2, Math.SQRT1_2]
    piece.pos[0] = -0.27
    const other = body(1, [0.3, 0.2, 0.2])
    other.pos = [-0.27, 1, 2]
    expect(loadAt([2], [other, piece, pallet], 2)?.rows).toEqual([2, 1])
    expect(loadAt([], [other, piece, pallet], 2)).toBeNull()
  })
})
