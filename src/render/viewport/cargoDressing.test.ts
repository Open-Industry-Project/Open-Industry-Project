import { describe, expect, it } from 'vitest'
import { PoseStream } from '../../core/cargoChanges'
import type { BoxFrame, FrameDressing } from '../../core/frame'
import { apply, fromTRS } from '../../core/geometry/affine'
import { parcelRestPositions } from '../../core/parcelMesh'
import { cargoFrame, recordPort, testFactory } from '../scene/fixture'
import { FILM } from '../scene/surface'
import { rowOf } from '../scene/table'

// An empty dressing batch mesh is hidden so it doesn't draw every frame - but only after its first draw, because
// that empty draw is what builds its pipeline early: the web mesh sits
// empty until a wrapper starts paying film out, and building its pipeline on that frame would hitch the run.

const film = (anchor: number, web = false): FrameDressing => ({
  anchor,
  id: 'film',
  min: [-0.5, 0, -0.5],
  max: [0.5, 1, 0.5],
  color: [0.8, 0.85, 0.9],
  opacity: 0.4,
  ...(web ? { web: { from: [2, 0] as [number, number], to: [0.5, 0.5] as [number, number], y0: 0.1, y1: 0.9 } } : {}),
})

function scene(...dressings: FrameDressing[]) {
  const { table, factory, dispose } = testFactory()
  const { port, events } = recordPort()
  const { cargo } = factory
  const frame: BoxFrame = { ...cargoFrame(2), count: 1, ids: Uint32Array.of(7, 8), dressings }
  const pieces = () => [...table.visible()].filter(s => s.surface.flags & FILM)
  const bands = () => pieces().filter(s => s.batch.mesh.indices.length === 24)
  const sheets = () => pieces().filter(s => s.batch.mesh.indices.length === 6)
  const flush = () => {
    table.flush(port)
    return events.splice(0)
  }
  const draw = (f = frame) => {
    cargo.apply(f)
    return flush()
  }
  const stream = new PoseStream()
  const update = (f: BoxFrame, ...rows: number[]) => {
    stream.publish(f, Uint32Array.from(rows), {})
    cargo.apply(f)
  }
  const publish = (f: BoxFrame, ...rows: number[]) => {
    update(f, ...rows)
    return flush()
  }
  return { frame, pieces, bands, sheets, draw, publish, update, dispose, cargo, table }
}

describe('stretch film', () => {
  it('binds the rigid sleeve once, leaving the world-space web out of the motion stream', () => {
    const { frame, bands, sheets, publish, cargo, dispose } = scene(film(7, true))
    frame.count = 2
    publish(frame)
    const sleeve = bands()[0]!
    const anchor = cargo.bodies.get(7)!.slots[0]!.item
    const other = cargo.bodies.get(8)!.slots[0]!.item
    const box = fromTRS(undefined, undefined, [.25, .25, .25])
    const a = { ...frame, positions: Float32Array.of(2, 0, 0, 0, 0, 0) }
    expect(publish(a, 0)).toEqual([
      ['bind', [2, 3], [rowOf(anchor), rowOf(sleeve), rowOf(other)], [...box, ...fromTRS([0, .5, 0]), ...box]],
      ['motion', [], [...a.positions], [...a.quats]],
    ])
    const b = { ...a, quats: Float32Array.of(1, 0, 0, 0, 0, 0, 0, 1) }
    expect(publish(b, 0)).toEqual([['motion', [0], [2, 0, 0], [1, 0, 0, 0]]])
    const c = { ...b, positions: Float32Array.of(3, 1, 0, 0, 0, 0) }
    expect(publish(c, 0)).toEqual([['motion', [0], [3, 1, 0], []]])
    expect(sleeve.model.slice(12, 15)).toEqual([3, .5, 0])
    expect(apply(sheets()[0]!.model, [0, 0, 0])).toEqual([2, .1, 0])
    dispose()
  })

  it('updates a growing band without rebinding the other loads on each step', () => {
    const d = film(7, true)
    const { frame, bands, publish, table, dispose } = scene(d, film(8))
    frame.count = 2
    publish(frame)
    const [growing, fixed] = bands()
    const move = (x: number) => ({ ...frame, positions: Float32Array.of(x, 0, 0, 0, 0, 0) })
    publish(move(1), 0)
    d.max[1] = 1.5
    publish(move(2), 0)
    d.max[1] = 2
    const turned = { ...move(3), quats: Float32Array.of(1, 0, 0, 0, 0, 0, 0, 1) }
    expect(publish(turned, 0)).toEqual([
      ['motion', [0], [3, 0, 0], [1, 0, 0, 0]],
      ['pose', [rowOf(growing!)], 3, Math.fround(.4)],
    ])
    expect(growing!.model.slice(12, 15)).toEqual([3, -1, 0])
    expect(fixed!.model.slice(12, 15)).toEqual([0, .5, 0])

    d.max[1] = 2.5
    expect(publish({ ...turned })).toEqual([['pose', [rowOf(growing!)], 3, Math.fround(.4)]])
    delete d.web
    const next = { ...turned, positions: move(4).positions }
    expect(publish(next, 0)[0]).toEqual(['bind', [2, 4], expect.any(Array), expect.any(Array)])
    expect(growing!.model.slice(12, 15)).toEqual([4, -1.25, 0])
    expect(publish({ ...next, positions: move(5).positions }, 0)).toEqual([['motion', [0], [5, 0, 0], []]])
    expect(table.audit()).toBeUndefined()
    dispose()
  })

  it('keeps the last height and rotation across skipped draws while the web moves', () => {
    const d = film(7, true)
    const { frame, bands, sheets, update, publish, cargo, table, dispose } = scene(d)
    frame.count = 2
    const move = (x: number) => ({ ...frame, positions: Float32Array.of(x, 0, 0, 0, 0, 0) })
    publish(frame)
    const sleeve = bands()[0]!
    d.max[1] = 1.5
    publish(move(1), 0)
    const rotated = { ...move(2), quats: Float32Array.of(1, 0, 0, 0, 0, 0, 0, 1) }
    d.max[1] = 2
    update(rotated, 0)
    d.web!.to[0] += .25
    const step = { ...rotated, positions: move(3).positions }
    const events = publish(step, 0)
    expect(events).toHaveLength(2)
    expect(events[0]).toEqual(['motion', [0], [3, 0, 0], [1, 0, 0, 0]])
    expect(events[1]).toEqual(['pose', expect.arrayContaining([rowOf(sleeve), ...sheets().map(rowOf)]), 3, Math.fround(.4)])
    expect(sleeve.model.slice(12, 15)).toEqual([3, -1, 0])
    expect(cargo.bodies.get(7)!.slots).toHaveLength(1)
    const parked = { ...step, positions: move(4).positions }
    expect(publish(parked, 0)[0]).toEqual(['bind', [2, 3], expect.any(Array), expect.any(Array)])
    expect(cargo.bodies.get(7)!.slots).toHaveLength(2)
    expect(table.audit()).toBeUndefined()
    dispose()
  })

  it('removes a growing sleeve without detaching the finished one on the same pallet', () => {
    const d = film(7)
    const fixed = { ...film(7), id: 'outer' }
    const { frame, bands, publish, cargo, table, dispose } = scene(d, fixed)
    publish(frame)
    const [growing, finished] = bands()
    d.max[1] = 1.5
    publish({ ...frame, positions: Float32Array.of(1, 0, 0) }, 0)
    const next = { ...frame, positions: Float32Array.of(2, 0, 0), dressings: [fixed] }
    expect(publish(next, 0)[0]).toEqual(['motion', [], [2, 0, 0], []])
    expect(growing!.visible).toBe(false)
    expect(cargo.bodies.get(7)!.slots[1]!.item).toBe(finished)
    expect(finished!.model.slice(12, 15)).toEqual([2, .5, 0])
    expect(table.audit()).toBeUndefined()
    dispose()
  })

  it('rebinds resized sleeves and releases only the removed dressing', () => {
    const d = film(7)
    const { frame, bands, publish, cargo, table, dispose } = scene(d, { ...film(7), id: 'outer' })
    frame.count = 2
    publish(frame)
    const [inner, outer] = bands()
    const a = { ...frame, positions: Float32Array.of(2, 0, 0, 0, 0, 0) }
    publish(a, 0)
    d.max[1] = 3
    const b = { ...a, dressings: [d] }
    publish(b)
    expect(bands()).toEqual([inner])
    expect(inner!.model[13]).toBe(1.5)
    expect(outer!.visible).toBe(false)
    const c = { ...b, positions: Float32Array.of(3, 0, 0, 0, 0, 0) }
    const events = publish(c, 0)
    const box = fromTRS(undefined, undefined, [.25, .25, .25])
    expect(events[0]).toEqual(['bind', [2, 3], expect.any(Array),
      [...box, ...fromTRS([0, 1.5, 0], undefined, [1, 3, 1]), ...box]])
    const noFilm = { ...c, dressings: [], positions: Float32Array.of(4, 0, 0, 0, 0, 0) }
    expect(publish(noFilm, 0)[0]).toEqual(['bind', [1, 2], expect.any(Array), [...frame.halfExtents]])
    expect(cargo.bodies.get(7)!.slots).toHaveLength(1)
    expect(table.audit()).toBeUndefined()
    dispose()
  })

  it('keeps a sleeve off a deforming shell and reattaches on rigid replacement', () => {
    const { frame, bands, publish, cargo, table, dispose } = scene(film(7))
    frame.count = 2
    publish(frame)
    const first = bands()[0]!
    const soft = { ...frame, deformations: [{ id: 7, positions: parcelRestPositions([.3, .2, .15]) }] }
    publish(soft)
    expect(first.visible).toBe(false)
    expect(cargo.bodies.get(7)!.slots).toHaveLength(1)
    const sleeve = bands()[0]!
    const moving = { ...soft, positions: Float32Array.of(3, 0, 0, 0, 0, 0) }
    expect(publish(moving, 0)).toContainEqual(['pose', [rowOf(sleeve)], 3, Math.fround(.4)])
    expect(sleeve.model[12]).toBe(3)
    publish({ ...frame })
    expect(sleeve.visible).toBe(false)
    expect(bands()).toHaveLength(1)
    expect(cargo.bodies.get(7)!.slots).toHaveLength(2)
    cargo.clear()
    expect([...table.visible()]).toHaveLength(0)
    expect(table.audit()).toBeUndefined()
    dispose()
  })

  it('follows an anchor across row swaps, removal and reuse of the same frame buffers', () => {
    const { frame, bands, draw, dispose } = scene(film(7))
    frame.count = 2
    frame.positions.set([1, 0, 0, 4, 0, 0])
    draw()
    const sleeve = bands()[0]!
    expect(sleeve.model[12]).toBe(1)
    frame.ids.reverse()
    draw()
    expect(sleeve.model[12]).toBe(4)
    frame.count = 1
    draw()
    expect(bands()).toHaveLength(0)
    frame.ids[0] = 7
    draw()
    expect(bands()).toHaveLength(1)
    expect(bands()[0]!.model[12]).toBe(1)
    dispose()
  })

  it('submits only the open sleeve and leaves unchanged film off the update queue', () => {
    const { frame, pieces, draw, dispose } = scene(film(7))
    draw()
    expect(pieces()).toHaveLength(1)
    const sleeve = pieces()[0]!
    const vertices = sleeve.batch.mesh.vertices
    expect(sleeve.owner.ignorePick).toBe(true)
    expect(sleeve.batch.mesh.indices.length).toBe(24)
    expect(Array.from(vertices.filter((_, i) => i % 11 === 4))).toEqual(Array(16).fill(0))
    expect(Array.from(vertices.slice(6, 10))).toEqual([0, 0, 0, 1])
    expect(Array.from(vertices.slice(13 * 11 + 6, 13 * 11 + 10))).toEqual([2, 2, 1, 0])
    expect(draw({ ...frame, dressings: [film(7)] })).toEqual([])
    dispose()
  })

  it('draws the web in world space while wrapping and removes it when the arm parks', () => {
    const { frame, sheets, bands, draw, dispose } = scene(film(7))
    draw()
    expect(sheets()).toHaveLength(0)
    frame.dressings = [film(7, true)]
    draw()
    expect(sheets()).toHaveLength(3)
    const [sheet, lower, upper] = sheets()
    expect(apply(sheet!.model, [0, 0, 0])).toEqual([2, .1, 0])
    expect(apply(sheet!.model, [1, 1, 0])).toEqual([.5, .9, .5])
    expect(lower!.model[5]).toBe(.025)
    expect(upper!.model[13]).toBe(.875)
    expect(sheet!.color[3]).toBeCloseTo(.6)
    frame.positions[0] = 3
    const pose = draw().find(event => Array.isArray(event) && event[0] === 'pose')
    expect(pose).toMatchObject(['pose', expect.arrayContaining([rowOf(bands()[0]!)]), 3, 1])
    expect(apply(sheet!.model, [0, 0, 0])).toEqual([2, .1, 0])
    frame.dressings = [film(7)]
    draw()
    expect(sheets()).toHaveLength(0)
    dispose()
  })

  it('updates the height and appearance in place, including fully opaque film', () => {
    const d = film(7, true)
    const { bands, sheets, draw, dispose } = scene(d)
    draw()
    const sleeve = bands()[0]!
    d.max[1] = 3
    d.color[0] = .5
    d.opacity = 1
    d.web!.y1 = 1.1
    draw()
    expect(bands()[0]).toBe(sleeve)
    expect(sleeve.model[5]).toBe(3)
    expect(sleeve.color).toEqual([.5, .85, .9, 1])
    expect(sheets()[0]!.model[5]).toBeCloseTo(1)
    expect(sheets()[0]!.color).toEqual([.5, .85, .9, .9])
    dispose()
  })

  it('hides both when the load leaves and on clear', () => {
    const { frame, pieces, draw, cargo, dispose } = scene(film(7, true))
    draw()
    expect(pieces()).toHaveLength(4)
    draw({ ...frame, dressings: [] })
    expect(pieces()).toHaveLength(0)
    draw()
    expect(pieces()).toHaveLength(4)
    cargo.clear()
    expect(pieces()).toHaveLength(0)
    dispose()
  })
})
