// Controller modules run the same in the script worker's host and the Rust world.
import { after, before, describe, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import process from 'node:process'
import { createServer } from '../../../scripts/lib/cliVite.mjs'
import { lockDownForParts } from '../../../scripts/lib/cliLockdown.mjs'
import { buildC, canBuildC, documented, hosts } from './module-parity.mjs'
import { everything } from './fixtures/everything.mjs'

const exe = process.env.OIP_HEADLESS
  ?? resolve(import.meta.dirname, '../target/release/oip-headless' + (process.platform === 'win32' ? '.exe' : ''))
const eye = { inputs: ['L1.Eye'], outputs: ['L1.Run'] }
const line = { inputs: ['Line.Eye'], outputs: ['Line.Run'] }
// A table that code can change is not part of a copy, so a module with this replays from the start.
const CHANGES_ITS_TABLE = `volatile int never;
  __attribute__((export_name("oip_unused"))) void unused(void) {
    if (never) __asm__ volatile(".tabletype __indirect_function_table, funcref\\n i32.const 0\\n ref.null_func\\n table.set __indirect_function_table");
  }`
const skip = canBuildC ? false : 'needs clang with a wasm32 target'

describe('controller modules in both hosts', { concurrency: false }, () => {
  let server, h
  before(async () => {
    // OIP_WORLD_WASM tests a build of the engine that is not the one in the tree.
    const built = process.env.OIP_WORLD_WASM
    server = await createServer(built ? { plugins: [{ name: 'world-build', enforce: 'pre',
      resolveId: id => (id.includes('oipWorld.wasm') ? built + id.slice(id.indexOf('?')) : undefined) }] } : {})
    await lockDownForParts(server)
    h = await hosts(server, exe)
  })
  after(() => server?.close())

  const one = (options, change) => ({ module: h.fixture(options, change), wired: eye })
  const tags = { 'L1.Eye': false }

  test('a part starts and stops the program, a step after it changes', async () => {
    const { rows } = await h.compare({ runs: [one()], pulse: { 'L1.Eye': [5, 60] }, steps: 205 })
    // The part turns the tag on in step 5. The next scan reads it.
    assert.deepEqual(rows.slice(4, 8).map(r => r.watch['L1.Run']), [false, true, true, true])
    assert.equal(rows[204].watch['L1.Count'], 204)
    assert.ok(rows[99].hash !== undefined && rows[199].hash !== undefined)
  })

  test('forces and writes, with and without oip_force', async () => {
    const force = forces => ({ type: 'setForces', forces })
    for (const options of [{}, { force: true }, { force: true, initialize: true }]) {
      const { rows } = await h.compare({ runs: [one(options)], tags, steps: 60, at: {
        5: [force({ 'L1.Count': 50 })],
        10: [force({ 'L1.Count': 50, 'L1.Run': true, 'L1.Eye': true })],
        15: [force({ 'L1.Count': 70, 'L1.Count.3': true, In3: true })],
        20: [force({ 'L1.Run': true })],
        25: [force({}), { type: 'forceTag', name: 'L1.Count', value: 7 }],
        30: [{ type: 'writePlcVars', values: { 'L1.Count': -3, 'L1.Wide': '9007199254740993' } }],
        35: [force({ '%IX0.3': true, L1_Unknown: 4 })],
        40: [{ type: 'setScanPeriod', periodSec: 0.02 }],
      } })
      assert.equal(rows[8].watch['L1.Count'], 50)
    }
  })

  test('a fault, a trap and growing the memory', async () => {
    for (const [mode, text] of [[2, /division|array|fault/], [4, /the program stopped: unreachable/], [3, null]]) {
      const { rows } = await h.compare({ runs: [one()], tags, steps: 20,
        at: { 8: [{ type: 'forceTag', name: 'L1.Mode', value: mode }] } })
      const fault = rows.find(r => r.fault)
      if (text) {
        assert.equal(fault.step, 10)
        assert.match(fault.fault, text)
      } else assert.equal(rows[10].watch['L1.Grown'], -1)
    }
  })

  test('a module that cannot start stops the controller with the same reason', async () => {
    const cases = [one({ version: 2 }), one({ imports: 'open' }), one({ gcType: true }),
      one({}, m => { m.module = '0'.repeat(64) }), one({}, m => { m.variables[0].at = 65536 }),
      one({ memoryFlags: 3 }), one({ pages: 2000 })]
    for (const run of cases) {
      const { rows } = await h.compare({ runs: [run], tags, steps: 3 })
      assert.ok(rows[0].fault, 'the module started')
    }
    // Only a function of that name takes forces.
    const { rows } = await h.compare({ runs: [one({ forceIs: 'memory' })], tags, steps: 3 })
    assert.ok(!rows[0].fault)
  })

  test('a restart begins again from the module start', async () => {
    const run = one({ force: true })
    await h.compare({ runs: [run], tags, steps: 60, at: {
      7: [{ type: 'forceTag', name: 'L1.Mode', value: 9 }],
      20: [{ type: 'runProgram', runs: [run] }],
      40: [{ type: 'stopProgram' }],
      50: [{ type: 'runProgram', runs: [run] }],
    } })
  })

  test('the C example of the document', { skip }, async () => {
    const { c, manifest } = documented()
    const module = h.build(buildC(c), manifest)
    const { rows } = await h.compare({ runs: [{ module, wired: line }], pulse: { 'Line.Eye': [20, 400] }, steps: 260 })
    const stopped = rows.findIndex(r => r.watch['Line.Eye'])
    const released = rows.findIndex((r, i) => i > stopped && r.watch['Line.Run'])
    // It lets the belt go on the first scan more than 1.5 s after the last clear one.
    assert.equal(released - stopped, 150)
  })

  test('every type, form, array, import and task kind', { skip }, async () => {
    const module = h.build(buildC(readFileSync(resolve(import.meta.dirname, 'fixtures/everything.c'), 'utf8')), everything)
    const force = forces => ({ type: 'setForces', forces })
    const { rows } = await h.compare({
      runs: [{ module, wired: { inputs: ['Line.Eye', 'Line.Integer', 'Line.Dword', 'Line.Real', '%IX0.0'], outputs: ['Line.Run', 'Line.Out', '%QX0.0'] } }],
      tags: { 'Line.Eye': true, 'Line.Integer': 2.7, 'Line.Dword': 4294967295, 'Line.Real': 0.1, '%IX0.0': false },
      steps: 320, at: {
        10: [{ type: 'setTags', tags: { 'Line.Integer': -40000.5 } }, { type: 'setTags', tags: { 'Line.Dword': -1 } }],
        20: [{ type: 'setTags', tags: { '%IX0.0': true } }, { type: 'setTags', tags: { 'Line.Real': 1e39 } }],
        30: [force({ 'Line.Count': 12, 'Line.Belts[2].On': true, 'Line.Table[0,5]': -9, 'Line.Bits.2': true, 'Line.Text': 'held é' })],
        50: [force({ 'Line.Wide': 'a😀b', 'Line.After': 'abcdefghijkl', 'Line.Lint': '-9223372036854775808', 'Line.Time': 1234.5 })],
        60: [force({}), { type: 'forceTag', name: 'line.belts[3].speed', value: 70000 }, { type: 'forceTag', name: 'Line.Letter', value: 'Q' }],
        70: [{ type: 'writePlcVars', values: { 'Line.Zero': '', 'Line.Real': '2.5', 'Line.Milli': 99.9, 'Line.Fixed': 4, 'Line.Word': 65537 } }],
        80: [force({ 'Line.Flag': true })], 90: [force({ 'Line.Flag': false })], 100: [force({})],
      } })
    assert.ok(rows.at(-1).watch['Line.Events'] > 10)
    // A row shows the scan released a step before it: 319 scans of 10 ms hold 127 whole 25 ms periods.
    assert.equal(rows.at(-1).watch['Line.Slow'], 127)
  })

  test('two controllers side by side', async () => {
    await h.compare({ runs: [{ ...one(), instances: [] }, { controller: 'B', source:
      'PROGRAM P VAR N : DINT; END_VAR N := N + 1; END_PROGRAM CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#20ms, PRIORITY := 1); PROGRAM Q WITH T : P; END_RESOURCE END_CONFIGURATION',
      instances: ['Q'], wired: { inputs: [], outputs: [] } }], tags, steps: 50 })
  })

  test('a rewound run goes on as it did, whether or not the state of the module can be copied', { skip }, async () => {
    const { c, manifest } = documented()
    for (const text of [c, c + CHANGES_ITS_TABLE]) {
      const module = h.build(buildC(text), manifest)
      const run = { runs: [{ module, wired: line }], pulse: { 'Line.Eye': [20, 160] }, steps: 260, rewinds: [230, 101, 40, 1],
        at: { 90: [{ type: 'setForces', forces: { 'Line.Run': false } }], 120: [{ type: 'setForces', forces: {} }] } }
      for (const got of await h.each(run)) {
        for (const { step, rows, log } of got.again) {
          assert.deepEqual(rows, got.rows.slice(step), 'after a rewind to step ' + step)
          assert.deepEqual(log.checks, got.log.checks)
          assert.equal(log.finalWorld, got.log.finalWorld)
        }
      }
    }
  })

  test('saved tests, checkpoints and replay of a project with a module', { skip }, async () => {
    const { openWebProject } = await h.load('sim/webProject')
    const { PROJECT_VERSION } = await h.load('core/project/project')
    const { c, manifest } = documented()
    const folder = mkdtempSync(join(tmpdir(), 'oip-module-project-'))
    try {
      for (const [text, method] of [[c, 'copy'], [c + CHANGES_ITS_TABLE, 'replay']]) {
        const project = {
          version: PROJECT_VERSION, name: 'module', simHz: 100, packages: [], stProgram: '', module: h.build(buildC(text), manifest),
          scene: h.sceneOf({ 'Line.Eye': [20, 160] }),
          tests: [{ name: 'counts', duration: 2, checks: [{ at: 1, tag: 'Line.Count', min: 99, max: 101 }, { at: 1, tag: 'Line.Run', equals: false }] },
            { name: 'fails', duration: 1, checks: [{ at: 0.5, tag: 'Line.Count', equals: -5 }] }],
        }
        const file = join(folder, method + '.oip')
        writeFileSync(file, JSON.stringify(project))
        const { status, stdout, stderr } = spawnSync(exe, ['--test-project', file], { encoding: 'utf8' })
        assert.equal(status, 1, stderr)
        const native = JSON.parse(stdout)
        if (process.env.OIP_HOSTS === 'native') continue
        const web = await openWebProject(new TextEncoder().encode(JSON.stringify(project)), { inline: true })
        const verdicts = [web.test(1), web.test(2)]
        assert.deepEqual(verdicts.map(v => v.ok), [true, false])
        assert.deepEqual(native.tests.map(v => v.final), verdicts.map(v => v.final))

        const run = web.instance({ recordInputs: true })
        run.step(130)
        run.input({ type: 'setForces', forces: { 'Line.Run': true } })
        run.step(20)
        const point = run.checkpoint()
        assert.equal(point.method, method)
        run.step(90)
        const end = run.inspect()
        const branches = [point.restore(), run.restore(110), web.replay(run.recording())]
        branches[0].step(90)
        branches[1].step(20)
        branches[1].input({ type: 'setForces', forces: { 'Line.Run': true } })
        branches[1].step(110)
        for (const branch of branches) assert.deepEqual(branch.inspect(), end)
        for (const handle of [...branches, point, run]) handle.dispose()
      }
    } finally { rmSync(folder, { recursive: true, force: true }) }
  })

  test('a scan and a start that never return are ended', { timeout: 40000 }, async () => {
    const scan = h.fixture()
    const start = performance.now()
    const { rows } = await h.native({ runs: [{ module: scan, wired: eye }], tags, steps: 12,
      at: { 5: [{ type: 'forceTag', name: 'L1.Mode', value: 1 }] } })
    const time = performance.now() - start
    assert.ok(time > 1900 && time < 5000, `ended after ${time} ms`)
    assert.equal(rows[6].fault, 'the controller did not answer within 2 s, so its program was stopped')
    // The run goes on without the program.
    assert.deepEqual(rows[11], { step: 12 })
    const hung = performance.now()
    const init = await h.native({ runs: [one({ hangInit: true })], tags, steps: 3 })
    assert.ok(performance.now() - hung > 7900 && performance.now() - hung < 12000)
    assert.equal(init.rows[0].fault, 'the program did not start within 8 s, so it was stopped')
    const told = await h.native({ runs: [one({ force: 'hang' })], tags, steps: 4,
      at: { 2: [{ type: 'setForces', forces: { 'L1.Count': 3 } }] } })
    assert.equal(told.rows[3].fault, rows[6].fault)
  })
})
