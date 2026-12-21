// Register encoding and monitor text shared by clients and servers.
import type { RegisterType } from '../../core/io/externalIo'
import type { TagValue } from '../types'

/** What the master has asked, for a monitor view and for a test to prove the PLC really polled. */
export interface ModbusStats {
  /** requests per function code */
  requests: Record<number, number>
  exceptions: number
}

const number = (v: TagValue): number => {
  const n = typeof v === 'number' ? v : typeof v === 'boolean' ? Number(v) : Number.NaN
  return Number.isFinite(n) ? n : 0
}

/** One scratch word for the IEEE754 bit pattern of a REAL, so a float32 conversion allocates nothing. */
const scratch = new DataView(new ArrayBuffer(4))

/**
 * Put a tag's number into the registers starting at `at`. A 32-bit value takes two, low word first: the
 * order OpenPLC's master reads them in, measured against the real runtime (core/io/externalIo.ts), and the
 * order a little-endian PLC's process image already has, which is why the Modbus client (modbusClient.ts)
 * packs with this same function.
 */
export function writeRegisterValue(words: Uint16Array, at: number, type: RegisterType | undefined, v: TagValue): void {
  const n = number(v)
  if (type === 'REAL') {
    scratch.setFloat32(0, n, true)
    words[at] = scratch.getUint16(0, true)
    words[at + 1] = scratch.getUint16(2, true)
    return
  }
  if (type === 'DINT') {
    const d = Math.min(2147483647, Math.max(-2147483648, Math.round(n))) | 0
    words[at] = d & 0xffff
    words[at + 1] = (d >>> 16) & 0xffff
    return
  }
  // saturate rather than wrap: a count past the register's range reading as a small number is the
  // failure a person would not notice
  const r = Math.round(n)
  words[at] = type === 'UINT' ? Math.min(65535, Math.max(0, r)) : Math.min(32767, Math.max(-32768, r)) & 0xffff
}

/** The number the registers starting at `at` hold. */
export function readRegisterValue(words: Uint16Array, at: number, type: RegisterType | undefined): number {
  const lo = words[at]!
  if (type === 'REAL') {
    scratch.setUint16(0, lo, true)
    scratch.setUint16(2, words[at + 1]!, true)
    return scratch.getFloat32(0, true)
  }
  if (type === 'DINT') return (words[at + 1]! * 0x10000 + lo) | 0
  return type === 'UINT' ? lo : (lo << 16) >> 16
}

export const truthy = (v: TagValue): boolean => (typeof v === 'string' ? v !== '' : Boolean(v))

/** For a monitor line: "FC2 x40, FC15 x40". */
export function describeStats(stats: ModbusStats): string {
  const parts = Object.entries(stats.requests)
    .sort(([a], [b]) => Number(a) - Number(b))
    .map(([fc, n]) => `FC${fc} x${n}`)
  return `${parts.join(', ') || 'no requests'}${stats.exceptions ? `, ${stats.exceptions} exception(s)` : ''}`
}
