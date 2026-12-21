import { afterEach, describe, expect, it } from 'vitest'
import { column } from '../core/geometry/affine'
import { clearPackages, registerPackage } from '../core/parts/partRegistry'
import { cargoFrame, partOf, recordPort, rigPackage, testFactory } from './scene/fixture'
import { BLEND, INDICATOR, rgb, UNLIT } from './scene/surface'
import { rowOf } from './scene/table'
import { Machine } from './scene/machine'

function setup(n: number) {
  const pkg = rigPackage({ kind: 'rig', joints: [], links: [{
    name: 'eye', offset: [0, 1, 0], shape: { kind: 'box', size: [.01, .02, .01] },
    beam: { range: 2, showParam: 'showBeam' },
  }] }, { showBeam: { type: 'boolean', default: true } })
  registerPackage(pkg)
  const f = testFactory()
  const { table, factory } = f
  const { events, port } = recordPort()
  const parts = Array.from({ length: n }, (_, i) => {
    const part = partOf(pkg.id, {}, String(i))
    part.position[0] = i * 5
    return part
  })
  const beams = () => [...table.visible()].filter(i => i.owner.ignorePick && (i.surface.flags & UNLIT))
  const flush = () => { table.flush(port); return events.splice(0) }
  const block = () => factory.apply({ ...cargoFrame(0), beamHits: { '0': { eye: { hit: true, distance: .75, color: [1, 1, 1] } } } })
  f.sync(...parts)
  flush()
  return { ...f, pkg, parts, beams, block, flush }
}

afterEach(clearPackages)
describe('sensor beam instances', () => {
  it('leaves unprobed thumbnail rigs out of the draw', () => {
    const f = setup(0)
    const part = partOf(f.pkg.id)
    const rig = new Machine(f.table, part, f.pkg, f.factory.templates.get(part, f.pkg), () => {})
    expect(f.beams()).toEqual([])
    rig.dispose()
    f.dispose()
  })

  it('uses the opaque, depth-tested pass', () => {
    const f = setup(1)
    const beam = f.beams()[0]!
    expect(beam.surface.flags & (BLEND | INDICATOR)).toBe(0)
    expect(beam.color[3]).toBe(1)
    f.dispose()
  })

  it('positions a clear instance with the full sensor range and constant radius', () => {
    const f = setup(1)
    f.sync({ ...f.parts[0]!, position: [0, 0, -1] })
    expect(f.beams()).toHaveLength(1)
    const beam = f.beams()[0]!
    expect(column(beam.model, 3)).toEqual([0, 1, 0])
    expect(Math.hypot(...column(beam.model, 0))).toBeCloseTo(.006, 6)
    expect(Math.hypot(...column(beam.model, 1))).toBeCloseTo(2, 6)
    f.dispose()
  })

  it('clips only the blocked beam and keeps both in the same draw', () => {
    const f = setup(2)
    const [a, b] = f.beams()
    expect(a!.batch).toBe(b!.batch)
    expect(a!.model[6]).toBe(2)
    expect(b!.model[6]).toBe(2)
    f.block()
    expect(a!.model[6]).toBe(.75)
    expect(a!.model[14]).toBe(.375)
    expect(b!.model[6]).toBe(2)
    expect(f.factory.audit().ok).toBe(true)
    f.dispose()
  })

  it('tints and uploads just the changed instance and leaves a steady beam alone', () => {
    const f = setup(2)
    const [a, b] = f.beams()
    f.block()
    expect(a!.color).toEqual([...rgb(0xff3322), 1])
    expect(b!.color).toEqual([0, 1, 0, 1])
    expect(f.flush()).toEqual([['pose', [rowOf(a!)], 0, 1]])
    f.block()
    expect(f.flush()).toEqual([])
    f.dispose()
  })

  it('drops the beam while its part or parent is hidden and restores the same instance', () => {
    const f = setup(2)
    const root = f.parts[0]!
    const child = { ...f.parts[1]!, parent: root.id }
    const [a, b] = f.beams()
    f.sync({ ...root, visible: false }, child)
    expect(f.beams()).toHaveLength(0)
    f.sync(root, child)
    expect(f.beams()[0]).toBe(a)
    expect(f.beams()[1]).toBe(b)
    expect(b!.model[6]).toBe(2)
    f.dispose()
  })

  it('parks the hardware and the beam on a detached part and reattaches both on Back', () => {
    const f = setup(1)
    const [beam] = f.beams()
    const sensor = f.machine('0')
    f.factory.hold(true)
    f.sync()
    expect(f.beams()).toHaveLength(0)
    expect(sensor.visible).toBe(false)
    expect([...f.table.visible()]).toHaveLength(0)
    f.factory.hold(false)
    f.sync(...f.parts)
    expect(f.machine('0')).toBe(sensor)
    expect(f.beams()[0]).toBe(beam)
    f.block()
    expect(beam!.model[6]).toBe(.75)
    f.dispose()
  })

  it('hides the beam without removing the part when the show parameter is false', () => {
    const f = setup(1)
    f.sync({ ...f.parts[0]!, params: { showBeam: false } })
    expect(f.beams()).toHaveLength(0)
    expect(f.machine('0').visible).toBe(true)
    f.sync(...f.parts)
    expect(f.beams()).toHaveLength(1)
    f.dispose()
  })

  it('keeps the existing rows through growth and releases a missing sensor', () => {
    const f = setup(12)
    const first = f.beams()[0]!
    f.sync(f.parts[0]!)
    f.flush()
    f.table.releaseUnused()
    f.flush()
    f.sync(...f.parts)
    f.flush()
    expect(f.beams()).toHaveLength(12)
    expect(first.batch.capacity).toBeGreaterThanOrEqual(12)
    for (const beam of f.beams()) {
      expect(beam.batch).toBe(first.batch)
      expect(beam.color).toEqual([0, 1, 0, 1])
    }
    f.sync(...f.parts.slice(1))
    expect(f.beams()).toHaveLength(11)
    expect(f.table.instance(rowOf(first))).toBeNull()
    expect(f.factory.audit().ok).toBe(true)
    f.dispose()
  })

  it('skips unrelated edits and catches stale sensor rows without repairing them', () => {
    const f = setup(1)
    const extra = partOf('other', {}, 'other')
    f.sync(...f.parts, extra)
    const stats = f.factory.consumers.counts.get('sensorBeams')!
    expect(stats.skipped).toBe(1)
    const beam = f.beams()[0]!
    f.table.move(beam, Array(16).fill(0))
    expect(f.factory.audit().reason).toContain('eye')
    expect(f.factory.audit().ok).toBe(false)
    f.dispose()
  })
})
