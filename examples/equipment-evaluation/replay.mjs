import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { resolve } from 'node:path'

const native = resolve('apps/native/target/release/examples', process.platform === 'win32' ? 'replay_core.exe' : 'replay_core')

// Both targets check the world and PLC hashes at every simulated second and at the end.
// Compare the visible results as well, including placements that share a package.
export async function verifyReplay(ask, live, expectedEdits) {
  const { session } = live
  const log = await ask('recording', live)
  assert.equal(log.backend, 'linked')
  const { end, finalWorld: world, finalPlc: plc } = log
  const edits = log.inputs.filter(e => e.input.type === 'reloadPackage')
  if (expectedEdits) assert.deepEqual(edits, expectedEdits)
  assert.equal(log.checks.length, Math.floor(end / log.hz))

  const input = JSON.stringify(log)
  const frame = await ask('frame', live)
  const { run } = await ask('replay', { session, log: JSON.parse(input) })
  try {
    const [current, replayed] = await ask('inspect', { session, runs: [live.run, run] })
    for (const state of [current, replayed]) {
      assert.equal(state.step, end)
      assert.equal(state.worldHash, world)
      assert.equal(state.plcHash, plc)
    }
    assert.equal(replayed.scans, current.scans)
    assert.deepEqual(await ask('frame', { session, run }), frame)
    const result = JSON.parse(execFileSync(native, [], { input, encoding: 'utf8', windowsHide: true }))
    assert.deepEqual(result.check, { step: end, world, plc })
    assert.equal(result.scans, current.scans)
    assert.deepEqual(result.tags, frame.tags ?? {})
    return { end, world, plc, scans: current.scans, checks: log.checks.length, edits: edits.map(e => e.step) }
  } finally {
    await ask('release', { session, handle: run })
  }
}
