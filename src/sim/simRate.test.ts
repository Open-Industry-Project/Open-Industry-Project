import { shippedBehavior } from './shippedParts.node'
import type { PackageManifest } from '../core/parts/partPackage'
// Exercise both ends of the supported range and rates that do not divide common PLC periods.
// The palletizer runs at several rates in editor/demo/demoScenesSim.*hz.test.ts.

import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import type { PartMaterial, PartPackage, PartPackageGeometry } from '../core/parts/partPackage'
import { registerPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { DEFAULT_SIM_HZ, MAX_SIM_HZ, MIN_SIM_HZ, SCENE_VERSION, toSimRate } from '../core/types'
import type { PartInstance, SceneJSON, SdkPart, SimRate } from '../core/types'
import { buildPackage } from './buildPackage'
import { catchUpSteps } from './runHost'
import { PlcHost } from './plcHost'
import type { PlcWorldPort } from './plcHost'
import { SimWorld } from './world'

const Contacts = await initContacts()
const SLOW = { timeout: 60000 }

/** a spread across the range: both ends, rates that do not divide a second evenly, and the common ones */
const RATES: SimRate[] = [MIN_SIM_HZ, 75, 97, 144, 240, 500, MAX_SIM_HZ]

// the committed conveyor sources, registered exactly as world.test.ts does (the app builds them the same way)
const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<
  string,
  { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[] }
>
function loadPkg(dir: string): PartPackage {
  const manifest = RIGS[`../../examples/parts/${dir}/rig.json`]
  const behavior = shippedBehavior(dir)
  if (!manifest) throw new Error(`no committed part at examples/parts/${dir}`)
  const pkg = buildPackage(
    { id: manifest.id, name: manifest.name, geometry: manifest.geometry, ...(manifest.materials ? { materials: manifest.materials } : {}), ...((manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor ? { conveyor: (manifest as { conveyor?: PackageManifest['conveyor'] }).conveyor } : {}) },
    behavior,
  )
  registerPackage(pkg)
  return pkg
}
const ROLLER_PKG = loadPkg('roller-conveyor')
const BELT_PKG = loadPkg('belt-conveyor')

// SDK Roller Conveyor: centre origin, so the position is the bed centre
function roller(id: string, length: number, speed: number): SdkPart {
  const p = createSdkPart(ROLLER_PKG, id, [0, 0.75, 0], 0)
  Object.assign(p.params, { length, width: 0.6, speed, leftGuard: false, rightGuard: false })
  return p
}

// SDK Belt Conveyor: tail origin, so a bed centred on x=0 starts at -length/2
function belt(id: string, length: number, speed: number): SdkPart {
  const p = createSdkPart(BELT_PKG, id, [-length / 2, 0.75, 0], 0)
  Object.assign(p.params, { segments: [[length, 0]], width: 0.6, height: 0.5, speed, leftGuard: false, rightGuard: false, legs: false })
  return p
}

function scene(...parts: PartInstance[]): SceneJSON {
  return { version: SCENE_VERSION, parts }
}

function carry(hz: SimRate, bed: 'belt' | 'roller'): number {
  const speed = 0.5
  const friction = bed === 'belt' ? 0.6 : 0.3
  const acceleration = friction * 9.81
  const part = (bed === 'belt' ? belt : roller)('c1', 3, speed)
  Object.assign(part.params, { speedTag: 'Speed', fpmUnits: false, accelTime: 0, decelTime: 0, friction })
  const world = new SimWorld(Contacts, scene(part), { hz })
  try {
    world.spawnBoxAt(-1.3, 0.97, 0, 0.15, 0.2, 0.15)
    world.setBehaviorInputTags({ Speed: speed })
    const label = `${bed} at ${hz} Hz`
    const advance = () => {
      world.step()
      const f = world.frame()
      expect(f.count, label).toBe(1)
      return f.positions
    }
    // Landing can supply some or all of the pickup impulse. Allow a tick for contact timing.
    for (let i = 1; i < hz; i++) advance()
    const settledX = advance()[0]!
    const fallTime = Math.sqrt(2 * 0.02 / 9.81)
    const instantPickupX = -1.3 + speed * (1 - fallTime)
    const pickupLoss = speed ** 2 / (2 * acceleration)
    expect(settledX, label).toBeLessThanOrEqual(instantPickupX + speed / hz)
    expect(settledX, label).toBeGreaterThanOrEqual(instantPickupX - pickupLoss - speed / hz)

    let turnX = settledX
    let lateralOrHeightError = 0
    let cruiseError = 0
    let reverseError = 0
    for (let step = 1; step <= 3 * hz; step++) {
      if (step === 2 * hz + 1) world.setBehaviorInputTags({ Speed: -speed })
      const p = advance()
      lateralOrHeightError = Math.max(lateralOrHeightError, Math.abs(p[1]! - 0.95), Math.abs(p[2]!))
      if (step <= 2 * hz) {
        turnX = p[0]!
        cruiseError = Math.max(cruiseError, Math.abs(turnX - settledX - speed * step / hz))
        continue
      }
      // Friction brakes the box at mu*g until it matches the reversed surface.
      const t = (step - 2 * hz) / hz
      const slip = Math.min(t, 2 * speed / acceleration)
      const travel = speed * slip - acceleration * slip ** 2 / 2 - speed * (t - slip)
      reverseError = Math.max(reverseError, Math.abs(p[0]! - turnX - travel))
    }
    expect(lateralOrHeightError, label).toBeLessThan(0.001)
    expect(cruiseError, label).toBeLessThan(0.001)
    // A discrete acceleration step can shift the path by one tick of travel. Allow 0.1 mm for rounding.
    expect(reverseError, label).toBeLessThan(speed / hz + 0.0001)
    return turnX
  } finally {
    world.dispose()
  }
}

describe('toSimRate', () => {
  it('passes any whole rate in range', () => {
    for (const hz of [MIN_SIM_HZ, 61, 97, 144, 999, MAX_SIM_HZ]) expect(toSimRate(hz)).toBe(hz)
  })

  it('rounds to whole Hz and clamps into range', () => {
    expect(toSimRate(144.4)).toBe(144)
    expect(toSimRate(144.6)).toBe(145)
    expect(toSimRate(30)).toBe(MIN_SIM_HZ) // inside the band where heavy loads sink (docs/sim-clock.md)
    expect(toSimRate(-60)).toBe(MIN_SIM_HZ)
    expect(toSimRate(5000)).toBe(MAX_SIM_HZ)
  })

  it('reads anything that is not a finite number as the default', () => {
    for (const bad of [undefined, null, Number.NaN, Number.POSITIVE_INFINITY, '120', {}]) expect(toSimRate(bad)).toBe(DEFAULT_SIM_HZ)
  })
})

describe('catchUpSteps (the worker loop cap)', () => {
  it('gives every rate at least the same REAL-time headroom, and never a whole step more', () => {
    for (const hz of RATES) {
      for (const scale of [1, 2, 4, 8]) {
        const steps = catchUpSteps(scale, hz)
        const headroom = (3 * scale) / DEFAULT_SIM_HZ // seconds: 50 ms at 1x
        expect(steps / hz).toBeGreaterThanOrEqual(headroom - 1e-9)
        expect((steps - 1) / hz).toBeLessThan(headroom)
      }
    }
  })

  it('never drops below 3, so slow motion keeps the original headroom', () => {
    for (const hz of RATES) expect(catchUpSteps(0.5, hz)).toBeGreaterThanOrEqual(3)
  })
})

// a rig part whose only job is to report the ctx.dt it was handed
const DT_PROBE = buildPackage(
  {
    id: 'test.dt-probe',
    name: 'Dt probe',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] },
        { name: 'arm', parent: 'base', shape: { kind: 'box', size: [0.1, 0.1, 0.1] }, offset: [0, 0.2, 0] },
      ],
      joints: [{ name: 'j1', link: 'arm', type: 'revolute', axis: [0, 1, 0], min: -1, max: 1 }],
    },
  },
  `definePart({ joints: ['j1'], step(ctx) { ctx.writeNumber('Dt', ctx.dt) } })`,
)
registerPackage(DT_PROBE)

describe.each(RATES)('a world stepping at %i Hz', (hz) => {
  it('reports its rate and keeps exact sim time: two seconds is exactly 2 * hz steps', () => {
    const world = new SimWorld(Contacts, scene(), { hz })
    expect(world.hz).toBe(hz)
    for (let i = 0; i < hz * 2; i++) world.step()
    expect(world.frame().simTime).toBe(2)
    world.dispose()
  })

  it('hands every behavior a ctx.dt of exactly one step', () => {
    const probe = { id: 'p', type: 'part', packageId: DT_PROBE.id, position: [0, 0, 0], rotationY: 0, params: {} } as SdkPart
    const world = new SimWorld(Contacts, { version: SCENE_VERSION, parts: [probe], packages: [DT_PROBE] }, { hz })
    world.step()
    const dt = Object.values(world.frame().tags ?? {}).find((t) => 'Dt' in t)?.Dt
    expect(dt).toBeCloseTo(1 / hz, 12)
    world.dispose()
  })
})

for (const bed of ['belt', 'roller'] as const) {
  it(`tracks the drop, steady travel and friction-limited reversal on a ${bed} across step rates`, SLOW, () => {
    const positions = RATES.map(hz => carry(hz, bed))
    // The step containing first contact varies. The spread after 3 s must stay within 10 mm.
    expect(Math.max(...positions) - Math.min(...positions)).toBeLessThan(0.01)
  })
}

/** a stub SimWorld for PlcHost, as plcHost.test.ts drives it: behaviors "wrote" what the test staged */
class StubPort implements PlcWorldPort {
  writes: Record<string, number | boolean> = {}
  pushes: Record<string, number | boolean>[] = []
  // a world whose parts have stepped, so every interleave scans (the hold before the first step has its own test)
  stepCount = 1
  behaviorTagWrites(): Record<string, number | boolean> {
    return { ...this.writes }
  }
  setBehaviorInputTags(tags: Record<string, number | boolean>): void {
    this.pushes.push(tags)
  }
  get held(): Record<string, number | boolean> | undefined {
    return this.pushes[this.pushes.length - 1]
  }
}

const ECHO = 'VAR_INPUT Go : BOOL; END_VAR\nVAR_OUTPUT Run : BOOL; END_VAR\nRun := Go;\n'

describe.each(RATES)('the embedded PLC at %i Hz', (hz) => {
  it('scans at its own period in sim time, whatever the step', () => {
    const host = new PlcHost(ECHO, 0.01)
    const port = new StubPort()
    for (let i = 0; i < hz * 2; i++) host.interleave(port, 1 / hz)
    expect(Math.abs(host.snapshot().scansRun - 200)).toBeLessThanOrEqual(1)
    expect(host.snapshot().overruns).toBe(0)
  })

  it('reacts in exactly one step, so the I/O latency floor is 1 / hz', () => {
    // the point of a faster rate: the scan is already fast (1 ms), and the step is what the output waits on
    const host = new PlcHost(ECHO, 0.001)
    const port = new StubPort()
    host.interleave(port, 1 / hz) // before step 0: Go=false
    expect(port.held!.Run).toBe(false)
    port.writes = { Go: true } // a sensor edge written during step 0
    host.interleave(port, 1 / hz) // before step 1
    expect(port.held!.Run).toBe(true)
  })
})
