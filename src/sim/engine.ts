import type { CheckpointDecline } from './checkpointIssue'
import type { ContactLoader } from './contactLoader'
import type { SceneJSON } from '../core/types'
import { FixedRun, type ClockOptions } from './fixedRun'
import type { ProjectFactory } from './projectPhysics'
import { PlcGroup } from './plcGroup'
import { RunRecorder, type RunLog } from './runLog'
import { applyPackageEdit } from './scenePatch'
import { SimWorld, type ContactModule } from './world'

type EngineOptions = NonNullable<ConstructorParameters<typeof SimWorld>[2]> & ClockOptions & {
  recordInputs?: boolean
  recordTags?: boolean
}

/** Transferable within the same engine version. The input prefix rebuilds
 * native contacts and private SDK state that cannot be copied as data. */
export interface EngineCheckpoint {
  version: 1
  log: RunLog
  components: string
  plc: number | null
  settings: Pick<EngineOptions, 'signalMode' | 'flowFacts' | 'wakeAllParts' | 'castAllBeams'>
}

/** The editor and project runner share the same clock, devices and interaction state. */
export class SimulationEngine extends FixedRun<SimWorld> {
  constructor(contacts: ContactModule | ContactLoader, scene: SceneJSON, private readonly options: EngineOptions = {}) {
    if (options.physicsRegion && options.recordInputs) throw Error('A second solver requires its own recording state')
    const audit = options.benchRaw || options.wakeAllParts || options.castAllBeams || options.benchReferenceSensors ||
      options.signalMode === 'reference' || options.physicsRegion
    const physicsPlan = audit ? undefined : options.physicsPlan
    const world = new SimWorld(contacts, scene, { ...options, physicsPlan })
    const physics = physicsPlan ? 'industrial' : 'rust'
    super(world, { ...options, physics, recorder: options.recordInputs ? new RunRecorder(scene, world.hz, undefined, physics) : undefined })
    if (options.recordTags) this.world.recordTagChanges(true)
  }

  /** Reusable in the same module instance. Release the native snapshot with dispose(). */
  nativeCheckpoint(decline?: CheckpointDecline) {
    this.assertOpen()
    if (this.physics === 'industrial') { decline?.({ reason: 'layout' }); return null }
    if (!this.recorder) { decline?.({ reason: 'recording' }); return null }
    if (!this.recorder.canCopy(true, decline)) return null
    // Reject private script state before copying the controller and command prefix.
    const physics = this.world.captureFixedPhysics(decline)
    if (!physics) return null
    let checkpoint: EngineCheckpoint
    let controller
    try {
      controller = this.captureController(true, decline)
      if (!controller) {
        physics.dispose()
        return null
      }
      checkpoint = this.checkpoint()
    } catch (error) {
      physics.dispose()
      throw error
    }
    return {
      restore() {
        const log = structuredClone(checkpoint.log)
        // Bind the saved layout without advancing time. Keep the original
        // scene in the portable log so replay applies each edit at its tick.
        let scene = log.scene
        for (const { input } of log.inputs) {
          if (input.type === 'reloadPackage') scene = applyPackageEdit(scene, input.pkg).scene
        }
        const copy = new SimulationEngine(physics.J, scene, { ...checkpoint.settings, hz: log.hz })
        try {
          const plc = controller.restore()
          if (plc) {
            copy.attach({ type: 'runProgram', runs: controller.runs }, plc)
            if (copy.controllerDigest(true) !== checkpoint.plc) throw new Error('PLC checkpoint diverged')
          }
          physics.restore(copy.world)
          if (copy.world.stateHash() !== log.finalWorld || copy.world.componentState() !== checkpoint.components) throw new Error('Physics checkpoint diverged')
          copy.recorder = RunRecorder.fromPrefix(log)
          return copy
        } catch (error) {
          copy.dispose()
          throw error
        }
      },
      dispose: physics.dispose,
    }
  }

  checkpoint(): EngineCheckpoint {
    const log = this.readRun()
    if (!log || log.cutoff) throw new Error('Checkpoint requires uninterrupted input recording')
    if (this.controller && !(this.controller instanceof PlcGroup)) throw new Error('Checkpoint requires a local controller')
    const { signalMode, flowFacts, wakeAllParts, castAllBeams, benchRaw } = this.options
    if (benchRaw) throw new Error('Cannot checkpoint a physics benchmark')
    return { version: 1, log: structuredClone(log), components: this.world.componentState(),
      plc: this.controllerDigest(true), settings: { signalMode, flowFacts, wakeAllParts, castAllBeams } }
  }
}

export function contactFactory(contacts: ContactModule): ProjectFactory {
  return (scene, settings) => new SimulationEngine(contacts, scene, settings)
}
