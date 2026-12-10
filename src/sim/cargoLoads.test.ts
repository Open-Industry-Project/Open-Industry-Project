import { describe, expect, it } from 'vitest'
import type { WrapBody } from '../core/cargoWrap'
import { CARGO_CAP_LOAD_BASE } from '../core/frame'
import type { ZoneBox } from './cargoSensing'
import { loadInZone } from './cargoLoads'
import type { LiveBox } from './worldTypes'

const zone: ZoneBox = { name: 'station', cx: 0, cy: 1, cz: 0, hx: 1, hy: 1, hz: 1, cos: 1, sin: 0 }
const body = (y: number, half: [number, number, number]): WrapBody => ({ pos: [0, y, 0], quat: [0, 0, 0, 1], half })
const box = (caps: number): LiveBox => ({ caps }) as LiveBox

describe('the load in a zone', () => {
  it('is a lone body with its own box to dress, when that body is not a pallet', () => {
    // a load that arrives as one body (a shrink-wrapped stack modelled as a box): it is the load
    const load = loadInZone(zone, [body(0.8, [0.6, 0.8, 0.4])], [box(0)])
    expect(load!.rows).toEqual([0])
    expect(load!.box!.min[1]).toBeCloseTo(-0.8, 6)
    expect(load!.box!.max[1]).toBeGreaterThan(0.8)
    expect(load!.box!.max[0]).toBeGreaterThan(0.6)
  })

  it('leaves a bare pallet undressed', () => {
    const load = loadInZone(zone, [body(0.07, [0.6, 0.07, 0.5])], [box(CARGO_CAP_LOAD_BASE)])
    expect(load!.rows).toEqual([0])
    expect(load!.box).toBeNull()
  })

  it('wraps a pallet and what stands on it', () => {
    const load = loadInZone(zone, [body(0.07, [0.6, 0.07, 0.5]), body(0.34, [0.3, 0.2, 0.2])], [box(CARGO_CAP_LOAD_BASE), box(0)])
    expect(load!.rows).toEqual([0, 1])
    expect(load!.box).not.toBeNull()
  })
})
