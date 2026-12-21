import { expect, it } from 'vitest'
import { scanText } from './scanText'

function write(memory: WebAssembly.Memory, address: number, text: string) {
  const view = new DataView(memory.buffer)
  view.setUint16(address, text.length, true)
  for (let i = 0; i < text.length; i++) view.setUint16(address + 2 + i * 2, text.charCodeAt(i), true)
}

function unpack(words: BigInt64Array) {
  const bytes = new Uint8Array(words.buffer, words.byteOffset, words.byteLength)
  const end = bytes.indexOf(0)
  return new TextDecoder().decode(end < 0 ? bytes : bytes.subarray(0, end))
}

it('bounds UTF-16 reads, including an unaligned last cell and changed memory buffers', () => {
  const memory = new WebAssembly.Memory({ initial: 1 })
  const { parseTime } = scanText(memory)
  const at = memory.buffer.byteLength - 11
  write(memory, at, '1.5s')
  expect(parseTime(4, at, 4)).toBe(1_500_000_000n)
  expect(parseTime(4, at, 3)).toBe(0n)
  expect(parseTime(4, at, 65536)).toBe(0n)
  expect(parseTime(4, -1, 4)).toBe(0n)
  expect(parseTime(4, memory.buffer.byteLength - 1, 4)).toBe(0n)
  new DataView(memory.buffer).setUint16(at, 6, true)
  expect(parseTime(4, at, 6)).toBe(0n)
  memory.grow(1)
  write(memory, 65536, 'LT#9_007_199_254_740_993ns')
  expect(parseTime(4, 65536, 40)).toBe(9_007_199_254_740_993n)
  write(memory, 65536, 'LT#-9_223_372_036_854_775_808.0_0ns')
  expect(parseTime(4, 65536, 40)).toBe(-(1n << 63n))
  write(memory, 65536, 'LT#9_223_372_036_854_775_808ns')
  expect(parseTime(4, 65536, 40)).toBe(0n)
  write(memory, 65536, 'LT#9__1ns')
  expect(parseTime(4, 65536, 40)).toBe(0n)
})

it('keeps separate arenas when the conversion module grows and reuses packed results', () => {
  const a = new WebAssembly.Memory({ initial: 2 }), b = new WebAssembly.Memory({ initial: 1 })
  const first = scanText(a), second = scanText(b)
  expect(unpack(second.formatReal(1e-7))).toBe('1e-7')
  write(a, 0, ' '.repeat(65531) + '75ns')
  write(b, 0, '13ms')
  expect(first.parseTime(4, 0, 65535)).toBe(75n)
  expect(second.parseTime(4, 0, 4)).toBe(13_000_000n)
  expect(unpack(first.formatTime(-60_000.03125, 0))).toBe('T#-1m0.03125ms')
  expect(unpack(second.formatReal(-0))).toBe('0')
  expect(unpack(first.formatReal(Number.NEGATIVE_INFINITY))).toBe('-inf')
  const result = first.formatReal(0)
  expect(second.formatTime(3000, 0)).toBe(result)
  expect(unpack(result)).toBe('T#3s')
})

it('reports the shared calendar error and accepts the next valid instant', () => {
  const { composeTime } = scanText(new WebAssembly.Memory({ initial: 1 }))
  expect(() => composeTime(10000, 1, 1, 0, 0, 0, 0, 1)).toThrow('10000-1-1 is not a date')
  expect(composeTime(1970, 1, 1, 0, 0, 0, 9, 7)).toBe(9_000_000n)
})
