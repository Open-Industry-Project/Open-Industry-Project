// Agent tools for the PLC program (whole source or by POU, dry-run check) and scan-level tag traces (docs/agent-tools.md).

import { isKnownDialect } from '../../core/dialect'
import { joinProgramFiles } from '../../core/project/projectFolder'
import type { Controller } from '../../core/controller'
import { defaultController } from '../../plc'
import { projectTable } from '../../plc/deviceInterface'
import { programFiles, type ProgramFile } from '../../plc/programFiles'
import {
  AGENT_LABEL,
  AgentToolError,
  assertEditable,
  assertTextRuns,
  needController,
  optNum,
  optStr,
  problems,
  strList,
  type AgentTool,
  type AgentToolContext,
} from './toolKit'

const stemOf = (f: ProgramFile): string => f.name.replace(/\.(st|ld|sfc|fbd)$/, '')

function findPou(files: readonly ProgramFile[], name: string): number {
  const want = name.replace(/\.(st|ld|sfc|fbd)$/i, '').toLowerCase()
  return files.findIndex((f) => stemOf(f).toLowerCase() === want)
}

function startLines(texts: readonly string[]): number[] {
  if (texts.length === 1) return [1]
  const out: number[] = []
  let line = 1
  for (const t of texts.map((x) => x.trim()).filter((x) => x !== '')) {
    out.push(line)
    line += t.split('\n').length + 1
  }
  return out
}

/** Program and wiring problems of `source`, each mapped back to its POU and local line. */
export async function programReport(ctx: AgentToolContext, source: string): Promise<Record<string, unknown>[]> {
  const files = programFiles(source)
  const starts = startLines(files.map((f) => f.text))
  return (await problems(ctx, source))
    .problems.filter((p) => p.group === 'Program' || p.group === 'Wiring')
    .map((p) => {
      let at: { pou: string; pouLine: number } | null = null
      if (p.line !== undefined) {
        for (let i = starts.length - 1; i >= 0; i--) {
          if (p.line >= starts[i]!) {
            at = { pou: stemOf(files[i]!), pouLine: p.line - starts[i]! + 1 }
            break
          }
        }
      }
      return { severity: p.severity, group: p.group, message: p.message, ...(p.line !== undefined ? { line: p.line } : {}), ...(at ?? {}), ...(p.parts.length > 0 ? { parts: p.parts } : {}) }
    })
}

function replacePouInSource(current: string, pou: string, source: string, before?: string): { next: string; verb: string; pous: string[] } {
  const files = programFiles(current)
  const texts = files.map((f) => f.text)
  const i = findPou(files, pou)
  let verb: string
  if (i >= 0) {
    texts[i] = source
    verb = source.trim() === '' ? 'delete' : 'edit'
  } else {
    if (source.trim() === '') throw new AgentToolError(`no POU '${pou}' to delete (the POUs are: ${files.map(stemOf).join(', ') || 'none'})`)
    const bare = files.findIndex((f) => stemOf(f) === 'program')
    const at = before !== undefined ? findPou(files, before) : bare >= 0 ? bare : texts.length
    if (at < 0) throw new AgentToolError(`no POU '${before}' to insert before`)
    texts.splice(at, 0, source)
    verb = 'add'
  }
  const next = texts.length === 1 ? texts[0]! : joinProgramFiles(texts.length === 0 ? [''] : texts)
  return { next, verb, pous: programFiles(next).map(stemOf) }
}

/**
 * Compute an updated project or device program text (whole replacement or one POU) without committing to the store.
 * Shared by standalone set_program and batched apply_edits.
 */
export function applyProgramText(
  stDialect: string | undefined,
  running: boolean,
  currentSource: string,
  currentController: Controller | null,
  args: Record<string, unknown>,
): { source: string; controller: Controller | null; label: string; pous?: string[]; plc?: string } {
  const source = args.source
  if (typeof source !== 'string') throw new AgentToolError("'source' must be a string")
  const pou = optStr(args, 'pou')
  const before = optStr(args, 'before')
  if (before !== undefined && pou === undefined) throw new AgentToolError("'before' requires 'pou'")
  const plc = optStr(args, 'plc')
  const deviceName = plc && plc !== '$project' ? plc : undefined
  if (deviceName) {
    if (running) throw new AgentToolError('Stop the line before editing a device.')
    const dev = currentController?.devices?.find((d) => d.name === deviceName)
    if (!dev) throw new AgentToolError(`No PLC named "${deviceName}".`)
    if (pou !== undefined) {
      const r = replacePouInSource(dev.source, pou, source, before)
      const controller: Controller = { ...currentController!, devices: currentController!.devices!.map((d) => (d.name === deviceName ? { ...d, source: r.next } : d)) }
      return { source: currentSource, controller, label: `${r.verb} ${pou} on ${deviceName}`, pous: r.pous, plc: deviceName }
    }
    const controller: Controller = { ...currentController!, devices: currentController!.devices!.map((d) => (d.name === deviceName ? { ...d, source } : d)) }
    return { source: currentSource, controller, label: `edit ${deviceName}`, plc: deviceName }
  }
  if (pou !== undefined) {
    if (!isKnownDialect(stDialect)) throw new AgentToolError('this program is in a dialect this version does not run, so it is kept as written and cannot be edited by POU')
    const r = replacePouInSource(currentSource, pou, source, before)
    return { source: r.next, controller: currentController, label: `${r.verb} ${pou}`, pous: r.pous }
  }
  return { source, controller: currentController, label: 'edit program' }
}

export const getProgram: AgentTool = {
  name: 'get_program',
  description:
    'Read the project PLC program (or a named device with plc). Pass pou="list" for the POU outline, pou="<name>" for one POU, or checkSource to dry-run compile and wiring checks without editing.',
  inputSchema: {
    type: 'object',
    properties: {
      plc: { type: 'string', description: 'named device PLC, or omit for project PLC' },
      pou: { type: 'string', description: '"list" to list POUs, or a POU name to read one block' },
      checkSource: { type: 'string', description: 'candidate IEC source to check without saving' },
    },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const s = ctx.store.getState()
    if (args.checkSource !== undefined) {
      if (args.pou !== undefined || args.plc !== undefined) throw new AgentToolError("'checkSource' cannot be combined with 'pou' or 'plc'")
      assertTextRuns(ctx.store)
      if (!isKnownDialect(s.stDialect)) throw new AgentToolError('this program is in a dialect this version does not run, so it cannot be checked as IEC')
      if (typeof args.checkSource !== 'string') throw new AgentToolError("'checkSource' must be a string")
      const report = await programReport(ctx, args.checkSource)
      return { ok: !report.some((p) => p.severity === 'error'), problems: report }
    }
    const plc = optStr(args, 'plc')
    const device = plc && plc !== '$project' ? s.controller?.devices?.find((d) => d.name === plc) : undefined
    if (plc && plc !== '$project' && !device) throw new AgentToolError(`No PLC named "${plc}".`)
    const sourceText = device ? device.source : s.stProgram
    const pou = optStr(args, 'pou')
    if (pou !== undefined) {
      const files = programFiles(sourceText)
      if (pou.toLowerCase() === 'list') {
        return files.map((f) => ({ name: stemOf(f), language: f.name.slice(f.name.lastIndexOf('.') + 1), lines: f.text.trimEnd().split('\n').length }))
      }
      const i = findPou(files, pou)
      if (i < 0) throw new AgentToolError(`no POU '${pou}' (the POUs are: ${files.map(stemOf).join(', ') || 'none'})`)
      return files[i]!.text
    }
    if (device) {
      return { source: device.source, dialect: 'iec', scanMs: device.scanMs, tasks: device.tasks, controller: { tasks: device.tasks, programs: device.programs, links: device.links } }
    }
    const tasks = (s.controller ? projectTable(s.controller) : defaultController(s.stProgram, s.stScanMs)).tasks
    const compiled = s.plcModule ?? s.plcModuleHeld
    return {
      ...(compiled ? { compiledProgram: { name: compiled.name, note: 'this runs in place of `source`, which is kept and does not run' } } : {}),
      source: s.stProgram,
      dialect: s.stDialect ?? 'iec',
      scanMs: s.stScanMs,
      tasks,
      controller: s.controller,
    }
  },
}

export const setProgram: AgentTool = {
  name: 'set_program',
  description:
    'Replace the PLC program (or one POU with pou, empty source deletes it; pass plc for a named device). One undo step. Returns compile and wiring problems.',
  inputSchema: {
    type: 'object',
    properties: {
      source: { type: 'string' },
      pou: { type: 'string', description: 'POU name to replace, add or delete (empty source deletes)' },
      before: { type: 'string', description: 'with pou: insert a new POU before this POU' },
      plc: { type: 'string', description: 'named device PLC, or omit for project PLC' },
    },
    required: ['source'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    assertEditable(ctx.store)
    assertTextRuns(ctx.store)
    const s = ctx.store.getState()
    const applied = applyProgramText(s.stDialect, s.running, s.stProgram, s.controller, args)
    if (applied.plc) {
      ctx.store.commitProgram(`${AGENT_LABEL}: ${applied.label}`, { controller: applied.controller })
      const report = await problems(ctx)
      return { plc: applied.plc, ...(applied.pous ? { pous: applied.pous } : {}), problems: report.problems.filter((p) => p.group === 'Program') }
    }
    ctx.store.commitProgram(`${AGENT_LABEL}: ${applied.label}`, { source: applied.source })
    if (applied.pous) return { pous: applied.pous, problems: await programReport(ctx, applied.source) }
    const report = await problems(ctx)
    return { problems: report.problems.filter((p) => p.group === 'Program') }
  },
}

export const traceTags: AgentTool = {
  name: 'trace_tags',
  description: 'Record scan-by-scan changes of up to 64 live PLC variables for a wall-time window (0.1–30 s, default 5 s). Start the simulation first.',
  inputSchema: {
    type: 'object',
    properties: {
      names: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 64 },
      seconds: { type: 'number', minimum: 0.1, maximum: 30 },
    },
    required: ['names'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const names = [...new Set(strList(args, 'names'))]
    const seconds = optNum(args, 'seconds') ?? 5
    if (names.length > 64 || seconds < 0.1 || seconds > 30) throw new AgentToolError('Choose up to 64 variables and 0.1 to 30 seconds')
    const result = await needController(ctx).sim?.traceTags(names, seconds)
    if (!result) throw new AgentToolError('Start the simulation with control_sim({ action: "run" }) first')
    if ('error' in result) throw new AgentToolError(result.error)
    if (result.missing?.length === names.length) throw new AgentToolError('None of the requested variables is in the running program')
    return result
  },
}
