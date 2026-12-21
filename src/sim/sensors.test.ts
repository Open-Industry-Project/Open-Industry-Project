/// <reference types="vite/client" />
import { shippedBehavior } from './shippedParts.node'
import initContacts from './contactModule'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { CARGO_KIND_BOX } from '../core/frame'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import type { PackageManifest, PartMaterial, PartPackageGeometry } from '../core/parts/partPackage'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { SceneJSON } from '../core/types'
import type { BodyHolds } from './bodyHolds'
import { buildPackage } from './buildPackage'
import type { CargoRegistry } from './cargoRegistry'
import type { PilotCapsule } from './pilotCapsule'
import { SensorRegistry } from './sensorRegistry'
import { SimWorld } from './world'
import type { LiveBox } from './worldTypes'
import { ZoneWatches } from './zoneWatches'

const Contacts = await initContacts()

const RIGS = import.meta.glob('../../examples/parts/*/rig.json', { eager: true, import: 'default' }) as Record<
  string,
  { id: string; name: string; geometry: PartPackageGeometry; materials?: PartMaterial[]; conveyor?: PackageManifest['conveyor'] }
>

function buildShipped(folder: string) {
  const m = RIGS[`../../examples/parts/${folder}/rig.json`]!
  return buildPackage(
    { id: m.id, name: m.name, geometry: m.geometry, ...(m.materials ? { materials: m.materials } : {}), ...(m.conveyor ? { conveyor: m.conveyor } : {}) },
    shippedBehavior(folder),
  )
}

// A part whose beams all read clear, with no cargo near any of them, casts none on that step
// (SensorRegistry.nothingNear). What every sensor reads and writes must be what it reads and writes when every beam is
// cast on every step.
describe('beams with nothing near them', () => {
  afterEach(() => clearPackages())

  function register(folder: string): string {
    const pkg = buildShipped(folder)
    registerPackage(pkg)
    return pkg.id
  }

  /** `crowd`: a floor of parked boxes away from the belt, enough of them that the floor grid answers what is near
   *  (cargoRegistry.ts GRID_MIN_ROWS); a few stand by the far row of eyes. */
  function run(castAllBeams: boolean, crowd = false): { trace: string; casts: number } {
    clearPackages()
    const belt = register('belt-conveyor')
    const sensor = register('diffuse-sensor')
    const parts: unknown[] = [{ id: 'belt', type: 'part', packageId: belt, position: [0, 1, 0], rotationY: 0, params: { fpmUnits: false, runTag: 'Run', speedTag: 'Speed' } }]
    // eyes around the belt facing every way, so boxes pass through some beams and never come near others, and a row
    // far from everything
    let k = 0
    for (const x of [-0.6, 0, 0.6, 1.2]) {
      for (const [z, rot] of [[-0.5, 0], [0.5, Math.PI], [-0.5, Math.PI / 2], [0.5, -Math.PI / 2]] as const) {
        parts.push({ id: `eye${k}`, type: 'part', packageId: sensor, position: [x, 1.25, z], rotationY: rot, params: { tag: `Eye${k}` } })
        k++
      }
    }
    for (let i = 0; i < 6; i++) parts.push({ id: `far${i}`, type: 'part', packageId: sensor, position: [30 + i, 1.25, 0], rotationY: 0, params: { tag: `Far${i}` } })
    const w = new SimWorld(Contacts, { version: SCENE_VERSION, parts } as unknown as SceneJSON, { castAllBeams })
    w.setBehaviorDrivenTags(['Run', 'Speed'])
    w.setBehaviorInputTags({ Run: true, Speed: 0.6 })
    const sensors = (w as unknown as { sensors: { castBeam: (...a: unknown[]) => unknown } }).sensors
    const cast = sensors.castBeam.bind(sensors)
    let casts = 0
    Object.defineProperty(sensors, 'castBeam', {
      value: (...a: unknown[]) => {
        casts++
        return cast(...a)
      },
    })
    if (crowd) {
      for (let i = 0; i < 80; i++) w.spawnBoxAt(-40 + (i % 10) * 0.6, 0.2, -3 + Math.floor(i / 10) * 0.6, 0.2, 0.15, 0.2, 0, 5, [0, 0, 1])
      for (let i = 0; i < 3; i++) w.spawnBoxAt(30.4 + i * 2, 1.25, 0.1, 0.2, 0.15, 0.2, 0, 5, [0, 0, 1])
    }
    const lines: string[] = []
    for (let i = 0; i < 700; i++) {
      // boxes set down on the belt one after another, and one dropped beside it
      if (i === 5 || i === 120 || i === 260) w.spawnBoxAt(-1.2, 1.3, 0, 0.2, 0.15, 0.2, 0, 5, [1, 0, 0])
      if (i === 180) w.spawnBoxAt(0.3, 1.6, 0.45, 0.2, 0.15, 0.2, 0, 5, [0, 1, 0])
      w.step()
      const f = w.frame()
      lines.push(JSON.stringify([w.behaviorTagWrites(), f.beamHits ?? null]))
    }
    w.dispose()
    return { trace: lines.join('\n'), casts }
  }

  it('read what they read when every beam is cast, and are not cast', () => {
    const quiet = run(false)
    const all = run(true)
    // the run is one where beams are blocked and cleared, or it proves nothing
    expect(all.trace).toMatch(/"hit":true/)
    expect(all.trace).toMatch(/"Eye\d+":true/)
    expect(all.trace).toMatch(/"Eye\d+":false/)
    expect(quiet.trace).toBe(all.trace)
    expect(quiet.casts).toBeLessThan(all.casts / 2)
  })

  it('the same with enough cargo that the floor grid says what is near a beam', () => {
    const quiet = run(false, true)
    const all = run(true, true)
    expect(all.trace).toMatch(/"Eye\d+":true/)
    expect(quiet.trace).toBe(all.trace)
    expect(quiet.casts).toBeLessThan(all.casts / 2)
  })
})

describe('the shipped colour and laser sensors', () => {
  const packages = ['color-sensor', 'laser-sensor'].map(buildShipped)
  let world: SimWorld

  beforeEach(() => {
    clearPackages()
    // Both lenses look along +Z at y=0.5. Place their fronts on the same z=0 plane.
    const res = validateScene({
      version: SCENE_VERSION,
      packages,
      parts: [
        { id: 'laser', type: 'part', packageId: 'oip.laser-sensor', position: [0, 0.405, -0.074], rotationY: 0,
          params: { enableComms: true, maxRange: 3, distanceTag: 'Distance' } },
        { id: 'color', type: 'part', packageId: 'oip.color-sensor', position: [0, 0.4, -0.037], rotationY: 0,
          params: { enableComms: true, maxRange: 3, colorTag: 'Code' } },
      ],
    })
    if (!res.ok) throw new Error('Invalid sensor scene')
    world = new SimWorld(Contacts, res.scene)
  })

  afterEach(() => {
    world?.dispose()
    clearPackages()
  })

  function sample(distance: number | null, code: number) {
    world.step()
    const frame = world.frame()
    const range = distance ?? 3
    for (const id of ['laser', 'color']) {
      const beam = frame.beamHits?.[id]?.lens
      expect(beam?.hit, id).toBe(distance !== null)
      expect(beam?.distance, id).toBeCloseTo(range, 5)
    }
    expect(frame.tags?.laser?.Distance).toBeCloseTo(range, 5)
    expect(frame.tags?.color?.Code).toBe(code)
    return frame.beamHits!.color!.lens!
  }

  it('reports the nearest face and colour on every step as successive boxes leave the beam', () => {
    // A white box is a real hit with code zero. Only an empty beam returns the full range.
    const boxes = [
      { z: 0.5, color: [1, 0, 0], code: 1 },
      { z: 1, color: [1, 1, 1], code: 0 },
      { z: 1.5, color: [0, 1, 0], code: 2 },
      { z: 2, color: [0, 0, 1], code: 3 },
    ] as const
    const ids = boxes.map(({ z, color }) => {
      const id = world.spawnBoxAt(0, 0.5, z, 0.125, 0.125, 0.125, 0, 10, [...color])
      world.grabBody(id)
      return id
    })
    for (const [i, { z, color, code }] of boxes.entries()) {
      expect(sample(z - 0.125, code).color).toEqual(color)
      world.setGrabbedPose(ids[i]!, [1, 0.5, z], [0, 0, 0, 1])
    }
    sample(null, 0)
  })

  it('switches between the pilot and cargo on the first step after each change', () => {
    world.spawnBoxAt(0, 0.5, 2, 0.2, 0.2, 0.2, 0, 10, [1, 0, 0])
    world.setPilotBody([0, 0, 1])
    sample(0.7, 0)
    world.setPilotBody(null)
    sample(1.8, 1)
    world.setPilotBody([0, 0, 2.75])
    sample(1.8, 1)
  })

  it('measures the curved side of the pilot and clears beyond the 0.3 m radius', () => {
    // At x=0.18 the half chord is sqrt(0.3² - 0.18²) = 0.24 m.
    world.setPilotBody([0.18, 0, 1])
    sample(0.76, 0)
    world.setPilotBody(null)
    sample(null, 0)
    world.setPilotBody([0.301, 0, 1])
    sample(null, 0)
  })
})

describe('sensor zones', () => {
  const zone = { name: 'deck', cx: 0, cy: 0, cz: 0, hx: 1, hy: 1, hz: 1, cos: 1, sin: 0 }

  it('counts product, unit and mark ages independently of the cargo carried by the pilot', () => {
    const clock = { step: 100 }
    const zones = new ZoneWatches(clock, 10)
    const boxes = [1, 2, 3].map<Partial<LiveBox>>(id => ({
      id, kind: CARGO_KIND_BOX, product: 'case', spawnTime: id,
      load: id === 1 ? 'tray' : null, marks: { labelled: id !== 2, skipped: false },
    }))
    const snap = new Float32Array(boxes.flatMap(() => [0, 0, 0, 0, 0, 0, 1]))
    const cargo = { changes: { revision: 1 }, stepSnapshot: () => snap } as unknown as CargoRegistry
    let carried = 3
    const holds = {
      personHeld: (b: LiveBox) => b.id === carried,
      gripHeld: (b: LiveBox) => b.id === 1,
    } as BodyHolds
    const sensors = new SensorRegistry(cargo, boxes as LiveBox[], holds, {} as PilotCapsule, clock, 10, zones)
    expect(sensors.countZone(zone)).toBe(2)
    expect(sensors.lastZoneAge).toBe(17)
    expect(sensors.lastZoneMix).toEqual({
      products: { case: { n: 2, age: 17, held: 1 }, tray: { n: 1, age: 9, held: 1 } },
      kinds: { box: { n: 2, age: 17, held: 1 } },
    })
    expect(sensors.lastZoneMarks).toEqual({ labelled: 1 })
    carried = 0
    clock.step = 110
    expect(sensors.countZone(zone)).toBe(3)
    expect(sensors.lastZoneAge).toBe(27)
    expect(sensors.lastZoneMarks).toEqual({ labelled: 2 })
  })

  it('keeps per-run membership and ordered exit logs across watch edits', () => {
    const watches = new ZoneWatches({ step: 10 }, 10)
    const other = new ZoneWatches({ step: 10 }, 10)
    const exits = { part: 'scale', link: 'deck', exit: true, logOnly: true }
    const events: number[] = []
    watches.onZoneLog = other.onZoneLog = ({ cargo }) => events.push(cargo)
    watches.watchZones([exits])
    watches.sampleZone('scale', zone, [7, 2, 9])
    other.watchZones([exits])
    other.sampleZone('scale', zone, [31])
    watches.watchZones([{ ...exits, exit: false, cargo: 35 }, exits])
    watches.sampleZone('scale', zone, [2, 35])
    other.sampleZone('scale', zone, [])
    expect(events).toEqual([35, 7, 9, 31])
  })

  it('copies the pending zone pause and ordered occupants without repeating arrivals', () => {
    const original = new ZoneWatches({ step: 30 }, 10)
    const enter = { part: 'scale', link: 'deck', exit: false }
    original.watchZones([enter, { ...enter, exit: true, logOnly: true }])
    original.sampleZone('scale', zone, [9, 2, 7])
    const restore = original.capture()
    original.sampleZone('scale', zone, [])
    for (let i = 0; i < 2; i++) {
      const other = new ZoneWatches({ step: 31 }, 10)
      const exits: number[] = []
      other.onZoneLog = hit => exits.push(hit.cargo)
      restore(other)
      expect(other.zoneHit).toMatchObject({ cargo: 9, t: 3 })
      other.zoneHit = undefined
      other.sampleZone('scale', zone, [2])
      expect(other.zoneHit).toBeUndefined()
      expect(exits).toEqual([9, 7])
      other.sampleZone('scale', zone, [2, 9])
      expect(other.zoneHit).toMatchObject({ cargo: 9, t: 3.1 })
    }
  })
})
