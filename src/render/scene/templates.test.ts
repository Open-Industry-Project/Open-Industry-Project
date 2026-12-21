import { afterEach, expect, it, onTestFinished } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages } from '../../core/parts/partRegistry'
import { instantiatePartScript } from '../../core/parts/partScript'
import { examplePart } from '../parts/examplePart'
import { mount, partOf, testFactory } from './fixture'

afterEach(clearPackages)

it('shares the belt drawing across wired stations while preserving paint and independent drive state', () => {
  const { head, geometry, materials, assets, behavior } = examplePart('oip.belt-conveyor')
  const { def } = instantiatePartScript(behavior)
  const f = mount({ format: PACKAGE_FORMAT, ...head, params: def!.params!, behavior, geometry, materials, assets },
    { runTag: 'RunA', beltColor: '#ff0000' })
  onTestFinished(f.dispose)
  const b = partOf(head.id, { runTag: 'RunB', beltColor: '#0000ff' }, 'b')
  b.position = [0, 0, 5]
  f.sync(f.part, b)
  const a = f.machine().template
  expect(a.drawing?.items.length).toBeGreaterThan(0)
  expect(f.machine('b').template.drawing).toBe(a.drawing)
  expect(f.machine('b').template.params.runTag).toBe('RunB')
  const belt = (id: string) => f.machine(id).slots.find(({ piece }) => piece.fabric)!.slot
  expect(belt('a').color).toEqual([1, 0, 0, 1])
  expect(belt('b').color).toEqual([0, 0, 1, 1])
  f.advance(0.1, { conveyorSpeeds: { a: 1, b: 2 } })
  expect(belt('a').surface.uvRate).toBe(-1)
  expect(belt('b').surface.uvRate).toBe(-2)
  f.sync(f.part, { ...b, params: { ...b.params, width: 3 } })
  expect(f.machine('b').template.drawing).not.toBe(a.drawing)
  expect(f.machine().template).toBe(a)
})

it('tracks a script that reads tag names and invalidates on package changes', () => {
  const pkg: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.draw', name: 'Drawing',
    params: { tag: { type: 'tag', default: '' } },
    geometry: { kind: 'drawn', bounds: { length: 1, width: 1, top: 1 } },
    behavior: "definePart({ geometry(g, p) { return g.box([p.tag.length, 1, 1], [0, 0, 0]) }, step() {} })",
  }
  const f = testFactory()
  onTestFinished(f.dispose)
  const { templates } = f.factory
  const a = partOf(pkg.id, { tag: 'X' })
  const b = partOf(pkg.id, { tag: 'XYZ' }, 'b')
  const first = templates.get(a, pkg).drawing!
  expect(first.items[0]!.mesh.max[0]).toBe(0.5)
  const second = templates.get(b, pkg).drawing!
  expect(second.items[0]!.mesh.max[0]).toBe(1.5)
  templates.forget(pkg)
  expect(templates.get(b, pkg).drawing).not.toBe(second)
  const edited = { ...pkg, behavior: pkg.behavior.replace('p.tag.length', '2 * p.tag.length') }
  expect(templates.get(b, edited).drawing!.items[0]!.mesh.max[0]).toBe(3)
})

it('rebuilds a changed OIP drawing even when all parameter values match', () => {
  const pkg: PartPackage = {
    format: PACKAGE_FORMAT, id: 'test.panel', name: 'Panel',
    params: { width: { type: 'number', default: 2 } },
    geometry: { kind: 'drawn', bounds: { length: 2, width: 1, top: 1 } },
    behavior: `oip Panel {
      param width: number = 2;
      draw {
        mesh bars { finish: "frame" };
        box bars(vec3(width, 1, 1), vec3(0, 0, 0));
      }
    }`,
  }
  const f = mount(pkg)
  onTestFinished(f.dispose)
  const before = f.machine().template
  const edited = { ...pkg, behavior: pkg.behavior.replace('vec3(width', 'vec3(2 * width') }
  const after = f.factory.templates.get(f.part, edited, undefined, f.machine())
  expect(before.drawing!.items[0]!.mesh.max[0]).toBe(1)
  expect(after.drawing!.items[0]!.mesh.max[0]).toBe(2)
})
