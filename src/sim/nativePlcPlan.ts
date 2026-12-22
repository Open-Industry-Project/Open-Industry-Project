import { watchAliasesOf, type LocalPlcLink } from '../plc/link/plcLink'
import type { PlcRun } from './plcGroup'
import type { NativePort, NativePorts } from './protocol'
import { indexedWatch, mergeWatchLayouts } from './plcWatchPlan'

export function nativePorts(links: readonly LocalPlcLink[], publishWatch = true): NativePorts | undefined {
  if (!links.length || (publishWatch && !links.every(link => link.supportsNativeWorld()))) return
  const indexed = publishWatch && indexedWatch(links)
  const rows = links.map((link): NativePort => {
    const { inputs, outputs, aliases } = link
    const names = watchAliasesOf(aliases)!
    // Rust resolves nested Watch names through the sole instance prefix.
    // The bindings stay identical with and without a published Watch.
    const bound = Object.fromEntries(names.declared!)
    // Long arrays have no individual watch keys. Send only the aliases a
    // device actually binds, even when the transport omits the watch image.
    if (link.arrayPorts?.length && names.instance) {
      for (const list of [inputs, outputs]) for (const tag of list) {
        if (!tag.includes('[')) continue
        const resolved = aliases.get(tag)
        if (resolved) bound[tag] = resolved
      }
    }
    const port = { inputs, outputs, aliases: bound, ...(names.instance && { watchInstance: names.instance }) }
    if (!indexed) return port
    const plan = link.watchPlan()!
    return { ...port, watchSize: plan.memory.byteLength, watchLayout: plan.layout }
  })
  return rows.length === 1 ? rows[0] : rows
}

/** Keep typed arrays and long lists of variable names out of native JSON and recordings. */
export function nativeTransportPorts(ports: NativePorts | undefined) {
  const strip = ({ watchLayout: _layout, ...row }: NativePort) => row
  return Array.isArray(ports) ? ports.map(strip) : ports && strip(ports)
}

/** Concatenate controller arenas in attachment order. As in PlcGroup.snapshot,
 * the default program wins when controllers share a global name. */
export function nativeWatchPlan(runs: readonly PlcRun[], ports: NativePorts | undefined) {
  if (!ports) return
  const rows = Array.isArray(ports) ? ports : [ports]
  if (!rows[0]?.watchLayout) return
  const main = rows.length === 1 ? 0 : runs.findIndex(r => r.controller === null)
  const plan = mergeWatchLayouts(rows.map(row => ({ layout: row.watchLayout!, size: row.watchSize! })), main)
  return { ...plan, instance: rows[main]?.watchInstance }
}

/** Whether a command starts a controller module. */
export const hasModule = (commands: readonly { type: string; runs?: readonly PlcRun[] }[]) =>
  commands.some(c => c.type === 'runProgram' && c.runs?.some(r => r.module))

/** A device needs its own machine clock. */
export function localPrograms(runs: readonly PlcRun[]) {
  return runs.length > 0 && runs.every(run => !run.device || run.device.name === run.machinePlc)
}

/** Send the same controller commands for a sandbox-bound plan and a live
 * scene. Rust checks output ownership and assembles the controller group. */
export function nativePlcRequest(runs: readonly PlcRun[], ports: NativePorts | undefined, hz: number, driven?: readonly string[]) {
  if (!ports || !localPrograms(runs)) return null
  const commands = [
    ...(driven ? [{ type: 'setDrivenTags', tags: driven }] : []),
    { type: 'runProgram', runs },
  ]
  return { hz, commands, ports: nativeTransportPorts(ports) }
}
