import { sceneToProject } from '../../core/project/project'
import { createPart, emptyScene } from '../../core/scene/scene'

/** Each device has its own copy of the program. Only the network and the
 * per-placement settings address the two banks. No scene tag selects a cell. */
export function networkArrays() {
  const source = `PROGRAM Station
    VAR_INPUT Rx : ARRAY[-1..65536] OF DINT; END_VAR
    VAR_OUTPUT Tx : ARRAY[-1..65536] OF DINT; Result : DINT; END_VAR
    Tx[65536] := Rx[-1] + Rx[65536];
    Result := Tx[65536];
  END_PROGRAM`
  const names = ['West', 'East']
  const scene = { ...emptyScene(), parts: names.map((name, i) => createPart('group', 'cell' + name, [i, 0, 0])) }
  const task = { name: 'Cycle', intervalMs: 10, priority: 1 }
  return sceneToProject(scene, '', 'Machine network', 10, {
    tasks: [task],
    programs: names.map((name, i) => ({
      name, type: 'Station', task: task.name, machineRoot: scene.parts[i]!.id, machinePlc: name,
      parameters: [{ name: 'Bias', kind: 'number', default: 1, value: i ? 7 : 3, targets: [{ kind: 'plc', variable: 'Rx[65536]' }] }],
    })),
    devices: names.map(name => ({
      name, scanMs: 10, source, tasks: [task],
      programs: [{ name: 'Main', type: 'Station', task: task.name, binding: name }],
    })),
    links: [
      { from: 'West.Tx[65536]', to: 'East.Rx[-1]' },
      { from: 'East.Tx[65536]', to: 'West.Rx[-1]' },
    ],
  }, undefined, 100)
}
