// Run a fixed-step project and compare the final world and controller digests.
// Compilation and warmup are outside the measured interval. Each repetition
// starts with independent bodies and controller state. Compare fingerprints
// only with the same project, host, step rate, scan period and duration.

import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { splitEqualsArgs } from './lib/cliArgs.mjs'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const args = splitEqualsArgs()
const USAGE = 'usage: npm run bench-sim -- <project.oip | project-folder> [--label <name>] [--seconds 60] [--warm 10] [--reps 3] [--hz <rate>] [--scan-ms <ms>] [--engine linked|worker] [--json]'
const valued = new Set(['--label', '--seconds', '--warm', '--reps', '--hz', '--scan-ms', '--engine'])
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? null) : null
}
const target = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]))
const num = (name, fallback) => {
  const v = flag(name)
  return v === null ? fallback : Number(v)
}
const seconds = num('--seconds', 60)
const warm = num('--warm', 10)
const reps = num('--reps', 3)
if (!target || ![seconds, warm, reps].every((n) => Number.isFinite(n) && n >= 0) || !Number.isSafeInteger(reps) || reps < 1 || seconds <= 0 ||
    (args.includes('--engine') && !['linked', 'worker'].includes(flag('--engine')))) {
  console.error(USAGE)
  process.exit(2)
}
const project = resolve(target)
if (!existsSync(project)) {
  console.error(`✗ no such project: ${target}`)
  process.exit(2)
}

const vitest = resolve(repo, 'node_modules', 'vitest', 'vitest.mjs')
const r = spawnSync(process.execPath, [vitest, 'run', '--no-fsModuleCache', '--config', resolve(repo, 'scripts/bench-sim/vitest.config.mjs'), '--reporter=dot', '--silent=false'], {
  cwd: repo,
  stdio: ['ignore', 'pipe', 'inherit'],
  encoding: 'utf8',
  env: {
    ...process.env,
    BENCH_PROJECT: project,
    BENCH_LABEL: flag('--label') ?? 'run',
    BENCH_SECONDS: String(seconds),
    BENCH_WARM: String(warm),
    BENCH_REPS: String(reps),
    BENCH_OUT: resolve(repo, '.bench-sim', 'results.jsonl'),
    ...(flag('--hz') !== null ? { BENCH_HZ: flag('--hz') } : {}),
    ...(flag('--scan-ms') !== null ? { BENCH_SCAN_MS: flag('--scan-ms') } : {}),
    ...(flag('--engine') !== null ? { BENCH_ENGINE: flag('--engine') } : {}),
    ...(args.includes('--json') ? { BENCH_JSON: '1' } : {}),
  },
})
// vitest's own chatter (the run header, the dot, the summary) is not the report: print what the spec printed
const out = r.stdout ?? ''
const chatter = /^\s*(RUN\b|stdout \||✓|·|Test Files\b|Tests\b|Start at\b|Duration\b|Transform\b|persist transforms|learn more)/
const report = out.split('\n').filter((l) => !chatter.test(l) && !/^\s*$/.test(l))
console.log(report.join('\n'))
if (r.status !== 0) {
  if (!report.length) console.error(out)
  process.exit(1)
}
