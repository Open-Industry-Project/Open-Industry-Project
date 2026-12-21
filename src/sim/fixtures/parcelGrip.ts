import { readFileSync } from 'node:fs'
import { registerPackage } from '../../core/parts/partRegistry'
import { createSdkPart } from '../../core/scene/scene'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage } from '../buildPackage'
import type { Direct } from '../runInputs'
import { shippedBehavior } from '../shippedParts.node'

const dir = 'examples/parts/box/'
export const box = buildPackage(JSON.parse(readFileSync(dir + 'rig.json', 'utf8')), shippedBehavior('box'))

export function parcelScene(): SceneJSON {
  registerPackage(box)
  const rigid = createSdkPart(box, 'regular', [-2, .4, 0], 0)
  const bag = createSdkPart(box, 'parcel', [0, .55, 0], .4)
  Object.assign(bag.params, { cargoModel: 'softParcel', height: .3, mass: 2 })
  return { version: SCENE_VERSION, parts: [rigid, bag], packages: [box] }
}

const partId = 'parcel'
const bodyId = 2

// One second at 100 Hz. Each handoff happens within a single command boundary.
export const parcelSteps: { steps: number; inputs: Direct[] }[] = [
  { steps: 5, inputs: [] },
  { steps: 5, inputs: [
    { type: 'freezeBody', partId, frozen: true },
    { type: 'moveBody', partId, position: [0.5, 1, 0], rotation: [0, 0, 0, 1] },
  ] },
  { steps: 5, inputs: [
    { type: 'freezeBody', partId, frozen: false },
    { type: 'grabBody', bodyId },
    { type: 'setGrabbedPose', bodyId, position: [1, 1, 0], quat: [0, 0, 0, 1] },
  ] },
  { steps: 5, inputs: [
    { type: 'releaseBody', bodyId },
    { type: 'holdBody', partId, held: true },
    { type: 'setHoldTarget', partId, position: [1.5, 1, 0], rotationY: 0.25 },
  ] },
  { steps: 80, inputs: [{ type: 'holdBody', partId, held: false }] },
]

export const parcelProbe = { times: [0, 0.05, 0.1, 0.15, 0.2, 0.21, 1], include: { cargo: true }, cargo: [bodyId] }
