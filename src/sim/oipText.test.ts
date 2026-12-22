import { describe, expect, it } from 'vitest'
import { LocalPlcLink } from '../plc'
import { bed, reference, rust, scene } from './fixtures/oipBed'
import { linked } from './fixtures/linkedWorld'
import { nativePorts } from './nativePlcPlan'
import { validatePart } from './validatePart'

const links = [{ name: 'base', shape: { kind: 'box', size: [0.2, 0.2, 0.2] }, offset: [0, 0, 0] }]

// A label printer: it answers which lane a route names, and sends a serial number while armed.
const PRINTER = `oip Printer {
  param lanes: string = "north, south,east";
  param prefix: string = "LOT-";
  param picks: string = "A,B";
  input route: string = "Route";
  input arm: bool = "Arm";
  output lane: int = "Lane";
  output size: int = "Size";
  output isSouth: bool = "IsSouth";
  output code: string = "Code";
  output echo: string = "Echo";
  output pick: string = "Pick";
  output serial: dint = "";
  output choice: int = "";
  output ready: bool = "Ready";
  param south: string = "sou";
  component textMatch { tagParam: "route", textParam: "lanes", indexTagParam: "lane", lengthTagParam: "size" };
  component textMatch { tagParam: "route", textParam: "south", compare: "prefix", matchTagParam: "isSouth" };
  component textSource { tagParam: "code", textParam: "prefix", numberFrom: "serial", digits: 5, enableTagParam: "arm" };
  component textSource { tagParam: "echo", textTagParam: "route" };
  component textSource { tagParam: "pick", textParam: "picks", indexFrom: "choice" };
  write serial = 42;
  write choice = previous(isSouth) ? 1 : 0;
  write ready = previous(lane) >= 0;
}`

describe('text in a script part', () => {
  it.each([
    ['south', true, { Lane: 1, Size: 5, IsSouth: true, Ready: true, Code: 'LOT-00042', Echo: 'south', Pick: 'B' }],
    ['west', false, { Lane: -1, Size: 4, IsSouth: false, Ready: false, Code: '', Echo: 'west', Pick: 'A' }],
  ])('compares and builds text in both hosts (%s)', { timeout: 60000 }, async (Route, Arm, expected) => {
    const s = scene(bed(PRINTER, links), [])
    expect((await rust(s, 10, { Route, Arm })).tags).toMatchObject(expected)
    expect(reference(s, 10, { Route, Arm }).tags).toMatchObject(expected)
  })

  it('carries text to a program and back', { timeout: 60000 }, async () => {
    const source = `VAR_INPUT Code : STRING[8]; Lane : INT; END_VAR
VAR_OUTPUT Route : STRING; Arm : BOOL; Seen : STRING; END_VAR
Arm := TRUE; Seen := Code;
IF LEFT(Code, 3) = 'LOT' THEN Route := 'east'; END_IF;`
    const wired = { inputs: ['Code', 'Lane'], outputs: ['Route', 'Arm'] }
    const run = await linked(scene(bed(PRINTER, links), []), [{
      type: 'runProgram', nativePorts: nativePorts([new LocalPlcLink(source, wired)]),
      runs: [{ controller: null, source, periodSec: 0.01, wired }],
    }])
    const tags: Record<string, unknown> = {}
    for (let i = 0; i < 20; i++) {
      const frame = await run.step(1, i + 1)
      Object.assign(tags, frame.tags?.bed, (frame as { recordPatches?: { tags?: { set?: Record<string, object> } } }).recordPatches?.tags?.set?.bed)
    }
    expect(run.legacy).toEqual([])
    expect(run.posted.filter(m => m.type === 'error' || m.type === 'plcFault')).toEqual([])
    expect(tags).toMatchObject({ Code: 'LOT-00042', Echo: 'east', Lane: 2, Size: 4, Ready: true })
  })

  it('refuses text in the logic and an unknown row', () => {
    const check = (body: string) => validatePart({ id: 't.p', name: 'P', geometry: { kind: 'rig', links, joints: [] } } as never, `oip P { ${body} }`)
    const read = check('input route: string = "Route"; output on: bool = "On"; write on = route > 1;')
    expect(read.ok).toBe(false)
    expect(read.diagnostics[0]!.message).toMatch(/textMatch/)
    const write = check('output code: string = "Code"; write code = 5;')
    expect(write.ok).toBe(false)
    expect(write.diagnostics[0]!.message).toMatch(/textSource/)
    const row = check('output y: [real; 2] = ""; write y = [0, 1]; component rowPose { row: "base", yFrom: "y" };')
    expect(row.ok).toBe(false)
    expect(row.diagnostics.map(d => d.message).join()).toMatch(/posable array "base"/)
  })
})
