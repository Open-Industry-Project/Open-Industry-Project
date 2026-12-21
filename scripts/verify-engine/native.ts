import { spawnSync } from 'node:child_process'
import { resolve } from 'node:path'
import { expect } from 'vitest'

export function compareNative(input: Buffer, outputs: Buffer[]) {
  const binary = resolve('engine/target/release', process.platform === 'win32' ? 'oip-replay.exe' : 'oip-replay')
  const native = spawnSync(binary, [], { input, maxBuffer: outputs.reduce((n, record) => n + record.length, 65536), timeout: 30000, windowsHide: true })
  if (native.error) throw native.error
  expect(native.status, native.stderr.toString()).toBe(0)
  let offset = 0
  for (const [i, expected] of outputs.entries()) {
    const got = native.stdout.subarray(offset, offset + expected.length)
    if (!expected.equals(got)) {
      const b = expected.findIndex((value, j) => got[j] !== value)
      throw Error(`Record ${i + 1}, byte ${b} differs. WASM ${expected[b]}, native ${got[b]}`)
    }
    offset += expected.length
  }
  expect(native.stdout.length).toBe(offset)
}
