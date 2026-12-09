import initJolt from 'jolt-physics'
import { describe, expect, it } from 'vitest'
import { clearPackages } from '../core/parts/partRegistry'
import { validateScene } from '../core/scene/scene'
import { SCENE_VERSION } from '../core/types'
import { buildPackage } from './buildPackage'
import type { PartPackage } from '../core/parts/partPackage'
import type { SdkPart } from '../core/types'
import { rigBeams } from './cargoSensing'
import { SimWorld } from './world'

const Jolt = await initJolt()

// A beam link with an `array` is a row of beams, one ray a copy (a light curtain): cargoSensing.ts rigBeams gives
// the run a ray for each, named `link#index`, all riding the one link.

type Rig = Extract<PartPackage['geometry'], { kind: 'rig' }>
const geo: Rig = {
  kind: 'rig',
  links: [
    { name: 'eye', shape: { kind: 'frame' }, offset: [0, 0.2, 0], beam: { range: 1 } },
    { name: 'curtain', shape: { kind: 'frame' }, offset: [-0.7, 0.5, 0], array: { pitch: { axis: 1, spanParam: 'height', pitch: 0.1 } }, beam: { range: 1.4, axis: [1, 0, 0] } },
  ],
  joints: [],
}
const part = (rotationY: number, height: number): SdkPart => ({ id: 'c', type: 'part', packageId: 'acme.curtain', position: [10, 0, 5], rotationY, params: { height } }) as SdkPart

describe('a row of beams', () => {
  it('casts one ray a copy, as many as the span param fits, beside a plain beam', () => {
    const beams = rigBeams(part(0, 1), geo, 1, { height: 1 })
    expect(beams.map((b) => b.name)).toEqual(['eye', ...Array.from({ length: 10 }, (_, i) => `curtain#${i}`)])
    expect(beams[0]!.link).toBeUndefined()
    const rays = beams.slice(1)
    expect(rays.every((b) => b.link === 'curtain' && b.range === 1.4 && b.dir[0] === 1)).toBe(true)
    expect(rays.map((b) => Math.round(b.origin[1] * 100))).toEqual([5, 15, 25, 35, 45, 55, 65, 75, 85, 95])
    expect(rays.every((b) => Math.abs(b.origin[0] - 9.3) < 1e-9 && b.origin[2] === 5)).toBe(true)
    expect(rigBeams(part(0, 0.4), geo, 1, { height: 0.4 })).toHaveLength(5)
  })

  it('turns with the part', () => {
    const [, first] = rigBeams(part(Math.PI / 2, 1), geo, 1, { height: 1 })
    // a quarter turn about +Y takes the link's -X offset to +Z and its +X beam to -Z
    expect(first!.origin[0]).toBeCloseTo(10, 9)
    expect(first!.origin[2]).toBeCloseTo(5.7, 9)
    expect(first!.dir[2]).toBeCloseTo(-1, 9)
  })
})

// In a run: the row read as one beam is its nearest hit, and each ray is read by its index.
describe('a row of beams in a run', () => {
  const curtain = () =>
    buildPackage(
      {
        id: 'acme.curtain',
        name: 'Curtain',
        geometry: {
          kind: 'rig',
          links: [{ name: 'rays', shape: { kind: 'frame' }, offset: [0, 0.05, 0], array: { pitch: { axis: 1, spanParam: 'height', pitch: 0.1 } }, beam: { range: 2 } }],
          joints: [],
          bounds: { length: 0.1, width: 0.1, top: 1 },
        },
      },
      `definePart({ params: { height: { type: 'number', default: 1, min: 0.1, max: 3 } }, step(ctx){
        let n = 0
        for (let i = 0; i < 10; i++) if (ctx.sense('rays', i).hit) n++
        ctx.writeTag('broken', n)
        ctx.writeTag('any', ctx.sense('rays').hit)
        ctx.writeTag('past', ctx.sense('rays', 40).hit)
      } })`,
    )
  const run = (box: boolean) => {
    clearPackages()
    const res = validateScene({ version: SCENE_VERSION, packages: [curtain()], parts: [{ id: 'c', type: 'part', packageId: 'acme.curtain', position: [0, 0, 0], rotationY: 0, params: {} }] })
    if (!res.ok) throw new Error('scene')
    const w = new SimWorld(Jolt, res.scene)
    // a 0.4 m tall box 1 m along the rays, its centre at 0.3: it stands in the rays at 0.15 to 0.45
    if (box) w.spawnBoxAt(0, 0.3, 1, 0.2, 0.2, 0.2, 0, 10, [1, 0, 0])
    for (let i = 0; i < 3; i++) w.step()
    const tags = w.frame().tags?.c
    w.dispose()
    return tags
  }

  it('counts the rays a box breaks, and reads the row as broken', () => {
    const t = run(true)
    expect(t?.broken).toBe(4)
    expect(t?.any).toBe(true)
    expect(t?.past).toBe(false)
  })

  it('reads clear with nothing in it', () => {
    const t = run(false)
    expect(t?.broken).toBe(0)
    expect(t?.any).toBe(false)
  })
})
