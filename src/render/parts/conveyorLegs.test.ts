import { describe, expect, it } from 'vitest'
import { column, fromTRS } from '../../core/geometry/affine'
import { evalPartGeometry } from '../../core/geometry/geometryEval'
import type { MeshPart } from '../../core/parts/partApi'
import type { RigLegShape } from '../../core/parts/partPackage'
import { Finishes } from '../scene/finishes'
import { recordPort, rigPackage, testFactory } from '../scene/fixture'
import { legPlacement, supports } from '../scene/hardware'
import { legPieces, legStations } from '../scene/legs'
import { CUBE } from '../scene/mesh'
import { SceneTable } from '../scene/table'
import { examplePart } from './examplePart'

// Compare the belt supports in engine/drawing/src/belt/supports.rs with the roller rig's
// legPieces() in scene/legs.ts at the same station. Also check the stand's proportions.

const { behavior: BELT } = examplePart('oip.belt-conveyor')
const W = 1.0, STAND = 1.6, H = 0.17
const LEG_HEIGHT = STAND - (H + 0.005) // stand height down from the deck, less the frame depth

const beltParts = (h: number): MeshPart[] => {
  const parts = evalPartGeometry(BELT, { segments: [[4, 0]], width: W, height: h, standHeight: STAND, middleLegs: false, headLeg: false } as never)
  if (!parts) throw new Error('belt geometry() returned no parts')
  return parts
}
const beltLegs = (h = H): { legs: MeshPart; bolts: MeshPart } => {
  const parts = beltParts(h)
  const find = (f: string): MeshPart => parts.find((p) => p.finish === f)!
  return { legs: find('leg'), bolts: find('bolt') }
}

describe('conveyor floor support', () => {
  // the default belt, and one shallow enough (a 0.1 m Frame height) that the mounting bracket is cut short
  it.each([H, 0.1])('the belt (frame height %s) draws the same channels and bolts as the rig at the same station', (h) => {
    const { legs, bolts } = beltLegs(h)
    const x0 = 0.15, footY = -STAND // the tail station (LEG_END_INSET) and the floor, part-local
    const ref = legPieces(W, STAND - (h + 0.005), 1, h + 0.005)
    expect(legs.instances!.length).toBe(ref.boxes.length)
    ref.boxes.forEach((b, i) => {
      const inst = legs.instances![i]!
      expect(inst.position![0]).toBeCloseTo(b.px + x0, 9)
      expect(inst.position![1]).toBeCloseTo(b.py + footY, 9)
      expect(inst.position![2]).toBeCloseTo(b.pz, 9)
      const basis = fromTRS(undefined, inst.quaternion, inst.scale)
      const web = column(basis, 2), length = column(basis, 1)
      if (b.side) {
        expect(web[2]).toBeCloseTo(b.side * b.sz, 9)
        expect(length[0]).toBeCloseTo(b.rz ? b.sx * Math.cos(b.rz) : 0, 9)
        expect(length[1]).toBeCloseTo(b.rz ? b.sx * Math.sin(b.rz) : b.sy, 9)
      } else if (b.pz) {
        expect(web[1]).toBeCloseTo(b.sy, 9)
        expect(length[0]).toBeCloseTo(-b.sx, 9)
      } else {
        expect(web[1]).toBeCloseTo(b.sy, 9)
        expect(length[2]).toBeCloseTo(-b.sz, 9)
      }
      expect(inst.scale![0]).toBe(!b.side && b.pz ? b.sz : b.rz ? b.sy : b.sx)
    })
    // the leg bolts come first in the shared bolt bank (the frame web-bolts follow)
    ref.bolts.forEach((b, i) => {
      const inst = bolts.instances![i]!
      expect(inst.position![0]).toBeCloseTo(b.px + x0, 9)
      expect(inst.position![1]).toBeCloseTo(b.py + footY, 9)
      expect(inst.position![2]).toBeCloseTo(b.pz, 9)
      const cap = column(fromTRS(undefined, inst.quaternion, inst.scale), 2)
      expect(cap[b.up ? 1 : 2]).toBeCloseTo(b.up ? b.sz : Math.sign(b.pz) * b.sz, 9)
    })
  })

  it('keeps the seated fastener face open and the visible cap facing out', () => {
    const { legs, bolts } = beltLegs()
    expect(legs.desc.indices).toHaveLength(20 * 3)
    const { positions, indices } = bolts.desc
    expect(indices).toHaveLength(16 * 3)
    let caps = 0
    for (let k = 0; k < indices.length; k += 3) {
      const a = indices[k]! * 3, b = indices[k + 1]! * 3, c = indices[k + 2]! * 3
      if (positions[a + 2] !== positions[b + 2] || positions[a + 2] !== positions[c + 2]) continue
      expect(positions[a + 2]).toBe(0.5)
      const orient = (positions[b]! - positions[a]!) * (positions[c + 1]! - positions[a + 1]!) -
        (positions[c]! - positions[a]!) * (positions[b + 1]! - positions[a + 1]!)
      expect(orient).toBeGreaterThan(0)
      caps++
    }
    expect(caps).toBe(4)
  })

  it('grounds both plates and clears the floor and anchors at minimum height and width', () => {
    for (const width of [0.1, 0.25, 1]) for (const height of [0.05, 0.45, 0.46, 2.8]) {
      const { boxes, bolts } = legPieces(width, height, 0, 0.105)
      const plates = boxes.filter(b => b.pz && !b.side)
      expect(plates).toHaveLength(2)
      for (const b of boxes) expect(b.py - b.sy / 2).toBeGreaterThanOrEqual(-1e-9)
      for (const plate of plates) {
        expect(plate.py - plate.sy / 2).toBeCloseTo(0, 9)
        expect(Math.abs(plate.pz) - plate.sz / 2).toBeGreaterThan(0)
      }
      for (const b of bolts.filter(b => b.up)) expect(Math.abs(b.px) - b.sx).toBeGreaterThan(0.0508)
    }
  })

  it('limits each inclined knee to the clear span and keeps it outside the lower flange', () => {
    for (const slope of [-0.5, 0.5]) for (const dir of [-1, 1]) {
      const height = 1.55
      const { boxes } = legPieces(1, height, dir, 0.105, 0.22, slope)
      const knee = boxes.find(b => b.rz)!
      const x = knee.px + Math.cos(knee.rz!) * knee.sx / 2
      const y = knee.py + Math.sin(knee.rz!) * knee.sx / 2
      expect(x).toBeCloseTo(dir * 0.22, 9)
      expect(y - x * slope).toBeCloseTo(height + 0.0508 * Math.abs(slope) + 0.05, 9)
      expect(Math.abs(knee.pz) - knee.sz / 2).toBeGreaterThan(0.525)
      expect(legPieces(1, height, dir, 0.105, 0.12, slope).boxes.some(b => b.rz)).toBe(false)
    }
  })

  it('bridges the flange with spacers seated on the post and above the return on the web', () => {
    for (const angle of [-30, 0, 30]) for (const dir of [-1, 1]) for (const depth of [0.105, 0.175]) {
      const slope = Math.tan(angle * Math.PI / 180), height = 1.55
      const { boxes, bolts } = legPieces(1, height, dir, depth, 0.22, slope)
      const mounts = boxes.filter(b => b.rz || b.sx === 0.038)
      expect(mounts).toHaveLength(4)
      const studs = bolts.filter(b => b.sz > 0.02)
      expect(studs).toHaveLength(depth === 0.105 ? 8 : 10)
      for (const b of studs) {
        const normal = (b.py - height - 0.0508 * Math.abs(slope) - b.px * slope) / Math.hypot(1, slope)
        const back = Math.abs(b.pz) - b.sz / 2
        const front = Math.abs(b.pz) + b.sz / 2
        if (normal > 0) {
          expect(normal - b.sy).toBeGreaterThan(0.012)
          expect(back).toBeGreaterThan(0.5)
          expect(back).toBeLessThanOrEqual(0.51)
        } else {
          expect(b.py + b.sy).toBeLessThan(height)
          expect(back).toBeCloseTo(0.51, 9)
        }
        const member = mounts.find(m => Math.sign(m.pz) === Math.sign(b.pz) && !!m.rz === (b.px !== 0))!
        expect(front).toBeGreaterThan(Math.abs(member.pz) + member.sz / 2)
      }
    }
  })

  it.each(['oip.curved-conveyor', 'oip.curved-roller-conveyor'])('%s keeps both brackets clear between arc stations', id => {
    const { behavior } = examplePart(id)
    // The nearest point to the centre of the bend can be halfway along a straight flange edge.
    function radialBounds({ desc: { positions: p, indices } }: MeshPart, keep: (y: number, r: number) => boolean) {
      let min = Infinity, max = 0
      for (let i = 0; i < indices.length; i++) {
        const a = 3 * indices[i]!, b = 3 * indices[i % 3 === 2 ? i - 2 : i + 1]!
        const x = p[a]!, z = p[a + 2]!, dx = p[b]! - x, dz = p[b + 2]! - z
        const r = Math.hypot(x, z), end = Math.hypot(x + dx, z + dz)
        if (!keep(p[a + 1]!, r) || !keep(p[b + 1]!, end)) continue
        const len2 = dx * dx + dz * dz
        const t = len2 ? Math.max(0, Math.min(1, -(x * dx + z * dz) / len2)) : 0
        min = Math.min(min, Math.hypot(x + t * dx, z + t * dz))
        max = Math.max(max, r, end)
      }
      return { min, max }
    }
    for (const innerRadius of [0.2, 0.825, 4]) {
      const parts = evalPartGeometry(behavior, { innerRadius, width: 1, sweepDeg: 90, height: H, frameHeight: H })!
      const lip = radialBounds(parts.find(p => p.finish === 'frame')!, y => y < -H + 0.01)
      const legs = parts.find(p => p.finish === 'leg')!
      const inner = radialBounds(legs, (y, r) => y > -H && r < innerRadius + 0.5)
      const outer = radialBounds(legs, (y, r) => y > -H && r > innerRadius + 0.5)
      expect(inner.max).toBeGreaterThan(0)
      expect(inner.max).toBeLessThan(lip.min)
      expect(outer.min).toBeGreaterThan(lip.max)
      expect(Number.isFinite(outer.min)).toBe(true)
    }
  })

  it.each([-30, 0, 30])('seats opposing knees on a one metre belt tilted %s degrees', angle => {
    const parts = evalPartGeometry(BELT, { segments: [[1, angle]], width: 0.1, height: 0.1, standHeight: 1.8 } as never)!
    const knees = parts.find(p => p.finish === 'leg')!.instances!.filter(i => i.scale![0] === 0.032)
    expect(knees).toHaveLength(4)
    const tilt = angle * Math.PI / 180
    for (const knee of knees) {
      const [dx, dy] = column(fromTRS(undefined, knee.quaternion, knee.scale), 1)
      const x = knee.position[0] + dx / 2, y = knee.position[1] + dy / 2
      expect(Math.abs(x - Math.cos(tilt) / 2)).toBeCloseTo(0.04, 8)
      expect(x * Math.tan(tilt) - y).toBeCloseTo(0.105 / Math.cos(tilt) - 0.05, 8)
    }
  })

  it('is sized to a real floor support: 4" x 1-3/4" uprights, a 6" x 4" foot plate, knee braces only when tall', () => {
    const tall = legPieces(W, LEG_HEIGHT, 1)
    const upright = tall.boxes.find((b) => b.sy > LEG_HEIGHT * 0.8)!
    expect(upright.sx).toBeCloseTo(0.1016, 4)
    expect(upright.sz).toBeCloseTo(0.0445, 4)
    const plate = tall.boxes.find((b) => b.py < 0.01)!
    expect(plate.sx).toBeCloseTo(0.1524, 4)
    expect(plate.sz).toBeCloseTo(0.1016, 4)
    // two knee braces (one per upright), leaning toward the middle of the bed
    const knees = tall.boxes.filter((b) => b.rz !== undefined)
    expect(knees).toHaveLength(2)
    for (const k of knees) expect(k.px).toBeGreaterThan(0)
    expect(legPieces(W, LEG_HEIGHT, -1).boxes.filter((b) => b.rz !== undefined).every((k) => k.px < 0)).toBe(true)
    // a stand under a metre gets none, and dir 0 (an arc, an incline) gets none at any height
    expect(legPieces(W, 0.8, 1).boxes.some((b) => b.rz !== undefined)).toBe(false)
    expect(legPieces(W, 2.5, 0).boxes.some((b) => b.rz !== undefined)).toBe(false)
  })

  it('keeps the mounting bracket, and every bolt on it, under the deck on a shallow frame', () => {
    const top = (pc: { py: number; sy: number }): number => pc.py + pc.sy / 2
    for (const depth of [0.105, 0.12, 0.135, 0.175, 0.3]) {
      const legHeight = 1.2 // frame bottom above the floor, so the deck is at legHeight + depth
      const { boxes, bolts } = legPieces(W, legHeight, 1, depth)
      for (const b of boxes.filter((x) => x.rz === undefined)) expect(top(b)).toBeLessThanOrEqual(legHeight + depth - 0.01 + 1e-9)
      for (const b of bolts) expect(b.py + b.sy).toBeLessThanOrEqual(legHeight + depth - 0.01 + 1e-9)
    }
    // and in a real part: a 0.1 m belt's legs stop under its rail top (5 mm below the deck, part-local y 0)
    const { legs } = beltLegs(0.1)
    for (const i of legs.instances!.filter((x) => !x.quaternion)) expect(i.position[1] + i.scale![1] / 2).toBeLessThan(-0.005)
  })

  it('takes the full 0.127 bracket on a frame deep enough for it, so every default conveyor is unchanged', () => {
    expect(legPieces(W, LEG_HEIGHT, 1, H + 0.005)).toEqual(legPieces(W, LEG_HEIGHT, 1))
    expect(legPieces(W, LEG_HEIGHT, 1, 0.3)).toEqual(legPieces(W, LEG_HEIGHT, 1))
  })

  it('stands at the ends and on the 10 ft bed-joint pitch between, never crowding an end support', () => {
    expect(legStations(4)).toEqual([0.15, 3.85]) // a 4 m bed: its two ends, no middle leg 0.8 m from the head
    const long = legStations(12)
    expect(long[0]).toBeCloseTo(0.15, 9)
    expect(long[long.length - 1]).toBeCloseTo(11.85, 9)
    for (let i = 1; i < long.length; i++) {
      expect(long[i]! - long[i - 1]!).toBeGreaterThanOrEqual(1.0 - 1e-9)
      expect(long[i]! - long[i - 1]!).toBeLessThanOrEqual(3.05 + 1.0 + 1e-9)
    }
  })
})

describe('conveyor leg supports()', () => {
  const shape: RigLegShape = { kind: 'leg', widthParam: 'width', standParam: 'stand', spanParam: 'span', frameDepth: 0.2 }
  const part = rigPackage({ kind: 'rig', links: [], joints: [], bounds: { length: 1, width: 1, bottom: 0, top: 1 } })
  const legs = (span: number) => {
    const f = testFactory()
    const paints = new Finishes(f.factory.templates.textures, part, { width: 1, stand: 1.4, span })
    const pieces = supports('foot', shape, paints, 0)
    f.dispose()
    return pieces
  }

  it('emits no steelwork for a zero length bed', () => {
    expect(legs(0)).toEqual([])
  })

  it('places every knee, upright, foot and bolt of a real leg at its station', () => {
    const [x] = legStations(2, -1)
    const { boxes, bolts } = legPieces(1, 1.2, 1, shape.frameDepth)
    const rows = legs(2)
    expect(rows).toHaveLength(2 * (boxes.length + bolts.length))
    expect(boxes.some(b => b.rz)).toBe(true)
    for (const [i, b] of boxes.entries()) {
      const row = rows[i]!
      expect(row.mesh).toBe(rows[0]!.mesh)
      expect(row.mesh.indices).toHaveLength(60)
      expect(column(row.local, 3)).toEqual([x! + b.px, b.py, b.pz])
      const along = column(row.local, 1), web = column(row.local, 2)
      expect(Math.hypot(...column(row.local, 0))).toBeCloseTo(!b.side && b.pz ? b.sz : b.rz ? b.sy : b.sx, 9)
      if (b.side) {
        expect(along[0]).toBeCloseTo(b.rz ? b.sx * Math.cos(b.rz) : 0, 9)
        expect(along[1]).toBeCloseTo(b.rz ? b.sx * Math.sin(b.rz) : b.sy, 9)
        expect(web[2]).toBeCloseTo(b.side * b.sz, 9)
      } else if (b.pz) {
        expect(along[0]).toBeCloseTo(-b.sx, 9)
        expect(web[1]).toBeCloseTo(b.sy, 9)
      } else {
        expect(along[2]).toBeCloseTo(-b.sz, 9)
        expect(web[1]).toBeCloseTo(b.sy, 9)
      }
    }
    expect(bolts.some(b => b.up)).toBe(true)
    expect(bolts.some(b => !b.up)).toBe(true)
    for (const [i, b] of bolts.entries()) {
      const row = rows[i + boxes.length]!
      expect(row.mesh).not.toBe(CUBE)
      expect(column(row.local, 3)).toEqual([x! + b.px, b.py, b.pz])
      expect(column(row.local, 1)[b.up ? 1 : 2]).toBeCloseTo(b.up ? b.sz : Math.sign(b.pz) * b.sz, 9)
    }
  })

  it('shares the same two shapes and draws across independently authored supports', () => {
    const table = new SceneTable<number>(4, true)
    const { events, port } = recordPort()
    for (let i = 1; i <= 3; i++) for (const p of legs(i * 3)) table.add(i, p.mesh, p.surface, p.local)
    table.flush(port)
    expect(table.stats.meshes).toBe(2)
    expect(table.stats.draws).toBe(2)
    expect(table.stats.instances).toBeGreaterThan(200)
    expect(events).toHaveLength(1)
    const batches = new Set([...table.visible()].map(s => s.batch))
    for (const b of batches) expect(new Set(b.slots.map(s => s!.owner))).toEqual(new Set([1, 2, 3]))
  })
})

describe('legPlacement (inclined conveyor legs)', () => {
  const computeLegPlacements = (stations: number[], height: number, incline = 0) =>
    stations.map(x => legPlacement(x, height, incline, 0))
  const DEG = Math.PI / 180

  it('flat bed: uniform height, stations unchanged, feet on the floor', () => {
    const legs = computeLegPlacements([0.45, 2, 3.55], 2)
    const h0 = legs[0]!.height
    expect(legs.every((l) => l.height === h0)).toBe(true)
    expect(legs.map((l) => l.x)).toEqual([0.45, 2, 3.55])
    expect(legs.every((l) => l.baseY === legs[0]!.baseY)).toBe(true)
  })

  it('inclined bed: legs grow toward the head and compress horizontally', () => {
    const t = 20 * DEG
    const flat = computeLegPlacements([0.45, 2, 3.55], 2)
    const inc = computeLegPlacements([0.45, 2, 3.55], 2, t)
    // every leg keeps its foot at the same floor Y as the flat case
    expect(inc.every((l) => Math.abs(l.baseY - flat[0]!.baseY) < 1e-9)).toBe(true)
    // height rises monotonically along the run (head leg tallest) by x*sin
    expect(inc[0]!.height).toBeLessThan(inc[1]!.height)
    expect(inc[1]!.height).toBeLessThan(inc[2]!.height)
    expect(inc[2]!.height - flat[2]!.height).toBeCloseTo(3.55 * Math.sin(t), 9)
    // horizontal station compresses by cos(tilt)
    expect(inc[2]!.x).toBeCloseTo(3.55 * Math.cos(t), 9)
  })
})
