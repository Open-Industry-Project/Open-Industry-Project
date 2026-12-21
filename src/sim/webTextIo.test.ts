import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { sceneToProject } from '../core/project/project'
import { defaultBuilding, emptyScene } from '../core/scene/scene'
import type { SceneJSON, SdkPart } from '../core/types'
import { memoryTable, watchKeysOf } from '../core/watchTable'
import { LocalPlcLink } from '../plc'
import type { Aliases } from '../plc/link/plcLink'
import { buildPackage } from './buildPackage'
import { createCore, type CoreRequest, type CoreResult } from './coreApi'
import { linked, linkedReview } from './fixtures/linkedWorld'
import { nativePorts } from './nativePlcPlan'
import { shippedBehavior } from './shippedParts.node'

const rig = (id: string) => JSON.parse(readFileSync(new URL(`../../examples/parts/${id}/rig.json`, import.meta.url), 'utf8'))
const scanner = buildPackage(rig('barcode-scanner'), shippedBehavior('barcode-scanner'))
const reader: SdkPart = {
  type: 'part', id: 'scan', packageId: scanner.id, position: [0, 0, 0], rotationY: 0,
  params: { surfaceHeight: 1, readTag: 'Read', countTag: 'Count', codeTag: 'Code', labelTag: 'Label' },
}
function labelled(code: string): SceneJSON {
  const box = buildPackage({ ...rig('box'), id: 'test.labelled' }, shippedBehavior('box')
    .replace('passive;', 'param code: string = "00145" { attribute: true };\n  passive;'))
  return {
    ...emptyScene(), packages: [box, scanner],
    parts: [
      { type: 'part', id: 'box', packageId: box.id, position: [0, 1.1, 0], rotationY: 0, params: { height: 0.2, code } },
      reader,
    ],
  }
}

describe.each(['general', 'linked'] as const)('%s scanner inputs', backend => {
  async function check(scene: SceneJSON, program: string, expected: Record<string, boolean | number | string>,
    unwired?: boolean | number | string) {
    const api = await createCore()
    async function ask<Q extends CoreRequest>(q: Q): Promise<CoreResult<Q['op']>> {
      const reply = await api.request(q)
      if (!reply.ok) throw Error(JSON.stringify(reply.error))
      return reply.value
    }
    try {
      const project = { ...sceneToProject(scene, program, 'Scanner', 10), simHz: 100 }
      const { session } = await ask({ op: 'open', project })
      const { plan } = await ask({ op: 'plan', session, backend })
      const { run } = await ask({ op: 'start', session, plan })
      const read = async () => (await ask({ op: 'step', session, run, steps: 5, tags: Object.keys(expected) })).tags
      expect(await read()).toMatchObject(expected)
      if (unwired !== undefined) {
        const wire = (inputs: string[]) => ask({ op: 'input', session, run,
          input: { type: 'rebindProgram', wired: { inputs, outputs: [] } } })
        await wire([])
        expect(await read()).toMatchObject({ Seen: unwired })
        await wire(['Label'])
        expect(await read()).toMatchObject(expected)
      }
    } finally {
      api.dispose()
    }
  }

  it('samples the last scanner or sleeping OIP writer before and after rebinding', async () => {
    const probe = buildPackage({
      id: 'test.probe', name: 'Probe',
      geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
    }, 'oip Probe { output b: bool = "Label"; write b = true; }')
    const logic: SdkPart = { type: 'part', id: 'probe', packageId: probe.id, position: [2, 1, 0], rotationY: 0, params: {} }
    for (const scannerFirst of [true, false]) {
      const parts = scannerFirst ? [reader, logic] : [logic, reader]
      await check({ ...emptyScene(), packages: [scanner, probe], parts },
        "VAR Label : STRING[16]; END_VAR VAR_OUTPUT Seen : STRING[16]; END_VAR Seen := Label; Label := 'idle';",
        { Seen: scannerFirst ? 'true' : '' }, 'idle')
    }
  })

  it('coerces scanner text for BOOL and numeric destinations across a rebind', async () => {
    await check(labelled('false'), 'VAR Label : BOOL; END_VAR VAR_OUTPUT Seen : BOOL; END_VAR Seen := Label; Label := FALSE;',
      { Seen: true }, false)
    await check(labelled('00145'), 'VAR Label : DINT := 99; END_VAR VAR_OUTPUT Seen : DINT; END_VAR Seen := Label; Label := 99;',
      { Seen: 0 }, 99)
  })

  it('preserves decimal spelling and clips complete characters within the UTF-16 budget', async () => {
    for (const [mark, code, label] of [
      ['+123', 0, '+123'], ['9223372036854775808', 2 ** 63, '9223372036854775808'],
      ['9'.repeat(512), 0, '9'.repeat(512)], ['📦'.repeat(600), 0, '📦'.repeat(512)],
      ['a' + '📦'.repeat(512), 0, 'a' + '📦'.repeat(511)],
    ] as const) {
      await check(labelled(mark),
        'VAR_INPUT Label : STRING[2048]; Read : BOOL; Code : LREAL; END_VAR VAR_OUTPUT Seen : LREAL; END_VAR Seen := Code;',
        { Read: true, Seen: code, Label: label })
    }
  }, 15_000)
})

const source = `TYPE Cell : STRUCT
    LabelText : STRING[4];
    Caption : USTRING[5];
    Count : DINT;
  END_STRUCT; END_TYPE
  PROGRAM Panel
    VAR Cells : ARRAY[-3..9999] OF Cell; Calls : DINT; END_VAR
    Calls := Calls + 1;
  END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
    TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM Station WITH Cyclic : Panel;
  END_RESOURCE END_CONFIGURATION`

it('binds wired record fields at both ends of a compact array without listing all aliases', () => {
  const wired = { inputs: ['Cells[-3].LabelText'], outputs: ['Cells[9999].Caption', 'Cells[9999].Count'] }
  const link = new LocalPlcLink(source, wired)
  for (const publish of [true, false]) {
    expect(nativePorts([link], publish)).toMatchObject({ ...wired, aliases: {
      'Cells[-3].LabelText': 'Station.Cells[-3].LabelText',
      'Cells[9999].Caption': 'Station.Cells[9999].Caption',
      'Cells[9999].Count': 'Station.Cells[9999].Count',
    } })
  }
  expect((link.aliases as Aliases).built).toBe(false)
})

it.each([true, false])('resolves bare review names on the default controller, primary first = %s', async primaryFirst => {
  const controller = (controller: string | null, instance: string) => ({
    controller, instances: [instance], periodSec: 0.01,
    source: `PROGRAM Reader
        VAR LabelText : STRING[8] := '${instance}'; END_VAR
      END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
        TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM ${instance} WITH Cyclic : Reader;
      END_RESOURCE END_CONFIGURATION`,
  })
  const runs = [controller(null, 'Primary'), controller('Zone', 'Aux')]
  if (!primaryFirst) runs.reverse()
  const ports = nativePorts(runs.map(run => new LocalPlcLink(run.source)))
  const run = await linked({ ...emptyScene(), parts: [defaultBuilding()] }, [
    { type: 'runProgram', nativePorts: ports, runs },
  ])
  await run.step(2, 1)
  const review = await linkedReview()
  const variables = ['labelTEXT', 'Aux.LabelText', 'Zone::LabelText']
  const sample = await review({ port: await run.livePort(), seek: { time: 0.02, variables } })
  expect(sample.states[0].plc.variables).toEqual({
    labelTEXT: 'Primary', 'Aux.LabelText': 'Aux', 'Zone::LabelText': 'Aux',
  })
})

it('feeds retained numeric OIP outputs into scalar and indexed text inputs across a rebind', async () => {
  const probe = buildPackage({
    id: 'test.probe', name: 'Probe',
    geometry: { kind: 'rig', links: [{ name: 'base', shape: { kind: 'frame' }, offset: [0, 0, 0] }], joints: [] },
  }, `oip Probe {
    input drive: bool = "Drive"; input text: bool = "TextDrive";
    output sense: bool = "Sense"; output n: dint = "Reading[9999]"; output back: bool = "Back";
    write sense = drive; write n = -12; write back = text;
  }`)
  const source = `PROGRAM Panel
      VAR_INPUT Sense : STRING[4]; Back : BOOL; END_VAR
      VAR Reading : ARRAY[-3..9999] OF STRING[4]; Calls : DINT; END_VAR
      VAR_OUTPUT Echo, Result : STRING[4]; Drive : BOOL; TextDrive : STRING[4]; SeenBack : BOOL; END_VAR
      Echo := Sense; Result := Reading[9999]; SeenBack := Back;
      Reading[9999] := 'idle'; Calls := Calls + 1; Drive := Calls < 5; TextDrive := 'true';
    END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
      TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Cyclic : Panel;
    END_RESOURCE END_CONFIGURATION`
  const wired = { inputs: ['Reading[9999]'], outputs: [] }
  const link = new LocalPlcLink(source, wired)
  const run = await linked({
    ...emptyScene(), packages: [probe],
    parts: [{ type: 'part', id: 'probe', packageId: probe.id, position: [0, 1, 0], rotationY: 0, params: {} }],
  }, [
    { type: 'setDrivenTags', tags: link.outputs },
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null, periodSec: .01, wired }] },
  ])
  // The PLC overwrites Reading on every scan. Even a sleeping OIP writer must supply it again.
  const active = (await run.step(5, 1)).plc!
  expect(active.inputs).toMatchObject({ Sense: true, 'Reading[9999]': -12, Back: false })
  expect(active.outputs).toMatchObject({ Echo: 'true', 'Line.Result': '-12', SeenBack: false })
  await run.session.command({ type: 'rebindProgram', wired: { inputs: [], outputs: [] } })
  expect((await run.step(3, 2)).plc?.outputs).toMatchObject({ Echo: 'fals', Result: 'idle' })
  await run.session.command({ type: 'rebindProgram', wired })
  expect((await run.step(92, 3)).plc?.outputs).toMatchObject({ Echo: 'fals', Result: '-12' })
  expect(run.transfers).toBe(0)
  const log = await run.readRun(4)
  const review = await linkedReview()
  const end = await review({ log, seek: { time: 1, variables: ['Line.Echo', 'Line.Result'] } })
  expect(end.plcHash).toBe(log.checks[0]?.plc)
  expect(end.states[0].plc.variables).toEqual({ 'Line.Echo': 'fals', 'Line.Result': '-12' })
})

it('writes, forces and replays signed compact record cells in linked Wasm', async () => {
  const link = new LocalPlcLink(source)
  const run = await linked({ ...emptyScene(), parts: [defaultBuilding()] }, [
    { type: 'runProgram', nativePorts: nativePorts([link]), runs: [{ source, controller: null, periodSec: 0.01 }] },
  ])
  const { session, posted, step } = run
  const names = ['cells[-3].LABELTEXT', 'Station.Cells[9999].Caption', 'Cells[9999].Count.31']
  await session.command({ type: 'recordWatch', names, epoch: 1 })
  await session.command({ type: 'writePlcVars', values: {
    'cells[-3].labeltext': 'Short',
    'Station.Cells[9999].Caption': 'é中x',
    'Cells[9999].Count': 7,
  } })
  await session.command({ type: 'setForces', forces: { 'Cells[9999].Count.31': true } })
  expect(run.legacy).toHaveLength(0)
  expect(run.transfers).toBe(0)
  const early = await step(3, 1)
  const watch = memoryTable(link.watchPlan()!.layout, early.plc!.watchBytes!)
  expect(watchKeysOf(watch)).not.toContain('Station.Cells[-3].LabelText')
  expect(watch['Station.Cells[-3].LabelText']).toBe('Shor')
  expect(watch['Station.Cells[9999].Caption']).toBe('é中')
  expect(watch['Station.Cells[9999].Count']).toBe(-2147483641)
  expect(watch['Station.Cells[9998].Count']).toBe(0)
  await session.command({ type: 'forceTag', name: 'Cells[-3].LabelText', value: 'Next' })
  expect(run.legacy).toHaveLength(0)
  expect(run.transfers).toBe(0)
  await step(97, 2)
  const changes = posted.filter(m => m.type === 'scanChanges').flatMap(m => m.delta.changes)
  expect(changes.map(({ tag, value }) => [tag, value])).toEqual([
    [names[0], 'Shor'], [names[1], 'é中'], [names[2], true], [names[0], 'Next'],
  ])
  const log = await run.readRun(3)
  expect(log.checks[0]?.step).toBe(100)
  const review = await linkedReview()
  const seek = { time: 1, variables: [...names, 'Cells[-4].LabelText'] }
  const end = await review({ port: await run.livePort(), seek })
  expect(end.plcHash).toBe(log.checks[0]?.plc)
  expect(end.states[0]).toMatchObject({ step: 100, verified: true, plc: {
    variables: { 'cells[-3].LABELTEXT': 'Next', 'Station.Cells[9999].Caption': 'é中', 'Cells[9999].Count.31': true },
    missing: ['Cells[-4].LabelText'],
  } })
  // Verification advances to step 100 after sampling the first label.
  const earlier = await review({ seek: { time: 0.03, variables: ['Cells[-3].LabelText'] } })
  expect(earlier.states[0].plc.variables).toEqual({ 'Cells[-3].LabelText': 'Shor' })
  const earlyValues = { 'cells[-3].LABELTEXT': 'Shor', 'Station.Cells[9999].Caption': 'é中', 'Cells[9999].Count.31': true }
  expect((await review({ branch: { start: 3, variables: names } })).watch).toEqual(earlyValues)
  expect((await review({ branch: { advance: 1 } })).watch).toEqual(earlyValues)
  const listed = await review({ seek: { time: 1, variables: [] } })
  expect(listed.states[0].plc.listed.values).toHaveProperty(['Station.Calls'])
  const saved = await linkedReview()
  expect(await saved({ log, seek })).toEqual(end)
}, 15_000)
