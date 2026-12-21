import type { PartPackage } from '../../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage } from '../buildPackage'

/** The tip sees the already clamped middle slide. Its beam points at the
 * box only after both followers have moved, even when declared first. */
export function aimedSensor() {
  return buildPackage({
    id: 'test.aimed-sensor', name: 'Aimed sensor',
    geometry: { kind: 'rig', links: [
      { name: 'eye', offset: [0, 0, 0], parent: 'head', shape: { kind: 'frame' }, beam: { range: 3 } },
      { name: 'lens', parent: 'head', shape: { kind: 'box', size: [0.05, 0.05, 0.05] }, offset: [0, 0, 0.1],
        array: { copies: 2, step: [0.1, 0, 0], centered: true } },
      { name: 'head', shape: { kind: 'frame' }, offset: [0, 0, -1], aim: { target: 'tip' } },
      { name: 'tip', shape: { kind: 'frame' }, offset: [0, -1.2, 0] },
      { name: 'middle', offset: [0, 0, 0], shape: { kind: 'box', size: [0.05, 0.05, 0.05] } },
      { name: 'base', offset: [0, 0, 0], shape: { kind: 'frame' } },
    ], joints: [
      { name: 'last', link: 'tip', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 2,
        mimic: { joint: 'mirror', multiplier: -2 } },
      { name: 'mirror', link: 'middle', type: 'prismatic', axis: [1, 0, 0], min: -0.5, max: 0,
        mimic: { joint: 'slide', multiplier: -1, offset: 0.1 } },
      { name: 'slide', link: 'base', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 0.75 },
    ] },
  }, `oip Tracker {
    input active: bool = "Move";
    output seen: bool = "Seen";
    param range: number = 3;
    joint "slide" = move(active, 0.75, 0.5);
    write seen = beam("eye", range);
  }`)
}

export function aimedScene(box: PartPackage): SceneJSON {
  const sensor = aimedSensor()
  return { version: SCENE_VERSION, packages: [sensor, box], parts: [
    { id: 'p', type: 'part', packageId: sensor.id, position: [0, 1.3, 0], rotationY: 0, params: {} },
    { id: 'case', type: 'part', packageId: box.id, position: [1, 0.15, 0], rotationY: 0,
      params: { width: 0.3, length: 0.3, height: 0.3 } },
  ] }
}
