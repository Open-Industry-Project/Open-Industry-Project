import { afterEach, describe, expect, it } from 'vitest'
import { apply, column, fromTRS, ident, mul } from '../../../core/geometry/affine'
import { qFromAxisAngle } from '../../../core/rig/rigPose'
import { clearPackages } from '../../../core/parts/partRegistry'
import { PACKAGE_FORMAT, type MeshNodeSlide, type MeshNodeSpin, type PartPackage } from '../../../core/parts/partPackage'
import { Assets } from '../../scene/assets'
import { mount } from '../../scene/fixture'
import { CUBE } from '../../scene/mesh'
import type { Model } from '../../scene/model'

const quarter = Math.PI / 2
const z = fromTRS(undefined, qFromAxisAngle([0, 0, 1], quarter))
const y = qFromAxisAngle([0, 1, 0], quarter)
const skin = fromTRS([0.25, 0, 0])
const rest = fromTRS([1, 2, 3])
const roller = fromTRS(undefined, y, [2, 3, 4])

class Rollers extends Assets {
  async model(): Promise<Model> {
    return {
      roots: [0, 1, 2],
      nodes: [
        { name: 'Roller.01', children: [3], matrix: rest },
        { name: 'Roller_02', children: [], matrix: roller, mesh: 0 },
        { name: 'Frame', children: [], matrix: ident(), mesh: 0 },
        { name: 'Sleeve', children: [], matrix: skin, mesh: 0 },
      ],
      meshes: [[{ mesh: CUBE, tint: false, material: { name: 'metal', color: [1, 1, 1], alpha: 1,
        metalness: 0.5, roughness: 0.3, doubleSided: false, unlit: false, blend: false } }]],
      images: [],
    }
  }
}

const names = ['Roller.01', 'Roller_02', 'Gone']
const spin: MeshNodeSpin = { nodes: names, axis: [0, 0, 2], radius: 0.5 }
const slide: MeshNodeSlide = { nodes: names, axis: [2, 0, 0], pitch: 0.025 }
async function run(spinNodes?: MeshNodeSpin[], slideNodes?: MeshNodeSlide[], drive = true) {
  const pkg = {
    format: PACKAGE_FORMAT, id: 'test.node-motion', name: 'Rollers', behavior: 'definePart({ step() {} })',
    params: { speed: { type: 'number', default: 0.5 } },
    assets: [{ id: 'body', data: '', mime: 'model/gltf-binary' }],
    geometry: { kind: 'rig', joints: [], links: [{ name: 'deck', offset: [0, 0, 0],
      shape: { kind: 'mesh', asset: 'body', spinNodes, slideNodes } }] },
    conveyor: drive ? { speedParam: 'speed' } : undefined,
  } as PartPackage
  const f = mount(pkg, {}, new Rollers())
  await Promise.all(f.model.template.models)
  const [a, b, frame] = f.model.slots
  return { ...f, a: a!, b: b!, frame: frame! }
}

function close(actual: readonly number[], expected: readonly number[]) {
  expect(actual).toEqual(expected.map(v => expect.closeTo(v, 9)))
}

afterEach(() => clearPackages())

describe('spinNodes', () => {
  it('finds exact file names including dots and affects only the named subtrees', async () => {
    const f = await run([spin])
    expect(f.a.slot.owner.node).toBe('Sleeve')
    expect(f.a.node?.drive).toBe('speed')
    expect(f.b.node?.drive).toBe('speed')
    expect(f.frame.node).toBeUndefined()
    expect(f.model.slots).toHaveLength(3)
    const fixed = f.frame.slot.model
    f.advance(quarter)
    close(f.a.slot.model, mul(mul(rest, z), skin))
    expect(f.frame.slot.model).toBe(fixed)
    f.dispose()
  })

  it('restores a stopped axle after skipping its entire move', async () => {
    const f = await run([spin])
    const stopped = {
      conveyorSpeeds: { a: 0 },
      conveyorMotion: { a: { time: 2, travel: .5 * quarter, distance: .5 * quarter, reverse: false } },
    }
    f.advance(3, stopped)
    close(f.a.slot.model, mul(mul(rest, z), skin))
    const held = f.a.slot.model
    f.advance(2, stopped)
    expect(f.a.slot.model).toBe(held)
    f.dispose()
  })

  it('turns each axle on top of its modelled rotation, before a nonuniform scale', async () => {
    const f = await run([{ ...spin, speed: 'line' }])
    f.advance(quarter, {
      values: { a: { speed: 0, line: 0.5 } },
      conveyorSpeeds: { a: 0 },
      conveyorMotion: { a: { time: 1, travel: 0, distance: 1, reverse: false } },
    })
    close(f.a.slot.model, mul(mul(rest, z), skin))
    close(f.b.slot.model, mul(mul(fromTRS(undefined, y), z), fromTRS(undefined, undefined, [2, 3, 4])))
    const before = f.b.slot.model
    f.advance(1, { values: { a: { line: 0 } } })
    expect(f.b.slot.model).toBe(before)
    f.dispose()
  })

  it('puts a turned node back as modelled once', async () => {
    const f = await run([spin])
    f.advance(1)
    expect(f.a.slot.model).not.toEqual(mul(rest, skin))
    f.factory.stop()
    close(f.a.slot.model, mul(rest, skin))
    close(f.b.slot.model, roller)
    const held = f.b.slot.model
    f.factory.stop()
    expect(f.b.slot.model).toBe(held)
    f.dispose()
  })

  it('holds a spin when neither the node nor the part names a drive', async () => {
    const f = await run([spin], undefined, false)
    expect(f.a.node?.drive).toBeUndefined()
    const held = f.a.slot.model
    f.advance(1)
    expect(f.a.slot.model).toBe(held)
    f.dispose()
  })

  it('composes two nested axes driven by different signals', async () => {
    const f = await run([spin], [{ ...slide, nodes: ['Sleeve'], speed: 'slide' }])
    f.advance(quarter, { values: { a: { slide: 0.02 / quarter } } })
    close(column(f.a.slot.model, 3), [1, 2.27, 3])
    f.advance(quarter, { values: { a: { slide: 0 } } })
    close(column(f.a.slot.model, 3), [1 - 0.27, 2, 3])
    f.dispose()
  })
})

describe('slideNodes', () => {
  it('slides along each local axis in metres, wraps both ways and returns to rest', async () => {
    const f = await run(undefined, [slide])
    const step = (dt: number, speed: number, offset: number) => {
      f.advance(dt, { values: { a: { speed } } })
      close(column(f.a.slot.model, 3), [1.25 + offset, 2, 3])
      close(column(f.b.slot.model, 3), [0, 0, -offset])
      close(apply(f.a.slot.model, [1, 0, 0]), [2.25 + offset, 2, 3])
    }
    step(0.05, 0.4, 0.02)
    step(0.025, 0.4, 0.005)
    step(0.025, -0.4, 0.02)
    f.factory.stop()
    close(f.a.slot.model, mul(rest, skin))
    close(f.b.slot.model, roller)
    f.dispose()
  })
})
