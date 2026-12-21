import { readFileSync } from 'node:fs'
import type { RigLink } from '../../core/parts/partPackage'
import { SCENE_VERSION, type SceneJSON } from '../../core/types'
import { buildPackage } from '../buildPackage'
import { shippedBehavior } from '../shippedParts.node'

export function feederScene(language: 'oip' | 'sdk', layout: 'separate' | 'combined' | 'carrying' = 'separate') {
  const combined = layout === 'combined'
  const carrying = layout === 'carrying'
  function example(name: string) {
    const dir = 'examples/parts/' + name
    return buildPackage(JSON.parse(readFileSync(dir + '/rig.json', 'utf8')),
      shippedBehavior(name))
  }
  const box = example('box')
  const source = buildPackage({
    id: 'test.source', name: 'Source',
    geometry: { kind: 'rig', links: [
      { name: 'hand', shape: { kind: 'frame' }, offset: [0, carrying ? 0.2 : 0, 0],
        grip: { zone: { size: [0.1, 0.1, 0.1] } }, lamps: [{ name: 'ready', emissive: [1, 0, 0] }] },
      ...(combined ? [{ name: 'outlet', shape: { kind: 'frame' }, offset: [3, 0.5, 0],
        zone: { size: [2, 1, 2] } } satisfies RigLink] : []),
    ], joints: [{ name: 'slide', link: 'hand', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 }] },
  }, language === 'oip' ? `oip Feeder {
    param stroke: number = 1;
    param extend: number = 0.4;
    param retract: number = 0.2;
    param interval: number = 0.1;
    param product: string = ${JSON.stringify(box.id)} { product: true };
    input move: bool = "Move";
    input run: bool = "Run";
    output count: int = "Made";
    component cylinder { joint: "slide", tagParam: "move", strokeParam: "stroke",
      extendTimeParam: "extend", retractTimeParam: "retract" };
    component gripper { gripper: "hand", lamp: "ready", tagParam: "run"${carrying ? '' : ', whenExtended: "slide"'} };
    component spawner { productParam: "product", intervalParam: "interval", offset: [3, 0.5, 0],
      runTagParam: "run", countTagParam: "count", whenExtended: "slide" };
    ${combined ? `
    input block: bool = "Block";
    output done: int = "Done";
    output rate: real = "Rate";
    output cycle: real = "Cycle";
    component despawner { zone: "outlet", blockTagParam: "block",
      countTagParam: "done", rateTagParam: "rate", cycleTagParam: "cycle" };
    ` : ''}
  }` : `definePart({
    joints: ['slide'], grippers: ['hand'], lamps: ['ready'],
    params: {
      stroke: { type: 'number', default: 1 }, extend: { type: 'number', default: 0.4 },
      retract: { type: 'number', default: 0.2 }, interval: { type: 'number', default: 0.1 },
      product: { type: 'string', product: true, default: ${JSON.stringify(box.id)} },
      move: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Move' },
      run: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Run' },
      count: { type: 'tag', dir: 'out', stType: 'INT', default: 'Made' },
    },
    components: [
      { kind: 'cylinder', joint: 'slide', tagParam: 'move', strokeParam: 'stroke',
        extendTimeParam: 'extend', retractTimeParam: 'retract' },
      { kind: 'gripper', gripper: 'hand', lamp: 'ready', tagParam: 'run', whenExtended: 'slide' },
      { kind: 'spawner', productParam: 'product', intervalParam: 'interval', offset: [3, 0.5, 0],
        runTagParam: 'run', countTagParam: 'count', whenExtended: 'slide' },
    ],
  })`)
  const sink = example('despawner')
  const scene: SceneJSON = { version: SCENE_VERSION, packages: [source, sink, box], parts: [
    { id: 'p', type: 'part', packageId: source.id, position: [0, 0, 0], rotationY: 0, params: {} },
    { id: 's', type: 'part', packageId: sink.id, position: [3, 0, 0], rotationY: 0,
      params: { countTag: 'Done', rateTag: 'Rate', cycleTag: 'Cycle', blockTag: 'Block', countOnly: box.id } },
  ] }
  if (combined) scene.parts.pop()
  if (carrying) scene.parts.push({
    id: 'picked', type: 'part', packageId: box.id, position: [1, 0.2, 0], rotationY: 0, params: {},
  })
  return { scene, source, sink }
}
