// Compare both authoring paths at three boundaries: the script-capable editor,
// the two Rust workers, and the standalone .oip loaders.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { openWorker } from '../apps/native/headless/worker-client.mjs'
import { createServer } from './lib/cliVite.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { arrayFixture } from './lib/oipArrayFixture.mjs'

const dir = resolve('apps/native/target/sdk-parity')
const exe = resolve('apps/native/target', process.argv.includes('--debug') ? 'debug' : 'release',
  process.platform === 'win32' ? 'oip-headless.exe' : 'oip-headless')
const catalog = readFileSync('engine/world/web/catalog.json')
const vite = await createServer()
const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
try {
  await lockDownForParts(vite)
  const { buildPackage, manifestOfPackage } = await load('sim/buildPackage')
  const { SimulationEngine } = await load('sim/engine')
  const { allPartDiagnostics, clearPartDiagnostics } = await load('core/parts/partDiagnostics')
  const { SCENE_VERSION } = await load('core/types/index')
  const { PROJECT_VERSION } = await load('core/project/project')
  const { projectToOipBytes } = await load('core/project/projectArchive')
  const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
  const { prepareScene, projectControllers } = await load('sim/projectRuntime')
  const { nativePorts, nativeTransportPorts } = await load('sim/nativePlcPlan')
  const { nativeScene } = await load('sim/nativeScene')
  const { useWebWorld } = await load('sim/physicsSignature')
  const { openWebProject } = await load('sim/webProject')
  const { openWorld } = await load('sim/worldModule')
  const { readWorldPacket } = await load('sim/nativeWorldFrame')
  const contacts = await (await load('sim/contactModule')).default()
  mkdirSync(dir, { recursive: true })

  // Use the same commands and responses as the native binary worker.
  async function wasmWorker(onTags) {
    const pending = []
    const w = await openWorld(bytes => {
      const { message } = readWorldPacket(bytes)
      if (message.type === 'tagChanges' && onTags) return onTags(message.changes)
      if (message.type === 'frame' && message.tagChanges) onTags?.(message.tagChanges)
      pending.push(message)
    })
    w.catalog(catalog)
    return {
      send: w.send,
      receive(type) {
        for (let i = 0; i < 1000; i++) {
          while (pending.length) {
            const message = pending.shift()
            if (message.type === type) return message
            assert.ok(['alive', 'frame'].includes(message.type), JSON.stringify(message).slice(0, 350))
          }
          w.pump()
        }
        throw Error('Missing Wasm response ' + type)
      },
      close() {},
    }
  }

  // Even a project whose SDK source only declares data needs an authoring
  // host. Check that the standalone engines reject it for that exact reason.
  async function archive(name, project, sdk, steps, checks) {
    const file = resolve(dir, name + (sdk ? '-sdk' : '-oip') + '.oip')
    const bytes = await projectToOipBytes(project)
    writeFileSync(file, bytes)
    const native = spawnSync(exe, ['--project', file, '--steps', String(steps)],
      { encoding: 'utf8', timeout: 120000, windowsHide: true })
    if (native.error) throw native.error
    if (sdk) {
      assert.equal(native.status, 1, native.stderr)
      assert.match(native.stderr, /JavaScript parts require the sandbox/)
      await assert.rejects(openWebProject(bytes), /JavaScript parts require the sandbox/)
    } else {
      assert.equal(native.status, 0, native.stderr)
      assert.equal((await openWebProject(bytes)).summary.parts, project.scene.parts.length)
      if (project.stProgram) assert.deepEqual(JSON.parse(native.stdout).checks, checks)
    }
  }

  // The inversion fixture changes every cell at every tick. Validate each
  // direction as it arrives, including batches flushed between publications.
  function arrayHistory(host, hz) {
    const width = 10000
    const labels = name => Array.from({ length: width }, (_, i) => name + '[' + i + ']')
    // Parts write in element order. PLC outputs follow the wired tag order.
    const lamps = labels('Lamp')
    const eyes = labels('Eye').sort((a, b) => a.localeCompare(b))
    let count = 0
    let failure
    return {
      accept(changes) {
        for (const event of changes) {
          const bank = Math.floor(count / width)
          const device = bank % 2 === 0
          const key = (device ? lamps : eyes)[count++ % width]
          const step = Math.ceil(bank / 2)
          if (event.part !== (device ? 'cell' : undefined) || event.tag !== key ||
              event.t !== step / hz || event.value !== (step % 2 === (device ? 0 : 1))) {
            // Throwing from a callback would interrupt the simulation.
            failure ??= host + ' expected ' + key + ' at tick ' + step + ', got ' + JSON.stringify(event)
          }
        }
      },
      verify(step) {
        if (failure) assert.fail(failure)
        assert.equal(count, (2 * step - 1) * width, host + ' I/O events')
      },
    }
  }
  async function verify(name, project, sdk, boundaries, check) {
    clearPartDiagnostics()
    const prepared = prepareScene(project)
    const scene = { ...prepared.scene, packages: project.packages }
    const hz = prepared.hz
    assert.equal(useWebWorld(new URLSearchParams(), scene, false), !sdk)
    const commands = [{ type: 'setPaused', paused: true }]
    let ports
    if (project.stProgram) {
      const { programs, links, driven } = projectControllers(scene, project.stProgram, undefined, project.stScanMs)
      ports = nativePorts(links)
      assert.equal(ports.inputs.length, 10000)
      assert.equal(ports.outputs.length, 10000)
      commands.push({ type: 'setDrivenTags', tags: driven }, { type: 'runProgram', runs: programs })
    }
    const binding = { scene: nativeScene(scene, true), hz, ports: nativeTransportPorts(ports) }
    const plan = sdk && await prepareNativeWorld({ type: 'start', scene, hz }, commands, ports)
    if (sdk) assert.ok(plan, 'SDK did not compile to a plan')
    const engine = new SimulationEngine(contacts, scene, { hz })
    const { world } = engine
    const histories = name === 'array' ? ['script', 'Windows', 'Wasm'].map(host => arrayHistory(host, hz)) : []
    if (histories.length) world.recordTagChanges(true, histories[0].accept)
    const wasm = await wasmWorker(histories[2]?.accept)
    const live = [openWorker(exe, undefined, undefined, histories[1]?.accept), wasm]
    const trace = []
    const checks = []
    let log
    try {
      for (const command of commands.slice(1)) engine.input(command)
      for (const worker of live) {
        worker.send({ type: 'compile', ...binding, commands, recordInputs: true })
        if (sdk) {
          await worker.receive('needsPlan')
          worker.send({ type: 'init', plan, commands, recordInputs: true })
        }
        assert.equal((await worker.receive('ready')).compiled, !sdk)
      }
      for (const [step, tags] of boundaries) {
        const changes = []
        if (tags && world.stepCount === 0) changes.push({ type: 'setDrivenTags', tags: Object.keys(tags) })
        if (tags) changes.push({ type: 'setTags', tags })
        for (const command of changes) engine.input(command)
        for (const worker of live) {
          for (const command of changes) worker.send(command)
          worker.send({ type: 'step', steps: step - world.stepCount, seq: step })
        }
        while (world.stepCount < step) {
          engine.step()
          const i = world.stepCount
          const hash = world.stateHash()
          trace.push(hash)
          check(i, world)
          if (i % hz === 0) checks.push({ step: i, world: hash, plc: engine.controllerDigest(true) })
        }
        if (histories.length) histories[0].accept(world.drainTagChanges())
        for (const worker of live) {
          await worker.receive('stepped')
          worker.send({ type: 'readRun', seq: step })
          log = (await worker.receive('runLog')).log
          assert.equal(log.end, step)
          assert.equal(log.finalWorld, trace.at(-1), name + ' at step ' + step)
          assert.deepEqual(log.checks, checks)
        }
        for (const history of histories) history.verify(step)
      }
      assert.equal(world.physicsErrors.steps, 0)
      assert.deepEqual(allPartDiagnostics(), [])
    } finally {
      for (const worker of live) worker.close()
      engine.dispose()
    }
    // Replay the Wasm recording on each target, then seek in both directions.
    for (const open of [() => openWorker(exe), wasmWorker]) {
      const worker = await open()
      try {
        worker.send({ type: 'review', ...binding, rebind: true, step: log.end, log: { ...log, physics: 'rust' } })
        if (sdk) {
          await worker.receive('needsPlan')
          worker.send({ type: 'init', plan })
        }
        assert.deepEqual((await worker.receive('frame')).checkpoint, checks.at(-1))
        for (const point of [checks[0], checks.at(-1)]) {
          worker.send({ type: 'seek', step: point.step })
          assert.deepEqual((await worker.receive('frame')).checkpoint, point)
        }
      } finally { worker.close() }
    }
    await archive(name, project, sdk, log.end, checks)
    console.log('PASS', name, sdk ? 'SDK plan, standalone sandbox rejection' : 'OIP source and standalone archive',
      { steps: log.end, checkpoints: checks, boundaries: boundaries.length })
    return trace
  }

  function projectFor(scene) {
    const { packages, ...layout } = scene
    return { name: 'Parity', version: PROJECT_VERSION, simHz: 60, scene: layout, packages }
  }

  const cycle = 'examples/oip-script/cycle-counter/'
  const manifest = JSON.parse(readFileSync(cycle + 'manifest.json', 'utf8'))
  const counter = buildPackage(manifest, readFileSync(cycle + 'behavior.oips', 'utf8'))
  const sdkCounter = buildPackage(manifest, 'definePart(' + JSON.stringify({
    params: {
      request: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Request' },
      reset: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Reset' },
      busy: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Busy' },
      count: { type: 'tag', dir: 'out', stType: 'DINT', default: 'Count' },
      duration: { type: 'number', default: 0.5 },
    },
    components: [{
      kind: 'logic', name: 'CycleCounter', state: { accepted: 0 },
      edges: { start: { on: 'rising', when: ['input', 'request'] } },
      timers: { dwell: { seconds: ['param', 'duration'], when: ['in', 'working'] } },
      machine: {
        initial: 'ready',
        states: {
          ready: [{ when: ['and', ['edge', 'start'], ['not', ['input', 'reset']]], to: 'working' }],
          working: [{ when: ['or', ['timer', 'dwell'], ['input', 'reset']], to: 'ready' }],
        },
      },
      next: { accepted: ['if', ['input', 'reset'], 0,
        ['if', ['and', ['in', 'ready'], ['edge', 'start']], ['+', ['state', 'accepted'], 1], ['state', 'accepted']]] },
      outputs: { busy: ['in', 'working'], count: ['state', 'accepted'] },
    }],
  }) + ')')
  const single = (pkg, params = {}) => projectFor({ version: SCENE_VERSION, packages: [pkg], parts: [
    { type: 'part', packageId: pkg.id, id: 'cell', position: [0, 1, 0], rotationY: 0, params },
  ] })
  const events = JSON.parse(readFileSync(cycle + 'sequence.json', 'utf8'))
  const points = []
  const expected = []
  for (const { inputs, steps = 1, expect } of events) {
    for (let i = 0; i < steps; i++) expected.push({ Busy: expect['tags.Busy'], Count: expect['tags.Count'] })
    points.push([expected.length, { Reset: false, ...inputs }])
  }
  points.push([120])
  async function pair(name, original, replacement, events, check) {
    // Check physical motion and timer transitions every tick. The PLC case
    // publishes 20,000 values per frame, so sample both sides of its scans.
    const boundaries = original.stProgram ? events : events.flatMap(([step, tags], index) => {
      const start = events[index - 1]?.[0] ?? 0
      return Array.from({ length: step - start }, (_, i) => [start + i + 1, i === 0 ? tags : undefined])
    })
    const a = await verify(name, original, false, boundaries, check)
    const b = await verify(name, replacement, true, boundaries, check)
    assert.deepEqual(b, a, name + ' per-step world hashes')
  }

  await pair('cycle', single(counter), single(sdkCounter), points, (i, world) => {
    assert.deepEqual(world.behaviorTagWrites(), expected[i - 1] ?? expected.at(-1), 'counter step ' + i)
  })

  // A prismatic joint moves the solid bar and all four visual pins together.
  const stop = {
    id: 'example.stop-frame', name: 'Stop frame', geometry: { kind: 'rig', links: [], joints: [
      { name: 'lift', type: 'prismatic', link: 'pivot', axis: [0, 1, 0], min: 0, max: 0.1 },
    ] },
  }
  const lift = buildPackage(stop, `oip StopFrame {
    input extend: bool = "Extend";
    param span: number = 1.4;
    geometry {
      frame "pivot" at (0, 0.15, 0);
      box "bar" (span, 0.08, 0.08) at (0, -0.1, 0) parent "pivot" color (1, 1, 1);
      cylinder "pin" (0.02, 0.06) at (0, -0.03, 0) parent "pivot" repeat 4 by (0.25, 0, 0) centered visual;
    }
    joint "lift" = move(extend, 0.1, 0.2);
  }`)
  const sdkLift = buildPackage({ ...stop, geometry: { ...stop.geometry, links: [
    { name: 'pivot', offset: [0, 0.15, 0], shape: { kind: 'frame' } },
    { name: 'bar', parent: 'pivot', offset: [0, -0.1, 0], color: [1, 1, 1],
      shape: { kind: 'box', size: [1.4, 0.08, 0.08], sizeParams: [{ axis: 0, param: 'span', scale: 1, add: 0 }] } },
    { name: 'pin', parent: 'pivot', offset: [0, -0.03, 0], shape: { kind: 'cylinder', radius: 0.02, height: 0.06 },
      array: { copies: 4, step: [0.25, 0, 0], centered: true }, collision: 'none' },
  ] } }, `definePart({
    params: { extend: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Extend' },
      span: { type: 'number', default: 1.4 } },
    joints: ['lift'],
    components: [{ kind: 'jointActuator', joint: 'lift', tagParam: 'extend', stroke: 0.1, travelSeconds: 0.2 }],
  })`)
  assert.deepEqual(sdkLift.geometry, lift.geometry)
  await pair('lift', single(lift, { span: 1.9 }), single(sdkLift, { span: 1.9 }),
    [[1, { Extend: false }], [7, { Extend: true }], [13], [60], [66, { Extend: false }], [72], [120]],
    (i, world) => {
      const travel = Math.min(12, i - 1, Math.max(0, 72 - i))
      assert.ok(Math.abs(world.frame().joints.cell.lift - travel / 120) < 1e-6, 'joint step ' + i)
    })

  const { sdkConveyor } = await vite.ssrLoadModule('/scripts/verify-engine/sdkConveyor.ts')
  const { accumulationScene } = await load('sim/fixtures/oipConveyor')
  const { arrayInstanceDeltas } = await load('core/rig/rigPose')
  const original = accumulationScene('oip', 2, 1)
  const conveyor = sdkConveyor()
  assert.deepEqual(conveyor.geometry, original.packages[0].geometry)
  assert.deepEqual(conveyor.params, original.packages[0].params)
  for (const [length, width] of [[2.4, 0.6], [3.2, 1.2], [1, 0.2]]) {
    for (const [name, axis, span] of [['rail', 2, width + 0.035], ['roller', 0, length - 0.09]]) {
      const { array } = conveyor.geometry.links.find(link => link.name === name)
      assert.deepEqual(arrayInstanceDeltas(array, { length, width }).map(v => v[axis]), [-span / 2, span / 2])
    }
  }
  const replacement = { ...original, packages: [conveyor, ...original.packages.slice(1)] }
  let held, x
  await pair('conveyor', projectFor(original), projectFor(replacement),
    [[1, { Release: false }], [2], [60], [120], [180], [190], [240, { Release: true }]], (i, world) => {
      const tags = world.behaviorTagWrites()
      if (i === 1 || i === 2) assert.equal(tags.Running0, i === 2)
      if (i === 180) {
        assert.equal(tags.Occupied0, true)
        assert.equal(tags.Running0, false)
        assert.equal(tags.Running1, true)
        held = tags.Travel0
        x = world.frame().positions[0]
      }
      if (i === 190) assert.equal(tags.Travel0, held)
      if (i === 240) {
        assert.ok(world.frame().positions[0] > x + 0.23)
        assert.ok(tags.Travel1 > tags.Travel0)
      }
    })

  const project = await arrayFixture(vite)
  const array = buildPackage(manifestOfPackage(project.packages[0]), 'definePart(' + JSON.stringify({
    params: {
      eyes: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Eye', length: 10000 },
      lamps: { type: 'tag', dir: 'out', stType: 'BOOL', default: 'Lamp', length: 10000 },
    },
    components: [{ kind: 'logic', name: 'Invert', outputs: {
      lamps: ['each', ['not', ['input', 'eyes', ['index']]]],
    } }],
  }) + ')')
  const lamps = Array.from({ length: 10000 }, (_, i) => 'Lamp[' + i + ']')
  await pair('array', project, { ...project, packages: [array] }, [[1], [2], [100], [199], [200]], (i, world) => {
    const tags = world.behaviorTagWrites()
    assert.ok(lamps.every(name => tags[name] === (i % 2 === 1)), 'inversion step ' + i)
  })
} finally { await vite.close() }
