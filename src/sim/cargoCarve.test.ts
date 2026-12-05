// ctx.cut end to end below the physics: CargoCuts turns a tool tip on a rig link into body-local segments, and
// CarveField (core/carve.ts) replays them as the view does.
import { afterEach, describe, expect, it } from 'vitest'
import { CUT_STRIDE, CarveField, carveStockOf, emptyCarveRect } from '../core/carve'
import type { CargoShapeRef } from '../core/frame'
import type { PartPackage, RigGeometry } from '../core/parts/partPackage'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { Quat, Vec3 } from '../core/rig/rigPose'
import { CargoCuts } from './cargoCarve'
import { FrameWireDecoder, FrameWireEncoder } from './frameWire'
import type { BehaviorRecord, LiveBox, RigInstance } from './worldTypes'

const W = 0.15
const H = 0.05
const stockPkg = {
  id: 'test.stock',
  name: 'Stock',
  geometry: { kind: 'rig', links: [{ name: 'body', shape: { kind: 'box', size: [W, H, W] }, offset: [0, 0, 0] }], joints: [] },
  cargo: { carve: {} },
  params: {},
} as unknown as PartPackage
const ref: CargoShapeRef = { packageId: 'test.stock', params: {} }
const toolGeo = { kind: 'rig', links: [{ name: 'spindle', shape: { kind: 'box', size: [0.01, 0.01, 0.01] }, offset: [0, 0, 0] }], joints: [] } as unknown as RigGeometry

/** a part with one tool link, posed by hand, and one carvable body */
function rigWithTool(): { b: BehaviorRecord; rig: RigInstance; setTip: (p: Vec3) => void } {
  const b = {} as BehaviorRecord
  const poseBuf = new Float32Array(7)
  poseBuf[6] = 1
  const rig = { rec: b, geo: toolGeo, poseBuf } as unknown as RigInstance
  return { b, rig, setTip: (p) => poseBuf.set(p, 0) }
}
const box = { id: 7, shapeKey: 'k' } as LiveBox
const refs = new Map([['k', ref]])
const yaw = (a: number): Quat => [0, Math.sin(a / 2), 0, Math.cos(a / 2)]

function replay(segs: readonly number[]): CarveField {
  const f = new CarveField(carveStockOf(ref)!)
  f.stampLog(segs, 0, segs.length / CUT_STRIDE, emptyCarveRect())
  return f
}
/** the height of the cell under body-local plan point (x, z), above the stock's bottom */
const heightAt = (f: CarveField, x: number, z: number): number => f.h[Math.floor((z - f.z0) / f.cz) * f.nx + Math.floor((x - f.x0) / f.cx)]!

describe('ctx.cut', () => {
  afterEach(() => clearPackages())

  it('a stamp lowers the cells inside the tool and leaves the rest', () => {
    registerPackage(stockPkg)
    const stock = carveStockOf(ref)!
    expect(stock.cell).toBe(0.0015)
    const f = new CarveField(stock)
    expect(f.nx).toBe(100)
    const rect = emptyCarveRect()
    // a 5 mm tool standing 20 mm below the top (the body's origin is its centre: top at +0.025)
    expect(f.stamp([0, 0.005, 0, 0, 0.005, 0, 0.005], 0, rect)).toBe(true)
    expect(heightAt(f, 0, 0)).toBeCloseTo(0.03, 6)
    expect(heightAt(f, 0.004, 0)).toBeCloseTo(0.03, 6)
    expect(heightAt(f, 0.007, 0)).toBeCloseTo(H, 6)
    expect(rect[2]! - rect[0]!).toBeLessThanOrEqual(8)
    // a higher pass over the same spot changes nothing
    expect(f.stamp([0, 0.02, 0, 0, 0.02, 0, 0.005], 0, emptyCarveRect())).toBe(false)
  })

  it('a tip at or below the bottom cuts through', () => {
    registerPackage(stockPkg)
    const f = replay([0.05, -0.03, 0.05, 0.05, -0.03, 0.05, 0.004])
    expect(heightAt(f, 0.05, 0.05)).toBe(0)
    expect(heightAt(f, 0, 0)).toBeCloseTo(H, 6)
  })

  it('sweeps from the last tick so a fast move leaves no gaps, and only on carvable bodies it reaches', () => {
    registerPackage(stockPkg)
    const cuts = new CargoCuts()
    const { b, rig, setTip } = rigWithTool()
    const body = { pos: [1, 0.5, 0] as Vec3, quat: yaw(0), half: [W / 2, H / 2, W / 2] as Vec3 }
    // two ticks 60 mm apart, 10 mm below the top
    setTip([1 - 0.03, 0.515, 0])
    cuts.cut(b, { link: 'spindle', tip: [0, 0, 0], radius: 0.003, site: 0 }, 10, [rig], [box], [body], refs)
    setTip([1 + 0.03, 0.515, 0])
    cuts.cut(b, { link: 'spindle', tip: [0, 0, 0], radius: 0.003, site: 0 }, 11, [rig], [box], [body], refs)
    const log = cuts.logOf(7)!
    expect(log.segs.length).toBe(2 * CUT_STRIDE)
    const f = replay(log.segs)
    for (let x = -0.03; x <= 0.03; x += 0.001) expect(heightAt(f, x, 0)).toBeCloseTo(0.04, 5)
    // a tool far from the body logs nothing (ticks later, so it does not sweep from the last tip)
    setTip([3, 0.515, 0])
    cuts.cut(b, { link: 'spindle', tip: [0, 0, 0], radius: 0.003, site: 0 }, 15, [rig], [box], [body], refs)
    expect(cuts.logOf(7)!.segs.length).toBe(2 * CUT_STRIDE)
    // a skipped tick starts a fresh path instead of sweeping across it
    setTip([1, 0.515, 0.05])
    cuts.cut(b, { link: 'spindle', tip: [0, 0, 0], radius: 0.003, site: 0 }, 20, [rig], [box], [body], refs)
    const s = cuts.logOf(7)!.segs
    expect(s.slice(s.length - CUT_STRIDE)).toEqual([expect.closeTo(0, 6), expect.closeTo(0.015, 6), expect.closeTo(0.05, 6), expect.closeTo(0, 6), expect.closeTo(0.015, 6), expect.closeTo(0.05, 6), 0.003])
  })

  it('keeps the cuts in the body frame when the body moves on', () => {
    registerPackage(stockPkg)
    const cuts = new CargoCuts()
    const { b, rig, setTip } = rigWithTool()
    // turned a quarter round: a world +x pass is a body-local z pass
    const body = { pos: [0, 0.5, 0] as Vec3, quat: yaw(Math.PI / 2), half: [W / 2, H / 2, W / 2] as Vec3 }
    setTip([0.02, 0.5, 0])
    cuts.cut(b, { link: 'spindle', tip: [0, 0, 0], radius: 0.004, site: 0 }, 1, [rig], [box], [body], refs)
    const before = [...cuts.logOf(7)!.segs]
    const f = replay(before)
    // world (0.02, 0) is body-local (0, 0.02) under that turn
    expect(heightAt(f, 0, 0.02)).toBeCloseTo(H / 2, 5)
    expect(heightAt(f, 0.02, 0)).toBeCloseTo(H, 5)
    // the body leaves on a robot: the log is unchanged, and replaying it anywhere draws the same cut
    body.pos = [5, 1, 2]
    body.quat = yaw(1.1)
    expect(cuts.logOf(7)!.segs).toEqual(before)
    expect(replay(cuts.logOf(7)!.segs).h).toEqual(f.h)
    // gone with its body
    cuts.forget(7)
    expect(cuts.logOf(7)).toBeUndefined()
  })

  it('crosses to the client as the segments it has not had, and drops a log that is gone', () => {
    const enc = new FrameWireEncoder()
    const dec = new FrameWireDecoder()
    const live = { body: 7, log: 1, segs: [0, 0, 0, 0, 0, 0, 0.003] }
    const pass = (cuts?: { body: number; log: number; segs: number[] }[]) => {
      const msg = enc.encode([], undefined, undefined, undefined, cuts)
      dec.accept(msg)
      return msg
    }
    pass([live])
    expect(dec.cuts?.[0]?.segs).toEqual(live.segs)
    expect(pass([live]).cutsKept).toBe(true)
    live.segs.push(1, 1, 1, 2, 2, 2, 0.003)
    const msg = pass([live])
    expect(msg.cutsPatch?.add?.[0]?.[2]).toBe(CUT_STRIDE)
    expect(msg.cutsPatch?.add?.[0]?.[3]).toHaveLength(CUT_STRIDE)
    expect(dec.cuts?.[0]?.segs).toEqual(live.segs)
    pass(undefined)
    expect(dec.cuts).toBeUndefined()
  })

  it('is no stock without cargo.carve', () => {
    registerPackage({ ...stockPkg, id: 'test.plain', cargo: {} } as PartPackage)
    expect(carveStockOf({ packageId: 'test.plain', params: {} })).toBeNull()
  })
})
