// A scene program written wholly inside `PROGRAM X … END_PROGRAM` - the form a PLC exports and most ST tutorials teach.
// A PROGRAM type runs as an instance (the default controller makes one per type, named after it), and an instance's
// variables are `<instance>.<variable>` (`Main.Extend`). Our binding rule (plc/link/plcLink.ts soleInstanceAliases): when
// the controller runs exactly one program instance, its variables are also the bare scene tags (`Extend`), so a part
// wired to either spelling is connected. With two or more PROGRAMs and no code outside them, no bare name is given
// (which program's `Extend` would it be?), and the program still loads, validates and runs while a part wired to
// `Extend` never sees it - which is what the warning below is for.

import type { Controller } from '../core/controller'
import { controllerCompiler } from './controllerCompiler'

/** The PROGRAM types a scene program consists entirely of (no code or variables outside them, no CONFIGURATION),
 *  each with its variable names. Empty when the program has top-level code, or doesn't parse (a parse error is
 *  another tool's report). */
export function wrappedPrograms(source: string): { type: string; vars: string[] }[] {
  return controllerCompiler()?.queryJson<{ type: string; vars: string[] }[]>(2, source, { kind: 'wrappedPrograms' }) ?? []
}

/**
 * A qualified name in part wiring or a project link shows that the scene uses instance names.
 * Count scheduled instances. A type can run several times or stay unscheduled.
 */
export function wrappedProgramWarning(scene: string, source: string, sceneTagRefs: readonly string[], controller?: Controller | null): string | null {
  const wrapped = wrappedPrograms(source)
  if (!wrapped.length) return null
  const types = new Map(wrapped.map((w) => [w.type.toUpperCase(), w.vars]))
  const instances = controller
    ? controller.programs.flatMap((p) => {
        const vars = p.type && types.get(p.type.toUpperCase())
        return vars ? [{ name: p.name, vars }] : []
      })
    : wrapped.map((w) => ({ name: w.type, vars: w.vars }))
  if (instances.length < 2) return null
  const names = new Set(instances.map((p) => p.name.toUpperCase()))
  const qualified = (ref: string): boolean => {
    const dot = ref.indexOf('.')
    return dot > 0 && names.has(ref.slice(0, dot).toUpperCase())
  }
  if (sceneTagRefs.some(qualified) || controller?.links?.some((link) => qualified(link.from) || qualified(link.to))) return null
  const first = instances[0]!
  const example = first.vars[0] ?? 'Variable'
  return (
    `Scene "${scene}" runs program instances ${instances.map((p) => p.name).join(', ')}. ` +
    `Use a qualified tag such as "${first.name}.${example}" because only a program that runs as ONE instance ` +
    `answers to bare names. For bare tags such as "${example}", declare the scene's I/O outside every PROGRAM.`
  )
}
