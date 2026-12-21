import { describe, expect, it } from 'vitest'
import type { WrapBody } from '../core/cargoWrap'
import { CARGO_CAP_LOAD_BASE } from '../core/frame'
import { CargoActivity } from './cargoActivity'
import { LoadFitCache, loadInZone } from './cargoLoads'
import type { LiveBox } from './worldTypes'

const body = (y: number, half: [number, number, number]): WrapBody => ({ pos: [0, y, 0], quat: [0, 0, 0, 1], half })

function loadAt(rows: number[], bodies: WrapBody[], pallet = -1) {
  const snap = new Float32Array(bodies.flatMap((b) => [...b.pos, ...b.quat]))
  const boxes = bodies.map(({ half: [hx, hy, hz] }, i) => ({ hx, hy, hz, caps: i === pallet ? CARGO_CAP_LOAD_BASE : 0 }) as LiveBox)
  return loadInZone(rows, snap, boxes)
}

describe('the load in a zone', () => {
  it('reuses a stationary fit until a pose, candidate row or cargo revision changes', () => {
    const cache = new LoadFitCache()
    const nearby = [0, 1]
    const grid = { listRev: 1, rowsNear: () => nearby }
    const boxes = [0, 1, 2].map((i) => ({ hx: 0.5, hy: 0.1, hz: 0.3, caps: i ? 0 : CARGO_CAP_LOAD_BASE }) as LiveBox)
    const snap = new Float32Array([0, 0.2, 0.2].flatMap((y) => [0, y, 0, 0, 0, 0, 1]))
    const fit = () => loadInZone([0], snap, boxes, grid, cache)!
    const first = fit()
    expect(fit()).toBe(first)
    snap[8] = 1
    expect(fit().box).toBeNull()
    nearby[1] = 2
    const next = fit()
    expect(next.rows).toEqual([0, 2])
    snap[18] = snap[20] = Math.SQRT1_2
    expect(fit().box).not.toEqual(next.box)
    boxes[2]!.hy = 0.01
    grid.listRev++
    expect(fit().box).toBeNull()
  })

  it('finds a leaning stack beyond the pallet footprint and falls back for a sideways pallet', () => {
    const boxes = Array.from({ length: 6 }, (_, i) => ({ hx: 0.2, hy: 0.3, hz: 0.2, caps: i ? 0 : CARGO_CAP_LOAD_BASE }) as LiveBox)
    for (const angle of [Math.PI / 4, Math.PI / 2]) {
      const snap = new Float32Array(boxes.flatMap((_, i) => [
        -0.6 * i * Math.sin(angle), 0.6 * i * Math.cos(angle), 0, 0, 0, Math.sin(angle / 2), Math.cos(angle / 2),
      ]))
      let queried = false
      const grid = {
        listRev: 1,
        rowsNear: (x0: number) => {
          queried = true
          return boxes.flatMap((_, i) => snap[7 * i]! >= x0 ? [i] : [])
        },
      }
      const load = loadInZone([0], snap, boxes, grid)
      expect(load).toEqual(loadInZone([0], snap, boxes))
      expect(load?.rows).toHaveLength(6)
      expect(queried).toBe(angle === Math.PI / 4)
    }
  })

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

describe('CargoActivity', () => {
  it('shares one sleep sample and one deck start per physical load', () => {
    const activity = new CargoActivity()
    let awake = false, reads = 0, wakes = 0, resets = 0
    const b = { get active() { reads++; return awake }, id: 7 }
    const a = { key: 7, body: b } as unknown as LiveBox
    const c = { ...a, id: 2 }
    const api = { wake() { if (awake) resets++; else { awake = true; wakes++ } } }
    activity.begin()
    expect(activity.active(a)).toBe(false)
    expect(activity.active(c)).toBe(false)
    activity.startDeck(a, api)
    activity.startDeck(c, api)
    expect([reads, wakes, resets]).toEqual([1, 1, 0])
    expect(activity.active(c)).toBe(true)
    activity.begin()
    activity.startDeck(c, api)
    activity.startDeck(a, api)
    expect([wakes, resets, activity.deckWakes, activity.deckResets]).toEqual([1, 1, 0, 1])
    awake = false
    activity.invalidate()
    expect(activity.active(a)).toBe(false)
  })
})
