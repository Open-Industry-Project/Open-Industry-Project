import type { Controller } from '../core/controller'
import { controllerRuns, runnableSource } from '../plc/controller'
import { deviceProgram, type DeviceNames } from '../plc/deviceLink'
import { distributed, machineRuns } from '../plc/machineControllers'
import { LocalPlcLink, PLAIN_KIND, valueKinds } from '../plc/link/plcLink'
import { is64 } from '../plc/runtime'
import type { RunLog } from './runLog'
import { reproduce, type ReplayReport } from './reproduce'
import type { ProjectFactory } from './projectPhysics'

export interface RetestProgram {
  source: string
  controller?: Controller | null
  mainName?: string
  scanMs: number
}

/** Keep the recorded machine, wiring and external inputs fixed. A new program must fit that interface. */
export function retestInputs(log: RunLog, program: RetestProgram) {
  const first = log.inputs.find(row => row.input.type === 'runProgram')
  if (first?.input.type !== 'runProgram') throw new Error('The recording has no local PLC program to replace')
  const original = first.input.runs
  const current = controllerRuns(program.source, program.controller, program.scanMs, {
    defaultName: program.mainName, simulated: original.flatMap(r => r.controller === null || r.machinePlc ? [] : [r.controller]),
  })
  const main = current.find(r => r.controller === null)
  const split = main && program.controller && distributed(program.controller) ? machineRuns(main, program.controller) : []
  if (split.filter(r => r.machinePlc).length !== original.filter(r => r.machinePlc).length) {
    throw new Error('Retest requires the same virtual PLCs')
  }
  const readers: { link: LocalPlcLink; kind: ReturnType<typeof valueKinds> }[] = []
  const runs = original.map(run => {
    const machine = split.find(r => r.controller === run.controller)
    const matching = current.find(r => r.controller === run.controller)
    if ((!matching && !machine) || run.module) throw new Error('Retest requires the same simulated controllers')
    const source = machine?.source ?? runnableSource(matching!.source, matching!.table)
    const bound = (text: string, device?: DeviceNames, projectAliases?: boolean) => {
      const link = new LocalPlcLink(device ? deviceProgram(text, device) : text, undefined, !!machine && !projectAliases)
      return run.wired ? link.withBindings(run.wired) : link
    }
    const replacement = bound(source, machine?.device, machine?.projectAliases)
    const io = (link: LocalPlcLink) => JSON.stringify([[...link.inputs].sort(), [...link.outputs].sort()])
    if (io(replacement) !== io(bound(run.source, run.device, run.projectAliases))) throw new Error('Retest requires the same PLC inputs, outputs and wiring')
    readers.push({ link: replacement, kind: valueKinds(replacement) })
    return { ...run, source, device: machine?.device, projectAliases: machine?.projectAliases, periodSec: machine?.periodSec ?? program.scanMs / 1000,
      instances: machine?.instances ?? (run.controller === null ? [] : matching?.table?.programs.map(p => p.name) ?? []) }
  })
  const inputs: RunLog['inputs'] = []
  const skipped: { index: number; step: number; type: string; reason: string }[] = []
  let skippedCount = 0
  const authored = new Set(log.scene.parts.map(p => p.id))
  const compatible = (name: string, value: number | string | boolean) => readers.some(({ link, kind }) => {
    // A fresh 64-bit cell can read as zero even when the log contains decimal
    // text. Validate against the replacement's type without applying the write.
    const type = link.operatorInfo(name)?.type
    if (type !== 'ENUM' && is64(type)) {
      try { link.prepareWrite({ [name]: value }); return true } catch { return false }
    }
    return ((type && PLAIN_KIND[type]) ?? kind(name)) === typeof value
  })
  log.inputs.forEach((row, index) => {
    const { step, input } = row
    const skip = (reason: string) => {
      skippedCount++
      if (skipped.length < 50) skipped.push({ index, step, type: input.type, reason })
    }
    if (row === first) inputs.push({ step, input: { type: 'runProgram', runs } })
    else if (input.type === 'runProgram' || input.type === 'applyProgram' || input.type === 'stopProgram' || input.type === 'setScanPeriod') {
      skip('Using the current program and scan period')
    } else if (input.type === 'forceTag' && !compatible(input.name, input.value)) {
      skip('Variable missing or changed type: ' + input.name)
    } else if (input.type === 'writePlcVars' || input.type === 'setForces') {
      const entries = Object.entries(input.type === 'setForces' ? input.forces : input.values)
      const valid = entries.filter(([name, value]) => compatible(name, value))
      if (valid.length !== entries.length) skip('Skipped writes to missing or incompatible variables: ' + (entries.length - valid.length))
      // Even an empty force table must release previous forces.
      if (input.type === 'setForces') inputs.push({ step, input: { type: 'setForces', forces: Object.fromEntries(valid) } })
      else if (valid.length) inputs.push({ step, input: { type: 'writePlcVars', values: Object.fromEntries(valid) } })
    } else if ('bodyId' in input || ('partId' in input && !authored.has(input.partId))) {
      skip('No stable target in the starting scene')
    } else inputs.push(row)
  })
  return { inputs, skipped, skippedCount, programChanged: runs.some((r, i) => r.source !== original[i]!.source ||
    r.periodSec !== original[i]!.periodSec || r.projectAliases !== original[i]!.projectAliases ||
    JSON.stringify(r.device) !== JSON.stringify(original[i]!.device)) }
}

export function verificationResult(log: RunLog, verification: { step: number; checked: number; mismatch: string | null }, baseline: ReplayReport) {
  return { hz: log.hz, endStep: log.end, endTime: log.end / log.hz, cutoff: log.cutoff, cutoffMessage: log.cutoffMessage,
    verified: !verification.mismatch, ...verification, baseline }
}

export function replayResult(create: ProjectFactory, log: RunLog, program?: RetestProgram) {
  const baseline: ReplayReport = {}
  const verification = reproduce(create, log, baseline)
  const info = verificationResult(log, verification, baseline)
  if (!program || !info.verified) return info
  const { inputs, ...changes } = retestInputs(log, program)
  const retest: ReplayReport = {}
  reproduce(create, { ...log, inputs }, retest, true)
  return { ...info, ...changes, retest }
}
