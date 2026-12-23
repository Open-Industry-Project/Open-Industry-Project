import { feedPlan } from './builtinFeed'
import { compileBuiltin, type Builtin } from './builtinRuntime'
import { oipController } from '../core/parts/oipCompiler'
import { isOipScript } from '../core/parts/oipSource'
import { motionTrig } from '../core/motionTrig'
import type { ComponentCopies } from './componentMigration'
import type { PartSignals } from './partSignals'
// Both part paths share one set of input bindings and output buffers.
// Only the host can access the compiled controllers and their state.
// See docs/part-sandbox.md for script isolation and the copy rules.

import { createGeometryBuilder } from '../core/geometry/geometryBuilder'
import { canonicalMeshParts } from '../core/geometry/geometryEval'
import { hostCopy } from '../core/hostCopy'
import { bindTagParams, tagKey } from './tagBindings'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { Rng } from '../core/rng'
import { arrayInstanceDeltas, copyGripName, posableRestPlaces, type PosableArraySpec, type RigParams, type SubPose } from '../core/rig/rigPose'
import { buildMagazines, type Magazine, type MagazineIo } from './magazines'
import type { RigGeometry, RigJoint } from '../core/parts/partPackage'
import { robotSlotSolver } from '../core/robot/robotPattern'
import { robotLineSolver } from '../core/robot/robotLine'
import { createRobot, robotDeclOf, type Robot, type RobotDecl, type RobotHost } from '../core/robot/robotController'
import { robotToolParts } from '../core/robot/robotTools'
import { stepAxis, type Axis } from '../core/motionAxis'
import { advanceMotion, captureServo } from '../core/motionRows'
import { buildServos, servoHandle } from './partServos'
import { ConveyorLatch, type Interlocks } from './conveyorState'
import { compileComponents, type ComponentOp } from '../core/parts/componentProgram'
import { bindComponentLimits } from './componentLimits'
import { componentReference } from './componentReference'
import type { compileDevice, DeviceSpec } from './deviceCompiler'
import { MAX_TAG_TEXT } from './compiledReaders'
import { machineController, machineProgram, standaloneMachine } from './deviceMachine'
import { compileDrive, type DriveSpec } from './driveCompiler'
import { SpeedRamp } from './speedRamp'
import { approach, JointMotion } from './jointMotion'
import { PartTiming, PartClock } from './partSleep'
import { JointCommands } from './jointCommands'
import type { BeamHit, BehaviorInput, BehaviorOutput, CargoMark, CargoOp, DeckDriveOut, SpawnReq, TagVal, TravelAsk } from './behaviorTypes'
export type { BehaviorInput, BehaviorOutput, CargoOp, DeckDriveOut, TravelAsk }
import type { ZoneMix, ZoneTally } from '../core/frame'
import type { GeometryContext, ParamSchema, ParamsOf, ParamValue, PartContext, PartDefinition, Servo, SnapSpec, UnitLoadDecl, Vec3 } from '../core/parts/partApi'
import { MAX_PORT_LENGTH } from '../core/parts/tagPort'

// the runtime's writable view of the context the script sees as readonly
type MutableContext = { -readonly [K in keyof PartContext]: PartContext[K] }

export function partClock(handle: number): PartClock | undefined {
  return instances.get(handle)?.again.clock
}

interface Instance {
  builtin?: Builtin
  robot: Robot | null
  components?: ComponentOp[]
  reference?: ReturnType<typeof componentReference>
  deviceSpec?: DeviceSpec
  standalone?: ReturnType<typeof standaloneMachine>
  driveSpec?: DriveSpec
  def: PartDefinition
  ctx: MutableContext
  /** init() is still owed: it runs at the start of the first step, not in create() - see create() */
  needsInit: boolean
  /** the part asked to be called on the next step (ctx.again) */
  again: PartTiming
  /** the part's magazine links (RigLink.magazine), stepped after its own step, each with the calls it commands by */
  magazines: { mag: Magazine; io: MagazineIo }[]
  /** Only changes to inputs read on the last call need to wake a waiting part. */
  reads: { speeds: boolean; zoneDetails: boolean }
  out: {
    sv: [number, number, number]
    tags: Record<string, TagVal>
    joints: Record<string, number>
    grips: Record<string, boolean>
    lamps: Record<string, boolean>
    values: Record<string, number | boolean>
    displays: Record<string, number | boolean | string>
    subPoses: Record<string, SubPose>
    spawns: SpawnReq[]
    despawns: string[]
    cargo: CargoOp[]
    drive: { forward: number; turn: number } | null
    arc: { cx: number; cz: number; omega: number } | null
    deckSpeed: number | number[] | null
    deckDrives: Record<string, DeckDriveOut> | null
    copySpeeds: Record<string, number[]> | null
    travel: TravelAsk | null
    robotFailed: string | null
  }
  /** host tag tables held by reference (never copied): cur = this tick's, prev = last tick's (backs
   *  ctx.rising/falling), driven = the controller's output-ownership set. Safe to share because hosts
   *  replace a table object when its values change (never mutate one in place) and the ctx closures only
   *  read elements, so a script can never reach the objects. stepDirect pointer-swaps these each tick. */
  tags: PartTags
  /** host-applied (clamped) joint state from the previous tick, read by ctx.measured.joints (closed-loop feedback) */
  measuredJoints: Record<string, number>
  /** host gripper held-state from the previous tick (true = actually carrying cargo), read by ctx.measured.grips */
  measuredGrips: Record<string, boolean>
  /** this tick's sensing tables, held by reference like `tags` and pointer-swapped each tick (clearing with
   *  `delete` and refilling would be the largest cost of a sensing part's call). Safe for the
   *  same reasons: the host builds fresh tables every tick, and the ctx accessors return copies or numbers, so a
   *  script never reaches the objects. beams = beam hits by name; zones = cargo count per detection zone
   *  (C-despawn); zoneAges = summed cargo age per zone (ctx.zoneAge); zoneMarks = per zone, how many cargo
   *  bodies in it carry each truthy mark (ctx.marked); zoneMix = per zone, its count and age by product and by kind
   *  (ctx.zone's filter); weights = kg on each load-cell link (ctx.weight). */
  sensed: { beams: Record<string, BeamHit>; zones: Record<string, number>; zoneAges: Record<string, number>; zoneMarks: Record<string, Record<string, number>>; zoneMix: Record<string, ZoneMix>; weights: Record<string, number>; contacts?: Record<string, boolean> }
  /** Per-tick input for the ctx.used() closure. */
  inUsed: { used: boolean; links: readonly string[] }
  /** holder for the scene's live conveyor speeds (partId → commanded speed), so ctx.conveyorRunning(id) - the
   *  spawner interlock - reads whether a referenced conveyor is running. Reference-swapped each tick (not copied). */
  inConveyorSpeeds: { v: Interlocks }
  motion?: JointMotion
  jointCommands?: JointCommands
  /** The host steps servo axes after the script issues its commands. */
  servos: Map<string, Axis>
  /** this tick's held-load reach per gripper (StepInput.gripWidths), for the robot controller */
  heldWidths: { v: Record<string, number> | undefined }
}

/** The host retains only resolved string keys. Conditional reads are discovered
 *  again on each call. A long or invalid list falls back to watching all tags. */
export class PartTags {
  cur: Record<string, TagVal> = {}
  prev: Record<string, TagVal> = {}
  driven: Record<string, TagVal> = {}
  private signals?: PartSignals
  private declared?: string[]
  private readonly bindings: number[] = []
  private readAt = 0

  declareInput(key: string): void {
    const names = this.declared ??= []
    if (names.length < MAX_PORT_LENGTH) names.push(key)
  }

  bind(signals?: PartSignals): void {
    this.signals = signals
    this.bindings.length = 0
    if (signals && this.declared) {
      for (const name of this.declared) this.bindings.push(signals.image.slot(name))
    }
  }

  /** Reuse the slot at this call position only while its name still matches.
   * Branches, dynamic names and reattachment can all change the binding. */
  read(key: string): TagVal | undefined {
    const image = this.signals?.image
    if (!image || typeof key !== 'string') return this.cur[key]
    const at = this.readAt++
    let slot = this.bindings[at]
    if (slot === undefined || image.names[slot] !== key) {
      slot = image.slot(key)
      if (slot < 0) return this.cur[key]
      if (at < this.bindings.length || at < 64) this.bindings[at] = slot
    }
    return image.read(slot)
  }

  private readonly keys: string[] = []
  private count = 0
  private all = false

  begin(): void {
    this.readAt = 0
    this.count = 0
    this.all = false
  }

  track(key: string): void {
    if (this.all) return
    if (typeof key !== 'string' || this.count >= 64) {
      this.all = true
      return
    }
    if (this.count === this.keys.length) this.keys.push(key)
    else this.keys[this.count] = key
    this.count++
  }

  /** An edge that fired can clear on the next input update even if its own bit stays put. */
  edge(fired: boolean): boolean {
    if (fired) this.all = true
    return fired
  }

  /** Stable until the next call. A part watching every input stays on the step list. */
  watchedKeys(): readonly string[] | undefined {
    if (this.all) return undefined
    this.keys.length = this.count
    return this.keys
  }

  same(next: Record<string, TagVal>): boolean {
    if (next === this.cur) return true
    if (this.all) return false
    for (let i = 0; i < this.count; i++) {
      const key = this.keys[i]!
      if (!Object.is(this.cur[key], next[key])) return false
    }
    return true
  }
}

/** Both the indexed and reference paths carry the same declared drive. */
export function hasLinearSurfaceDrive(handle: number): boolean {
  return instances.get(handle)?.components?.some(op => op.kind === 'surfaceDrive' && op.surface !== 'arc' && !op.deck) ?? false
}

export function hasComponentProgram(handle: number): boolean {
  return !!instances.get(handle)?.components
}

/** A sensor's old sample no longer describes its new pose. A compound
 * device can also need that sample for local feedback on the next tick. */
export function sensorOnly(handle: number): boolean {
  const ops = instances.get(handle)?.components
  return !!ops?.length && ops.every(({ kind }) => kind === 'presence' || kind === 'distance' ||
    kind === 'color' || kind === 'curtain' || kind === 'loadCell' || kind === 'contact')
}

export function compiledComponents(handle: number): readonly ComponentOp[] | undefined {
  const inst = instances.get(handle)
  if (!inst?.driveSpec && !inst?.deviceSpec) return
  // An archived SDK part can acquire its instructions in the device compiler.
  return inst.components ?? (inst.deviceSpec?.ops.length ? inst.deviceSpec.ops : undefined)
}

export function deviceSpec(handle: number): DeviceSpec | undefined {
  return instances.get(handle)?.deviceSpec
}

export function builtinKind(handle: number): Builtin['kind'] | undefined {
  return instances.get(handle)?.builtin?.kind
}

/** A spawner whose releases vary, described for the Rust world. */
export function variableFeed(handle: number) {
  const inst = instances.get(handle)
  const kind = inst?.builtin?.kind
  if (kind !== 'boxFeed' && kind !== 'palletFeed') return
  return feedPlan(inst!.ctx.params, kind === 'palletFeed', inst!.builtin!.state![15]!, tagKey)
}

/** A passive callback can still have a servo or magazine attached by its rig. */
export function passivePart(handle: number): boolean {
  const part = instances.get(handle)
  return part?.builtin?.kind === 'passive' && !part.servos.size && !part.magazines.length
}

/** A script can keep arbitrary data in its closure. Only recognized programs
 * have a complete state record and can resume without running their history. */
export function captureBuiltin(handle: number) {
  const part = instances.get(handle)
  if (!part?.builtin) return null
  const { kind } = part.builtin
  const job = part.robot?.checkpoint()
  const state = part.builtin.state?.slice()
  const servos = Array.from(part.servos, ([name, axis]) => [name, captureServo(axis)] as const)
  const magazines = part.magazines.map(({ mag }) => mag.capture())
  const joints = { ...part.measuredJoints }
  const grips = { ...part.measuredGrips }
  const { requested, clock } = part.again
  const timing = clock && { period: clock.period, seconds: clock.seconds, deadline: clock.deadline, scheduled: clock.scheduled }
  return (target: number, trackClock: (clock: PartClock) => void) => {
    const fresh = instances.get(target)
    if (fresh?.builtin?.kind !== kind || fresh.magazines.length !== magazines.length) throw Error('Built-in changed during restore')
    if (job) fresh.robot!.restore(job, fresh.ctx.params)
    if (state) fresh.builtin.state!.set(state)
    for (const [name, restore] of servos) restore(fresh.servos.get(name)!)
    magazines.forEach((restore, i) => restore(fresh.magazines[i]!.mag))
    Object.assign(fresh.measuredJoints, joints)
    Object.assign(fresh.measuredGrips, grips)
    fresh.again.requested = requested
    if (timing) {
      fresh.again.clock = new PartClock(timing.period, timing.seconds, timing.deadline)
      if (timing.scheduled) trackClock(fresh.again.clock)
    }
  }
}

export function driveSpec(handle: number): DriveSpec | undefined {
  return instances.get(handle)?.driveSpec
}

export function partTags(handle: number): PartTags | undefined {
  return instances.get(handle)?.tags
}

const CLEAR_BEAM: BeamHit = { hit: false, distance: 0, color: [0, 0, 0] }
const EMPTY_SPEEDS: Record<string, number> = {} // shared empty conveyor-speed map (scene has no conveyors this tick)
// Cap on a published display string. A display crosses the worker boundary every tick it changes, so an
// unbounded string is a per-tick postMessage cost a part could set arbitrarily high; a panel field that
// needs more than this has outgrown a readout.
const MAX_DISPLAY_CHARS = 64
export { MAX_TAG_TEXT }
const EMPTY_TAGS: Record<string, TagVal> = {} // shared empty tag table (host sent none this tick)
// shared empty sensing tables (host sent none this tick); frozen, since every instance holds the same ones
const NO_BEAMS: Record<string, BeamHit> = Object.freeze({})
const NO_COUNTS: Record<string, number> = Object.freeze({})
const NO_MARKS: Record<string, Record<string, number>> = Object.freeze({})
const NO_MIX: Record<string, ZoneMix> = Object.freeze({})
// What a call hands back for an output it did not write. Every container is made on the call's first write to it, so a
// part that writes one tag no longer allocates eleven containers per call. Frozen, since every instance shares them;
// a host must not write into an output (SimWorld copies the tags before it adds the travel count).
const NO_OUT: Record<string, never> = Object.freeze({})
const NO_LIST: never[] = Object.freeze([]) as unknown as never[]

const MAX_SPAWNS_PER_TICK = 8 // a buggy behavior can't flood the world in one tick
// Values a part hands to ctx are read once into locals and validated there. Checking a field and then reading it
// again lets a getter (or a Proxy, or the part's own `.every`) pass the check and hand back NaN or an object on the
// second read, straight into physics or the frame (docs/part-sandbox.md).
const finiteOrUndef = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined)

/** what ctx.setDeckDrive commands one deck with */
type DeckDrive = { speed: number } | { velocity: Vec3 } | { arc: { center: { x: number; z: number }; omega: number } }

/** a deck drive as the part gave it, or null when it names none of the three or holds a number that is not finite */
function deckDriveOf(d: unknown): DeckDriveOut | null {
  if (!d || typeof d !== 'object') return null
  const o = d as { speed?: unknown; velocity?: { x?: unknown; y?: unknown; z?: unknown }; arc?: { center?: { x?: unknown; z?: unknown }; omega?: unknown } }
  const given = (o.speed !== undefined ? 1 : 0) + (o.velocity !== undefined ? 1 : 0) + (o.arc !== undefined ? 1 : 0)
  if (given !== 1) return null
  if (o.speed !== undefined) {
    const s = finiteOrUndef(o.speed)
    // Radians on the deck. Only the OIP Script reference runner gives one.
    const heading = finiteOrUndef((d as { heading?: unknown }).heading)
    return s === undefined ? null : { kind: 'speed', speed: s, ...(heading && { heading }) }
  }
  if (o.velocity !== undefined) {
    const vx = finiteOrUndef(o.velocity?.x)
    const vy = finiteOrUndef(o.velocity?.y)
    const vz = finiteOrUndef(o.velocity?.z)
    return vx === undefined || vy === undefined || vz === undefined ? null : { kind: 'velocity', vx, vy, vz }
  }
  const cx = finiteOrUndef(o.arc?.center?.x)
  const cz = finiteOrUndef(o.arc?.center?.z)
  const omega = finiteOrUndef(o.arc?.omega)
  return cx === undefined || cz === undefined || omega === undefined ? null : { kind: 'arc', cx, cz, omega }
}
/** the first three entries of `v`, each read once, when all are finite numbers */
function readVec3(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v)) return null
  const a = finiteOrUndef(v[0])
  const b = finiteOrUndef(v[1])
  const c = finiteOrUndef(v[2])
  return a === undefined || b === undefined || c === undefined ? null : [a, b, c]
}
/** the first four entries of `v` as a unit quaternion, each read once, when all are finite and not all zero */
function readQuat(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v)) return null
  const q = [finiteOrUndef(v[0]), finiteOrUndef(v[1]), finiteOrUndef(v[2]), finiteOrUndef(v[3])]
  if (q.some((c) => c === undefined)) return null
  const [x, y, z, w] = q as number[]
  const len = Math.hypot(x!, y!, z!, w!)
  return len > 1e-9 ? [x! / len, y! / len, z! / len, w! / len] : null
}
/** The servo axes of a rig's servo joints, limits resolved against this instance's params, each starting at its
 *  joint's rest value (clamped into its limits). Bad entries are skipped: validatePart reports them. */
/** Each posable array link's instance count for these params: the count the sim builds its instance bodies to. */
function buildArrayCounts(arraysJson: string | undefined, params: Record<string, ParamValue>): Map<string, number> {
  const counts = new Map<string, number>()
  if (!arraysJson) return counts
  for (const a of JSON.parse(arraysJson) as PosableArraySpec[]) counts.set(a.name, arrayInstanceDeltas(a.array, params as RigParams, undefined, a.showParam).length)
  return counts
}

/** The rig's joints from create()'s jointsJson, or none. */
function rigJointsOf(jointsJson: string | undefined): RigJoint[] {
  if (!jointsJson) return []
  const joints = JSON.parse(jointsJson) as RigJoint[]
  return Array.isArray(joints) ? joints : []
}

/** the longest per-bed speed array a part may hand setSurfaceSpeed */
const MAX_DECK_SPEEDS = 1024

// the pure motion utilities behind ctx.clamp/angleDelta/approachAngle/steer (module scope so the ctx
// methods can share them). All deterministic, all total: bad input degrades to a safe value, never throws.
const clampNum = (v: number, lo: number, hi: number): number => (Number.isNaN(v) ? lo : Math.min(Math.max(v, lo), hi))
const angleDeltaNum = (from: number, to: number): number => motionTrig.atan2(motionTrig.sin(to - from), motionTrig.cos(to - from))

const instances = new Map<number, Instance>()
let nextHandle = 1
let lastError = ''

// Cumulative cost split of stepDirect across all instances, ms - the in-process host ships it in
// StepStats.phases (as scriptTags/scriptSetup/scriptBody, subsets of phases.script) so perf probes can
// window-diff it. Without a performance API the counters stay at zero.
// Off by default: these four timers sit inside the region world.ts times as
// `phases.script`, and a worker-thread performance.now() takes ~350 ns. With them on, ~1.4 us of every
// part's reported ~5-7 us/step script cost is the measurement itself (a constant per-call overhead, which
// makes the floor look flat and body-independent). `setPerfEnabled` turns them on for a profiling
// run; the shipping path calls no timer. See docs / the phys-thread ledger.
let perfEnabled = false
const now: () => number = typeof performance !== 'undefined' ? () => (perfEnabled ? performance.now() : 0) : () => 0

/** Enable the per-call cost split (profiling runs only - it measurably inflates what it measures). */
export function setPerfEnabled(on: boolean): void {
  perfEnabled = on
}
const perf = { tagsMs: 0, setupMs: 0, bodyMs: 0 }

/** cumulative stepDirect cost split: tags = the input-refresh churn (prevTags/inTags/driven/beams/zones),
 *  setup = the rest of the pre-step work (feedback merges + output resets), body = the script's own step() */
export function perfStats(): { scriptTags: number; scriptSetup: number; scriptBody: number } {
  return { scriptTags: perf.tagsMs, scriptSetup: perf.setupMs, scriptBody: perf.bodyMs }
}

export function resetPerfStats(): void {
  perf.tagsMs = perf.setupMs = perf.bodyMs = 0
}

function fail(message: string): void {
  lastError = message
}

// Deterministic seed from the resolved params: same params → same rng stream, so a fresh run
// reproduces it exactly. No Math.random / Date - determinism is a hard requirement (FNV-1a hash). To
// decorrelate two otherwise-identical instances, give them a distinct `seed` param.
function seedFrom(paramsJson: string): number {
  let h = 0x811c9dc5 >>> 0
  for (let i = 0; i < paramsJson.length; i++) {
    h ^= paramsJson.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

export function create(source: string, paramsJson = '{}', jointsJson?: string, arraysJson?: string, geometry?: RigGeometry, mode: 'indexed' | 'reference' = 'indexed',
  deviceCompiler?: typeof compileDevice, copies?: ComponentCopies): number {
  try {
    // OIP declarations are host data. A single package can have thousands
    // of distinct tag bindings. JavaScript callbacks need a fresh closure.
    const copy = copies?.byParams.get(paramsJson)
    const shared = copy?.def ?? copies?.oip
    const { def: captured, error: compileError } = shared ? { def: shared, error: '' } : instantiatePartScript(source)
    if (!captured) {
      fail(compileError)
      return 0
    }
    if (copies && !shared && isOipScript(source)) copies.oip = captured
    const params = resolvePartParams(captured.params, JSON.parse(paramsJson) as Record<string, ParamValue>)
    const components = copy ? copy.components.map(op => ({ ...op })) : compileComponents(captured, params, tagKey)
    const rigJoints = rigJointsOf(jointsJson)
    if (components) bindComponentLimits(components, rigJoints, params)
    if (copies && !copy && components && !captured.dispose && !captured.geometry && !captured.robot)
      copies.byParams.set(paramsJson, { def: copies.oip ?? hostCopy(captured), components })
    const reference = components && componentReference(components, row => posableRestPlaces(arraysJson, row, params as RigParams))
    const def: PartDefinition = reference ? { ...captured, react: reference } : captured
    const handle = nextHandle++
    // Off, the spawner's tumble setting leaves its random sequence as it was before the setting existed.
    const seeding = params.tumble === false && oipController(captured)?.kind === 'boxFeed' ? { ...params, tumble: undefined } : params
    const seed = seedFrom(JSON.stringify(seeding))
    const rng = new Rng(seed)
    const indexed = mode === 'indexed'
    const servos = buildServos(rigJoints, params, indexed)
    const jointCommands = indexed && rigJoints.length ? new JointCommands(rigJoints.length) : undefined
    const robotDecl = robotDeclOf(def.robot)
    const robot = robotDecl ? createRobot(robotDecl, rigJoints) : null
    // a robot's pattern slots are solved on the rig, so a host that hands over the rig lets Move in pattern run
    const slot = robotDecl && geometry ? robotSlotSolver(geometry, robotDecl, params) : null
    // and its straight-line moves, so a host that hands over the rig lets a Move run in a straight line
    const line = robotDecl && geometry ? robotLineSolver(geometry, robotDecl, params) : null
    // the held loads' reach this tick, read by the robot controller's grip joint (ref-swapped each step)
    const heldWidths: { v: Record<string, number> | undefined } = { v: undefined }
    const arrayCounts = buildArrayCounts(arraysJson, params)
    // a product param keeps its product's settings as JSON in the param its `settings` names
    const magazineMap = buildMagazines(arraysJson, params as RigParams, (productParam) => {
      const spec = def.params?.[productParam] as { settings?: unknown } | undefined
      const raw = typeof spec?.settings === 'string' ? params[spec.settings] : undefined
      const given: Record<string, number | boolean | string> = {}
      if (typeof raw !== 'string' || !raw) return given
      try {
        const o: unknown = JSON.parse(raw)
        if (o && typeof o === 'object' && !Array.isArray(o)) {
          for (const k of Object.keys(o)) {
            const v = (o as Record<string, unknown>)[k]
            if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) given[k] = v
          }
        }
      } catch {
        // settings that do not read: the product's own defaults
      }
      return given
    })
    // a bit call on a REAL tag reads a set point of 0.4 as TRUE: it throws, naming the number call to use
    const tagsBox = new PartTags()
    // Indexed components already have typed slots in ComponentSchedule.
    const realTags = bindTagParams(indexed && components ? undefined : def.params, params, tagsBox)
    const bitOnReal = (name: string, call: string, use: string): void => {
      const real = realTags.get(tagKey(name))
      if (real) throw new Error(`${call}('${name}'): the param ${real.param} declares it ${real.stType}, and ${call} reads it as a bit. Use ctx.${use}`)
    }
    const servoHandles: Record<string, Servo> = {}
    for (const [name, ax] of servos) servoHandles[name] = servoHandle(ax)
    Object.freeze(servoHandles)
    const out: Instance['out'] = {
      sv: [0, 0, 0] as [number, number, number],
      tags: NO_OUT,
      joints: NO_OUT,
      grips: NO_OUT,
      lamps: NO_OUT,
      values: NO_OUT,
      displays: NO_OUT,
      subPoses: NO_OUT,
      spawns: NO_LIST,
      despawns: NO_LIST,
      cargo: NO_LIST,
      drive: null as { forward: number; turn: number } | null,
      arc: null as { cx: number; cz: number; omega: number } | null,
      deckSpeed: null as number | number[] | null,
      deckDrives: null as Record<string, DeckDriveOut> | null,
      copySpeeds: null as Record<string, number[]> | null,
      travel: null as TravelAsk | null,
      robotFailed: null as string | null,
    }
    // host tag tables by reference (cur = this tick, prev = last tick, driven = output ownership) - the
    // ctx closures below read through this box, so stepDirect retargets the references each tick (same
    // ref-swap pattern as inConveyorSpeeds) instead of copying tables per part per tick
    const controller = oipController(captured)
    const readKey = def.react || controller?.reactive ? (name: string) => {
      const key = tagKey(name)
      tagsBox.track(key)
      return key
    } : tagKey
    // a text tag is not a bit: it reads as false here and through ctx.readText as itself
    const readBoolTag = (v: TagVal | undefined): boolean => (typeof v === 'number' ? v !== 0 : v === true)
    const sensed: Instance['sensed'] = { beams: NO_BEAMS, zones: NO_COUNTS, zoneAges: NO_COUNTS, zoneMarks: NO_MARKS, zoneMix: NO_MIX, weights: NO_COUNTS }
    // the tally a zone filter picks out (ZoneFilter), or undefined for no usable filter: read field by field, so the
    // script's object is never kept
    const filtered = (zone: string, filter: unknown): ZoneTally | null | undefined => {
      if (typeof filter !== 'object' || filter === null) return undefined
      const { part, kind } = filter as { part?: unknown; kind?: unknown }
      const mix = sensed.zoneMix[zone]
      if (typeof part === 'string' && part) return mix?.products[part] ?? null
      if (kind === 'box' || kind === 'pallet' || kind === 'tote') return mix?.kinds[kind] ?? null
      return undefined
    }
    const inUsed: { used: boolean; links: readonly string[] } = { used: false, links: [] }
    const inConveyorSpeeds: { v: Interlocks } = { v: EMPTY_SPEEDS } // ref-swapped each tick from input
    // Persistent last-commanded pose, separate from `out` (which carries only this tick's commands). Declared
    // joints/grippers seed to their rest state (0 / open) so reading a declared name never returns undefined -
    // `ctx.joints.shoulder` reflects what the part last commanded. The host-applied (clamped) pose is a
    // separate read channel: `ctx.measured.joints` (see `measuredJoints` below).
    const jointState: Record<string, number> = {}
    for (const j of def.joints ?? []) jointState[j] = 0
    const gripState: Record<string, boolean> = {}
    for (const g of def.grippers ?? []) gripState[g] = false
    const lampState: Record<string, boolean> = {}
    for (const l of def.lamps ?? []) lampState[l] = false
    // host-applied joint feedback (closed-loop read half of `joints`): seeded to rest (0) for declared
    // joints so ctx.measured.joints.<name> never reads undefined. The host refreshes them each tick.
    const measuredJoints: Record<string, number> = {}
    for (const j of def.joints ?? []) measuredJoints[j] = 0
    // host-applied gripper feedback (closed-loop read half of `grips`): true only when the gripper is
    // actually carrying cargo. Declared grippers start false. The host refreshes them each tick.
    const measuredGrips: Record<string, boolean> = {}
    for (const g of def.grippers ?? []) measuredGrips[g] = false
    // this call's output containers, made on the first write (NO_OUT)
    // Photoeyes often write the same single bit on every call. Keep one such result per
    // instance and copy on a second write so retained frames never see it change.
    let borrowed = false
    let bitName: string | undefined
    let bitValue = false
    let bitTags: Record<string, TagVal> | undefined
    const tagsOut = (): Record<string, TagVal> => {
      if (out.tags === NO_OUT) out.tags = {}
      else if (out.tags === bitTags) {
        if (borrowed) out.tags = { ...bitTags }
        bitTags = undefined
      }
      return out.tags
    }
    const subPosesOut = (): Record<string, SubPose> => (out.subPoses === NO_OUT ? (out.subPoses = {}) : out.subPoses)
    const cargoOut = (): CargoOp[] => (out.cargo === NO_LIST ? (out.cargo = []) : out.cargo)
    const commandJoint = (name: string, value: number): void => {
      // a servo poses its own joint from its profile; a direct write would fight it, so it is ignored
      if (Number.isFinite(value) && !servos.has(name)) {
        jointState[name] = value
        if (jointCommands) jointCommands.write(name, value)
        else (out.joints === NO_OUT ? (out.joints = {}) : out.joints)[name] = value
      }
    }
    const commandGrip = (name: string, on: boolean): void => {
      const v = on === true
      gripState[name] = v
      ;(out.grips === NO_OUT ? (out.grips = {}) : out.grips)[name] = v
    }
    // A single indicator has just two possible output tables. A second write needs its own table.
    const lamp = def.lamps?.length === 1 ? def.lamps[0] : undefined
    const indicator = lamp === undefined ? undefined : { name: lamp, lit: { [lamp]: true }, dark: { [lamp]: false } }
    const commandLamp = (name: string, on: boolean): void => {
      const v = on === true
      lampState[name] = v
      if (out.lamps === NO_OUT && indicator && name === indicator.name) out.lamps = v ? indicator.lit : indicator.dark
      else {
        if (indicator && (out.lamps === indicator.lit || out.lamps === indicator.dark)) out.lamps = { ...out.lamps }
        ;(out.lamps === NO_OUT ? (out.lamps = {}) : out.lamps)[name] = v
      }
    }
    const motion = def.joints?.length ? new JointMotion(Object.keys(jointState)) : undefined
    const again = new PartTiming()
    const reads = { speeds: false, zoneDetails: false }
    const robotHost: RobotHost | undefined = robot ? {
      heldReach: g => heldWidths.v?.[g],
      hasValue: tag => tagsBox.read(readKey(tag)) !== undefined,
      ...(slot ? { slot } : {}),
      ...(line ? { line } : {}),
      failed: message => { out.robotFailed = message },
    } : undefined
    const ctx: MutableContext = {
      dt: 0,
      simTime: 0,
      params,
      position: { x: 0, y: 0, z: 0 },
      forward: { x: 1, y: 0, z: 0 },
      rng: () => rng.next(),
      approach: (current, target, maxDelta) => approach(current, target, maxDelta),
      approachAngle: (current: number, target: number, maxDelta: number): number => {
        if (!Number.isFinite(current) || !Number.isFinite(target) || !Number.isFinite(maxDelta)) return current
        const step = Math.abs(maxDelta)
        const d = angleDeltaNum(current, target) // shortest signed arc, so the slew never goes the long way
        if (d > step) return current + step
        if (d < -step) return current - step
        return current + d // snap: equals target modulo 2π, continuous with current (no wrap jump)
      },
      approachVec: (current: readonly number[], target: readonly number[], maxDelta: number): number[] => {
        const step = Number.isFinite(maxDelta) ? Math.abs(maxDelta) : 0
        // per-element spans, tracking the dominant distance so every element arrives on the same tick
        let maxAbs = 0
        const spans = current.map((c, i) => {
          const t = target[i]
          const d = Number.isFinite(c) && typeof t === 'number' && Number.isFinite(t) ? t - c : 0
          const a = Math.abs(d)
          if (a > maxAbs) maxAbs = a
          return d
        })
        const s = maxAbs > step && maxAbs > 0 ? step / maxAbs : 1 // 1 = within reach → snap onto the target
        return current.map((c, i) => c + spans[i]! * s)
      },
      angleDelta: (from: number, to: number): number => angleDeltaNum(from, to),
      clamp: (v: number, lo: number, hi: number): number => clampNum(v, lo, hi),
      heading: (): number => motionTrig.atan2(-ctx.forward.z, ctx.forward.x),
      steer: (target: { x: number; z: number }, opts: { speed: number; turnRate: number }): { forward: number; turn: number; distance: number } => {
        const dx = target?.x - ctx.position.x
        const dz = target?.z - ctx.position.z
        const speed = Math.abs(opts?.speed)
        const turnRate = Math.abs(opts?.turnRate)
        if (!Number.isFinite(dx) || !Number.isFinite(dz) || !Number.isFinite(speed) || !Number.isFinite(turnRate)) {
          return { forward: 0, turn: 0, distance: 0 } // bad input commands a stop, deterministically
        }
        const distance = Math.hypot(dx, dz)
        const dt = ctx.dt > 0 ? ctx.dt : 1 / 60 // steer before the first step() tick still returns finite commands
        const err = angleDeltaNum(motionTrig.atan2(-ctx.forward.z, ctx.forward.x), motionTrig.atan2(-dz, dx))
        const turn = clampNum(err / dt, -turnRate, turnRate)
        // facing-away drives 0 (turn in place); the dist/dt cap ends the final tick exactly on the point
        const forward = Math.min(speed, distance / dt) * Math.max(0, motionTrig.cos(err))
        return { forward, turn, distance }
      },
      setSurfaceVelocity: (v: Vec3) => {
        // Keep non-finite coordinates out of the body registry.
        const x = finiteOrUndef(v?.x)
        const y = finiteOrUndef(v?.y)
        const z = finiteOrUndef(v?.z)
        if (x === undefined || y === undefined || z === undefined) return
        out.sv[0] = x
        out.sv[1] = y
        out.sv[2] = z
      },
      setArcSurfaceVelocity: (opts: { center: { x: number; z: number }; omega: number }) => {
        const center = opts?.center
        const cx = finiteOrUndef(center?.x)
        const cz = finiteOrUndef(center?.z)
        const omega = finiteOrUndef(opts?.omega)
        if (cx !== undefined && cz !== undefined && omega !== undefined) out.arc = { cx, cz, omega }
      },
      setSurfaceSpeed: (speed: number | readonly number[], link?: string, index?: number) => {
        if (link !== undefined) {
          // one copy (or, with no index, every copy) of a posable conveying array
          const n = typeof link === 'string' ? (arrayCounts.get(link) ?? 0) : 0
          const s = finiteOrUndef(speed as number)
          if (n === 0 || s === undefined) return
          const copies = ((out.copySpeeds ??= {})[link] ??= new Array<number>(n).fill(0))
          if (index === undefined) copies.fill(s)
          else if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < n) copies[index] = s
          return
        }
        if (Array.isArray(speed)) {
          const n = Math.min(Number(speed.length) >>> 0, MAX_DECK_SPEEDS)
          const deck: number[] = []
          for (let i = 0; i < n; i++) deck.push(finiteOrUndef(speed[i]) ?? 0)
          out.deckSpeed = deck
        } else {
          const s = finiteOrUndef(speed)
          if (s !== undefined) out.deckSpeed = s
        }
      },
      setDeckDrive: (link: string, drive: DeckDrive) => {
        if (typeof link !== 'string') return
        const d = deckDriveOf(drive)
        // keyed by a name the part gives: a table with no prototype, so no name reaches Object.prototype
        if (d) (out.deckDrives ??= Object.create(null) as Record<string, DeckDriveOut>)[link] = d
      },
      drive: (forward: number, turn: number) => {
        if (Number.isFinite(forward) && Number.isFinite(turn)) out.drive = { forward, turn }
      },
      setJoint: commandJoint,
      moveJoint: (name, target, maxDelta, options) => {
        if (!motion || typeof name !== 'string' || servos.has(name)) return
        const initial = options?.initial
        const scale = options?.scale
        motion.move(name, target, maxDelta, initial === undefined ? target : initial,
          scale === undefined ? 1 : scale, commandJoint)
      },
      setGrip: (name: string, on: boolean, index?: number) => {
        if (index === undefined) return commandGrip(name, on)
        // one copy of a posable array: it grips under the name link#index (an index outside the row is ignored)
        const n = typeof name === 'string' ? (arrayCounts.get(name) ?? 0) : 0
        if (typeof index === 'number' && Number.isInteger(index) && index >= 0 && index < n) commandGrip(copyGripName(name, index), on)
      },
      setEmissive: commandLamp,
      setSubPose: (link: string, pose: { position?: [number, number, number]; rotation?: [number, number, number]; quat?: [number, number, number, number] }, index?: number) => {
        if (typeof link !== 'string' || link === '' || link === '__proto__') return
        const p: { position?: [number, number, number]; rotation?: [number, number, number]; quat?: [number, number, number, number] } = {}
        const position = readVec3(pose?.position)
        const rotation = readVec3(pose?.rotation)
        const quat = readQuat(pose?.quat)
        if (position) p.position = position
        if (quat) p.quat = quat
        else if (rotation) p.rotation = rotation
        const prev = out.subPoses[link]
        if (index === undefined) {
          subPosesOut()[link] = prev?.instances ? { ...p, instances: prev.instances } : p
          return
        }
        // one instance of a posable array: an index outside the row (or a link that is not a posable array) is ignored
        const n = arrayCounts.get(link) ?? 0
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= n) return
        const sub = prev ?? (subPosesOut()[link] = {})
        const list = (sub.instances ??= new Array<null>(n).fill(null))
        list[index] = p
      },
      arrayCount: (link: string) => (typeof link === 'string' ? (arrayCounts.get(link) ?? 0) : 0),
      // typed property bags: `ctx.joints.shoulder = v` / `ctx.grips.hand = true`. Writes funnel through the
      // same validated command path as setJoint/setGrip; reads return the last-commanded state.
      joints: new Proxy(jointState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, value) => {
          if (typeof name === 'string' && typeof value === 'number') commandJoint(name, value)
          return true
        },
      }),
      grips: new Proxy(gripState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, on) => {
          if (typeof name === 'string') commandGrip(name, on === true)
          return true
        },
      }),
      lamps: new Proxy(lampState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, on) => {
          if (typeof name === 'string') commandLamp(name, on === true)
          return true
        },
      }),
      servos: servoHandles,
      // `opts` is part code's object: only its `hold` is read, and only as a boolean
      robot: robot && robotHost
        ? Object.freeze({
            step: (opts?: unknown) => {
              robotHost.hold = typeof opts === 'object' && opts !== null && (opts as { hold?: unknown }).hold === true
              robot.step(ctx, robotHost)
              if (robot.needsTick) again.requested = true
            },
          })
        : undefined,
      servo: (name: string) => (typeof name === 'string' && Object.hasOwn(servoHandles, name) ? servoHandles[name] : undefined),
      // closed-loop reads of the host-applied state (previous tick). Read-only: writes go through the
      // command bags (`ctx.joints` / `ctx.grips`); a write here is silently ignored, not an error.
      measured: {
        joints: new Proxy(measuredJoints, {
          get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
          set: () => true,
        }),
        grips: new Proxy(measuredGrips, {
          get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
          set: () => true,
        }),
      },
      // A copy every call: the hit's `color` is the live box's own array (sensorRegistry.ts castBeam) and a miss is
      // one module-level object, so a part writing into what it sensed would repaint the box or poison every other
      // part's clear beam.
      sense: (beam: string, index?: number): BeamHit => {
        const h = sensed.beams[index === undefined ? beam : `${beam}#${index}`] ?? CLEAR_BEAM
        return { hit: h.hit, distance: h.distance, color: [h.color[0], h.color[1], h.color[2]], ...(h.marks ? { marks: Object.freeze({ ...h.marks }) } : {}) }
      },
      zone: (zone: string, filter?: unknown): number => {
        const t = filtered(zone, filter)
        if (t !== undefined) reads.zoneDetails = true
        return t === undefined ? (sensed.zones[zone] ?? 0) : (t?.n ?? 0)
      },
      weight: (link: string): number => sensed.weights[link] ?? 0,
      contact: (link: string): boolean => sensed.contacts?.[link] ?? false,
      zoneAge: (zone: string, filter?: unknown): number => {
        const t = filtered(zone, filter)
        reads.zoneDetails = true
        return t === undefined ? (sensed.zoneAges[zone] ?? 0) : (t?.age ?? 0)
      },
      despawn: (zone: string) => { if (typeof zone === 'string' && zone) (out.despawns === NO_LIST ? (out.despawns = []) : out.despawns).push(zone) },
      // product state: every request is copied field by field, so nothing the script holds is shared with the host
      mark: (zone: string, key: string, value: CargoMark) => {
        if (typeof zone !== 'string' || !zone || typeof key !== 'string' || !key) return
        if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string') return
        if (typeof value === 'number' && !Number.isFinite(value)) return
        cargoOut().push({ op: 'mark', zone, key, value })
      },
      markHit: (beam: string, key: string, value: CargoMark) => {
        if (typeof beam !== 'string' || !beam || typeof key !== 'string' || !key) return
        if (typeof value !== 'number' && typeof value !== 'boolean' && typeof value !== 'string') return
        if (typeof value === 'number' && !Number.isFinite(value)) return
        cargoOut().push({ op: 'markHit', beam, key, value })
      },
      marked: (zone: string, key: string): number => {
        reads.zoneDetails = true
        return sensed.zoneMarks[zone]?.[key] ?? 0
      },
      dress: (zone: string, spec: { id?: unknown; material?: unknown; opacity?: unknown; upTo?: unknown; web?: { link?: unknown; offset?: unknown; height?: unknown } }) => {
        if (typeof zone !== 'string' || !zone || !spec) return
        const id = spec.id
        const material = spec.material
        if (typeof id !== 'string' || !id || typeof material !== 'string' || !material) return
        const opacity = finiteOrUndef(spec.opacity)
        const upTo = finiteOrUndef(spec.upTo)
        const w = spec.web
        const wLink = w?.link
        const wOffset = w?.offset
        const o = Array.isArray(wOffset) ? [wOffset[0], wOffset[1], wOffset[2]] : []
        const height = finiteOrUndef(w?.height)
        const web = typeof wLink === 'string' && wLink && height !== undefined && height > 0
          ? { link: wLink, offset: [Number(o[0]) || 0, Number(o[1]) || 0, Number(o[2]) || 0] as [number, number, number], height }
          : undefined
        cargoOut().push({
          op: 'dress', zone, id, material,
          ...(opacity !== undefined ? { opacity: Math.min(1, Math.max(0.01, opacity)) } : {}),
          ...(upTo !== undefined ? { upTo } : {}),
          ...(web ? { web } : {}),
        })
      },
      join: (zone: string) => { if (typeof zone === 'string' && zone) cargoOut().push({ op: 'join', zone }) },
      become: (zone: string, part: string) => {
        if (typeof zone === 'string' && zone && typeof part === 'string' && part) cargoOut().push({ op: 'become', zone, part })
      },
      readTag: (name: string) => {
        bitOnReal(name, 'readTag', 'readNumber')
        return readBoolTag(tagsBox.read(readKey(name)))
      },
      readText: (name: string) => {
        const v = tagsBox.read(readKey(name))
        return typeof v === 'string' ? v : ''
      },
      // text for a STRING variable; the program cuts it to the variable's own length
      writeText: (name: string, value: string) => {
        if (typeof value === 'string') tagsOut()[tagKey(name)] = value.length > MAX_TAG_TEXT ? value.slice(0, MAX_TAG_TEXT) : value
      },
      // presence-keyed: the host hands in the controller's output tags projected exactly like the value
      // table, so this resolves scoped/absolute names identically to readTag
      tagDriven: (name: string) => tagsBox.driven[tagKey(name)] !== undefined,
      // a number goes the way writeNumber sends it; anything else that is not `true` writes FALSE
      writeTag: (name: string, value: boolean | number) => {
        if (typeof value === 'number') {
          if (Number.isFinite(value)) tagsOut()[tagKey(name)] = value
        } else {
          bitOnReal(name, 'writeTag', 'writeNumber')
          const key = tagKey(name)
          const bit = value === true
          if (out.tags !== NO_OUT) tagsOut()[key] = bit
          else if (bitTags && key === bitName && bit === bitValue) {
            borrowed = true
            out.tags = bitTags
          } else {
            borrowed = false
            const tags: Record<string, TagVal> = {}
            tags[key] = bit
            bitName = key
            bitValue = bit
            bitTags = out.tags = tags
          }
        }
      },
      readNumber: (name: string) => {
        const v = tagsBox.read(readKey(name))
        return typeof v === 'number' ? v : v === true ? 1 : 0
      },
      writeNumber: (name: string, value: number) => {
        if (Number.isFinite(value)) tagsOut()[tagKey(name)] = value
      },
      // Effective-value feedback: what this part is actually using for a named param, published from the
      // one expression that computed it. Nothing downstream re-derives it, so it cannot drift the way a
      // host-side replay of the comms convention would. Param names are not tag names: no scope projection.
      report: (param: string, value: number | boolean) => {
        if (typeof value === 'boolean' || Number.isFinite(value)) (out.values === NO_OUT ? (out.values = {}) : out.values)[param] = value
      },
      // C-display: a named readout for this part's own screens/labels. Strings pass through (a display is
      // shown on the part, never sent to a PLC (text for a PLC goes through writeText) because
      // a tag does reach the PLC). A non-finite number is dropped rather than published as NaN: the widget then
      // renders unbound, which is the right reading of a value the step failed to compute.
      display: (name: string, value: number | boolean | string) => {
        if (typeof name !== 'string' || name === '') return
        const shown = out.displays === NO_OUT ? (out.displays = {}) : out.displays
        if (typeof value === 'string') shown[name] = value.length > MAX_DISPLAY_CHARS ? value.slice(0, MAX_DISPLAY_CHARS) : value
        else if (typeof value === 'boolean' || Number.isFinite(value)) shown[name] = value
      },
      // synchronous edge detection over the begin-of-tick tag tables (prev = last tick, cur = this tick).
      // No callbacks/refs - same value every part reads, so it stays deterministic + order-independent.
      rising: (name: string) => {
        bitOnReal(name, 'rising', 'readNumber')
        const key = readKey(name)
        return tagsBox.edge(readBoolTag(tagsBox.read(key)) && !readBoolTag(tagsBox.prev[key]))
      },
      falling: (name: string) => {
        bitOnReal(name, 'falling', 'readNumber')
        const key = readKey(name)
        return tagsBox.edge(!readBoolTag(tagsBox.read(key)) && readBoolTag(tagsBox.prev[key]))
      },
      used: (link?: string) => (link === undefined ? inUsed.used : inUsed.links.includes(link)),
      dispense: (link: string) => {
        if (typeof link === 'string') magazineMap.get(link)?.request()
      },
      magazine: (link: string) => (typeof link === 'string' ? (magazineMap.get(link)?.state() ?? null) : null),
      rampSpeed: (target, rated, accel, decel, initial = 0) =>
        (again.ramp ??= new SpeedRamp()).sample(target, rated, accel, decel, initial, ctx.dt),
      clock: period => again.read(period),
      wakeAt: seconds => again.wakeAt(seconds),
      again: () => {
        again.requested = true
      },
      // each field is read once and kept as a number or a string: nothing of the part's object is held
      countTravel: (spec: { speed: number; encoderTag?: string; pulseTag?: string; pulseEvery?: number }) => {
        if (spec === null || typeof spec !== 'object') return
        const speed = spec.speed
        const encoder = spec.encoderTag
        const pulse = spec.pulseTag
        const every = spec.pulseEvery
        if (typeof speed !== 'number' || !Number.isFinite(speed)) return
        const encoderKey = typeof encoder === 'string' && encoder !== '' ? tagKey(encoder) : ''
        const pulseKey = typeof pulse === 'string' && pulse !== '' ? tagKey(pulse) : ''
        if (encoderKey === '' && pulseKey === '') return // nothing to write the count to
        out.travel = { speed, encoderKey, pulseKey, pitch: typeof every === 'number' && Number.isFinite(every) && every > 0 ? every : 0.0254 }
      },
      conveyorRunning: (id: string): boolean => {
        if (typeof id !== 'string' || id === '') return true // unset ⇒ no interlock
        reads.speeds = true
        if (inConveyorSpeeds.v instanceof ConveyorLatch) return inConveyorSpeeds.v.running(id)
        const s = inConveyorSpeeds.v[id]
        return s === undefined ? true : s !== 0 // dangling / non-conveyor ⇒ inert; only a real stopped conveyor ⇒ false
      },
      spawn: (opts) => {
        if (out.spawns.length >= MAX_SPAWNS_PER_TICK) return
        const req: SpawnReq = {}
        if (typeof opts?.part === 'string' && opts.part) {
          req.part = opts.part
          // the product's param overrides, copied value by value: only plain finite values cross to the host
          const given = opts.params
          if (typeof given === 'object' && given !== null) {
            const params: Record<string, number | boolean | string> = {}
            for (const k of Object.keys(given)) {
              const v = (given as Record<string, unknown>)[k]
              if (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v))) params[k] = v
            }
            req.params = params
          }
        }
        if (opts?.kind === 'pallet' || opts?.kind === 'tote') req.kind = opts.kind
        // Extents must be finite and positive.
        const size = readVec3(opts?.size)
        if (size && size[0] > 0 && size[1] > 0 && size[2] > 0) req.size = size
        const color = readVec3(opts?.color)
        if (color) req.color = color
        const offset = readVec3(opts?.offset)
        if (offset) req.offset = offset
        if (opts?.base === true) req.base = true
        const turn = finiteOrUndef(opts?.yaw)
        if (turn !== undefined && turn !== 0) req.yaw = turn
        if (builtin?.kind === 'boxFeed') {
          const { tumble } = opts as SpawnReq
          if (tumble) req.tumble = tumble
        }
        const mass = finiteOrUndef(opts?.mass)
        if (mass !== undefined && mass > 0) req.mass = mass
        // the facts it starts with, copied value by value like `params`
        const given = opts?.marks
        if (typeof given === 'object' && given !== null) {
          const marks: Record<string, CargoMark> = {}
          for (const k of Object.keys(given)) {
            const v = (given as Record<string, unknown>)[k]
            if (k && (typeof v === 'string' || typeof v === 'boolean' || (typeof v === 'number' && Number.isFinite(v)))) marks[k] = v
          }
          if (Object.keys(marks).length > 0) req.marks = marks
        }
        ;(out.spawns === NO_LIST ? (out.spawns = []) : out.spawns).push(req)
      },
    }
    // init() is deferred to the first step (stepDirect). Run here, it would see the part at the origin with dt 0
    // and no inputs (the host hasn't placed it yet), and the first tick's output reset would wipe every command it
    // gave (a joint, a lamp), so an author's "start pose" would silently never happen; a throw would also leave the
    // half-built instance registered. At the first step it sees the real pose, params and tags, and its commands
    // stay in that tick's output unless step() overrides them.
    // each magazine commands its copies through the calls a behavior has, so it holds cargo as any gripper does
    const magazines: Instance['magazines'] = []
    for (const mag of magazineMap.values()) {
      const name = mag.name
      magazines.push({
        mag,
        io: {
          held: (i) => measuredGrips[copyGripName(name, i)] === true,
          pose: (i, position, quat) => ctx.setSubPose(name, { position: [position[0], position[1], position[2]], quat: [quat[0], quat[1], quat[2], quat[3]] }, i),
          grip: (i, on) => ctx.setGrip(name, on, i),
          zone: (zone, product) => ctx.zone(zone, { part: product }),
          loose: (zone, product) => {
            reads.zoneDetails = true
            const t = sensed.zoneMix[zone]?.products[product]
            return t ? t.n - (t.held ?? 0) : 0
          },
          joints: () => measuredJoints,
          subPoses: () => out.subPoses,
          // the host takes a few items a tick from one part: one it does not take is asked for again
          make: (product, productParams, position, yaw) => {
            const before = out.spawns.length
            ctx.spawn({ part: product, params: productParams, offset: [position[0], position[1], position[2]], ...(yaw !== 0 ? { yaw } : {}) })
            return out.spawns.length > before
          },
        },
      })
    }
    const driveSpec = indexed && !servos.size && !magazines.length ? compileDrive(source, params, tagKey, realTags, components) : undefined
    const deviceSpec = indexed && !driveSpec && !servos.size && !magazines.length
      ? deviceCompiler?.(source, captured, params, tagKey, realTags, tagsBox, components, again) : undefined
    const builtin = (indexed || controller) && !components && !driveSpec && !deviceSpec ? compileBuiltin(source, captured, seed, params) : undefined
    let standalone: ReturnType<typeof standaloneMachine> | undefined
    if (!deviceSpec && controller && machineController(controller.kind)) {
      const program = machineProgram(controller.kind, params, tagKey, tagsBox, again)
      if (!program) throw Error('Invalid controller parameters for ' + controller.kind)
      standalone = standaloneMachine(program)
    }
    instances.set(handle, { builtin, robot, components, reference, deviceSpec, standalone, driveSpec, def, ctx, out, tags: tagsBox, measuredJoints, measuredGrips, heldWidths, sensed, inUsed, inConveyorSpeeds, motion, jointCommands, servos, again, magazines, reads, needsInit: !builtin && typeof def.init === 'function' })
    return handle
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
    return 0
  }
}

/** Ask the magazine link `link` of an instance for one item, as its behavior's `ctx.dispense(link)` would. */
export function requestDispense(handle: number, link: string): boolean {
  let asked = false
  for (const m of instances.get(handle)?.magazines ?? []) {
    if (m.mag.name !== link) continue
    m.mag.request()
    asked = true
  }
  return asked
}

/** The joint/gripper names a part declared (definePart({ joints, grippers })) - for buildPackage to
 *  cross-check them against the rig geometry, making the typed-bag's "typo = error" promise true at build. */
export function declarations(handle: number): { componentGrips?: string[]; componentZones?: string[]; componentReports?: string[]; componentBeams?: string[]; componentLoadCells?: string[]; joints: string[]; grippers: string[]; lamps: string[]; servos: string[]; interactive: boolean; hasStep: boolean; hasBoth?: boolean; hasInit: boolean; useParam?: string; useLinks?: Record<string, string | true>; snap?: SnapSpec; unit?: UnitLoadDecl; robot?: RobotDecl } {
  const inst = instances.get(handle)
  if (!inst) {
    fail(`oip-behavior: bad handle ${handle}`)
    return { joints: [], grippers: [], lamps: [], servos: [], interactive: false, hasStep: false, hasInit: false }
  }
  // the part's own declarations, each read once and copied: they become package data the host keeps (hostCopy.ts)
  const def = inst.def
  const names = (v: unknown): string[] => {
    const c = hostCopy(v)
    return Array.isArray(c) ? c.filter((x): x is string => typeof x === 'string') : []
  }
  const useParam = hostCopy(def.useParam)
  const useLinks = hostCopy(def.useLinks)
  const snap = hostCopy((def as { snap?: SnapSpec }).snap)
  const unit = hostCopy(def.unit)
  const robot = robotDeclOf(def.robot)
  const controller = oipController(def)?.kind
  // Validation runs with the default speed unit. Include setpoints reported only in the other unit.
  const controllerReports = controller === 'turntable' ? ['speed', 'speedFpm', 'deckAngleDeg', 'rollerSpeed']
    : controller === 'flex' ? ['speed', 'speedFpm'] : undefined
  return {
    ...(inst.components ? {
      componentGrips: inst.components.flatMap(r => r.kind === 'gripper' ? [r.gripper] : []),
      componentZones: inst.components.flatMap(r => r.kind === 'despawner' ? [r.zone] : []),
      componentBeams: inst.components.flatMap(r => 'beam' in r && r.beam ? [r.beam] : []),
      componentLoadCells: inst.components.flatMap(r => r.kind === 'loadCell' || r.kind === 'contact' ? [r.link] : []),
      componentReports: inst.components.flatMap(r => r.kind === 'surfaceDrive' || r.kind === 'transfer'
        ? r.fpmSpeedParam ? [r.speedParam, r.fpmSpeedParam] : [r.speedParam] : []),
    } : controllerReports ? { componentReports: controllerReports } : {}),
    joints: names(def.joints),
    grippers: names(def.grippers),
    lamps: names(def.lamps),
    servos: names(def.servos),
    interactive: def.interactive === true,
    hasStep: !!controller || typeof def.step === 'function' || typeof def.react === 'function',
    hasBoth: typeof def.step === 'function' && typeof def.react === 'function',
    hasInit: typeof def.init === 'function',
    ...(useParam !== undefined ? { useParam } : {}),
    ...(useLinks !== undefined ? { useLinks } : {}),
    ...(snap ? { snap } : {}),
    ...(unit ? { unit } : {}),
    ...(robot ? { robot } : {}),
  }
}

/**
 * Realize the part's procedural geometry (docs/procedural-geometry.md, Tier 2) for the given param
 * overrides → a portable MeshDescription as JSON, or `''` when the part declares no `geometry()` callback
 * (its geometry is fully manifest-described) or the call fails (see {@link error}). Param-driven and
 * side-effect-free: the host calls this at author time + on a param change, never per tick. The geometry
 * function is the same determinism-gated source as `step` (checked at {@link create}), and every builder op
 * is vertex-budget-capped - so a runaway/non-deterministic geometry function can't escape the sandbox.
 *
 * `ctxJson` carries the host-resolved seam facts ({@link GeometryContext} - the resolved world-phase roller
 * grid) across this portable boundary, so a shell that knows where the part sits gets the same
 * placement-aware geometry the browser rig does. Omitted ⇒ empty, i.e. the placement-free geometry.
 */
export function geometry(handle: number, paramsJson = '{}', ctxJson = '{}'): string {
  const inst = instances.get(handle)
  if (!inst) {
    fail(`oip-behavior: bad handle ${handle}`)
    return ''
  }
  const tool = robotDeclOf(inst.def.robot)?.tool
  if (!inst.def.geometry && !tool) return '' // no procedural geometry - fully manifest-described
  try {
    const overrides = JSON.parse(paramsJson) as Record<string, ParamValue>
    const params = resolvePartParams(inst.def.params, overrides) as ParamsOf<ParamSchema>
    const out = inst.def.geometry ? inst.def.geometry(createGeometryBuilder(), params, JSON.parse(ctxJson) as GeometryContext) : []
    // normalize to MeshPart[] (a bare description = one role-less part) in the current spelling, so render + sim
    // see one shape whatever format the script was written for (core/geometry/geometryEval canonicalMeshParts); a
    // robot's tool, drawn by the host, follows the part's own meshes
    const own = Array.isArray(out) ? out : [{ desc: out }]
    const parts = canonicalMeshParts(tool ? [...own, ...robotToolParts(createGeometryBuilder(), params, tool)] : own)
    return JSON.stringify(parts)
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
    return ''
  }
}

/** JSON of the part's exported-param schema - the Inspector builds its fields from this. */
export function meta(handle: number): string {
  const inst = instances.get(handle)
  if (!inst) {
    fail(`oip-behavior: bad handle ${handle}`)
    return '{}'
  }
  return JSON.stringify(inst.def.params ?? {})
}

/**
 * Run one tick. A bad handle or script error returns `null` so the host can keep the previous state.
 * Consume the commands synchronously. Copy anything retained beyond the next call on this instance.
 */
export function stepDirect(handle: number, input: BehaviorInput, dt: number, previous?: BehaviorOutput['tags']): BehaviorOutput | null {
  const inst = instances.get(handle)
  if (!inst) {
    fail(`oip-behavior: bad handle ${handle}`)
    return null
  }
  try {
    const ctx = inst.ctx
    ctx.dt = dt
    ctx.simTime = input.simTime ?? 0
    // copied by index: a destructuring assignment runs the array iterator protocol, per part per tick
    const ip = input.position
    if (ip) {
      const p = ctx.position as Vec3
      p.x = ip[0]
      p.y = ip[1]
      p.z = ip[2]
    }
    const iF = input.forward
    if (iF) {
      const f = ctx.forward as Vec3
      f.x = iF[0]
      f.y = iF[1]
      f.z = iF[2]
    }
    // the cost split is a profiling aid (setPerfEnabled): off, not even the clock function is called
    const timed = perfEnabled
    const t0 = timed ? now() : 0
    // refresh inputs / clear last tick's outputs.
    // Hosts replace tag tables on change. Scripts can only read elements through ctx.
    // Keeping the previous reference gives rising/falling one tick per edge in O(1) per part.
    const tb = inst.tags
    tb.begin()
    tb.prev = tb.cur
    tb.cur = input.tags ?? EMPTY_TAGS
    tb.driven = input.driven ?? EMPTY_TAGS
    // Wake-up audits bypass the batch. Use the same feed clock for direct steps.
    if (!inst.standalone && inst.deviceSpec) {
      const controller = oipController(inst.def)
      if (controller && inst.deviceSpec.feed) return inst.deviceSpec.feed.step(input, tb, inst.deviceSpec.out, dt)
      if (machineController(controller?.kind)) inst.standalone = standaloneMachine(inst.deviceSpec)
    }
    const machine = inst.standalone?.step(input, dt)
    if (machine && (!inst.magazines.length || !input.position)) return machine
    const sn = inst.sensed
    sn.beams = input.beams ?? NO_BEAMS
    sn.zones = input.zones ?? NO_COUNTS
    sn.zoneAges = input.zoneAges ?? NO_COUNTS
    sn.zoneMarks = input.zoneMarks ?? NO_MARKS
    sn.zoneMix = input.zoneMix ?? NO_MIX
    sn.weights = input.weights ?? NO_COUNTS
    sn.contacts = input.contacts
    const t1 = timed ? now() : 0
    // refresh joint feedback in place (the proxy reads this object). Merge, not replace: the host sends the
    // host-applied pose per joint each tick, and a joint not reported retains its last measured value.
    if (input.joints) {
      for (const k of Object.keys(input.joints)) {
        const v = input.joints[k]
        if (typeof v === 'number' && Number.isFinite(v)) inst.measuredJoints[k] = v
      }
    }
    // grip held-state feedback (merge, like joints): the host re-reports every commanded-or-held gripper
    // each tick, so a released gripper is sent an explicit false and the merged view never goes stale.
    if (input.grips) {
      for (const k of Object.keys(input.grips)) inst.measuredGrips[k] = input.grips[k] === true
    }
    inst.heldWidths.v = input.gripWidths
    inst.inUsed.used = input.used === true
    inst.inUsed.links = input.used === true && Array.isArray(input.usedLinks) ? input.usedLinks : []
    inst.inConveyorSpeeds.v = input.conveyorSpeeds ?? EMPTY_SPEEDS // ref-swap (host rebuilds the map once per tick)
    inst.out.sv[0] = inst.out.sv[1] = inst.out.sv[2] = 0
    const lastWritten = previous ?? inst.out.tags
    inst.out.tags = NO_OUT
    inst.out.joints = NO_OUT
    inst.jointCommands?.begin()
    inst.motion?.begin()
    inst.out.grips = NO_OUT
    inst.out.lamps = NO_OUT
    inst.out.values = NO_OUT
    // cleared every tick like the rest: a display the part stops publishing must go blank, not stale. A
    // panel that keeps showing the last number after its feed dies would misreport the line.
    inst.out.displays = NO_OUT
    inst.out.subPoses = NO_OUT
    inst.out.spawns = NO_LIST
    inst.out.despawns = NO_LIST
    inst.out.cargo = NO_LIST
    inst.out.drive = null
    inst.out.arc = null
    inst.out.deckSpeed = null
    inst.out.deckDrives = null
    inst.out.copySpeeds = null
    inst.out.travel = null
    inst.out.robotFailed = null
    // A standalone drive has already advanced its clock.
    if (machine) inst.again.requested = false
    else inst.again.begin(dt)
    inst.reads.speeds = inst.reads.zoneDetails = false
    const t2 = timed ? now() : 0

    if (inst.needsInit) {
      inst.needsInit = false // once, even if it throws: the throw is this tick's reported error, like step()'s
      inst.def.init!(ctx)
    }
    if (inst.builtin) inst.builtin.tick?.(ctx)
    else if (inst.reference) inst.reference(ctx, lastWritten, input, inst.out)
    else if (!machine) {
      // Before format 4 a step read dt from the second argument.
      const tick = (inst.def.react ?? inst.def.step) as (c: typeof ctx, dt: number) => void
      tick(ctx, dt)
    }
    // the magazines run after the tick's commands, so a request made this tick starts this tick. One with
    // something moving or waiting keeps a reactive part called
    // Not in the stopped editor's preview (idlePose.ts), which has no world: with no grips reporting, every
    // position would be put away out of sight, and a magazine link that is drawn would vanish
    if (input.position !== undefined && inst.magazines.length) for (const m of inst.magazines) {
      m.mag.step(m.io, dt, ctx.simTime)
      // and one whose state is not what the part last read is read again, so the tags written from it are current
      if (!m.mag.settled || m.mag.takeChange()) inst.again.requested = true
    }
    if (machine) {
      // Keep the turntable's deck grip and the reader's cargo commands.
      machine.grips = { ...machine.grips, ...inst.out.grips }
      machine.subPoses = inst.out.subPoses
      machine.spawns = inst.out.spawns
      if (inst.again.requested) machine.idle = undefined
      if (inst.reads.zoneDetails) machine.readZoneDetails = true
      return machine
    }
    // the servos run after the tick's commands, so a command takes effect this tick, and each poses its joint. A
    // wrapping servo poses its joint at its travel, never wrapped, so a joint geared to it turns on through each turn
    // (rigPose heldValue); its `position` and ctx.measured.joints read the wrapped value
    if (inst.servos.size) for (const [name, ax] of inst.servos) {
      if (inst.jointCommands) {
        advanceMotion(ax, dt)
        inst.jointCommands.write(name, ax.x)
      } else {
        stepAxis(ax, dt)
        const posed = inst.out
        ;(posed.joints === NO_OUT ? (posed.joints = {}) : posed.joints)[name] = ax.x
      }
    }
    if (inst.jointCommands) inst.out.joints = inst.jointCommands.finish(NO_OUT)
    if (timed) {
      perf.tagsMs += t1 - t0
      perf.setupMs += t2 - t1
      perf.bodyMs += now() - t2
    }
    // Keep one object shape for the host's reads by setting absent commands to undefined.
    const o = inst.out
    return {
      surfaceVelocity: o.sv,
      tags: o.tags,
      joints: o.joints,
      grips: o.grips,
      lamps: o.lamps,
      values: o.values,
      displays: o.displays,
      subPoses: o.subPoses,
      spawns: o.spawns,
      despawns: o.despawns,
      cargoOps: o.cargo.length ? o.cargo : undefined,
      drive: o.drive ?? undefined,
      arc: o.arc ?? undefined,
      deckSpeed: o.deckSpeed ?? undefined,
      deckDrives: o.deckDrives ?? undefined,
      copySpeeds: o.copySpeeds ?? undefined,
      travel: o.travel ?? undefined,
      robotFailed: o.robotFailed ?? undefined,
      // a servo is the host's to move every step, so a part with one is never idle
      idle: (inst.def.react !== undefined || oipController(inst.def)?.reactive) && !inst.again.requested && !inst.again.ramp?.needsTick && !inst.motion?.needsTick && inst.servos.size === 0 ? true : undefined,
      readSpeeds: inst.reads.speeds ? true : undefined,
      readZoneDetails: inst.reads.zoneDetails ? true : undefined,
    }
  } catch (e) {
    fail(e instanceof Error ? e.message : String(e))
    return null
  }
}

export function destroy(handle: number): void {
  const inst = instances.get(handle)
  inst?.standalone?.dispose()
  inst?.reference?.dispose()
  if (inst?.def.dispose) {
    try {
      inst.def.dispose(inst.ctx)
    } catch (e) {
      // teardown is best-effort - the instance goes regardless - but the error is reported (error()), not swallowed
      fail(`dispose() threw: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  instances.delete(handle)
}

/** Read and clear the last error after a failed host operation. */
export function error(): string {
  const e = lastError
  lastError = ''
  return e
}
