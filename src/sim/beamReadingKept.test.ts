import initContacts from './contactModule'
import { describe, expect, it } from 'vitest'
import type { FrameBeamHit } from '../core/frame'
import { clearPackages } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import type { BeamEmitter } from './cargoSensing'
import { buildPackage } from './buildPackage'
import { FrameWireEncoder } from './frameWire'
import { type CargoRegistry, GRID_MIN_ROWS } from './cargoRegistry'
import type { SensorRegistry } from './sensorRegistry'
import { SimWorld } from './world'

const Contacts = await initContacts()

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
        { name: 'ahead', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], lamps: [{ name: 'led', emissive: [1, 0, 0] }], beam: { range: 10 } },
        { name: 'side', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam: { range: 4, axis: [1, 0, 0] } },
      ],
      joints: [],
      bounds: { length: 0.1, width: 0.1, top: 0.4 },
    },
  },
  "definePart({ lamps: ['led'], react(ctx){ const hit = ctx.sense('ahead').hit; ctx.lamps.led = hit; ctx.writeTag('seen', hit) } })",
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
  return new SimWorld(Contacts, res.scene)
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
      // A second frame inspection must not wake every parked eye.
      const frame = w.frame(true)
      expect(w.frame(true).positions.buffer).toBe(frame.positions.buffer)
      w.step()
      expect(visits).toBe(first)
      expect(w['cargo'].changes.full).toBe(count === GRID_MIN_ROWS)
      w.grabBody(id)
      w.setGrabbedPose(id, [0, 0.3, 1], [0, 0, 0, 1])
      w.step()
      expect(w.behaviorTagWrites().seen).toBe(true)
      if (count >= GRID_MIN_ROWS) expect(visits).toBe(first)
      else expect(visits - first).toBeLessThanOrEqual(2)
    } finally {
      w.dispose()
    }
  })

  it.each([1, GRID_MIN_ROWS])('wakes overlapping beams again after they park with %i boxes', count => {
    const w = world(false, Math.max(5, count))
    try {
      for (let i = 1; i < count; i++) w.spawnBoxAt(20 + i, 3, 1, 0.1, 0.1, 0.1)
      const id = w.spawnBoxAt(20, 3, 1, 0.1, 0.1, 0.1)
      for (let i = 0; i < 8; i++) w.step()
      w.grabBody(id)
      // The four side rays start at -11 through -14 and point along +X.
      for (const x of [-10.5, 20, -10.5]) {
        w.setGrabbedPose(id, [x, 0.3, 0], [0, 0, 0, 1])
        w.step()
        const hits = w.frame().beamHits!
        for (let i = 1; i <= 4; i++) expect(hits['far' + i]!.side!.hit).toBe(x < 0)
        for (let i = 0; i < 4; i++) w.step()
      }
    } finally {
      w.dispose()
    }
  })

  it('shares the product pose table with sensors across snapshot growth, reset and split', () => {
    const w = world()
    try {
      const cargo = w['cargo']
      w.spawnBoxAt(0, 0.3, 2, 0.1, 0.1, 0.1)
      w.spawnBoxAt(0, 0.3, 1, 0.1, 0.1, 0.1)
      for (let i = 0; i < 2048; i++) w.spawnBoxAt(20 + i % 80, 1, Math.floor(i / 80), 0.1, 0.1, 0.1)
      const before = w.frame(true)
      const load = cargo.joinRows([0, 1])!
      const rows = cargo.stepSnapshot()
      const columns = cargo.motionColumns()
      expect(columns.positions.length).toBe(2050 * 3)
      expect(columns.positions[5]).toBe(rows[9])
      expect(rows[9]).toBeCloseTo(1)
      const first = fresh(w)
      expect(first.ahead!.hit).toBe(true)
      w.step()
      expect(w.frame().beamHits!.eye).toEqual(first)
      cargo.resetSnapshot()
      const next = fresh(w)
      w.step()
      expect(w.frame().beamHits!.eye).toEqual(next)
      cargo.splitUnit(load)
      expect(cargo.stepSnapshot()[9]).toBeCloseTo(cargo.motionColumns().positions[5]!)
      const split = fresh(w)
      w.step()
      expect(w.frame().beamHits!.eye).toEqual(split)
      expect(before.positions[5]).toBeCloseTo(1)
    } finally { w.dispose() }
  })

  it('grows the installed sensor kernel past 4096 rows and rebuilds a live sensor layout', () => {
    const w = world()
    try {
      expect(w['sensors'].native).toBeDefined()
      w.step()
      for (let i = 0; i < 4096; i++) w.spawnBoxAt(20 + i % 80, 1, Math.floor(i / 80), 0.1, 0.1, 0.1)
      w.spawnBoxAt(0, 0.3, 2, 0.1, 0.1, 0.1)
      w.step()
      expect(w.frame().beamHits!.eye!.ahead!.hit).toBe(true)
      const eye = { id: 'eye', type: 'part' as const, packageId: twoBeams.id, rotationY: 0, params: {} }
      w.updateScene({ version: SCENE_VERSION, packages: [twoBeams], parts: [
        { ...eye, position: [5, 0, 0] }, { ...eye, id: 'second', position: [0, 0, 0] },
      ] })
      w.step()
      const hits = w.frame().beamHits!
      expect(hits.eye!.ahead!.hit).toBe(false)
      expect(hits.second!.ahead!.hit).toBe(true)
      w.setPilotBody([5, 0, 1])
      w.step()
      expect(w.frame().beamHits!.eye!.ahead!.distance).toBeCloseTo(0.7)
      w.setPilotBody(null)
      w.step()
      expect(w.frame().beamHits!.eye!.ahead!.hit).toBe(false)
    } finally { w.dispose() }
  })

  it('clears a previous click when a single ray wakes on distance alone', () => {
    const eye = buildPackage({
      id: 'acme.single', name: 'Single',
      geometry: {
        kind: 'rig', joints: [], bounds: { length: 0.1, width: 0.1, top: 0.4 },
        links: [{ name: 'lens', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0.3, 0], beam: { range: 3 } }],
      },
    }, `definePart({ interactive: true, react(ctx) {
      ctx.writeTag('clicked', ctx.used())
      ctx.writeNumber('distance', ctx.sense('lens').distance)
      ctx.writeTag('enabled', ctx.readTag('Enable'))
    } })`)
    clearPackages()
    const scene = validateScene({ version: SCENE_VERSION, packages: [eye], parts: [
      { id: 'eye', type: 'part', packageId: eye.id, position: [0, 0, 0], rotationY: 0, params: {} },
    ] })
    if (!scene.ok) throw new Error(scene.errors.join(', '))
    const w = new SimWorld(Contacts, scene.scene)
    try {
      const id = w.spawnBoxAt(0, 0.3, 1, 0.1, 0.1, 0.1)
      w.grabBody(id)
      for (let i = 0; i < 6; i++) w.step()
      w.usePart('eye')
      w.step()
      const clicked = w.behaviorTagWrites()
      expect(clicked.clicked).toBe(true)
      w.setGrabbedPose(id, [0, 0.3, 1.001], [0, 0, 0, 1])
      w.step()
      expect(w.behaviorTagWrites().clicked).toBe(false)
      expect(w.behaviorTagWrites().distance).toBeGreaterThan(clicked.distance as number)
      expect(w.frame().beamHits!.eye).toEqual(fresh(w))
      w.setBehaviorInputTags({ Enable: true })
      w.step()
      expect(w.behaviorTagWrites().enabled).toBe(true)
    } finally {
      w.dispose()
    }
  })

  it('publishes distance changes while keeping the lamp until the beam clears', () => {
    const w = world()
    try {
      const encoder = new FrameWireEncoder()
      const id = w.spawnBoxAt(0, 0.3, 1, 0.1, 0.1, 0.1)
      w.grabBody(id)
      const move = (x: number, z: number) => {
        w.setGrabbedPose(id, [x, 0.3, z], [0, 0, 0, 1])
        w.step()
        return w.publicationFrame(true, encoder).records
      }
      expect(move(0, 1).lamps).toEqual({ eye: { led: true } })
      const moved = move(0, 1.001)
      expect(moved.recordsKept).toContain('lamps')
      expect(moved.recordPatches?.beamHits?.set).toEqual(w.frame().beamHits)
      expect(move(2, 2).recordPatches?.lamps?.set).toEqual({ eye: { led: false } })
    } finally {
      w.dispose()
    }
  })

  it('wakes a parked eye on a mark, distance change, replacement and exit', () => {
    clearPackages()
    const station = (name: string, code: string) => buildPackage({
      id: 'acme.' + name, name,
      geometry: { kind: 'rig', links: [
        { name: 'lens', shape: { kind: 'frame' }, offset: [0, 0, 0], beam: { range: 4 } },
      ], joints: [] },
    }, code)
    const writer = station('writer', `definePart({ step(ctx) {
      if (ctx.readTag('Mark')) ctx.markHit('lens', 'checked', true)
    } })`)
    const reader = station('reader', `definePart({ react(ctx) {
      const reading = ctx.sense('lens')
      ctx.writeTag('Checked', !!reading.marks?.checked)
      ctx.writeTag('Blocked', reading.hit)
      ctx.writeNumber('Distance', reading.distance)
    } })`)
    const packages = [writer, reader]
    const res = validateScene({ version: SCENE_VERSION, packages, parts: packages.map(pkg => ({
      id: pkg.id, type: 'part', packageId: pkg.id, position: [0, 1, 0], rotationY: 0, params: {},
    })) })
    if (!res.ok) throw new Error('scene')
    const w = new SimWorld(Contacts, res.scene)
    try {
      const first = w.spawnBoxAt(0, 1, 1, .1, .1, .1)
      const other = w.spawnBoxAt(2, 1, 1, .1, .1, .1)
      w.grabBody(first)
      w.grabBody(other)
      const move = (id: number, x: number, z: number) => w.setGrabbedPose(id, [x, 1, z], [0, 0, 0, 1])
      const settle = () => {
        for (let i = 0; i < 5; i++) w.step()
        expect(w['sensors'].native!['watchedHits'].size).toBe(1)
      }
      settle()
      expect(w.behaviorTagWrites()).toMatchObject({ Blocked: true, Checked: false })
      move(first, 0, 2)
      w.step()
      expect(w.behaviorTagWrites().Distance).toBeCloseTo(1.9)
      settle()
      move(first, 2, 1)
      move(other, 0, 2)
      w.step()
      const eye = w['bus'].behaviors.find(b => b.partId === reader.id)!
      expect(eye.beamBoxes?.lens?.id).toBe(other)
      settle()
      w.setBehaviorInputTags({ Mark: true })
      w.step()
      expect(w.behaviorTagWrites().Checked).toBe(true)
      w.setBehaviorInputTags({ Mark: false })
      settle()
      move(other, 2, 2)
      w.step()
      expect(w.behaviorTagWrites()).toMatchObject({ Blocked: false, Checked: false })
    } finally { w.dispose() }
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

  it('discards a saved distance across full grid updates and reuses the settled reading', () => {
    const w = world()
    try {
      for (let i = 0; i < GRID_MIN_ROWS; i++) w.spawnBoxAt(20 + i, 1, 1, 0.1, 0.1, 0.1)
      const sensors = w['sensors'], cargo = w['cargo']
      const ray: BeamEmitter = { ...sensors.beamsOf('eye')![0]!, origin: [20, 3, 1], dir: [0, -1, 0], range: 4 }
      const read = (prev?: FrameBeamHit) => sensors.castBeam(ray.origin, ray.dir, 4, prev, ray)
      const first = read()
      expect(first.hit).toBe(true)
      let full = false
      let last = first
      for (let i = 0; i < 180; i++) {
        w.step()
        last = read(last)
        full ||= cargo.gridRefitAll
        expect(last).toEqual(sensors.castBeam(ray.origin, ray.dir, 4))
      }
      expect(full).toBe(true)
      expect(cargo.gridRefitAll).toBe(false)
      expect(last.distance).toBeGreaterThan(first.distance)
      expect(read(last)).toBe(last)
    } finally { w.dispose() }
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

it.each([undefined, 'array'])('uses one spatial lookup per group (%s) and matches separate casts after a re-aim', link => {
  const w = world()
  try {
    for (let i = 0; i < GRID_MIN_ROWS; i++) w.spawnBoxAt(20 + i, 0.2, 0, 0.1, 0.1, 0.1, 0, 1, [1, 1, 1])
    w.spawnBoxAt(0, 0.3, 1, 0.2, 0.2, 0.2, 0, 1, [1, 0, 0])
    const { sensors, cargo } = w as unknown as Inside & { cargo: CargoRegistry }
    const [base, other] = sensors.beamsOf('eye')!
    const rays = Array.from({ length: 12 }, (_, i) => ({
      ...base!, link, name: 'array#' + i, origin: [0, 0.3 + i * 0.1, 0] as [number, number, number],
    }))
    const emitters = [...rays, other!]
    const near = cargo.rowsNear.bind(cargo)
    let queries = 0
    Object.defineProperty(cargo, 'rowsNear', { value(...args: Parameters<typeof near>) {
      queries++
      return near(...args)
    } })
    for (const moved of [false, true]) {
      if (moved) rays[0]!.origin = [1, 0.3, 0]
      const expected = rays.map(e => sensors.castBeam(e.origin, e.dir, e.range))
      expect(expected[0]!.hit).toBe(!moved)
      queries = 0
      const batch = sensors.beamCandidates(emitters, 0)
      const split = moved && !link
      expect(batch.end).toBe(split ? 1 : rays.length)
      let group = batch
      expect(rays.map((e, i) => {
        if (i === group.end) group = sensors.beamCandidates(emitters, i)
        return sensors.castBeam(e.origin, e.dir, e.range, undefined, e, group)
      })).toEqual(expected)
      expect(queries).toBe(1)
    }
  } finally { w.dispose() }
})
