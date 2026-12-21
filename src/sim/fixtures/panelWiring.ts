import { readFileSync } from 'node:fs'
import { SCENE_VERSION, type SceneJSON, type SdkPart } from '../../core/types'
import { buildPackage } from '../buildPackage'
import type { MainToWorker } from '../protocol'
import { shippedBehavior } from '../shippedParts.node'

/** An unwired contact stays closed while its input and lamp join a running PLC. */
export function panelWiring() {
  const part = (name: string) =>
    buildPackage(JSON.parse(readFileSync(`examples/parts/${name}/rig.json`, 'utf8')), shippedBehavior(name))
  const panel = part('push-button')
  const reader = part('diffuse-sensor')
  const button: SdkPart = { type: 'part', id: 'panel', packageId: panel.id, position: [0, 0, 0], rotationY: 0,
    params: { normallyClosed: true, lampSource: 'tag', tag: 'Unwired', lampTag: 'Unused' } }
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [panel, reader], parts: [button,
    { type: 'part', id: 'reader', packageId: reader.id, position: [2, 0.5, -1], rotationY: 0,
      params: { mark: 'code', tag: 'Clear' } },
  ] }
  const source = 'VAR Eye, Run : BOOL; Count : DINT; END_VAR Count := Count + 1; Run := Eye;'
  const changed = { ...button, params: { ...button.params, tag: 'Eye', lampTag: 'Run' } }
  const edit = { type: 'rebindProgram' as const, wired: { inputs: ['Eye'], outputs: ['Run'] } }
  const updates: MainToWorker[] = [
    { type: 'updatePatch', changes: [[0, changed]] },
    edit,
    { type: 'setDrivenTags', tags: ['Run'] },
  ]
  return { scene, source, edit, updates }
}
