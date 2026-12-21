import { sceneToProject } from '../../core/project/project'
import { emptyScene } from '../../core/scene/scene'
import { buildPackage } from '../buildPackage'

/** Two tasks use identical local names. Each reads the other controller's last demand. */
export function crossedArrays(width: number) {
  const task = { name: 'Cycle', intervalMs: 10, priority: 1 }
  const probe = buildPackage({
    id: 'test.crossed-arrays', name: 'Crossed arrays',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, `oip Crossed {
    input primary: [dint; ${width}] = "Demand";
    input secondary: [dint; ${width}] = "Peer::Demand";
    output enableA: bool = "Enabled";
    output enableB: bool = "Peer::Enabled";
    output responseA: [dint; ${width}] = "Measurement";
    output responseB: [dint; ${width}] = "Peer::Measurement";
    write enableA = true;
    write enableB = false;
    for i in 0..len(primary) {
      write responseA[i] = secondary[i];
      write responseB[i] = primary[i];
    }
  }`)
  const source = `PROGRAM Receiver
    VAR_INPUT Enabled : BOOL; Measurement : ARRAY[0..${width - 1}] OF DINT; END_VAR
    VAR_OUTPUT Demand : ARRAY[0..${width - 1}] OF DINT; Last : DINT; END_VAR
    IF Enabled THEN Demand[${width - 1}] := 22; ELSE Demand[${width - 1}] := -11; END_IF;
    Last := Measurement[${width - 1}];
  END_PROGRAM`
  const local = { name: 'Primary', runsOn: 'app', protocol: 'serve', connect: true } as const
  return sceneToProject({
    ...emptyScene(), plcs: [local, { ...local, name: 'Peer' }], packages: [probe],
    parts: [{ type: 'part', id: 'probe', packageId: probe.id, params: {}, position: [0, 1, 0], rotationY: 0 }],
  }, source, 'Crossed', 10, {
    tasks: [task, { ...task, name: 'Other', plc: 'Peer' }],
    programs: [{ name: 'LineA', type: 'Receiver', task: 'Cycle' }, { name: 'LineB', type: 'Receiver', task: 'Other' }],
  })
}
