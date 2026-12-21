// Compile each workload once. Time only repeated scans of the same bound
// program on native Rust and the signal Wasm that ships with the editor.
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'
import assert from 'node:assert/strict'
import { cargoBin } from './build-engine.mjs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'

const quick = process.argv.includes('--quick')
const samples = quick ? 3 : 7
const n = 10_000
const target = resolve('engine/target/signals')
const exe = resolve(target, 'release/examples', process.platform === 'win32' ? 'oip_scan.exe' : 'oip_scan')
execFileSync(cargoBin, ['build', '--locked', '--release', '--manifest-path', 'engine/signals/Cargo.toml',
  '--target-dir', target, '--example', 'oip_scan'], { stdio: 'inherit' })

const loops = `input x: [bool; ${n}] = "Eye"; output y: [bool; ${n}] = "Lamp";`
const cases = [
  { name: 'presence sensor', rows: 1024, ports: 0, steps: 3000 },
  { name: 'scalar logic', rows: 1024, ports: 1, steps: 1500,
    source: 'input x: bool = "Eye"; output y: bool = "Lamp"; write y = !x;' },
  { name: 'array inversion', rows: 1, ports: n, steps: 200,
    source: loops + 'for i in 0..len(x) { write y[i] = !x[i]; }' },
  { name: 'separate scalars', rows: 1, ports: n, steps: 200,
    source: Array.from({ length: n }, (_, i) =>
      `input x${i}: bool = "Eye${i}"; output y${i}: bool = "Lamp${i}"; write y${i} = !x${i};`).join('\n') },
  { name: 'stateful array', rows: 1, ports: n, steps: 100, counters: true,
    source: `record Meter { count: number, active: bool }
      input x: [bool; ${n}] = "Eye"; output y: [dint; ${n}] = "Totals";
      state meters: [Meter; ${n}] = [Meter(0, false); ${n}];
      for i in 0..len(x) {
        next meters[i].active = x[i];
        next meters[i].count = meters[i].count + (meters[i].active ? 2 : 1);
        write y[i] = meters[i].count;
      }` },
]

function median(values) {
  return [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
}

function runWasm(instance, { rows, ports, steps, counters }, image) {
  const api = instance()
  const io = []
  for (let row = 0; row < rows; row++) {
    api.component_bind(row, ports ? 13 : 1, false, 2, 0, 0, 0)
    if (ports) {
      const ptr = api.device_buffer(image.length)
      new Float64Array(api.memory.buffer, ptr, image.length).set(image)
      assert.ok(api.logic_bind(row, ports, ports))
      io.push(api.logic_io(row))
    }
  }
  const commands = api.device_commands(rows * 10)
  const heap = api.memory.buffer
  const batch = new Float64Array(heap, commands, rows * 10)
  const images = io.map(ptr => new Float64Array(heap, ptr, 2 * ports))
  for (let row = 0; row < rows; row++) {
    batch[10 * row] = row
    batch[10 * row + 1] = 1
    for (let i = 0; i < ports; i++) images[row][i] = Number((i + row) % 3 === 0)
  }
  const timings = []
  const hashes = []
  for (let pass = 0; pass <= samples; pass++) {
    const start = performance.now()
    for (let step = 0; step < steps; step++) {
      if (ports) images[rows - 1][ports - 1] = step & 1
      else {
        for (let row = 0, at = 0; row < rows; row++, at += 10) {
          batch[at + 1] = 1
          batch[at + 2] = -1
          batch[at + 4] = (step + row) & 1
          batch[at + 5] = 0.25
          batch[at + 6] = 1
        }
      }
      if (!api.device_execute(rows, 1 / 60)) throw Error('Scan rejected')
    }
    const elapsed = performance.now() - start
    assert.ok(heap === api.memory.buffer, 'Wasm heap grew during the scan')
    if (!pass) continue
    let hash = 0
    for (let row = 0; row < rows; row++) {
      if (!ports) {
        const flags = batch[row * 10 + 1]
        assert.equal(!!(flags & 8), !!((steps - 1 + row) & 1))
        hash = Math.imul(hash, 16777619) ^ flags
        continue
      }
      for (let i = 0; i < ports; i++) {
        const ticks = (pass + 1) * steps
        const toggled = row === rows - 1 && i === ports - 1
        const bit = (i + row) % 3 === 0
        const expected = counters ? ticks + (toggled ? Math.floor((ticks - 1) / 2) : bit ? ticks - 1 : 0)
          : Number(!(toggled ? (steps - 1) & 1 : bit))
        const value = images[row][ports + i]
        assert.equal(value, expected)
        hash = Math.imul(hash, 16777619) ^ value
      }
    }
    timings.push(elapsed * 1e6 / steps)
    hashes.push(hash >>> 0)
  }
  return { timings, hashes }
}

const vite = await createServer()
try {
  await lockDownForParts(vite)
  const load = name => vite.ssrLoadModule('/src/core/' + name + '.ts')
  const { instantiatePartScript, resolvePartParams } = await load('parts/partScript')
  const { compileComponents } = await load('parts/componentProgram')
  const { signalInstance } = await load('signalModule')
  for (const item of cases) {
    const { name, rows, ports, source } = item
    if (quick) item.steps = Math.ceil(item.steps / 10)
    let image = new Float64Array()
    let instructions = 0
    const setup = performance.now()
    if (source) {
      const { def, error } = instantiatePartScript('oip Probe { ' + source + ' }')
      assert.ok(def, error)
      const [logic] = compileComponents(def, resolvePartParams(def.params, {}), tag => tag)
      assert.equal(logic.inputs.length, ports)
      assert.equal(logic.outputs.length, ports)
      instructions = logic.code.length / 5
      image = new Float64Array(2 + logic.registers.length + logic.code.length)
      image[0] = logic.fields.length
      image[1] = logic.registers.length
      image.set(logic.registers, 2)
      image.set(logic.code, 2 + logic.registers.length)
    }
    const compileBindMs = performance.now() - setup
    const native = JSON.parse(execFileSync(exe, [rows, ports, item.steps, samples].map(String),
      { input: image, encoding: 'utf8', windowsHide: true }))
    const wasm = runWasm(signalInstance, item, image)
    assert.deepEqual(wasm.hashes, native.hashes, name)
    const stats = a => ({ medianUs: +(median(a) / 1e3).toFixed(3), nsPerPart: +(median(a) / rows).toFixed(2),
      rangeUs: [Math.min(...a), Math.max(...a)].map(t => +(t / 1e3).toFixed(3)) })
    console.log(JSON.stringify({ name, rows, ports, instructions, samples, steps: item.steps,
      ...(source && { compileBindMs: +compileBindMs.toFixed(2) }),
      native: stats(native.timings), wasm: stats(wasm.timings), hashes: native.hashes }))
  }
} finally {
  await vite.close()
}
