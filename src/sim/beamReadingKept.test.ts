import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import type { FrameBeamHit } from '../core/frame'
import { clearPackages } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import { GRID_MIN_ROWS } from './cargoRegistry'
import type { SensorRegistry } from './sensorRegistry'
import { SimWorld } from './world'

const Jolt = await initJolt()

// A beam's reading is the same object from step to step until the beam reads something new, and so is the part's
// record of its beams (SimWorld.tickBehaviors, castBeamRows). The readings must still be what a cast with nothing
// to compare against gives.

interface Inside {
  sensors: SensorRegistry
}

const twoBeams = buildPackage(
  {
    id: 'acme.twobeams',
    name: 'Two beams',
    geometry: {
      kind: 'rig',
      links: [
        { name: 'ahead', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam: { range: 10 } },
        { name: 'side', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam: { range: 4, axis: [1, 0, 0] } },
      ],
      joints: [],
      bounds: { length: 0.1, width: 0.1, top: 0.4 },
    },
  },
  "definePart({ react(ctx){ ctx.writeTag('seen', ctx.sense('ahead').hit) } })",
)

function world(withSpawner = false, eyes = 1): SimWorld {
  clearPackages() // SimWorld registers the scene's embedded packages itself
  const packages = [twoBeams]
  const parts = [{ id: 'eye', type: 'part', packageId: twoBeams.id, position: [0, 0, 0], rotationY: 0, params: {} }]
  // Keep eye last so its tag is the one the test reads.
  for (let i = 1; i < eyes; i++) parts.unshift({ ...parts[0]!, id: 'far' + i, position: [-10 - i, 0, 0] })
  if (withSpawner) {
    const source = buildPackage({
      id: 'acme.source', name: 'Source',
      geometry: { kind: 'rig', links: [{ name: 'root', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
    }, "definePart({ step(ctx){ if (ctx.readTag('Spawn')) ctx.spawn({ offset: [0, 0.3, 1], size: [0.2, 0.2, 0.2] }) } })")
    packages.push(source)
    parts.unshift({ id: 'source', type: 'part', packageId: source.id, position: [0, 0, 0], rotationY: 0, params: {} })
  }
  const res = validateScene({
    version: SCENE_VERSION,
    packages,
    parts,
  })
  if (!res.ok) throw new Error('scene')
  return new SimWorld(Jolt, res.scene)
}

/** what each beam reads now, cast with no earlier reading to hand back */
function fresh(w: SimWorld): Record<string, FrameBeamHit> {
  const s = (w as unknown as Inside).sensors
  const out: Record<string, FrameBeamHit> = {}
  for (const e of s.beamsOf('eye')!) out[e.name] = s.castBeam(e.origin, e.dir, e.range)
  return out
}

describe('a beam reading is kept until the beam reads something new', () => {
  it.each([1, GRID_MIN_ROWS])('skips distant movement and wakes on entry with %i moving boxes', count => {
    const w = world(false, count)
    try {
      // All rows move each step. Above the sparse change limit only the full snapshot is available.
      for (let i = 1; i < count; i++) w.spawnBoxAt(20 + i, 3, 1, 0.1, 0.1, 0.1)
      const id = w.spawnBoxAt(20, 3, 1, 0.1, 0.1, 0.1)
      const sensors = (w as unknown as Inside).sensors
      const near = sensors.nothingNear.bind(sensors)
      let visits = 0
      Object.defineProperty(sensors, 'nothingNear', {
        value: (...args: Parameters<typeof near>) => {
          visits++
          return near(...args)
        },
      })
      for (let i = 0; i < 8; i++) w.step()
      const first = visits
      expect(first).toBeGreaterThan(0)
      for (let i = 0; i < 8; i++) w.step()
      expect(visits).toBe(first)
      expect(w['cargo'].changes.full).toBe(count === GRID_MIN_ROWS)
      w.grabBody(id)
      w.setGrabbedPose(id, [0, 0.3, 1], [0, 0, 0, 1])
      w.step()
      expect(w.behaviorTagWrites().seen).toBe(true)
      expect(visits - first).toBeLessThanOrEqual(2)
    } finally {
      w.dispose()
    }
  })

  it('sees cargo spawned by an earlier behavior in the same step', () => {
    const w = world(true)
    try {
      for (let i = 0; i < 8; i++) w.step()
      expect(w.behaviorTagWrites().seen).toBe(false)
      w.setBehaviorInputTags({ Spawn: true })
      w.step()
      expect(w.behaviorTagWrites().seen).toBe(true)
    } finally {
      w.dispose()
    }
  })

  it('skips cargo above the beams and sees it fall through them in the same floor cell', () => {
    const w = world()
    try {
      for (let i = 0; i < GRID_MIN_ROWS; i++) w.spawnBoxAt(20 + i, 0.2, 0, 0.1, 0.1, 0.1, 0, 1, [1, 1, 1])
      w.spawnBoxAt(0, 2, 1, 0.08, 0.08, 0.08, 0, 1, [1, 0, 0])
      const sensors = (w as unknown as Inside).sensors
      const cast = sensors.castBeam.bind(sensors)
      let casts = 0
      Object.defineProperty(sensors, 'castBeam', {
        value: (...args: Parameters<typeof cast>) => {
          casts++
          return cast(...args)
        },
      })
      w.step()
      const first = casts
      expect(first).toBeGreaterThan(0)
      for (let i = 0; i < 5; i++) w.step()
      expect(casts).toBe(first)
      let blocked = false
      for (let i = 0; i < 120; i++) {
        const want = fresh(w)
        w.step()
        const got = w.frame().beamHits!.eye!
        expect(got).toEqual(want)
        if (got.ahead!.hit) blocked = true
      }
      expect(blocked).toBe(true)
      expect(w.behaviorTagWrites().seen).toBe(false)
    } finally {
      w.dispose()
    }
  })

  it('keeps the record and each reading while nothing is in the beams', () => {
    const w = world()
    w.step()
    const first = w.frame().beamHits!.eye!
    expect(first).toEqual({ ahead: { hit: false, distance: 10, color: [0, 0, 0] }, side: { hit: false, distance: 4, color: [0, 0, 0] } })
    for (let i = 0; i < 5; i++) w.step()
    const later = w.frame().beamHits!.eye!
    expect(later).toBe(first)
    expect(later.ahead).toBe(first.ahead)
    w.dispose()
  })

  it('replaces the reading of the beam that changed, and only that one', () => {
    const w = world()
    w.step()
    const clear = w.frame().beamHits!.eye!
    w.spawnBoxAt(0, 0.3, 1, 0.2, 0.2, 0.2, 0, 10, [1, 0, 0]) // in the beam ahead, at the lens height
    w.step()
    const blocked = w.frame().beamHits!.eye!
    expect(blocked).not.toBe(clear)
    expect(blocked.ahead!.hit).toBe(true)
    expect(blocked.ahead!.color).toEqual([1, 0, 0])
    expect(blocked.side).toBe(clear.side)
    expect(clear.ahead).toEqual({ hit: false, distance: 10, color: [0, 0, 0] }) // the old reading was not written over
    w.dispose()
  })

  it('reads what a cast with nothing to compare against reads, on every step of a box falling through and settling', () => {
    const w = world()
    w.spawnBoxAt(0, 1.2, 1, 0.2, 0.2, 0.2, 0, 10, [0, 1, 0]) // above the beam ahead: it falls through it to the floor
    w.spawnBoxAt(2, 0.3, 0.05, 0.2, 0.2, 0.2, 0.4, 10, [0, 0, 1]) // in the side beam, turned, so its distance moves as it lands
    let records = 0
    let last: unknown
    for (let i = 0; i < 180; i++) {
      const want = fresh(w) // the step casts its beams before it moves anything
      w.step()
      const got = w.frame().beamHits!.eye!
      expect(got).toEqual(want)
      if (got !== last) records++
      last = got
    }
    // it changed while the boxes moved and stopped changing once they came to rest
    expect(records).toBeGreaterThan(2)
    expect(records).toBeLessThan(180)
    w.dispose()
  })
})
