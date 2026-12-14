import { aimCameraAt } from '../controller/aimCamera'
import { ReplayRefused } from '../controller/recording'
import { dialectRefusal, isKnownDialect } from '../../core/dialect'
import type { RetestProgram } from '../../sim/retest'
import type { StateProbe } from '../../sim/stateAt'
import { AgentToolError, assertTextRuns, needController, optNum, optStr, str, type AgentTool, type AgentToolContext } from './toolKit'
import { captureView } from './viewTools'

function recorder(ctx: AgentToolContext) {
  const r = needController(ctx).recording
  if (!r) throw new AgentToolError('recording is unavailable in this editor')
  return r
}

type Args = Record<string, unknown>
function required(args: Args, key: string) {
  const value = optNum(args, key)
  if (value === undefined) throw new AgentToolError('missing ' + key)
  return value
}

function interval(ctx: AgentToolContext, args: Args) {
  const r = recorder(ctx)
  const h = r.history
  const from = optNum(args, 'from') ?? h.start
  const to = optNum(args, 'to') ?? h.end
  if (!h.count || from > to || from < h.start || to > h.end) throw new AgentToolError('check the retained interval with get_recording')
  return { r, h, from, to }
}

function history(ctx: AgentToolContext, args: Args, signal: boolean) {
  const { h, from, to } = interval(ctx, args)
  const part = optStr(args, 'part')
  const name = signal ? str(args, 'name') : ''
  const id = signal ? 0 : required(args, 'cargo')
  const points = []
  for (const { time, decoder, gap } of h.range(from, to)) {
    if (points.length >= 500) return { points, nextFrom: time }
    const watch = decoder.watch()
    const value = !signal ? decoder.position(id) : part ? decoder.tag(part, name)
      : Object.hasOwn(watch, name) ? watch[name] : null
    points.push({ time, value: value ?? null, gap })
  }
  return { points }
}

/** How many changes one call returns. */
const CHANGES_SHOWN = 500

// A tag at the parts' boundary has its every change recorded (core/live/tagChanges.ts): answer from that, exactly,
// and leave the sampled frames to the program's own variables.
function exactHistory(ctx: AgentToolContext, args: Args) {
  const tags = recorder(ctx).tags
  const name = str(args, 'name')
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

const STATE_PARTS = ['plc', 'cargo', 'parts', 'tags', 'interventions'] as const
type StatePart = (typeof STATE_PARTS)[number]

function list<T>(args: Args, key: string, item: 'number' | 'string'): T[] | undefined {
  const v = args[key]
  if (v === undefined) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== item)) throw new AgentToolError(`${key} must be a list of ${item}s`)
  return v as T[]
}

// Every tag at the parts' boundary at time t, from the exact history: what the controllers commanded (no part) and
// what each part wrote. No replay is needed for these.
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

async function stateAtTimes(ctx: AgentToolContext, args: Args) {
  const times = list<number>(args, 'times', 'number')
  if (!times?.length || times.length > 20) throw new AgentToolError('times: 1 to 20 simulation times in seconds')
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

const numeric = { type: 'number' }
const part = { type: 'string' }
const range = { from: numeric, to: numeric }
const schema = (properties: Args, required: string[] = []) => ({ type: 'object', properties, required, additionalProperties: false })

export function recordedStimuli(ctx: AgentToolContext, duration?: number) {
  return runQuery(ctx, undefined, undefined, { duration }) as Promise<ReturnType<typeof import('../../sim/runStimuli').runStimuli>>
}

function runQuery(ctx: AgentToolContext, offset?: number, program?: RetestProgram, stimuli?: { duration?: number }, probe?: StateProbe): Promise<unknown> {
  const sim = needController(ctx).sim
  if (!sim || ctx.store.getState().liveFollowing) throw new AgentToolError('A local run is required')
  const epoch = sim.runEpoch
  return new Promise((resolve, reject) => {
    const { port1, port2 } = new MessageChannel()
    const worker = offset === undefined && !stimuli ? new Worker(new URL('../../sim/replay.worker.ts', import.meta.url), { type: 'module' }) : null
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
        worker.onmessage = e => finish(e.data.value, e.data.error)
        worker.onerror = e => finish(null, e.message || 'Could not start the replay worker')
        worker.postMessage({ port: port1, program, probe }, [port1])
      } else port1.onmessage = e => finish(e.data)
      sim.sendRun(port2, offset, stimuli)
    } catch (err) {
      finish(null, String(err))
    }
  })
}

export const recordingTools: AgentTool[] = [
  {
    name: 'get_run_inputs',
    description: 'List inputs in application order for the current or last recorded run, including interventions, PLC writes and program changes. Steps count completed physics steps. Continue with nextOffset. A cutoff means only the prefix through endTime is available.',
    inputSchema: schema({ offset: { type: 'integer', minimum: 0 } }),
    run(ctx, args) {
      const offset = optNum(args, 'offset') ?? 0
      if (!Number.isSafeInteger(offset) || offset < 0) throw new AgentToolError('offset must be a nonnegative integer')
      return runQuery(ctx, offset)
    },
  },
  {
    name: 'reproduce_run',
    description: 'Re-run the recorded scene, original program and inputs in isolation. Check verified, cutoff and the first mismatching step. Baseline includes up to 50 flow events. Verification compares observable checkpoints, not test assertions.',
    inputSchema: schema({}),
    run: ctx => runQuery(ctx),
  },
  {
    name: 'retest_run',
    description: 'Verify the recorded baseline, then run the current editor PLC program on the recorded machine and wiring. Compare retest events and first differing checkpoint steps. Later program edits and unstable cargo targets are skipped and reported. Differences are expected. A verified baseline does not mean a fix passed.',
    inputSchema: schema({}),
    run(ctx) {
      assertTextRuns(ctx.store)
      const s = ctx.store.getState()
      if (!isKnownDialect(s.stDialect)) throw new AgentToolError(dialectRefusal(s.stDialect))
      if (!s.stProgram.trim()) throw new AgentToolError('The editor has no PLC program to retest')
      return runQuery(ctx, undefined, { source: s.stProgram, controller: s.controller, scanMs: s.stScanMs, mainName: s.externalPlc.mainName })
    },
  },
  {
    name: 'get_state_at_time',
    description: 'The exact state of the recorded run at up to 20 times in simulation seconds, all from one replay of its recorded inputs ' +
      '(e.g. times [14.8, 14.825] just before a box fell). `include` picks what to read, all by default: ' +
      '`plc` the program variables (name `variables` to read block members such as T1.ET or Count.CV, which are not listed) and the ' +
      'process inputs and outputs; `cargo` each body\'s position, rotation, velocity and what it touches (pass `cargo` ids to narrow, ' +
      'up to 100 bodies); `parts` the tags each part wrote, or for the ids in `parts` also its beams, joints, speed and lamps; ' +
      '`tags` every tag between the parts and the controllers (commands and what parts wrote), read from the exact tag history ' +
      'without a replay; `interventions` what the person or another program did in the `window` seconds before (default 5). ' +
      '`match` keeps names containing that text. A time is rounded to its step. `verified: false` on a state, or `divergedBy`, means ' +
      'the replay stopped matching the recorded run, so that state may not be what happened. Asking only for tags or ' +
      'interventions answers at once; anything else replays the run from its start, usually many times faster than real time.',
    inputSchema: schema({
      times: { type: 'array', items: numeric, minItems: 1, maxItems: 20 },
      include: { type: 'array', items: { type: 'string', enum: [...STATE_PARTS] } },
      variables: { type: 'array', items: { type: 'string' } },
      match: { type: 'string' },
      cargo: { type: 'array', items: numeric },
      parts: { type: 'array', items: { type: 'string' } },
      window: numeric,
    }, ['times']),
    run: (ctx, args) => stateAtTimes(ctx, args),
  },
  {
    name: 'get_recording',
    description: 'Read retained simulation seconds (start, end), frame count, memory use and Watch names sampled in the current or last run, ' +
      'and `tagChanges`: how many exact tag changes are kept and the time they are exact from. ' +
      'Check start before asking about an early time: history older than ten minutes, or past the memory budget, is dropped. ' +
      'Only the editor records; test-project and check-flow have --trace and --cargo instead.',
    inputSchema: schema({}),
    run: ctx => recorder(ctx).info(),
  },
  {
    name: 'inspect_at_time',
    description: 'Read recorded positions, rotations and sampled Watch values at time in simulation seconds. Specify cargo for one body or ' +
      'part for its tags, joints and speed. A part\'s tags are exact (`tagsExact: true`) where the tag history covers the time. Up to 200 bodies.',
    inputSchema: schema({ time: numeric, cargo: numeric, part }, ['time']),
    run(ctx, args) {
      const time = required(args, 'time')
      const r = recorder(ctx)
      const sample = r.history.sample(time)
      if (!sample) throw new AgentToolError('time outside recording')
      const { frame, watch, gap } = sample
      const id = optNum(args, 'cargo')
      const p = optStr(args, 'part')
      const bodies = []
      for (let i = 0; i < frame.count && bodies.length < 200; i++) {
        if (id !== undefined && frame.ids[i] !== id) continue
        bodies.push({ id: frame.ids[i], part: frame.partIds?.[i], position: Array.from(frame.positions.subarray(3*i, 3*i+3)),
          rotation: Array.from(frame.quats.subarray(4*i, 4*i+4)) })
      }
      const exact = p !== undefined && r.tags !== undefined && time >= r.tags.exactFrom
      return { time, gap, watch, count: frame.count, bodies,
        ...(p && { tags: exact ? r.tags!.partTagsAt(p, time) : frame.tags?.[p], ...(exact ? { tagsExact: true } : {}),
          joints: frame.joints?.[p], speed: frame.conveyorSpeeds?.[p] }) }
    },
  },
  {
    name: 'get_trajectory',
    description: 'Recorded cargo positions [x,y,z] in metres, null when absent. Simulation seconds, 500 samples per call. Continue from nextFrom.',
    inputSchema: schema({ ...range, cargo: numeric }, ['cargo']),
    run: (ctx, args) => history(ctx, args, false),
  },
  {
    name: 'get_signal_history',
    description: 'A signal over the recorded run, in simulation seconds. A tag between the parts and the controllers (a sensor, a motor ' +
      'or gate command, any tag a part writes or reads) is exact: `exact: true`, its value at `from` and every change after it, to the step. ' +
      'Pass part to keep the tags that part wrote. Any other name is a Watch value sampled about 20 times a second, so a short pulse can be ' +
      'missed: `points`, null when unavailable; for every change of a program variable, scan by scan, use trace_tags. ' +
      '500 changes or samples per call. Continue from nextFrom.',
    inputSchema: schema({ ...range, name: part, part }, ['name']),
    run: (ctx, args) => exactHistory(ctx, args) ?? history(ctx, args, true),
  },
  {
    name: 'capture_at_time',
    description: 'Temporarily display a recorded frame at time in simulation seconds and take a picture with the current camera. Restores the view and leaves physics alone.',
    inputSchema: schema({ time: numeric }, ['time']),
    run: (ctx, args) => recorder(ctx).capture(required(args, 'time'), async () => captureView.run(ctx, { from: 'current', keepCamera: true })),
  },
  {
    name: 'show_replay_at',
    description: 'Show the person a recorded moment: pauses a running simulation and opens the replay strip at time in simulation seconds, ' +
      'as the Events dock\'s rewind button does. Pass cargo to turn the camera onto that body. The person leaves with Return to live or Resume. ' +
      'To look at a moment yourself without moving their view, use capture_at_time.',
    inputSchema: schema({ time: numeric, cargo: numeric }, ['time']),
    run(ctx, args) {
      const r = recorder(ctx)
      const time = required(args, 'time')
      if (ctx.store.getState().liveFollowing) throw new AgentToolError('the editor is following a shared run, which has no recording here')
      const sample = r.history.sample(time)
      if (!sample) throw new AgentToolError('time outside recording: check the retained interval with get_recording')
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
    },
  },
  {
    name: 'export_recording',
    description: 'Save run.oiprec for the person: the editor offers it as a download (a save dialog in the desktop app). ' +
      'You cannot read the file; ask about the run with inspect_at_time, get_trajectory and get_signal_history. ' +
      'Optional from and to limit the clip in simulation seconds. `replay: true` adds the run\'s input log, which holds the ' +
      'project, its part code and its PLC program, so `npm run replay-recording -- run.oiprec` can replay the file exactly; ' +
      'pass it only when the person wants a replayable file.',
    inputSchema: schema({ ...range, replay: { type: 'boolean' } }),
    async run(ctx, args) {
      const { r, from, to } = interval(ctx, args)
      const replay = args.replay === true
      let bytes: number
      try {
        bytes = await r.save(from, to, replay)
      } catch (err) {
        if (err instanceof ReplayRefused) throw new AgentToolError(`cannot save replay data: ${err.message} (recording was off at Play)`)
        throw err
      }
      if (!bytes) throw new AgentToolError('no samples in that interval')
      return { file: 'run.oiprec', bytes, savedBy: 'the person', ...(replay ? { replayable: true } : {}) }
    },
  },
]
