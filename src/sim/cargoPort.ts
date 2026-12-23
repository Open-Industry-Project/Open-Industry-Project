import type { CargoPort, ComponentOp } from '../core/parts/componentProgram'
import type { BehaviorInput, CargoOp } from './behaviorTypes'
import type { LiveBox } from './worldTypes'
import { getPackage } from '../core/parts/partRegistry'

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

/** What a component spawner asks the host to make. Settings left over from another product are dropped, and a
 *  parameter the part fixes has to exist on the product, as in the Rust world. */
export function spawnRequest(op: Extract<ComponentOp, { kind: 'spawner' }>) {
  const request = { part: op.product, offset: op.offset, ...(op.base && { base: op.base }) }
  if (!op.settings && !op.params) return request
  const known = getPackage(op.product)?.params
  const params: Record<string, number | boolean | string> = {}
  for (const [name, value] of Object.entries(op.settings ?? {})) if (!known || name in known) params[name] = value
  for (const [name, value] of Object.entries(op.params ?? {})) {
    if (known && !(name in known)) throw Error('The product ' + op.product + ' has no parameter ' + name)
    params[name] = value
  }
  return { ...request, params }
}
