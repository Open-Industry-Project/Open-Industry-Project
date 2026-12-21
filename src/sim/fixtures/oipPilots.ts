import { readFileSync } from 'node:fs'
import { archivedBehavior, shippedBehavior } from '../shippedParts.node'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage, type PackageManifest } from '../buildPackage'

export type Pilot = 'blade-stop' | 'diffuse-sensor'
export type Authoring = 'sdk' | 'oip'

const text = (path: string) => readFileSync(path, 'utf8').replace(/\r\n/g, '\n')

function shipped(name: string) {
  const dir = 'examples/parts/' + name
  const manifest: PackageManifest = JSON.parse(text(dir + '/rig.json'))
  return { manifest, source: shippedBehavior(name) }
}

// The two versions share a rig and package id. The SDK drawings also reference
// the shipped materials. Only the manifest colliders enter the contact solver.
export function pilot(name: Pilot, authoring: Authoring) {
  const dir = 'examples/oip-script/' + name
  const manifest: PackageManifest = JSON.parse(text(dir + '/manifest.json'))
  const part = buildPackage(manifest, text(dir + '/behavior.oips'))
  if (authoring === 'oip') return part
  const sdk = shipped(name)
  return buildPackage({ ...manifest, geometry: part.geometry, materials: sdk.manifest.materials }, archivedBehavior(name))
}

export function lanes(count: number, start: number, speed: number): SceneJSON {
  const load = (name: string) => {
    const { manifest, source } = shipped(name)
    return buildPackage(manifest, source)
  }
  const conveyor = load('roller-conveyor'), box = load('box')
  const parts: SceneJSON['parts'] = []
  for (let i = 0; i < count; i++) {
    const z = i * 2
    parts.push({ type: 'part', packageId: conveyor.id, id: 'lane' + i, position: [0, 0.75, z], rotationY: 0,
      params: { length: 8, width: 0.6, speed, fpmUnits: false, accelTime: 0, leftGuard: false, rightGuard: false } })
    parts.push({ type: 'part', packageId: box.id, id: 'box' + i, position: [start, 0.85, z], rotationY: 0,
      params: { length: 0.2, width: 0.2, height: 0.2 } })
  }
  return { version: SCENE_VERSION, packages: [conveyor, box], parts }
}
