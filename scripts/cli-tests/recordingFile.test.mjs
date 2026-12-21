import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, onTestFinished } from 'vitest'
import * as wire from '../../src/core/live/liveFrameWire'
import { recordingHeader } from '../../src/core/replayState'
import { SCENE_VERSION } from '../../src/core/types'
import { buildPackage } from '../../src/sim/buildPackage'
import initContacts from '../../src/sim/contactModule'
import { SimulationEngine } from '../../src/sim/engine'
import { EngineRecording } from '../../src/sim/engineRecording'
import { openRecording, readReplay, RECORDING_BYTES } from '../lib/recordingFile.mjs'

const values = { Reading: -0, 'Words[9999]': '18446744073709551615' }

function meterScene() {
  const pkg = buildPackage({
    id: 'test.recorder', name: 'Recorder',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, "definePart({ react(ctx) { ctx.writeNumber('Echo', ctx.readNumber('Analog')) } })")
  return {
    version: SCENE_VERSION, packages: [pkg],
    parts: [{ type: 'part', id: 'meter', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }],
  }
}

async function sample(callback = false) {
  const dir = mkdtempSync(join(tmpdir(), 'oip-recording-'))
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'test.oiprec')
  const scene = callback ? meterScene() : { version: SCENE_VERSION, parts: [] }
  const engine = new SimulationEngine(await initContacts(), scene, { hz: 100, recordInputs: true })
  try {
    const recording = new EngineRecording(engine)
    const source = 'VAR Reading : LREAL; Words : ARRAY[0..9999] OF ULINT; END_VAR'
    engine.input({ type: 'runProgram', runs: [{ source, controller: null, periodSec: 0.01 }] })
    for (let i = 1; i <= 100; i++) {
      if (i === 3) engine.input({ type: 'writePlcVars', values })
      if (i >= 3 && i <= 5) engine.input({ type: 'setTags', tags: { Analog: i === 4 ? -0 : 0 } })
      engine.step()
      if (i === 1 || i === 2 || i === 100) recording.sample()
    }
    const packets = recording.file('test', true)
    writeFileSync(path, Buffer.concat(packets))
    return { path, packets }
  } finally {
    engine.dispose()
  }
}

function cli(script, ...args) {
  return spawnSync(process.execPath, ['scripts/' + script + '.mjs', ...args], { encoding: 'utf8' })
}

it.each(['empty', 'callback'])('keeps signed zero and exact ULINT through disk and CLI replay (%s scene)', async kind => {
  const { path } = await sample(kind === 'callback')
  const read = cli('read-recording', path)
  expect(read.status, read.stderr).toBe(0)
  const rows = read.stdout.trim().split('\n').map(line => JSON.parse(line))
  const changes = rows.filter(row => row.change && row.tag === 'Analog')
  expect(changes.map(row => [row.time, row.value])).toEqual([[0.02, 0], [0.03, -0], [0.04, 0]])
  const probe = cli('replay-recording', path, '--at', '1', '--include', 'plc', '--variables', Object.keys(values).join(','))
  expect(probe.status, probe.stderr + probe.stdout).toBe(0)
  expect(JSON.parse(probe.stdout).states[0]).toMatchObject({ verified: true, plc: { variables: values } })
})

it('rejects missing or damaged frame packets before running the saved program', async () => {
  const { path, packets: [header, first, second, last] } = await sample()
  expect(readReplay(path, wire).log.end).toBe(100)
  const metadata = JSON.parse(new TextDecoder().decode(header))
  const save = (...packets) => writeFileSync(path, Buffer.concat(packets))
  save(recordingHeader({ ...metadata, version: 2 }), first, second, last)
  expect(() => readReplay(path, wire)).toThrow(/header/)
  save(header, first, second, last.subarray(0, -1))
  expect(() => readReplay(path, wire)).toThrow(/header/)
  const bad = cli('replay-recording', path)
  expect(bad.status).toBe(1)
  expect(JSON.parse(bad.stdout)).toMatchObject({ error: 'Invalid recording header' })
  const altered = first.slice()
  altered[1] = wire.LIVE_DELTA
  save(header, altered, second, last)
  expect(() => readReplay(path, wire)).toThrow(/initial snapshot/)
  const missing = second.slice()
  missing[2]++
  save(header, first, missing, last)
  expect(() => readReplay(path, wire)).toThrow(/Missing delta/)
  truncateSync(path, RECORDING_BYTES + 1)
  expect(() => openRecording(path, wire)).toThrow(/128 MiB/)
})
