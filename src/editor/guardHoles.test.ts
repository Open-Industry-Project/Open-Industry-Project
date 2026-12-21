import { beforeEach, describe, expect, it } from 'vitest'
import { testFactory } from '../render/scene/fixture'
import { registerPackage } from '../core/parts/partRegistry'
import { hostSurfaceY } from '../core/guards/guardExtents'
import { computeSceneGuardHoles, deriveGuardHoles, beamSegments } from '../core/guards/guardHoles'
import { deriveGuardOpenings } from '../core/guards/guardOpenings'
import { beltGuardWalls } from '../core/guards/beltGuards'
import { guardHeightOf } from '../core/guards/guardHeight'
import { junctionOpeningRows } from '../core/junctionOpeningRows'
import { conveyorEndsOf } from '../core/parts/partGeometry'
import { createSdkPart } from '../core/scene/scene'
import { GUARD_HEIGHT, GUARD_HOLE_PANEL } from '../core/types'
import type { PartInstance, SdkPart } from '../core/types'
import { buildPackage } from '../sim/buildPackage'
import { evalPartGeometry } from '../core/geometry/geometryEval'
import { resolvePartParams } from '../core/parts/partScript'
import { bundledBehaviors, bundledManifests } from './parts/bundledExamples'

// Sensor-beam holes through conveyor side guards, derived from the scene (core/guards/guardHoles.ts) with the real bundled
// packages: a diffuse eye seated where its conveyorGuard mount snaps (lens 0.02 proud of the bed edge, origin 0.037
// behind it, 0.02 below the deck) must cut the guard it stands against and the far one its beam reaches.

const behaviors = bundledBehaviors()
const IDS = ['oip.roller-conveyor', 'oip.belt-conveyor', 'oip.curved-conveyor', 'oip.spur-conveyor', 'oip.diffuse-sensor']
const real = bundledManifests().filter((m) => IDS.includes(m.id)).map((m) => buildPackage(m, behaviors.get(m.id)!))
beforeEach(() => real.forEach((p) => registerPackage(p)))

const W = 1.524, HW = W / 2, Y = 1
const part = (id: string, packageId: string, position: [number, number, number], rotationY: number, params: Record<string, unknown>): PartInstance =>
  ({ id, type: 'part', packageId, name: id, position, rotationY, params } as unknown as SdkPart)
const roller = (params: Record<string, unknown> = {}): PartInstance => part('bed', 'oip.roller-conveyor', [0, Y, 0], 0, { length: 4, width: W, ...params })
/** an eye seated on the +Z guard at local x, facing in (−Z), its beam reaching `range` */
const eye = (id: string, x: number, range = W + 0.04, dy = -0.02): PartInstance =>
  part(id, 'oip.diffuse-sensor', [x, Y + dy, HW + 0.02 + 0.037], Math.PI, { maxRange: range })

describe('sensor-beam guard holes', () => {
  it('recuts the sheets without moving unrelated roller rows or resetting their spin', () => {
    const f = testFactory()
    const bed = roller()
    f.sync(bed, eye('eye', 1.2))
    const machine = f.machine('bed')
    const drive = machine.slots.find(m => m.piece.grain)!
    const panel = () => machine.slots.filter(m => {
      const link = m.piece.link
      if (!link || !machine.template.rig!.links[machine.template.indices.get(link)!]?.sideGuard) return false
      // Folded stock also has many triangles. Only the insert spans the cut.
      const { min, max, indices } = m.piece.mesh
      const width = Math.abs(m.piece.local[0]!) * (max[0] - min[0])
      return indices.length > 36 && Math.abs(width - GUARD_HOLE_PANEL) < 1e-6
    })
    const before = panel()
    expect(before).toHaveLength(2)
    for (const { piece, slot } of before) {
      // The bottom of each insert rests on the flange. A face flush
      // with its underside flickers when viewed from below.
      expect(slot.model[13]! + piece.mesh.min[1]).toBeCloseTo(Y, 6)
      expect(slot.model[13]! + piece.mesh.max[1]).toBeCloseTo(Y + GUARD_HEIGHT, 6)
    }
    expect(before[0]!.piece.local[12]).toBeCloseTo(1.2)
    f.advance(0.1, { conveyorSpeeds: { bed: 0.5 } })
    const bank = drive.slot.surface.roller!
    const phase = f.table.rollers.get(bank)
    expect(phase).not.toBe(0)
    f.sync(bed, eye('eye', 0.7))
    expect(f.machine('bed')).toBe(machine)
    expect(machine.slots.find(m => m.piece.grain)).toBe(drive)
    expect(panel()[0]!.piece.local[12]).toBeCloseTo(0.7)
    expect(panel()[0]!.piece.mesh).toBe(before[0]!.piece.mesh)
    f.sync(bed)
    expect(panel()).toHaveLength(0)
    expect(drive.slot.surface.roller).toBe(bank)
    expect(f.table.rollers.get(bank)).toBe(phase)
    f.advance(0.01, { conveyorSpeeds: { bed: 0.5 } })
    expect(f.table.rollers.get(bank)).not.toBe(phase)
    f.dispose()
  })

  it('a seated eye cuts the guard it stands against and the far one, where its beam crosses, at beam height', () => {
    const holes = deriveGuardHoles(roller(), beamSegments(eye('e', 1.2)))!
    expect(holes).not.toBeNull()
    expect(holes.right).toHaveLength(1)
    expect(holes.left).toHaveLength(1)
    for (const [x, y] of [...holes.left, ...holes.right]) {
      expect(x).toBeCloseTo(1.2, 3)
      expect(y).toBeCloseTo(0.08, 3) // lens 0.1 above the origin, seated 0.02 below the deck
    }
  })

  it('a beam too short to reach the far guard cuts only the near one', () => {
    const holes = deriveGuardHoles(roller(), beamSegments(eye('e', 0, 0.5)))!
    expect(holes.right).toHaveLength(1)
    expect(holes.left).toHaveLength(0)
  })

  it('a param merely named maxRange sets nothing: the beam reaches what it declares', () => {
    // the same eye with its beam's rangeParam taken away: its 10 m static range reaches the far guard whatever
    // maxRange says (the host must not read that name, a second way to bind the same thing)
    const pkg = real.find((p) => p.id === 'oip.diffuse-sensor')!
    if (pkg.geometry.kind !== 'rig') throw new Error('expected a rig')
    const links = pkg.geometry.links.map((l) => (l.beam ? { ...l, beam: { range: l.beam.range } } : l))
    registerPackage({ ...pkg, id: 'test.undeclared-eye', geometry: { ...pkg.geometry, links } })
    const undeclared = part('u', 'test.undeclared-eye', [0, Y - 0.02, HW + 0.02 + 0.037], Math.PI, { maxRange: 0.5 })
    expect(deriveGuardHoles(roller(), beamSegments(undeclared))!.left).toHaveLength(1)
  })

  it('a guard behind the eye is not cut: holes only lie along the beam', () => {
    // a second bed alongside, its left guard ~9 cm behind the eye's lens
    const behind = part('behind', 'oip.roller-conveyor', [0, Y, W + 0.12], 0, { length: 4, width: W })
    expect(deriveGuardHoles(behind, beamSegments(eye('e', 1.2)))).toBeNull()
    // while the bed it faces keeps both its holes
    const holes = computeSceneGuardHoles([roller(), behind, eye('e', 1.2)])
    expect(holes.get('bed')!.right).toHaveLength(1)
    expect(holes.get('bed')!.left).toHaveLength(1)
    expect(holes.has('behind')).toBe(false)
  })

  it('a guard the eye is tucked against from outside its bed (a merging spur) is not cut, however close', () => {
    // its left guard 2 cm behind the lens: inside the back extent, but the beam would leave that bed through it
    const spur = part('spur', 'oip.roller-conveyor', [0, Y, W + 0.0525], 0, { length: 4, width: W })
    expect(deriveGuardHoles(spur, beamSegments(eye('e', 1.2)))).toBeNull()
  })

  it("a spur's guards are holed along their own runs, which its splay offsets from the bed's ends", () => {
    // the shipped spur: length 2, front face splayed 30°, so its +Z guard runs to 1 + tan30°·HW (about 1.44) and its
    // −Z guard stops at 1 − tan30°·HW (about 0.56)
    const spur = part('spur', 'oip.spur-conveyor', [0, Y, 0], 0, { length: 2, width: W, angleFrontDeg: 30, angleBackDeg: 0 })
    const reach = 1 + Math.tan(Math.PI / 6) * HW
    // past the bed's end but on the long guard: holed there, and not on the short one, which ends before it
    const holes = deriveGuardHoles(spur, beamSegments(eye('e', 1.25)))!
    expect(holes.right.map(([x]) => x)).toEqual([1.25])
    expect(holes.left).toEqual([])
    // past the long guard's own end: nothing to hole
    expect(deriveGuardHoles(spur, beamSegments(eye('e', reach + 0.1)))).toBeNull()
  })

  it('a beam over the guard top cuts nothing, and a lowered guard is not cut', () => {
    expect(deriveGuardHoles(roller(), beamSegments(eye('e', 0, W + 0.04, 0.2)))).toBeNull()
    const holes = deriveGuardHoles(roller({ rightGuard: false }), beamSegments(eye('e', 0)))!
    expect(holes.right).toHaveLength(0)
    expect(holes.left).toHaveLength(1)
  })

  it('a belt takes its holes in its own frame: plan X from the tail', () => {
    const belt = part('belt', 'oip.belt-conveyor', [0, Y, 0], 0, { segments: [[4, 0]], width: W })
    const holes = deriveGuardHoles(belt, beamSegments(eye('e', 2.5)))!
    expect(holes.right[0]![0]).toBeCloseTo(2.5, 3)
    expect(holes.left[0]![0]).toBeCloseTo(2.5, 3)
  })

  it("a belt's guards run on around its end drums, and a beam crossing one there holes it too", () => {
    // the shipped belt's drum radius is half its 0.17 height, so its guards run from -0.085 to 4.085
    const belt = part('belt', 'oip.belt-conveyor', [0, Y, 0], 0, { segments: [[4, 0]], width: W, height: 0.17 })
    for (const x of [-0.03, 4.03]) {
      const holes = deriveGuardHoles(belt, beamSegments(eye('e', x)))!
      expect(holes.right.map(([hx]) => hx)).toEqual([x])
      expect(holes.left.map(([hx]) => hx)).toEqual([x])
    }
    // past the drum face there is no guard to hole
    expect(deriveGuardHoles(belt, beamSegments(eye('e', -0.15)))).toBeNull()
    // and the belt draws a hole there: its rows arrive in arc length, which runs negative around the tail drum. A
    // hole whose panel would overhang the guard's end is left uncut.
    const pkg = real.find((p) => p.id === 'oip.belt-conveyor')!
    const draw = (rows: number[][]) => JSON.stringify(evalPartGeometry(pkg.behavior, resolvePartParams(pkg.params, { ...(belt.params as Record<string, unknown>), guardHoles: rows } as never)))
    expect(draw([[-0.03, 0.08, 1]])).not.toBe(draw([]))
    expect(draw([[-0.07, 0.08, 1]])).toBe(draw([]))
  })

  it('a curve takes its holes as an arc angle, on the guard (inner or outer) the beam crosses', () => {
    // an eye outside the outer guard at 45 deg, beaming radially inward across the bed
    const ir = 0.5, t = Math.PI / 4, rOut = ir + W + 0.02 + 0.037
    const curve = part('c', 'oip.curved-conveyor', [0, Y, 0], 0, { innerRadius: ir, width: W, sweepDeg: 90 })
    // yaw so local +Z (the beam) points at the centre: rotY maps +Z to (sin yaw, cos yaw) = (−cos t, sin t)
    const radial = part('e', 'oip.diffuse-sensor', [rOut * Math.cos(t), Y - 0.02, -rOut * Math.sin(t)], Math.atan2(-Math.cos(t), Math.sin(t)), { maxRange: W + 0.1 })
    const holes = deriveGuardHoles(curve, beamSegments(radial))!
    expect(holes.right).toHaveLength(1) // outer
    expect(holes.left).toHaveLength(1) // inner
    expect(holes.right[0]![0]).toBeCloseTo(t, 3)
    expect(holes.left[0]![0]).toBeCloseTo(t, 3)
  })

  it('has no cap: twenty eyes on one line all get their holes, whatever else in the scene has beams', () => {
    const bed = roller({ length: 24 })
    const eyes = Array.from({ length: 20 }, (_, i) => eye(`e${i}`, -11 + i * (GUARD_HOLE_PANEL * 10)))
    const holes = computeSceneGuardHoles([bed, ...eyes]).get('bed')!
    expect(holes.right).toHaveLength(20)
    expect(holes.left).toHaveLength(20)
  })

  it('two eyes closer than a panel share it: the first keeps the hole', () => {
    const holes = deriveGuardHoles(roller(), [...beamSegments(eye('a', 0)), ...beamSegments(eye('b', 0.05))])!
    expect(holes.right).toHaveLength(1)
  })

  // The guard's height is the host's `guardHeight` param (core/guards/guardHeight.ts): the same number the part draws
  // its sheet to, so the holes, the colliders and the picture agree.
  it('a low guard lets the beam pass over it: nothing is cut', () => {
    // the beam is 0.08 above the deck; a 70 mm guard ends under it
    expect(deriveGuardHoles(roller({ guardHeight: 0.07 }), beamSegments(eye('e', 1.2)))).toBeNull()
  })

  it('a guard only just taller than the beam still holds a whole hole, pulled down under its top return', () => {
    const holes = deriveGuardHoles(roller({ guardHeight: 0.1 }), beamSegments(eye('e', 1.2)))!
    expect(holes.right).toHaveLength(1)
    // 0.1 - the 5 mm return - the 20 mm radius - 5 mm of sheet above the disc
    expect(holes.right[0]![1]).toBeCloseTo(0.07, 6)
  })

  it('a tall guard is cut where the beam crosses, as the default one is', () => {
    const holes = deriveGuardHoles(roller({ guardHeight: 0.4 }), beamSegments(eye('e', 1.2)))!
    expect(holes.right[0]![1]).toBeCloseTo(0.08, 3)
    // and a beam 0.3 up, over the default guard, crosses this one
    expect(deriveGuardHoles(roller(), beamSegments(eye('hi', 1.2, W + 0.04, 0.2)))).toBeNull()
    expect(deriveGuardHoles(roller({ guardHeight: 0.4 }), beamSegments(eye('hi', 1.2, W + 0.04, 0.2)))!.right[0]![1]).toBeCloseTo(0.3, 3)
  })

  it("a belt's guard colliders stand to its guard height, and the default is the 0.15 m every guard had", () => {
    const belt = (params: Record<string, unknown>): PartInstance => part('belt', 'oip.belt-conveyor', [0, Y, 0], 0, { segments: [[4, 0]], width: W, ...params })
    const pkg = real.find((q) => q.id === 'oip.belt-conveyor')!
    const top = (b: PartInstance): number => Math.max(...beltGuardWalls(b, pkg).map((w) => w.pos[1] + w.hy)) - Y
    expect(guardHeightOf(belt({}))).toBe(GUARD_HEIGHT)
    expect(top(belt({}))).toBeCloseTo(GUARD_HEIGHT, 6)
    expect(top(belt({ guardHeight: 0.3 }))).toBeCloseTo(0.3, 6)
    expect(top(belt({ guardHeight: 0.08 }))).toBeCloseTo(0.08, 6)
  })
})

describe('junctionOpeningRows', () => {
  const rollerPkg = real.find((p) => p.id === 'oip.roller-conveyor')!
  function placeRoller(partId: string, position: [number, number, number], rotationY: number, params: Record<string, unknown> = {}): PartInstance {
    const inst = createSdkPart(rollerPkg, partId, position, rotationY)
    Object.assign(inst.params, params)
    return inst as unknown as PartInstance
  }
  function buttedRight(host: PartInstance, x: number): PartInstance {
    for (const yaw of [0, Math.PI / 2, Math.PI, -Math.PI / 2]) {
      const probe = placeRoller('m1', [0, 0, 0], yaw, { length: 2 })
      const end = conveyorEndsOf(probe).find((e) => Math.abs(e.outX) < 1e-6 && Math.sign(e.outZ) === -1)
      if (!end) continue
      const z = ((host.params as Record<string, unknown>).width as number) / 2
      return placeRoller('m1', [x - end.x, hostSurfaceY(host, x) - end.y, z - end.z], yaw, { length: 2 })
    }
    throw new Error('no end faces the host')
  }

  it('a roller T into a roller bed: the cut, shifted onto the tail, on that wall only', () => {
    const host = placeRoller('host', [0, 0, 0], 0, { length: 6 })
    const mover = buttedRight(host, 1)
    const derived = deriveGuardOpenings(host, [host, mover]).right
    expect(derived.length).toBe(1)
    const rows = junctionOpeningRows(host, [host, mover])
    expect(rows.left).toEqual([])
    expect(rows.right[0]![0]).toBeCloseTo(derived[0]![0] + 3)
    expect(rows.right[0]![1]).toBeCloseTo(derived[0]![1] + 3)
    expect((rows.right[0]![0] + rows.right[0]![1]) / 2).toBeCloseTo(4, 1)
  })

  it("leaves out the host's own authored rows (those are the gizmo's to edit, not gaps to avoid)", () => {
    const host = placeRoller('host', [0, 0, 0], 0, { length: 6, guardOpenings: [[0.5, 1.5, 0]] })
    expect(junctionOpeningRows(host, [host])).toEqual({ left: [], right: [] })
  })
})
