import type { ProjectJSON } from '../../src/core/project/project'
import { PROJECT_VERSION } from '../../src/core/project/project'
import { SCENE_VERSION } from '../../src/core/types'
import { buildPackage } from '../../src/sim/buildPackage'

/** The lift moves while the drive is steady. A lamp changes every scan and
 * the second actuator and other lamps spend most steps holding their state. */
export function componentLine(): ProjectJSON {
  const lamps = ['cycling', 'enabled', 'ready', 'fault']
  const pkg = buildPackage({
    id: 'bench.station', name: 'Component station',
    geometry: { kind: 'rig', links: [
      { name: 'belt', shape: { kind: 'box', size: [2, 0.1, 1] }, offset: [0, 0, 0], conveys: true },
      { name: 'a', shape: { kind: 'frame' }, offset: [0, 0, 0] },
      { name: 'b', shape: { kind: 'frame' }, offset: [0, 0, 0] },
      ...lamps.map(name => ({ name, shape: { kind: 'frame' as const }, offset: [0, 0, 0] as [number, number, number],
        lamps: [{ name, emissive: [1, 0, 0] as [number, number, number] }] })),
    ], joints: [
      { name: 'lift', link: 'a', type: 'prismatic', axis: [0, 1, 0], min: 0, max: 1 },
      { name: 'push', link: 'b', type: 'prismatic', axis: [1, 0, 0], min: 0, max: 1 },
    ] },
  }, `definePart({
    lamps: ['cycling', 'enabled', 'ready', 'fault'], joints: ['lift', 'push'],
    params: {
      rate: { type: 'number', default: 1 },
      enabled: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Running' },
      cycling: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Flash' },
      ready: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Ready' },
      fault: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Fault' },
      up: { type: 'tag', dir: 'in', stType: 'BOOL', default: 'Raise' },
    },
    components: [
      { kind: 'surfaceDrive', speedParam: 'rate', runTagParam: 'enabled' },
      { kind: 'jointActuator', joint: 'lift', tagParam: 'up', travelSeconds: 0.25, stroke: 0.5 },
      { kind: 'jointActuator', joint: 'push', tagParam: 'ready', travelSeconds: 0.5, stroke: 1 },
      { kind: 'indicator', lamp: 'cycling', tagParam: 'cycling' },
      { kind: 'indicator', lamp: 'enabled', tagParam: 'enabled' },
      { kind: 'indicator', lamp: 'ready', tagParam: 'ready' },
      { kind: 'indicator', lamp: 'fault', tagParam: 'fault' },
    ],
  })`)
  const parts: ProjectJSON['scene']['parts'] = []
  for (let i = 0; i < 200; i++) parts.push({ type: 'part', id: 'station' + i, packageId: pkg.id,
    position: [i % 20 * 3, 1, Math.floor(i / 20) * 3], rotationY: 0, params: {} })
  return { version: PROJECT_VERSION, name: 'Mixed components', simHz: 60, stScanMs: 10, packages: [pkg],
    scene: { version: SCENE_VERSION, parts },
    stProgram: `VAR_OUTPUT Running, Flash, Ready, Fault, Raise : BOOL; END_VAR
VAR Cycle : DINT; END_VAR
Cycle := Cycle + 1;
Running := TRUE;
Flash := NOT Flash;
Ready := (Cycle MOD 180) < 90;
Raise := (Cycle MOD 60) < 30;` }
}
