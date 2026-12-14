// The run's state at chosen times, read from a replay of its log (reproduce.ts): what the recording does not keep,
// such as a program's timers and counters, a body's velocity and what it touches. All times are read in one replay,
// which stops at the first checkpoint past the last of them.

import { watchHas, watchKeysOf, type WatchValue } from '../core/watchTable'
import type { PlcGroup } from './plcGroup'
import { reproduce, type ReplayReport } from './reproduce'
import type { RunInput } from './runInputs'
import type { RunLog } from './runLog'
import type { JoltModule, SimWorld } from './world'

/** What to read at each time. Absent parts of `include` are left out of the answer. */
export interface StateProbe {
  /** simulation seconds, at most MAX_TIMES */
  times: number[]
  include: { plc?: boolean; cargo?: boolean; parts?: boolean; interventions?: boolean }
  /** program variables to read by name, including a block instance's members (`T1.ET`, `Count.CV`) */
  variables?: string[]
  /** keep the listed variables, inputs and outputs whose name contains this text (case ignored) */
  match?: string
  /** cargo ids; all cargo, up to the limit, when absent */
  cargo?: number[]
  /** part ids to read in full; without them, the tags each part wrote */
  parts?: string[]
  /** how far back interventions are listed, in seconds */
  window?: number
}

export const MAX_TIMES = 20
const LISTED = 200
const CARGO_SHOWN = 100
const PARTS_SHOWN = 100
const INTERVENTIONS_SHOWN = 40

type Value = number | boolean | string | null
const plain = (v: WatchValue | undefined): Value => (v === undefined ? null : typeof v === 'bigint' ? String(v) : (v as Value))
const round = (v: number) => Math.round(v * 1e4) / 1e4

/** the names containing `match`, at most LISTED of them, and how many matched when that was more */
function listed(names: readonly string[], match: string | undefined, read: (name: string) => Value) {
  const m = match?.toLowerCase()
  const values: Record<string, Value> = {}
  let total = 0
  for (const name of names) {
    if (m && !name.toLowerCase().includes(m)) continue
    if (total++ < LISTED) values[name] = read(name)
  }
  return total > LISTED ? { values, total } : { values }
}

function plcState(plc: PlcGroup | null, probe: StateProbe) {
  if (!plc) return null
  const shot = plc.snapshot()
  const watch = shot.watch as Readonly<Record<string, WatchValue>>
  const named: Record<string, Value> = {}
  const missing: string[] = []
  for (const name of probe.variables ?? []) {
    if (watchHas(watch, name)) named[name] = plain(watch[name])
    else missing.push(name)
  }
  const record = (r: Readonly<Record<string, Value>>) => listed(Object.keys(r), probe.match, (k) => r[k] ?? null)
  return {
    ...(probe.variables?.length ? { variables: named } : { listed: listed(watchKeysOf(watch), probe.match, (k) => plain(watch[k])) }),
    ...(missing.length ? { missing } : {}),
    inputs: record(shot.inputs),
    outputs: record(shot.outputs),
  }
}

function cargoState(world: SimWorld, probe: StateProbe) {
  const frame = world.frame()
  const { ids, velocities } = world.cargoVelocities()
  const contacts = world.cargoContacts()
  const wanted = probe.cargo ? new Set(probe.cargo) : null
  const vel = new Map<number, number>()
  for (let i = 0; i < ids.length; i++) vel.set(ids[i]!, i)
  const bodies: { id: number; part?: string; position: number[]; rotation: number[]; velocity: number[] | null; touching: string[] }[] = []
  let total = 0
  for (let i = 0; i < frame.count; i++) {
    const id = frame.ids[i]!
    if (wanted && !wanted.has(id)) continue
    if (total++ >= CARGO_SHOWN) continue
    const v = vel.get(id)
    const part = frame.partIds[i]
    bodies.push({
      id,
      ...(part ? { part } : {}),
      position: Array.from(frame.positions.subarray(3 * i, 3 * i + 3), round),
      rotation: Array.from(frame.quats.subarray(4 * i, 4 * i + 4), round),
      velocity: v === undefined ? null : Array.from(velocities.subarray(3 * v, 3 * v + 3), round),
      touching: contacts.get(id) ?? [],
    })
  }
  const absent = wanted ? [...wanted].filter((id) => !bodies.some((b) => b.id === id)) : []
  return { count: frame.count, bodies, ...(total > CARGO_SHOWN ? { shown: CARGO_SHOWN } : {}), ...(absent.length ? { absent } : {}) }
}

function partsState(world: SimWorld, probe: StateProbe) {
  const f = world.frame()
  if (!probe.parts?.length) {
    const tags = f.tags ?? {}
    const ids = Object.keys(tags)
    const shown = Object.fromEntries(ids.slice(0, PARTS_SHOWN).map((id) => [id, tags[id]]))
    return { tags: shown, ...(ids.length > PARTS_SHOWN ? { total: ids.length } : {}) }
  }
  const out: Record<string, unknown> = {}
  for (const id of probe.parts) {
    out[id] = {
      tags: f.tags?.[id] ?? {},
      ...(f.beamHits?.[id] ? { beams: f.beamHits[id] } : {}),
      ...(f.joints?.[id] ? { joints: f.joints[id] } : {}),
      ...(f.conveyorSpeeds?.[id] !== undefined ? { speed: f.conveyorSpeeds[id] } : {}),
      ...(f.values?.[id] ? { values: f.values[id] } : {}),
      ...(f.lamps?.[id] ? { lamps: f.lamps[id] } : {}),
    }
  }
  return out
}

/** What an input did, in a line an agent can read: its kind and what it acted on. */
function target(input: RunInput): string {
  switch (input.type) {
    case 'moveBody': case 'freezeBody': case 'holdBody': case 'setHoldTarget': case 'usePart': case 'dispense': case 'adopt':
      return input.partId
    case 'grabBody': case 'setGrabbedPose': case 'releaseBody':
      return `cargo ${input.bodyId}`
    case 'forceTag':
      return `${input.name}=${String(input.value)}`
    case 'setTags': return Object.keys(input.tags).join(', ')
    case 'setForces': return Object.keys(input.forces).join(', ') || '(released)'
    case 'writePlcVars': return Object.keys(input.values).join(', ')
    case 'updatePatch': return input.changes.map(([, p]) => p.id).join(', ')
    case 'setScanPeriod': return `${input.periodSec * 1000} ms`
    case 'runProgram': return input.runs.map((r) => r.controller ?? 'default controller').join(', ')
    default: return ''
  }
}

/** The person's and other programs' inputs in the `window` seconds up to `step`, repeats of one kind on one target
 *  folded into a row with a count (a drag is many moves). Tag ownership is left out: the run sets it up, nobody does it. */
function interventions(log: RunLog, step: number, window: number) {
  const from = step - Math.round(window * log.hz)
  const rows: { time: number; until?: number; type: string; target: string; count?: number }[] = []
  for (const { step: s, input } of log.inputs) {
    if (s > step) break
    if (s < from || input.type === 'setDrivenTags') continue
    const t = target(input)
    const last = rows[rows.length - 1]
    if (last && last.type === input.type && last.target === t) {
      last.count = (last.count ?? 1) + 1
      if (s / log.hz !== last.time) last.until = s / log.hz
    } else rows.push({ time: s / log.hz, type: input.type, target: t })
  }
  return rows.length > INTERVENTIONS_SHOWN ? { rows: rows.slice(-INTERVENTIONS_SHOWN), earlier: rows.length - INTERVENTIONS_SHOWN } : { rows }
}

/** whether a probe reads anything only a replay has: interventions come from the log alone */
export function probeReplays(probe: StateProbe): boolean {
  return !!(probe.include.plc || probe.include.cargo || probe.include.parts)
}

/** One time's state: the parts `include` asked for, and whether a checkpoint vouches for it (absent without a replay). */
export interface StateAtTime {
  time: number
  step: number
  verified?: boolean
  [read: string]: unknown
}

export interface StateAtResult {
  hz: number
  endTime: number
  cutoff?: RunLog['cutoff']
  /** the simulation time of the checkpoint where the replay first differed from the recorded run */
  divergedBy?: number
  states: StateAtTime[]
}

export function stateAt(jolt: JoltModule | null, log: RunLog, probe: StateProbe): StateAtResult {
  if (!probe.times.length || probe.times.length > MAX_TIMES) throw new Error(`Ask for 1 to ${MAX_TIMES} times`)
  const steps = [...new Set(probe.times.map((t) => Math.round(t * log.hz)))].sort((a, b) => a - b)
  const endTime = log.end / log.hz
  if (steps[0]! < 0 || steps[steps.length - 1]! > log.end) {
    throw new Error(`Exact replay covers 0 to ${endTime} s${log.cutoff ? ` (recording stopped: ${log.cutoff})` : ''}`)
  }
  if (!probeReplays(probe)) {
    return { hz: log.hz, endTime, states: steps.map((step) => ({ time: step / log.hz, step, interventions: interventions(log, step, probe.window ?? 5) })) }
  }
  if (!jolt) throw new Error('Replay needs the physics engine')
  const last = steps[steps.length - 1]!
  // the checkpoint that vouches for the last state read, or the end, whose hash is compared too
  const stopAt = log.checks.find((c) => c.step >= last)?.step ?? log.end
  const states: StateAtTime[] = []
  const report: ReplayReport = {}
  const result = reproduce(jolt, log, report, true, {
    steps,
    stopAt,
    at(step, world, plc) {
      const inc = probe.include
      states.push({
        time: step / log.hz,
        step,
        ...(inc.plc ? { plc: plcState(plc, probe) } : {}),
        ...(inc.cargo ? { cargo: cargoState(world, probe) } : {}),
        ...(inc.parts ? { parts: partsState(world, probe) } : {}),
        ...(inc.interventions ? { interventions: interventions(log, step, probe.window ?? 5) } : {}),
      })
    },
  })
  // A difference is found at a checkpoint, and began after the checkpoint before it: a state read up to that one
  // is vouched for.
  const differs = Math.min(report.firstPlcDifference ?? Infinity, report.firstWorldDifference ?? Infinity)
  let sound = -1
  for (const c of log.checks) if (c.step < differs) sound = c.step
  if (differs === Infinity) sound = result.step
  for (const s of states) s.verified = s.step <= sound
  return {
    hz: log.hz,
    endTime,
    ...(log.cutoff ? { cutoff: log.cutoff } : {}),
    ...(differs !== Infinity ? { divergedBy: differs / log.hz } : {}),
    states,
  }
}
