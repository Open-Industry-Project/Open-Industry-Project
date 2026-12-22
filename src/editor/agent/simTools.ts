// Agent tools for operating the live simulation, flow events, breakpoints and event ignore rules (docs/agent-tools.md).

import { FLOW_FACT_KINDS, STALL_TIME, zoneKey, type FlowFact, type FlowFactKind } from '../../core/flow/flowFacts'
import type { Intervention } from '../../core/flow/interventions'
import { ignoredEvent, sameEvent } from '../../core/flow/eventRules'
import { MACHINE_PLC_ACTIONS } from '../../core/machinePlc'
import type { StepDone } from '../../sim/client'
import { aimCameraAt } from '../controller/aimCamera'
import { pauseAndSettle, STEP_MAX_SECONDS, stepRun } from '../controller/stepRun'
import { editEventRule } from '../eventRules'
import { documentSceneOf } from '../store/storeDocument'
import {
  AGENT_LABEL,
  AgentToolError,
  assertEditable,
  findPart,
  needController,
  optBool,
  optNum,
  optObj,
  optStr,
  round,
  str,
  strList,
  type AgentController,
  type AgentTool,
  type AgentToolContext,
} from './toolKit'

export { STEP_MAX_SECONDS }

type Stepper = AgentController & Required<Pick<AgentController, 'setPaused' | 'stepBy'>>

function needRunning(ctx: AgentToolContext): Stepper {
  const c = needController(ctx)
  if (!c.setPaused || !c.stepBy) throw new AgentToolError('this editor cannot hold the sim')
  if (!ctx.store.getState().running) throw new AgentToolError('the sim is not running: call control_sim({ action: "run" }) first')
  return c as Stepper
}

function stepResult(ctx: AgentToolContext, done: StepDone | null): Record<string, unknown> {
  if (!done) throw new AgentToolError('the run ended before the step finished')
  return {
    paused: ctx.store.getState().paused,
    simTime: round(done.simTime),
    steps: done.steps,
    ...(done.breakpoint ? { breakpoint: done.breakpoint } : {}),
    ...(done.interrupted ? { interrupted: true, note: 'the sim was resumed (by the person, or another call) before the step finished' } : {}),
  }
}

function eventSim(ctx: AgentToolContext) {
  const sim = needController(ctx).sim
  if (!sim) throw new AgentToolError('simulation events are unavailable')
  return sim
}

function withAfter(sim: ReturnType<typeof eventSim>, event: FlowFact): FlowFact & { after?: Intervention } {
  const after = sim.interventions.before(event)
  return after ? { ...event, after } : event
}

function eventKind(value: string): FlowFactKind {
  const kind = FLOW_FACT_KINDS.find((k) => k === value)
  if (!kind) throw new AgentToolError(`unknown event kind: ${value}`)
  return kind
}

const kindSchema = { type: 'string', enum: FLOW_FACT_KINDS }

export const controlSim: AgentTool = {
  name: 'control_sim',
  description:
    'Operate the live simulation (never edits the document). Actions: run (Play, or resume if paused), stop, pause, ' +
    'step (steps, seconds, until, or untilBreakpoint=true up to 120 s), rewind (pause and take the run itself back to a sim time, dropping what came after), apply_program (put the edited project program into the running PLC, keeping its variables; the edit may add variables but not I/O or tasks), machine_plc (name + plcAction), show_replay (pause and open replay at time, optional cargo).',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['run', 'stop', 'pause', 'step', 'rewind', 'apply_program', 'machine_plc', 'show_replay'] },
      steps: { type: 'integer', minimum: 1, description: 'step: physics steps to advance' },
      seconds: { type: 'number', exclusiveMinimum: 0, description: 'step: sim seconds to advance' },
      until: { type: 'number', minimum: 0, description: 'step: sim time to stop at, s' },
      untilBreakpoint: { type: 'boolean', description: 'step: require active breakpoints (default 30 s limit)' },
      name: { type: 'string', description: 'machine_plc: virtual PLC name from get_machines.machinePlcs' },
      plcAction: { type: 'string', enum: [...MACHINE_PLC_ACTIONS], description: 'machine_plc: start, stop, restart, connect or disconnect' },
      time: { type: 'number', description: 'rewind, show_replay: simulation time in seconds' },
      cargo: { type: 'number', description: 'show_replay: optional cargo id to aim the camera at' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const action = str(args, 'action')
    if (action === 'run') {
      const s = ctx.store.getState()
      if (s.running && s.paused) {
        needRunning(ctx).setPaused(false)
        return { running: true, paused: ctx.store.getState().paused }
      }
      needController(ctx).run()
      return { running: ctx.store.getState().running, ...(ctx.store.getState().paused ? { paused: true } : {}) }
    }
    if (action === 'stop') {
      needController(ctx).stop()
      return { running: ctx.store.getState().running }
    }
    if (action === 'pause') {
      return stepResult(ctx, await pauseAndSettle(needRunning(ctx)))
    }
    if (action === 'step') {
      const c = needRunning(ctx)
      const untilBp = optBool(args, 'untilBreakpoint') === true
      if (untilBp) {
        if (!eventSim(ctx).flowFacts.activeCount) throw new AgentToolError('call configure_events with breakpoints first')
        const sec = optNum(args, 'seconds') ?? 30
        if (sec <= 0 || sec > STEP_MAX_SECONDS) throw new AgentToolError(`seconds must be between 0 and ${STEP_MAX_SECONDS}`)
        const done = await stepRun(c, () => ctx.store.getState(), { seconds: sec })
        if (typeof done === 'string') throw new AgentToolError(done)
        return stepResult(ctx, done)
      }
      const done = await stepRun(c, () => ctx.store.getState(), { steps: optNum(args, 'steps'), seconds: optNum(args, 'seconds'), until: optNum(args, 'until') })
      if (typeof done === 'string') throw new AgentToolError(done)
      return stepResult(ctx, done)
    }
    if (action === 'rewind') {
      const c = needRunning(ctx)
      const time = optNum(args, 'time')
      if (time === undefined) throw new AgentToolError('missing time')
      const { rewindTo, sim } = c
      if (!rewindTo || !sim?.runHz) throw new AgentToolError('this editor cannot take the run back')
      const from = await pauseAndSettle(c)
      if (!from) throw new AgentToolError('the run ended before it could go back')
      const step = Math.round(time * sim.runHz)
      if (step < 1 || step / sim.runHz >= from.simTime) {
        throw new AgentToolError(`time must be after 0 and before the present ${round(from.simTime)} s (now paused). To start over, stop and run again`)
      }
      const problem = await rewindTo.call(c, step)
      if (problem !== null) {
        const cut = sim.replayCut
        throw new AgentToolError(`${problem}. The run is paused at ${round(from.simTime)} s.` +
          (cut ? ` Its recording ended at ${round(cut.t)} s (${cut.message ?? cut.reason}).` : ''))
      }
      // Wait for the frame of the new present: get_cargo and capture_view read it.
      const at = await c.stepBy({ steps: 0 })
      if (!at) throw new AgentToolError('the run ended while it went back')
      return { paused: ctx.store.getState().paused, simTime: round(at.simTime), rewoundFrom: round(from.simTime),
        note: 'Forces and the running program are as they were at this time. Project edits stay, but a program edit made later runs only after apply_program.' }
    }
    if (action === 'apply_program') {
      assertEditable(ctx.store)
      const c = needRunning(ctx)
      if (!c.applyProgram) throw new AgentToolError('this editor cannot change a running program')
      if (c.programReloadBlocker) {
        throw new AgentToolError(c.programReloadBlocker === 'external' ? 'an external PLC runs this line, so the project program is not running'
          : 'a part is open on its own, without the project program')
      }
      if (!c.programOutOfDate) return { applied: false, note: 'the running PLC already has the project program' }
      if (!await c.applyProgram()) {
        throw new AgentToolError('the running PLC cannot take this edit, so it keeps its program. It has to compile (get_problems) and keep ' +
          'the existing variables, the declared I/O and the tasks. It may add variables. For any other change, stop and run again')
      }
      return { applied: true, simTime: round(c.lastFrame?.simTime ?? 0) }
    }
    if (action === 'machine_plc') {
      assertEditable(ctx.store)
      const sim = ctx.controller?.sim
      const name = str(args, 'name')
      const plcAction = MACHINE_PLC_ACTIONS.find((a) => a === args.plcAction)
      if (!plcAction) throw new AgentToolError('Choose plcAction: start, stop, restart, connect or disconnect.')
      const target = sim?.plcState?.machinePlcs?.find((p) => p.name === name)
      if (!ctx.store.getState().running || !sim || !target) throw new AgentToolError('Choose a virtual PLC from get_machines during a run.')
      if (plcAction === 'start' && target.state === 'faulted') throw new AgentToolError('Restart the faulted controller.')
      sim.controlMachinePlc(name, plcAction)
      return { name, queued: plcAction }
    }
    if (action === 'show_replay') {
      const r = needController(ctx).recording
      if (!r) throw new AgentToolError('recording is unavailable in this editor')
      const time = optNum(args, 'time')
      if (time === undefined) throw new AgentToolError('missing time')
      if (ctx.store.getState().liveFollowing) throw new AgentToolError('the editor is following a shared run, which has no recording here')
      const sample = r.history.sample(time)
      if (!sample) throw new AgentToolError('time outside recording: check the retained interval with inspect_recording')
      const id = optNum(args, 'cargo')
      let at: [number, number, number] | undefined
      if (id !== undefined) {
        const { frame } = sample
        const i = Array.prototype.indexOf.call(frame.ids, id)
        if (i < 0 || i >= frame.count) throw new AgentToolError(`cargo ${id} is not in the recording at ${time} s`)
        at = [frame.positions[3 * i]!, frame.positions[3 * i + 1]!, frame.positions[3 * i + 2]!]
      }
      r.seek(time)
      const view = needController(ctx).view
      if (at && view) aimCameraAt(view, at)
      return { time, ...(at ? { cargo: id, position: at } : {}) }
    }
    throw new AgentToolError(`unknown sim action '${action}'`)
  },
}

export const getSimulationEvents: AgentTool = {
  name: 'get_simulation_events',
  description:
    'Read physical flow events (latest first, retained after Stop), active breakpoints and project ignore rules. Pass id for one event or filter by kind, part, cargo, beforeId.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      id: { type: 'integer', description: 'inspect one event by id' },
      kind: kindSchema,
      part: { type: 'string' },
      cargo: { type: 'integer' },
      beforeId: { type: 'integer' },
    },
  },
  run(ctx, args) {
    const sim = eventSim(ctx)
    const log = sim.flowFacts
    const oneId = optNum(args, 'id')
    if (oneId !== undefined) {
      const event = log.get(oneId) ?? (log.lastHit && 'id' in log.lastHit && log.lastHit.id === oneId ? log.lastHit : undefined)
      if (!event) throw new AgentToolError('no such event in this run')
      return 'at' in event ? withAfter(sim, event) : event
    }
    const raw = optStr(args, 'kind')
    const kind = raw === undefined ? undefined : eventKind(raw)
    const part = optStr(args, 'part')
    const cargo = optNum(args, 'cargo')
    const before = optNum(args, 'beforeId') ?? Infinity
    const matches = log
      .all()
      .filter((f) => f.id < before && (!kind || f.kind === kind) && (part === undefined || f.part === part) && (cargo === undefined || f.cargo === cargo))
    const events = matches.slice(-100).reverse().map((event) => withAfter(sim, event))
    const ignoreRules = documentSceneOf(ctx.store.getState()).ignoredEvents ?? []
    const ignoredIds = events.filter((event) => ignoredEvent(ignoreRules, event)).map((event) => event.id)
    return { events, ignoredIds, ignoreRules, more: matches.length > 100, overflow: log.overflow, breakpoints: log.breakpoints, lastHit: log.lastHit }
  },
}

export const configureEvents: AgentTool = {
  name: 'configure_events',
  description:
    'Configure session simulation breakpoints (kinds, stallSeconds, variable, zonePart/zoneLink/cargo; kinds=[] clears) and/or add/remove a saved project event ignore rule.',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    properties: {
      breakpoints: {
        type: 'object',
        required: ['kinds'],
        additionalProperties: false,
        properties: {
          kinds: { type: 'array', items: kindSchema },
          stallSeconds: { type: 'number', minimum: STALL_TIME },
          variable: { type: 'string' },
          variableLabel: { type: 'string' },
          zoneLabel: { type: 'string' },
          zonePart: { type: 'string' },
          zoneLink: { type: 'string' },
          cargo: { type: 'integer' },
        },
      },
      ignore: {
        type: 'object',
        required: ['action', 'kind'],
        additionalProperties: false,
        properties: {
          action: { type: 'string', enum: ['add', 'remove'] },
          kind: kindSchema,
          part: { type: 'string' },
          link: { type: 'string' },
        },
      },
    },
  },
  run(ctx, args) {
    const bp = optObj(args, 'breakpoints')
    const ign = optObj(args, 'ignore')
    if (!bp && !ign) throw new AgentToolError("give 'breakpoints', 'ignore' or both")
    const out: Record<string, unknown> = {}
    if (ign) {
      assertEditable(ctx.store)
      const { scene, packageEdit } = ctx.store.getState()
      if (packageEdit) throw new AgentToolError('close the part definition before editing project rules')
      const act = str(ign, 'action')
      if (act !== 'add' && act !== 'remove') throw new AgentToolError("ignore.action must be 'add' or 'remove'")
      const add = act === 'add'
      const kind = eventKind(str(ign, 'kind'))
      const part = optStr(ign, 'part')
      const link = optStr(ign, 'link')
      if (part !== undefined && !part.trim()) throw new AgentToolError('part must be a component id')
      if (link !== undefined && (!part || !link.trim())) throw new AgentToolError('link requires a part and a nonempty link name')
      if (add && part) findPart(scene, part)
      const rule = { kind, part, link }
      const exists = scene.ignoredEvents?.some((other) => sameEvent(other, rule)) ?? false
      if (exists === add) out.ignore = { changed: false, rule }
      else {
        const label = AGENT_LABEL + (add ? ': ignore event' : ': remove event ignore rule')
        if (!editEventRule(ctx.store, rule, add, label)) throw new AgentToolError('invalid event rule or rule limit reached')
        out.ignore = { changed: true, rule }
      }
    }
    if (bp) {
      const kinds = Array.isArray(bp.kinds) && !bp.kinds.length ? [] : [...new Set(strList(bp, 'kinds').map(eventKind))]
      const stallSeconds = optNum(bp, 'stallSeconds') ?? 3
      if (stallSeconds < STALL_TIME) throw new AgentToolError(`stallSeconds must be at least ${STALL_TIME}`)
      const variable = optStr(bp, 'variable')?.trim() || undefined
      const part = optStr(bp, 'zonePart')
      const link = optStr(bp, 'zoneLink')
      const cargo = optNum(bp, 'cargo')
      if (!!part !== !!link || (cargo !== undefined && (!part || !Number.isInteger(cargo)))) {
        throw new AgentToolError('a zone needs zonePart, zoneLink and optionally an integer cargo id')
      }
      const conditions = variable ? [{ id: 'change:' + variable, name: optStr(bp, 'variableLabel')?.trim(), hold: 0, test: { type: 'change' as const, key: variable } }] : []
      const zones = part && link ? [{ part, link, cargo, name: optStr(bp, 'zoneLabel')?.trim() }] : []
      const config = { kinds, stallSeconds, conditions, zones }
      eventSim(ctx).setFlowBreakpoints({ ...config, setByAgent: [...kinds, ...conditions.map((c) => c.id), ...zones.map(zoneKey)] })
      out.breakpoints = config
    }
    return out
  },
}
