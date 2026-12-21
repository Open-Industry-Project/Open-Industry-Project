// The host validates test files, supplies samples and formats diagnostics.
// engine/observations owns predicate evaluation, time windows and verdicts.

import { observer, restoreRows, resultRows, testTiming, writeSample } from '../observationModule'
import { testActions, type TestAction } from './testActions'
import { isWideDigits } from '../watchTable'
import { timeLiteralMs } from '../iecDuration'

/** A value a spec states: an input, a fault, a literal a check compares against. */
export type TestValue = number | boolean

/** A value a sample holds for a tag. A 64-bit integer past 2^53 is its decimal digits (core/watchTable.ts
 *  `wideValue`), and a STRING variable is its text, so a sample can hold a string where a spec cannot state one. */
export type SampleValue = TestValue | string

/** A 64-bit integer past 2^53 as a check states it: its decimal digits in quotes ("117095789334888449"). JSON reads
 *  the bare number as the nearest one a number holds, which is a different value. */
export type WideLiteral = string

/** A scheduled stimulus: set `tag` to `value` at simulated time `at` (persists until re-set). */
/** Text as a spec states it: `{"text": "LOT-7A"}`, for a tag a STRING variable holds. Its own form because a bare
 *  quoted value is a 64-bit integer's digits ({@link WideLiteral}), which is what a numeric barcode looks like. */
export interface TestText {
  text: string
}

export function isTestText(v: unknown): v is TestText {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && typeof (v as { text?: unknown }).text === 'string' && Object.keys(v).length === 1
}

export interface TestInput {
  at: number
  tag: string
  value: TestValue | TestText
}

/**
 * An operator's Use of a part during the run: a press of its button, a pull of its door, as the pilot's Use key does
 * it. The part's script reads it as `ctx.used()` on the step at `at`. What a tag cannot do: an E-stop, a gate or a
 * selector is a hand state of the part, not a signal the program or a test writes.
 */
export interface TestUse {
  at: number
  part: string
  /** one of the part's hand-device links (useLinks): the press is on that device, read as ctx.used('<link>') */
  link?: string
}

/**
 * What fails. Each kind is a real failure, applied where that failure happens on a real line:
 *  - `sensorStuck`: the device's BOOL outputs read `value` to the PLC whatever the device senses (a failed
 *    photo eye, a broken wire). The part itself still senses; only what reaches the program is stuck.
 *  - `actuatorDead`: the device never receives the PLC's commands (a tripped motor, a failed valve): its
 *    inputs read off (false / 0). The program still believes it commanded the device, which is exactly what
 *    a missing-feedback alarm has to catch.
 *  Both act on every such tag of the device, or with `param` on that one tag param only (one eye of a part with six).
 *  - `commsLoss`: the I/O connection drops, to one device (`part`) or to all of them. Both directions fail at
 *    once, each to the fault state real I/O is configured with (see {@link CommsFaultMode}).
 *  - `jam`: the first loose cargo body inside `zone` while the fault is in effect stops dead where it stands
 *    (pinned, as the Use key pins one), and everything behind it backs up against it under real physics.
 *    `until` clears the jam: the body is released and rides on. A physical fault, not a signal one: no tag is
 *    touched, so the program can only learn of it the way a real one does, from its sensors.
 */
export type FaultKind = 'sensorStuck' | 'actuatorDead' | 'commsLoss' | 'jam'

/**
 * What a signal reads while its connection is down: `off` (false / 0), or `hold` (the last value it had
 * before the loss). Real platforms differ. Remote outputs are usually configured to go off, while one controller
 * family holds its inputs at their last value and another zeroes them. So a test says which machine it models.
 */
export type CommsFaultMode = 'off' | 'hold'

/** When a fault is in effect: from simulated time `at`, until `until` (it clears) or the end of the run. */
interface FaultWindow {
  at: number
  until?: number
}

/**
 * A scheduled fault. A device fault names the device (`part`, a part id), not its tags: the runner resolves
 * which tags it touches from the tag params the part's package declares with a direction, so renaming a tag
 * does not break the test.
 */
export type TestFault =
  | (FaultWindow & { kind: 'actuatorDead'; part: string; param?: string })
  | (FaultWindow & { kind: 'sensorStuck'; part: string; value: boolean; param?: string })
  | (FaultWindow & {
      kind: 'commsLoss'
      /** the one device whose connection drops; omitted = every device (the network itself) */
      part?: string
      /** what the PLC reads from the lost devices (default `off`) */
      inputs?: CommsFaultMode
      /** what the lost devices receive (default `off`) */
      outputs?: CommsFaultMode
      /** a PLC input that reads true while the connection is down: the connection-fault bit a real controller
       *  gives the program, which is how it can tell a lost device from a quiet one */
      statusTag?: string
    })
  | (FaultWindow & {
      kind: 'jam'
      /** where it jams (world metres, inclusive): it catches the first loose body whose centre is in it */
      zone: Zone
    })

/** A fault's name in messages and traces: `actuatorDead(m1)`, `sensorStuck(mdr.eye3Tag)`, `commsLoss(all)`,
 *  `jam([4, 0, -0.5]..[5, 1, 0.5])`. */
export function describeFault(f: TestFault): string {
  if (f.kind === 'jam') return `jam(${fmtVec(f.zone.min)}..${fmtVec(f.zone.max)})`
  if (f.kind !== 'commsLoss' && f.param !== undefined) return `${f.kind}(${f.part}.${f.param})`
  return `${f.kind}(${f.part ?? 'all'})`
}

/** A fault resolved against a scene: the global tag keys it forces and what to, on which side of the PLC. One fault
 *  may resolve to several of these (a comms loss acts on both sides, and on its status bit). */
export interface ResolvedFault {
  fault: TestFault
  /** `toPlc`: what the program reads from the device (sensor side); `toPart`: what the device receives (actuator side) */
  side: 'toPlc' | 'toPart'
  /** the values forced while the fault is in effect; with {@link hold}, only the fallback for a key that had no
   *  value yet when the fault began */
  forced: Readonly<Record<string, TestValue>>
  /** the keys keep the values they had the moment the fault began */
  hold?: boolean
  /** the values forced while the fault is not in effect (a status bit reading false before and after) */
  idle?: Readonly<Record<string, TestValue>>
}

/** Is a fault in effect at `time`? From `at` (inclusive) to `until` (exclusive), the window `inputs` use. */
export function faultActive(f: TestFault, time: number): boolean {
  return !!testTiming().active(time, f.at, f.until ?? Infinity)
}

/**
 * The faults of one run, stepped forward in time. Stateful only for `hold`: a held key keeps what it read the
 * moment its fault began, which only the live table at that moment can say. One instance per run; ask each side
 * at every fault transition, in time order.
 */
export class FaultInjector {
  private readonly held: (Record<string, SampleValue> | null)[]

  constructor(private readonly faults: readonly ResolvedFault[]) {
    this.held = faults.map(() => null)
  }

  /** Held values are immutable. A branch can release its copy independently. */
  capture() {
    const held = this.held.slice()
    return (fresh: FaultInjector) => {
      for (let i = 0; i < held.length; i++) fresh.held[i] = held[i]!
    }
  }

  /** The tag values the faults force on one `side` at `time`. `live` is what that side would read without them (for
   *  `hold`). Idle values first, so a fault in effect outranks them. When two faults force one
   *  key, the later fault's value is used. */
  overrides(side: ResolvedFault['side'], time: number, live: Readonly<Record<string, SampleValue>>): Record<string, SampleValue> {
    const out: Record<string, SampleValue> = {}
    this.faults.forEach((r) => {
      if (r.side === side && r.idle && !faultActive(r.fault, time)) Object.assign(out, r.idle)
    })
    this.faults.forEach((r, i) => {
      if (r.side !== side) return
      if (!faultActive(r.fault, time)) {
        this.held[i] = null
        return
      }
      if (!r.hold) {
        Object.assign(out, r.forced)
        return
      }
      let h = this.held[i]
      if (!h) {
        h = {}
        for (const k of Object.keys(r.forced)) h[k] = live[k] ?? r.forced[k]!
        this.held[i] = h
      }
      Object.assign(out, h)
    })
    return out
  }
}

/** An axis-aligned world-space box in metres. Bounds are inclusive on every axis. */
export interface Zone {
  min: [number, number, number]
  max: [number, number, number]
}

/** Which scalar of a part's pose a {@link PoseProbe} reads. `yaw` is radians about +Y. */
export type PoseAxis = 'x' | 'y' | 'z' | 'yaw'

/**
 * A cargo colour filter: `red` / `green` / `blue` / `yellow` (the dominant channel of a saturated tint, or red and
 * green together over a low blue; see projectProbe.ts `cargoColorName`), or an exact `#rrggbb` tint as the scene
 * authors it (a spawner's `boxColors`, a box's `color`).
 */
export type CargoColorName = 'red' | 'green' | 'blue' | 'yellow'
export type CargoColor = CargoColorName | `#${string}`
const COLOR_NAMES = ['red', 'green', 'blue', 'yellow'] as const

/** A mark a body must carry (ctx.mark / markHit, or a product attribute): a key whose value is truthy (`"sealed"`), or
 *  keys and the value each must have (`{ "code": 2 }`, `{ "metal": false, "code": "A" }`: all of them). */
export type MarkFilter = string | Record<string, number | boolean | string>

/** How many live cargo bodies match. Every filter is optional and a body must match all that are given; `{}`
 *  counts all live cargo in the scene. `part` narrows to one authored cargo id: 0 or 1, which is the
 *  idiom for "this pallet still exists" (see the `always` note in docs/project-tests.md). `marked` counts only the
 *  bodies carrying that mark: the cases a labeller labelled, those a scanner read with a given code. */
export interface CountProbe {
  zone?: Zone
  part?: string
  kind?: 'box' | 'pallet' | 'tote'
  /** the cargo part each body is, by package id: what a spawner's Product names (`oip.box`, a project's own cargo
   *  part). Narrower than `kind`, and the only way to pick out a cargo part with its own body. */
  product?: string
  color?: CargoColor
  marked?: MarkFilter
}

/**
 * How many cargo bodies have entered `zone` since the run began: cumulative, so it only grows, and a body counts
 * once however long it stays or whether it is despawned later. "Boxes that passed this point", independent of when
 * they arrived, which a zone snapshot (`count`) is not. Entry is tested on the path a body's centre swept between two
 * steps, so a box thrown through a thin zone still counts. The other filters (ANDed) are as {@link CountProbe}'s.
 */
export interface PassedProbe {
  zone: Zone
  part?: string
  kind?: 'box' | 'pallet' | 'tote'
  /** as {@link CountProbe.product} */
  product?: string
  color?: CargoColor
  /** as {@link CountProbe.marked}, judged as the body enters the zone */
  marked?: MarkFilter
}

/**
 * How far the cargo in `zone` is turned off `heading`: the worst of the matching bodies inside it this step, in degrees
 * from 0 (square) to 45, to a tenth of a degree. The angle is folded by 90, so any edge parallel to the heading counts as square, which is what
 * "square to the spur" means for a rectangular case. `heading` is degrees about +Y as a part's `rotationY` measures it
 * (a spur's own rotationY, in degrees). Absent on a step with no matching body in the zone, so `always` + `max` holds
 * over the bodies that pass through, and a zone off their path fails as never appeared. The filters are `count`'s.
 */
export interface SquareProbe extends PassedProbe {
  heading: number
}

/** Where a part actually is: a mobile part's driven base (ctx.drive) or an authored cargo body. */
export interface PoseProbe {
  part: string
  axis: PoseAxis
}

/** A rig part's joint value (radians / metres): the last value its behavior commanded (ctx.setJoint), latched
 *  between commands; the host still clamps it to the joint's [min, max]. Absent until the part first commands
 *  it, so a mistyped part or joint name fails as "never appeared" rather than reading 0. The way to test a
 *  stroke's travel time or a blade's height without making the behavior publish a debug tag. */
export interface JointProbe {
  part: string
  joint: string
}

/**
 * A world probe: a number read out of the simulation step itself rather than off a tag, so a check
 * can assert on what physically happened (cargo arrived, a vehicle stopped where it should) instead
 * of only on what the control program believes. A source, not a new kind of check: a
 * probe substitutes for `tag`, and every temporal mode and predicate applies to it unchanged.
 * Evaluated by {@link ProbeSampler} in projectProbe.ts.
 */
/** A part's lamp: whether its behavior last commanded it lit (`ctx.lamps.<name>` / setEmissive), latched between
 *  commands; a boolean, so `equals: true` / `false`. Absent until the part first commands it, so a mistyped part or
 *  lamp name fails as "never appeared". The way to test an indicator without making the behavior publish a debug
 *  tag. It reads the command, not the pixels: a lamp lit at rest by its `param` and never commanded is absent. */
export interface LampProbe {
  part: string
  lamp: string
}

export type TestProbe = { count: CountProbe } | { passed: PassedProbe } | { square: SquareProbe } | { pose: PoseProbe } | { joint: JointProbe } | { lamp: LampProbe }

/**
 * The other side of a comparison, read at the same step as the check's source: another tag, or a probe. What lets a
 * check say "Sorted1 equals Lane1Out" (or "Sorted1 equals the red boxes that passed lane 1") instead of pinning both
 * to a number that any layout change moves. Absent like a source is: a step where it is missing is not compared,
 * and one that never appears fails the check.
 */
export type TestOperand = { tag: string } | { probe: TestProbe }

/**
 * One assertion, with exactly one of each:
 *  - source: `tag` (a PLC/behavior tag) or `probe` (a world reading);
 *  - temporal mode: `at` (sample once at time t), `always` (invariant), `eventually` (holds at some step),
 *    `lasts` (how long it holds each time it becomes true), or `every` (how long from one time it becomes true to
 *    the next: a cycle time);
 *  - predicate: `equals` / `notEquals` (exact), `min`/`max` (numeric bound), or `near` (± `tolerance`), each
 *    against a literal or a {@link TestOperand}; or a range, `min` and `max` together, both numbers.
 * `always` and `eventually` hold over the window [`from`, `until`] (default: the whole run). `lasts` judges each
 * stretch that begins inside it, and `every` each interval that ends inside it.
 */
export interface TestCheck {
  // source (exactly one)
  tag?: string
  probe?: TestProbe
  // temporal (exactly one)
  at?: number
  always?: boolean
  eventually?: boolean
  /** how long the predicate holds, in sim seconds, each time it becomes true inside the window ({@link LastsBounds}) */
  lasts?: LastsBounds
  /** how long from one time the predicate becomes true to the next, in sim seconds: a cycle time. Each interval that
   *  ends inside the window is judged, and there must be at least one (the predicate becomes true twice). */
  every?: LastsBounds
  from?: number // window start for `always` / `eventually` / `lasts` / `every` (default 0)
  until?: number // window end for `always` / `eventually` / `lasts` / `every` (default: the run's end)
  within?: number // the older spelling of `until`, for `eventually` only
  // predicate (exactly one)
  // a literal may be a 64-bit integer past 2^53 as quoted digits ({@link WideLiteral})
  equals?: TestValue | WideLiteral | TestText | TestOperand
  notEquals?: TestValue | WideLiteral | TestText | TestOperand
  min?: number | WideLiteral | TestOperand
  max?: number | WideLiteral | TestOperand
  near?: number | WideLiteral | TestOperand
  tolerance?: number // modifier for `near` (defaults to 0)
}

/**
 * The length of a stretch, in sim seconds: from the first step the predicate holds to the first step it no longer
 * does. Every stretch that begins inside the check's window must be at least `min` and at most `max` long, and there
 * must be one. A stretch still holding when the run ends has no known length: it passes only a check with no `max`
 * whose `min` it has already reached. What states a cycle's step time ("Step equals 4 for 2.27 s") as one check.
 */
export interface LastsBounds {
  min?: number
  max?: number
}

/**
 * A declarative project test: run the project's scene for `duration` simulated seconds, poke `inputs`, assert
 * `checks`. (A spec from when a project held several scenes may still name one in `scene`; it is read only to route
 * the spec when such a project splits (core/project/project.ts validateProject), and is not kept.)
 */
export interface TestSpec {
  /** display name (defaults to the file name at the CLI) */
  name?: string
  /** simulated seconds to run */
  duration: number
  /** PLC scan period in ms (defaults to the project's scan time, as Play scans) */
  scanMs?: number
  inputs?: TestInput[]
  actions?: TestAction[]
  /** parts an operator uses during the run (an E-stop struck, a door opened), each once at `at` */
  uses?: TestUse[]
  /** devices that fail during the run (sensor stuck, actuator dead), each from `at` until `until` */
  faults?: TestFault[]
  checks: TestCheck[]
}

export interface CheckResult {
  check: TestCheck
  ok: boolean
  /** human-readable outcome: what held, or what failed with the time + observed value */
  detail: string
  /** when a failed check failed, in sim seconds: an `at` check's time, the moment an `always` broke, the end of the
   *  window an `eventually` missed. What a trace of the run is centred on (projectTestRunner.ts `failureContext`) */
  failedAt?: number
  /** First matching sample inside a successful eventually check, in simulated seconds. */
  satisfiedAt?: number
  /** a passing check that proves less than it reads: an `eventually` over a window from the start of the run that
   *  already held on its first sample, so nothing had to happen for it to pass */
  warning?: string
}

export interface TestResult {
  ok: boolean
  checks: CheckResult[]
}

const TEMPORAL_KEYS = ['at', 'always', 'eventually', 'lasts', 'every'] as const
const PREDICATE_KEYS = ['equals', 'min', 'max', 'near', 'notEquals'] as const
type PredicateKey = (typeof PREDICATE_KEYS)[number]
const SOURCE_KEYS = ['tag', 'probe'] as const
const PROBE_KINDS = ['count', 'pose', 'joint', 'lamp', 'passed', 'square'] as const
const FAULT_KINDS: readonly FaultKind[] = ['sensorStuck', 'actuatorDead', 'commsLoss', 'jam']
const POSE_AXES: readonly PoseAxis[] = ['x', 'y', 'z', 'yaw']
const SPEC_KEYS = ['name', 'duration', 'scanMs', 'scene', 'inputs', 'uses', 'actions', 'faults', 'checks'] as const
const INPUT_KEYS = ['at', 'tag', 'value'] as const
const USE_KEYS = ['at', 'part', 'link'] as const
const FAULT_KEYS = ['at', 'until', 'kind', 'part', 'param', 'zone', 'value', 'inputs', 'outputs', 'statusTag'] as const
const CHECK_KEYS = [...SOURCE_KEYS, ...TEMPORAL_KEYS, 'from', 'until', 'within', ...PREDICATE_KEYS, 'tolerance'] as const

/**
 * Refuse the keys of `o` that the format does not have. A misspelled key otherwise reads as absent, and the test
 * runs without what it was meant to say: `untill` leaves a deadline open to the end of the run.
 */
function refuseUnknownKeys(o: Record<string, unknown>, known: readonly string[], at: string, errors: string[]): boolean {
  const before = errors.length
  for (const k of Object.keys(o)) {
    if (!known.includes(k)) errors.push(`${at === '' ? k : `${at}.${k}`} is not a key ${at === '' ? 'of a test' : 'here'} (${known.join('/')})`)
  }
  return errors.length === before
}

/**
 * The sample-table key a probe check's value is stored under. NUL-prefixed so it can never collide with
 * an ST identifier or a part's tag name. The evaluator only ever sees one flat table, and a scene
 * must not be able to shadow a probe (or vice versa) by naming a tag cleverly.
 */
export const probeKey = (index: number): string => '\u0000probe' + index

/** The sample-table key of a check's probe operand (`"equals": {"probe": ...}`), NUL-prefixed like {@link probeKey}. */
export const operandProbeKey = (index: number): string => '\u0000operand' + index

const fmtVec = (v: readonly number[]): string => `[${v.join(', ')}]`

/** Human-readable form of a probe, for check details and error messages. */
export function describeProbe(p: TestProbe): string {
  if ('pose' in p) return `pose(${p.pose.part}.${p.pose.axis})`
  if ('joint' in p) return `joint(${p.joint.part}.${p.joint.joint})`
  if ('lamp' in p) return `lamp(${p.lamp.part}.${p.lamp.lamp})`
  const f: CountProbe = 'passed' in p ? p.passed : 'square' in p ? p.square : p.count
  const filters: string[] = []
  if ('square' in p) filters.push(`heading ${p.square.heading}°`)
  if (f.part !== undefined) filters.push(`part ${f.part}`)
  if (f.color !== undefined) filters.push(f.color)
  if (f.kind !== undefined) filters.push(f.kind)
  if (f.product !== undefined) filters.push(`product ${f.product}`)
  if (f.marked !== undefined) filters.push(typeof f.marked === 'string' ? `marked ${f.marked}` : `marked ${Object.entries(f.marked).map(([k, v]) => `${k}=${v}`).join(' ')}`)
  if (f.zone) filters.push(`zone ${fmtVec(f.zone.min)}..${fmtVec(f.zone.max)}`)
  return `${'passed' in p ? 'passed' : 'square' in p ? 'square' : 'count'}(${filters.length > 0 ? filters.join(', ') : 'all cargo'})`
}

/** Is a predicate's right-hand side another tag or a probe, rather than a literal? */
export function isOperand(v: unknown): v is TestOperand {
  return typeof v === 'object' && v !== null && !Array.isArray(v) && !isTestText(v)
}

/** What to add to a refused literal that came in quotes: the one thing quotes are for. */
function quoted(v: unknown): string {
  return typeof v === 'string' ? ' (only a 64-bit integer past 2^53 goes in quotes, as its digits: "117095789334888449"; text is {"text": "..."})' : ''
}

/**
 * A copy of `r` with each of `keys` written as an IEC TIME literal (`"T#5s"`) read as its milliseconds, the number
 * a TIME tag reads as. A literal that does not parse is an error, and the key is left as written.
 */
function readTimeLiterals(r: unknown, keys: readonly string[], at: string, errors: string[]): Record<string, unknown> {
  if (typeof r !== 'object' || r === null) return r as Record<string, unknown>
  let out = r as Record<string, unknown>
  for (const k of keys) {
    const ms = timeLiteralMs(out[k])
    if (ms === null) continue
    if (typeof ms === 'object') errors.push(`${at}.${k} ${JSON.stringify(out[k])}: ${ms.error}`)
    else out = { ...out, [k]: ms }
  }
  return out
}

function isValue(v: unknown): v is TestValue {
  return typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))
}

function validateVec3(raw: unknown, path: string, errors: string[]): [number, number, number] | undefined {
  if (!Array.isArray(raw) || raw.length !== 3 || !raw.every((n) => typeof n === 'number' && Number.isFinite(n))) {
    errors.push(`${path} must be 3 finite numbers [x, y, z]`)
    return undefined
  }
  return [raw[0] as number, raw[1] as number, raw[2] as number]
}

function validateZone(raw: unknown, path: string, errors: string[]): Zone | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${path} must be an object with min + max`)
    return undefined
  }
  const z = raw as Record<string, unknown>
  const min = validateVec3(z.min, `${path}.min`, errors)
  const max = validateVec3(z.max, `${path}.max`, errors)
  if (!min || !max) return undefined
  // A reversed bound matches nothing, so every check over it succeeds or fails vacuously. That is the
  // silent pass this harness exists to prevent (as with "tag never appeared"), so reject it.
  let ok = true
  for (let i = 0; i < 3; i++) {
    if (min[i]! > max[i]!) {
      errors.push(`${path} is reversed on ${'xyz'[i]} (min ${min[i]} > max ${max[i]}) - it would match nothing`)
      ok = false
    }
  }
  return ok ? { min, max } : undefined
}

/** Structural validation of one check's `probe`, returning the normalized probe or undefined. */
function validateProbe(raw: unknown, path: string, errors: string[]): TestProbe | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    errors.push(`${path} must be an object with exactly one of ${PROBE_KINDS.join('/')}`)
    return undefined
  }
  const p = raw as Record<string, unknown>
  const kinds = PROBE_KINDS.filter((k) => p[k] !== undefined)
  if (kinds.length !== 1) {
    errors.push(`${path} must have exactly one of ${PROBE_KINDS.join('/')}`)
    return undefined
  }
  // a filter beside the probe and not inside it (`zone` one level too high) would be dropped
  if (!refuseUnknownKeys(p, PROBE_KINDS, path, errors)) return undefined

  if (kinds[0] === 'count' || kinds[0] === 'passed' || kinds[0] === 'square') {
    const kind = kinds[0]
    const c = p[kind]
    if (typeof c !== 'object' || c === null || Array.isArray(c)) {
      errors.push(
        kind === 'count'
          ? `${path}.count must be an object of filters (use {} to count all cargo)`
          : kind === 'passed'
            ? `${path}.passed must be an object with a zone (and optional filters)`
            : `${path}.square must be an object with a zone and a heading (and optional filters)`,
      )
      return undefined
    }
    const f = c as Record<string, unknown>
    const out: CountProbe = {}
    let ok = true
    for (const k of Object.keys(f)) {
      if (k === 'heading' && kind === 'square') continue
      if (k !== 'part' && k !== 'kind' && k !== 'product' && k !== 'zone' && k !== 'color' && k !== 'marked') {
        errors.push(`${path}.${kind}.${k} is not a filter (part/kind/product/color/marked/zone${kind === 'square' ? '/heading' : ''})`)
        ok = false
      }
    }
    let heading: number | undefined
    if (kind === 'square') {
      if (typeof f.heading !== 'number' || !Number.isFinite(f.heading)) {
        errors.push(`${path}.square.heading is required: the direction in degrees about +Y the cargo should be square to (a spur's rotationY, in degrees)`)
        ok = false
      } else heading = f.heading
    }
    if (f.part !== undefined) {
      if (typeof f.part !== 'string' || f.part === '') {
        errors.push(`${path}.${kind}.part must be a non-empty part id`)
        ok = false
      } else out.part = f.part
    }
    if (f.kind !== undefined) {
      if (f.kind !== 'box' && f.kind !== 'pallet' && f.kind !== 'tote') {
        errors.push(`${path}.${kind}.kind must be "box", "pallet" or "tote"`)
        ok = false
      } else out.kind = f.kind
    }
    if (f.product !== undefined) {
      if (typeof f.product !== 'string' || f.product === '') {
        errors.push(`${path}.${kind}.product must be a cargo part's package id, e.g. "oip.box"`)
        ok = false
      } else out.product = f.product
    }
    if (f.color !== undefined) {
      const color = typeof f.color === 'string' ? f.color.toLowerCase() : undefined
      if (color === undefined || !((COLOR_NAMES as readonly string[]).includes(color) || /^#[0-9a-f]{6}$/.test(color))) {
        errors.push(`${path}.${kind}.color must be ${COLOR_NAMES.join('/')} or a "#rrggbb" tint`)
        ok = false
      } else out.color = color as CargoColor
    }
    if (f.marked !== undefined) {
      const m = f.marked
      const entries = typeof m === 'object' && m !== null && !Array.isArray(m) ? Object.entries(m) : null
      if (typeof m === 'string' && m !== '') out.marked = m
      else if (entries && entries.length >= 1 && entries.every(([k, v]) => k !== '' && ['number', 'boolean', 'string'].includes(typeof v))) out.marked = Object.fromEntries(entries) as Record<string, number | boolean | string>
      else {
        errors.push(`${path}.${kind}.marked must be a mark key ("sealed": the mark is truthy) or keys and the value each has ({ "code": 2 }, { "metal": false, "code": "A" })`)
        ok = false
      }
    }
    if (f.zone !== undefined) {
      const zone = validateZone(f.zone, `${path}.${kind}.zone`, errors)
      if (zone) out.zone = zone
      else ok = false
    } else if (kind === 'passed') {
      errors.push(`${path}.passed.zone is required: the place the cargo passes`)
      ok = false
    } else if (kind === 'square') {
      errors.push(`${path}.square.zone is required: the place the cargo should be square in`)
      ok = false
    }
    if (!ok) return undefined
    if (kind === 'square') return { square: { ...(out as PassedProbe), heading: heading! } }
    return kind === 'count' ? { count: out } : { passed: out as PassedProbe }
  }

  if (kinds[0] === 'joint') {
    const jo = p.joint
    if (typeof jo !== 'object' || jo === null || Array.isArray(jo)) {
      errors.push(`${path}.joint must be an object with part + joint`)
      return undefined
    }
    const j = jo as Record<string, unknown>
    let jok = refuseUnknownKeys(j, ['part', 'joint'], `${path}.joint`, errors)
    if (typeof j.part !== 'string' || j.part === '') {
      errors.push(`${path}.joint.part must be a non-empty part id`)
      jok = false
    }
    if (typeof j.joint !== 'string' || j.joint === '') {
      errors.push(`${path}.joint.joint must be the joint's name (from the part's rig)`)
      jok = false
    }
    return jok ? { joint: { part: j.part as string, joint: j.joint as string } } : undefined
  }

  if (kinds[0] === 'lamp') {
    const lo = p.lamp
    if (typeof lo !== 'object' || lo === null || Array.isArray(lo)) {
      errors.push(`${path}.lamp must be an object with part + lamp`)
      return undefined
    }
    const l = lo as Record<string, unknown>
    let lok = refuseUnknownKeys(l, ['part', 'lamp'], `${path}.lamp`, errors)
    if (typeof l.part !== 'string' || l.part === '') {
      errors.push(`${path}.lamp.part must be a non-empty part id`)
      lok = false
    }
    if (typeof l.lamp !== 'string' || l.lamp === '') {
      errors.push(`${path}.lamp.lamp must be the lamp's name (a \`ctx.lamps\` key)`)
      lok = false
    }
    return lok ? { lamp: { part: l.part as string, lamp: l.lamp as string } } : undefined
  }

  const po = p.pose
  if (typeof po !== 'object' || po === null || Array.isArray(po)) {
    errors.push(`${path}.pose must be an object with part + axis`)
    return undefined
  }
  const f = po as Record<string, unknown>
  let ok = refuseUnknownKeys(f, ['part', 'axis'], `${path}.pose`, errors)
  if (typeof f.part !== 'string' || f.part === '') {
    errors.push(`${path}.pose.part must be a non-empty part id`)
    ok = false
  }
  if (!POSE_AXES.includes(f.axis as PoseAxis)) {
    errors.push(`${path}.pose.axis must be one of ${POSE_AXES.join('/')}`)
    ok = false
  }
  return ok ? { pose: { part: f.part as string, axis: f.axis as PoseAxis } } : undefined
}

/** What a probe yields: a lamp is lit or dark, everything else a number. A tag's type is unknown until the run. */
const probeYields = (p: TestProbe): 'bool' | 'number' => ('lamp' in p ? 'bool' : 'number')

/** A predicate's `{"tag": ...}` / `{"probe": ...}` right-hand side, normalized, or undefined. */
function validateOperand(raw: TestOperand, path: string, errors: string[]): TestOperand | undefined {
  const o = raw as Record<string, unknown>
  const keys = Object.keys(o)
  if (keys.length !== 1 || (keys[0] !== 'tag' && keys[0] !== 'probe')) {
    errors.push(`${path} must be a literal, or an object with exactly one of tag/probe (what to compare with)`)
    return undefined
  }
  if (keys[0] === 'tag') {
    if (typeof o.tag !== 'string' || o.tag === '') {
      errors.push(`${path}.tag must be a non-empty tag name`)
      return undefined
    }
    return { tag: o.tag }
  }
  const probe = validateProbe(o.probe, `${path}.probe`, errors)
  return probe ? { probe } : undefined
}

/** A predicate whose sides can never be of one type could never hold: refuse it here, not as an every-step failure. */
function checkPredicateTypes(at: string, pk: PredicateKey, probe: TestProbe | undefined, rhs: unknown, operand: TestOperand | undefined, errors: string[]): void {
  const src = probe ? probeYields(probe) : undefined
  const other = operand ? ('probe' in operand ? probeYields(operand.probe) : undefined) : typeof rhs === 'boolean' ? 'bool' : 'number'
  const numeric = pk === 'min' || pk === 'max' || pk === 'near'
  if (src === 'bool' && (numeric || other === 'number')) {
    errors.push(`${at} must use equals: true or false (or notEquals) - ${describeProbe(probe!)} yields lit / dark, not a number`)
  } else if (numeric && operand && other === 'bool') {
    errors.push(`${at}.${pk} compares with ${describeProbe((operand as { probe: TestProbe }).probe)}, which yields lit / dark, not a number`)
  } else if (!numeric && src === 'number' && other === 'bool') {
    // a boolean literal for min/max/near already has its "must be a number" error
    errors.push(
      operand
        ? `${at}.${pk} compares a count/coordinate with ${describeProbe((operand as { probe: TestProbe }).probe)}, which yields lit / dark`
        : `${at}.${pk} must be a number - ${describeProbe(probe!)} yields a count/coordinate, not a BOOL`,
    )
  }
}

/**
 * The window of an `always` / `eventually` / `lasts`: `from` and `until` (or, for `eventually`, the older `within`). A window
 * that starts or ends past the run, or ends before it starts, would hold over no step at all: refused, like a
 * reversed zone, because a check over nothing passes or fails for no reason.
 */
function validateWindow(c: Record<string, unknown>, at: string, duration: number, errors: string[]): void {
  if (c?.from === undefined && c?.until === undefined) return
  if (c.always === undefined && c.eventually === undefined && c.lasts === undefined && c.every === undefined) {
    errors.push(`${at}: from/until are only for always, eventually, lasts or every (an "at" check samples one moment)`)
    return
  }
  if (c.until !== undefined && c.within !== undefined) errors.push(`${at}: give until or within, not both (within is the older spelling of until)`)
  const from = c.from
  const until = c.until
  if (from !== undefined && (typeof from !== 'number' || !(from >= 0))) errors.push(`${at}.from must be a time ≥ 0`)
  else if (typeof from === 'number' && from >= duration) errors.push(`${at}.from (${from}s) is not before the end of the run (duration ${duration}s)`)
  if (until !== undefined && (typeof until !== 'number' || !(until > 0))) errors.push(`${at}.until must be a positive time`)
  else if (typeof until === 'number' && until > duration + EPS) errors.push(`${at}.until (${until}s) is past the end of the run (duration ${duration}s)`)
  const end = typeof until === 'number' ? until : c.within
  if (typeof from === 'number' && typeof end === 'number' && !(end > from)) errors.push(`${at}: the window ends (${end}s) before it starts (from ${from}s)`)
}

/** A `lasts` or an `every`: `{ min?, max? }` in seconds, at least one of them, and no `within` (that is `eventually`'s). */
function validateLasts(c: Record<string, unknown>, at: string, errors: string[], key: 'lasts' | 'every' = 'lasts'): void {
  const l = c[key]
  if (typeof l !== 'object' || l === null || Array.isArray(l)) {
    errors.push(`${at}.${key} must be { "min": seconds, "max": seconds }, with either or both`)
    return
  }
  const b = l as Record<string, unknown>
  refuseUnknownKeys(b, ['min', 'max'], `${at}.${key}`, errors)
  if (b.min === undefined && b.max === undefined) errors.push(`${at}.${key} must give min, max or both`)
  for (const k of ['min', 'max'] as const) {
    if (b[k] !== undefined && (typeof b[k] !== 'number' || !Number.isFinite(b[k]) || b[k] < 0)) errors.push(`${at}.${key}.${k} must be a time ≥ 0`)
  }
  if (typeof b.min === 'number' && typeof b.max === 'number' && b.min > b.max) errors.push(`${at}.${key}: min (${b.min}s) is above max (${b.max}s)`)
  if (c.within !== undefined) errors.push(`${at}: within is for eventually; ${key === 'lasts' ? 'a lasts' : 'an every'} check takes from / until`)
}

/**
 * The spec's `count` and `passed` probes checked against the scene: their `part` names one placed part by its id.
 * Anything else matches no cargo, and a count of nothing is 0, never "absent", so the check would fail or pass on
 * that 0 with no word why. The common slip is a part type (`oip.box`, what ctx.zone's `{ part }` filter takes), so
 * that error names the placed parts of the type. Returns one message per bad probe.
 */
export function probePartErrors(parts: readonly { id: string; packageId?: string }[], checks: readonly TestCheck[]): string[] {
  const ids = new Set(parts.map((p) => p.id))
  const errors: string[] = []
  checks.forEach((c, i) => {
    const operands = (['equals', 'notEquals', 'min', 'max', 'near'] as const).map((k) => c[k])
    const probes = [c.probe, ...operands.map((o) => (o !== null && typeof o === 'object' && 'probe' in o ? o.probe : undefined))]
    for (const p of probes) {
      const part = p && 'count' in p ? p.count.part : p && 'passed' in p ? p.passed.part : p && 'square' in p ? p.square.part : undefined
      if (part === undefined || ids.has(part)) continue
      const ofType = parts.filter((q) => q.packageId === part).map((q) => q.id)
      errors.push(
        ofType.length > 0
          ? `checks[${i}]: "part": "${part}" is a part type, and "part" takes one placed part's id (${ofType.slice(0, 4).join(', ')}${ofType.length > 4 ? ', ...' : ''}). To count every ${part}, leave "part" out, or filter by "kind"`
          : `checks[${i}]: "part": "${part}" is no placed part in the scene (it takes a placed part's id)`,
      )
    }
  })
  return errors
}

/** Structural validation of an untrusted test spec. Returns a normalized spec or a list of errors. */
export function validateTestSpec(data: unknown, options?: { allowEmptyChecks?: boolean }): { ok: true; spec: TestSpec } | { ok: false; errors: string[] } {
  const errors: string[] = []
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return { ok: false, errors: ['test must be a JSON object'] }
  }
  const d = data as Record<string, unknown>
  refuseUnknownKeys(d, SPEC_KEYS, '', errors)
  // a stimulus at or after the end of the run never happens, and the checks would then judge a run without it
  const duration = typeof d.duration === 'number' ? d.duration : Infinity

  if (typeof d.duration !== 'number' || !(d.duration > 0)) errors.push('duration must be a positive number of seconds')
  if (d.scene !== undefined && typeof d.scene !== 'string') errors.push('scene must be a scene id string')
  if (d.scanMs !== undefined && (typeof d.scanMs !== 'number' || !(d.scanMs > 0))) errors.push('scanMs must be a positive number')

  const actions = testActions(d.actions, duration, errors)
  const inputs: TestInput[] = []
  if (d.inputs !== undefined) {
    if (!Array.isArray(d.inputs)) errors.push('inputs must be an array')
    else
      d.inputs.forEach((raw, i) => {
        const r = readTimeLiterals(raw, ['value'], `inputs[${i}]`, errors)
        if (typeof r === 'object' && r !== null) refuseUnknownKeys(r, INPUT_KEYS, `inputs[${i}]`, errors)
        if (typeof r?.at !== 'number' || r.at < 0) errors.push(`inputs[${i}].at must be a time ≥ 0`)
        else if (r.at >= duration) errors.push(`inputs[${i}].at (${r.at}s) is not before the end of the run (duration ${duration}s)`)
        if (typeof r?.tag !== 'string' || r.tag === '') errors.push(`inputs[${i}].tag must be a non-empty string`)
        if (!isValue(r?.value) && !isTestText(r?.value)) errors.push(`inputs[${i}].value must be a boolean, a finite number, or {"text": "..."} for a STRING tag`)
        if (errors.length === 0) inputs.push({ at: r.at as number, tag: r.tag as string, value: r.value as TestValue | TestText })
      })
  }

  const uses: TestUse[] = []
  if (d.uses !== undefined) {
    if (!Array.isArray(d.uses)) errors.push('uses must be an array')
    else
      d.uses.forEach((raw, i) => {
        const r = raw as Record<string, unknown>
        if (typeof r === 'object' && r !== null) refuseUnknownKeys(r, USE_KEYS, `uses[${i}]`, errors)
        if (typeof r?.at !== 'number' || r.at < 0) errors.push(`uses[${i}].at must be a time ≥ 0`)
        else if (r.at >= duration) errors.push(`uses[${i}].at (${r.at}s) is not before the end of the run (duration ${duration}s)`)
        if (typeof r?.part !== 'string' || r.part === '') errors.push(`uses[${i}].part must be a part id`)
        if (r?.link !== undefined && (typeof r.link !== 'string' || r.link === '')) errors.push(`uses[${i}].link must be a link name`)
        if (errors.length === 0) uses.push({ at: r.at as number, part: r.part as string, ...(typeof r.link === 'string' ? { link: r.link } : {}) })
      })
  }

  const faults: TestFault[] = []
  if (d.faults !== undefined) {
    if (!Array.isArray(d.faults)) errors.push('faults must be an array')
    else
      d.faults.forEach((raw, i) => {
        const at = `faults[${i}]`
        if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
          errors.push(`${at} must be an object { at, kind, ... }`)
          return
        }
        const r = raw as Record<string, unknown>
        const before = errors.length
        refuseUnknownKeys(r, FAULT_KEYS, at, errors)
        if (typeof r.at !== 'number' || !(r.at >= 0)) errors.push(`${at}.at must be a time ≥ 0`)
        else if (r.at >= duration) errors.push(`${at}.at (${r.at}s) is not before the end of the run (duration ${duration}s)`)
        if (r.until !== undefined && (typeof r.until !== 'number' || typeof r.at !== 'number' || !(r.until > r.at))) {
          errors.push(`${at}.until must be a time after at (when the fault clears)`)
        }
        if (!FAULT_KINDS.includes(r.kind as FaultKind)) {
          errors.push(`${at}.kind must be one of ${FAULT_KINDS.join('/')}`)
          return
        }
        const comms = r.kind === 'commsLoss'
        const jam = r.kind === 'jam'
        // a device fault names its device; a comms loss may (one device's connection) or not (the network); a jam
        // is a place, not a device
        if (jam) {
          if (r.part !== undefined) errors.push(`${at}.part is not for a jam: it catches whatever enters its zone`)
        } else if (r.part !== undefined || !comms) {
          if (typeof r.part !== 'string' || r.part === '') errors.push(`${at}.part must be a part id`)
        }
        const zone = jam ? validateZone(r.zone, `${at}.zone`, errors) : undefined
        if (!jam && r.zone !== undefined) errors.push(`${at}.zone is only for jam`)
        // a stuck sensor reads a value, and which way it sticks is what the test is about; nothing else has a value
        if (r.kind === 'sensorStuck' && typeof r.value !== 'boolean') errors.push(`${at}.value must be true or false: what the stuck sensor reads`)
        if (r.kind !== 'sensorStuck' && r.value !== undefined) errors.push(`${at}.value is only for sensorStuck`)
        // one tag param of the device; a comms loss drops the whole connection and a jam names no device
        const oneTag = r.kind === 'sensorStuck' || r.kind === 'actuatorDead'
        if (r.param !== undefined) {
          if (!oneTag) errors.push(`${at}.param is only for sensorStuck and actuatorDead`)
          else if (typeof r.param !== 'string' || r.param === '') errors.push(`${at}.param must be the key of one of the part's tag params`)
        }
        const param = oneTag && typeof r.param === 'string' ? { param: r.param } : {}
        for (const k of ['inputs', 'outputs'] as const) {
          if (r[k] === undefined) continue
          if (!comms) errors.push(`${at}.${k} is only for commsLoss`)
          else if (r[k] !== 'off' && r[k] !== 'hold') errors.push(`${at}.${k} must be "off" or "hold"`)
        }
        if (r.statusTag !== undefined) {
          if (!comms) errors.push(`${at}.statusTag is only for commsLoss`)
          else if (typeof r.statusTag !== 'string' || r.statusTag === '') errors.push(`${at}.statusTag must be a PLC input's name`)
        }
        if (errors.length > before) return
        const window = { at: r.at as number, ...(r.until !== undefined ? { until: r.until as number } : {}) }
        if (r.kind === 'sensorStuck') faults.push({ ...window, kind: 'sensorStuck', part: r.part as string, ...param, value: r.value as boolean })
        else if (r.kind === 'actuatorDead') faults.push({ ...window, kind: 'actuatorDead', part: r.part as string, ...param })
        else if (jam) faults.push({ ...window, kind: 'jam', zone: zone! })
        else
          faults.push({
            ...window,
            kind: 'commsLoss',
            ...(r.part !== undefined ? { part: r.part as string } : {}),
            ...(r.inputs !== undefined ? { inputs: r.inputs as CommsFaultMode } : {}),
            ...(r.outputs !== undefined ? { outputs: r.outputs as CommsFaultMode } : {}),
            ...(r.statusTag !== undefined ? { statusTag: r.statusTag as string } : {}),
          })
      })
  }

  if (!Array.isArray(d.checks) || (!options?.allowEmptyChecks && d.checks.length === 0)) {
    errors.push('checks must be a non-empty array')
    return { ok: false, errors }
  }
  const checks: TestCheck[] = []
  d.checks.forEach((raw, i) => {
    const at = `checks[${i}]`
    const c = readTimeLiterals(raw, [...PREDICATE_KEYS, 'tolerance'], at, errors)
    if (typeof c === 'object' && c !== null) refuseUnknownKeys(c, CHECK_KEYS, at, errors)
    // source: a tag or a world probe, never both, since everything downstream reads one value per step.
    const sources = SOURCE_KEYS.filter((k) => c?.[k] !== undefined)
    if (sources.length !== 1) errors.push(`${at} must have exactly one of ${SOURCE_KEYS.join('/')}`)
    if (c?.tag !== undefined && (typeof c.tag !== 'string' || c.tag === '')) errors.push(`${at}.tag must be a non-empty string`)
    const probe = c?.probe !== undefined ? validateProbe(c.probe, `${at}.probe`, errors) : undefined
    const temporal = TEMPORAL_KEYS.filter((k) => c?.[k] !== undefined)
    if (temporal.length !== 1) errors.push(`${at} must have exactly one of ${TEMPORAL_KEYS.join('/')}`)
    if (c?.at !== undefined && (typeof c.at !== 'number' || c.at < 0)) errors.push(`${at}.at must be a time ≥ 0`)
    if (c?.within !== undefined && (typeof c.within !== 'number' || c.within <= 0)) errors.push(`${at}.within must be a positive time`)
    if (c?.lasts !== undefined) validateLasts(c, at, errors)
    if (c?.every !== undefined) validateLasts(c, at, errors, 'every')
    validateWindow(c, at, duration, errors)
    const given = PREDICATE_KEYS.filter((k) => c?.[k] !== undefined)
    // a range is `min` and `max` together, both numbers: checked here and then judged as one predicate
    const range = given.length === 2 && given.includes('min') && given.includes('max')
    if (range) {
      if (typeof c.min !== 'number' || typeof c.max !== 'number' || !Number.isFinite(c.min) || !Number.isFinite(c.max)) errors.push(`${at}: a range (min and max together) takes two numbers`)
      else if (c.min > c.max) errors.push(`${at}: the range's min (${c.min}) is above its max (${c.max})`)
    }
    const predicate = range ? [] : given
    if (!range && predicate.length !== 1) errors.push(`${at} must have exactly one of ${PREDICATE_KEYS.join('/')}, or min and max together for a range`)
    // the right-hand side: a literal, or another tag / a probe read at the same step
    let operand: TestOperand | undefined
    const pk = predicate.length === 1 ? predicate[0]! : undefined
    if (pk !== undefined) {
      const rhs = c[pk]
      if (isOperand(rhs)) operand = validateOperand(rhs, `${at}.${pk}`, errors)
      else if (isTestText(rhs)) {
        if (pk !== 'equals' && pk !== 'notEquals') errors.push(`${at}.${pk} compares numbers: text is compared with equals or notEquals`)
        else if (probe) errors.push(`${at}.${pk} is text, and ${describeProbe(probe)} does not yield text`)
      } else if (typeof rhs === 'string' && isWideDigits(rhs)) {
        // a 64-bit integer past 2^53, as its digits
      } else if (pk === 'equals' || pk === 'notEquals') {
        if (!isValue(rhs)) errors.push(`${at}.${pk} must be a boolean, a finite number, {"text": "..."}, or {"tag": ...} / {"probe": ...}${quoted(rhs)}`)
        // read from JSON it is already the nearest number, so the digits the author wrote are gone
        else if (typeof rhs === 'number' && Number.isInteger(rhs) && !Number.isSafeInteger(rhs)) errors.push(`${at}.${pk} is a whole number past 2^53, which a JSON number does not hold exactly: write a 64-bit integer as its digits in quotes ("117095789334888449"), and compare a REAL with near`)
      } else if (typeof rhs !== 'number' || !Number.isFinite(rhs)) errors.push(`${at}.${pk} must be a number, or {"tag": ...} / {"probe": ...}${quoted(rhs)}`)
    }
    if (c?.tolerance !== undefined && (typeof c.tolerance !== 'number' || !(c.tolerance >= 0))) errors.push(`${at}.tolerance must be a number ≥ 0`)
    // A probe yields a count or a coordinate (a lamp: a BOOL), so a predicate of the other type can never hold.
    // Catch the type mismatch here instead of letting it read as a mysterious every-step failure. Same for an operand.
    if (pk !== undefined && !isTestText(c[pk])) checkPredicateTypes(at, pk, probe, c[pk], operand, errors)
    // keep the normalized probes (validated 3-vectors, lower-case colours), not the raw JSON they came from
    if (errors.length === 0) checks.push({ ...c, ...(probe ? { probe } : {}), ...(operand && pk ? { [pk]: operand } : {}) } as unknown as TestCheck)
  })

  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    spec: {
      ...(typeof d.name === 'string' ? { name: d.name } : {}),
      duration: d.duration as number,
      ...(typeof d.scanMs === 'number' ? { scanMs: d.scanMs } : {}),
      ...(inputs.length > 0 ? { inputs } : {}),
      ...(uses.length > 0 ? { uses } : {}),
      ...(actions.length > 0 ? { actions } : {}),
      ...(faults.length > 0 ? { faults } : {}),
      checks,
    },
  }
}

/** A check's predicate, resolved once: which comparison, and its right-hand side (a literal, or a table key). */
interface Predicate {
  /** A range uses the lower bound as its literal. */
  op: PredicateKey | 'range'
  hi?: number
  /** the literal right-hand side, when it is one */
  literal?: SampleValue
  /** the sample-table key of the right-hand side, when it is another tag or a probe */
  key?: string
  /** how the right-hand side reads in messages: `3`, `Lane1Out`, `passed(zone …)` */
  label: string
  /** the right-hand side's qualified name for absence messages */
  noun?: string
  tolerance: number
}

const PRED_SYMBOL: Readonly<Record<PredicateKey | 'range', string>> = { equals: '=', notEquals: '≠', min: '≥', max: '≤', near: '≈', range: 'in' }

function predicateOf(check: TestCheck, index: number): Predicate {
  if (typeof check.min === 'number' && typeof check.max === 'number') {
    return { op: 'range', hi: check.max, literal: check.min, label: `${check.min}..${check.max}`, tolerance: 0 }
  }
  const op = PREDICATE_KEYS.find((k) => check[k] !== undefined) ?? 'equals'
  const rhs = check[op]
  const tolerance = check.tolerance ?? 0
  if (isOperand(rhs)) {
    if ('tag' in rhs) return { op, key: rhs.tag, label: rhs.tag, noun: `tag "${rhs.tag}"`, tolerance }
    return { op, key: operandProbeKey(index), label: describeProbe(rhs.probe), noun: `probe ${describeProbe(rhs.probe)}`, tolerance }
  }
  if (isTestText(rhs)) return { op, literal: rhs.text, label: JSON.stringify(rhs.text), tolerance }
  return { op, ...(rhs !== undefined ? { literal: rhs } : {}), label: String(rhs), tolerance }
}

/** `= 3`, `≥ Lane1Out`, `≈ 1.2 (±0.05)`; with `rhs`, an operand's value at that moment too: `= Lane1Out (8)`. */
function describePredicate(p: Predicate, rhs?: SampleValue): string {
  const side = p.key !== undefined && rhs !== undefined ? `${p.label} (${rhs})` : p.label
  return `${PRED_SYMBOL[p.op]} ${side}${p.op === 'near' ? ` (±${p.tolerance})` : ''}`
}

const EPS = 1e-9

/** The span a check is judged over, in sim seconds: `at` is a point; `always` / `eventually` a window. */
function windowOf(check: TestCheck, duration: number): { from: number; to: number } {
  if (check.at !== undefined) return { from: check.at, to: check.at }
  const from = check.from ?? 0
  if (check.always || check.lasts || check.every) return { from, to: check.until ?? Infinity }
  return { from, to: check.until ?? check.within ?? duration }
}

/** ` between t=12s and t=19s`, ` from t=12s`, or nothing for the whole run. */
function describeWindow(check: TestCheck): string {
  if (check.from === undefined && check.until === undefined) return ''
  if (check.until === undefined) return ` from t=${check.from}s`
  return ` between t=${check.from ?? 0}s and t=${check.until}s`
}

/** `2.2..2.35s`, `at least 2s`, `at most 3s`. */
function describeLasts(l: LastsBounds): string {
  if (l.min !== undefined && l.max !== undefined) return `${l.min}..${l.max}s`
  return l.min !== undefined ? `at least ${l.min}s` : `at most ${l.max}s`
}

/** A length in seconds to the millisecond, without trailing zeros. */
const seconds = (t: number): string => `${Number(t.toFixed(3))}s`

const predicateOp = { equals: 0, notEquals: 1, min: 2, max: 3, near: 4, range: 5 }
const verdict = {
  pass: 1, noSource: 2, noOperand: 3, early: 4, absent: 5, absentRhs: 6,
  violation: 7, empty: 8, open: 9, over: 10, vacuous: 11,
}
const STATE_WIDTH = 11

/** JSON carries non-finite observer fields as null. */
export interface TestObservationReport {
  rows: (number | null)[]
  evidence: [SampleValue | null, SampleValue | null][]
  tags: string[]
  more: number
}

/** One observer per run. Keep only the samples quoted by a diagnostic. */
export class TestEvaluator {
  private readonly wasm = observer()
  private readonly keys: string[]
  private readonly preds: Predicate[]
  private readonly seenTags = new Set<string>()
  private readonly evidence = new Map<number, { value?: SampleValue; rhs?: SampleValue }>()
  readonly reads: readonly string[]
  private namesNeeded: boolean

  constructor(private readonly spec: TestSpec) {
    this.keys = spec.checks.map((c, i) => c.tag ?? probeKey(i))
    this.preds = spec.checks.map(predicateOf)
    this.reads = [...new Set([...this.keys, ...this.preds.flatMap(p => p.key !== undefined ? [p.key] : [])])]
    const slots = new Map(this.reads.map((key, i) => [key, i]))
    this.wasm.init(slots.size + spec.checks.length)
    spec.checks.forEach((c, i) => {
      const p = this.preds[i]!
      const mode = c.at !== undefined ? 0 : c.always ? 1 : c.eventually ? 2 : c.lasts ? 3 : 4
      const tags = (c.probe ? 0 : 1) | (p.key !== undefined && p.key !== operandProbeKey(i) ? 2 : 0)
      const right = p.key === undefined ? slots.size + i : slots.get(p.key)!
      if (p.key === undefined) writeSample(this.wasm, right, p.literal)
      const { from, to } = windowOf(c, spec.duration)
      const bounds = c.lasts ?? c.every
      this.wasm.check(mode, predicateOp[p.op], slots.get(this.keys[i]!)!, right, tags, p.hi ?? 0,
        p.tolerance, from, to, bounds?.min ?? 0, bounds?.max ?? Infinity)
    })
    this.namesNeeded = !!this.wasm.needs_names()
  }

  private rows(duration = NaN) {
    return resultRows(this.wasm, duration, 2 + STATE_WIDTH * this.spec.checks.length)
  }

  capture() {
    const rows = this.rows().slice()
    const seen = [...this.seenTags]
    const evidence = [...this.evidence]
    return (fresh: TestEvaluator) => {
      restoreRows(fresh.wasm, rows)
      fresh.namesNeeded = !!fresh.wasm.needs_names()
      for (const tag of seen) fresh.seenTags.add(tag)
      for (const [i, sample] of evidence) fresh.evidence.set(i, sample)
    }
  }

  /** Once all named tags have appeared, the runner only needs the requested slots. */
  get needsNames(): boolean {
    return this.namesNeeded
  }

  sample(time: number, tags: Readonly<Record<string, SampleValue>>): void {
    if (this.namesNeeded) {
      for (const key of Object.keys(tags)) if (key.charCodeAt(0) !== 0) this.seenTags.add(key)
    }
    for (let i = 0; i < this.reads.length; i++) {
      const key = this.reads[i]!
      writeSample(this.wasm, i, Object.hasOwn(tags, key) ? tags[key] : undefined)
    }
    const count = this.wasm.sample(time)
    for (let j = 0; j < count; j++) {
      const i = this.wasm.evidence(j)
      const p = this.preds[i]!
      this.evidence.set(i, { value: tags[this.keys[i]!], rhs: p.key === undefined ? p.literal : tags[p.key] })
    }
    if (this.namesNeeded) this.namesNeeded = !!this.wasm.needs_names()
  }

  private static whyNoTag(names: readonly string[], more: number): string {
    if (names.length === 0) {
      return 'no tags existed in this run at all - the scene published none, which usually means its ST program did not load (check the scene\'s "stProgram" in project.json)'
    }
    more += Math.max(0, names.length - 8)
    const shown = names.slice(0, 8).join(', ')
    return `the run did publish: ${shown}${more > 0 ? `, +${more} more` : ''}`
  }

  /** Why a probe never yielded a value, by kind. `count` with no colour always has a value, so it never gets here. */
  private static whyNoProbe(p: TestProbe): string {
    if ('joint' in p) return 'no such part, or it never commanded that joint'
    if ('lamp' in p) return 'no such part, or it never commanded that lamp'
    if ('pose' in p) return 'no such part in the running scene'
    if ('passed' in p) {
      const why = 'no cargo at all entered its zone in the whole run - is the zone on the cargo\'s path?'
      return p.passed.color !== undefined ? `${why} Or no ${p.passed.color} cargo existed in the run` : why
    }
    if ('square' in p) {
      const why = 'no matching cargo was ever inside its zone - is the zone on the cargo\'s path?'
      return p.square.color !== undefined ? `${why} Or no ${p.square.color} cargo existed in the run` : why
    }
    return `no ${p.count.color} cargo existed in the whole run - is the colour right?`
  }

  /**
   * What to write instead of "`passed` stays 0" over a zone nothing entered. `passed` has no value until a body
   * enters its zone, so that check cannot tell an empty lane from a zone off the path. `count` reads 0 in an empty
   * zone, so it is the probe that says "nothing is ever here".
   */
  private static nothingPassesHint(check: TestCheck): string {
    if (!check.probe || !('passed' in check.probe) || !check.always || (check.max !== 0 && check.equals !== 0)) return ''
    return '. To check that nothing ever passes here, use the same zone and filters under "count": it reads 0 while the zone is empty, so "always" + "max": 0 holds'
  }

  finalize(): TestResult {
    return TestEvaluator.describe(this.spec, this.rows(this.spec.duration), this.preds,
      i => this.evidence.get(i), () => TestEvaluator.whyNoTag([...this.seenTags].sort(), 0))
  }

  /** The linked engine exports the observer's final state, including the
   * two operands at the instant each check retained as evidence. */
  static fromReport(spec: TestSpec, report: TestObservationReport): TestResult {
    if (report.rows.length !== 2 + STATE_WIDTH * spec.checks.length || report.evidence.length !== spec.checks.length)
      throw Error('Invalid test observation report')
    const rows = Float64Array.from(report.rows, value => value ?? NaN)
    return this.describe(spec, rows, spec.checks.map(predicateOf), i => {
      const [value, rhs] = report.evidence[i]!
      return { value: value ?? undefined, rhs: rhs ?? undefined }
    }, () => this.whyNoTag(report.tags, report.more))
  }

  private static describe(
    spec: TestSpec, rows: Float64Array, predicates: Predicate[],
    evidence: (i: number) => { value?: SampleValue; rhs?: SampleValue } | undefined, missingTag: () => string,
  ): TestResult {
    const results: CheckResult[] = spec.checks.map((check, i) => {
      const row = 2 + i * STATE_WIDTH
      const code = rows[row]!, time = rows[row + 1]!, start = rows[row + 2]!
      const stretches = rows[row + 3]!, shortest = rows[row + 4]!, longest = rows[row + 5]!
      const label = check.probe ? describeProbe(check.probe) : (check.tag ?? '(no source)')
      const noun = check.probe ? `probe ${label}` : `tag "${check.tag}"`
      const pred = predicates[i]!
      const { value, rhs } = evidence(i) ?? {}
      const expected = describePredicate(pred, rhs)
      const fail = (detail: string): CheckResult => ({ check, ok: false, detail, failedAt: time })
      const pass = (detail: string): CheckResult => ({ check, ok: true, detail })
      if (code === verdict.noSource) {
        const why = check.probe ? TestEvaluator.whyNoProbe(check.probe) : missingTag()
        return { check, ok: false, detail: `${noun} never appeared (${why})${TestEvaluator.nothingPassesHint(check)}` }
      }
      if (code === verdict.noOperand) {
        const operand = check[pred.op as PredicateKey] as TestOperand
        const why = 'probe' in operand ? TestEvaluator.whyNoProbe(operand.probe) : missingTag()
        return { check, ok: false, detail: `${pred.noun} (the right-hand side) never appeared (${why})` }
      }
      if (check.at !== undefined) {
        if (code === verdict.early) return { check, ok: false, detail: `run ended before t=${check.at}s (duration ${spec.duration}s)` }
        if (code === verdict.absent) return fail(`${noun} not present at t=${time}s`)
        if (code === verdict.absentRhs) return fail(`${pred.noun} (the right-hand side) not present at t=${time}s`)
        return code === verdict.pass ? pass(`${label} ${expected} at t=${time}s`) : fail(`${label} was ${value} at t=${time}s, expected ${expected}`)
      }
      const window = describeWindow(check)
      const when = window || ' during the run'
      const what = `${label} ${describePredicate(pred)}`
      if (check.always) {
        if (code === verdict.violation) return fail(`${label} became ${value} at t=${time.toFixed(2)}s (must always be ${expected}${window})`)
        if (code === verdict.empty) {
          const absent = pred.key !== undefined ? `${label} and ${pred.label} were never both present` : `${label} was never present`
          return fail(`${absent}${when}, so "always ${expected}" held over nothing`)
        }
        return pass(`${label} stayed ${expected} ${window ? window.trimStart() : 'for the whole run'}`)
      }
      if (check.lasts || check.every) {
        const each = longest - shortest <= EPS ? seconds(shortest) : `${seconds(shortest)} to ${seconds(longest)}`
        const elapsed = seconds(time - start)
        if (check.lasts) {
          const bounds = describeLasts(check.lasts)
          if (code === verdict.violation) return fail(`${label} was ${expected} for ${elapsed} from t=${start.toFixed(2)}s (must last ${bounds})`)
          if (code === verdict.open || code === verdict.over) return fail(`${label} was still ${expected} when the run ended, ${elapsed} after t=${start.toFixed(2)}s${code === verdict.over ? '' : ', so how long it lasts is not known'} (must last ${bounds})`)
          if (code === verdict.empty) return fail(`${label} never became ${expected}${when}, so there was nothing to time`)
          return pass(stretches === 1 ? `${what} lasted ${seconds(shortest)}` : `${what} held ${stretches} times, for ${each} each`)
        }
        if (code === verdict.violation) return fail(`${label} became ${expected} at t=${time.toFixed(2)}s, ${elapsed} after the time before (t=${start.toFixed(2)}s; must be ${describeLasts(check.every!)} apart)`)
        if (code === verdict.empty) {
          const why = Number.isNaN(start) ? `never became ${expected}` : `became ${expected} only once (t=${start.toFixed(2)}s)`
          return fail(`${label} ${why}${when}, so there was no interval to time`)
        }
        return pass(stretches === 1 ? `${what} came twice, ${seconds(shortest)} apart` : `${what} came ${stretches + 1} times, ${each} apart`)
      }
      const win = windowOf(check, spec.duration)
      const span = check.from !== undefined ? `between t=${win.from}s and t=${win.to}s` : `within ${win.to}s`
      if (code === verdict.empty) return fail(`${label} never reached ${expected} ${span}`)
      const result = pass(`${label} reached ${expected} at t=${time.toFixed(2)}s`)
      result.satisfiedAt = time
      if (code === verdict.vacuous) result.warning = `already true at the start of the run, so it passes whatever the line does: check it with "at" after it has had time to happen, or check the opposite first`
      return result
    })
    return { ok: results.every(r => r.ok), checks: results }
  }
}

// ---------------------------------------------------------------------------
// Traces: what the run did, for whoever has to work out why a check failed
// ---------------------------------------------------------------------------
//
// A failed check says what was wrong ("Motor was false at t=3.2s"). The cause is in the other tags: Stop went on
// at 3.1 s, the eye saw a box at 3.0 s. An agent debugging a program cannot look at a running scene, but the run is
// deterministic, so it can be handed the run itself: every tag's value at the start of a window and each change
// inside it. That is small where a sample-per-step dump is not (an encoder changes every step, a stop button once).

/** One tag through a stretch of the run: its value at `from`, then each change, in sim seconds. */
export interface TagTrace {
  tag: string
  /** the value at the start of the window (absent: the tag did not exist yet) */
  start?: SampleValue
  changes: { t: number; v: SampleValue }[]
}

/** A stretch of the run to record: [from, to] in sim seconds. */
export interface TraceWindow {
  from: number
  to: number
}

/**
 * Records tag changes from the samples a run is fed (`sample`, the same table the evaluator sees). `tags`: the tags to
 * keep, or every one; `windows`: the stretches to keep them in, or the whole run. A value held from before a window
 * is its `start`, so a tag that did not move in the window still says what it was.
 */
export class TraceRecorder {
  private readonly last = new Map<string, SampleValue>()
  private readonly traces: Map<string, TagTrace>[]
  /** The tags it keeps, or null for every one: all of a sample that it reads. */
  readonly tags: ReadonlySet<string> | null

  constructor(
    tags: readonly string[] | 'all',
    private readonly windows: readonly TraceWindow[] = [{ from: 0, to: Infinity }],
  ) {
    this.tags = tags === 'all' ? null : new Set(tags)
    this.traces = windows.map(() => new Map())
  }

  capture() {
    const last = new Map(this.last)
    const traces = structuredClone(this.traces)
    return (fresh: TraceRecorder) => {
      for (const [key, value] of last) fresh.last.set(key, value)
      traces.forEach((trace, i) => { fresh.traces[i] = structuredClone(trace) })
    }
  }

  sample(time: number, tags: Readonly<Record<string, SampleValue>>): void {
    for (const key of Object.keys(tags)) {
      if (key.charCodeAt(0) === 0) continue // probe bookkeeping, not a tag anyone can name
      if (this.tags && !this.tags.has(key)) continue
      const v = tags[key]!
      const before = this.last.get(key)
      this.windows.forEach((w, k) => {
        if (time < w.from - EPS || time > w.to + EPS) return
        const into = this.traces[k]!
        let tr = into.get(key)
        if (!tr) {
          // what it held coming into the window; a tag first seen here starts at what it first reads
          tr = { tag: key, start: before ?? v, changes: [] }
          into.set(key, tr)
          if (before === undefined) return
        }
        if (before !== v) tr.changes.push({ t: time, v })
      })
      this.last.set(key, v)
    }
  }

  /** The traces of window `k` (the only one, by default), by tag name. `changedOnly` leaves out tags that held. */
  result(k = 0, changedOnly = false): TagTrace[] {
    return [...(this.traces[k]?.values() ?? [])].filter((t) => !changedOnly || t.changes.length > 0).sort((a, b) => a.tag.localeCompare(b.tag))
  }
}

/** A trace as lines of text, for a terminal or a log: `Stop  FALSE, at 3.100s TRUE`, each time joined to the value it
 *  starts (an arrow between a value and the next time read as that value's time). A tag that changes too often to
 *  read (an encoder, a position) is cut to its first and last few changes, with the count between. With `between`
 *  (seconds, from and to) a line shows that stretch of the run only: the value going into it, then each change in it. */
export function formatTrace(traces: readonly TagTrace[], maxChanges = 8, between?: readonly [number, number]): string[] {
  // a string is a 64-bit integer's digits or a STRING's text, shown as it is (an empty one as '')
  const show = (v: SampleValue): string => (typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : v === '' ? "''" : typeof v === 'string' || Number.isInteger(v) ? String(v) : String(Number(v.toPrecision(6))))
  const at = (c: { t: number; v: SampleValue }): string => `at ${c.t.toFixed(3)}s ${show(c.v)}`
  const width = Math.max(0, ...traces.map((t) => t.tag.length))
  return traces.map((t) => {
    const before = between ? t.changes.filter((c) => c.t < between[0]) : []
    const start = before.length > 0 ? before[before.length - 1]!.v : t.start
    const head = start === undefined ? '(none)' : show(start)
    const cs = between ? t.changes.filter((c) => c.t >= between[0] && c.t <= between[1]) : t.changes
    const shown = cs.length <= maxChanges ? cs.map(at) : [...cs.slice(0, maxChanges / 2).map(at), `... ${cs.length - maxChanges} more ...`, ...cs.slice(-maxChanges / 2).map(at)]
    return `${t.tag.padEnd(width)}  ${[head, ...shown].join(', ')}`
  })
}
