import type { Controller } from '../../core/controller'
import { descendantIds } from '../../core/scene/hierarchy'
import type { EditorState } from '../store/store'

/** Multiple PLCs travel together under an ordinary group, with no controller on the group itself. */
export function isMachineGroup(s: Pick<EditorState, 'controller' | 'scene'>, root: string): boolean {
  const programs = s.controller?.programs
  if (!programs || programs.length < 2 || programs.some((p) => p.machineRoot === root)) return false
  if (s.scene.parts.find((p) => p.id === root)?.type !== 'group') return false
  const ids = new Set(descendantIds(s.scene.parts, root))
  return programs.filter((p) => p.machineRoot && ids.has(p.machineRoot)).length >= 2
}

/** An unused prefix may still have wires waiting for a program. Leave those wires alone. */
export function reservedMachineNames(table: Controller, tags: string[]): string[] {
  const ports = table.links?.flatMap(({ from, to }) => [from, to]) ?? []
  return [...table.programs.map((p) => p.name), ...[...tags, ...ports].map((tag) => tag.split('.')[0]!)]
}

/** An IEC name already valid in the program. A repeated copy of A_2 should become A_3. */
export function unusedMachineName(base: string, taken: readonly string[], limit = Infinity): string {
  return machineNameAllocator(taken, limit)(base)
}

/** Allocate a whole interface without rescanning earlier names or suffixes. */
export function machineNameAllocator(taken: readonly string[] = [], limit = Infinity) {
  const used = new Set(taken.map((name) => name.toUpperCase()))
  const next = new Map<string, number>()
  return (base: string) => {
    let name = base.slice(0, limit)
    if (used.has(name.toUpperCase())) {
      const stem = base.replace(/_[0-9]+$/, '')
      const key = stem.toUpperCase()
      let n = next.get(key) ?? 2
      do {
        const suffix = '_' + n++
        name = stem.slice(0, limit - suffix.length) + suffix
      } while (used.has(name.toUpperCase()))
      next.set(key, n)
    }
    used.add(name.toUpperCase())
    return name
  }
}

/** An imported or duplicated controller must never join another machine's PLC by name alone. */
export function freshMachinePlc(table: Controller, base: string, reserved: readonly string[] = []): string {
  const existing = table.programs.flatMap((p) => p.machinePlc ? [p.machinePlc] : [])
  for (const d of table.devices ?? []) existing.push(d.name)
  for (const p of [...table.tasks, ...table.programs]) if (p.plc) existing.push(p.plc)
  return unusedMachineName(base, [...existing, ...reserved], 32)
}

export function reservedPlcs(s: Pick<EditorState, 'externalPlc'>) {
  return [s.externalPlc.mainName, ...s.externalPlc.controllers.map((c) => c.name)]
}
