import { describe, expect, it, onTestFinished } from 'vitest'
import { sceneToProject, type ProjectJSON } from '../core/project/project'
import { createPart, emptyScene } from '../core/scene/scene'
import { machineControllerId } from '../plc/machineControllers'
import { buildPackage } from './buildPackage'
import { crossedArrays } from './fixtures/crossedArrays'
import { networkArrays } from './fixtures/networkArrays'
import { createCore, type CoreInput, type CoreRequest, type CoreResult } from './coreApi'

const counter = `PROGRAM Main
  VAR Drive : BOOL; END_VAR
  VAR_OUTPUT Count : DINT; END_VAR
  Count := Count + 1;
  Drive := Count >= 5;
END_PROGRAM`
const station = `PROGRAM Station
  VAR_INPUT Quantity : INT; END_VAR
  VAR_OUTPUT Applied : INT; END_VAR
  Applied := Applied + Quantity + 1;
END_PROGRAM`
const task = { name: 'Cycle', intervalMs: 10, priority: 1 }
const clearPorts = { type: 'rebindProgram' as const, wired: { inputs: [], outputs: [] } }

async function start(backend: 'general' | 'linked', project: ProjectJSON, tags: string[]) {
  const api = await createCore()
  onTestFinished(() => api.dispose())
  async function ask<Q extends CoreRequest>(q: Q): Promise<CoreResult<Q['op']>> {
    const reply = await api.request(q)
    if (!reply.ok) throw Error(JSON.stringify(reply.error))
    return reply.value
  }
  const { session } = await ask({ op: 'open', project: { ...project, simHz: 100 } })
  const { plan } = await ask({ op: 'plan', session, backend })
  const { run } = await ask({ op: 'start', session, plan })
  const inspect = () => ask({ op: 'inspect', session, runs: [run], tags })
  const recorded = async () => (await ask({ op: 'recording', session, run })).inputs
  return {
    step: (steps: number) => ask({ op: 'step', session, run, steps, tags }),
    send: (input: CoreInput) => ask({ op: 'input', session, run, input }),
    recorded,
    async reject(input: CoreInput) {
      // A rejected edit must leave the pending scan for the next step.
      const before = await inspect()
      const inputs = await recorded()
      expect(await api.request({ op: 'input', session, run, input })).toMatchObject({ ok: false })
      expect(await inspect()).toEqual(before)
      expect(await recorded()).toEqual(inputs)
    },
  }
}

describe.each(['general', 'linked'] as const)('%s Core API controller wiring', backend => {
  it('keeps peer inputs and placement settings separate in unwired arrays', async () => {
    const run = await start(backend, networkArrays(), ['West.Result', 'East.Result', 'West.Rx[65535]', 'East.Rx[65535]'])
    expect(await run.step(4)).toMatchObject({
      scans: 6, tags: { 'West.Result': 13, 'East.Result': 17, 'West.Rx[65535]': 0, 'East.Rx[65535]': 0 },
    })
    await run.reject({ ...clearPorts, controller: machineControllerId('West')! })
    expect(await run.step(96)).toMatchObject({ scans: 198, tags: { 'West.Result': 493, 'East.Result': 497 } })
  })

  it('refuses changes to the network placeholder and machine PLCs without a main program', async () => {
    const project = sceneToProject(emptyScene(), '', 'Cells', 10, {
      tasks: [], programs: [], devices: ['West', 'East'].map(name => ({
        name, scanMs: 10, source: counter, tasks: [task],
        programs: [{ name: 'Line', type: 'Main', task: 'Cycle' }],
      })),
    })
    const run = await start(backend, project, ['West::Line.Count', 'East::Line.Count'])
    expect(await run.step(4)).toMatchObject({ scans: 6 })
    await run.reject({ type: 'setScanPeriod', periodSec: 0.02 })
    await run.reject(clearPorts)
    await run.reject({ ...clearPorts, controller: machineControllerId('West')! })
    expect(await run.step(2)).toMatchObject({ scans: 10, tags: { 'West::Line.Count': 5, 'East::Line.Count': 5 } })
  })

  it('keeps the link between program instances when new ports would drop it', async () => {
    const project = sceneToProject(emptyScene(), station, 'Links', 10, {
      tasks: [task], programs: ['West', 'East'].map(name => ({ name, type: 'Station', task: 'Cycle' })),
      links: [{ from: 'West.Applied', to: 'East.Quantity' }],
    })
    const run = await start(backend, project, ['West.Applied', 'East.Applied'])
    expect(await run.step(4)).toMatchObject({ tags: { 'West.Applied': 3, 'East.Applied': 6 } })
    await run.reject(clearPorts)
    expect(await run.step(2)).toMatchObject({ tags: { 'West.Applied': 5, 'East.Applied': 15 } })
  })

  it('preserves an input supplied by a machine parameter', async () => {
    const scene = { ...emptyScene(), parts: [createPart('group', 'root', [0, 0, 0])] }
    const project = sceneToProject(scene, station, 'Parameters', 10, {
      tasks: [task], programs: [{
        name: 'West', type: 'Station', task: 'Cycle', machineRoot: 'root', machinePlc: null,
        parameters: [{ name: 'Batch', kind: 'number', default: 1, value: 7, targets: [{ kind: 'plc', variable: 'Quantity' }] }],
      }],
    })
    const run = await start(backend, project, ['West.Applied'])
    expect(await run.step(4)).toMatchObject({ tags: { 'West.Applied': 24 } })
    await run.reject(clearPorts)
    expect(await run.step(2)).toMatchObject({ tags: { 'West.Applied': 40 } })
  })

  it('splits default array bindings between controllers before either program scans', async () => {
    const project = crossedArrays(1025)
    const run = await start(backend, project, ['LineA.Last', 'Peer::LineB.Last'])
    expect(await run.step(2)).toMatchObject({ scans: 2, tags: { 'LineA.Last': 0, 'Peer::LineB.Last': 0 } })
    expect(await run.step(1)).toMatchObject({ scans: 4, tags: { 'LineA.Last': -11, 'Peer::LineB.Last': 22 } })
  })

  it('rewires only the named local controller and retains both PLC images', async () => {
    const probe = buildPackage({
      id: 'test.probe', name: 'Probe',
      geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
    }, `oip Probe {
      input local: bool = "Drive";
      input peer: bool = "Peer::Drive";
      output a: bool = "PrimaryActive";
      output b: bool = "PeerActive";
      write a = local;
      write b = peer;
    }`)
    const local = { name: 'Primary', runsOn: 'app', protocol: 'serve', connect: true } as const
    const project = sceneToProject({
      ...emptyScene(), plcs: [local, { ...local, name: 'Peer' }], packages: [probe],
      parts: [{ type: 'part', id: 'probe', packageId: probe.id, params: {}, position: [0, 1, 0], rotationY: 0 }],
    }, counter, 'Local', 10, {
      tasks: [task, { ...task, name: 'Other', plc: 'Peer' }],
      programs: [{ name: 'LineA', type: 'Main', task: 'Cycle' }, { name: 'LineB', type: 'Main', task: 'Other' }],
    })
    const run = await start(backend, project, ['LineA.Count', 'Peer::LineB.Count', 'PrimaryActive', 'PeerActive'])
    expect(await run.step(4)).toMatchObject({ scans: 6, tags: { PrimaryActive: false, PeerActive: false } })
    const input = { ...clearPorts, controller: 'Peer' }
    await run.send(input)
    expect((await run.recorded()).at(-1)).toEqual({ step: 4, input })
    expect(await run.step(3)).toMatchObject({
      scans: 12, tags: { 'LineA.Count': 6, 'Peer::LineB.Count': 6, PrimaryActive: true, PeerActive: false },
    })
    await run.send({ ...input, wired: { inputs: [], outputs: ['Drive'] } })
    expect(await run.step(2)).toMatchObject({ tags: { PrimaryActive: true, PeerActive: true } })
  })
})
