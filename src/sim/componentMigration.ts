import { componentDefinitions } from '../core/parts/componentDefinition'
import type { ComponentOp, DriveOp } from '../core/parts/componentProgram'
import type { PartDefinition } from '../core/parts/partApi'
import { Reload, reloadNames, reloadPlan } from '../core/parts/reloadKernel'

/** Scoped to one package edit. Placements can share the declaration, but
 * only identical parameters can share the resolved instructions. */
export interface ComponentCopies {
  oip?: PartDefinition
  byParams: Map<string, { def: PartDefinition; components: ComponentOp[] }>
}

// Component rows match engine/signals/src/reload/components.rs.
const HEADER = 2
const BASE_WIDTH = 6
// Package edits alternate between a whole program and a single drive.
// Both calls finish synchronously and only the selected operations escape.
const pair = new Float64Array(HEADER + 2 * BASE_WIDTH)
let scratch = new Float64Array(0)

function rows(before: readonly ComponentOp[], after: readonly ComponentOp[]) {
  const name = reloadNames()
  const programs = [before, after]
  let width = BASE_WIDTH
  for (const ops of programs) for (const op of ops) {
    if (op.kind === 'lampBank') width = Math.max(width, 2 + op.lamps.length)
  }
  const words = HEADER + (before.length + after.length) * width
  if (words !== pair.length && words !== scratch.length) scratch = new Float64Array(words)
  const data = (words === pair.length ? pair : scratch).fill(0)
  data[0] = width
  data[1] = before.length
  let at = HEADER
  for (const ops of programs) for (const op of ops) {
    data[at] = componentDefinitions[op.kind].code
    if ('joint' in op) {
      data[at + 1] = name(op.joint)
      data[at + 2] = op.stroke
      data[at + 3] = op.hand === undefined ? 0 : name(op.hand)
      data[at + 4] = +op.initial
    } else if (op.kind === 'surfaceDrive') {
      data[at + 1] = name(op.surface)
      data[at + 2] = op.sign
      if (op.encoder) {
        data[at + 3] = name(op.encoder.encoderKey)
        data[at + 4] = name(op.encoder.pulseKey)
        data[at + 5] = op.encoder.pitch
      }
    } else if (op.kind === 'positionDrive') {
      data[at + 1] = name(op.axis)
      data[at + 2] = op.min
      data[at + 3] = op.max
    } else if (op.kind === 'servoDrive') {
      data[at + 1] = name(op.servo)
    } else if (op.kind === 'magazine') {
      data[at + 1] = name(op.magazine)
    } else if (op.kind === 'gripper') {
      data[at + 1] = name(op.gripper)
    } else if (op.kind === 'logic') {
      data[at + 1] = name(op.name)
    } else if (op.kind === 'spawner') {
      data[at + 1] = name(op.product)
      data[at + 2] = op.interval
    } else if (op.kind === 'despawner') {
      data[at + 1] = name(op.zone)
      data[at + 2] = name(op.only)
    } else if (op.kind === 'lampBank') {
      // A name may contain any delimiter. Keep ordered IDs in separate slots.
      data[at + 1] = op.testSeconds
      for (let i = 0; i < op.lamps.length; i++) data[at + 2 + i] = name(op.lamps[i]!)
    }
    at += width
  }
  return data
}

export function componentSuccessors(before: readonly ComponentOp[], after: readonly ComponentOp[]) {
  const data = rows(before, after)
  reloadPlan(Reload.Successors, data)
  const width = data[0]!
  return before.map((_, index) => {
    const target = data[HEADER + index * width]!
    return target < 0 ? undefined : after[target]
  })
}

export function compatibleOutputs(before: readonly ComponentOp[], after: readonly ComponentOp[]): boolean {
  return reloadPlan(Reload.Outputs, rows(before, after)) !== 0
}

export const KEEP_SPEED = 1, KEEP_ENCODER = 2
export function driveMigration(before: DriveOp, after: DriveOp): number {
  return reloadPlan(Reload.Drive, rows([before], [after]))
}
