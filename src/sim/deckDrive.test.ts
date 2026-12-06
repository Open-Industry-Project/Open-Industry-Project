import { describe, expect, it } from 'vitest'
import type { ConveyorEntry } from '../core/geometry/collisionShapes'
import { driveDeckEntries } from './deckDrive'
import type { BehaviorOutput } from './embeddedBehavior'
import type { BehaviorRecord } from './worldTypes'

// a yaw-only body, as a conveying deck is
const yawBody = (yaw: number): unknown => {
  const q = { GetX: () => 0, GetY: () => Math.sin(yaw / 2), GetZ: () => 0, GetW: () => Math.cos(yaw / 2) }
  return { GetRotation: () => q }
}

function drive(entries: ConveyorEntry[], deckSpeed: number, yaw = 0): void {
  const b = {
    conveyorEntries: entries,
    deckBodies: entries.map(() => yawBody(yaw)),
    fwd: [Math.cos(yaw), 0, -Math.sin(yaw)],
  } as unknown as BehaviorRecord
  driveDeckEntries(b, { deckSpeed } as unknown as BehaviorOutput, undefined)
}

describe('driveDeckEntries: a swept deck commands a belt speed', () => {
  it("a curved row's turn rate comes from the speed, so the part computes no rotation", () => {
    // 0.8 m radius, 1 m of rise a turn: the host's own figure for rad/s per m/s (sweepRowDrive)
    const per = 1 / Math.hypot(1, 1 / (Math.PI * 2 * 0.8)) / 0.8
    const e: ConveyorEntry = { kind: 'arc', cx: 2, cz: -3, omega: 0, rise: 1 / (Math.PI * 2), omegaPerSpeed: per }
    drive([e], 1.5)
    expect(e.kind).toBe('arc')
    if (e.kind !== 'arc') throw new Error('arc')
    expect(e.omega).toBeCloseTo(per * 1.5, 12)
    expect([e.cx, e.cz]).toEqual([2, -3]) // the centre of turn is the deck's geometry, not the command
    drive([e], -1.5)
    expect(e.omega).toBeCloseTo(-per * 1.5, 12)
  })

  it("a straight row runs its own way, not the part's forward, and carries its climb", () => {
    // a ramp running local -Z at a 0.25 grade, on a part yawed a quarter turn: local -Z is world -X
    const k = 1 / Math.hypot(1, 0.25)
    const e: ConveyorEntry = { kind: 'linear', vx: 0, vy: 0, vz: 0, dir: { x: 0, y: 0.25 * k, z: -k } }
    drive([e], 2, Math.PI / 2)
    expect(e.kind).toBe('linear')
    if (e.kind !== 'linear') throw new Error('linear')
    expect(e.vx).toBeCloseTo(-2 * k, 12)
    expect(e.vz).toBeCloseTo(0, 12)
    expect(e.vy).toBeCloseTo(2 * 0.25 * k, 12) // up the slope, the climb unrotated by a yaw
    expect(Math.hypot(e.vx, e.vy, e.vz)).toBeCloseTo(2, 12)
  })

  it('a deck that declares neither still runs along its own local +X', () => {
    const e: ConveyorEntry = { kind: 'linear', vx: 0, vy: 0, vz: 0 }
    drive([e], 2, Math.PI / 2)
    if (e.kind !== 'linear') throw new Error('linear')
    expect(e.vx).toBeCloseTo(0, 12)
    expect(e.vz).toBeCloseTo(-2, 12)
    expect(e.vy).toBeCloseTo(0, 12)
  })
})
