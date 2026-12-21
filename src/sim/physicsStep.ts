import type { ContactWorld } from './contactWorld'
import type { ContactLoader } from './contactLoader'
import type { WorldPhases } from './runHost'
import type { BehaviorBus } from './behaviorBus'
import type { CargoRegistry } from './cargoRegistry'
import type { AdvanceRegion, CargoMotion } from './cargoMotion'
import type { BehaviorRecord, LiveBox, StepClock } from './worldTypes'
import type { SceneJSON, SimRate } from '../core/types'
import type { BeltHost, BeltLine } from './beltEngine'
import type { GuidedSolver } from './guidedPhysics'

export type FactoryLine = BeltLine & {
  deviceCount: number
  rigCount: number
  authored: ReadonlySet<string>
  eyes: ReadonlySet<string>
  capturePlan(): { scene: SceneJSON; physicsPlan: PhysicsPlan } | null
  writeVelocity: GuidedSolver['writeVelocity']
}

export type PhysicsPlan = (scene: SceneJSON, host: BeltHost & { hz: SimRate }) => FactoryLine

/** An optional second solver drives selected cases through kinematic proxies.
 * It sees the current part commands and holds before contact resolution. */
export type PhysicsRegion = (host: {
  cargo: Pick<CargoRegistry, 'stepSnapshot' | 'rowsNear'>
  motion: Pick<CargoMotion, 'velocity'>
  boxes: readonly LiveBox[]
  held: (id: number) => boolean
  bus: Pick<BehaviorBus, 'partIndex' | 'conveyorSpeeds'>
}) => AdvanceRegion

/** Bound the editor's body and surface tables. Rigid contacts grow on demand. */
export function physicsCapacity(parts: number) {
  return {
    bodies: Math.max(10240, Math.min(61440, Math.ceil(parts * 2.5))),
    facets: Math.max(64, Math.min(16384, parts)),
  }
}

interface StepHost {
  clock: StepClock
  dt: number
  hz: SimRate
  loader?: ContactLoader
  perfParts(): boolean
  disposed(): boolean
  prepareCargo(): void
  needContacts(): void
}

/** A step longer than one 60 Hz frame is visible even when the average is low. */
const STEP_BUDGET_MS = 1000 / 60

/** One set of callbacks per world. The scheduler can invoke them directly,
 * without keeping a JS receiver or allocating a context on each tick. */
export class PhysicsStep implements WorldPhases {
  rustSteps = 0
  readonly errors = { steps: 0, flags: 0 }
  readonly phaseMs = { cull: 0, behaviors: 0, beams: 0, zones: 0, script: 0, drives: 0, facets: 0, solver: 0, flow: 0 }
  readonly worstStep = { ms: 0, step: -1, boxes: 0, cull: 0, behaviors: 0, drives: 0, facets: 0, solver: 0 }
  overBudgetSteps = 0

  line?: FactoryLine
  private active?: ContactWorld
  pending?: Promise<void>
  private called: readonly BehaviorRecord[] = []
  private transferredFlags = 0
  private boxes = 0
  private started = 0
  private cullEnd = 0
  private partsEnd = 0
  private flowEnd = 0
  private drivesEnd = 0
  private facetsEnd = 0

  constructor(private readonly create: () => ContactWorld, private readonly host: StepHost) {}

  prepare(): void {
    this.active ??= this.create()
  }

  get prepared() { return this.active !== undefined }

  get contacts(): ContactWorld {
    if (!this.active) throw new Error('Contact world is inactive')
    return this.active
  }

  dispose(): void {
    this.release()
    this.active?.dispose()
  }

  syncSurfaces(called: readonly BehaviorRecord[]): void {
    const { facets } = this.contacts
    for (const part of called) facets.syncPart(part)
  }

  release(): void {
    this.line?.dispose()
    this.line = undefined
  }

  readonly begin = (step: number, afterParts?: () => void): 0 | 1 | 2 => {
    if (step !== this.host.clock.step) throw Error('Simulation step out of order')
    this.started = performance.now()
    const line = this.line
    if (!line) {
      this.boxes = this.contacts.boxes.length
      this.host.prepareCargo()
      this.cullEnd = performance.now()
      return 0
    }
    this.boxes = line.count
    const complete = line.step(afterParts)
    this.cullEnd = this.started
    this.partsEnd = line.timing.partsEnd
    this.facetsEnd = this.drivesEnd = this.flowEnd = line.timing.flowEnd
    if (complete) {
      this.rustSteps++
      return 1
    }

    // The line ran its devices, flow observations and PLC callback. Transfer
    // only the declined integration to contacts, even if loading suspends it.
    const loader = this.host.loader
    if (loader && !loader.ready) {
      this.pending = this.resumeLineStep(loader, step)
      return 2
    }
    this.transferredFlags = this.finishLineStep()
    return 1
  }

  private async resumeLineStep(loader: ContactLoader, step: number) {
    await loader.load()
    this.pending = undefined
    if (this.host.disposed()) return
    const flags = this.finishLineStep()
    this.commit(step + 1, flags)
  }

  private finishLineStep(): number {
    this.host.needContacts()
    this.contacts.region?.(this.host.dt)
    return this.solve()
  }

  readonly parts = () => {
    const { clock, hz, dt } = this.host
    this.called = this.contacts.parts.run(clock.step, hz, dt, this.host.perfParts())
    this.partsEnd = performance.now()
  }

  readonly flow = () => {
    // Read the same snapshot and beams the parts sensed, before drives move.
    const facts = this.contacts.flowFacts
    facts?.step()
    this.flowEnd = facts ? performance.now() : this.partsEnd
  }

  readonly drives = () => {
    const { holds, pilot, rigDriver, flow } = this.contacts
    holds.drive()
    pilot.drive()
    rigDriver.drive(this.host.perfParts())
    flow.snapAssemblies() // A piece released by a gripper this tick is loose now.
    this.drivesEnd = performance.now()
  }

  readonly surfaces = (): number => {
    this.syncSurfaces(this.called)
    this.facetsEnd = performance.now()
    this.contacts.region?.(this.host.dt)
    return this.contacts.system.world
  }

  readonly solve = (): number => this.contacts.system.step(this.host.dt)

  readonly commit = (nextStep: number, flags: number) => {
    flags |= this.transferredFlags
    this.transferredFlags = 0
    if (flags) {
      this.errors.steps++
      this.errors.flags |= flags
    }
    this.recordTime(nextStep - 1)
    // A successful compiled line has already advanced this same clock.
    if (this.line) return
    this.contacts.cargo.endStep()
    this.host.clock.step = nextStep
  }

  private recordTime(step: number): void {
    const p = this.phaseMs
    p.cull += this.cullEnd - this.started
    p.behaviors += this.partsEnd - this.cullEnd
    p.flow += this.flowEnd - this.partsEnd
    p.drives += this.drivesEnd - this.flowEnd
    p.facets += this.facetsEnd - this.drivesEnd
    const end = performance.now()
    p.solver += end - this.facetsEnd
    const ms = end - this.started
    if (ms > STEP_BUDGET_MS) this.overBudgetSteps++
    const w = this.worstStep
    if (ms <= w.ms) return
    w.ms = ms
    w.step = step
    w.boxes = this.boxes
    w.cull = this.cullEnd - this.started
    w.behaviors = this.partsEnd - this.cullEnd
    w.drives = this.drivesEnd - this.partsEnd
    w.facets = this.facetsEnd - this.drivesEnd
    w.solver = end - this.facetsEnd
  }
}
