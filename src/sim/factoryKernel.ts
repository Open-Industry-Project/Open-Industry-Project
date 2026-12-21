import type { DriveIR } from '../core/parts/driveIR'
import type { SignalImage } from '../core/signalImage'
import type { ComponentSchedule } from './componentSchedule'
import type { DriveBatch } from './driveBatch'
import { kernelBytes } from './oipKernel.generated'

export interface KernelExports {
  memory: Pick<WebAssembly.Memory, 'buffer' | 'grow'>
  oip_base(): number
  oip_tick(words: number, signals: number, motion: number, rows: number, drives: number,
    strokes: number, ramps: number, dt: number): number
}

let compiled: WebAssembly.Module | undefined
export function instantiateKernel(): KernelExports {
  compiled ??= new WebAssembly.Module(Uint8Array.from(atob(kernelBytes), c => c.charCodeAt(0)))
  return new WebAssembly.Instance(compiled).exports as unknown as KernelExports
}

type Column = Float64Array | Uint32Array | Int32Array | Uint8Array
export type BindColumn = <T extends Column>(old: T, count?: number) => T

type Coefficients = Pick<DriveIR, 'authored' | 'rated' | 'accel' | 'decel' | 'unit' | 'speed'>

/** A standalone drive and a batch use the same queue and coefficient layout. */
export class RampColumns {
  active = new Uint8Array(0)
  protected queue = new Uint32Array(0)
  protected sampled = new Uint32Array(0)
  protected setpoints = new Int32Array(0)
  protected gates = new Int32Array(0)

  protected bindRamps(bind: BindColumn, ir: Coefficients, count = ir.speed.length) {
    ir.authored = bind(ir.authored, count)
    ir.rated = bind(ir.rated, count)
    ir.accel = bind(ir.accel, count)
    ir.decel = bind(ir.decel, count)
    ir.unit = bind(ir.unit, count)
    ir.speed = bind(ir.speed, count)
    this.setpoints = bind(this.setpoints, count)
    this.gates = bind(this.gates, count)
    this.queue = bind(this.queue, count)
    this.sampled = bind(this.sampled, count)
    this.active = bind(this.active, count)
  }
}

export function kernelColumns(signals: number, motion: number, rows: number, drives: number,
  bindMotion: (bind: BindColumn) => void, bindDrives: (bind: BindColumn) => void) {
  const wasm = instantiateKernel()
  const base = wasm.oip_base()
  const words = signals + Math.ceil((52 * motion + 4 + rows) / 8) + Math.ceil(65 * drives / 8)
  const end = base + 8 + words * 8
  const extra = end - wasm.memory.buffer.byteLength
  if (extra > 0) wasm.memory.grow(Math.ceil(extra / 65536))
  const buffer = wasm.memory.buffer
  const numbers = new Float64Array(buffer, base + 8, signals)
  let at = numbers.byteOffset + numbers.byteLength
  const bind: BindColumn = (old, count = old.length) => {
    const Type = old.constructor as new (buffer: ArrayBufferLike, at: number, n: number) => typeof old
    const next = new Type(buffer, at, count)
    next.set(old)
    at += next.byteLength
    return next
  }
  bindMotion(bind)
  at = Math.ceil(at / 8) * 8
  bindDrives(bind)
  if (Math.ceil(at / 8) * 8 !== end) throw Error('Incorrect OIP1 column layout')
  return { wasm, words, numbers, counts: new Uint32Array(buffer, base, 2) }
}

/** OIP1 packs the command image once, followed by motion and drive columns.
 * Layout changes allocate a fresh instance so growing its memory cannot detach
 * any old views before the last live row has been copied. */
export class FactoryKernel {
  private wasm?: KernelExports
  private image?: SignalImage
  private numbers?: Float64Array
  private motion = 0
  private rows = 0
  private drives = 0
  private words = 0
  private counts!: Uint32Array

  bind(image: SignalImage, devices: ComponentSchedule, batch: DriveBatch): void {
    const motion = devices.capacity
    const rows = devices.rowCapacity
    const drives = batch.ir.speed.length
    if (!motion && !drives) return
    if (this.motion === motion && this.rows === rows && this.drives === drives) {
      if (this.image === image) return
      // A rewire of the same width keeps the live queues and their memory.
      if (this.numbers?.length === image.names.length) {
        this.image?.bindNumbers()
        image.bindNumbers(this.numbers)
        this.image = image
        return
      }
    }
    const { wasm, words, numbers, counts } = kernelColumns(image.names.length, motion, rows, drives,
      bind => devices.bindColumns(bind), bind => batch.bindColumns(bind))
    if (this.image !== image) this.image?.bindNumbers()
    this.numbers = numbers
    image.bindNumbers(numbers)
    this.image = image
    this.wasm = wasm
    this.counts = counts
    this.words = words
    this.motion = motion
    this.rows = rows
    this.drives = drives
  }

  advance(devices: ComponentSchedule, batch: DriveBatch, dt: number): void {
    const strokes = devices.pending
    const ramps = batch.pending
    if (!strokes && !ramps) return
    if (this.wasm!.oip_tick(this.words, this.image!.names.length, this.motion, this.rows, this.drives,
      strokes, ramps, dt) !== 0) throw Error('Invalid OIP1 work queue or column layout')
    if (strokes) devices.finish(this.counts[0]!)
    if (ramps) batch.finish(this.counts[1]!)
  }

  dispose(): void {
    this.image?.bindNumbers()
    this.image = undefined
    this.numbers = undefined
    this.wasm = undefined
  }
}
