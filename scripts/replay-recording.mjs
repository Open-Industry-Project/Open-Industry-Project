// Replay a run saved with "Include replay data" (run.oiprec) and check it against its recorded checkpoints, or read
// its exact state at chosen times (src/sim/stateAt.ts), without the editor. Prints one JSON object.
//
//   npm run replay-recording -- run.oiprec                       verify: `verified`, `checked`, the first mismatch
//   npm run replay-recording -- run.oiprec --at 14.8,14.825      the state at those times (all of it)
//     [--include plc,cargo,parts,interventions] [--variables T1.ET,Count] [--match text] [--cargo 3,7]
//     [--parts id,id] [--window 5]
//
// Exit 0 when the replay matched the recording, 1 when it did not or could not run, 2 on bad arguments. A file saved
// on another build may not replay the same: `sameBuild: false` says so. The replay runs locked down, like the sim
// worker, since the file carries part code (scripts/replay-recording/).
/* global process, console */
import { spawnSync, execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const USAGE = 'usage: npm run replay-recording -- <run.oiprec> [--at t1,t2] [--include plc,cargo,parts,interventions] [--variables a,b] [--match text] [--cargo 1,2] [--parts id,id] [--window seconds]'
const PARTS = ['plc', 'cargo', 'parts', 'interventions']
const args = process.argv.slice(2)
const valued = new Set(['--at', '--include', '--variables', '--match', '--cargo', '--parts', '--window'])
const flag = (name) => {
  const i = args.indexOf(name)
  return i >= 0 ? (args[i + 1] ?? null) : null
}
const listOf = (name) => flag(name)?.split(',').map((s) => s.trim()).filter(Boolean)
const fail = (message) => {
  console.error(message)
  process.exit(2)
}

const target = args.find((a, i) => !a.startsWith('--') && !valued.has(args[i - 1]))
if (!target) fail(USAGE)
const unknown = args.filter((a) => a.startsWith('--') && !valued.has(a))
if (unknown.length) fail(`unknown option ${unknown[0]}\n${USAGE}`)
const file = resolve(target)
if (!existsSync(file)) fail(`no such file: ${target}`)
if (statSync(file).size > 512 * 1024 * 1024) fail('the recording is larger than 512 MiB')

let probe = null
const at = listOf('--at')
if (at) {
  const times = at.map(Number)
  if (!times.length || times.length > 20 || times.some((t) => !Number.isFinite(t))) fail('--at takes 1 to 20 times in seconds')
  const include = listOf('--include') ?? PARTS
  if (include.some((k) => !PARTS.includes(k))) fail(`--include takes ${PARTS.join(', ')}`)
  const numbers = (name) => listOf(name)?.map(Number)
  const cargo = numbers('--cargo')
  if (cargo?.some((n) => !Number.isSafeInteger(n))) fail('--cargo takes cargo ids')
  const window = flag('--window') === null ? undefined : Number(flag('--window'))
  if (window !== undefined && !(window >= 0)) fail('--window takes seconds')
  probe = {
    times,
    include: Object.fromEntries(include.map((k) => [k, true])),
    ...(listOf('--variables') ? { variables: listOf('--variables') } : {}),
    ...(flag('--match') ? { match: flag('--match') } : {}),
    ...(cargo ? { cargo } : {}),
    ...(listOf('--parts') ? { parts: listOf('--parts') } : {}),
    ...(window !== undefined ? { window } : {}),
  }
}

// this checkout's build id, as vite.config.ts stamps the app
function buildId() {
  try {
    const sha = execFileSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()
    const dirty = execFileSync('git', ['status', '--porcelain'], { cwd: repo, encoding: 'utf8' }).trim().length > 0
    return dirty ? sha + '+dirty' : sha
  } catch {
    return 'unknown'
  }
}

const dir = mkdtempSync(join(tmpdir(), 'oip-replay-'))
const out = join(dir, 'answer.json')
try {
  const vitest = resolve(repo, 'node_modules', 'vitest', 'vitest.mjs')
  const r = spawnSync(process.execPath, [vitest, 'run', '--config', resolve(repo, 'scripts/replay-recording/vitest.config.mjs'), '--reporter=dot'], {
    cwd: repo,
    stdio: ['ignore', 'pipe', 'pipe'],
    encoding: 'utf8',
    env: { ...process.env, REPLAY_FILE: file, REPLAY_OUT: out, REPLAY_BUILD: buildId(), ...(probe ? { REPLAY_PROBE: JSON.stringify(probe) } : {}) },
  })
  if (!existsSync(out)) {
    console.error(r.stdout + r.stderr)
    process.exit(1)
  }
  const answer = JSON.parse(readFileSync(out, 'utf8'))
  const matched = !answer.error && (probe ? answer.divergedBy === undefined : answer.verified === true)
  if (!matched && answer.sameBuild === false) answer.note = 'the file was saved on another build, which can change the run: replay it on the build it names'
  console.log(JSON.stringify(answer, null, 2))
  process.exit(matched ? 0 : 1)
} finally {
  rmSync(dir, { recursive: true, force: true })
}
