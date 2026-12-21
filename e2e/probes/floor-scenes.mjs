import { resolve } from 'node:path'
import { factory } from '../../scripts/bench-factory/line.mjs'
import { distIsBuilt, serveDist } from '../_edge-server.mjs'
import { frames } from '../_viewport.mjs'
import { sceneSettled } from '../_settle.mjs'

// Serve archived production builds on distinct origins under one GPU lease.
export async function floorBuilds(url, servers) {
  async function serve(root) {
    const dist = resolve(root)
    if (!distIsBuilt(dist)) throw Error('Missing reference build in ' + dist)
    const server = await serveDist(0, '127.0.0.1', dist)
    servers.push(server)
    return 'http://localhost:'+server.port+'/app/'
  }
  const { OIP_REFERENCE_DIST, OIP_BEFORE_DIST } = process.env
  const targets = []
  if (OIP_REFERENCE_DIST) targets.push(['three', await serve(OIP_REFERENCE_DIST)])
  if (OIP_BEFORE_DIST) targets.push(['before', await serve(OIP_BEFORE_DIST)])
  targets.push(['rust', url], ['off', url])
  return targets
}

// Shared by the visual check and the production timing sweep. Positions and
// targets are in metres. Keep the eye fixed when testing subpixel pans.
export const rollerBank = [-6, 4.7, 2.9, 1.1, .9, 1.5]
const scissors = [1.35, .72, 4.4, 0, .41, 0]
const hall = [16, 1.3, 10, -6, -.491, -14]
const ceiling = [-2, 3, 8, -1, -2, 3]
const close = [.26, .39, 1.84, 0, .08, -.18]
const belt = [1.5, 1.3, 5, 0, .33, 0]
const partition = [-13, .72, -14, -13, .2, -20]
const canopy = [50, .74, -11, 12, -6.5, 1]
const underBank = [1.6, .51, 20.95, 1.8, .07, 20]
const lowBank = [0, .14, 20.55, -3.3, .3, 19.9]
const above = [0, .32, 4, 0, -.9, 0]
const door = [3, 1.48, -10, 0, .42, -20]

export const views = {
  line: {
    scissors,
    grazing: [-2.2, .24, 3.7, -.45, .014, 0],
    ground: [3, .105, 3.8, .1, -.158, 0],
    caster: [-.5, .61, 1.82, -1.03, .13, 0],
    smooth: scissors, matte: scissors, restored: scissors,
  },
  rollers: {
    roller: [1.8, .64, 4, 0, .33, 0],
    underside: [1.7, .3, 2.3, .6, .159, 0],
    rollA: close, rollB: close, held: close,
  },
  fence: {
    fence: [1.28, 1.5, 5, 0, .52, 0],
    mesh: [1, .3, 4, 0, .073, 0],
  },
  shell: {
    wall: [-8, 1.3, -5, -9, .2, -20],
    brace: [-10, .6, -11, -10, -.8, -19],
    hall, ceiling, door,
    sill: [0, .62, -16, 0, -.55, -20],
    dim: hall, dimLamp: ceiling, bright: hall, brightLamp: ceiling,
    reset: hall,
    outside: [35, 10, 35, 0, 0, 0],
    cutaway: [4, 39, 3, 0, 0, 0],
    back: hall,
    open: door, closed: door,
    noRoof: ceiling, bare: hall, noWalls: ceiling,
  },
  annex: {
    longWall: [-8, 1.3, -5, -9, .2, -20],
    longCeiling: ceiling,
    midCeiling: [98, 3, 88, 99, -2, 83],
    farCeiling: [198, 3, 168, 199, -2, 163],
  },
  canopy: {
    deck: canopy, roofFinish: canopy, unlitDeck: canopy,
  },
  columns: { column: [-2, 1.12, 6, -5, .5, 0] },
  turned: { turned: [3, 2.1, 5, -12, 1, 6] },
  raised: {
    enters: [0, .32, 4, 0, .072, 0],
    edge: [0, .32, 4, 0, -.27, 0],
    above,
    left: [-1.25, .15, 3.6, -1.25, -.5, 0],
    right: [1.25, .15, 3.6, 1.25, -.5, 0],
    returns: [0, .32, 4, 0, .072, 0],
    isolated: above,
  },
  partition: { screened: partition, exposed: partition, rescreened: partition },
  moving: { belt, t1: belt, t3: belt, t5: belt },
  hidden: { hidden: [1.28, 1.5, 5, 0, .52, 0] },
  large: {
    facility: [17, 1.05, 25, 2, -.649, -2],
    inside: [26, 8.5, 25, 0, .5, -2],
    top: [4, 39, 3, 0, 0, 0],
    underBank, lowBank, polishedBank: underBank, polishedLow: lowBank,
    polishedMid: [0, .37, 20.55, -3.3, .53, 19.9],
  },
}

// A timing run can select a single view without visiting the preceding one.
const polished = { floorRoughness: .03 }, dim = { brightness: .4 }, bright = { brightness: 1.8 }
const edits = {
  polishedBank: polished, polishedLow: polished, polishedMid: polished,
  smooth: polished, matte: { floorRoughness: .93 }, restored: { floorRoughness: .35 },
  dim, dimLamp: dim, bright, brightLamp: bright, reset: { brightness: 1 },
  open: { openDoors: ['2:0', '2:1'] }, closed: { openDoors: [] },
  isolated: { wallsVisible: false, roofVisible: false },
  exposed: { wallsVisible: false }, rescreened: { wallsVisible: true },
  roofFinish: { floorRoughness: .08 }, unlitDeck: { roofVisible: false },
  noRoof: { roofVisible: false }, bare: { wallsVisible: false, roofVisible: false }, noWalls: { wallsVisible: false, roofVisible: true },
}

export function pose([px, py, pz, tx, ty, tz], pan = 0, pitch = 0) {
  const x = tx - px, y = ty - py, z = tz - pz
  const d = Math.hypot(x, z), k = Math.cos(pitch) - Math.sin(pitch)*y/d
  return {
    px, py, pz,
    tx: px + (x*Math.cos(pan) - z*Math.sin(pan))*k,
    ty: py + y*Math.cos(pitch) + d*Math.sin(pitch),
    tz: pz + (z*Math.cos(pan) + x*Math.sin(pan))*k,
  }
}

export function warehouse({ scene, production }, lookup) {
  const { store, getPackage } = lookup ? { getPackage: lookup } : window.__oip
  const { scene: current, bundledPackages } = store?.getState() ?? {}
  const packages = new Map()
  const large = scene === 'large' || !!production
  const long = scene === 'canopy'
  const turned = scene === 'turned'
  const rules = [
    { wall: 'B', run: 1, gap: 1, count: 2, start: 1, doorCount: 1, trailer: false },
    { wall: 'dock_door', run: 1, gap: 1, count: 1, start: 2, doorCount: 2, trailer: true },
    { wall: 'personnel_door', run: 1, gap: 1, count: 1, start: 4, doorCount: 1, trailer: false },
    { wall: 'A', run: 1, gap: 1, count: 3, start: 5, doorCount: 1, trailer: true },
  ]
  const parts = [{
    id: 'bld_1', name: 'Warehouse', type: 'building', locked: true,
    position: turned ? [8, .8, -3] : [0, 0, 0], rotationY: turned ? Math.PI/2 : 0,
    params: {
      lengthSections: long ? 12 : large ? 10 : 5, widthSections: large ? 7 : 4, heightSections: 1,
      columnSpacing: scene === 'columns' ? 2 : 0, rules, brightness: 1, backgroundColor: '#9fb1c4',
      floorVisible: scene !== 'hidden', wallsVisible: !long, roofVisible: true,
    },
  }]
  const usePackage = packageId => {
    if (packages.has(packageId)) return packages.get(packageId)
    const pkg = bundledPackages?.find(p => p.id === packageId) ?? getPackage(packageId)
    if (!pkg) throw Error('Missing ' + packageId)
    packages.set(packageId, pkg)
    return pkg
  }
  const add = (name, position, props = {}) => {
    const packageId = 'oip.' + name
    const pkg = usePackage(packageId)
    const defaults = {}
    for (const [key, spec] of Object.entries(pkg.params ?? {})) {
      if (spec && 'default' in spec) defaults[key] = spec.default
    }
    parts.push({ id: 'unit_' + parts.length, type: 'part', packageId, position, rotationY: 0, params: { ...defaults, ...props } })
  }
  if (scene === 'annex') {
    // Keep the near corner fixed. Move the far corner by whole roof bays.
    parts[0].position = [100, 0, 80]
    Object.assign(parts[0].params, { lengthSections: 25, widthSections: 20 })
  } else if (scene === 'raised') {
    add('shape', [0, 1.5, 0], { length: 1, width: .48, height: .6, color: '#f42219' })
  } else if (scene === 'partition') {
    add('shape', [-13, .1, -20.8], { length: 3, width: .4, height: 1.5, color: '#f42219' })
  } else if (scene === 'moving') {
    add('belt-conveyor', [-4, .52, .2], {
      segments: [[8, 0]], width: .95, speed: .85, fpmUnits: false, runTag: 'Run',
      legs: true, standHeight: .52, rightGuard: false, leftGuard: false,
    })
    const box = { length: .75, width: .65, height: .76, mass: 4 }
    add('box', [-1.9, .91, .2], box)
    add('box', [-.4, .91, .2], { ...box, color: '#399bfc' })
    add('six-axis-robot', [1.24, 0, -1.85], { commandTag: 'Target', executeTag: 'Move' })
  } else if (scene === 'line') {
    add('flex-conveyor', [-4, .8, 0], { standHeight: .8 })
    add('roller-conveyor', [0, .9, -3.3], { length: 7, standHeight: .9 })
    add('fence', [1, 0, -5.4], { length: 10 })
  } else if (scene === 'rollers') {
    add('roller-conveyor', [0, .9, 0], { length: 6, standHeight: .9 })
    add('fence', [-.3, 0, -3], { length: 8 })
  } else if (scene === 'fence' || scene === 'hidden') {
    add('fence', [0, 0, 0], { length: 8 })
  } else if (production) {
    // Centre the hall on the 100 lanes from the headless factory benchmark.
    parts[0].position = [43, 0, 26.4]
    parts[0].params.rules = rules.slice(0, 2)
    for (const p of production.parts) {
      usePackage(p.packageId)
      parts.push(p)
    }
  } else if (large) {
    for (let i = 0; i < 400; i++) {
      add('roller-conveyor', [(i%20 - 9.5)*3.5, .9, (Math.floor(i/20) - 9.5)*2.1], { standHeight: .9, length: 3 })
    }
  }
  if (lookup) return { parts, packages: [...packages.values()] }
  store.loadScene({ version: current.version, parts, packages: [...packages.values()] })
  if (production || scene === 'rollers') {
    store.loadStProgram(production?.program ?? 'VAR_OUTPUT Run : BOOL; END_VAR Run := TRUE;', { scanMs: 10 })
    store.setSimHz(60)
  }
  if (scene === 'moving') {
    store.loadStProgram(`
      VAR_OUTPUT Run, Move : BOOL; Target : INT; END_VAR
      VAR tick : INT; END_VAR
      Run := TRUE;
      tick := (tick + 1) MOD 360;
      IF tick < 180 THEN Target := 1; ELSE Target := 2; END_IF;
      Move := (tick MOD 180) < 10;
    `, { scanMs: 10 })
    store.setSimHz(60)
  }
  store.setState({ selectedIds: [] })
  return parts.length
}

export async function settle(page) {
  await sceneSettled(page)
  await page.evaluate(() => window.__oip.view.whenPartsRevealed())
  await page.waitForFunction(() => !window.__oip.assetsBusy() && !window.__oip.view.heldParts() &&
    !window.__oip.view.warming?.size && !window.__oip.view.warmQueue?.size)
  await frames(page, 3)
}

// The archived viewport updates its lamp texture on a timer, including
// on WebGL. A populated map can still belong to the previous hall.
function referenceLighting() {
  const layout = () => {
    const hall = window.__oip.store.getState().scene.parts.find(p => p.type === 'building')
    if (!hall || hall.params.floorVisible === false) return null
    const { lengthSections, widthSections, heightSections } = hall.params
    return [hall.position, hall.rotationY, lengthSections, widthSections, heightSections].join('/')
  }
  const previous = layout()
  const lamps = window.__oipFloorLamps
  const captures = window.__oipFloorProbe?.captures ?? 0
  const cube = window.__oip.view.getStats().backend === 'WebGPU'
  return () => {
    const next = layout()
    if (!next) return true
    const changed = previous !== next
    const map = window.__oipFloorLamps
    return map?.lampCells > 0 && (!changed || map !== lamps) &&
      (!cube || window.__oipFloorProbe?.captures > (changed ? captures : 0))
  }
}

export async function place(page, scene, reference = false) {
  const ready = reference && await page.evaluateHandle(referenceLighting)
  const production = scene === 'production' ? factory({ parts: 2000, cargo: 500, mode: 'production' }) : undefined
  const count = await page.evaluate(warehouse, { scene, production })
  await page.waitForFunction(n => window.__oip.store.getState().scene.parts.length === n, count)
  await settle(page)
  if (ready) {
    await page.waitForFunction(check => check(), ready)
    await ready.dispose()
    await frames(page, 2)
  }
}

export async function look(page, camera, mode = 'perspective') {
  await page.evaluate(({ camera: p, mode }) => {
    const { view } = window.__oip
    // The reference editor clamps orbit gestures below the horizon.
    // Let both renderers capture the same sightline under the rollers.
    if (window.__THREE__ && p.ty >= p.py) view.controls.maxPolarAngle = Math.PI
    view.setProjection(mode)
    view.setCameraPose(p, { instant: true })
  }, { camera, mode })
  await frames(page, 3)
  await page.waitForFunction(({ camera, mode }) => {
    const { view } = window.__oip
    const q = view.cameraPose()
    return view.projectionMode() === mode && Object.keys(camera).every(k => Math.abs(camera[k]-q[k]) < .0001)
  }, { camera, mode }, { timeout: 5000 })
}

export async function operate(page, name) {
  const patch = edits[name]
  if (patch) {
    await page.evaluate(patch => {
      const { store } = window.__oip
      const s = store.getState().scene
      const { params } = s.parts.find(p => p.type === 'building')
      if (Object.keys(patch).every(k => params[k] === patch[k])) return
      const parts = s.parts.map(p => p.type === 'building' ? { ...p, params: { ...p.params, ...patch } } : p)
      store.commit('Adjust warehouse', { ...s, parts })
    }, patch)
    if (patch.openDoors) {
      if (await page.evaluate(() => !!window.__THREE__)) {
        // The legacy door has no completion signal. Allow its full 1.3/s stroke.
        await page.waitForTimeout(1200)
      } else {
        await page.waitForFunction(t => {
          const { leaves } = window.__oip.view.session.warehouse
          return leaves.size === 2 && [...leaves.values()].every(l => l.amount === t)
        }, patch.openDoors.length ? 1 : 0)
      }
    }
    await settle(page)
  }
  if (name === 'held') await frames(page, 12)
  if (/^t\d+(?:\.\d+)?$/.test(name) || name === 'rollA' || name === 'rollB') {
    const time = name === 'rollA' ? 2/60 : name === 'rollB' ? 6/60 : Number(name.slice(1))
    const status = await page.evaluate(async until => {
      const { store, controller } = window.__oip
      if (!store.getState().running) {
        controller.run()
        controller.setPaused(true)
      }
      return controller.stepBy({ until })
    }, time)
    if (!status || Math.abs(status.simTime - time) > .0001) throw Error('Run missed second ' + time)
    await settle(page)
  }
}

// Observe the actual render passes without adding renderer hooks.
// Missing maps can leave a usable but untextured model in every comparison.
export function watchFloorPage(page, errors) {
  page.on('pageerror', e => errors.push(e.message))
  page.on('console', m => {
    if (/WebGL: INVALID|Error while parsing WGSL|While calling \[Device/.test(m.text())) errors.push(m.text())
  })
  page.on('response', response => {
    if (response.status() >= 400 && /^\/(models|textures)\//.test(new URL(response.url()).pathname)) {
      errors.push(response.status()+' '+response.url())
    }
  })
}

export function observe(gl) {
  localStorage.setItem('oip-web/tutorial-done', '1')
  if (gl) {
    Object.defineProperty(navigator, 'gpu', { value: undefined })
    return
  }
  const proto = GPUCommandEncoder.prototype
  const original = proto.beginRenderPass
  const copy = proto.copyTextureToTexture
  const counts = window.floorPasses = { shell: 0, mirror: 0, factory: 0, shadows: 0, fixed: 0, copies: 0 }
  proto.copyTextureToTexture = function(src, dst, size) {
    if (src.texture.format === 'depth24plus' && dst.texture.format === 'depth24plus') counts.copies++
    return Reflect.apply(copy, this, [src, dst, size])
  }
  proto.beginRenderPass = function(d) {
    if (d.label === 'Shadow map') counts.shadows++
    if (d.label === 'Stationary shadows') counts.fixed++
    if (d.label === 'Warehouse elevations') counts.shell++
    if (d.label === 'Reflected equipment') counts.mirror++
    if (d.label === 'Factory') counts.factory++
    return Reflect.apply(original, this, [d])
  }
}
