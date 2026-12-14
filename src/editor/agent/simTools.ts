// Agent tools that hold and step the live sim (docs/agent-tools.md): pause it where something happens, look, step on,
// resume. They are the toolbar's Pause and Step, so the person sees the sim paused too. Operating, never an edit.

import { FLOW_FACT_KINDS, STALL_TIME, type FlowFact, type FlowFactKind } from '../../core/flow/flowFacts'
import type { Intervention } from '../../core/flow/interventions'
import type { StepDone } from '../../sim/client'
import { pauseAndSettle, STEP_MAX_SECONDS, stepRun } from '../controller/stepRun'
import { ignoredEvent, sameEvent } from '../../core/flow/eventRules'
import { editEventRule } from '../eventRules'
import { documentSceneOf } from '../store/storeDocument'
import { AGENT_LABEL, assertEditable, findPart, str, AgentToolError, needController, optNum, optStr, round, strList, type AgentController, type AgentTool, type AgentToolContext } from './toolKit'

export { STEP_MAX_SECONDS }

type Stepper = AgentController & Required<Pick<AgentController, 'setPaused' | 'stepBy'>>

function needRunning(ctx: AgentToolContext): Stepper {
  const c = needController(ctx)
  if (!c.setPaused || !c.stepBy) throw new AgentToolError('this editor cannot hold the sim')
  if (!ctx.store.getState().running) throw new AgentToolError('the sim is not running: call run first')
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

export const pauseTool: AgentTool = {
  name: 'pause',
  description:
    'Pause the running sim where it is (the toolbar Pause), so get_cargo, get_tags and capture_view all describe one ' +
    'moment. While paused, get_cargo also gives each body its velocity and what it touches. Returns the sim time it ' +
    'stopped at. Step on with `step`, carry on with `resume`.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: async (ctx) => stepResult(ctx, await pauseAndSettle(needRunning(ctx))),
}

export const resumeTool: AgentTool = {
  name: 'resume',
  description: 'Carry on running a paused sim at wall-clock pace (the toolbar Play).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: (ctx) => {
    needRunning(ctx).setPaused(false)
    return { running: true, paused: ctx.store.getState().paused }
  },
}

export const stepTool: AgentTool = {
  name: 'step',
  description:
    'Advance the live sim and stay paused there: `steps` physics steps (the PLC scans that fall due run in between), ' +
    '`seconds` of sim time, or `until` a sim time in seconds. Give at most one; none = one step. A running sim pauses ' +
    `first, so \`until\` is "run to this time and stop". At most ${STEP_MAX_SECONDS} s of sim time per call. Returns ` +
    'the sim time reached. This is the live run, shaped by when you looked and by what the person did: for the same ' +
    'result every time, use run_test.',
  inputSchema: {
    type: 'object',
    properties: {
      steps: { type: 'integer', minimum: 1, description: 'physics steps to take' },
      seconds: { type: 'number', exclusiveMinimum: 0, description: 'sim time to advance, s' },
      until: { type: 'number', minimum: 0, description: 'the sim time to stop at, s' },
    },
    additionalProperties: false,
  },
  run: async (ctx, args) => {
    const c = needRunning(ctx)
    const done = await stepRun(c, () => ctx.store.getState(), { steps: optNum(args, 'steps'), seconds: optNum(args, 'seconds'), until: optNum(args, 'until') })
    if (typeof done === 'string') throw new AgentToolError(done)
    return stepResult(ctx, done)
  },
}

function eventSim(ctx: AgentToolContext) {
  const sim = needController(ctx).sim
  if (!sim) throw new AgentToolError('simulation events are unavailable')
  return sim
}

/** The event, with `after` when something was done by hand to the same box or part before it
 *  (core/flow/interventions.ts): a jam made on purpose is not the program's fault. */
function withAfter(sim: ReturnType<typeof eventSim>, event: FlowFact): FlowFact & { after?: Intervention } {
  const after = sim.interventions.before(event)
  return after ? { ...event, after } : event
}

function eventKind(value: string): FlowFactKind {
  const kind = FLOW_FACT_KINDS.find(k => k === value)
  if (!kind) throw new AgentToolError(`unknown event kind: ${value}`)
  return kind
}

const kindSchema = { type: 'string', enum: FLOW_FACT_KINDS }

function ignoreTool(add: boolean): AgentTool {
  return {
    name: add ? 'ignore_event' : 'remove_event_ignore',
    description: (add ? 'Hide matching events and suppress their pause rules. Evidence is retained.' : 'Remove one exact ignore rule.') +
      ' Saved with the project. Supply kind alone for all components, part for one component id, and optionally link for a single beam.',
    inputSchema: {
      type: 'object', additionalProperties: false, required: ['kind'],
      properties: { kind: kindSchema, part: { type: 'string' }, link: { type: 'string' } },
    },
    run({ store }, args) {
      assertEditable(store)
      const { scene, packageEdit } = store.getState()
      if (packageEdit) throw new AgentToolError('close the part definition before editing project rules')
      const kind = eventKind(str(args, 'kind'))
      const part = optStr(args, 'part')
      const link = optStr(args, 'link')
      if (part !== undefined && !part.trim()) throw new AgentToolError('part must be a component id')
      if (link !== undefined && (!part || !link.trim())) throw new AgentToolError('link requires a part and a nonempty link name')
      if (add && part) findPart(scene, part)
      const rule = { kind, part, link }
      const exists = scene.ignoredEvents?.some(other => sameEvent(other, rule)) ?? false
      if (exists === add) return { changed: false, rule }
      const label = AGENT_LABEL + (add ? ': ignore event' : ': remove event ignore rule')
      if (!editEventRule(store, rule, add, label)) throw new AgentToolError('invalid event rule or rule limit reached')
      return { changed: true, rule }
    },
  }
}

export const eventTools: AgentTool[] = [
  ignoreTool(true),
  ignoreTool(false),
  {
    name: 'list_ignored_events',
    description: 'List the project’s event ignore rules by kind, component id and optional link.',
    inputSchema: { type: 'object', additionalProperties: false, properties: {} },
    run: ({ store }) => ({ rules: documentSceneOf(store.getState()).ignoredEvents ?? [] }),
  },
  {
    name: 'get_simulation_events',
    description: 'Latest physical events first, retained after Stop until the next run. Page back with beforeId. Includes ignored events, identified by ignoredIds. Events are observations, including intentional accumulation.',
    inputSchema: {
      type: 'object', additionalProperties: false,
      properties: { kind: kindSchema, part: { type: 'string' }, cargo: { type: 'integer' }, beforeId: { type: 'integer' } },
    },
    run(ctx, args) {
      const log = eventSim(ctx).flowFacts
      const raw = optStr(args, 'kind')
      const kind = raw === undefined ? undefined : eventKind(raw)
      const part = optStr(args, 'part')
      const cargo = optNum(args, 'cargo')
      const before = optNum(args, 'beforeId') ?? Infinity
      const matches = log.all().filter(f => f.id < before && (!kind || f.kind === kind) &&
        (part === undefined || f.part === part) && (cargo === undefined || f.cargo === cargo))
      const sim = eventSim(ctx)
      const events = matches.slice(-100).reverse().map(event => withAfter(sim, event))
      const rules = documentSceneOf(ctx.store.getState()).ignoredEvents
      const ignoredIds = events.filter(event => ignoredEvent(rules, event)).map(event => event.id)
      return { events, ignoredIds, more: matches.length > 100, overflow: log.overflow, breakpoints: log.breakpoints, lastHit: log.lastHit }
    },
  },
  {
    name: 'inspect_event',
    description: 'Read one event from this run by id, including time, world coordinates and recorded physical details.',
    inputSchema: { type: 'object', properties: { id: { type: 'integer' } }, required: ['id'], additionalProperties: false },
    run(ctx, args) {
      const log = eventSim(ctx).flowFacts
      const id = optNum(args, 'id')
      const event = id === undefined ? undefined : log.get(id) ?? (log.lastHit && 'id' in log.lastHit && log.lastHit.id === id ? log.lastHit : undefined)
      if (!event) throw new AgentToolError('no such event in this run')
      return 'at' in event ? withAfter(eventSim(ctx), event) : event
    },
  },
  {
    name: 'set_simulation_breakpoints',
    description: 'Replace session breakpoints for events, a PLC variable or zone entry. Pass only kinds=[] to clear. Pause on first confirmation of each matching episode. Stall duration defaults to 3 s.',
    inputSchema: {
      type: 'object', required: ['kinds'], additionalProperties: false,
      properties: { kinds: { type: 'array', items: kindSchema }, stallSeconds: { type: 'number', minimum: STALL_TIME },
        variable: { type: 'string', description: 'Exact PLC watch key, sampled once per simulation step' },
        variableLabel: { type: 'string', description: 'Plain-language description of the variable change for the operator' },
        zoneLabel: { type: 'string', description: 'Plain-language description of the arrival for the operator' },
        zonePart: { type: 'string' }, zoneLink: { type: 'string' }, cargo: { type: 'integer' } },
    },
    run(ctx, args) {
      const kinds = Array.isArray(args.kinds) && !args.kinds.length ? [] : [...new Set(strList(args, 'kinds').map(eventKind))]
      const stallSeconds = optNum(args, 'stallSeconds') ?? 3
      if (stallSeconds < STALL_TIME) throw new AgentToolError(`stallSeconds must be at least ${STALL_TIME}`)
      const variable = optStr(args, 'variable')?.trim() || undefined
      const part = optStr(args, 'zonePart')
      const link = optStr(args, 'zoneLink')
      const cargo = optNum(args, 'cargo')
      if (!!part !== !!link || (cargo !== undefined && (!part || !Number.isInteger(cargo)))) throw new AgentToolError('a zone needs zonePart, zoneLink and optionally an integer cargo id')
      const config = {
        kinds, stallSeconds, variable, zone: part && link ? { part, link, cargo } : undefined,
        variableLabel: variable ? optStr(args, 'variableLabel')?.trim() || undefined : undefined,
        zoneLabel: part ? optStr(args, 'zoneLabel')?.trim() || undefined : undefined,
      }
      eventSim(ctx).setFlowBreakpoints({
        ...config,
        setByAgent: [...kinds, ...(variable ? ['variable' as const] : []), ...(config.zone ? ['zone' as const] : [])],
      })
      return config
    },
  },
  {
    name: 'run_until_event',
    description: 'Advance a running or paused sim to the next configured breakpoint or time limit (default 30 simulated seconds). Stays paused. Set breakpoints before run to catch early events.',
    inputSchema: { type: 'object', properties: { seconds: { type: 'number', exclusiveMinimum: 0, maximum: STEP_MAX_SECONDS } }, additionalProperties: false },
    async run(ctx, args) {
      const c = needRunning(ctx)
      if (!eventSim(ctx).flowFacts.activeCount) throw new AgentToolError('call set_simulation_breakpoints first')
      const done = await stepRun(c, () => ctx.store.getState(), { seconds: optNum(args, 'seconds') ?? 30 })
      if (typeof done === 'string') throw new AgentToolError(done)
      return stepResult(ctx, done)
    },
  },
]
