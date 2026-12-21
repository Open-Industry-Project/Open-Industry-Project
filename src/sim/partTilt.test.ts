import { describe, expect, it } from 'vitest'
import type { PartPackage } from '../core/parts/partPackage'
import type { SdkPart } from '../core/types'
import { pointInZone, rigBeams, rigZones } from './cargoSensing'

// A placed part's pitch and roll (rotationX, rotationZ) turn what the run builds from its rig: a beam leaves where
// the view draws it, and a zone is the drawn box.

type Rig = Extract<PartPackage['geometry'], { kind: 'rig' }>
const geo: Rig = {
  kind: 'rig',
  links: [
    { name: 'eye', shape: { kind: 'frame' }, offset: [0, 0, 0.1], beam: { range: 2 } },
    { name: 'bin', shape: { kind: 'frame' }, offset: [0, 0, 1], zone: { size: [0.2, 0.2, 2] } },
  ],
  joints: [],
}
const part = (tilt: { rotationX?: number; rotationZ?: number } = {}): SdkPart => ({ id: 'e', type: 'part', packageId: 'acme.eye', position: [3, 1, 4], rotationY: 0, params: {}, ...tilt }) as SdkPart

describe('a pitched or rolled part', () => {
  it('aims its beam where it is drawn', () => {
    const [level] = rigBeams(part(), geo, 1, {})
    expect(level!.dir).toEqual([0, 0, 1])
    // pitched a quarter turn about +X, the +Z beam looks straight down and its origin swings under the part
    const [down] = rigBeams(part({ rotationX: Math.PI / 2 }), geo, 1, {})
    expect(down!.dir[1]).toBeCloseTo(-1, 9)
    expect(down!.dir[2]).toBeCloseTo(0, 9)
    expect(down!.origin[1]).toBeCloseTo(0.9, 9)
    expect(down!.origin[2]).toBeCloseTo(4, 9)
  })

  it('turns its zone with it', () => {
    const [flat] = rigZones(part(), geo, 1)
    expect(pointInZone(flat!, 3, 1, 5.9)).toBe(true)
    expect(pointInZone(flat!, 3, -0.5, 4)).toBe(false)
    const [down] = rigZones(part({ rotationX: Math.PI / 2 }), geo, 1)
    // the 2 m long box now hangs below the part
    expect(pointInZone(down!, 3, -0.5, 4)).toBe(true)
    expect(pointInZone(down!, 3, 1, 5.9)).toBe(false)
  })
})
