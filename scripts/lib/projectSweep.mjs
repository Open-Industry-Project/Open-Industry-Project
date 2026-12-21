// A worker owns a locked realm, part registry, physics engine and reusable PLC programs.
// Only the project snapshot, requests and plain results cross the thread boundary.
import { readFileSync, statSync } from 'node:fs'
import { availableParallelism } from 'node:os'
import { Worker } from 'node:worker_threads'
import { readProjectFolder } from './projectFolderFiles.mjs'

const defaultJobs = Math.min(4, Math.max(1, Math.floor(availableParallelism() / 2)))

// One outstanding batch per worker. The caller serializes batches and
// retains the pool while its session is open.
function lane() {
  const worker = new Worker(new URL('./projectSweepWorker.mjs', import.meta.url), { stdout: true })
  worker.stdout.pipe(process.stderr, { end: false })
  let current, failure, pending
  worker.on('error', error => {
    failure = error
    pending?.reject(error)
  })
  worker.on('exit', code => {
    failure ??= Error(`Sweep worker stopped unexpectedly (exit ${code})`)
    pending?.reject(failure)
  })
  worker.on('message', ({ results, error }) => {
    if (error) pending.reject(Error(error))
    else pending.resolve(results)
    pending = undefined
  })
  return {
    async run({ project, ...request }) {
      if (failure) throw failure
      if (pending) throw Error('Worker still running')
      const changed = project !== current
      // Until the reply arrives an error could leave either revision bound.
      current = undefined
      const results = await new Promise((resolve, reject) => {
        pending = { resolve, reject }
        worker.postMessage(changed ? { ...request, project } : request)
      })
      current = project
      return results
    },
    async close() {
      if (failure || pending) return worker.terminate()
      await new Promise(resolve => {
        worker.once('exit', resolve)
        worker.postMessage(null)
      })
    },
  }
}

/** Send a project once per worker per revision. Striding preserves order
 * when variants have different costs and avoids per-result round trips. */
export function experimentPool() {
  const lanes = []
  return {
    async run({ variants, jobs, ...options }, session) {
      const count = Math.min(jobs, variants.length)
      const chunks = Array.from({ length: count }, () => [])
      variants.forEach((variant, i) => chunks[i % count].push(variant))
      try {
        const rows = await Promise.all(chunks.map((chunk, i) => {
          const worker = lanes[i] ??= lane()
          worker.session = session
          return worker.run({ ...options, variants: chunk })
        }))
        return variants.map((_, i) => rows[i % count][Math.floor(i / count)])
      } catch (error) {
        await Promise.all(lanes.splice(0).map(l => l.close()))
        throw error
      }
    },
    // A worker retains its last revision and controller cache. Retire all
    // lanes still holding the closed session, even after a smaller sweep.
    async release(session) {
      const retired = []
      for (let i = lanes.length - 1; i >= 0; i--) {
        if (lanes[i].session === session) retired.push(...lanes.splice(i, 1))
      }
      await Promise.all(retired.map(l => l.close()))
    },
    async close() {
      await Promise.all(lanes.splice(0).map(l => l.close()))
    },
  }
}

/** Run independent variants of one project. A bad variant gives an error row. A worker failure aborts the sweep. */
export async function sweepProject({ target, variants, jobs = defaultJobs, seconds, test, cargo, trace }) {
  if (!Number.isInteger(jobs) || jobs < 1 || jobs > 8) throw Error('--jobs must be an integer from 1 to 8')
  if (!Array.isArray(variants) || !variants.length) throw Error('Expected a nonempty array of variants')
  const names = new Set()
  for (const [i, v] of variants.entries()) {
    if (typeof v?.name !== 'string' || !v.name.trim()) throw Error(`Variant ${i + 1} needs a name`)
    if (names.has(v.name)) throw Error(`Duplicate variant name "${v.name}"`)
    names.add(v.name)
  }
  if (test !== undefined && seconds !== undefined) throw Error('Use either --test or --seconds')
  if (seconds !== undefined && !(Number.isFinite(seconds) && seconds > 0)) throw Error('--seconds must be positive')
  if (cargo?.some(t => !Number.isFinite(t) || t < 0)) throw Error('--cargo takes nonnegative sample times')
  const data = statSync(target).isDirectory() ? readProjectFolder(target) : readFileSync(target)
  const pool = experimentPool()
  try {
    const results = await pool.run({ data, variants, jobs, seconds, test, cargo, trace })
    const exitCode = results.some(r => r.error) ? 3 : results.some(r => !r.ok) ? 1 : 0
    return { ok: exitCode === 0, exitCode, results }
  } finally {
    await pool.close()
  }
}
