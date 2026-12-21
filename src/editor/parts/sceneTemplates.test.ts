/// <reference types="node" />
import { readFileSync } from 'node:fs'
import { afterAll, describe, expect, it } from 'vitest'
import { buildAuthoredCargoFrame } from '../../core/frame'
import { createPlcDemoScene } from '../demo/demoScenes'
import { Warehouse } from '../../render/scene/warehouse'
import { Factory } from '../../render/scene/factory'
import type { Target } from '../../render/scene/piece'
import { Cargo } from '../../render/scene/cargo'
import { SceneTable } from '../../render/scene/table'
import { GLOW } from '../../render/scene/surface'
import { listPackages, clearPackages, registerPackage, unregisterPackage } from '../../core/parts/partRegistry'
import { behaviorOnlyChange } from '../../core/parts/partReload'
import { buildPackage } from '../../sim/buildPackage'
import type { SdkPart } from '../../core/types'
import { Assets, assetUrl, type Source, type Textures } from '../../render/scene/assets'
import { decodeGlb } from '../../render/scene/glb'
import { Templates } from '../../render/scene/templates'
import { registerBundledPackages } from './bundledExamples'

class ProjectAssets extends Assets {
  private files = new Map<string, ReturnType<typeof decodeGlb>>()
  override model(source: Source) {
    const path = 'public' + assetUrl(source)
    let file = this.files.get(path)
    if (!file) this.files.set(path, file = decodeGlb(readFileSync(path)))
    return file
  }
}

const textures: Textures = { map: () => 1, embedded: () => 2, pattern: () => 3 }
registerBundledPackages()
const catalog = listPackages()
const templates = new Templates(new ProjectAssets(), textures)

afterAll(() => clearPackages())

it('retains mounted geometry across a script edit, a later scene sync and a new placement', () => {
  const first = buildPackage({
    id: 'user.live-template', name: 'Live part',
    geometry: { kind: 'rig', joints: [], links: [{
      name: 'body', offset: [0, 0, 0], shape: { kind: 'box', size: [1, 1, 1] }, lamps: [{ name: 'lit', emissive: [0, 1, 0] }],
    }] },
  }, 'definePart({ step(ctx) { ctx.lamps.lit = true } })')
  const next = buildPackage(first, "definePart({ step(ctx) { ctx.report('test', 1) } })")
  const table = new SceneTable<Target>(4, true)
  const factory = new Factory(table, new ProjectAssets(), textures, () => {})
  const part: SdkPart = { type: 'part', id: 'first', packageId: first.id, position: [0, 0, 0], rotationY: 0, params: {} }
  const scene = { ...factory.scene, parts: [part] }
  registerPackage(first)
  try {
    factory.sync(scene, true)
    const machine = factory.machines.get(part.id)!
    const slot = machine.slots[0]!.slot
    const frame = buildAuthoredCargoFrame(scene.parts)
    factory.apply({ ...frame, simTime: 1, lamps: { first: { lit: true } }, displays: { first: { count: 1 } } })
    expect(slot.surface.flags & GLOW).toBe(GLOW)
    expect(machine.displays).toEqual({ count: 1 })
    expect(behaviorOnlyChange(first, next)).toBe(true)
    registerPackage(next)
    factory.replaceBehavior(first, next)
    factory.apply({ ...frame, simTime: 2 })
    expect(slot.surface.flags & GLOW).toBe(0)
    expect(machine.displays).toEqual({})
    factory.sync({ ...scene, parts: [{ ...part }, { ...part, id: 'second' }] })
    expect(factory.machines.get(part.id)).toBe(machine)
    expect(machine.pkg).toBe(next)
    expect(machine.slots[0]!.slot).toBe(slot)
    expect(factory.machines.get('second')!.template).toBe(machine.template)
    registerPackage({ ...next, geometry: { kind: 'rig', joints: [], links: [{
      name: 'body', offset: [0, 0, 0], shape: { kind: 'box', size: [2, 1, 1] },
    }] } })
    factory.refreshPackage(next.id)
    expect(factory.machines.get(part.id)).not.toBe(machine)
  } finally {
    factory.dispose()
    unregisterPackage(first.id)
  }
})

describe('direct catalog geometry', () => {
  for (const pkg of catalog) {
    it(pkg.id, async () => {
      const part: SdkPart = { type: 'part', id: 'test', packageId: pkg.id, position: [0, 0, 0], rotationY: 0, params: {} }
      if (pkg.geometry.kind === 'cargo' || pkg.unit) {
        const frame = buildAuthoredCargoFrame([part])
        const table = new SceneTable<Target>(4, true)
        const cargo = new Cargo(table, templates, () => {})
        cargo.apply(frame)
        expect(frame.count).toBeGreaterThan(0)
        expect(cargo.bodies.size).toBe(frame.count)
        expect(table.stats.instances).toBeGreaterThanOrEqual(frame.count)
        for (const id of frame.ids) expect(cargo.pick(id)?.partId).toBe(part.id)
        return
      }
      const compiled = templates.get(part, pkg)
      const pieces = compiled.pieces.concat(...await Promise.all(compiled.models))
      expect(pieces.length).toBeGreaterThan(0)
      expect(templates.get({ ...part, id: 'other', position: [5, 1, 2] }, pkg)).toBe(compiled)
      for (const p of pieces) {
        expect(p.local.every(Number.isFinite)).toBe(true)
        expect(p.surface.color.every(Number.isFinite)).toBe(true)
        expect(p.mesh.indices.length).toBeGreaterThan(0)
        if (p.link) expect(compiled.indices.has(p.link)).toBe(true)
      }
    })
  }
})

it('keeps machinery resident through edits, Play and Stop in the palletizer', async () => {
  const table = new SceneTable<Target>(4, true)
  const assets = new ProjectAssets()
  const factory = new Factory(table, assets, textures, () => {})
  const scene = createPlcDemoScene()
  const building = new Warehouse(table, assets, textures, () => {})
  building.sync(scene, new Set())
  await building.loading
  expect(table.stats.instances).toBeGreaterThan(100)
  building.update([0, 40, 0], [0, -1, 0], true, 1)
  factory.sync(scene, true)
  await Promise.all(Array.from(factory.machines.values()).flatMap(m => m.template.models))
  expect(factory.machines.size).toBeGreaterThan(20)
  const machine = [...factory.machines.values()].find(m => m.pkg.id === 'oip.six-axis-robot')!
  const id = machine.part.id
  const initial = machine.root.slice()
  const joint = machine.template.rig!.joints[0]!
  const link = machine.template.rig!.links.find(l => l.parent === joint.link && l.shape.kind === 'mesh')!
  const slot = machine.slots.find(s => s.piece.link === link.name)!.slot
  const model = slot.model.slice()
  machine.pose({ [joint.name]: 0.17 })
  expect(slot.model).not.toEqual(model)
  machine.pose(machine.template.idle)
  expect(slot.model).toEqual(model)
  const other = [...factory.machines.values()].find(m => m !== machine && !m.pkg.conveyor)!
  const edit = { ...scene, parts: scene.parts.map(p => p.id === other.part.id ? { ...p, rotationY: p.rotationY + 0.1 } : p) }
  factory.sync(edit)
  expect(factory.machines.get(id)).toBe(machine)
  expect(machine.slots.some(m => m.slot === slot)).toBe(true)
  factory.apply({ ...buildAuthoredCargoFrame(scene.parts), simTime: 1, joints: { [id]: { [joint.name]: 0.17 } }, basePoses: { [id]: { pos: [1, 2, 3], yaw: 0.2 } } })
  expect(machine.root.slice(12, 15)).toEqual([1, 2, 3])
  expect(slot.model).not.toEqual(model)
  factory.stop()
  expect(machine.root).toEqual(initial)
  expect(slot.model).toEqual(model)
  building.dispose()
  factory.dispose()
  expect(table.stats.instances).toBe(0)
})

it('retains mounted templates when a wired line exceeds the placement cache', async () => {
  const table = new SceneTable<Target>(1, true)
  const assets = new ProjectAssets()
  const factory = new Factory(table, assets, textures, () => {})
  const parts = Array.from({ length: 72 }, (_, i): SdkPart => ({
    type: 'part', packageId: 'oip.diffuse-sensor', id: 'eye' + i,
    position: [i, 1, 0], rotationY: 0, params: { maxRange: 1 + .01 * i },
  }))
  const scene = { ...createPlcDemoScene(), parts }
  factory.sync(scene, true)
  const first = factory.machines.get('eye0')!
  const last = factory.machines.get('eye71')!
  expect(first.template).not.toBe(last.template)
  await Promise.all([...factory.machines.values()].flatMap(m => m.template.models))
  const slot = first.slots[0]!.slot
  const before = slot.model
  const copied = parts.map(part => ({ ...part, params: { ...part.params } }))
  factory.sync({ ...scene, parts: copied }, true)
  expect(factory.machines.get('eye0')).toBe(first)
  expect(slot.model).toBe(before)
  const next = copied.map((p,i) => i ? p : { ...p, params: { ...p.params, maxRange: 2 } })
  factory.sync({ ...scene, parts: next })
  expect(factory.machines.get('eye0')).not.toBe(first)
  expect(factory.machines.get('eye71')).toBe(last)
  factory.dispose()
})
