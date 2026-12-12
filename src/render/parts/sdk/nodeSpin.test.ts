import { Group, Mesh, Object3D, Quaternion, Vector3 } from 'three'
import { describe, expect, it } from 'vitest'
import { advanceNodeSpins, collectNodeSlides, collectNodeSpins, restNodeSpins } from './nodeSpin'

/** a model instance with two rollers (one turned a quarter turn about Y as modelled) and a frame */
function model(): { inst: Group; a: Object3D; b: Object3D; frame: Mesh } {
  const inst = new Group()
  const a = new Group()
  a.name = 'Roller_01'
  const skin = new Mesh()
  skin.userData.poolUnit = true
  a.add(skin)
  const b = new Group()
  b.name = 'Roller_02'
  b.quaternion.setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
  const frame = new Mesh()
  frame.name = 'Frame'
  frame.userData.poolUnit = true
  inst.add(a, b, frame)
  return { inst, a, b, frame }
}

describe('spinNodes: model nodes that turn with a drive', () => {
  it('collects the named nodes the instance holds, takes their meshes out of the static pool, and leaves the rest', () => {
    const { inst, a, frame } = model()
    const spins = collectNodeSpins(inst, [{ nodes: ['Roller_01', 'Roller_02', 'Gone'], axis: [0, 0, -2], radius: 0.025 }], 'speed')
    expect(spins.map((s) => s.node.name)).toEqual(['Roller_01', 'Roller_02'])
    expect(spins[0]!.speed).toBe('speed')
    expect(spins[0]!.axis.toArray()).toEqual([0, 0, -1])
    expect((a.children[0] as Mesh).userData.poolUnit).toBeUndefined()
    expect(frame.userData.poolUnit).toBe(true)
  })

  it('turns each node about its own axle at speed over radius, on top of the rotation it was modelled with', () => {
    const { inst, a, b } = model()
    const spins = collectNodeSpins(inst, [{ nodes: ['Roller_01', 'Roller_02'], axis: [0, 0, 1], radius: 0.5, speed: 'line' }], undefined)
    // 0.5 m/s at r 0.5 is 1 rad/s: a quarter turn in pi/2 s
    expect(advanceNodeSpins(spins, (k) => (k === 'line' ? 0.5 : 0), Math.PI / 2)).toBe(true)
    const quarterZ = new Quaternion().setFromAxisAngle(new Vector3(0, 0, 1), Math.PI / 2)
    expect(a.quaternion.angleTo(quarterZ)).toBeLessThan(1e-9)
    const rest = new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2)
    expect(b.quaternion.angleTo(rest.multiply(quarterZ))).toBeLessThan(1e-9)
    // a stopped drive moves nothing
    const before = a.quaternion.clone()
    expect(advanceNodeSpins(spins, () => 0, 1)).toBe(false)
    expect(a.quaternion.equals(before)).toBe(true)
  })

  it('finds a node by the name its file gives it', () => {
    const { inst, a } = model()
    a.name = 'Roller01' // as the loader cleans "Roller.01"
    a.userData.name = 'Roller.01'
    const spins = collectNodeSpins(inst, [{ nodes: ['Roller.01'], axis: [0, 0, 1], radius: 0.1 }], 'speed')
    expect(spins.map((s) => s.node)).toEqual([a])
  })

  it('puts a turned node back as modelled, once', () => {
    const { inst, a, b } = model()
    const spins = collectNodeSpins(inst, [{ nodes: ['Roller_01', 'Roller_02'], axis: [0, 0, 1], radius: 0.5, speed: 'line' }], undefined)
    expect(restNodeSpins(spins)).toBe(false) // nothing turned yet
    advanceNodeSpins(spins, () => 0.5, 1)
    expect(restNodeSpins(spins)).toBe(true)
    expect(a.quaternion.angleTo(new Quaternion())).toBeLessThan(1e-9)
    expect(b.quaternion.angleTo(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2))).toBeLessThan(1e-9)
    expect(restNodeSpins(spins)).toBe(false)
  })

  it('names no drive when the entry and the part name none, so it holds still', () => {
    const { inst } = model()
    expect(collectNodeSpins(inst, [{ nodes: ['Roller_01'], axis: [0, 0, 1], radius: 0.1 }], undefined)[0]!.speed).toBe('')
  })
})

describe('slideNodes: model nodes that slide with a drive and wrap every pitch', () => {
  it('slides each node along its own axis, wraps it every pitch, either way, and puts it back at rest', () => {
    const { inst, a, b } = model()
    a.position.set(1, 2, 3)
    const slides = collectNodeSlides(inst, [{ nodes: ['Roller_01', 'Roller_02', 'Gone'], axis: [1, 0, 0], pitch: 0.025 }], 'speed')
    expect(slides.map((s) => s.node.name)).toEqual(['Roller_01', 'Roller_02'])
    expect((a.children[0] as Mesh).userData.poolUnit).toBeUndefined()
    // 0.4 m/s for 0.05 s is 20 mm, inside one pitch
    expect(advanceNodeSpins(slides, () => 0.4, 0.05)).toBe(true)
    expect(a.position.x).toBeCloseTo(1.02, 9)
    expect([a.position.y, a.position.z]).toEqual([2, 3])
    // Roller_02 is turned a quarter about Y as modelled, so its own +X is the parent's -Z
    expect(b.position.z).toBeCloseTo(-0.02, 9)
    expect(b.position.x).toBeCloseTo(0, 9)
    // 10 mm more is 30 mm, one pitch and 5 mm: it wraps to 5 mm
    advanceNodeSpins(slides, () => 0.4, 0.025)
    expect(a.position.x).toBeCloseTo(1.005, 9)
    // backwards past its rest it wraps to the far end of the pitch
    advanceNodeSpins(slides, () => -0.4, 0.025)
    expect(a.position.x).toBeCloseTo(1.02, 9)
    expect(a.quaternion.angleTo(new Quaternion())).toBe(0)
    expect(restNodeSpins(slides)).toBe(true)
    expect(a.position.toArray()).toEqual([1, 2, 3])
    expect(b.position.toArray()).toEqual([0, 0, 0])
  })
})
