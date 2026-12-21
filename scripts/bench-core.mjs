// node --expose-gc scripts/bench-core.mjs
// All timings include API dispatch. Forced collections are outside the timed sections.
import { fileURLToPath } from 'node:url'
import { performance } from 'node:perf_hooks'
import { openCore } from './lib/core.mjs'

const now = () => performance.now()
const round = n => Math.round(n * 100) / 100
function median(values) {
  const sorted = values.toSorted((a, b) => a - b)
  return round((sorted[Math.floor((sorted.length - 1) / 2)] + sorted[Math.floor(sorted.length / 2)]) / 2)
}

function memory() {
  globalThis.gc?.()
  const { heapUsed, external, rss } = process.memoryUsage()
  const mib = bytes => round(bytes / 2 ** 20)
  return { heapMiB: mib(heapUsed), externalMiB: mib(external), rssMiB: mib(rss) }
}

async function value(promised) {
  const reply = await promised
  if (!reply.ok) throw Error(reply.error.code + ' ' + reply.error.message)
  return reply.value
}

function fingerprint(row) {
  if (row.error || row.ok === false) throw Error(row.error ?? JSON.stringify(row.checks))
  if (!Number.isInteger(row.worldHash) || !Number.isInteger(row.plcHash)) throw Error('Expected both state hashes')
  return [row.worldHash, row.plcHash].join('/')
}

function unique(values) {
  if (new Set(values).size !== 1) throw Error('State hashes diverged: ' + values.join(', '))
  return values[0]
}

async function belts(request) {
  const { session } = await request('open')
  const edits = Array.from({ length: 800 }, (_, i) => ({
    op: 'add', id: 'belt' + i, packageId: 'oip.belt-conveyor', position: [3 * i, 1, 0],
  }))
  const before = memory()
  const start = now()
  const { draft } = await request('begin', { session })
  await request('edit', { session, draft, edits })
  await request('commit', { session, draft })
  const createMs = round(now() - start)
  const samples = []
  for (let i = 0; i < 25; i++) {
    const t = now()
    const args = { session, ...await request('begin', { session }) }
    await request('edit', { ...args, edits: [{ op: 'update', id: 'belt' + i, params: { speed: 1.5 } }] })
    await request('commit', args)
    if (i >= 5) samples.push(now() - t)
  }
  const stats = await request('stats', { session })
  const after = memory()
  await request('close', { session })
  return { createMs, editThroughCommitMedianMs: median(samples), samples: samples.length, stats, before, after }
}

async function setup(request, session) {
  const timings = []
  const hashes = []
  for (let i = 0; i < 6; i++) {
    const t = now()
    const { run } = await request('start', { session })
    timings.push(now() - t)
    hashes.push(fingerprint(await request('step', { session, run, steps: 120 })))
    await request('release', { session, handle: run })
  }
  return { firstMs: round(timings[0]), repeatedMedianMs: median(timings.slice(1)), hashAt120: unique(hashes) }
}

// A long-lived host must not retain a world or a fresh PLC for each trial.
async function sustained(request, session, jobs) {
  const variants = Array.from({ length: 100 }, (_, i) => ({ name: 'trial-' + i }))
  const hashes = []
  let elapsed = 0
  const heapMiB = []
  for (let i = 0; i <= 10; i++) {
    const start = now()
    const { results } = await request('sweep', { session, jobs, variants, seconds: 2 })
    if (i) elapsed += now() - start
    if (results.length !== variants.length) throw Error('Missing experiment results')
    hashes.push(unique(results.map(fingerprint)))
    heapMiB.push(memory().heapMiB)
  }
  return { trials: 1000, elapsedMs: round(elapsed), trialsPerSecond: round(1_000_000 / elapsed), hash: unique(hashes), heapMiB }
}

async function verifyEdits(request, session, project) {
  const times = []
  const hashes = []
  for (let i = 0; i < 6; i++) {
    // Each revision changes source without changing the two-second timer.
    const changed = project.stProgram.replace('PT := T#2s', 'PT := T#2000ms')
    if (changed === project.stProgram) throw Error('Jam timer not found')
    const source = changed + '\n(* trial ' + i + ' *)'
    const t = now()
    const { draft } = await request('begin', { session })
    await request('edit', { session, draft, edits: [{ op: 'program', source }] })
    const trial = await request('sweep', { session, draft, test: project.tests[0], variants: [{ name: 'edited' }] })
    times.push(now() - t)
    hashes.push(fingerprint(trial.results[0]))
    await request('rollback', { session, draft })
  }
  return { firstMs: round(times[0]), repeatedMedianMs: median(times.slice(1)), hash: unique(hashes) }
}

async function benchmark(api, request, folder, jobs) {
  const path = fileURLToPath(new URL('../examples/projects/' + folder, import.meta.url))
  const t = now()
  const { session } = await value(api.openPath(path))
  const openMs = round(now() - t)
  const project = await request('project', { session })
  const test = project.tests[0]
  const variants = Array.from({ length: 12 }, (_, i) => ({ name: 'baseline-' + i }))
  const timings = []
  const hashes = []
  const before = memory()
  for (let i = 0; i < 4; i++) {
    const start = now()
    const { results } = await request('sweep', { session, jobs, test, variants })
    timings.push(now() - start)
    if (results.length !== variants.length) throw Error('Missing experiment results')
    hashes.push(...results.map(fingerprint))
  }
  const warmMs = median(timings.slice(1))
  const sweep = { batches: timings.length, variants: variants.length, firstMs: round(timings[0]),
    repeatedMedianMs: warmMs, trialsPerSecond: round(1000 * variants.length / warmMs), hash: unique(hashes) }
  const starts = await setup(request, session)
  const edits = folder === 'jam-detect' ? await verifyEdits(request, session, project) : undefined
  if (edits) unique([edits.hash, sweep.hash])
  const repeated = folder === 'jam-detect' ? await sustained(request, session, jobs) : undefined
  const stats = await request('stats', { session })
  const after = memory()
  await request('close', { session })
  return { project: project.name, test: test.name, openMs, sweep, starts, edits, repeated, stats, before, after }
}

const jobs = Number(process.argv[2] ?? 1)
if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw Error('Usage: node --expose-gc scripts/bench-core.mjs [jobs 1..8]')
const start = now()
const api = await openCore()
const request = (op, args) => value(api.request({ op, ...args }))
try {
  const hostMs = round(now() - start)
  const projects = []
  for (const folder of ['jam-detect', 'gantry-motion']) projects.push(await benchmark(api, request, folder, jobs))
  const beltLine = await belts(request)
  console.log(JSON.stringify({ node: process.version, gc: !!globalThis.gc, jobs, hostMs, projects, beltLine }, null, 2))
} finally {
  await api.dispose()
}
