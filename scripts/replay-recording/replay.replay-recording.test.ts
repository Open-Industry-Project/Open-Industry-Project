// The replay behind scripts/replay-recording.mjs: the saved run's input log, replayed on the single-thread Jolt build
// (the threaded one gives the same run bit for bit, e2e/mt-determinism.mjs). The answer goes to REPLAY_OUT as JSON.
import { readFileSync, writeFileSync } from 'node:fs'
import initJolt from 'jolt-physics/wasm'
import { it } from 'vitest'
import { replayResult } from '../../src/sim/retest'
import type { RunLog } from '../../src/sim/runLog'
import { stateAt, type StateProbe } from '../../src/sim/stateAt'
import type { JoltModule } from '../../src/sim/world'

it('replays a saved run', async () => {
  const env = process.env
  const out = env.REPLAY_OUT!
  const answer = (value: unknown) => writeFileSync(out, JSON.stringify(value))
  const file = readFileSync(env.REPLAY_FILE!)
  const end = file.indexOf(10)
  if (end < 0) return answer({ error: 'not a recording: no header line' })
  const header = JSON.parse(file.toString('utf8', 0, end)) as { format?: string; replay?: { build: string; log: RunLog } }
  if (header.format !== 'oip-recording') return answer({ error: 'not a recording' })
  if (!header.replay) return answer({ error: 'this recording was saved without replay data: save it again with Include replay data' })
  const { build, log } = header.replay
  const current = env.REPLAY_BUILD ?? 'unknown'
  const builds = { recordedOn: build, replayedOn: current, ...(build !== current ? { sameBuild: false } : {}) }
  const jolt = (await initJolt()) as unknown as JoltModule
  const probe = env.REPLAY_PROBE ? (JSON.parse(env.REPLAY_PROBE) as StateProbe) : null
  try {
    answer({ ...builds, ...(probe ? stateAt(jolt, log, probe) : replayResult(jolt, log)) })
  } catch (err) {
    answer({ ...builds, error: err instanceof Error ? err.message : String(err) })
  }
}, 60 * 60 * 1000)
