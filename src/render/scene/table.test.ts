import { describe, expect, it } from 'vitest'
import { fromTRS } from '../../core/geometry/affine'
import { parcelRestPositions } from '../../core/parcelMesh'
import { CUBE, CYLINDER, mesh, ParcelMesh, VERTEX_WORDS } from './mesh'
import { packet } from './packet'
import { finish, pair, tiled } from './surface'
import { publishedRows, recordPort } from './fixture'
import { MachineLink } from './bodyPoses'
import { SceneTable, rowOf } from './table'

function setup() {
  const { events, port } = recordPort()
  const table = new SceneTable<string>(4, true)
  const first = table.opening()
  return { events, port, table, first }
}

describe('resident scene', () => {
  it('publishes the latest pose, paint and fabric once, then updates growing resident draws', () => {
    const { table, events, port } = setup()
    const belt = { ...tiled(finish(0xff0000, undefined, 1, 1), 1, 1), uvRate: 0 }
    const slot = table.add('belt', CYLINDER, belt)
    table.move(slot, fromTRS([2, 0, 0]))
    table.move(slot, fromTRS([3, 0, 0]))
    table.show(slot, false, true)
    table.paint(slot, { ...belt, color: [0, 1, 0, 1] })
    table.fabric(slot, pair(2, 1), pair(.25, 0), -.5)
    table.scroll(slot, pair(.75, 0))
    table.flush({ ...port, geometry(bytes, clear) {
      port.geometry(bytes, clear)
      publishedRows(bytes, (pose, material) => {
        expect(pose[12]).toBe(3)
        expect(pose.slice(16)).toEqual([0, 1, 0, -1])
        expect(material).toEqual([0xff800001, pair(2, 1), belt.flags, pair(.75, 0)])
      })
    } })
    table.flush(port)
    expect(events).toEqual([['append', CYLINDER.vertices.length / VERTEX_WORDS, CYLINDER.indices.length, 1, 1]])
    events.length = 0
    const next = table.add('second', CYLINDER, belt)
    table.move(next, fromTRS([7, 0, 0]))
    table.flush(port)
    expect(events).toEqual([['grow', rowOf(slot), 2], ['pose', [rowOf(next)], 7, 1], ['paint', rowOf(next)]])
    events.length = 0
    table.show(slot, true)
    table.scroll(slot, pair(.5, 0))
    table.flush(port)
    expect(events).toEqual([['pose', [rowOf(slot)], 3, 1], ['scroll', rowOf(slot), pair(.5, 0)]])
  })

  it('keeps the current drag pose when alternating full and sparse uploads', () => {
    const { table, events, port } = setup()
    table.enableDragPoses()
    const slot = table.add('rigid', CYLINDER, finish(0xffffff), fromTRS(), true, undefined, true)
    const local = fromTRS([.5, 0, 0])
    const geometry = port.geometry
    port.geometry = (bytes, clear) => {
      geometry(bytes, clear)
      publishedRows(bytes, pose => events.push(['x', pose[12]]))
    }
    port.drag_poses = (op, rows, _, locals, _colors, roots) => {
      events.push(['drag', op, rows![0], locals![12], roots![12]])
    }
    for (let x = 1; x <= 9; x += 2) {
      events.length = 0
      if (x > 1) table.releaseUnused()
      expect(table.placeRigid(slot, fromTRS([x, 0, 0]), local)).toBe(true)
      table.flush(port)
      table.flush(port)
      expect(events).toEqual([
        [x === 1 ? 'append' : 'clear', CYLINDER.vertices.length / VERTEX_WORDS, CYLINDER.indices.length, 1, 1],
        ['x', x + .5],
      ])
      events.length = 0
      table.placeRigid(slot, fromTRS([x + 1, 0, 0]), local)
      table.flush(port)
      table.flush(port)
      expect(events).toEqual([['drag', 38, rowOf(slot), .5, x + 1]])
    }
  })

  it('shares a resident mesh with a later material pass and resends it once on compaction', () => {
    const { table, events, port } = setup()
    const a = table.add('first', CYLINDER, finish(0xffcc11))
    table.flush(port)
    events.length = 0
    const b = table.add('second', CYLINDER, finish(0x55ff00, 4))
    table.flush(port)
    expect(events).toEqual([['append', 0, 0, 1, 1]])
    expect(table.instance(rowOf(b))).toBe(b)
    table.releaseUnused()
    table.flush(port)
    expect(events.at(-1)).toEqual(['clear', CYLINDER.vertices.length / VERTEX_WORDS, CYLINDER.indices.length, 2, 2])
    expect(table.instance(rowOf(a))).toBe(a)
    expect(table.instance(rowOf(b))).toBe(b)
  })

  it.each([1, 2, 13, 32])('round trips placements with period %i, cutaways, gaps and spare rows', period => {
    const surface = finish(0x331144)
    const slots = Array.from({ length: 2048 }, (_, i) => {
      const mat = i < 128 ? surface : finish(0xffcc11, surface.flags, 1, 2)
      const model = fromTRS([0.01 * i, 0.25, -3], [0, 0, 0, 1], [1 + i % period, i === 25 ? 0.2 : 1, 1])
      return i === 28 ? null : { color: mat.color, surface: mat, model, visible: i !== 63 && i !== 64, reflectedOnly: i === 64 }
    })
    const groups = [{ capacity: slots.length + 64, mesh: CUBE, surface, slots }]
    const full = packet(groups, 4, true)
    const live = packet(groups, 4, true, () => undefined)
    const unpack = (bytes: Uint8Array) => {
      const rows: number[][] = []
      publishedRows(bytes, (pose, material) => rows.push([...pose, ...material]))
      return rows
    }
    expect(unpack(live)).toEqual(unpack(full))
    expect(live.length).toBeLessThan(full.length / 4)
  })

  it('sends each shape once with local triangles and a descriptor for every pass', () => {
    const batch = { capacity: 2, slots: [], mesh: CUBE, surface: finish(0xffffff) }
    const bytes = packet([batch, { ...batch, mesh: CYLINDER, capacity: 1 }, batch], 1, false)
    const words = new Uint32Array(bytes.buffer)
    const nv = CUBE.vertices.length + CYLINDER.vertices.length
    const first = 32 + nv
    const second = first + CUBE.indices.length
    const draws = second + CYLINDER.indices.length
    expect(words[7]).toBe(8)
    expect(words.slice(first, second)).toEqual(CUBE.indices)
    expect(words.slice(second, draws)).toEqual(CYLINDER.indices)
    expect([...words.slice(draws, draws + 4)]).toEqual([0, CUBE.indices.length, CUBE.vertices.length / VERTEX_WORDS, 2])
    expect([...words.slice(draws + 8, draws + 12)]).toEqual([1, CYLINDER.indices.length, CYLINDER.vertices.length / VERTEX_WORDS, 1])
    expect(words.slice(draws + 16, draws + 24)).toEqual(words.slice(draws, draws + 8))
  })

  it('coalesces queued link motion through removal, reuse and repacking', () => {
    const { table, port, events } = setup()
    const add = (x: number) => {
      const linkPoses = Float64Array.of(x, 0, 0, 0, 0, 0, 1)
      const link = new MachineLink<string>({
        linkPoses, template: { scale: 1 }, world: () => fromTRS([linkPoses[0]!, 0, 0]),
      }, 0, 'axis')
      const slot = table.add(String(x), CUBE, finish(0xffffff), fromTRS([0, 0, 0]), true, link)
      return { link, linkPoses, slot }
    }
    const a = add(1), b = add(2), c = add(3)
    table.flush(port)
    for (const { link } of [a, b, a, c, b]) table.links.move(link)
    table.remove(a.slot)
    table.remove(c.slot)
    const d = add(4)
    table.flush(port)
    events.length = 0
    for (const { link } of [d, b, b, c, d]) table.links.move(link)
    d.linkPoses[0] = 8
    b.linkPoses[0] = 9
    table.flush(port)
    const rows = [rowOf(b.slot), rowOf(d.slot)].sort((x, y) => x - y)
    expect(events).toEqual([['pose', rows, rows[0] === rowOf(b.slot) ? 9 : 8, 1]])
    table.links.move(d.link)
    table.releaseUnused()
    table.flush(port)
    events.length = 0
    d.linkPoses[0] = 10
    table.links.move(d.link)
    table.flush(port)
    table.flush(port)
    expect(events).toEqual([['pose', [rowOf(d.slot)], 10, 1]])
  })

  it('updates a parcel and a separate mesh overlay together and skips identical frames', () => {
    const { table, port } = setup()
    const points = parcelRestPositions([.3, .15, .2])
    const skin = table.add('skin', new ParcelMesh(points), finish(0xffffff))
    const wirePoints = new Float32Array([0, 0, 0, 1, 0, 0, 0, 1, 0])
    const wireMesh = mesh({ positions: wirePoints, indices: [0, 1, 2] })
    const wire = table.add('wire', wireMesh, finish(0x123456))
    table.flush(port)
    points[1] = .2
    wirePoints[1] = .25
    const events: string[] = []
    const target = {
      ...port,
      shells(draws: Uint32Array, xyz: Float32Array) {
        expect([...draws]).toEqual([skin.batch.draw])
        expect(xyz).toEqual(points)
        events.push('skin')
      },
      deform(draw: number, vertices: Float32Array) {
        expect(draw).toBe(wire.batch.draw)
        expect(vertices[1]).toBe(.25)
        events.push('wire')
      },
    }
    for (let i = 0; i < 2; i++) {
      table.deform(skin, points)
      table.deform(wire, wirePoints)
      table.flush(target)
    }
    expect(events.sort()).toEqual(['skin', 'wire'])
    table.add('copy', wireMesh, finish(0x123456))
    expect(() => table.deform(wire, wirePoints)).toThrow(/exclusive/)
  })

  it('uses one draw per shared shape and pass and changes only the moved instance', () => {
    const { events, port, table, first } = setup()
    expect([...new Uint32Array(first.buffer).slice(0, 8)]).toEqual([0x3252494f, 24, 36, 1, 8, 1, 1, 11])
    const a = table.add('a', CYLINDER, finish(0x777777))
    const b = table.add('b', CYLINDER, finish(0x999999))
    table.flush(port)
    expect(events).toEqual([['append', CYLINDER.vertices.length / VERTEX_WORDS, CYLINDER.indices.length, 1, 3]])
    events.length = 0
    table.move(a, fromTRS([1, 0, 0]))
    table.move(a, fromTRS([2, 0, 0]))
    table.flush(port)
    table.flush(port)
    expect(events).toEqual([['pose', [8], 2, 1]])
    for (let i = 0; i < 9; i++) table.add('box' + i, CUBE, finish(0xffffff))
    table.flush(port)
    expect(rowOf(b)).toBe(13)
    expect(table.instance(13)).toBe(b)
    expect(table.instance(10)).toBeNull()
    events.length = 0
    table.remove(a)
    table.remove(a)
    table.flush(port)
    expect(events).toEqual([['pose', [12], 2, 0]])
    expect(table.instance(12)).toBeNull()
    table.releaseUnused()
    table.flush(port)
    expect(table.instance(rowOf(b))).toBe(b)
  })

  it('grows one draw incrementally with bounded room to spare and no idle uploads', () => {
    const { events, port, table } = setup()
    const white = finish(0xffffff)
    let previous = table.stats.reserved, growths = 0
    expect(previous).toBe(8)
    const slots = []
    for (let n = 1; n <= 4096; n++) {
      const slot = table.add(String(n), CUBE, white)
      slots.push(slot)
      table.flush(port)
      const capacity = slot.batch.capacity
      expect(capacity).toBeGreaterThanOrEqual(Math.max(n, previous))
      expect(capacity).toBeLessThanOrEqual(Math.max(8, n + Math.min(512, Math.ceil(n / 4))))
      if (capacity > previous) {
        expect(events[0]).toEqual(['grow', previous - 1, capacity - previous])
        growths++
      }
      previous = capacity
      events.length = 0
    }
    expect(growths).toBeLessThanOrEqual(32)
    expect(table.stats).toMatchObject({ instances: 4096, draws: 1, meshes: 1 })
    for (let i = 0; i < 4; i++) table.flush(port)
    expect(events).toEqual([])
    for (const slot of slots.slice(0, -2)) table.remove(slot)
    table.releaseUnused()
    table.flush(port)
    expect(table.stats).toMatchObject({ instances: 2, draws: 1, reserved: 3 })
    expect(table.instance(0)).toBe(slots.at(-2))
    expect(table.instance(1)).toBe(slots.at(-1))
    expect(table.audit()).toBeUndefined()
  })

  it('reuses exclusive geometry across a resize then grows the instance range', () => {
    const { events, port, table } = setup()
    const first = { ...CUBE }
    const second = { ...CUBE, vertices: CUBE.vertices.slice() }
    second.vertices[0] = 1
    const old = table.add('a', first, finish(0xabcdef))
    table.flush(port)
    events.length = 0
    table.remove(old)
    const next = table.add('a', second, finish(0xcccccc))
    table.add('b', second, finish(0xcccccc))
    table.flush(port)
    expect(first.vertices[0]).not.toBe(1)
    expect(rowOf(next)).toBe(rowOf(old))
    expect(events.slice(0, 2)).toEqual([['vertices', 1], ['grow', 8, 2]])
    expect(events.some(e => (e as string[])[0] === 'append')).toBe(false)
    expect(table.hasUnused).toBe(false)
  })

  it('recycles a full draw only once its last live instance is released', () => {
    const { events, port, table } = setup()
    const shape = { ...CUBE }, wall = finish(0x888888)
    const a = table.add('a', shape, wall), b = table.add('b', shape, wall)
    table.flush(port)
    events.length = 0
    table.remove(a)
    const other = table.add('other', { ...CUBE }, wall)
    expect(other.batch).not.toBe(b.batch)
    table.remove(b)
    const recycled = table.add('new', { ...CUBE }, wall)
    expect(recycled.batch).toBe(b.batch)
    table.flush(port)
    expect(events[0]).toEqual(['vertices', 1])
    expect(table.hasUnused).toBe(false)
  })

  it('never edits shared geometry or an incompatible index buffer in place', () => {
    for (const shared of [false, true]) {
      const { events, port, table } = setup()
      const shape = { ...CUBE }
      const old = table.add('a', shape, finish(0xf4a835))
      if (shared) table.add('b', shape, finish(0xffcc00, 4))
      table.flush(port)
      events.length = 0
      table.remove(old)
      const indices = shape.indices.slice()
      if (!shared) indices.reverse()
      table.add('replacement', { ...shape, indices }, finish(0x112233))
      table.flush(port)
      expect(events[0]).toEqual(['append', 24, 36, 1, 1])
    }
  })

  it('does not hide a slot reused before submission and coalesces UV-only edits', () => {
    const { events, port, table } = setup()
    const belt = tiled(finish(0x777777, 32, 1, 1), 1, 2)
    const old = table.add('belt', CUBE, belt)
    table.flush(port)
    events.length = 0
    table.remove(old)
    const current = table.add('replacement', CUBE, belt)
    table.flush(port)
    expect(events).toEqual([['pose', [8], 0, 1], ['paint', 8]])
    table.scroll(current, pair(0.125, 0))
    table.scroll(current, pair(0.5, 0))
    table.flush(port)
    expect(events.at(-1)).toEqual(['scroll', 8, 0x3800])
    expect(() => table.paint(current, finish(0x000000))).toThrow(/pass/)
  })
})
