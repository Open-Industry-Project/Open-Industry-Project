// A robot's pattern: a grid of places (the slots of a pallet, layer on layer, or the cells of a rack) worked from one
// taught waypoint. A Move in pattern step goes to that waypoint's grip point shifted to slot N of the grid, the tool
// turned as it is at the waypoint, so a palletizing job is taught once instead of once per slot.
//
// The grid is the `pattern` param's one row: [count along X, count along Z, layers, pitch X mm, pitch Z mm, layer
// height mm, turn °]. Its axes are the robot's own (X and Z level, layers up +Y), turned by `turn` about +Y, so a
// pallet set square to the cell at an angle to the robot is still one row. Slot 0 is the taught point; slots count
// along X first, then along Z, then up a layer. A negative pitch lays the grid the other way.
//
// Each slot is solved to joint values by the robot's IK (robotIk.ts) in the taught waypoint's arm configuration, once
// per waypoint and slot, the first time a job asks for it. A slot that configuration cannot reach fails the step, as
// a missing waypoint does, rather than reaching it some other way the author never saw.

import type { RigGeometry } from '../parts/partPackage'
import type { Vec3 } from '../rig/rigPose'
import type { RobotDecl } from './robotController'
import { IK_REACHED, robotKinematicsOf } from './robotIk'
import { planner, planRows } from './robotModule'

/** A pattern grid, read from the `pattern` param. Pitches in metres, the turn in radians. */
export interface RobotPattern {
  countX: number
  countZ: number
  layers: number
  pitchX: number
  pitchZ: number
  layer: number
  turn: number
}

/** The `pattern` param's grid, or null when the robot has none (no row, or a count below 1). */
export function robotPatternOf(params: Readonly<Record<string, unknown>>): RobotPattern | null {
  const row = Array.isArray(params.pattern) && Array.isArray(params.pattern[0]) ? (params.pattern[0] as unknown[]) : null
  if (!row) return null
  const num = (i: number): number => (typeof row[i] === 'number' && Number.isFinite(row[i]) ? (row[i] as number) : 0)
  const countX = Math.round(num(0))
  const countZ = Math.round(num(1))
  const layers = Math.round(num(2))
  if (countX < 1 || countZ < 1 || layers < 1) return null
  return { countX, countZ, layers, pitchX: num(3) / 1000, pitchZ: num(4) / 1000, layer: num(5) / 1000, turn: (num(6) * Math.PI) / 180 }
}

/** How many slots the grid has. */
export const robotPatternSlots = (p: RobotPattern): number => p.countX * p.countZ * p.layers

/** Slot `index`'s offset from slot 0 in the robot's frame (m), or null when the grid has no such slot. */
export function robotPatternOffset(p: RobotPattern, index: number): Vec3 | null {
  if (!Number.isInteger(index) || index < 0 || index >= robotPatternSlots(p)) return null
  const kernel = planner()
  const data = kernel.input(6)
  data.set([p.countX, p.countZ, p.pitchX, p.pitchZ, p.layer, p.turn])
  const offset = kernel.output(kernel.wasm.offset(index))
  return [offset[0]!, offset[1]!, offset[2]!]
}

/** A slot solved: the joint row (the controller's units) that puts the grip there, or why there is none. */
export type RobotSlot = { row: number[] } | { error: string }

/**
 * The slot solver for a robot rig: `(waypoint row, slot)` to the row that reaches the slot. Null when the rig has no
 * robot joints. Answers are kept, so a slot is solved once for the life of the instance (its params do not change:
 * an edit builds a new one).
 */
export function robotSlotSolver(geometry: RigGeometry, decl: RobotDecl, params: Readonly<Record<string, unknown>>): ((row: readonly number[], index: number) => RobotSlot) | null {
  const kin = robotKinematicsOf(geometry, decl, params)
  if (!kin) return null
  const pattern = robotPatternOf(params)
  const solved = new Map<string, RobotSlot>()
  return (row, index) => {
    if (!pattern) return { error: 'the robot has no pattern (its pattern param has no row, or a count below 1)' }
    const offset = robotPatternOffset(pattern, index)
    if (!offset) return { error: `the pattern has no slot ${index} (it has ${robotPatternSlots(pattern)}, from 0)` }
    const key = `${row.join(',')}|${index}`
    const known = solved.get(key)
    if (known) return known
    const result = planRows('slot', kin, params, [row], offset)
    const miss = result[0] ?? Infinity
    const turn = result[1] ?? Math.PI
    const out: RobotSlot =
      miss < IK_REACHED.miss && turn < IK_REACHED.turn
        ? { row: Array.from(result.subarray(3)) }
        : { error: `slot ${index} is out of reach in the waypoint's arm configuration (the grip misses it by ${Math.round(miss * 1000)} mm${turn >= IK_REACHED.turn ? `, the tool by ${Math.round((turn * 180) / Math.PI)}°` : ''})` }
    solved.set(key, out)
    return out
  }
}
