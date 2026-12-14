import type { TestAction } from '../../core/project/testActions'
import { valueKinds, type LocalPlcLink } from '../../plc/link/plcLink'

// The same command order as the live worker. Resolve all targets before ticking so a stale
// variable cannot silently turn an intervention into a passing test.
export function plcActions(actions: TestAction[], links: LocalPlcLink[]) {
  const types = links.map(link => valueKinds(link))
  const owner = (name: string, value: unknown) => {
    const index = types.findIndex(read => read(name) === typeof value)
    if (index < 0) throw new Error(`No compatible PLC variable for recorded action on "${name}"`)
    return index
  }
  const commands = new Map<TestAction, () => void>()
  for (const action of actions) {
    if (action.type === 'forceTag') {
      const link = links[owner(action.name, action.value)]!
      commands.set(action, () => link.force(action.name, action.value))
    } else if (action.type === 'setForces' || action.type === 'writePlcVars') {
      if (links.length === 0) throw new Error('A recorded PLC action needs a program')
      const tables = links.map(() => Object.create(null) as Record<string, boolean | string | number>)
      const values = action.type === 'setForces' ? action.forces : action.values
      for (const [name, value] of Object.entries(values)) tables[owner(name, value)]![name] = value
      commands.set(action, () => links.forEach((link, i) => {
        if (action.type === 'setForces') link.setForces(tables[i]!)
        else link.write(tables[i]!)
      }))
    }
  }
  return commands
}
