// core/checkLayout.ts's near-miss warning against the real first-party conveyors: a conveyor placed close to mating
// another and not mated. A placement the snap gives must stay clean however it was made, so the cases seat a part
// with the snap, then move it off by hand.

import { beforeAll, describe, expect, it } from 'vitest'
import { checkLayout, formatLayoutFinding } from '../core/checkLayout'
import { clearPackages, getPackage } from '../core/parts/partRegistry'
import { createSdkPart } from '../core/scene/scene'
import { findSnap } from '../core/snap/snapFeatures'
import type { PartInstance } from '../core/types'
import { createPlcDemoScene } from './demo/demoScenes'
import { registerBundledPackages } from './parts/bundledExamples'

beforeAll(() => {
  clearPackages()
  registerBundledPackages()
})

const Y = 0.8
const place = (packageId: string, id: string, pos: [number, number, number], rotationY = 0): PartInstance =>
  ({ ...createSdkPart(getPackage(packageId)!, id, pos, rotationY), name: id }) as PartInstance
const nearMiss = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'nearMiss')
const host = (): PartInstance => place('oip.roller-conveyor', 'host', [0, Y, 0])
/** `part` where the snap seats it against the host */
const seated = (part: PartInstance, onto: PartInstance): PartInstance => {
  const snap = findSnap(part, { position: part.position, rotationY: part.rotationY }, [onto])
  expect(snap).not.toBeNull()
  return { ...part, position: snap!.pose.position, rotationY: snap!.pose.rotationY } as PartInstance
}
const moved = (part: PartInstance, dx: number, dy: number, dz: number, turn = 0): PartInstance =>
  ({ ...part, position: [part.position[0] + dx, part.position[1] + dy, part.position[2] + dz], rotationY: part.rotationY + turn }) as PartInstance

describe('a conveyor close to mating another', () => {
  it('passes a butt join and a side merge the snap made, and the same poses typed in', () => {
    const next = seated(place('oip.roller-conveyor', 'next', [4.1, Y, 0]), host())
    expect(next.position[0]).toBeCloseTo(4, 6)
    const merge = seated(place('oip.spur-conveyor', 'merge', [0.2, Y, 1.6], Math.PI / 2), host())
    expect(nearMiss([host(), next, merge])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'typed', [4, Y, 0])])).toEqual([])
  })

  it('warns once a pair for a gap, a height step or a few degrees', () => {
    const next = seated(place('oip.roller-conveyor', 'next', [4.1, Y, 0]), host())
    for (const off of [moved(next, 0.04, 0, 0), moved(next, 0, 0.03, 0), moved(next, 0, 0, 0.05), moved(next, 0, 0, 0, (2 * Math.PI) / 180)]) {
      const found = nearMiss([host(), off])
      expect(found).toHaveLength(1)
      expect(found[0]!.severity).toBe('warning')
    }
    const [f] = nearMiss([host(), moved(next, 0.04, 0, 0)])
    expect(formatLayoutFinding(f!)).toContain('40 mm from mating')
  })

  it('passes conveyors that are apart, or side by side', () => {
    expect(nearMiss([host(), place('oip.roller-conveyor', 'far', [5, Y, 0])])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'beside', [0, Y, 1.524 + 0.02])])).toEqual([])
    expect(nearMiss([host(), place('oip.roller-conveyor', 'under', [4, Y - 1, 0])])).toEqual([])
  })

  it('finds none in the demo, which the snap laid out', () => {
    expect(nearMiss(createPlcDemoScene().parts)).toEqual([])
  })
})

// The run builds a rig's beams, zones and bodies at the part's tilt. A conveyor's joins and guards stay level.
describe('a tilted conveyor', () => {
  const tilted = (parts: PartInstance[]) => checkLayout(parts).filter((f) => f.kind === 'tilted')

  it('passes a sensor pitched to look down', () => {
    const eye = place('oip.diffuse-sensor', 'eye', [0, 1.5, 0], Math.PI / 2)
    expect(tilted([{ ...eye, rotationX: Math.PI / 2 } as PartInstance])).toEqual([])
  })

  it('warns for a pitched conveyor, and not for a level one', () => {
    const bed = place('oip.roller-conveyor', 'bed', [0, 0.8, 0])
    expect(tilted([bed])).toEqual([])
    const [f, ...rest] = tilted([{ ...bed, rotationX: 0.2 } as PartInstance])
    expect(rest).toEqual([])
    expect(formatLayoutFinding(f!)).toContain('it conveys')
  })

  it('passes tilted cargo, and finds none in the demo', () => {
    expect(tilted([{ ...place('oip.box', 'case', [0, 1, 0]), rotationZ: 0.3 } as PartInstance])).toEqual([])
    expect(tilted(createPlcDemoScene().parts)).toEqual([])
  })
})
