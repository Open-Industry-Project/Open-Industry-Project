// Physical regressions for repeated colliders and powered moving links.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { openCore } from '../../scripts/lib/core.mjs'
import { layout } from './02-index/trial.mjs'

const read = path => readFileSync(new URL(path, import.meta.url), 'utf8').replaceAll('\r\n', '\n')
const json = path => JSON.parse(read(path))
const target = process.argv.includes('--general') ? 'general' : 'linked'
const api = await openCore()
async function ask(op, args) {
  const reply = await api.request({ op, ...args })
  assert.ok(reply.ok, op + ' ' + JSON.stringify(reply.error))
  return reply.value
}

async function compile(manifest, behavior) {
  const result = await ask('compilePart', { manifest, behavior })
  assert.ok(result.package, JSON.stringify(result.diagnostics))
  return result.package
}

async function open(packages, placements, stProgram) {
  const parts = placements.map(([id, , position, params = {}], i) =>
    ({ id, type: 'part', packageId: packages[i].id, position, rotationY: 0, params }))
  const project = { name: packages[0].name, version: 9, simHz: 100, stScanMs: 10,
    stProgram, packages, scene: { version: 4, parts } }
  const { session, repairs } = await ask('open', { project })
  assert.deepEqual(repairs, [])
  const validation = await ask('validate', { session })
  assert.ok(validation.valid, JSON.stringify(validation))
  return session
}

async function quarterTurn(behavior) {
  const dial = await compile(json('02-index/manifest.json'), behavior)
  const box = await compile(json('../parts/box/rig.json'), read('../parts/box/behavior.oips'))
  const session = await open([dial, box], layout, read('02-index/control.st'))
  const { plan } = await ask('plan', { session, backend: target })
  const { run, backend } = await ask('start', { session, plan })
  assert.equal(backend, target)
  await ask('step', { session, run, steps: 145 })
  const frame = await ask('frame', { session, run })
  const i = frame.partIds.indexOf('pack')
  assert.ok(i >= 0)
  const [x, y, z] = frame.positions.slice(i * 3, i * 3 + 3)
  const angleDeg = frame.tags.machine.AngleDeg
  assert.ok(Math.abs(angleDeg - 90) < 0.1)
  await ask('close', { session })
  return { angleDeg, cartonM: [x, y, z], horizontalErrorM: Math.hypot(x, z + 0.4) }
}

async function poweredDeck(moving, running) {
  // Start at rest, then measure the same second of base motion and belt travel.
  const manifest = json('04-telescope/manifest.json')
  const chute = manifest.geometry.links.find(link => link.name === 'chute')
  chute.offset = [0, -0.02, 0]
  delete chute.rotation
  manifest.geometry.links = [chute]
  manifest.conveyor = { surface: 'belt', speedParam: 'speed' }
  if (!moving) manifest.geometry.joints = []
  const machine = await compile(manifest, [
    'oip Probe {',
    '  param speed: number = 0.2;',
    moving ? '  input extend: bool = "Extend";' : '',
    '  input run: bool = "BeltRun";',
    '  component surfaceDrive { runTagParam: "run", speedParam: "speed" };',
    '  geometry { frame "slider"; }',
    moving ? '  joint "boom" = move(extend, 0.9, 1.8);' : '',
    '}',
  ].join('\n'))
  const box = await compile(json('../parts/box/rig.json'), read('../parts/box/behavior.oips'))
  const session = await open([machine, box], [
    ['machine', null, [0, 1, 0]],
    ['pack', null, [0, 1.1, 0], { length: 0.2, width: 0.2, height: 0.2, mass: 1 }],
  ], `VAR_OUTPUT BeltRun, Extend : BOOL; END_VAR
      VAR Tick : INT; END_VAR
      Tick := Tick + 1;
      Extend := Tick > 20;
      BeltRun := ${running ? 'Extend' : 'FALSE'};`)
  const { plan } = await ask('plan', { session, backend: target })
  const { run, backend } = await ask('start', { session, plan })
  assert.equal(backend, target)
  await ask('step', { session, run, steps: 121 })
  const frame = await ask('frame', { session, run })
  const index = frame.partIds.indexOf('pack')
  assert.ok(index >= 0 && frame.positions[3 * index + 1] > 1.09)
  await ask('close', { session })
  return frame.positions[3 * index]
}

try {
  const copies = read('02-index/behavior.oips')
  const separate = copies
    .replace('repeat 2 by (0,0,0.24);', '; box "guideB" (0.28,0.08,0.02) at (0.4,0.04,0.12) parent "dial";')
    .replace('repeat 2 by (0.24,0,0);', '; box "fenceB" (0.02,0.08,0.22) at (0.52,0.04,0) parent "dial";')
  assert.match(separate, /box "guideB"/)
  assert.match(separate, /box "fenceB"/)
  const named = await quarterTurn(separate)
  const repeated = await quarterTurn(copies)
  console.log('02 at step 145', { named, repeated })
  assert.ok(named.horizontalErrorM < 0.025 && repeated.horizontalErrorM < 0.025)
  named.cartonM.forEach((v, i) => assert.ok(Math.abs(v - repeated.cartonM[i]) < 0.002))

  const belt = await poweredDeck(false, true)
  const base = await poweredDeck(true, false)
  const both = await poweredDeck(true, true)
  console.log('04 carton travel in metres', { belt, base, both })
  // The acceleration transient grows with initial slip.
  assert.ok(belt > 0.17 && belt < 0.21)
  assert.ok(base > 0.43 && base < 0.51)
  assert.ok(both > 0.60 && both < 0.71 && Math.abs(both - base - belt) < 0.05)

  if (target === 'linked') await checkOverrides()
} finally {
  await api.dispose()
}

async function checkOverrides() {
  const wrapper = await compile(json('../parts/stretch-wrapper/rig.json'), read('../parts/stretch-wrapper/behavior.oips'))
  for (const params of [{ rpm: 24 }, { standHeight: 2 }]) {
    const session = await open([wrapper], [['wrap', null, [0, 0, 0], params]], '')
    const checked = await ask('validate', { session, backend: 'linked' })
    console.log('10 stock wrapper', { params, checked })
    if (params.rpm) assert.ok(checked.valid, JSON.stringify(checked))
    else {
      assert.equal(checked.valid, false)
      assert.equal(checked.diagnostics[0].code, 'linked_binding')
      assert.match(checked.errors[0], /wrap.*standHeight/)
    }
    await ask('close', { session })
  }
}
