import { Reload, reloadNames, reloadPlan } from './reloadKernel'

type PortType = 'BOOL' | 'REAL' | 'INT' | 'DINT'
export interface LogicPort { tag: string; type: PortType; previous?: boolean; length?: number }

export interface LogicOp {
  kind: 'logic'
  name: string
  inputs: LogicPort[]
  outputs: LogicPort[]
  fields: string[]
  modes: string[]
  registers: number[]
  code: number[]
}

/** Field names include their type and full member path. Send only the persistent
 * registers, leaving literals and temporaries in the new program untouched. */
export function migrateLogic(before: LogicOp, values: Float64Array, after: LogicOp) {
  const id = reloadNames()
  id('machine') // Reserved ID 1 in reload/logic.rs.
  const count = after.fields.length
  const names = [before.fields, after.fields, before.modes, after.modes]
  const data = new Float64Array(4 + names.reduce((n, list) => n + list.length, 0) + values.length + count)
  let at = 0
  for (const list of names) data[at++] = list.length
  for (const list of names) for (const name of list) data[at++] = id(name)
  data.set(values, at)
  at += values.length
  for (let i = 0; i < count; i++) data[at + i] = after.registers[i]!
  if (reloadPlan(Reload.Logic, data) !== count) throw Error('Invalid logic state migration')
  return data.subarray(at)
}
