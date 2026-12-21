import { FlowFactTracker, flowLayout } from '../core/flow/flowFacts'
import type { BoxFrame } from '../core/frame'
import { ComponentIR } from '../core/parts/componentIR'
import { registerScenePackages } from '../core/parts/partRegistry'
import type { SceneJSON } from '../core/types'
import { beltSensors, type RayState } from './beltSensors'
import { beltOutputs, beltSignals } from './beltSignals'
import type { SignalValue } from '../core/signalImage'
import { beltCargo, beltProducts } from './beltCargo'
import { beltContacts } from './beltContacts'
import { beltDrives } from './beltDrives'
import type { ProjectSpec } from './beltProject'
import { beltMotion } from './beltMotion'
import type { StopMotion } from './beltStops'
import { FixedRun } from './fixedRun'
import type { ProjectFactory, ProjectRunSettings, ProjectWorld } from './projectPhysics'
import { RunRecorder } from './runLog'
import { componentSnapshot, hashBytes, hashState } from '../core/replayState'
import type { StepClock } from './worldTypes'
import type { ZoneWatches } from './zoneWatches'
import { beltControls } from './beltControls'
import { beltFrames } from './beltFrames'
import type { TagLog } from './tagLog'
import type { FrameWireEncoder } from './frameWire'
import { ColumnFrames } from './frameBuild'
import { DeviceRuntime, Sample } from './deviceRuntime'

/** Sorted rows that can change on a fixed layout. */
export interface BeltSelection {
  key: object
  rows: readonly number[]
  eyes: readonly number[]
}

/** Positions and quaternions are borrowed until the next step. A negative
 * slot means no contact. Removals compact survivors in creation order. */
export interface BeltSolver {
  readonly backend?: 'guided'
  capture?(): () => BeltSolver
  readonly positions: Float32Array
  readonly quats: Float32Array
  /** Previous pose rows near an outlet, in cargo order. Fresh releases
   * have no previous pose and are tested separately. */
  readonly outletRows?: Float64Array
  readonly selection?: BeltSelection
  readonly lanes?: readonly { sinks: readonly number[]; stops?: readonly number[] }[]
  compact?(removed: Uint32Array): void
  sample?(): void
  stateHash(): number
  spawn(feed: number, slot: number): void
  spawnMany?(bodies: readonly { feed: number }[], first: number): void
  /** False reuses the last frame. A declined step (null) leaves the cases at their input poses. */
  step(drives: Float64Array, bodies: readonly { id: number }[], drivesChanged: boolean, stops?: StopMotion): boolean | null
  pin(slot: number, on: boolean): boolean
  velocities?(): Float32Array
  deck(slot: number): number
  target(eye: number): number
  distance(eye: number): number
}

type Tags = Record<string, SignalValue>
const NONE = { key: {}, rows: [] }

export interface BeltHost {
  tagLog: TagLog
  clock: StepClock
  tracker?: FlowFactTracker
  sensors: Pick<ZoneWatches, 'watchingZones' | 'sampleZone'>
}

export interface BeltState {
  tick: number
  drives: ReturnType<ReturnType<typeof beltDrives>['capture']>
  cargo: ReturnType<ReturnType<typeof beltCargo>['capture']>
  tags: Tags
  sensors: RayState[]
  history?: ReturnType<FlowFactTracker['fixedLineHistory']>
}

/** The last physics frame drives the next parts phase. This keeps feed,
 * ramps, sensor tags and observations identical across conveyor solvers. */
export function beltEngine(spec: ProjectSpec, make: (hz: number) => BeltSolver): ProjectFactory {
  const build = compileBeltLine(spec)
  return (scene, options) => {
    if (options.wakeAllParts) throw Error('Compiled belt projects cannot audit SDK wakeups')
    registerScenePackages(scene.packages)
    const physics = make(options.hz)
    if (options.recordInputs && !physics.backend) throw Error('This solver does not support input recording')
    const recorder = options.recordInputs ? new RunRecorder(scene, options.hz, undefined, physics.backend) : undefined
    return new FixedRun(build(scene, options, physics), { physics: physics.backend, recorder })
  }
}

export type BeltLine = ReturnType<ReturnType<typeof compileBeltLine>>

/** The line tracks changes per ray. Force a fresh measurement so identical
 * palettes can share a Rust slot without relying on its previous sample. */
function colorReader(eyes: ProjectSpec['eyes']) {
  if (!eyes.some(eye => eye.tag && typeof eye.measurement === 'object')) return
  const devices = new DeviceRuntime()
  const ir = new ComponentIR()
  const palettes = new Map<string, number>()
  const slots = new Uint32Array(eyes.length)
  for (const [i, eye] of eyes.entries()) {
    const op = eye.measurement
    if (!eye.tag || !op || op === 'distance') continue
    const key = JSON.stringify([op.range, op.tolerance, op.colors])
    let slot = palettes.get(key)
    if (slot === undefined) {
      slot = ir.add(op)
      devices.bind(ir, slot)
      palettes.set(key, slot)
    }
    slots[i] = slot
  }
  return (eye: number, distance: number, rgb: readonly number[]) => {
    devices.wasm.component_beam(slots[eye]!, Sample.Force, -1, false, true, distance, true, rgb[0]!, rgb[1]!, rgb[2]!)
    return devices.physicalResult[0]!
  }
}

/** Compile immutable tables once per project. Each run gets a fresh set
 * of devices and case rows, driven by the caller's clock and flow tracker. */
export function compileBeltLine(spec: ProjectSpec) {
  const { eyes } = spec
  const outputs = beltOutputs(spec)
  const products = beltProducts(spec)
  const color = colorReader(eyes)
  const layouts = new WeakMap<SceneJSON['parts'], ReturnType<typeof flowLayout>>()
  return build

  // Keep the saved point independent of the running world's closures.
  function checkpoint(scene: SceneJSON, options: ProjectRunSettings,
    restore: () => BeltSolver, state: BeltState) {
    return () => build(scene, options, restore(), state)
  }

  function build(scene: SceneJSON, options: ProjectRunSettings, physics: BeltSolver,
    saved?: BeltState, host?: BeltHost) {
    const { hz, flowFacts } = options
    const dt = 1 / hz
    const drives = beltDrives(spec)
    const controls = spec.controls && beltControls(spec.controls)
    const signals = beltSignals(outputs, host?.tagLog)
    const sensors = beltSensors(eyes, signals, drives)
    const { readings, beams, changed } = sensors
    let tracker = host?.tracker
    if (!host && flowFacts !== false) {
      let layout = layouts.get(scene.parts)
      if (!layout) layouts.set(scene.parts, layout = flowLayout(scene.parts))
      tracker = new FlowFactTracker(layout)
    }
    const cargo = beltCargo(spec, products, physics, drives, signals.writable, tracker, host?.sensors)
    const { bodies, isHeld } = cargo
    const clock = host?.clock ?? { step: 0 }
    clock.step = saved?.tick ?? 0
    if (saved) {
      drives.restore(saved.drives)
      cargo.restore(saved.cargo)
      Object.assign(signals.writable(), saved.tags)
      signals.publish()
      sensors.restore(saved.sensors)
      if (saved.history) tracker!.restoreFixedLineHistory(saved.history)
    } else cargo.seed()

    function captureState(): BeltState {
      return {
        tick: clock.step, drives: drives.capture(), cargo: cargo.capture(), tags: signals.tags(),
        sensors: sensors.capture(),
        history: tracker?.fixedLineHistory(),
      }
    }

    function captureLocal(): (() => ProjectWorld) | null {
      if (controls) return null
      const restore = physics.capture?.()
      return restore ? checkpoint(scene, options, restore, captureState()) : null
    }

    function sense(rows?: readonly number[]) {
      changed.length = 0
      const n = rows?.length ?? readings.length
      if (!n) return
      const hits = cargo.sense(rows, clock.step > 0 || !!spec.authored?.length)
      for (let j = 0; j < n; j++) {
        const i = hits[3 * j]!
        const row = readings[i]!
        const { eye, reading } = row
        const target = hits[3 * j + 1]!, measured = hits[3 * j + 2]!
        const hit = target >= 0
        // A different box from the same feed can take over at the same distance.
        const body = hit ? bodies[target]! : undefined
        if (clock.step && reading.hit === hit && reading.distance === measured && row.beamBoxes[eye.beam]?.id === body?.id) continue
        const previousFeed = reading.hit ? row.feed : -1
        row.beamBoxes[eye.beam] = body
        if (body) row.feed = body.feed
        reading.hit = hit
        reading.distance = measured
        if (row.curtain) {
          row.curtain.dirty = true
          continue
        }
        changed.push(row)
        if (!eye.tag) continue
        // Positions and cargo IDs can change while a fixed feed keeps the same color.
        if (typeof eye.measurement === 'object' && hit && row.feed === previousFeed) continue
        const value = eye.measurement === 'distance' ? measured : eye.measurement
          ? hit ? color!(i, measured, products.sources[row.feed]!.color) : 0
          : hit !== eye.normallyClosed
        if (row.tags[eye.tag] !== value) {
          row.tags = { [eye.tag]: value }
          signals.write(row.slot, value)
        }
      }
    }

    const motion = beltMotion(frame, beams, cargo.stablePrefix, scene, drives.stops.rig, controls)
    let recheckEyes = false
    let frameChanged = true
    let declined = false

    const timing = { partsEnd: 0, flowEnd: 0 }

    function step(afterParts?: () => void) {
      const tick = clock.step
      signals.beginTick(tick / hz, drives.inputsNow())
      const gatesChanged = drives.latch()
      const layoutChanged = cargo.plan(tick / hz, dt, gatesChanged || drives.interlockChanged)
      const resample = frameChanged || layoutChanged
      const active = layoutChanged ? undefined : physics.selection
      if (resample) sense(recheckEyes ? undefined : active?.eyes)
      else changed.length = 0
      sensors.curtains()
      const controlChanged = controls?.advance(tick / hz, dt, drives.inputsNow(), drives.drivenNow(), signals.writable)
      const drivesChanged = drives.advance(tick / hz, dt, signals.writable)
      signals.publish()
      cargo.publish(resample, active?.rows)
      records.advance(changed, drivesChanged, layoutChanged)
      if (host) timing.partsEnd = performance.now()
      tracker?.step({
        t: tick / hz, count: bodies.length, bodies, poses: cargo.poses, slots: cargo.slots, removedIds: cargo.removedIds,
        speeds: drives, isHeld, touching: cargo.touching, beamRows: beams, beamParts: changed,
        activeRows: drivesChanged ? undefined : resample ? physics.selection : NONE,
        beamPoint: sensors.point,
      })
      if (host) timing.flowEnd = performance.now()
      afterParts?.()
      // A release removed on the same step can briefly block a beam
      // without leaving a body in the solver.
      const moved = physics.step(drives.speeds, bodies, drivesChanged, drives.stops)
      if (moved === null) {
        declined = true
        return false
      }
      frameChanged = moved || layoutChanged
      recheckEyes = layoutChanged
      motion.advance(!!controlChanged || changed.length > 0, frameChanged ? physics.selection : NONE)
      clock.step++
      return true
    }

    function frame(): BoxFrame {
      return { ...cargo.layout, positions: physics.positions, quats: physics.quats, simTime: clock.step / hz }
    }

    const columns = new ColumnFrames()

    const records = beltFrames(spec, outputs, signals, [...beams.values()], drives, cargo, controls)

    function inspectFrame(): BoxFrame {
      return { ...frame(), ...records.read((clock.step + Number(declined)) / hz) }
    }

    return {
      step, captureState, captureLocal, timing, takeControl: controls?.take,
      get count() { return bodies.length },
      get active() { return frameChanged ? physics.selection?.rows.length ?? bodies.length : 0 },
      snapshot(shared: boolean) { return columns.snapshot(inspectFrame(), shared) },
      publication(shared: boolean, encoder: FrameWireEncoder) {
        return { frame: columns.snapshot(frame(), shared), records: records.publish(clock.step / hz, encoder) }
      },
      componentState() { return componentSnapshot([drives.capture(), cargo.feedState(), cargo.outlets.map(({ count, time }) => [count, time]), controls?.snapshot()]) },
      jointPose(id: string) { return drives.stops.jointPose(id, declined) },
      handoff() {
        return { spec, products, drives: drives.capture(), cargo: cargo.capture(), frame: inspectFrame(),
          controls: controls?.pending(), before: declined ? cargo.poses : undefined }
      },
      dispose() { controls?.dispose(); drives.dispose() },
      hz, frame: inspectFrame, probeFrame: (parts: readonly string[]) => parts.length ? inspectFrame() : frame(), findRig: motion.findRig, bindMotion: motion.bind,
      recordTagChanges: signals.recordTagChanges,
      drainTagChanges: signals.drainTagChanges,
      cargoVelocities() {
        if (!physics.velocities) return { ids: new Uint32Array(), velocities: new Float32Array() }
        return { ids: cargo.layout.ids.slice(), velocities: physics.velocities() }
      },
      measurements() { return cargo.measurements(clock.step / hz) },
      stateHash() {
        let hash = physics.stateHash()
        hash = hashBytes(cargo.stateBytes(clock.step), hash)
        hash = hashBytes(new Uint8Array(drives.speeds.buffer), hash)
        if (drives.stops.rows.length) hash = hashBytes(drives.stops.stateBytes(), hash)
        if (controls) hash = hashState(controls.snapshot(), hash)
        return hashBytes(signals.stateBytes(), hash)
      },
      get stepCount() { return clock.step },
      setBehaviorDrivenTags: drives.declare,
      setBehaviorInputTags: drives.inputs,
      behaviorSignals() { return signals.image },
      behaviorTagWrites: signals.tags,
      cargoContacts() { return beltContacts(spec, frame(), drives.stops.positions) },
      cargoMarks() { return bodies.map(() => null) },
      usePart(id: string) {
        if (controls?.byId.has(id)) controls.use(id)
        else if (drives.stops.has(id)) drives.stops.use(id)
        else cargo.use(id)
      },
      accepts(id: string) { return cargo.accepts(id) || drives.stops.has(id) || !!controls?.byId.has(id) },
      pinBody(id: number, on: boolean) {
        if (!cargo.pin(id, on)) return false
        frameChanged = true
        return true
      },
      flowFactsOf(opts?: { finish?: boolean }) {
        if (opts?.finish) tracker?.finish(clock.step / hz)
        return { facts: tracker?.facts() ?? [], overflow: tracker?.overflow ?? 0 }
      },
    }
  }
}
