import type { SignalReader } from '../core/signalImage'
// Drives a PlcLink from live scene IO, one call per tick. The only device IO is the device-IO tag bridge:
// custom-part behaviors write program inputs by name (fed in via `setExternalInputs`) and read the program
// outputs the host hands back after each scan. So this folds the external inputs into a frozen process
// image, runs one scan, and exposes %I/%Q for a monitor. It stays decoupled from the sim internals so the
// same controller works whether the logic is a local ST program or (later) a real PLC over WebSocket, and
// whoever hosts it: the sim worker's step loop (sim/plcHost.ts), or a test fake.

import type { PlcLink } from './link/plcLink'
import type { TagValue, TaskInfo, TaskRelease } from './types'

/** A device-side process image: each tag's value at one scan boundary. */
export type ProcessImage = Readonly<Record<string, TagValue>>

type Inputs = ProcessImage | (() => ProcessImage)
const BY_SLOT: ProcessImage = Object.freeze({})

function named(inputs: Inputs) {
  return typeof inputs === 'function' ? inputs() : inputs
}

/** The %I / %Q pair captured around one scan, for a monitor / IO-table view. */
export interface ProcessImageSnapshot {
  /** %I - device inputs latched at the top of the scan */
  inputs: ProcessImage
  /** %Q - outputs the scan resolved */
  outputs: ProcessImage
}

export class SimController {
  // the most recent process image (%I latched / %Q produced), for a monitor view
  #lastInputs: Inputs = {}
  #lastOutputs: ProcessImage = {}
  // device inputs supplied directly by name - the part→PLC half of a custom part's device-IO bus: the tags a
  // custom-part behavior wrote (ctx.writeTag/writeNumber), latched here by the controller each frame and folded
  // into the input image so the program reads them.
  #externalInputs: ProcessImage = {}
  #signals?: SignalReader
  #signalRevision = -1
  /** counts the tables handed to {@link setExternalInputs}: the scans between two of them read the same inputs, which
   *  the link is told so it looks them up once (PlcLink.step `inputsRev`) */
  #inputsRev = 0

  captureImages() {
    const inputs = { ...named(this.#lastInputs) }, outputs = { ...this.#lastOutputs }
    return (fresh: SimController) => {
      fresh.#lastInputs = { ...inputs }
      fresh.#lastOutputs = { ...outputs }
    }
  }

  constructor(private readonly link: PlcLink) {}

  /** snapshot of the program's variables, for a watch/monitor table */
  get watch(): Readonly<Record<string, TagValue>> {
    return this.link.watch
  }

  /** everything the controller holds, large arrays included - asked once, to save it (CompiledProgram.memory) */
  get memory(): Readonly<Record<string, TagValue>> {
    return this.link.memory ?? this.link.watch
  }

  /** The most recent device process image: %I latched before the last scan and the %Q it
   *  produced. Both empty until the first {@link tick}. For a monitor / IO-table view. */
  get processImage(): ProcessImageSnapshot {
    return { inputs: named(this.#lastInputs), outputs: this.#lastOutputs }
  }

  /** Parts only need the output half of the last scan. */
  get outputs(): ProcessImage {
    return this.#lastOutputs
  }

  /**
   * Supply device inputs by tag name - the part→PLC half of a custom part's device-IO bus (the tags its
   * behavior wrote). Latched; folded into the next {@link sampleInputs}. Held as given, so the caller hands it over:
   * an object it does not write again (the world's `behaviorTagWrites` builds a new one on a step a part's tags
   * changed, as the output image is built fresh per scan and handed on the same way).
   */
  setExternalInputs(tags: ProcessImage, signals?: SignalReader): void {
    if (signals && this.#signals === signals && this.#signalRevision === signals.revision && this.#externalInputs === tags) return
    this.#signalRevision = signals?.revision ?? -1
    this.#signals = signals
    this.#externalInputs = tags
    this.#inputsRev++
  }

  /** A slot-bound link can consume live values directly. Retain a copy
   * only when a scan actually runs, even on a slower PLC clock. */
  setSignalInputs(signals: SignalReader): void {
    if (!signals.capture) throw Error('A slot-only scan needs a retained input image')
    this.setExternalInputs(BY_SLOT, signals)
  }

  #retain(): Inputs {
    return this.#externalInputs === BY_SLOT ? this.#signals!.capture!() : this.#externalInputs
  }

  sampleInputs(): ProcessImage {
    return named(this.#retain())
  }

  /**
   * Solve the program for one scan against a frozen input image, advancing its internal
   * time (timers / counters / edge memory) by `dt` seconds. Returns the resulting output
   * image (%Q). Also records the %I/%Q for the watch.
   */
  scan(pii: ProcessImage, dt: number, inputsRev?: number, signals?: SignalReader): Record<string, TagValue> {
    const piq = this.link.step(pii, dt, inputsRev, signals)
    this.#lastInputs = pii
    this.#lastOutputs = piq
    return piq
  }

  /**
   * One control cycle: read inputs → scan. `dt` is the (fixed) scan period in seconds; drive it from a
   * {@link ScanEngine} so PLC timing holds its cycle time exactly. Returns the output image (%Q); the host
   * (sim/plcHost.ts) hands the resulting values to the world so custom-part behaviors read what the program
   * drove this scan.
   */
  tick(dt: number): Record<string, TagValue> {
    const outputs = this.link.step(this.#externalInputs, dt, this.#inputsRev, this.#signals)
    return this.publishOutputs(outputs)
  }

  /** After a batch the monitor sees the last completed release. */
  publishOutputs(outputs: Record<string, TagValue>): Record<string, TagValue> {
    this.#lastInputs = this.#retain()
    this.#lastOutputs = outputs
    return outputs
  }

  /** the controller's tasks; empty for one program on the host's scan time (what a TaskScheduler reads) */
  get tasks(): readonly TaskInfo[] {
    return this.link.tasks ?? []
  }

  /** whether the last {@link tickTask} of `index` ran it: an event task's turn may not */
  taskRan(index: number): boolean {
    return this.link.taskRan?.(index) ?? true
  }

  /** {@link tick}, for one task of a controller: the same frozen input image, the same %I/%Q record */
  tickTask(index: number, dt: number, release?: TaskRelease): Record<string, TagValue> {
    if (!this.link.stepTask) throw new Error('this PLC link runs one program; it has no tasks to scan')
    const piq = this.link.stepTask(index, this.#externalInputs, dt, this.#inputsRev, this.#signals, release)
    return this.publishOutputs(piq)
  }
}
