// Agent tools for inspecting recorded runs, time-travel replay state, signal/cargo history and retesting fixes (docs/agent-tools.md).

import { recordedBodies } from '../../core/cargoSnapshot'
import { dialectRefusal, isKnownDialect } from '../../core/dialect'
import { nativePipe } from '../../sim/nativePipe'
import type { RetestProgram } from '../../sim/retest'
import type { StateProbe } from '../../sim/stateAt'
import { AgentToolError, assertTextRuns, needController, optBool, optNum, optStr, str, type AgentTool, type AgentToolContext } from './toolKit'

function recorder(ctx: AgentToolContext) {
  const r = needController(ctx).recording
  if (!r) throw new AgentToolError('recording is unavailable in this editor')
  return r
}

type Args = Record<string, unknown>

function interval(ctx: AgentToolContext, args: Args) {
  const r = recorder(ctx)
  const h = r.history
  const from = optNum(args, 'from') ?? h.start
  const to = optNum(args, 'to') ?? h.end
  if (!h.count || from > to || from < h.start || to > h.end) throw new AgentToolError('check the retained interval with inspect_recording')
  return { r, h, from, to }
}

function sampledSeries(ctx: AgentToolContext, args: Args, signalName?: string, cargoId?: number) {
  const { h, from, to } = interval(ctx, args)
  const part = optStr(args, 'part')
  const points = []
  for (const { time, decoder, gap } of h.range(from, to)) {
    if (points.length >= 500) return { points, nextFrom: time }
    const watch = decoder.watch()
    const value = signalName === undefined ? decoder.position(cargoId!) : part ? decoder.tag(part, signalName) : Object.hasOwn(watch, signalName) ? watch[signalName] : null
    points.push({ time, value: value ?? null, gap })
  }
  return { points }
}

const CHANGES_SHOWN = 500

function exactHistory(ctx: AgentToolContext, args: Args, name: string) {
  const tags = recorder(ctx).tags
  if (!tags?.has(name)) return null
  const part = optStr(args, 'part')
  const from = optNum(args, 'from') ?? tags.exactFrom
  const to = optNum(args, 'to') ?? Infinity
  if (from > to) throw new AgentToolError('from is after to')
  if (from < tags.exactFrom) throw new AgentToolError(`the tag history is exact from ${tags.exactFrom} s: ask from there`)
  const at = tags.valueAt(name, from, part)
  const changes = tags.changesOf(name, from, to, part).filter((c) => c.t > from)
  const shown = changes.slice(0, CHANGES_SHOWN)
  return {
    exact: true,
    from,
    valueAtFrom: at?.value ?? null,
    changes: shown.map((c) => ({ time: c.t, value: c.value, ...(c.part !== undefined && part === undefined ? { part: c.part } : {}) })),
    ...(changes.length > shown.length ? { nextFrom: shown[shown.length - 1]!.t } : {}),
  }
}

function signalHistory(ctx: AgentToolContext, args: Args, name: string) {
  if (args.source !== 'plc') {
    const result = exactHistory(ctx, args, name)
    if (result) return result
    if (optStr(args, 'part')) return sampledSeries(ctx, args, name)
  }
  const scans = recorder(ctx).history.scans
  const sample = scans.read(name, optNum(args, 'from'), optNum(args, 'to'), optNum(args, 'afterScan'))
  if (!sample) {
    if (args.source === 'plc') throw new AgentToolError('No complete PLC scan history for this selection. Check inspect_recording().scans.ranges.')
    return sampledSeries(ctx, args, name)
  }
  const { changes, ...range } = sample
  const shown = changes.slice(0, CHANGES_SHOWN)
  const last = shown.at(-1)
  return {
    exact: true,
    source: 'plc',
    ...range,
    changes: shown.map((c) => ({ time: c.t, scan: c.scan, value: c.value })),
    ...(changes.length > shown.length && last && { nextFrom: last.t, nextScan: last.scan }),
  }
}

const STATE_PARTS = ['plc', 'cargo', 'parts', 'tags', 'interventions'] as const
type StatePart = (typeof STATE_PARTS)[number]

function list<T>(args: Args, key: string, item: 'number' | 'string'): T[] | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== item)) throw new AgentToolError(`${key} must be a list of ${item}s`)
  return v as T[]
}

function boundaryTags(ctx: AgentToolContext, t: number, match: string | undefined) {
  const r = recorder(ctx)
  const tags = r.tags
  if (!tags || t < tags.exactFrom || t > r.history.end) return { unavailable: `the tag history is exact from ${tags?.exactFrom ?? '?'} s to ${r.history.end} s` }
  const m = match?.toLowerCase()
  const commands: Record<string, unknown> = {}
  const written: Record<string, Record<string, unknown>> = {}
  let total = 0
  for (const c of tags.clip(t, t).start) {
    if (m && !c.tag.toLowerCase().includes(m)) continue
    if (total++ >= 200) continue
    if (c.part === undefined) commands[c.tag] = c.value
    else (written[c.part] ??= {})[c.tag] = c.value
  }
  return { commands, written, ...(total > 200 ? { total } : {}) }
}

function sampledAtTime(ctx: AgentToolContext, time: number, cargoId?: number, partId?: string) {
  const r = recorder(ctx)
  const sample = r.history.sample(time)
  if (!sample) throw new AgentToolError('time outside recording')
  const { frame, watch, gap } = sample
  const bodies = recordedBodies(frame, cargoId, 200)
  const exact = partId !== undefined && r.tags !== undefined && time >= r.tags.exactFrom
  return {
    time,
    gap,
    watch,
    scanValues: r.history.scans.at(time),
    count: frame.count,
    bodies,
    ...(partId && {
      tags: exact ? r.tags!.partTagsAt(partId, time) : frame.tags?.[partId],
      ...(exact ? { tagsExact: true } : {}),
      joints: frame.joints?.[partId],
      speed: frame.conveyorSpeeds?.[partId],
    }),
  }
}

async function stateAtTimes(ctx: AgentToolContext, args: Args) {
  const times = list<number>(args, 'times', 'number')
  if (!times?.length || times.length > 20) throw new AgentToolError('times: 1 to 20 simulation times in seconds')
  if (optBool(args, 'sampled') === true) {
    const cargoIds = list<number>(args, 'cargo', 'number')
    const partIds = list<string>(args, 'parts', 'string')
    const singlePart = optStr(args, 'part') ?? partIds?.[0]
    const singleCargo = cargoIds?.[0]
    return times.length === 1 ? sampledAtTime(ctx, times[0]!, singleCargo, singlePart) : { states: times.map((t) => sampledAtTime(ctx, t, singleCargo, singlePart)) }
  }
  const include = new Set(list<StatePart>(args, 'include', 'string') ?? STATE_PARTS)
  for (const k of include) if (!STATE_PARTS.includes(k)) throw new AgentToolError(`include: one of ${STATE_PARTS.join(', ')}`)
  const match = optStr(args, 'match')
  const probe: StateProbe = {
    times,
    include: { plc: include.has('plc'), cargo: include.has('cargo'), parts: include.has('parts'), interventions: include.has('interventions') },
    ...(list<string>(args, 'variables', 'string') ? { variables: list<string>(args, 'variables', 'string') } : {}),
    ...(match ? { match } : {}),
    ...(list<number>(args, 'cargo', 'number') ? { cargo: list<number>(args, 'cargo', 'number') } : {}),
    ...(list<string>(args, 'parts', 'string') ? { parts: list<string>(args, 'parts', 'string') } : {}),
    ...(optNum(args, 'window') !== undefined ? { window: optNum(args, 'window') } : {}),
  }
  const replayed = Object.values(probe.include).some(Boolean)
  if (!replayed) return { states: [...new Set(times)].sort((a, b) => a - b).map((time) => ({ time, tags: boundaryTags(ctx, time, match) })) }
  const result = (await runQuery(ctx, undefined, undefined, undefined, probe)) as { states: { time: number }[] }
  if (include.has('tags')) for (const s of result.states) Object.assign(s, { tags: boundaryTags(ctx, s.time, match) })
  return result
}

export function recordedStimuli(ctx: AgentToolContext, duration?: number) {
  return runQuery(ctx, undefined, undefined, { duration }) as Promise<ReturnType<typeof import('../../sim/runStimuli').runStimuli>>
}

/** Temporarily display a recorded frame for capture_view({ time }). */
export function captureRecordedFrame<T>(ctx: AgentToolContext, time: number, capture: () => Promise<T>): Promise<T> {
  return recorder(ctx).capture(time, capture)
}

function runQuery(ctx: AgentToolContext, offset?: number, program?: RetestProgram, stimuli?: { duration?: number }, probe?: StateProbe): Promise<unknown> {
  const sim = needController(ctx).sim
  if (!sim || ctx.store.getState().liveFollowing) throw new AgentToolError('A local run is required')
  const epoch = sim.runEpoch
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const native = (globalThis as { __oipNative?: { token: string } }).__oipNative
    const worker =
      offset === undefined && !stimuli
        ? native
          ? nativePipe(native.token, 'replay')
          : new Worker(new URL('../../sim/replay.worker.ts', import.meta.url), { type: 'module' })
        : null
    const timer = setTimeout(() => finish(null, 'Replay timed out'), worker ? 270000 : 10000)
    const finish = (value: unknown, error?: string) => {
      clearTimeout(timer)
      worker?.terminate()
      port1.close()
      if (epoch !== sim.runEpoch) error = 'The run or project changed during replay'
      if (error || !value) reject(new AgentToolError(error || 'No recorded inputs. Enable recording before Play.'))
      else resolve(value)
    }
    try {
      if (worker) {
        worker.onmessage = (e) => finish(e.data.value, e.data.error)
        worker.onerror = (e) => finish(null, e.message || 'Could not start the replay worker')
        worker.postMessage({ analysis: true, port: port1, program, probe }, [port1])
      } else port1.onmessage = (e) => finish(e.data)
      sim.sendRun(port2, offset, stimuli)
    } catch (err) {
      finish(null, String(err))
    }
  })
}

const numeric = { type: 'number' }

export const inspectRecording: AgentTool = {
  name: 'inspect_recording',
  description:
    'Inspect the current or last recorded run. With no query args: retained bounds, Watch coverage and scan ranges (pass includeInputs=true + offset for recorded inputs). ' +
    'Pass times ([...], up to 20 s) for exact replayed state (or sampled=true for fast recorded frames), signal for a tag/variable history, or trajectory (cargo id) for positions over time.',
  inputSchema: {
    type: 'object',
    properties: {
      includeInputs: { type: 'boolean', description: 'return ordered recorded run inputs instead of summary info' },
      offset: { type: 'integer', minimum: 0, description: 'with includeInputs: pagination offset' },
      times: { type: 'array', items: numeric, minItems: 1, maxItems: 20, description: 'sim times (s) to read state at' },
      sampled: { type: 'boolean', description: 'with times: read fast sampled frames instead of exact replay' },
      include: { type: 'array', items: { type: 'string', enum: [...STATE_PARTS] }, description: 'with times: plc, cargo, parts, tags, interventions' },
      variables: { type: 'array', items: { type: 'string' }, description: 'with times: explicit PLC variables / block members (e.g. T1.ET)' },
      match: { type: 'string', description: 'with times: substring filter for variable/tag names' },
      cargo: { type: 'array', items: numeric, description: 'with times: cargo ids to filter' },
      parts: { type: 'array', items: { type: 'string' }, description: 'with times: part ids to include beams/joints/speed/lamps' },
      window: { ...numeric, description: 'with times: seconds before t for interventions (default 5)' },
      signal: { type: 'string', description: 'signal / Watch variable name to read history over [from, to]' },
      part: { type: 'string', description: 'with signal or sampled times: filter to one part id' },
      source: { type: 'string', enum: ['plc'], description: 'with signal: require PLC scan history' },
      afterScan: { ...numeric, description: 'with signal: continue scan pagination' },
      trajectory: { ...numeric, description: 'cargo id to read recorded [x,y,z] positions over [from, to]' },
      from: numeric,
      to: numeric,
    },
    additionalProperties: false,
  },
  run: (ctx, args) => {
    const modes = [args.includeInputs === true, args.times !== undefined, args.signal !== undefined, args.trajectory !== undefined].filter(Boolean).length
    if (modes > 1) throw new AgentToolError('Choose at most one of includeInputs, times, signal or trajectory')
    if (args.includeInputs === true) {
      const offset = optNum(args, 'offset') ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new AgentToolError('offset must be a nonnegative integer')
      return runQuery(ctx, offset)
    }
    if (args.times !== undefined) return stateAtTimes(ctx, args)
    if (args.signal !== undefined) return signalHistory(ctx, args, str(args, 'signal'))
    if (args.trajectory !== undefined) {
      const id = optNum(args, 'trajectory')
      if (id === undefined) throw new AgentToolError('trajectory must be a cargo id number')
      return sampledSeries(ctx, args, undefined, id)
    }
    return recorder(ctx).info()
  },
}

export const retestRun: AgentTool = {
  name: 'retest_run',
  description:
    'Verify the recorded baseline in isolation, then (unless baselineOnly=true) re-run the recorded machine and inputs with the current editor PLC program to compare outcomes.',
  inputSchema: {
    type: 'object',
    properties: { baselineOnly: { type: 'boolean', description: 'only verify baseline reproduction without testing the current editor program' } },
    additionalProperties: false,
  },
  run(ctx, args) {
    if (optBool(args, 'baselineOnly') === true) return runQuery(ctx)
    assertTextRuns(ctx.store)
    const s = ctx.store.getState()
    if (!isKnownDialect(s.stDialect)) throw new AgentToolError(dialectRefusal(s.stDialect))
    if (!s.stProgram.trim()) throw new AgentToolError('The editor has no PLC program to retest')
    return runQuery(ctx, undefined, { source: s.stProgram, controller: s.controller, scanMs: s.stScanMs, mainName: s.externalPlc.mainName })
  },
}

export const recordingTools: AgentTool[] = [inspectRecording, retestRun]
