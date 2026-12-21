// Replay with the recorded solver. The answer goes to REPLAY_OUT as JSON.
import { writeFileSync } from 'node:fs'
import { it } from 'vitest'
import { replayRecording } from '../../src/sim/replayRecording'
import { replayJsonView } from '../../src/core/replayState'
import * as wire from '../../src/core/live/liveFrameWire'
import { readReplay } from '../lib/recordingFile.mjs'
import type { StateProbe } from '../../src/sim/stateAt'

it('replays a saved run', async () => {
  const env = process.env
  const out = env.REPLAY_OUT!
  const answer = (value: unknown) => writeFileSync(out, replayJsonView(value))
  let builds = {}
  try {
    const { build, log } = readReplay(env.REPLAY_FILE!, wire)
    const current = env.REPLAY_BUILD ?? 'unknown'
    builds = { recordedOn: build, replayedOn: current, ...(build !== current ? { sameBuild: false } : {}) }
    const probe = env.REPLAY_PROBE ? (JSON.parse(env.REPLAY_PROBE) as StateProbe) : undefined
    const result = await replayRecording(log, undefined, probe)
    answer({ ...builds, ...result })
  } catch (err) {
    answer({ ...builds, error: err instanceof Error ? err.message : String(err) })
  }
}, 60 * 60 * 1000)
