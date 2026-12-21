// Find programs outside the curated conformance suite, including negative
// examples. Read static literals without loading or running the test files.
import { deepStrictEqual, throws, ok, strictEqual } from 'node:assert'
import { readdirSync, readFileSync } from 'node:fs'
import { openPlcProbe } from '../apps/native/headless/worker-client.mjs'
import { resolve } from 'node:path'
import ts from 'typescript'
import { createServer } from './lib/cliVite.mjs'

const root = resolve(import.meta.dirname, '../src/plc')
const samples = new Map()
const scans = process.argv.includes('--scan')
const forces = process.argv.includes('--force')
const generated = process.argv.includes('--generated')
const wasmtime = process.argv.includes('--wasmtime')

function sameBytes(got, expected, label) {
  const bytes = expected ?? new Uint8Array()
  strictEqual(got.length, bytes.length, label + ' size')
  if (Buffer.compare(got, bytes) === 0) return
  const at = bytes.findIndex((v, i) => v !== got[i])
  throw Error(`${label} differs at byte ${at}: ${got[at]} vs ${bytes[at]}`)
}

function utf16(src) {
  const units = new Uint16Array(src.length)
  for (let i = 0; i < src.length; i++) units[i] = src.charCodeAt(i)
  return units
}

for (const name of generated ? [] : readdirSync(root).sort()) {
  if (!name.endsWith('.test.ts')) continue
  const file = ts.createSourceFile(name, readFileSync(resolve(root, name), 'utf8'), ts.ScriptTarget.Latest)
  function collect(node) {
    if (ts.isStringLiteralLike(node) && /\bEND_VAR\b/i.test(node.text) && !samples.has(node.text)) {
      const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1
      samples.set(node.text, `src/plc/${name}:${line}`)
    }
    ts.forEachChild(node, collect)
  }
  collect(file)
}

const server = await createServer()
let native
try {
  const { memoryTable, watchKeysOf } = await server.ssrLoadModule('/src/core/watchTable.ts')
  const { compile } = await server.ssrLoadModule('/src/plc/compile.ts')
  const { diagnostics } = await server.ssrLoadModule('/src/plc/diagnostics.ts')
  const { sourceImage, sourceIssues } = await server.ssrLoadModule('/src/plc/sourceProgram.ts')
  const { installCompiler } = await server.ssrLoadModule('/src/plc/rustCompiler.ts')
  const { compilerFrom } = await server.ssrLoadModule('/src/plc/compilerHost.ts')
  const { LocalPlcLink } = await server.ssrLoadModule('/src/plc/link/plcLink.ts')
  const { TaskScheduler } = await server.ssrLoadModule('/src/plc/scanEngine.ts')
  const { wasmCompiler, wasmHost } = await server.ssrLoadModule('/src/plc/rustCompilerWasm.ts')
  const host = wasmHost()
  const backend = compilerFrom(host)
  const answers = new Map()
  const writes = new Map()
  if (generated) {
    const { randomWrites, seeded } = await server.ssrLoadModule('/src/plc/scanEngineOracle.ts')
    const { generateProgram } = await server.ssrLoadModule('/src/plc/fuzz/stFuzzGen.ts')
    const { generateRefProgram } = await server.ssrLoadModule('/src/plc/fuzz/stExprRef.ts')
    for (let seed = 1; seed <= 500; seed++) {
      const expression = generateRefProgram(seed)
      answers.set(expression.src, expression.expect)
      samples.set(expression.src, `expression seed ${seed}`)
      const { src } = generateProgram(seed)
      samples.set(src, `structured seed ${seed}`)
      if (seed % 2) writes.set(src, randomWrites(seeded(seed), 3))
    }
  }
  if (wasmtime || process.argv.includes('--native')) native = openPlcProbe()

  function driver(program) {
    const link = new LocalPlcLink(program)
    const clock = new TaskScheduler({
      tasks: link.tasks,
      tick: dt => link.step({}, dt),
      tickTask: (i, dt, release) => link.stepTask(i, {}, dt, undefined, undefined, release),
      taskRan: i => link.taskRan(i),
    }, { periodSec: .01, maxCatchUp: 64 })
    return {
      link,
      advance() {
        try {
          clock.advance(.01)
        } catch (error) {
          if (!error.fault && !error.pos) throw error
          return { name: error.name, reason: error.fault?.name ?? error.message, pos: error.pos }
        }
      },
    }
  }
  // Compare every arena byte and every declared field. For a large range,
  // check Watch lookups at both ends of every column without constructing
  // one JavaScript property per element, even for a million-cell program.
  function containsArray(shape) {
    return !!shape.dims || !!shape.fields?.some(f => containsArray(f.shape))
  }
  function edgeNames(keys, name, shape, side) {
    if (shape.dims) {
      const index = shape.dims.map(d => d[side]).join(',')
      edgeNames(keys, name + '[' + index + ']', shape.elem, side)
    } else if (shape.fields) {
      for (const field of shape.fields) edgeNames(keys, name + '.' + field.name, field.shape, side)
    } else keys.add(name)
  }
  function checkLayout(controller, reference) {
    const actual = controller.watchPlan?.()
    const expected = reference.watchPlan?.()
    deepStrictEqual(actual?.layout, expected?.layout, 'Watch layout differs')
    const ranges = actual?.layout.ranges?.filter(r => containsArray(r.shape))
    if (!ranges?.length) {
      deepStrictEqual(controller.memoryTypes, reference.memoryTypes, 'Memory types differ')
      return
    }
    const keys = new Set()
    for (const { key, shape } of ranges) {
      edgeNames(keys, key, shape, 'lo')
      edgeNames(keys, key, shape, 'hi')
    }
    for (const key of actual.layout.keys) keys.add(key)
    return [...keys]
  }
  function checkState(controller, reference, compact) {
    const arena = controller.captureArena()
    sameBytes(arena, reference.captureArena(), 'Fresh and incremental memory')
    deepStrictEqual(controller.watch, reference.watch, 'Watch values differ')
    let keys = compact
    if (!keys) {
      deepStrictEqual(controller.deepMemory, reference.deepMemory)
      const memory = reference.memory
      deepStrictEqual(controller.memory, memory, 'Memory values differ')
      keys = Object.keys(memory)
    }
    const actual = controller.watchPlan?.()
    if (actual) {
      const expected = reference.watchPlan()
      const table = memoryTable(actual.layout, actual.memory)
      const baseline = memoryTable(expected.layout, expected.memory)
      deepStrictEqual(watchKeysOf(table), watchKeysOf(baseline), 'Watch key order differs')
      for (const name of keys) {
        if (compact) ok(name in table, 'Missing Watch entry ' + name)
        deepStrictEqual(table[name], baseline[name], `Watch table differs at ${name}`)
      }
    }
    return arena
  }

  let direct = 0, rejected = 0, diagnosed = 0, scanned = 0, forced = 0, errors = 0
  let nativeSteps = 0, checkedAnswers = 0
  for (const [source, location] of samples) {
    // Keep one compiler warm for edits and compare with a clean build that
    // cannot reuse any earlier block, token range, layout or diagnostic.
    const reset = installCompiler(wasmCompiler())
    let reference, failure, freshImage, freshIssues
    try {
      freshImage = sourceImage(source)
      if (freshImage) reference = compile(source)
      else {
        freshIssues = diagnostics(source, Infinity)
        try { compile(source) } catch (error) { failure = error }
        ok(failure, 'A rejected build must report a compile error')
      }
    } catch (error) {
      console.error(location, error.message)
      errors++
      continue
    } finally { reset() }
    const restore = installCompiler(backend)
    try {
      const image = sourceImage(source)
      if (native) {
        const built = await native.request('build', { source })
        sameBytes(built.bytes, image, 'Native and Wasm images')
        if (!image) deepStrictEqual(built.issues, [...host.issues(utf16(source))], 'Native and Wasm diagnostics differ')
      }
      strictEqual(!!reference, !!image, 'Fresh and incremental builds disagree')
      if (!image) {
        const issues = sourceIssues(source) ?? []
        deepStrictEqual(issues, freshIssues, 'Fresh and incremental diagnostics differ')
        throws(() => compile(source), { name: failure.name, message: failure.message })
        if (issues.length) {
          strictEqual(issues[0].message, failure.message)
          if (failure.name === 'TypedUnsupported') strictEqual(issues[0].unsupported, failure.what)
          else deepStrictEqual(issues[0].pos, failure.pos)
          diagnosed++
        }
        rejected++
        if (process.argv.includes('--list-diagnostics')) console.log(location, failure.message.replace(/\s+/g, ' '))
        if (generated) throw Error('Rejected generated sample: ' + failure.message)
        continue
      }
      // STC5 records two incremental reuse counters at offsets 16 and 20.
      sameBytes(image.subarray(0, 16), freshImage.subarray(0, 16), 'Image header')
      sameBytes(image.subarray(24), freshImage.subarray(24), 'Fresh and incremental images')
      direct++
      const controller = compile(source)
      for (const key of ['inputs', 'outputs', 'bindable', 'unwirable']) {
        deepStrictEqual(controller[key], reference[key], `${key} differs`)
      }
      const compact = checkLayout(controller, reference)
      const initial = checkState(controller, reference, compact)
      // The same watchdog bounds negative fixtures in both scan hosts.
      if (scans || forces || wasmtime) {
        const hot = driver(controller), cold = driver(reference)
        if (wasmtime) {
          const open = await native.request('open', { source, watchSize: initial.length })
          sameBytes(open.bytes, initial, 'Initial native and Wasm memory')
        }
        let stopped = false
        const between = writes.get(source)
        let pending
        async function scan(index, held) {
          if (pending) {
            hot.link.write(pending)
            cold.link.write(pending)
          }
          if (held) {
            hot.link.setForces(held)
            cold.link.setForces(held)
          }
          const fault = cold.advance()
          deepStrictEqual(hot.advance(), fault, 'Scan fault differs')
          const arena = checkState(controller, reference, compact)
          if (wasmtime) {
            const result = await native.request('scan', { writes: pending, forces: held })
            strictEqual(!!result.fault, !!fault, `Step ${index} native fault: ${result.fault}, Wasm: ${fault?.reason}`)
            if (fault?.pos) ok(result.fault.includes(`line ${fault.pos.line}, column ${fault.pos.col}`), result.fault)
            sameBytes(result.bytes, arena, 'Step ' + index + ' native and Wasm memory')
            nativeSteps++
          }
          pending = undefined
          return !!fault
        }
        const count = generated ? 8 : 4
        for (let i = 0; i < count; i++) {
          stopped = await scan(i + 1)
          if (i === 0 && answers.has(source)) {
            ok(!stopped, 'Unexpected fault evaluating an expression')
            const memory = reference.memory
            for (const [key, expected] of Object.entries(answers.get(source))) {
              const got = memory[key]
              ok(got === expected || Object.is(got, expected), `${key}: expected ${expected}, got ${got}`)
              checkedAnswers++
            }
          }
          if (stopped) break
          if (between) {
            const memory = reference.memory
            const keys = Object.keys(memory).filter(k => !k.startsWith('gix') && reference.varInfo(k)?.constant === false)
            pending = between(i, keys, memory)
          }
        }
        scanned++
        if (forces && !stopped) {
          const plan = compact && controller.watchPlan()
          const memory = plan ? memoryTable(plan.layout, plan.memory) : controller.deepMemory
          const key = (compact ?? Object.keys(memory)).find(k => (typeof memory[k] === 'boolean' || Number.isFinite(memory[k])) && controller.varInfo(k)?.constant === false)
          const held = key && { [key]: memory[key] }
          if (held && controller.hold(held).size) {
            if (native) sameBytes((await native.request('held', { source })).bytes,
              host.held(utf16(source), 0, 1, 2), 'Native and Wasm force modules')
            ok(reference.hold(held).size, 'Unexpected force target ' + key)
            await scan(count + 1, held)
            forced++
          }
        }
      }
    } catch (error) {
      console.error(location, error.message)
      errors++
    } finally {
      restore()
    }
  }
  console.log({ [generated ? 'generated' : 'literals']: samples.size, direct, rejected, diagnosed, scanned, forced,
    checkedAnswers, nativeSteps, errors })
  if (scans || forces || wasmtime) strictEqual(scanned, direct, 'An accepted program was never scanned')
  if (wasmtime) ok(nativeSteps, 'No native controller executed')
  if (errors || (process.argv.includes('--require-rust') && diagnosed !== rejected)) process.exitCode = 1
  await native?.finish()
} finally {
  native?.close()
  await server.close()
}
