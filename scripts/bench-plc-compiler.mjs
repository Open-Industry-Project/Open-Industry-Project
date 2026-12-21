// Paired edits on Rust's compiled image, with host-local timers. Reverse
// target order in the second round and warm each session independently.
import assert from 'node:assert/strict'
import { openPlcProbe } from '../apps/native/headless/worker-client.mjs'
import { begin, end } from '../e2e/_load.mjs'
import { createServer } from './lib/cliVite.mjs'

const flag = name => process.argv.includes('--' + name)
const compare = flag('targets') || flag('wasmtime')
const native = compare || flag('native')
const modes = [...(compare || !native ? ['Wasm'] : []), ...(native ? ['Windows'] : [])]
const organizer = flag('organizer')
if (organizer && (native || flag('image') || flag('blocks'))) throw Error('Use --organizer with optional --large and --shift')

const vite = await createServer()
let probe
try {
  const load = path => vite.ssrLoadModule('/src/' + path + '.ts')
  const { DEMO_PROGRAM, DEMO_CONTROLLER } = await load('editor/demo/demoScenes')
  const { checkOfAsk } = await load('editor/program/programWorkerAsk')
  const { controllerFor, controllerSource } = await load('plc/controller')
  const { installCompiler } = await load('plc/rustCompiler')
  const { wasmCompiler } = await load('plc/rustCompilerWasm')
  const { PlcHost } = await load('sim/plcHost')
  const { SignalImage } = await load('core/signalImage')
  installCompiler(wasmCompiler())
  if (native) probe = openPlcProbe()

  // Changing one constant in a block changes its code without changing the
  // caller, any sibling, or the layout of the instance that holds its state.
  function line(blocks) {
    const names = Array.from({ length: blocks }, (_, i) => 'Station' + i)
    const definitions = names.map((name, i) => [
      'FUNCTION_BLOCK ' + name, 'VAR_OUTPUT count : DINT; END_VAR',
      ...Array.from({ length: 45 }, (_, k) => 'count := count + ' +
        (i === Math.floor(blocks / 2) && k === 22 ? 'EDIT' : 100 + i + k) + ';'),
      'END_FUNCTION_BLOCK',
    ].join('\n'))
    const source = [...definitions, 'VAR', ...names.map(name => 'f' + name + ' : ' + name + ';'),
      'END_VAR', ...names.map(name => 'f' + name + '();')].join('\n')
    return n => source.replace('EDIT', String(process.argv.includes('--shift') && n % 2 ? n + 1000 : n))
  }

  const rows = []
  const duration = (a, q) => a.slice().sort((x, y) => x - y)[Math.ceil(q * a.length) - 1].toFixed(2)
  const programs = [
    ['Palletizer', n => DEMO_PROGRAM.replace('T#600ms', 'T#' + n + 'ms'), DEMO_CONTROLLER],
  ]
  programs.push(['20 blocks', line(20), null], ['200 blocks', line(200), null],
    ['10k I/O', n => `VAR_INPUT InBank : ARRAY[0..9999] OF DINT; END_VAR
VAR_OUTPUT OutBank : ARRAY[0..9999] OF DINT; END_VAR
OutBank := InBank;
OutBank[9999] := OutBank[9999] + ${n};`, null])
  if (flag('large')) programs.push(['1000 blocks', line(1000), null])
  for (const [name, edit, controller] of programs) {
    const conditions = begin()
    const materialize = source => controllerSource(source, controllerFor(source, controller, 10))
    const results = new Map()
    const revisions = Array.from({ length: 28 }, (_, i) => edit(610 + i))
    assert.equal(new Set(revisions).size, revisions.length)
    if (organizer) {
      const { parseDocument, documentReader } = await load('plc/document')
      const readers = [parseDocument, documentReader()]
      const times = [[], []]
      for (const [i, source] of revisions.entries()) {
        const documents = []
        for (const j of i % 2 ? [0, 1] : [1, 0]) {
          const start = performance.now()
          documents[j] = readers[j](source)
          if (i >= 8) times[j].push(performance.now() - start)
        }
        assert.deepEqual(documents[0], documents[1])
      }
      rows.push({ name, lines: revisions[0].split('\n').length, cpu: end(conditions).cpuPct,
        'full p50': duration(times[0], .5), 'full p95': duration(times[0], .95),
        'incremental p50': duration(times[1], .5), 'incremental p95': duration(times[1], .95) })
      continue
    }
    const signals = new SignalImage([])
    const port = { stepCount: 1, behaviorSignals: () => signals, setBehaviorInputTags() {} }
    for (let round = 0; round < 2; round++) {
      const edits = revisions.slice(round * 14, (round + 1) * 14)
      const downloads = edits.map(materialize)
      const images = []
      for (const mode of round ? [...modes].reverse() : modes) {
        const windows = mode === 'Windows'
        const compiler = windows ? null : wasmCompiler()
        const result = results.get(mode) ?? { build: [], fresh: [], check: [], apply: [], size: 0 }
        results.set(mode, result)
        for (const [i, source] of downloads.entries()) {
          const build = async fresh => {
            if (windows) return probe.request('build', { source, fresh, reset: i === 0 && !fresh })
            const instance = fresh ? wasmCompiler() : compiler
            const start = performance.now()
            const bytes = instance.build(source)
            return { bytes, ms: performance.now() - start }
          }
          const image = await build(false)
          assert.ok(image.bytes?.length, 'Expected a Rust image for ' + name)
          if (images[i]) assert.equal(Buffer.compare(images[i], image.bytes), 0, 'Native and Wasm images differ')
          else images[i] = image.bytes
          if (i >= 4) {
            result.size = image.bytes.length
            result.build.push(image.ms)
          }
          if (flag('blocks')) {
            const fresh = await build(true)
            assert.equal(Buffer.compare(fresh.bytes.subarray(24), image.bytes.subarray(24)), 0, 'Fresh and incremental builds differ')
            if (i >= 4) result.fresh.push(fresh.ms)
          }
        }
        if (flag('image')) continue
        const initial = materialize(edit(609))
        if (windows) {
          await probe.request('open', { source: initial })
          const first = await probe.request('scan')
          assert.ifError(first.fault)
          let scans = first.scans
          for (const [i, source] of downloads.entries()) {
            const reply = await probe.request('apply', { source })
            assert.ifError(reply.fault)
            assert.ok(reply.scans > scans, 'Expected a native release after Apply')
            scans = reply.scans
            if (i >= 4) result.apply.push(reply.ms)
          }
        } else {
          // Editor checks and simulation compilation have separate caches.
          installCompiler(wasmCompiler())
          for (const [i, source] of edits.entries()) {
            const start = performance.now()
            const problems = checkOfAsk({ source, controller, scanMs: 10 })
            const elapsed = performance.now() - start
            assert.deepEqual(problems.source.filter(p => p.severity !== 'warning'), [])
            assert.deepEqual(problems.controller, [])
            if (i >= 4) result.check.push(elapsed)
          }
          installCompiler(wasmCompiler())
          const live = new PlcHost(initial, .01)
          live.interleave(port, .01)
          for (const [i, source] of downloads.entries()) {
            const scans = live.perf.scans
            const start = performance.now()
            const apply = live.prepareChange(source)
            assert.ok(apply?.(), 'Expected a compatible change')
            live.interleave(port, .01)
            const elapsed = performance.now() - start
            assert.ok(live.perf.scans > scans, 'Expected a browser release after Apply')
            if (i >= 4) result.apply.push(elapsed)
          }
        }
      }
    }
    console.log(name, end(conditions))
    for (const [mode, data] of results) {
      const row = { name, lines: revisions[0].split('\n').length, mode, bytes: data.size }
      for (const metric of ['fresh', 'build', 'check', 'apply']) if (data[metric].length) {
        row[metric + ' p50'] = duration(data[metric], .5)
        row[metric + ' p95'] = duration(data[metric], .95)
      }
      rows.push(row)
    }
  }
  if (organizer) console.log('Organizer document index in milliseconds, excluding rendering and worker requests.')
  else console.log('Milliseconds inside each host. Build emits STC5. Check includes editor diagnostics. Apply includes the next step.')
  console.table(rows)
  await probe?.finish()
} finally {
  probe?.close()
  await vite.close()
}
