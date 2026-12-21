import { afterEach, describe, expect, it } from 'vitest'
import { fromTRS, ident, mul } from '../../core/geometry/affine'
import { PACKAGE_FORMAT } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { examplePart } from '../parts/examplePart'
import { partOf, recordPort, testFactory } from './fixture'
import { CUBE, CYLINDER } from './mesh'
import { finish } from './surface'
import { rowOf, SceneTable } from './table'

afterEach(clearPackages)

function recording() {
  const { port, events } = recordPort()
  const commands: { op: number; columns: number[][] }[] = []
  port.drag_poses = (op, ...columns) => commands.push({ op, columns: columns.map(c => [...c]) })
  return { port, events, commands }
}

const at = (x: number) => fromTRS([x, 0, 0])
const white = finish(0xffffff)

describe('native rigid editor motion', () => {
  it('keeps one translation for a group and falls back to roots for rotations and independent snaps', () => {
    const { commands, port, events } = recording()
    const table = new SceneTable<string>(1, true)
    table.opening()
    table.enableDragPoses()
    const [a, b, c] = ['a', 'b', 'c'].map(id => table.add(id, CUBE, white, undefined, true, undefined, true))
    const other = table.add('other', CUBE, white)
    const first = at(1), second = at(2), third = at(3)
    table.flush(port)
    events.length = 0
    function move(one: number[], two: number[]) {
      table.placeRigid(c!, two, third)
      table.placeRigid(a!, one, first)
      table.placeRigid(b!, one, second)
      table.flush(port)
    }
    move(at(0), at(5))
    expect(events).toEqual([])
    expect(commands[0]!.columns.slice(0, 3)).toEqual([[0, 1, 2], [0, 0, 1], [...first, ...second, ...third]])
    table.paint(other, finish(0x445566))
    move(at(1), at(6))
    move(at(3), at(8))
    expect(commands.slice(1)).toEqual([{ op: 40, columns: [[1, 0, 0]] }, { op: 40, columns: [[3, 0, 0]] }])
    const rotation = fromTRS([4, 1, 0], [0, 1, 0, 0])
    move(rotation, at(8))
    expect(a!.model).toEqual(mul(rotation, first))
    expect(c!.model).toEqual(at(11))
    move(at(1), at(9))
    move(at(0), at(5))
    expect(commands.map(c => c.op)).toEqual([38, 40, 40, 39, 39, 40])
    expect(commands[3]!.columns).toEqual([[...rotation, ...at(8)]])
    expect(commands[5]!.columns).toEqual([[0, 0, 0]])
  })

  it('resolves current rows after growth, repacking and slot reuse', () => {
    const { commands, port, events } = recording()
    const table = new SceneTable<string>(1, true)
    table.opening()
    table.enableDragPoses()
    const slot = table.add('a', CYLINDER, white, undefined, true, undefined, true)
    const local = ident()
    table.flush(port)
    const original = rowOf(slot)
    table.placeRigid(slot, at(1), local)
    table.flush(port)
    table.placeRigid(slot, at(2), local)
    for (let i = 0; i < 12; i++) table.add(String(i), CUBE, white)
    table.flush(port)
    expect(rowOf(slot)).toBeGreaterThan(original)
    expect(commands.map(c => c.columns[0])).toEqual([[original], [rowOf(slot)]])
    table.placeRigid(slot, at(3), local)
    table.releaseUnused()
    table.flush(port)
    expect(commands).toHaveLength(2)
    table.placeRigid(slot, at(4), local)
    table.paint(slot, finish(0x222222))
    table.flush(port)
    expect(commands[2]!.op).toBe(38)
    expect(commands[2]!.columns[3]).toEqual(slot.color.map(Math.fround))
    table.placeRigid(slot, at(5), local)
    table.remove(slot)
    const replacement = table.add('b', CYLINDER, white, at(19))
    table.flush(port)
    expect(commands).toHaveLength(3)
    expect(events).toContainEqual(['pose', [rowOf(replacement)], 19, 1])
    expect(table.audit()).toBeUndefined()
  })

  it('leaves hidden rows, overridden poses and ordinary browser slots on the existing upload path', () => {
    const { commands, port, events } = recording()
    const table = new SceneTable<string>(1, true)
    table.opening()
    const a = table.add('a', CUBE, white, undefined, true, undefined, true)
    expect(table.placeRigid(a, at(1), at(2))).toBe(false)
    table.enableDragPoses()
    const b = table.add('b', CUBE, white, undefined, true, undefined, true)
    table.flush(port)
    table.placeRigid(b, at(2), at(1))
    table.show(b, false)
    table.flush(port)
    table.show(b, true)
    table.placeRigid(b, at(5), at(1))
    table.move(b, at(11))
    table.flush(port)
    expect(commands).toHaveLength(0)
    expect(events).toContainEqual(['pose', [rowOf(b)], 11, 1])
  })

  it('moves real conveyor assemblies and deck proxies in the same binding', () => {
    const { head, geometry, materials, assets, behavior } = examplePart('oip.belt-conveyor')
    const { def, error } = instantiatePartScript(behavior)
    if (!def?.params) throw Error('Conveyor did not load ' + error)
    registerPackage({ format: PACKAGE_FORMAT, ...head, params: def.params, behavior, geometry, materials, assets })
    const f = testFactory()
    f.table.enableDragPoses()
    const { commands, port } = recording()
    const move = (x: number) => {
      f.sync({ ...partOf(head.id), position: [x, .5, 0] }, { ...partOf(head.id, {}, 'b'), position: [x, .5, 2.4] })
      f.table.flush(port)
    }
    move(3.2)
    commands.length = 0
    move(3.4382)
    move(3.7382)
    move(6.77284523)
    expect(commands.map(c => c.op)).toEqual([38, 40, 40])
    const rows = commands[0]!.columns[0]!
    expect(rows.length).toBeGreaterThan(40)
    expect(commands.at(-1)!.columns).toEqual([[6.77284523 - 3.4382, 0, 0]])
    expect(f.table.audit()).toBeUndefined()
    f.dispose()
  })
})
