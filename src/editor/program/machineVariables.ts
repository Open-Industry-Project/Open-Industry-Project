import { arrayPort, type ArrayPort } from '../../plc/arrayPorts'
import { portDeclarations } from '../../plc/machineInterfaces'
import type { ProgramSurface } from '../../plc/programSurface'

export type MachineArray = Pick<ArrayPort, 'name' | 'suffix' | 'lo' | 'hi'>
export interface MachineVariable {
  name: string
  direction: 'input' | 'output'
  type: string
  array?: MachineArray
}

export function machineElement(array: MachineArray, index: string | number) {
  return array.name + '[' + index + ']' + (array.suffix ?? '')
}

export function machineVariableLabel(v: MachineVariable) {
  return v.array ? machineElement(v.array, v.array.lo + '..' + v.array.hi) : v.name
}

/** Keep the selected bank while its index field is temporarily empty. */
export function machineIndex(array: MachineArray, variable: string) {
  const tail = ']' + (array.suffix ?? '')
  if (!variable.startsWith(array.name + '[') || !variable.endsWith(tail)) return
  const index = variable.slice(array.name.length + 1, -tail.length)
  return index.includes(']') ? undefined : index
}

export function machineChoice(choices: MachineVariable[], value: string) {
  return choices.find(v => v.array ? machineIndex(v.array, value) !== undefined : v.name === value)
}

/** One option per column. Select the first free cell without enumerating the bank.
 * A save checks only the exact cells requested, including their declared spelling. */
export function machineVariables(surface: ProgramSurface | null, prefix = '', occupied?: ReadonlySet<string>, requested?: readonly string[]) {
  const choices: MachineVariable[] = []
  if (!surface) return choices
  const lookup = portDeclarations(surface)
  const add = (tag: string, array?: MachineArray) => {
    if (!tag.startsWith(prefix) || occupied?.has(tag)) return
    const info = lookup(tag)
    if (info) choices.push({ name: tag.slice(prefix.length), ...info, ...(array && { array }) })
  }
  if (requested) {
    for (const variable of requested) add(prefix + variable)
    return choices
  }
  for (const tags of [surface.inputs, surface.outputs]) {
    for (const tag of tags) if (!arrayPort(surface.arrayPorts, tag)) add(tag)
  }
  for (const port of surface.arrayPorts ?? []) {
    if (!port.dir || !port.name.startsWith(prefix)) continue
    let index = port.lo
    while (index <= port.hi && occupied?.has(machineElement(port, index))) index++
    if (index <= port.hi) add(machineElement(port, index), { ...port, name: port.name.slice(prefix.length) })
  }
  return choices
}
