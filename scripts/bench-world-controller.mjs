// Measure both directions of the browser arena transfer on real PLC bodies.
// The same code, memory addresses and task times run in both variants.
import assert from 'node:assert/strict'
import { createServer } from './lib/cliVite.mjs'

const iterations = 4000
const rounds = 11
const page = 65536
const relay = type => `VAR_INPUT Lamp : ARRAY[0..9999] OF ${type}; END_VAR
  VAR_OUTPUT Eye : ARRAY[0..9999] OF ${type}; END_VAR Eye := Lamp;`
const cases = [
  ['Counter', 'VAR Count : DINT; END_VAR Count := Count + 1;'],
  ['Timer', `VAR_INPUT OnIn : BOOL; END_VAR VAR timer : TON; END_VAR
    VAR_OUTPUT Go : BOOL; END_VAR timer(IN:=OnIn, PT:=T#20ms); Go := timer.Q;`],
  ['10000 BOOL', relay('BOOL')],
  ['10000 DINT', relay('DINT')],
]
const vite = await createServer({ logLevel: 'error' })
try {
  const load = name => vite.ssrLoadModule('/src/plc/' + name + '.ts')
  const { wasmCompiler } = await load('rustCompilerWasm')
  const { installCompiler } = await load('rustCompiler')
  const { controllerImports } = await load('worldController')
  const extractBody = (bytes) => {
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
    const base = view.getUint32(8, true), end = view.getUint32(12, true)
    for (let i = bytes.length - 8; i >= 4; i--) {
      if (bytes[i] === 0 && bytes[i + 1] === 0x61 && bytes[i + 2] === 0x73 && bytes[i + 3] === 0x6d &&
          bytes[i + 4] === 1 && bytes[i + 5] === 0 && bytes[i + 6] === 0 && bytes[i + 7] === 0 &&
          view.getUint32(i - 4, true) === bytes.length - i) {
        return { base, end, code: bytes.subarray(i) }
      }
    }
    throw Error('Missing PLC Wasm body in image')
  }
  const compiler = wasmCompiler()
  const restore = installCompiler(compiler)
  try {
    const results = []
    for (const [name, source] of cases) {
      const { base, end, code } = extractBody(compiler.build(source))
      const image = { base, end }
      const padded = Math.ceil(image.end / page) * page
      const at = Math.ceil(code.length / page) * page
      const memory = new WebAssembly.Memory({ initial: (at + padded) / page })
      const host = controllerImports(() => memory)
      const region = new Uint8Array(memory.buffer, at, padded)
      new Uint8Array(memory.buffer).set(code)
      const ids = [padded, image.end].map(bytes => host.create(padded, 16, bytes))
      try {
        for (const id of ids) assert.ok(id && host.install(id, -1, 0, code.length) >= 0)
        const times = [[], []]
        for (let round = -2; round < rounds; round++) {
          const samples = []
          for (const i of round & 1 ? [1, 0] : [0, 1]) {
            const id = ids[i]
            region.fill(0)
            const start = performance.now()
            for (let t = 1; t <= iterations; t++) {
              region[image.base] = t & 1
              if (!host.release(id, at, image.base, t * 10_000_000, -1)) throw Error(name + ' trapped')
            }
            const us = (performance.now() - start) * 1000 / iterations
            if (round >= 0) times[i].push(us)
            samples.push(region.slice())
          }
          assert.deepEqual(samples[0], samples[1])
        }
        const [full, used] = times.map(row => row.sort((a, b) => a - b)[Math.floor(rounds / 2)])
        results.push({ name, padded, image: image.end, fullUs: +full.toFixed(3), usedUs: +used.toFixed(3) })
      } finally {
        for (const id of ids) host.dispose(id)
      }
    }
    console.log(JSON.stringify({ node: process.version, iterations, rounds, results }, null, 2))
  } finally { restore() }
} finally { await vite.close() }
