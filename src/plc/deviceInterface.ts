import type { Controller, PlcDevice } from '../core/controller'

export function localTable(d: PlcDevice): Controller {
  return { tasks: d.tasks, programs: d.programs, ...(d.links?.length ? { links: d.links } : {}) }
}

/** Only the project PLC's tasks and code belong in its organizer. Public machine
 * instances still have unique names on the line, even when two PLCs both run Main. */
export function projectTable(table: Controller): Controller {
  if (!table.devices?.length) return table
  const devices = new Set(table.devices.map(d => d.name))
  const keep = table.programs.filter(p => !p.machinePlc || !devices.has(p.machinePlc))
  const used = new Set(keep.map(p => p.task))
  const reserved = new Set(table.programs.filter(p => p.machinePlc && devices.has(p.machinePlc)).map(p => p.task))
  const { devices: _devices, ...rest } = table
  return { ...rest, tasks: table.tasks.filter(t => !reserved.has(t.name) || used.has(t.name)), programs: keep }
}
