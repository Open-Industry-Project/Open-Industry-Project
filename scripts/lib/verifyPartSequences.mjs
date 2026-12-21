// Windows opens the archived placement. Wasm receives the editor's document.
// Compare every part field, including observations without an assertion.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'

export async function verifyPartSequences(vite, exe, target) {
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { buildPackage } = await load('sim/buildPackage')
  const { compileComponentSequence, runComponentTrial } = await load('sim/componentTrial')
  const { webComponentSequence } = await load('sim/webProject')
  const examples = readdirSync('examples/oip-script', { withFileTypes: true })
    .filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
  assert.ok(examples.length)
  const dir = resolve(target, 'component-sequences')
  mkdirSync(dir, { recursive: true })
  async function compare(name, { project, intervals }) {
    const wasm = await webComponentSequence(project, intervals)
    assert.ok(wasm, 'Expected linked component sequence for ' + name)
    const path = resolve(dir, name + '.oip')
    const schedule = resolve(dir, name + '.json')
    writeFileSync(path, await projectToOipBytes(project))
    writeFileSync(schedule, JSON.stringify(intervals))
    const native = JSON.parse(execFileSync(exe, ['--project', path, '--sample-part', schedule],
      { encoding: 'utf8', windowsHide: true, maxBuffer: 64 << 20, timeout: 120000 }))
    assert.deepEqual(native, wasm, 'Different component readings for ' + name)
    return native.samples
  }

  let checkpoints = 0, fields = 0
  for (const name of examples) {
    const read = file => readFileSync(resolve('examples/oip-script', name, file), 'utf8')
    const pkg = buildPackage(JSON.parse(read('manifest.json')), read('behavior.oips'))
    const { request } = compileComponentSequence(pkg, JSON.parse(read('sequence.json')))
    const samples = await compare(name, request)
    checkpoints += samples.length
    for (const sample of samples) fields += Object.keys(sample).length
  }
  console.log('PASS native and Wasm part sequences', { examples: examples.length, checkpoints, fields })

  const { default: initContacts } = await load('sim/contactModule')
  const contacts = await initContacts()
  const manifest = JSON.parse(readFileSync('examples/oip-script/array-io/manifest.json', 'utf8'))
  const widths = [1, 3, 4, 8, 9, 257, 10001]
  let checks = 0
  for (const width of widths) {
    const { source, sequence } = routedBank(width)
    const name = 'routing-' + width
    const pkg = buildPackage({ ...manifest, id: 'test.' + name, name }, source)
    const { request } = compileComponentSequence(pkg, sequence, 'summary')
    const samples = await compare(name, request)
    assert.equal(samples.length, sequence.length)
    for (const [index, { expect }] of sequence.entries()) {
      assert.deepEqual(samples[index], expect, name + ' at interval ' + (index + 1))
    }
    const trial = runComponentTrial(contacts, pkg, sequence, 'summary')
    assert.deepEqual(trial.failures, [])
    assert.equal(trial.checks, 5 * width * sequence.length)
    checks += trial.checks
  }
  console.log('PASS native, Wasm and script worker indexed writes and feedback', { widths, checks })
}

// Use the old scores for every right hand side. Duplicated destinations
// keep the last assignment, other scores survive and unwritten outputs clear.
function routedBank(n) {
  const source = `oip Routing {
    record Meter { score: number, seen: bool }
    input enabled: [bool; ${n}] = "Req";
    input words: [int; ${n}] = "Delta";
    input levels: [real; ${n}] = "Level";
    input routes: [real; ${n}] = "Route";
    output total: [dint; ${n}] = "Total";
    output hit: [bool; ${n}] = "Hit";
    output mark: [bool; ${n}] = "Mark";
    output readings: [real; ${n}] = "Read";
    output points: [dint; ${n}] = "Points";
    state bank: [Meter; ${n}] = [Meter(0, false); ${n}];
    for i in 0..len(bank) {
      next bank[routes[i]].score = bank[i].score + words[i];
      next bank[i].seen = enabled[i];
      write total[i] = previous(total)[i] + bank[i].score;
      write hit[i] = driven(enabled)[i] && !bank[i].seen;
      write readings[routes[i]] = levels[i];
      write points[i] = bank[routes[i]].score;
    }
    for j in 0..len(bank) { write mark[j] = !bank[j].seen; }
  }`
  let seed = 0x4837fa03
  function pick(count) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return (seed >>> 5) % count
  }
  const cells = Array.from({ length: n }, (_, i) => i)
  let scores = new Int32Array(n)
  const totals = new Int32Array(n)
  const sequence = Array.from({ length: 7 }, (_, t) => {
    const routes = cells.map(i => {
      if (t === 0) return n - i - 1
      if (t === 1) return 0
      if (t === 2) return -1
      return [-1, n, 1.25, n - 1, 0][pick(9)] ?? pick(n)
    })
    const inputs = {}, expect = {}
    for (const i of t % 2 ? cells.toReversed() : cells) {
      inputs[`Route[${i}]`] = routes[i]
      if (pick(4)) inputs[`Req[${i}]`] = pick(3) !== 0
      inputs[`Delta[${i}]`] = pick(2001) - 1000
      inputs[`Level[${i}]`] = (pick(4097) - 2048) / 8
    }
    const steps = 1 + t % 3
    const levels = new Float64Array(n)
    for (let step = 0; step < steps; step++) {
      const old = scores
      scores = old.slice()
      for (const i of cells) {
        const j = routes[i]
        if (!Number.isInteger(j) || j < 0 || j >= n) continue
        scores[j] = old[i] + inputs[`Delta[${i}]`]
        levels[j] = inputs[`Level[${i}]`]
      }
      for (const i of cells) totals[i] += scores[i]
    }
    for (const i of cells) {
      const request = inputs[`Req[${i}]`]
      expect[`tags.Hit[${i}]`] = request === false
      expect[`tags.Mark[${i}]`] = !request
      expect[`tags.Total[${i}]`] = totals[i]
      expect[`tags.Read[${i}]`] = levels[i]
      expect[`tags.Points[${i}]`] = scores[routes[i]] ?? 0
    }
    return { inputs, steps, expect }
  })
  return { source, sequence }
}
