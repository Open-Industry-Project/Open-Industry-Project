import type { CargoPort } from '../core/parts/componentProgram'
import type { BehaviorInput, CargoOp } from './behaviorTypes'
import type { LiveBox } from './worldTypes'

export function massOf(box: LiveBox | undefined): number | undefined {
  return box && !box.soft && !box.unit && box.body.system.canSetMass(box.key) ? box.mass : undefined
}

/** Null means no eligible product or an incompatible mark. Only an absent
 * mark (undefined) may be initialized without a valid reading. */
export function cargoSample(op: CargoPort, input?: BehaviorInput): number | null | undefined {
  const box = input?.beamBoxes?.[op.beam]
  if (op.kind === 'cargoMass') return massOf(box) ?? null
  if (!box) return null
  const marks = input?.beams?.[op.beam]?.marks
  if (!marks || !Object.hasOwn(marks, op.mark)) return undefined
  const value = marks[op.mark]
  return typeof value === (op.type === 'BOOL' ? 'boolean' : 'number') ? Number(value) : null
}

export function cargoRequest(op: CargoPort, value: number): CargoOp {
  return op.kind === 'cargoMass' ? { op: 'massHit', beam: op.beam, kg: value }
    : { op: 'markHit', beam: op.beam, key: op.mark, value: op.type === 'BOOL' ? !!value : value }
}
