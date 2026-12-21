// Measure a complete forced UI publication with the same mutable PLC,
// filters and binary watch memory in both runs. Alternate the timed order.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { arrayFixture } from './lib/oipArrayFixture.mjs'

const catalog = readFileSync('engine/world/web/catalog.json')
const rounds = 21
const warmup = 4
const median = rows => rows.toSorted((a, b) => a - b)[Math.floor(rows.length / 2)]
const vite = await createServer()
try {
  await lockDownForParts(vite)
  const load = file => vite.ssrLoadModule('/src/sim/' + file + '.ts')
  const { prepareScene, projectControllers } = await load('projectRuntime')
  const { nativeScene } = await load('nativeScene')
  const { nativePorts, nativeTransportPorts, nativeWatchPlan } = await load('nativePlcPlan')
  const { NativeWorldFrames, readWorldPacket } = await load('nativeWorldFrame')
  const { FrameWireDecoder, RecordDecoder, withProcessImage } = await load('frameWire')
  const { openWorld } = await load('worldModule')
  const project = await arrayFixture(vite)
  const prepared = prepareScene(project)
  const scene = nativeScene({ ...prepared.scene, packages: project.packages }, true)
  const peer = { ...project.scene.parts[0], id: 'peer', position: [2, 0, 0],
    params: { eyes: 'Cell::Eye', lamps: 'Cell::Lamp' } }
  const paired = prepareScene({ ...project, scene: { ...project.scene, parts: [...project.scene.parts, peer] } })
  const pairScene = nativeScene({ ...paired.scene, packages: project.packages }, true)

  async function session(config, compactIo, plan) {
    const frames = new NativeWorldFrames(0, true)
    frames.attach(plan)
    const grouped = Array.isArray(config.ports)
    const records = new FrameWireDecoder()
    const inputs = new RecordDecoder()
    const outputs = new RecordDecoder()
    let stepped, frame, headerBytes, ready, watch, image
    const run = await openWorld(bytes => {
      const { message, payload } = readWorldPacket(bytes)
      if (message.type === 'ready') ready = true
      else if (message.type === 'stepped') stepped = message.seq
      else if (message.type === 'frame') {
        const decoded = frames.frame(message, payload)
        records.accept(decoded)
        const { plc } = decoded
        image = withProcessImage({},
          inputs.capture(plc.inputs, plc.ioPatches?.inputs, plc.ioKept?.includes('inputs')),
          outputs.capture(plc.outputs, plc.ioPatches?.outputs, plc.ioKept?.includes('outputs')))
        frame = message
        headerBytes = bytes.byteLength - payload.byteLength - 4
        watch = payload
      } else if (['error', 'unsupported', 'needsPlan', 'requiresHost'].includes(message.type)) {
        throw Error(message.reason ?? message.message ?? message.type)
      }
    })
    const { send } = run
    run.catalog(catalog)
    send({ ...config, compactIo })
    run.pump()
    assert.ok(ready)
    const timings = [], sizes = [], received = []
    return {
      timings, sizes, received,
      step(seq) {
        const start = performance.now()
        send({ type: 'step', steps: 1, seq })
        for (let i = 0; i < 3 && stepped !== seq; ++i) run.pump()
        const published = performance.now() - start
        const sample = { inputs: image.inputs, outputs: image.outputs, tags: records.records.tags?.cell,
          peer: records.records.tags?.peer, watch }
        const elapsed = performance.now() - start
        assert.equal(stepped, seq)
        assert.equal(frame.stepStats.nativePlcScans, (seq - 1) * (grouped ? 2 : 1))
        if (seq > warmup) {
          received.push(published)
          timings.push(elapsed)
          sizes.push(headerBytes)
        }
        return sample
      },
      stop: () => send({ type: 'stop' }),
    }
  }

  const results = []
  for (const grouped of [false, true]) for (const mode of ['settled', 'sparse', 'dense']) {
    const name = (grouped ? 'two PLCs ' : '') + mode
    const sourceAt = index => {
      const value = mode === 'settled' ? 'TRUE' : 'Lamp[' + index + ']'
      return mode === 'dense' ? project.stProgram : project.stProgram.replace('Eye := Lamp;', 'Eye[' + index + '] := ' + value + ';')
    }
    const source = sourceAt(9999)
    const { programs, links, driven } = projectControllers(prepared.scene, source, undefined, project.stScanMs)
    if (grouped) {
      // Share the port layout. The worker compiles and runs two independent PLCs.
      programs.push({ ...programs[0], controller: 'Cell', source: sourceAt(9998) })
      links.push(links[0])
      driven.push(...driven.map(tag => 'Cell::' + tag))
    }
    const live = nativePorts(links)
    const plan = nativeWatchPlan(programs, live)
    const ports = nativeTransportPorts(live)
    for (const row of grouped ? ports : [ports]) {
      assert.equal(row.outputs.length, 10_000)
      assert.equal(row.inputs.length, 10_000)
    }
    const config = { type: 'compile', scene: grouped ? pairScene : scene, hz: prepared.hz, ports, commands: [
      { type: 'setPaused', paused: true },
      { type: 'setDrivenTags', tags: driven },
      { type: 'runProgram', runs: programs },
    ] }
    const full = await session(config, false, plan)
    const compact = await session(config, true, plan)
    try {
      for (let seq = 1; seq <= warmup + rounds; ++seq) {
        const [a, b] = (seq % 2 ? [full, compact] : [compact, full]).map(run => run.step(seq))
        for (const key of grouped ? ['inputs', 'outputs', 'tags', 'peer'] : ['inputs', 'outputs', 'tags']) {
          const width = grouped && (key === 'inputs' || key === 'outputs') ? 20_000 : 10_000
          if (seq >= warmup) assert.equal(Object.keys(a[key]).length, width, name + ' ' + key)
          assert.deepEqual(Object.entries(a[key] ?? {}), Object.entries(b[key] ?? {}), name + ' ' + key + ' step ' + seq)
        }
        assert.deepEqual(a.watch, b.watch, name + ' watch step ' + seq)
        if (seq >= 2) {
          // A controller sees the previous step's lamp image. Drive two
          // different indices so interchanged controllers cannot agree.
          for (const prefix of grouped ? ['', 'Cell::'] : ['']) {
            const row = prefix ? a.peer : a.tags
            for (const i of [9998, 9999]) {
              const active = mode === 'dense' || i === (prefix ? 9998 : 9999)
              const on = step => active && step >= 2 && (mode === 'settled' || step % 2 === 0)
              const lamp = prefix + 'Lamp[' + i + ']'
              assert.equal(a.inputs[lamp], !on(seq - 1))
              assert.equal(a.outputs[prefix + 'Eye[' + i + ']'], on(seq))
              assert.equal(row[lamp], !on(seq))
            }
          }
        }
      }
      results.push({ name, fullMs: +median(full.timings).toFixed(3), compactMs: +median(compact.timings).toFixed(3),
        publishedMs: +median(compact.received).toFixed(3), fullBytes: median(full.sizes), compactBytes: median(compact.sizes) })
    } finally {
      full.stop()
      compact.stop()
    }
  }
  console.table(results)
  console.log('Median step and frame decode time. fullMs and compactMs include reading both PLC images.')
  console.log('publishedMs stops at compact publication before those reads. Byte counts exclude binary poses and watches.')
} finally { await vite.close() }
