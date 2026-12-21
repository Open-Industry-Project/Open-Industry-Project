// Compare the live Rust scene compiler with the editor's contact and guided
// bindings. The fixture is generated locally from this checkout's catalog.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { cargoBin } from './build-engine.mjs'
import { declareBuiltIns } from './lib/builtIns.mjs'
import { bakeFolder } from './lib/projectLibrary.mjs'
import { lockDownForParts } from './lib/cliLockdown.mjs'
import { createServer } from './lib/cliVite.mjs'
import { loadProject } from './lib/projectLibrary.mjs'
import { rigPlacements } from './lib/rigPlacements.mjs'
import { structurePlacements } from './lib/structurePlacements.mjs'
import { stockPlacements } from './lib/stockPlacements.mjs'
import { motionPlacements } from './lib/motionPlacements.mjs'
import { stationPlacements } from './lib/stationPlacements.mjs'
import { branchPlacements } from './lib/branchPlacements.mjs'

const part = (kind, id, params = {}, position = [0, 0, 0], rotationY = 0) =>
  ({ type: 'part', id, packageId: 'oip.' + kind, position, rotationY, params })
const belt = (...args) => part('belt-conveyor', 'belt', ...args)
const roller = (...args) => part('roller-conveyor', 'roller', ...args)
const feed = (...args) => part('box-spawner', 'feed', ...args)
const yaw = 0.33
const short = { width: 0.8, segments: [[3.83, 0]] }
const authored = (kind, length, position, yaw = 0) => ({
  ...part(kind, 'custom', { length, width: 0.8 }, position, yaw),
  packageId: 'example.' + kind,
})
const scenes = {
  authoredPair: [belt(short, [0.085, 0.8, 0]), authored('accumulation-conveyor', 2, [5, 0.8, 0])],
  authoredOpening: [belt(short, [0.085, 0.8, 0]), authored('belt-transfer', 3, [2, 0.8, 1.91], Math.PI / 2)],
  authoredRails: [belt(short, [0.085, 0.8, 0]), authored('roller-conveyor', 3, [2, 0.8, 1.91], Math.PI / 2)],
  authoredRun: [belt(short, [0.085, 0.8, 0]), authored('roller-conveyor', 4, [6, 0.8, 0])],
  authoredHost: [authored('roller-conveyor', 4, [2, 0.8, 0]), belt({ segments: [[2.83, 0]], width: 0.8 }, [2, 0.8, 3.325], Math.PI / 2)],
  ...rigPlacements(part),
  ...structurePlacements(part),
  ...stockPlacements(part),
  ...motionPlacements(part),
  ...stationPlacements(part),
  ...branchPlacements(part),
  straight: [belt()],
  blade: [belt(short, [0.085, 0.8, 0]), feed({}, [0.5, 1.25, 0]),
    part('blade-stop', 'blade', { width: 0.8, active: true, tag: 'Block', raiseHeight: 0.07 }, [2, 0.8, 0])],
  mountedPusher: [belt(short, [0.085, 0.8, 0]), part('diverter', 'push', { divertDistance: 0.8 }, [2, 0.6, 1.4635])],
  facingDeck: [roller({ length: 4, width: 0.8 }, [2, 0.8, 0]), part('turntable-conveyor', 'table', { width: 1.2 }, [2, 0.8, -1.3], -Math.PI / 2)],
  indexedFeed: [belt({ ...short, runTag: 'Cell::Feed[12]' }, [0.085, 0.8, 0]),
    feed({ runTag: 'Release[2]', countTag: 'Line::Last[3].Count' }, [0.5, 1.25, 0]),
    part('push-button', 'button', { tag: 'Line::Control[7]' }, [1, 0.75, 2])],
  flat: [belt({ segments: [[3, 0]], width: 0.8, height: 0.21, friction: 0.41, guardHeight: 0.22, rightGuard: false }, [1, 0.8, 2], Math.PI / 3)],
  bare: [belt({ segments: [[2, 0], [1.5, 0]], width: 0.75, leftGuard: false, rightGuard: false })],
  incline: [belt({ segments: [[2, 11], [2, -11]], width: 0.8, height: 0.19 }, [1, 0.9, 0], -0.2)],
  bent: [belt({ segments: [[1, 0], [2, 13], [1, 0]], width: 0.8, guardHeight: 0.2 }, [0, 1, 0], 0.32)],
  bentFeed: [belt({ segments: [[1, 0], [2, 13], [1, -13]], width: 0.8 }, [0, 1, 0]), feed({}, [0.5, 1.5, 0])],
  open: [belt({ guardOpenings: [[1, 2, -1], [2, 3, 0]] }, [0, 0.7, 0])],
  roller: [roller({ length: 3.5, width: 0.9, guardHeight: 0.14, leftGuard: false, friction: 0.4 }, [0.2, 0.7, -0.3], Math.PI / 2)],
  skew: [roller({ length: 2.5, skew: 17, frameHeight: 0.14, guardHeight: 0.3 })],
  tilt: [roller({ length: 3.25, tiltDeg: 12, guardHeight: 0.23 }, [0, 1, 0], 0.3)],
  rollerHoles: [roller({ length: 5, guardOpenings: [[-1, 0.85, -1], [1, 2, 0], [3.5, 6, 1]] }, [1, 1, 2], -0.32)],
  descending: [roller({ length: 2.5, width: 0.71, tiltDeg: -8, skew: -13, guardHeight: 0.2 }, [1, 1.2, -2], -0.7)],
  reversed: [belt({ segments: [[1.7, -9], [2.1, 0]], guardOpenings: [[0.3, 1.2, 1]] }, [2.5, 1, 0], Math.PI)],
  yaw: [belt({ segments: [[5, 0]], width: 0.8 }, [1, 0.8, 1], Math.PI / 2), feed({}, [1, 1.25, 0.6], Math.PI / 2),
    part('diffuse-sensor', 'eye', { tag: 'Eye' }, [1.5, 0.78, -1], Math.PI)],
  diagonal: [belt({ segments: [[5, 0]], width: 1.3 }, [1, 0.8, 1], yaw),
    feed({}, [1 + 0.4 * Math.cos(yaw), 1.25, 1 - 0.4 * Math.sin(yaw)], yaw),
    part('diffuse-sensor', 'eye', { tag: 'Eye' }, [1.5, 0.78, -1], yaw)],
  skewedDrive: [roller({ length: 3.5, skew: -12, standHeight: 0.82, width: 1, runTag: 'Run', speed: 1.2 }, [0.1, 0.8, 0.3], -0.7)],
  instrumented: [
    roller({ length: 4.5, width: 1.2, skew: 10, fpmUnits: true, speedFpm: 287, speedFpmTag: 'SpeedFpm',
      runningTag: 'Running', velocityTag: 'Velocity', pulseTag: 'Pulse', encoderTag: 'Encoder', inchesPerPulse: 2 }, [2, 0.8, 0]),
    part('diffuse-sensor', 'eye', { tag: 'GateOpen', normallyClosed: true, maxRange: 1.25 }, [1.5, 0.9, 0.8], Math.PI / 2),
  ],
  measuredBelt: [belt({ ...short, fpmUnits: true, speedFpm: 192, speedAt30Fpm: 200, speedFpmTag: 'Frequency',
    runningTag: 'BeltActive', velocityTag: 'BeltVelocity', pulseTag: 'PulseCount', encoderTag: 'Travel', inchesPerPulse: 1.75 },
    [0.085, 0.8, 0]), feed({}, [0.5, 1.25, 0])],
  joined: [belt(short, [0.085, 0.8, 0]), roller({ width: 0.8 }, [6, 0.8, 0]), feed({}, [0.5, 1.25, 0])],
  parallel: [belt({ leftGuard: false }, [0, 0.8, -2]), roller({ rightGuard: false }, [2, 0.8, 2]), feed({}, [0.5, 1.25, -2]),
    part('box-spawner', 'feed2', {}, [0.5, 1.25, 2])],
  rollerPair: [roller({ length: 3, width: 0.8 }, [1.5, 0.8, 0]), part('roller-conveyor', 'rollerB', { length: 3, width: 0.8 }, [4.5, 0.8, 0]),
    feed({}, [0.5, 1.25, 0])],
  beltPair: [belt(short, [0.085, 0.8, 0]), part('belt-conveyor', 'beltB', short, [4.085, 0.8, 0]), feed({}, [0.5, 1.25, 0])],
  loaded: [belt(short, [0.085, 0.8, 0]), part('box', 'b1', {}, [2, 1.1, 0]), part('box', 'b2', {}, [1, 1.1, 0])],
  sideBelt: [belt(short, [0.085, 0.8, 0]), roller({ length: 3, width: 0.8, skew: 10 }, [2, 0.8, 1.91], Math.PI / 2)],
  sideRoller: [roller({ length: 4, width: 0.8, skew: 10 }, [2, 0.8, 0]), belt({ segments: [[2.83, 0]], width: 0.8 }, [2, 0.8, 3.325], Math.PI / 2)],
}

const target = resolve('engine/world/target')
const vite = await createServer()
try {
  await lockDownForParts(vite)
  const { packages, failures } = await declareBuiltIns(vite)
  if (failures.length) throw Error(JSON.stringify(failures))
  const load = path => vite.ssrLoadModule('/' + path + '.ts')
  const { nativeGuided } = await load('src/sim/nativeGuided')
  const { nativeScene } = await load('src/sim/nativeScene')
  const { captureLayout, worldBindings } = await load('src/sim/nativeWorldPlan')
  const { default: initContacts } = await load('src/sim/contactModule')
  const { SimWorld } = await load('src/sim/world')
  const { SCENE_VERSION } = await load('src/core/types/index')
  const { defaultBuilding } = await load('src/core/scene/scene')
  const { guidedCatalog } = await load('scripts/lib/nativeGuidedCatalog')
  const { contactCatalog } = await load('scripts/lib/nativeContactCatalog')
  const guidance = guidedCatalog()
  const catalog = { ...guidance, contact: await contactCatalog(packages) }
  const { registerPackage } = await load('src/core/parts/partRegistry')
  const examples = []
  for (const [kind, params] of Object.entries({
    'push-button': { emergencyStop: true, tag: 'Safety' },
    'vision-camera': { tiltDeg: 21, reach: 0.8 },
    'barcode-scanner': { codeMark: 'Serial', labelTag: 'SerialNo', countTag: 'Quantity', width: 1.3 },
    agv: { forkSpread: 0.62, waypoints: [], commandTag: 'GoTo' },
    'box-spawner': { boxesPerMinute: 90, countTag: 'Cartons' },
    'pallet-spawner': { palletsPerMinute: 75, countTag: 'Pallets' },
    'six-axis-robot': { scale: 0.85, speed: 100, commandTag: 'Job', doneTag: 'Complete' },
    'stretch-wrapper': { startTag: 'Wrap', inPositionTag: 'InPlace' },
    'pallet-dispenser': { capacity: 6, stock: 3, dispenseTag: 'Request' },
    'turntable-conveyor': { width: 1.2, rotationSpeedDeg: 30, angleTag: 'Angle' },
    'flex-conveyor': { width: 0.9, sideGuides: true, runTag: 'Drive' },
    gantry: { mode: 'follow', targetXTag: 'MoveX', actualXTag: 'PositionX' },
  })) {
    const source = packages.find(p => p.id === 'oip.' + kind)
    assert.ok(source)
    const pkg = { ...source, id: 'example.' + kind }
    registerPackage(pkg, true)
    examples.push(pkg)
    scenes['authored-' + kind] = [{ ...part(kind, 'custom', params, [2, 0, -1], 0.37), packageId: pkg.id }]
  }
  // Keep a stock belt in the button scene so the gate can also force
  // contact by disabling the catalog's guided recipes.
  scenes['authored-push-button'].push(belt(short, [0.085, 0.8, 0]))
  scenes.authoredFeed = [belt(short, [0.085, 0.8, 0]), {
    ...scenes['authored-box-spawner'][0], position: [0.5, 1.25, 0], rotationY: 0,
  }]
  for (const key of ['accumulation-conveyor', 'belt-transfer', 'roller-conveyor']) {
    const { pkg, error } = await bakeFolder(vite, resolve('examples/oip-script', key))
    assert.ok(pkg, error)
    registerPackage(pkg, true)
    examples.push(pkg)
  }
  const plan = { hz: 60, binding: { catalog, scene: { version: SCENE_VERSION } } }
  const module = await initContacts()
  const jam = await loadProject(vite, resolve('examples/projects/jam-detect'))
  if (jam.errors) throw Error(jam.errors.join('\n'))
  scenes.jam = jam.project.scene.parts
  scenes.fastGuided = scenes.measuredBelt
  scenes.fastContact = scenes.instrumented
  const dock = defaultBuilding('hall')
  dock.params.openDoors = ['2:0', '2:1']
  const warehouse = defaultBuilding('warehouse')
  warehouse.position = [13, 0.5, -22]
  warehouse.rotationY = -0.42
  Object.assign(warehouse.params, {
    lengthSections: 9, widthSections: 8, heightSections: 2, columnSpacing: 3,
    wallsVisible: false, floorVisible: false, roofVisible: false,
    rules: [
      { wall: 'dock_door', run: 1, gap: 0, count: 0, start: 0, doorCount: 2, trailer: false },
      { wall: 'personnel_door', run: 1, gap: 0, count: 1, start: 1, doorCount: 1, trailer: false },
      { wall: 'dock_door', run: 1, gap: 2, count: 2, start: 33, doorCount: 1, trailer: false },
    ],
    openDoors: ['0:1', '1:0', '2:0', '2:1', '9:0', '19:1', '26:0', '33:0', '33:0', '38:0'],
  })
  scenes.defaultShell = [defaultBuilding()]
  scenes.guidedDock = [dock, ...scenes.measuredBelt]
  scenes.largeHall = [scenes.instrumented[0], warehouse, scenes.instrumented[1]]
  scenes.guidedHall = [belt(short, [0.085, 0.8, 0]), warehouse, feed({}, [0.5, 1.25, 0])]
  const fixtures = []
  for (const [name, parts] of Object.entries(scenes)) {
    const used = new Set(parts.map(p => p.packageId))
    // Include the products used indirectly by feed controls as well.
    const library = packages.filter(p => used.has(p.id) || guidance.recipes.some(r => r.id === p.id))
    const authored = examples.filter(p => used.has(p.id))
    library.push(...authored)
    const scene = { version: SCENE_VERSION, parts, packages: library }
    const hz = name === 'fastGuided' ? 120 : name === 'fastContact' ? 1000 : 60
    const req = { scene: nativeScene(scene, authored.length > 0), commands: [], hz }
    const guided = nativeGuided({ scene, packages: library }, hz, null)
    const capture = captureLayout(module)
    const world = new SimWorld(capture.module, scene, { hz })
    try {
      const layout = capture.finish(world.contactWorldId)
      layout.facets.length = Math.max(0, ...layout.decks.map(([, base, count]) => base + count))
      const contact = worldBindings(world, { scene }, layout, null)
      if (name === 'instrumented') {
        assert.equal(guided, undefined)
        assert.equal(contact.parts[0].drive.fpm, true)
        assert.equal(contact.parts[0].drive.encoder.encoderKey, 'Encoder')
        assert.equal(contact.parts[0].drive.encoder.pulseKey, 'Pulse')
        assert.equal(contact.parts[1].ops[0].tag, 'GateOpen')
      }
      if (name === 'measuredBelt') assert.ok(guided?.guided.outputs.names.includes('Travel'))
      if (name === 'defaultShell') assert.deepEqual(contact.bodyMap.bld_1, [2, 3, 4, 5])
      if (name === 'guidedDock') {
        assert.deepEqual(contact.bodyMap.hall, [2, 3, 4, 5, 6, 7])
        assert.deepEqual(guided.guided.spec.solids.slice(0, 3).map(b => [b.x, b.hx]),
          [[-14.475, 10.725], [0, 0.75], [14.475, 10.725]])
      }
      if (name === 'largeHall' || name === 'guidedHall') {
        const slab = new Float32Array(Uint32Array.from(layout.bodies[0].words).buffer)
        assert.equal(slab[21], 78.40111541748047)
        assert.equal(slab[23], slab[21])
        assert.equal(contact.bodyMap.warehouse.length, 16)
        if (name === 'largeHall') assert.equal(guided, undefined)
        else {
          const walls = guided.guided.spec.solids.filter(b => b.id === 'warehouse')
          assert.equal(walls.length, 16)
          assert.deepEqual(walls[10], { id: 'warehouse', yaw: -0.42, friction: 0.5,
            x: 11.536479487102481, y: 12.5, z: -55.5090750052628, hx: 0.2, hy: 12, hz: 0.2 })
        }
      }
      fixtures.push({ name, req, guided, contact })
    } finally {
      world.dispose()
    }
  }
  mkdirSync(target, { recursive: true })
  writeFileSync(resolve(target, 'conveyor-bindings.json'), JSON.stringify({ plan, fixtures }))
} finally {
  await vite.close()
}
execFileSync(cargoBin, ['test', '--manifest-path', 'engine/world/Cargo.toml', '--locked', '--lib', 'editor_placement_parity', '--', '--ignored'], { stdio: 'inherit' })
