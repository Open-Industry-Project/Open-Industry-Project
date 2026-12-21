import { readFileSync } from 'node:fs'
import type { PartComponent } from '../../core/parts/partApi'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage, type PackageManifest } from '../buildPackage'
import { lanes, type Authoring } from './oipPilots'

const folder = 'examples/oip-script/accumulation-conveyor/'
const manifest: PackageManifest = JSON.parse(readFileSync(folder + 'manifest.json', 'utf8'))
const source = readFileSync(folder + 'behavior.oips', 'utf8')

// Author an independent SDK program against the same rig, parameters and wiring.
export function accumulation(authoring: Authoring) {
  const pkg = buildPackage(manifest, source)
  if (authoring === 'oip') return pkg
  const components: PartComponent[] = [
    { kind: 'presence', tagParam: 'occupied', rangeParam: 'range', beam: 'eye', lamp: 'led' },
    { kind: 'surfaceDrive', speedParam: 'speed', accelTimeParam: 'ramp', decelTimeParam: 'ramp',
      runFrom: 'permit', runningTagParam: 'running' },
    { kind: 'encoder', pitchParam: 'pitch', distanceTagParam: 'travel', pulseTagParam: 'pulse' },
    { kind: 'logic', name: 'AccumulationConveyor', outputs: {
      permit: ['and', ['or', ['not', ['driven', 'enable']], ['input', 'enable']],
        ['or', ['input', 'release'], ['not', ['previous', 'occupied']]]],
    } },
  ]
  return buildPackage({ ...manifest, geometry: pkg.geometry }, 'definePart(' +
    JSON.stringify({ params: pkg.params, lamps: ['led'], components }) + ')')
}

export function accumulationScene(authoring: Authoring, count: number, cargo = 0): SceneJSON {
  const pkg = accumulation(authoring)
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [pkg], parts: [] }
  const base = cargo ? lanes(cargo, -0.55, 0.5) : undefined
  if (base) scene.packages!.push(base.packages!.find(p => p.geometry.kind === 'cargo')!)
  for (let i = 0; i < count; i++) {
    scene.parts.push({
      type: 'part', id: 'belt' + i, packageId: pkg.id, position: [0, 0.75, i * 2], rotationY: 0,
      params: { occupied: 'Occupied' + i, permit: 'Permit' + i, running: 'Running' + i, travel: 'Travel' + i, pulse: 'Pulse' + i },
    })
    if (i < cargo) scene.parts.push(base!.parts[2 * i + 1]!)
  }
  return scene
}
