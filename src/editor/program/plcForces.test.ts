import { describe, expect, it } from 'vitest'
import { memoryTable } from '../../core/watchTable'
import { compile } from '../../plc/compile'
import { Aliases, LocalPlcLink } from '../../plc/link/plcLink'
import type { DeviceTags } from '../../plc/bindings'
import { devicesWiredTo, forcedDeviceIds, forceKeyOf } from './plcForces'

// The one reading of which variable a part's tag forces and which parts a force reaches (plcForces.ts), shared by the
// Watch dock, the toolbar, the Scene tree, the Devices list, a device's tags and the Inspector.

const device = (id: string, tag: string, enabled = true): DeviceTags => ({
  id,
  name: id,
  kind: 'Belt Conveyor',
  enabled,
  switchable: !enabled,
  fields: [{ key: 'runTag', label: 'Run tag', section: 'VAR_OUTPUT', type: 'BOOL', value: tag }],
})

describe('plcForces', () => {
  it("maps a part's tag to the variable a force holds, as the link binds it; an address or an empty field forces nothing", () => {
    const watch = { 'Line.Run': true, Speed: 1, 'Motor.Go': false, Status: 5, Note: 'hi' }
    // a bare name binds only through the link's own alias (one program instance), never by a suffix guess
    expect(forceKeyOf('Run', watch, new Map([['Run', 'Line.Run']]))).toBe('Line.Run')
    expect(forceKeyOf('run', watch, new Map([['Run', 'Line.Run']]))).toBe('Line.Run')
    expect(forceKeyOf('Run', watch)).toBeNull()
    expect(forceKeyOf('Go', watch)).toBeNull() // a struct field that happens to end in the name is not what the part reads
    expect(forceKeyOf('speed', watch)).toBe('Speed')
    expect(forceKeyOf('Status.2', watch)).toBe('Status.2')
    expect(forceKeyOf('note', watch)).toBe('Note') // a text is held as a number is
    expect(forceKeyOf('%QX0.0', watch)).toBeNull()
    expect(forceKeyOf('', watch)).toBeNull()
    expect(forceKeyOf('Run', null)).toBeNull()
  })

  it('uses the sole program instance for compact array aliases, including a bit of an element', () => {
    const link = new LocalPlcLink(`PROGRAM Readings
VAR_INPUT Samples : ARRAY[0..9999] OF DINT; END_VAR
END_PROGRAM
CONFIGURATION Cell
  RESOURCE R ON PLC
    TASK Fast (INTERVAL := T#10ms, PRIORITY := 1);
    PROGRAM Line WITH Fast : Readings;
  END_RESOURCE
END_CONFIGURATION`)
    const plan = link.watchPlan()!
    const watch = memoryTable(plan.layout, plan.memory.slice(0))
    expect(forceKeyOf('samples[9999]', watch, link.aliases)).toBe('Line.Samples[9999]')
    expect(forceKeyOf('Samples[9999].3', watch, link.aliases)).toBe('Line.Samples[9999].3')
    expect(forceKeyOf('Samples[9999]', watch)).toBeNull()
    expect(forceKeyOf('Samples[10000]', watch, link.aliases)).toBeNull()
    const bank = device('bank', 'Samples')
    bank.fields[0]!.length = 10_000
    const short = device('short', 'Samples')
    short.fields[0]!.length = 9999
    const devices = [bank, short, device('other', 'Other')]
    const held = { 'Line.Samples[9999].3': true }
    const keyOf = (tag: string) => forceKeyOf(tag, watch, link.aliases)
    expect([...forcedDeviceIds(devices, held, keyOf)]).toEqual(['bank'])
    const key = 'Line.Samples[9999].3'
    expect(devicesWiredTo(devices, key, key, link.aliases).map(u => u.device.id)).toEqual(['bank'])
  })

  it('finds signed and nested record aliases without building every alias', () => {
    const link = new LocalPlcLink(`TYPE Drive : STRUCT Count : DINT; END_STRUCT;
      Cell : STRUCT Motor : Drive; END_STRUCT; END_TYPE
      PROGRAM Panel VAR Cells : ARRAY[-3..9999] OF Cell; END_VAR END_PROGRAM
      CONFIGURATION C RESOURCE R ON PLC TASK T(INTERVAL := T#5ms, PRIORITY := 1);
      PROGRAM Station WITH T : Panel; END_RESOURCE END_CONFIGURATION`)
    const aliases = link.aliases
    expect(aliases).toBeInstanceOf(Aliases)
    const devices = [device('first', 'cells[-3].motor.count'), device('last', 'Cells[9999].Motor.Count')]
    for (const [index, id] of [[-3, 'first'], [9999, 'last']] as const) {
      const tag = 'Station.Cells[' + index + '].Motor.Count.2'
      expect(devicesWiredTo(devices, tag, tag, aliases).map(u => u.device.id)).toEqual([id])
    }
    expect(devicesWiredTo(devices, 'Other.Cells[-3].Motor.Count', null, aliases)).toEqual([])
    expect((aliases as Aliases).built).toBe(false)
  })

  it('marks the devices a force reaches, but not one whose comms switch is off', () => {
    const devices = [device('a', 'Go'), device('b', 'Go', false), device('c', 'Other')]
    expect([...forcedDeviceIds(devices, { Go: true }, (t) => (t === '' ? null : t))]).toEqual(['a'])
    expect(forcedDeviceIds(devices, {}, (t) => t).size).toBe(0)
  })

  it("finds the parts wired to a value by name, by key, by the link's alias for it, and for a bit, by its word", () => {
    const devices = [device('belt', 'Status'), device('lane', 'Run')]
    expect(devicesWiredTo(devices, 'Status.3', 'Status.3').map((u) => u.device.id)).toEqual(['belt'])
    expect(devicesWiredTo(devices, 'Line.Run', 'Line.Run', new Map([['Run', 'Line.Run']])).map((u) => u.device.id)).toEqual(['lane'])
    // without the alias (two instances, or a struct field) the bare-named part is not wired to it
    expect(devicesWiredTo(devices, 'Line.Run', 'Line.Run')).toEqual([])
    expect(devicesWiredTo(devices, 'Nothing', 'Nothing')).toEqual([])
  })

  it("forces no value of a function block's", () => {
    const program = compile('VAR Fill : TON; Bits : WORD; Zones : ARRAY[1..2] OF TON; END_VAR\nFill(IN := TRUE, PT := T#5s); Zones[2](IN := TRUE, PT := T#2s);')
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    for (const tag of ['Fill.PT', 'fill.in', 'Fill.Q', 'Fill.ET.0', 'Zones[2].PT']) expect(forceKeyOf(tag, table), tag).toBeNull()
    expect(forceKeyOf('bits.3', table)).toBe('Bits.3')
  })
})
