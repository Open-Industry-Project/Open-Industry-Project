import { getPackage } from '../core/parts/partRegistry'
import type { TestAction } from '../core/project/testActions'
import type { PartInstance } from '../core/types'
import type { PlcGroup } from './plcGroup'

/** A use that could do nothing must not leave a test with an unexplained verdict. */
export function validateUse(parts: readonly PartInstance[], id: string, link?: string, at = 'usePart') {
  const part = parts.find(p => p.id === id)
  if (!part) throw Error(`${at}: no part "${id}" in the scene`)
  const pkg = part.type === 'part' ? getPackage(part.packageId) : undefined
  if (!pkg?.interactive) throw Error(`${at}: part "${id}" does not answer Use (its script never reads ctx.used())`)
  if (link !== undefined && !(pkg.useLinks && Object.hasOwn(pkg.useLinks, link))) {
    const has = Object.keys(pkg.useLinks ?? {})
    throw Error(`${at}: "${link}" is not a hand device of part "${id}" (${has.length > 0 ? `its useLinks are ${has.join(', ')}` : 'it declares no useLinks'})`)
  }
}

// Resolve every target before ticking. A stale input must not turn an
// intervention into a passing test. Play and replay own the actual write.
export function validatePlcActions(actions: TestAction[], group?: PlcGroup) {
  const kind = group?.actionKinds()
  function check(name: string, value: unknown) {
    if (kind?.(name) !== typeof value) throw new Error(`No compatible PLC variable for recorded action on "${name}"`)
  }
  for (const action of actions) {
    if (action.type === 'controlMachinePlc' && !group?.hasMachine(action.name)) {
      throw new Error(`No virtual machine PLC named "${action.name}" for recorded action`)
    }
    if (action.type === 'forceTag') check(action.name, action.value)
    if (action.type === 'setForces' || action.type === 'writePlcVars') {
      if (!group) throw new Error('A recorded PLC action needs a program')
      const values = action.type === 'setForces' ? action.forces : action.values
      for (const [name, value] of Object.entries(values)) check(name, value)
    }
  }
}
