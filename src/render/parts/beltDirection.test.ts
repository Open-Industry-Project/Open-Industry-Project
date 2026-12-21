import { afterEach, describe, expect, it, vi } from 'vitest'
import { PoseStream } from '../../core/cargoChanges'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import type { SdkPart } from '../../core/types'
import { pair, type Surface } from '../scene/surface'
import { examplePart } from './examplePart'
import { cargoFrame, fabricPhase, partOf, recordPort, testFactory } from '../scene/fixture'

// Mirror both the pattern and the offset on reversal. A chevron should
// point the way the next box will go, including on a reverse snap.
const register = (id: string): void => {
  const { head, geometry, materials, assets, behavior } = examplePart(id)
  const { def } = instantiatePartScript(behavior)
  registerPackage({ format: PACKAGE_FORMAT, ...head, params: def?.params ?? {}, behavior, geometry, materials, assets } as PartPackage)
}

function visual(id: string, params: Record<string, unknown>) {
  register(id)
  const f = testFactory()
  f.sync(partOf(id, { beltTexture: 'alternate', ...params } as SdkPart['params']))
  const fabric = f.machine().slots.filter(m => !!m.piece.fabric)
  expect(fabric.length).toBeGreaterThan(0)
  const drive = (speed: number) => f.advance(0.01, { conveyorSpeeds: { a: speed } })
  return { ...f, fabric, drive }
}

function expectOffset(surface: Surface, time: number, x: number, y = 0) {
  const delta = fabricPhase(surface, time) - x
  expect(Math.abs(delta - Math.round(delta))).toBeLessThan(0.0004)
  expect(surface.light >>> 16).toBe(pair(0, y) >>> 16)
}

afterEach(() => clearPackages())

it('scrolls the chain at the reported speed when the deck redirects cargo sideways', () => {
  const id = 'oip.chain-transfer'
  register(id)
  const f = testFactory()
  f.sync(partOf(id, { raised: true, speed: 2, fpmUnits: false }))
  const chain = f.machine().slots.find(m => m.piece.scroll)!.slot
  const show = (speed: number, through: number) => {
    f.advance(1 / 64, {
      conveyorSpeeds: { a: through },
      conveyorMotion: { a: { time: 0, travel: 0, distance: 0, reverse: false } },
      values: { a: { speed } },
    })
    expect(f.machine().speed).toBe(through)
    return fabricPhase(chain.surface, f.factory.frame!.simTime)
  }
  // A 16-link metre advances a quarter tile per sample at 1 m/s.
  expect(show(1, 0)).toBeCloseTo(-.25)
  expect(show(0, 0)).toBeCloseTo(-.25)
  expect(show(1, 1)).toBeCloseTo(-.5)
  expect(show(-1, 0)).toBeCloseTo(-.25)
  f.dispose()
})

describe('belt arrows point where the belt runs', () => {
  it('mirrors a curve on reverse or negative speed and cancels two reversals', () => {
    for (const speed of [1,-1]) for (const reverse of [false,true]) {
      const f = visual('oip.curved-conveyor', { speed, fpmUnits: false, reverse })
      const sign = reverse ? -speed : speed
      expect(f.fabric[0]!.slot.surface.lightMap).toBe(pair(sign, 1))
      f.dispose()
    }
  })

  it('uses reverse alone for a stopped curve with a bound speed tag', () => {
    const f = visual('oip.curved-conveyor', { fpmUnits: true, speedFpm: -394, speed: -2, reverse: true, speedFpmTag: 'L2_TranSpd' })
    expect(f.fabric[0]!.slot.surface.lightMap).toBe(pair(-1, 1))
    f.dispose()
  })

  it('converts angular velocity to travel along the centre of a reversing curve', () => {
    const f = visual('oip.curved-conveyor', { speed: 1, fpmUnits: false, reverse: true, innerRadius: 1, width: 1 })
    const { slot } = f.fabric[0]!
    f.drive(-1)
    expect(slot.surface.lightMap).toBe(pair(-1, 1))
    expect(slot.surface.uvRate).toBe(-1.5)
    expectOffset(slot.surface, 0.01, -0.015)
    f.drive(1)
    expect(slot.surface.lightMap).toBe(pair(1, 1))
    expectOffset(slot.surface, 0.02, -0.03)
    f.dispose()
  })

  it('wakes a GPU strip on clock wrap and returns an unpackable speed to CPU updates', () => {
    const f = visual('oip.belt-conveyor', { speed: 1, fpmUnits: false })
    const stream = new PoseStream()
    const send = (simTime: number, command: typeof running, change = false) => {
      const frame = { ...cargoFrame(0), simTime, ...command }
      stream.publish(frame, undefined, change ? { conveyorMotion: { set: command.conveyorMotion } } : {})
      f.factory.apply(frame)
    }
    const running = {
      conveyorMotion: { a: { time: .2, travel: .05, distance: .05, reverse: false } },
      conveyorSpeeds: { a: .85 },
    }
    send(1, running)
    const tick = vi.spyOn(f.machine(), 'tick')
    send(15.9, running)
    expect(tick).not.toHaveBeenCalled()
    send(16.1, running)
    expect(tick).toHaveBeenCalledTimes(1)
    for (const { piece, slot } of f.fabric) {
      const [, x = 0, , y = 0] = piece.fabric!
      expectOffset(slot.surface, 16.1, x - .05 - 15.9 * .85, y)
    }
    const slow = {
      conveyorMotion: { a: { time: 16.1, travel: 13.565, distance: 13.565, reverse: false } },
      conveyorSpeeds: { a: .00001 },
    }
    send(16.2, slow, true)
    tick.mockClear()
    send(16.3, slow)
    expect(tick).toHaveBeenCalledTimes(1)
    f.dispose()
  })

  it('renders the same start, stop, reverse and rewind with sparse frames', () => {
    const f = visual('oip.belt-conveyor', { speed: 1, fpmUnits: false })
    const first = { time: .2, travel: .05, distance: .05, reverse: false }
    const moving = { conveyorSpeeds: { a: .85 }, conveyorMotion: { a: first } }
    const show = (seconds: number, command = moving) => {
      f.advance(seconds - (f.factory.frame?.simTime ?? 0), command)
      const edge = command.conveyorMotion.a
      const sign = edge.reverse ? -1 : 1
      const distance = edge.distance + (seconds - edge.time) * Math.abs(command.conveyorSpeeds.a)
      return f.fabric.map(({ piece, slot }) => {
        const [u = 1, x = 0, v = 1, y = 0] = piece.fabric!
        expect(slot.surface.lightMap).toBe(pair(sign * u, v))
        expectOffset(slot.surface, seconds, sign * x - distance, y)
        return slot.surface.light
      })
    }
    show(.25)
    const at3 = show(3)
    const at17 = show(17)
    f.factory.stop()
    expect(show(17)).toEqual(at17)
    expect(show(3)).toEqual(at3)
    // A reverse interval between deliveries ended before the next sample.
    const stop = { time: 4, travel: 1.68, distance: 3.18, reverse: true }
    show(5, { conveyorSpeeds: { a: 0 }, conveyorMotion: { a: stop } })
    expect(show(3)).toEqual(at3)
    f.dispose()
  })

  it('shows the current belt phase immediately when revealed while paused', () => {
    const f = visual('oip.belt-conveyor', { speed: 1, fpmUnits: false })
    const part = f.machine().part
    f.advance(.25, { conveyorSpeeds: { a: 1 },
      conveyorMotion: { a: { time: 0, travel: 0, distance: 0, reverse: false } } })
    f.sync({ ...part, visible: false })
    f.advance(16.5, { conveyorSpeeds: { a: -.5 },
      conveyorMotion: { a: { time: 1, travel: 1, distance: 1, reverse: true } } })
    f.sync(part)
    const fabric = f.machine().slots.filter(m => !!m.piece.fabric)
    expect(fabric.length).toBeGreaterThan(0)
    for (const { piece, slot } of fabric) {
      const [u = 1, x = 0, v = 1, y = 0] = piece.fabric!
      expect(slot.surface.lightMap).toBe(pair(-u, v))
      expectOffset(slot.surface, 16.75, -x - 8.875, y)
    }
    f.dispose()
  })

  it('keeps a constant drive on the GPU and rebases at time wraps, speed changes and reset', () => {
    const f = visual('oip.belt-conveyor', { speed: 1, fpmUnits: false })
    const { events, port } = recordPort()
    let distance = 0, sign = 1
    const step = (dt: number, speed: number) => {
      f.advance(dt, { conveyorSpeeds: { a: speed } })
      f.table.flush(port)
      distance += Math.abs(speed) * dt
      sign = Math.sign(speed) || sign
      for (const { piece, slot } of f.fabric) {
        const [u = 1, x = 0, v = 1, y = 0] = piece.fabric!
        expect(slot.surface.lightMap).toBe(pair(sign * u, v))
        expectOffset(slot.surface, f.factory.frame!.simTime, sign * x - distance, y)
      }
    }
    step(0.01, 1.12345)
    events.length = 0
    for (let i = 0; i < 100; i++) step(0.15, 1.12345)
    expect(events).toEqual([])
    step(1, 1.12345)
    step(0.1, -1.25)
    step(0.5, 0)
    step(63, 0)
    step(0.01, 131)
    step(0.01, 131)
    step(64, 0.00001)
    step(128, 0.00001)
    f.factory.stop()
    expect(f.fabric.every(m => m.slot.surface.uvRate === 0)).toBe(true)
    f.dispose()
  })

  it.each(['oip.belt-conveyor', 'oip.spur-conveyor'])('%s mirrors each strip and its scroll rate together', id => {
    const f = visual(id, { speed: -1, fpmUnits: false })
    const verify = (sign: number, travel: number) => {
      for (const { slot, piece } of f.fabric) {
        const [u = 1, x = 0, v = 1, y = 0] = piece.fabric!
        expect(slot.surface.lightMap).toBe(pair(sign * u, v))
        expectOffset(slot.surface, f.factory.frame?.simTime ?? 0, sign * x - travel, y)
      }
    }
    expect(f.fabric.some(m => m.piece.fabric!.length >= 2)).toBe(true)
    verify(-1, 0)
    f.drive(-1)
    verify(-1, 0.01)
    f.drive(1)
    verify(1, 0.02)
    f.dispose()
  })
})
