import { expect } from 'vitest'
import initContacts from '../contactModule'
import type { PackageManifest, PartPackage } from '../../core/parts/partPackage'
import { validateScene } from '../../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage } from '../buildPackage'
import { nativeScene } from '../nativeScene'
import { NativeWorldFrames, readWorldPacket, WorldFrameDecoder } from '../nativeWorldFrame'
import { shippedParts } from '../shippedParts.node'
import { worldCatalog } from '../webWorld'
import { SimWorld } from '../world'
import { openWorld } from '../worldModule'

/** One project part with cartons on it, run in the Rust world and in the reference runner. */
export const HZ = 60
const Contacts = await initContacts()
type Tags = Record<string, number | boolean | string>
type Row = { at: number[][]; tags: Record<string, unknown> }

export const deck = (name: string, size: number[], offset: number[], quat?: number[]) =>
  ({ name, shape: { kind: 'box', size }, offset, ...(quat && { quat }), conveys: true })

export function bed(behavior: string, links: object[]): PartPackage {
  return buildPackage({ id: 'test.bed', name: 'Bed', geometry: { kind: 'rig', links, joints: [] } } as unknown as PackageManifest, behavior)
}

const box = shippedParts().find(p => p.name === 'Box')!
export const TOP = 0.8
export const HALF = 0.05
export const carton = (id: string, x: number, z: number) => ({ id, type: 'part', packageId: box.id, position: [x, TOP + HALF, z], rotationY: 0,
  params: { length: 0.15, width: 0.15, height: 2 * HALF } })

export function scene(pkg: PartPackage, cartons: ReturnType<typeof carton>[], rotationY = 0): SceneJSON {
  const checked = validateScene({ version: SCENE_VERSION, packages: [pkg, box], parts: [
    { id: 'bed', type: 'part', packageId: pkg.id, position: [0, TOP, 0], rotationY, params: {} }, ...cartons,
  ] })
  if (!checked.ok) throw Error(checked.errors.join('\n'))
  return checked.scene
}

const triples = (positions: ArrayLike<number>, n: number) =>
  Array.from({ length: n }, (_, i) => [positions[3 * i]!, positions[3 * i + 1]!, positions[3 * i + 2]!])

export function reference(scene: SceneJSON, steps: number, inputs: Tags): Row {
  const world = new SimWorld(Contacts, scene)
  try {
    world.setBehaviorDrivenTags(Object.keys(inputs))
    world.setBehaviorInputTags(inputs)
    for (let i = 0; i < steps; i++) world.step()
    const frame = world.frame()
    return { at: triples(frame.positions, scene.parts.length - 1), tags: frame.tags?.bed ?? {} }
  } finally { world.dispose() }
}

export async function rust(scene: SceneJSON, steps: number, inputs: Tags): Promise<Row> {
  let now = 0, error = '', ready = false
  let positions: number[] = []
  const tags: Record<string, unknown> = {}
  const frames = new NativeWorldFrames(0)
  const decoder = new WorldFrameDecoder()
  const world = await openWorld((bytes) => {
    const { message, payload } = readWorldPacket(bytes)
    if (message.type === 'ready') ready = true
    if (message.type === 'error') error = JSON.stringify(message)
    if (message.type === 'frame') positions = Array.from(decoder.accept(frames.frame(message, payload)).positions)
    Object.assign(tags, message.tags?.bed, message.recordPatches?.tags?.set?.bed)
  }, () => now)
  world.catalog(await worldCatalog())
  world.send({ type: 'compile', scene: nativeScene(scene, true), hz: HZ, commands: [] })
  expect(error).toBe('')
  expect(ready).toBe(true)
  world.send({ type: 'setDrivenTags', tags: Object.keys(inputs) })
  world.send({ type: 'setTags', tags: inputs })
  for (let i = 1; i <= steps; i++) {
    now = i * 1000 / HZ + 0.1
    world.pump()
  }
  expect(error).toBe('')
  return { at: triples(positions, scene.parts.length - 1), tags }
}
