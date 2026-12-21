import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, expect, it } from 'vitest'
import type { PartPackage } from '../../src/core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../../src/core/types'
import { buildPackage, manifestOfPackage } from '../../src/sim/buildPackage'
import initContacts, { type ContactModule } from '../../src/sim/contactModule'
import { SimulationEngine } from '../../src/sim/engine'
import { lanes, pilot } from '../../src/sim/fixtures/oipPilots'
import { distribution } from '../bench-factory/line.mjs'
import { compiler, type Blade, type Build } from './rust-part/compiler'
import { mountBlade } from './rust-part/host'
import { compareSteps } from './rust-part/scale'

const source = readFileSync('scripts/verify-engine/rust-part/blade.rs', 'utf8')
let tools: Awaited<ReturnType<typeof compiler>>
let contacts: ContactModule[]
let oip: PartPackage
let original: Blade
let host: ReturnType<typeof mountBlade>

beforeAll(async () => {
  tools = await compiler()
  contacts = [await initContacts(), await initContacts()]
  oip = pilot('blade-stop', 'oip')
  original = (await tools.build(source, 'linked')).blade
  host = mountBlade(oip, original)
})
afterAll(() => {
  host?.dispose()
  tools?.dispose()
})

function start(pkg: PartPackage, cargo = false) {
  const scene: SceneJSON = cargo ? lanes(1, -1.2, 0.5) : { version: SCENE_VERSION, packages: [], parts: [] }
  scene.packages!.push(pkg)
  scene.parts.push({ type: 'part', packageId: pkg.id, id: 'stop', rotationY: 0, position: [0, 0.75, 0], params: { width: 0.6 } })
  const run = new SimulationEngine(contacts[0]!, scene, { hz: 60 })
  run.input({ type: 'setDrivenTags', tags: ['Raise'] })
  drive(run, false)
  run.step()
  return run
}
function drive(run: SimulationEngine, Raise: boolean) { run.input({ type: 'setTags', tags: { Raise } }) }
function height(run: SimulationEngine) { return run.world.frame().joints!.stop!.raise! }

it('swaps during travel, keeps working through invalid edits and preserves manual control', async () => {
  const run = start(host.pkg)
  try {
    const group = run.world['partGroups'].get('stop')!
    const body = group.bodies[0]!
    expect(body).toBeDefined()
    drive(run, true)
    const pending = tools.build(source.replace('0.15', '0.30'), 'linked')
    for (let i = 0; i < 4; i++) run.step()
    expect(height(run)).toBeCloseTo(0.04, 8)
    host.swap(run, (await pending).blade)
    run.step()
    expect(height(run)).toBeCloseTo(0.045, 8)
    await expect(tools.build(source.replace('0.15', 'missing'), 'linked')).rejects.toThrow(/missing/)
    await expect(tools.build(source.replace('version()', 'other()'), 'linked')).rejects.toThrow(/Incompatible/)
    run.input({ type: 'setDrivenTags', tags: [] })
    run.step()
    expect(height(run)).toBeCloseTo(0.05, 8)
    // Change the control law so retraction runs at one quarter of extension speed.
    const edited = source.replace('dt / TRAVEL_SECONDS;', 'dt / TRAVEL_SECONDS * if active { 1.0 } else { 0.25 };')
    host.swap(run, (await tools.build(edited, 'linked')).blade)
    run.input({ type: 'usePart', partId: 'stop' })
    run.step()
    expect(height(run)).toBeCloseTo(0.0475, 8)
    expect(run.world['partGroups'].get('stop')).toBe(group)
    expect(group.bodies[0]).toBe(body)
  } finally { host.swap(run, original); run.dispose() }
})

it('requires normal linking for a module with static data', async () => {
  const withData = source + '\n#[unsafe(no_mangle)] pub static TABLE: [u8; 4] = [1, 2, 3, 4];'
  const { blade } = await tools.build(withData, 'linked')
  expect(blade.version()).toBe(1)
  await expect(tools.build(withData, 'leaf')).rejects.toThrow(/Wasm|imports|symbols/)
})

it('matches the OIP Script joint and cargo trace with both Rust loaders', async () => {
  function crossing(pkg: PartPackage, blade?: Blade) {
    const run = start(pkg, true)
    try {
      if (blade) host.swap(run, blade)
      const trace = []
      for (let i = 1; i < 360; i++) {
        if (i === 1 || i === 210) drive(run, i === 1)
        run.step()
        const frame = run.world.frame()
        trace.push([frame.joints!.stop!.raise!, frame.positions[0]!])
        if (i === 160 || i === 209) expect(run.world.cargoContacts().get(frame.ids[0]!)).toContain('stop (collider)')
      }
      expect(run.world.frame().positions[0]).toBeGreaterThan(0.8)
      expect(run.world.physicsErrors.steps).toBe(0)
      return trace
    } finally { if (blade) host.swap(run, original); run.dispose() }
  }
  const control = crossing(oip)
  expect(crossing(host.pkg, original)).toEqual(control)
  expect(crossing(host.pkg, (await tools.build(source, 'leaf')).blade)).toEqual(control)
})

it('compares source writes through the first changed step on one moving blade', async () => {
  const modes: Build[] = ['linked', 'incremental', 'leaf']
  const totals = { oip: [] as number[], linked: [] as number[], incremental: [] as number[], leaf: [] as number[] }
  const builds = { linked: [] as number[], incremental: [] as number[], leaf: [] as number[] }
  const manifest = manifestOfPackage(oip)
  for (const pkg of [oip, host.pkg]) {
    const run = start(pkg)
    try {
      const body = run.world['partGroups'].get('stop')!.bodies[0]!
      expect(body).toBeDefined()
      // Interleave the Rust builds. All edits have distinct durations, including the five warmups per mode.
      for (let i = 0; i < 45 * modes.length; i++) {
        const mode = pkg === oip ? 'oip' : modes[i % modes.length]!
        const high = i % 2 === 0
        drive(run, high)
        const previous = height(run)
        const seconds = (0.16 + i / 1000).toFixed(3)
        const text = (mode === 'oip' ? oip.behavior : source).replace('0.15', seconds)
        const startMs = performance.now()
        if (mode === 'oip') {
          const { id, behavior, sdk } = buildPackage(manifest, await tools.saveScript(text))
          run.input({ type: 'reloadPackage', pkg: { id, behavior, sdk } })
        } else {
          const { blade, compilerMs } = await tools.build(text, mode)
          host.swap(run, blade)
          if (i >= 15) builds[mode].push(compilerMs)
        }
        run.step()
        if (i >= 15) totals[mode].push(performance.now() - startMs)
        expect(height(run)).toBeCloseTo(previous + (high ? 1 : -1) * 0.09 / (60 * Number(seconds)), 8)
        expect(run.world['partGroups'].get('stop')!.bodies[0]).toBe(body)
      }
    } finally { if (pkg === host.pkg) host.swap(run, original); run.dispose() }
  }
  const median = (ms: number[]) => ms.sort((a, b) => a - b)[ms.length / 2]
  for (const mode of ['oip', ...modes] as const) {
    const ms = totals[mode]
    console.log(mode, 'ms/edit', { samples: ms.length, under100: ms.filter(t => t < 100).length,
      ...(mode !== 'oip' && { compilerMedian: median(builds[mode]) }), p50: median(ms), ...distribution(ms) })
  }
})

it('compares 1,000 cycling blades on the same rigs', () => {
  compareSteps(contacts, oip, host.pkg)
})
