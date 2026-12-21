import { describe, expect, it } from 'vitest'
import { fitLoad, webCorner, wrapAnchor, wrapLoad, wrapReach } from './cargoWrap'
import type { FilmBox, WrapBody } from './cargoWrap'
import { qApply, qFromAxisAngle, qMul } from './rig/rigPose'

const flat: [number, number, number, number] = [0, 0, 0, 1]
const pallet = (x: number, y: number, z: number, yaw = 0): WrapBody => ({ pos: [x, y, z], quat: yaw ? qFromAxisAngle([0, 1, 0], yaw) : flat, half: [0.61, 0.0675, 0.51] })
const box = (x: number, y: number, z: number, half: [number, number, number] = [0.3, 0.2, 0.25]): WrapBody => ({ pos: [x, y, z], quat: flat, half })

describe('wrapReach', () => {
  it('includes every corner of a tilted stack at different headings', () => {
    for (const yaw of [0, 0.4, 1.7, -2.5]) {
      const base = pallet(0, 0, 0, yaw)
      base.quat = qMul(base.quat, qFromAxisAngle([0.6, 0, 0.8], 0.75))
      for (const x of [-base.half[0], base.half[0]]) {
        for (const z of [-base.half[2], base.half[2]]) {
          const [dx, dy, dz] = qApply(base.quat, [x, 2, z])
          const reach = wrapReach(base, Math.abs(dy))
          expect(reach).toBeGreaterThanOrEqual(Math.max(Math.abs(dx), Math.abs(dz)))
        }
      }
    }
  })
})

describe('wrapLoad', () => {
  it('takes the stack on the pallet and draws the film from pallet mid-height to the top case', () => {
    const bodies = [
      pallet(0, 0.0675, 0),
      box(-0.3, 0.135 + 0.2, -0.25), box(0.3, 0.135 + 0.2, 0.25), // course 1
      box(-0.3, 0.135 + 0.6, 0.25), // course 2, resting on course 1
    ]
    const w = wrapLoad(0, bodies, true)!
    expect(w.members.sort()).toEqual([1, 2, 3])
    // pallet-local: its centre is y 0, so the film starts there and ends at the top case's top (+ standoff)
    expect(w.box.min[1]).toBeCloseTo(0)
    expect(w.box.max[1]).toBeCloseTo(0.135 + 0.8 - 0.0675 + 0.006, 5) // top case's top, pallet-local
    // the cases reach to 1 cm of the pallet's edges, so the film comes down outside the pallet, not through its deck
    expect(w.box.min[0]).toBeCloseTo(-0.616)
    expect(w.box.max[2]).toBeCloseTo(0.516)
  })

  it('leaves out a case beside the pallet and a load on the rack level above', () => {
    const bodies = [
      pallet(0, 0.0675, 0),
      box(0, 0.335, 0), // on the pallet
      box(0.95, 0.335, 0), // beside it, on the next pallet over: centre past the footprint
      pallet(0, 1.6, 0), box(0, 1.87, 0), // the level above, with daylight between
    ]
    expect(wrapLoad(0, bodies, true)!.members).toEqual([1])
  })

  it('works in the pallet frame when the pallet is turned', () => {
    const yaw = Math.PI / 2
    const bodies = [pallet(5, 0.0675, 5, yaw), box(5, 0.335, 5.55)] // 0.55 along world z = pallet-local x
    const w = wrapLoad(0, bodies, true)!
    expect(w.members).toEqual([1])
    // pallet-local x is -world z: the case spans -0.8 .. -0.3 there, and the film follows it, not the pallet's long side
    expect(w.box.min[0]).toBeCloseTo(-0.8 - 0.006, 5)
    expect(w.box.max[0]).toBeCloseTo(-0.3 + 0.006, 5)
  })

  it('is null for a bare pallet', () => {
    expect(wrapLoad(0, [pallet(0, 0.0675, 0)], true)).toBeNull()
  })
})

describe('wrapAnchor', () => {
  it('prefers the lowest pallet, else the lowest body', () => {
    expect(wrapAnchor([{ index: 4, y: 0.3, pallet: false }, { index: 7, y: 0.07, pallet: true }, { index: 2, y: 0.05, pallet: false }])).toBe(7)
    expect(wrapAnchor([{ index: 4, y: 0.3, pallet: false }, { index: 2, y: 0.05, pallet: false }])).toBe(2)
    expect(wrapAnchor([])).toBe(-1)
  })
})

describe('webCorner', () => {
  const box = { min: [-0.6, 0, -0.5] as [number, number, number], max: [0.6, 1, 0.5] as [number, number, number] }
  it('is the corner tangent to the roll on the side behind its travel', () => {
    // roll out on +x, travelling toward -z: the web trails back to the +z side, to the +x corner it last went round
    expect(webCorner(box, [1.1, 0], [0, -1])).toEqual([0.6, 0.5])
    // the same roll going the other way trails to the -z side
    expect(webCorner(box, [1.1, 0], [0, 1])).toEqual([0.6, -0.5])
    // round on +z travelling toward +x, the web trails to the -x side of that face
    expect(webCorner(box, [0, 1.1], [1, 0])).toEqual([-0.6, 0.5])
  })
})

// The film is drawn as one straight box, so any of it below the pallet's top has to be outside the pallet on every side.
describe('film and the pallet under the load', () => {
  const P = pallet(0, 0.0675, 0)
  /** one block of cargo on the pallet, set in from its +x, -x, +z, -z edges by these much (negative overhangs) */
  const block = (px: number, nx: number, pz: number, nz: number): WrapBody => ({
    pos: [(nx - px) / 2, 0.135 + 0.2, (nz - pz) / 2],
    quat: [0, 0, 0, 1],
    half: [P.half[0] - (px + nx) / 2, 0.2, P.half[2] - (pz + nz) / 2],
  })
  const clips = (f: FilmBox): boolean =>
    f.min[1] < P.half[1] && (f.max[0] <= P.half[0] || -f.min[0] <= P.half[0] || f.max[2] <= P.half[2] || -f.min[2] <= P.half[2])
  const cases: [string, [number, number, number, number], boolean][] = [
    ['flush with the pallet', [0, 0, 0, 0], true],
    ['the standard load, 13 mm off centre', [-0.003, 0.023, 0.01, 0.01], true],
    ['overhanging every side', [-0.03, -0.03, -0.03, -0.03], true],
    ['short of one end', [0, 0.3, 0, 0], false],
    ['a narrow row overhanging both ends', [-0.02, -0.02, 0.3, 0.3], false],
    ['a small stack in the middle', [0.4, 0.4, 0.36, 0.36], false],
  ]
  for (const [name, inset, skirt] of cases) {
    it(name, () => {
      const bodies = [P, block(...inset)]
      for (const f of [wrapLoad(0, bodies, true)!.box, fitLoad(0, [1], bodies, true)]) {
        expect(clips(f)).toBe(false)
        expect(f.min[1]).toBeCloseTo(skirt ? 0 : P.half[1], 6) // down over the pallet, or standing on its deck
        if (!skirt) expect(f.max[0]).toBeCloseTo(P.half[0] - inset[0] + 0.006, 6) // and tight to the cargo
      }
    })
  }
})

describe('fitLoad', () => {
  it('fits the film over exactly the members it is given, not over what else stands on the pallet', () => {
    const bodies = [
      pallet(0, 0.0675, 0),
      box(-0.3, 0.135 + 0.2, -0.25), box(0.3, 0.135 + 0.2, 0.25), // members
      box(0, 0.135 + 0.6, 0), // standing on them, but not a member
    ]
    const fit = fitLoad(0, [1, 2], bodies, true)
    expect(fit.max[1]).toBeCloseTo(0.135 + 0.4 - 0.0675 + 0.006, 5) // the members' top, not the extra case's
    expect(fit.min[1]).toBeCloseTo(0)
    expect(fit.min[0]).toBeCloseTo(-0.616)
    expect(fit.max[2]).toBeCloseTo(0.516)
    // a bare anchor still gets a box: its own
    expect(fitLoad(0, [], bodies, true).max[1]).toBeCloseTo(0.0675 + 0.006, 5)
  })
})
