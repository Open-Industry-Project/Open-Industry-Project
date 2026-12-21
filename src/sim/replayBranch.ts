import type { BoxFrame } from '../core/frame'
import { resolveWatchKey } from '../core/watchKeys'
import { watchAliasesOf } from '../plc/link/plcLink'
import { PlcGroup } from './plcGroup'
import type { ReplayCursor } from './replayCursor'
import type { RunLog } from './runLog'

export type BranchRequest =
  | { start: number; variables: string[] }
  | { advance: number }
  | { source: string }

export interface BranchResult {
  step: number
  frame: BoxFrame
  watch: Record<string, string | number | boolean>
  source?: string
  accepted?: boolean
}

/** A compatible edit targets one local controller, on the source active at the fork. */
function sourceAt(log: RunLog, step: number) {
  let source: string | undefined
  for (const row of log.inputs) {
    if (row.step >= step) break
    const input = row.input
    if (input.type === 'stopProgram') source = undefined
    if (input.type === 'applyProgram') source = input.source
    if (input.type === 'runProgram') {
      const run = input.runs[0]
      source = input.runs.length === 1 && run && !run.device && !run.machinePlc && !run.module ? run.source : undefined
    }
  }
  return source
}

/** Runs only in the isolated replay worker. No subsequent recorded commands,
 * live I/O or writes to the project cross the fork. */
export class ReplayBranch {
  private engine?: ReturnType<ReplayCursor['branch']>
  private variables: string[] = []

  constructor(private readonly cursor: ReplayCursor) {}

  run(request: BranchRequest): BranchResult {
    let source: string | undefined
    if ('start' in request) {
      this.dispose()
      this.engine = this.cursor.branch(request.start)
      this.variables = request.variables
      source = sourceAt(this.cursor.log, request.start)
    }
    const engine = this.engine
    if (!engine) throw Error('No active replay branch')
    try {
      let accepted: boolean | undefined
      if ('source' in request) accepted = engine.applyProgram(request.source)
      if ('advance' in request) {
        const steps = request.advance
        if (!Number.isInteger(steps) || steps < 1 || steps > engine.world.hz) throw Error('Invalid branch step count')
        for (let i = 0; i < steps; i++) engine.step()
      }
      const watch: BranchResult['watch'] = Object.create(null)
      const plc = engine.controller
      if (plc instanceof PlcGroup && this.variables.length) {
        const values = plc.snapshot().watch
        const aliases = watchAliasesOf(plc.watchAliases)
        for (const name of this.variables) {
          const key = resolveWatchKey(values, name, aliases)
          if (key === null) continue
          const value = values[key]
          if (value != null) watch[name] = typeof value === 'bigint' ? String(value) : value
        }
      }
      return { step: engine.world.stepCount, frame: engine.world.frame(), watch, source, accepted }
    } catch (error) {
      this.dispose()
      throw error
    }
  }

  dispose() {
    this.engine?.dispose()
    this.engine = undefined
  }
}
