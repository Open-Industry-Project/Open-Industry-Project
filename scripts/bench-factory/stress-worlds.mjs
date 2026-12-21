// Build the larger fixtures separately so neither measurement includes the exporter.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { referenceLine } from '../../e2e/_reference.mjs'
import { declareBuiltIns } from '../lib/builtIns.mjs'
import { lockDownForParts } from '../lib/cliLockdown.mjs'
import { createServer } from '../lib/cliVite.mjs'
import { factory, kinds } from './line.mjs'

const out = resolve('apps/native/target/factory-bench')
const { values } = parseArgs({ options: { verify: { type: 'string' } } })
mkdirSync(out, { recursive: true })
const vite = await createServer()
try {
  await lockDownForParts(vite)
  const { failures, packages } = await declareBuiltIns(vite)
  assert.deepEqual(failures, [])
  const lookup = id => packages.find(pkg => pkg.id === id)
  const load = name => vite.ssrLoadModule('/src/' + name + '.ts')
  const { SCENE_VERSION } = await load('core/types/index')
  const { nativeGuided } = await load('sim/nativeGuided')
  const { nativePorts } = await load('sim/nativePlcPlan')
  const { prepareNativeWorld } = await load('sim/nativeWorldPlan')
  const { prepareScene, projectControllers, startProject } = await load('sim/projectRuntime')
  const hz = 60
  function save(name, plan, installed) {
    assert.equal(plan?.parts.length, installed)
    const data = JSON.stringify(plan)
    writeFileSync(resolve(out, name + '.world.json'), data)
    console.log(name, installed, 'parts,', Buffer.byteLength(data), 'bytes')
  }

  // The station program exceeds the expansion limit even at 500 stations.
  // The large guided fixtures measure the idle devices and their sensors.
  const reference = referenceLine({ stations: 5000 }, lookup)
  function guided(name, parts) {
    assert.equal(new Set(parts.map(p => p.id)).size, parts.length)
    const scene = { version: SCENE_VERSION, parts, packages: reference.packages }
    const plan = nativeGuided({ scene }, hz, null)
    assert.equal(plan?.guided.spec.eyes.length, parts.length / 2)
    assert.equal(plan.guided.spec.belts.length, parts.length / 2)
    assert.equal(new Set(plan.guided.spec.eyes.map(eye => eye.tag)).size, parts.length / 2)
    assert.equal(new Set(plan.guided.spec.belts.map(belt => belt.drive.run)).size, parts.length / 2)
    save(name, plan, parts.length)
  }
  guided('reference10000', reference.parts)

  const { parts, program } = factory({ parts: 10000, cargo: 2500, mode: 'congested' })
  const project = { scene: { version: SCENE_VERSION, parts }, packages: kinds.map(lookup), simHz: hz, stProgram: program, stScanMs: 10 }
  const { scene } = prepareScene(project)
  scene.packages = project.packages
  const { programs, driven, links } = projectControllers(scene, program, undefined, project.stScanMs)
  // The standalone CLI has no editor watch table.
  const queue = await prepareNativeWorld({ type: 'start', hz, scene }, [
    { type: 'setDrivenTags', tags: driven }, { type: 'runProgram', runs: programs },
  ], nativePorts(links, false))
  assert.ok(queue?.plc)
  assert.equal(queue.layout.stock.length, 2500)
  save('queue10000', queue, 10000)

  if (values.verify) {
    const result = JSON.parse(execFileSync(resolve(values.verify), [
      '--world', resolve(out, 'queue10000.world.json'), '--steps', '240',
    ], { windowsHide: true, encoding: 'utf8' }))
    assert.equal(result.products, 2500)
    assert.equal(result.nativePlcScans, 398)
    const { contactFactory } = await load('sim/engine')
    const contacts = await (await load('sim/contactModule')).default()
    const engine = startProject(contactFactory(contacts), project)
    try {
      const checks = []
      let first
      for (let step = 1; step <= 240; step++) {
        engine.step()
        if (step % hz) continue
        checks.push({ step, world: engine.world.stateHash(), plc: engine.controllerDigest(true) })
        const { count, positions } = engine.world.frame()
        assert.equal(count, 2500)
        first ??= positions.slice()
        let distance = 0
        for (let i = 0; i < count; i++) {
          assert.ok(positions[3 * i + 1] >= 1, 'Fallen cargo')
          distance += Math.abs(positions[3 * i] - first[3 * i])
        }
        assert.ok(distance / count <= 0.5, 'Queue failed to accumulate')
      }
      assert.deepEqual(result.checks, checks)
      console.log('PASS accumulation, matching native and Wasm checkpoints')
    } finally { engine.dispose() }
  }

  // Tile independent reference lines. Give the I/O names their own namespace.
  const tiles = Array.from({ length: 10 }, (_, tile) => reference.parts.map(part => ({
    ...part, id: 't' + tile + '_' + part.id,
    position: [part.position[0] + (tile % 5) * 240, part.position[1], part.position[2] + Math.floor(tile / 5) * 180],
    params: Object.fromEntries(Object.entries(part.params).map(([key, value]) =>
      [key, reference.packages.find(pkg => pkg.id === part.packageId).params[key]?.type === 'tag' && value
        ? 'T' + tile + '_' + value : value])),
  })))
  guided('guided100000', tiles.flat())
} finally {
  await vite.close()
}
