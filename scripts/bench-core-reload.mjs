// node scripts/bench-core-reload.mjs [--stdio] [--smoke]
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { performance } from 'node:perf_hooks'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { editController, oip } from '../src/sim/fixtures/oipSorter.ts'
import { openCore } from './lib/core.mjs'

const smoke = process.argv.includes('--smoke')
const stdio = process.argv.includes('--stdio')
const zones = smoke ? 16 : 10_000
const warmup = 4
const edits = smoke ? 4 : 24
const steadySteps = smoke ? 20 : 2_000
const manifest = JSON.parse(readFileSync(new URL('../examples/oip-script/array-io/manifest.json', import.meta.url), 'utf8'))
const names = Array.from({ length: zones }, (_, i) => 'Divert[' + i + ']')
const now = () => performance.now()
const round = ms => +ms.toFixed(4)

function stats(times) {
  times.sort((a, b) => a - b)
  const n = times.length
  const median = (times[(n - 1) >> 1] + times[n >> 1]) / 2
  return { samples: n, medianMs: round(median), p95Ms: round(times[Math.ceil(n * 0.95) - 1]) }
}

// Send one request at a time through the same persistent CLI used by external clients.
function lineClient() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('./core.mjs', import.meta.url))], {
    windowsHide: true, stdio: ['pipe', 'pipe', 'inherit'],
  })
  const closed = once(child, 'close')
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]()
  return {
    async request(data) {
      child.stdin.write(JSON.stringify(data) + '\n')
      const reply = await lines.next()
      if (reply.done) throw Error('Core closed before replying to ' + data.op)
      return JSON.parse(reply.value)
    },
    async dispose() {
      child.stdin.end()
      const [code] = await closed
      assert.equal(code, 0)
    },
  }
}

async function benchmark(api) {
  async function request(op, args) {
    const reply = await api.request({ op, ...args })
    if (!reply.ok) throw Error(op + ' ' + JSON.stringify(reply.error))
    return reply.value
  }

  const info = await request('capabilities')
  assert.ok(info.backends.includes('linked'))
  const inputs = info.schema.oneOf.find(op => op.properties.op.const === 'input').properties.input.oneOf
  assert.ok(inputs.some(input => input.properties.type.const === 'reloadPackage'))
  const setup = now()
  const compiled = await request('compilePart', { manifest, behavior: oip(zones, 0) })
  assert.ok(compiled.package, JSON.stringify(compiled.diagnostics))
  const { id } = compiled.package
  const { session } = await request('open', { project: {
    name: 'Sorter', version: 9, simHz: 100, stScanMs: 10, stProgram: editController(zones),
    packages: [compiled.package],
    scene: { version: 4, parts: [
      { type: 'part', id: 'sorter', packageId: id, params: {}, position: [0, 1, 0], rotationY: 0 },
    ] },
  } })
  const { plan } = await request('plan', { session, backend: 'linked' })
  const { backend, run } = await request('start', { session, plan })
  assert.equal(backend, 'linked')
  const setupMs = round(now() - setup)
  const initial = await request('step', { session, run, steps: 1 })
  assert.equal(initial.hz, 100)
  assert.equal(initial.scans, 0)

  // The frame contains this step's device outputs. PLC inputs can still show the prior step.
  async function verify(run, latched, offset) {
    const { tags } = await request('frame', { session, run })
    const outputs = tags.sorter
    assert.equal(Object.keys(outputs).length, zones)
    for (let i = 0; i < zones; i++) assert.equal(outputs[names[i]], i === latched || i === offset, names[i])
  }

  const samples = { reload: [], firstStep: [], verify: [], editToVerified: [] }
  for (let offset = 1; offset <= warmup + edits; offset++) {
    const before = await request('step', { session, run, steps: 2 })
    await verify(run, zones - 1)

    const start = now()
    const input = { type: 'reloadPackage', pkg: { id, behavior: oip(zones, offset) } }
    await request('input', { session, run, input })
    const installed = now()
    const after = await request('step', { session, run, steps: 1, tags: ['Lane'] })
    const stepped = now()
    assert.equal(after.step, before.step + 1)
    assert.equal(after.scans, before.scans + 1)
    assert.equal(after.tags.Lane, 0)
    await verify(run, zones - 1, offset)
    const verified = now()
    if (offset > warmup) {
      samples.reload.push(installed - start)
      samples.firstStep.push(stepped - installed)
      samples.verify.push(verified - stepped)
      samples.editToVerified.push(verified - start)
    }
  }

  const { checkpoint } = await request('checkpoint', { session, run })
  const restored = await request('restore', { session, checkpoint })
  const log = await request('recording', { session, run })
  assert.equal(log.inputs.length, warmup + edits)
  for (const [i, entry] of log.inputs.entries()) {
    assert.deepEqual(entry, { step: (i + 1) * 3, input: { type: 'reloadPackage', pkg: { id, behavior: oip(zones, i + 1) } } })
  }
  const replay = await request('replay', { session, log: JSON.parse(JSON.stringify(log)) })
  const runs = [run, restored.run, replay.run]

  async function match(step) {
    const states = await request('inspect', { session, runs })
    assert.equal(states.length, runs.length)
    assert.ok(Number.isInteger(states[0].worldHash) && Number.isInteger(states[0].plcHash))
    for (const state of states) {
      assert.equal(state.step, step)
      assert.equal(state.scans, step - 1)
      assert.equal(state.worldHash, states[0].worldHash)
      assert.equal(state.plcHash, states[0].plcHash)
    }
    return { step, world: states[0].worldHash, plc: states[0].plcHash }
  }
  const boundary = await match(1 + 3 * (warmup + edits))
  for (const current of runs) {
    await verify(current, zones - 1, warmup + edits)
    await request('step', { session, run: current, steps: steadySteps })
    await verify(current, zones - 1 - Math.floor(steadySteps / 3))
  }
  const end = await match(boundary.step + steadySteps)
  const timings = Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, stats(times)]))
  return { node: process.version, transport: stdio ? 'jsonl' : 'in-process', backend, zones,
    ioPoints: 3 * zones + 2, hz: initial.hz, setupMs, warmup,
    ...timings, checkpoint: boundary, steadySteps, end }
}

const api = stdio ? lineClient() : await openCore()
try {
  console.log(JSON.stringify(await benchmark(api), null, 2))
} finally {
  await api.dispose()
}
