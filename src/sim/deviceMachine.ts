import type { ParamValue } from '../core/parts/partApi'
import { compileReader, readDevice } from './compiledReaders'
import type { ComponentProgram } from './componentPlan'
import { DeviceRuntime, machine } from './deviceRuntime'
import type { BehaviorInput, BehaviorOutput, PartTags } from './embeddedBehavior'
import { FlexDrive } from './flexDrive'
import type { PartTiming } from './partSleep'
import { TurntableDrive } from './turntableDrive'

const EMPTY: Record<string, never> = Object.freeze({})

export function machineController(kind?: string): kind is 'flex' | 'turntable' | 'scanner' {
  return kind === 'flex' || kind === 'turntable' || kind === 'scanner'
}

export function deviceOutput(joints: BehaviorOutput['joints'] = EMPTY): BehaviorOutput {
  return { tags: EMPTY, lamps: EMPTY, values: EMPTY, displays: EMPTY, subPoses: EMPTY,
    joints, grips: EMPTY, spawns: [], despawns: [], idle: true, surfaceVelocity: [0, 0, 0] }
}

export function machineProgram(kind: keyof typeof machine, params: Record<string, ParamValue>,
  key: (name: string) => string, inputs: PartTags, timing: PartTiming): ComponentProgram | undefined {
  const drive = kind === 'flex' ? new FlexDrive(params, key, timing)
    : kind === 'turntable' ? new TurntableDrive(params, key) : undefined
  const reader = kind === 'scanner' || kind === 'tower' ? compileReader(kind, params, key) : undefined
  if (!drive && !reader) return
  const out = deviceOutput(drive?.kind === 'flex' ? drive.joints : undefined)
  return { ops: [], inputs, out, drive, reader }
}

export function machineSlot(devices: DeviceRuntime, program: ComponentProgram) {
  const kind = program.drive?.kind ?? program.reader?.kind
  return kind ? devices.wasm.machine_create(machine[kind],
    program.drive?.kind === 'turntable' ? program.drive.initial : 0) : -1
}

// Previews and direct API calls have no world plan. Each handle owns one Rust slot.
const direct = new DeviceRuntime()

export function standaloneMachine(program: ComponentProgram) {
  const { drive, reader, inputs, out } = program
  const slot = machineSlot(direct, program)
  return {
    step(input: BehaviorInput, dt: number): BehaviorOutput {
      if (drive) drive.step(direct, slot, input, inputs, out, dt)
      else readDevice(direct, slot, reader!, input, inputs, out, dt)
      // Keep a retained result stable while the next step updates drive speeds.
      return { ...out, idle: out.idle || undefined, readZoneDetails: reader?.kind === 'scanner' || undefined,
        surfaceVelocity: out.surfaceVelocity && [...out.surfaceVelocity],
        deckSpeed: Array.isArray(out.deckSpeed) ? out.deckSpeed.slice() : out.deckSpeed }
    },
    dispose() { direct.wasm.machine_release(slot) },
  }
}
