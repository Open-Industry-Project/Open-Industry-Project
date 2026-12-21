// The simulator serves a Modbus TCP process image. Rust decodes requests and
// owns the four data areas. The host maps scene tags and keeps a short tail
// for each connection between reads from the socket.
import { ioDirection, isBitArea, type ExternalIo, type ExternalIoPoint } from '../../core/io/externalIo'
import { ModbusFrames, ModbusPort } from './modbusWire'
import type { TagValue } from '../types'
import { readRegisterValue, truthy, writeRegisterValue, type ModbusStats } from './modbusIo'

export { describeStats, readRegisterValue, truthy, writeRegisterValue, type ModbusStats } from './modbusIo'

/** Exception codes this server raises. */
export const ILLEGAL_FUNCTION = 0x01
export const ILLEGAL_DATA_ADDRESS = 0x02
export const ILLEGAL_DATA_VALUE = 0x03

const port = Symbol('Modbus TCP')

/** All 65,536 points in each area are live views of the server's image. */
export class ModbusImage {
  readonly [port] = new ModbusPort()
  readonly coils = this[port].coils
  readonly discreteInputs = this[port].discreteInputs
  readonly holdingRegisters = this[port].holdingRegisters
  readonly inputRegisters = this[port].inputRegisters

  get revision() { return this[port].revision[0]! }

  bits(area: 'coil' | 'discreteInput'): Uint8Array {
    return area === 'coil' ? this.coils : this.discreteInputs
  }

  words(area: 'holdingRegister' | 'inputRegister'): Uint16Array {
    return area === 'holdingRegister' ? this.holdingRegisters : this.inputRegisters
  }
}

function count(result: number, stats: ModbusStats): void {
  const fc = (result >>> 9) & 0xff
  stats.requests[fc] = (stats.requests[fc] ?? 0) + 1
  if (result & (1 << 17)) stats.exceptions++
}

/** Answer one PDU, including a protocol exception for a malformed request. */
export function handlePdu(image: ModbusImage, pdu: Uint8Array, stats?: ModbusStats): Uint8Array {
  const io = image[port]
  const result = io.wasm.modbus_exchange(0, io.load(pdu), 0)
  const bytes = io.packet(result)
  if (stats) count(result, stats)
  return bytes
}

export class ModbusStream extends ModbusFrames<Uint8Array> {
  constructor(image: ModbusImage, private readonly stats?: ModbusStats) {
    super(image[port], 1)
  }

  protected accept(bytes: Uint8Array, result: number): Uint8Array {
    if (this.stats) count(result, this.stats)
    return bytes
  }
}

/**
 * The table applied to an image: scene tags in, PLC-written tags out. The link calls `writeSimTags`
 * with what the parts reported, and feeds `plcTags()` back to the parts as the values they read.
 */
export class ModbusServerIo {
  readonly image = new ModbusImage()
  readonly stats: ModbusStats = { requests: {}, exceptions: 0 }
  readonly #toPlc: ExternalIoPoint[]
  readonly #fromPlc: ExternalIoPoint[]

  constructor(readonly io: ExternalIo) {
    this.#toPlc = io.points.filter((p) => ioDirection(p.area) === 'toPlc')
    this.#fromPlc = io.points.filter((p) => ioDirection(p.area) === 'fromPlc')
  }

  /** A stream for one new connection, answering from this image. */
  connection(): ModbusStream {
    return new ModbusStream(this.image, this.stats)
  }

  /**
   * Latch what the scene reports into the areas the PLC reads. A tag missing from `tags` keeps its last
   * value, the way a sensor's input holds between updates; a present non-number reads as 0.
   */
  writeSimTags(tags: Readonly<Record<string, TagValue>>): void {
    for (const p of this.#toPlc) {
      const v = tags[p.tag]
      if (v === undefined) continue
      if (isBitArea(p.area)) this.image.bits(p.area as 'discreteInput')[p.address] = truthy(v) ? 1 : 0
      else writeRegisterValue(this.image.words(p.area as 'inputRegister'), p.address, p.type, v)
    }
  }

  /**
   * Every tag the PLC drives, at the value it holds when nothing drives it: a coil off, a register 0.
   *
   * This is what the link hands the scene when the PLC stops answering (editor/links/externalPlc.ts). The image
   * is left as it is, so the moment polling resumes the real values come back without the master having to
   * rewrite them - and so a monitor can still show what the PLC last said.
   */
  offTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) out[p.tag] = isBitArea(p.area) ? false : 0
    return out
  }

  /** What the PLC last wrote, as scene tags. Unwritten points read as false / 0. */
  plcTags(): Record<string, TagValue> {
    const out: Record<string, TagValue> = {}
    for (const p of this.#fromPlc) {
      out[p.tag] = isBitArea(p.area) ? this.image.bits(p.area as 'coil')[p.address] === 1 : readRegisterValue(this.image.words(p.area as 'holdingRegister'), p.address, p.type)
    }
    return out
  }
}
