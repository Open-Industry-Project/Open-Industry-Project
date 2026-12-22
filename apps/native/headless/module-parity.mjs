// The same controller module and inputs through the script worker's host and
// the Rust world, compared after every step.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { openWorker } from './worker-client.mjs'

export const sha = bytes => createHash('sha256').update(bytes).digest('hex')

/** A part whose tag is on from one step until another. */
const PULSE = `oip Pulse {
  output value: bool = "";
  param on: number = 0;
  param off: number = 0;
  state step: number = 0;
  next step = step + 1;
  write value = step >= on && step < off;
}`

export async function hosts(vite, exe, targets = process.env.OIP_HOSTS === 'native' ? [false] : [false, true]) {
  const load = path => vite.ssrLoadModule('/src/' + path + '.ts')
  const [{ buildPackage }, { nativeScene }, { projectPhysics }, { PlcGroup }, { moduleOf, moduleDeclarations }, { projectModule },
    { forEachWatchValue }, { SCENE_VERSION }, { LocalPlcLink }, fixtures] = await Promise.all([
    load('sim/buildPackage'), load('sim/nativeScene'), load('sim/projectPhysics'), load('sim/plcGroup'),
    load('plc/moduleManifest'), load('core/project/projectModule'), load('core/watchTable'), load('core/types/base'), load('plc/link/plcLink'),
    load('plc/moduleFixture')])
  const physics = await projectPhysics()
  const geometry = { kind: 'rig', bounds: { length: 0.1, width: 0.1, top: 0.1 },
    links: [{ name: 'body', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.05, 0] }], joints: [] }
  const pulse = buildPackage({ id: 'test.pulse', name: 'Pulse', category: 'Devices', geometry }, PULSE)
  const packages = [pulse]

  const sceneOf = (pulses = {}) => ({
    version: SCENE_VERSION, packages,
    parts: Object.entries({ Idle: [0, 0], ...pulses }).map(([value, [on, off]], i) => ({
      type: 'part', id: 'pulse' + i, packageId: pulse.id, position: [i * 0.5, 0, 0], rotationY: 0, params: { value, on, off },
    })),
  })

  function runsOf(rows, native) {
    return rows.map(({ module, ...run }) => ({
      controller: null, source: '', ...run,
      ...(module && { module: native ? module : moduleOf(module) }),
    }))
  }

  /** The ports of the programs, as the editor names them when it attaches. */
  function portsOf(run, way) {
    return run.runs.flatMap(({ module, controller, source, wired }) => {
      let declared = source
      // The world names the fault of a module the editor would not attach.
      if (module) try { declared = moduleDeclarations(moduleOf(module).manifest) } catch { return [] }
      return new LocalPlcLink(declared).withBindings(wired)[way].map(tag => (controller ? controller + '::' + tag : tag))
    })
  }

  /** The script worker also lists the tags no program reads. */
  // The Rust world sends its values as JSON, which has no NaN and no infinity.
  const shown = value => (typeof value === 'number' && !Number.isFinite(value) ? null : value)
  const plain = (plc, read) => {
    const watch = {}
    forEachWatchValue(plc.watch, (key, value) => { watch[key] = shown(value) })
    const { inputs, outputs, scansRun, overruns } = plc
    return { watch, inputs: Object.fromEntries(Object.entries(inputs).filter(([k]) => !read || read.has(k))), outputs: Object.fromEntries(Object.entries(outputs).map(([k, v]) => [k, shown(v)])), scansRun, overruns }
  }

  /** `pulse` holds a part's on and off steps by tag, `tags` the values written before step 1, and `at` the
   *  messages to send before a step. A fault's text replaces its step's row. */
  const script = run => ({
    scene: sceneOf(run.pulse),
    before: step => [...(step === 0 && run.tags ? [{ type: 'setTags', tags: run.tags }] : []), ...(run.at?.[step] ?? [])],
  })

  function old(run) {
    const { scene, before } = script(run)
    const world = physics({ scene, packages })(scene, { hz: run.hz ?? 100 })
    const rows = []
    const read = new Set(portsOf(run, 'inputs'))
    let fault
    world.clock.onPlcFault = error => { fault = error.message }
    const attach = given => {
      try {
        const runs = runsOf(given, false)
        world.attach({ type: 'runProgram', runs }, new PlcGroup(runs))
      } catch (error) {
        fault = error.message
        world.input({ type: 'stopProgram' })
      }
    }
    try {
      world.input({ type: 'setDrivenTags', tags: portsOf(run, 'outputs') })
      attach(run.runs)
      for (let step = 0; step < run.steps; step++) {
        for (const m of before(step)) {
          if (m.type === 'runProgram') attach(m.runs)
          else world.input(m)
        }
        world.step()
        const row = world.controller ? plain(world.controller.snapshot(), read) : {}
        if (world.controller && (step + 1) % world.world.hz === 0) row.hash = world.controller.stateHash()
        rows.push({ step: step + 1, ...row, ...(fault && { fault }) })
        fault = undefined
      }
      return rows
    } finally { world.dispose() }
  }

  /** The browser's build of the world, with its modules on this thread, where nothing can end a scan. A scan
   *  that never returns is covered by e2e/verify-plc-module.mjs. */
  async function openWeb(onFault) {
    const [{ openWorld }, { worldCatalog }, { readWorldPacket }] = await Promise.all([
      load('sim/worldModule'), load('sim/webWorld'), load('sim/nativeWorldFrame')])
    const queue = []
    const world = await openWorld(bytes => queue.push(readWorldPacket(bytes)), undefined, { inline: true })
    world.catalog(await worldCatalog())
    let frame
    return {
      send: world.send,
      get frame() { return frame },
      async receive(type) {
        for (let idle = 0; idle < 1000; idle++) {
          for (let next; (next = queue.shift());) {
            const { message } = next
            if (message.type === type) return message
            if (message.type === 'frame') frame = message
            else if (message.type === 'plcFault') onFault(message)
            else if (!['alive', 'plcCapabilities'].includes(message.type)) assert.fail(message.type + ': ' + (message.reason ?? message.message))
          }
          world.pump()
        }
        assert.fail('no ' + type)
      },
      close: world.closeModules,
    }
  }

  async function native(run, web = false) {
    const { scene, before } = script(run)
    let fault
    const onFault = m => { fault = m.message }
    const worker = web ? await openWeb(onFault) : openWorker(exe, undefined, undefined, undefined, onFault)
    try {
      const commands = [{ type: 'setDrivenTags', tags: portsOf(run, 'outputs') },
        { type: 'runProgram', runs: runsOf(run.runs, true) }, { type: 'setPaused', paused: true }]
      worker.send({ type: 'compile', scene: nativeScene(scene, true), hz: run.hz ?? 100, recordInputs: true, commands })
      const ready = await worker.receive('ready')
      assert.ok(ready.compiled && ready.plc, 'the module did not reach the Rust world')
      const advance = async from => {
        const rows = []
        for (let step = from; step < run.steps; step++) {
          for (const m of before(step)) worker.send(m.type === 'runProgram' ? { ...m, runs: runsOf(m.runs, true) } : m)
          worker.send({ type: 'step', steps: 1, seq: step })
          await worker.receive('stepped')
          const row = worker.frame.plc ? plain(worker.frame.plc) : {}
          rows.push({ step: step + 1, ...row, ...(fault && { fault }) })
          fault = undefined
        }
        worker.send({ type: 'readRun', seq: run.steps })
        const { log } = await worker.receive('runLog')
        for (const { step, plc } of log.checks) if (plc !== null && step > from) rows[step - 1 - from].hash = plc
        return { rows, log }
      }
      const done = await advance(0)
      // Each rewind goes on to the end of the run again.
      const again = []
      for (const step of run.rewinds ?? []) {
        worker.send({ type: 'rewind', seq: step, step })
        const reply = await worker.receive('rewound')
        assert.ok(reply.accepted, `${reply.reason} (step ${step})`)
        again.push({ step, ...await advance(step) })
      }
      return { ...done, scene, again }
    } finally { worker.close() }
  }

  /** The run in each build of the world. */
  const each = run => Promise.all(targets.map(web => native(run, web)))

  async function compare(run) {
    const expected = old(run)
    const all = await each(run)
    for (const [n, got] of all.entries()) {
      for (const [i, row] of expected.entries()) assert.deepEqual(got.rows[i], row, `${targets[n] ? 'browser' : 'native'} step ${i + 1}`)
      // The parts and the program came to the same state in both builds.
      assert.deepEqual(got.log.checks, all[0].log.checks)
      assert.equal(got.log.finalWorld, all[0].log.finalWorld)
    }
    return { ...all[0], expected }
  }

  function fixture(options, change) {
    const wasm = fixtures.fixtureModule(options)
    const manifest = fixtures.fixtureManifest(sha(wasm))
    change?.(manifest)
    return projectModule('fixture', wasm, manifest)
  }
  const build = (wasm, manifest) => projectModule('line', wasm, { ...manifest, module: sha(wasm) })
  return { compare, each, native, old, fixture, build, script, runsOf, plain, sceneOf, load }
}

// Apple's clang is at /usr/bin/clang and has no wasm32 target.
const targetsWasm = file => /^\s*wasm32\s/m.test(execFileSync(file, ['--print-targets'], { encoding: 'utf8' }))
const clang = [process.env.OIP_CLANG, 'C:/Program Files/LLVM/bin/clang.exe', '/usr/bin/clang'].find(f => f && existsSync(f) && targetsWasm(f))
export const canBuildC = !!clang

export function buildC(code) {
  const folder = mkdtempSync(join(tmpdir(), 'oip-module-'))
  try {
    writeFileSync(join(folder, 'line.c'), code)
    execFileSync(clang, ['--target=wasm32', '-O2', '-mreference-types', '-nostdlib', '-fno-builtin', '-Wl,--no-entry', '-Wl,--global-base=8192',
      '-o', join(folder, 'line.wasm'), join(folder, 'line.c')])
    return new Uint8Array(readFileSync(join(folder, 'line.wasm')))
  } finally { rmSync(folder, { recursive: true, force: true }) }
}

/** The examples as the document has them, so it stays runnable. */
export function documented() {
  const doc = readFileSync(resolve(import.meta.dirname, '../../../docs/controller-module.md'), 'utf8').replaceAll('\r\n', '\n')
  const block = (kind, holds) => [...doc.matchAll(/^```(\w+)\n([\s\S]*?)^```/gm)].find(m => m[1] === kind && m[2].includes(holds))?.[2]
  return { c: block('c', 'struct Line'), go: block('go', 'oipRunTask'), manifest: JSON.parse(block('json', 'Line.Held')) }
}
