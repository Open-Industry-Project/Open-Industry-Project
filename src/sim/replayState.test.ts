import { expect, it } from 'vitest'
import { componentSnapshot, encodeWorldCommand, hashBytes, hashState, inputBytes, recordingHeader, RecordingTooLarge } from '../core/replayState'

it('counts frames, escaped bytes and the line ending at the exact recording limit', () => {
  const data = { 'é"': [null, '', false, '\u0000\t\n', 1e21, '\ud800', '💡'] }
  const expected = new TextEncoder().encode(JSON.stringify(data) + '\n')
  const frameBytes = 37
  const maxBytes = expected.length + frameBytes
  expect(recordingHeader(data, { maxBytes, frameBytes })).toEqual(expected)
  expect(() => recordingHeader(data, { maxBytes, frameBytes: frameBytes + 1 })).toThrow(RecordingTooLarge)
  expect(() => recordingHeader(data, { frameBytes: 128 * 1024 * 1024 })).toThrow(/128 MiB/)
  expect(() => recordingHeader(data, { frameBytes: -1 })).toThrow(/Invalid recording byte budget/)
  expect(componentSnapshot(data)).toBe(JSON.stringify(data))
})

it('stops at the first over-budget field without reading the remaining header', () => {
  let visited = false
  const data = {
    text: '\u0001'.repeat(1000),
    get remaining() { visited = true; return 'unread' },
  }
  // The raw UTF-16 length fits. Its JSON escapes do not.
  expect(() => recordingHeader(data, { maxBytes: 2000 })).toThrow(/Recording exceeds 2000 bytes/)
  expect(visited).toBe(false)
})

it('keeps keys, surrogate pairs, escaped text and separators intact across scratch blocks', () => {
  const key = 'k'.repeat(8191) + '💡' + '\ud800'
  const value = ('x'.repeat(8191) + '💡' + '\n\t\u0001'.repeat(3600)).repeat(5)
  const data = [{ [key]: value, last: 4.5 }, Array.from({ length: 16_000 }, (_, i) => i), true]
  const json = JSON.stringify(data)
  const expected = new TextEncoder().encode(json + '\n')
  const header = recordingHeader(data, { maxBytes: expected.length })
  expect(new TextDecoder().decode(header)).toBe(json + '\n')
  expect(() => recordingHeader(data, { maxBytes: expected.length - 1 })).toThrow(/Recording exceeds/)
  expect(componentSnapshot(data)).toBe(json)
})

it('encodes one portable line and keeps its bytes valid after a larger checkpoint', () => {
  const data = { '🛠\r\n': ['"\t\\', '電', '\ud800', 0, 1e-12, Number.MAX_VALUE, null, false], skip: undefined, empty: {} }
  const header = recordingHeader(data)
  const snapshot = componentSnapshot(data)
  const hash = hashState(data, 0x811c9dc5)
  componentSnapshot({ text: 'a'.repeat(200_000) })
  expect(new TextDecoder().decode(header)).toBe(snapshot + '\n')
  expect(header.indexOf(10)).toBe(header.length - 1)
  expect(snapshot).toBe(JSON.stringify(data))
  expect(hashBytes(header.subarray(0, header.length - 1))).toBe(hash)
})

it('matches the original JSON bytes used to verify a recorded world', () => {
  const data = [60, [
    ['pt_3', { h0: -0 }],
    ['pt_214', -1.2246467991473532e-16],
    ['pt_215', 6.123233995736766e-17],
    [1e-7, 1e-6, 1e20, 1e21, Number.MIN_VALUE, NaN, Infinity, -Infinity],
    [String.fromCharCode(...Array.from({ length: 32 }, (_, i) => i)), '\udc00', undefined],
  ]]
  const expected = new TextEncoder().encode(JSON.stringify(data))
  expect(new TextEncoder().encode(componentSnapshot(data))).toEqual(expected)
  expect(hashState(data, 2089709746)).toBe(hashBytes(expected, 2089709746))
})

it('preserves signed zero in replay inputs while keeping canonical checkpoint bytes', () => {
  const data = [{ values: { reading: -0, setting: 0 } }, [-0, 0]]
  const json = '[{"values":{"reading":-0.0,"setting":0}},[-0.0,0]]'
  const bytes = new TextEncoder().encode(json)
  const command = encodeWorldCommand(data)
  expect(inputBytes(data)).toBe(256 + bytes.length * 2)
  const header = recordingHeader(data, { maxBytes: bytes.length + 1 })
  expect(() => recordingHeader(data, { maxBytes: bytes.length })).toThrow(RecordingTooLarge)
  expect(command).toEqual(bytes)
  expect(header.slice(0, -1)).toEqual(bytes)
  expect(JSON.parse(new TextDecoder().decode(header))).toEqual(data)
  expect(componentSnapshot(data)).toBe(JSON.stringify(data))
  expect(hashState(data, 17)).toBe(hashBytes(new TextEncoder().encode(JSON.stringify(data)), 17))
})

it('hashes only the view and accepts a previous checkpoint as a seed', () => {
  const bytes = new Uint8Array([0, 104, 101, 108, 108, 111, 0])
  const prefix = hashBytes(bytes.subarray(1, 3))
  expect(hashBytes(bytes.subarray(3, 6), prefix)).toBe(0x4f9f2cab)
})
