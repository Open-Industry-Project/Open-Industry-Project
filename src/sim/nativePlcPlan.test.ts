import { expect, it } from 'vitest'
import { memoryTable, watchKeysOf } from '../core/watchTable'
import { LocalPlcLink } from '../plc'
import { deviceProgram } from '../plc/deviceLink'
import { Aliases } from '../plc/link/plcLink'
import { surfaceOf } from '../plc/programSurface'
import { compile } from '../plc/compile'
import { nativePlcRequest, nativePorts, nativeTransportPorts, nativeWatchPlan } from './nativePlcPlan'

const source = 'VAR_INPUT Eye : BOOL; END_VAR VAR_OUTPUT Run : BOOL; END_VAR Run := NOT Eye;'
const main = { controller: null, source, periodSec: 0.01 }
const named = { controller: 'Cell', source, periodSec: 0.02, instances: ['Aux'] }
const port = { inputs: ['Eye'], outputs: ['Run'], aliases: {} }

it('publishes compact private device arrays in separate regions of a merged Watch', () => {
  const source = 'VAR Samples : ARRAY[0..299] OF DINT; Counter : CTU_LINT; END_VAR'
  const runs = ['East', 'West'].map(name => ({
    source, controller: '$machine/' + name, machinePlc: name, device: { name, bindings: [] },
  }))
  const links = runs.map(({ device }) => new LocalPlcLink(deviceProgram(source, device), undefined, true))
  const plan = nativeWatchPlan(runs, nativePorts(links))!
  expect(plan).toBeDefined()
  const memory = new Uint8Array(plan.size)
  let offset = 0
  for (const [index, link] of links.entries()) {
    const prefix = runs[index]!.machinePlc + '::'
    link.write({ [prefix + 'samples[299]']: index + 1 })
    expect(() => link.setForces({ [prefix + 'Counter.PV']: 1.5 })).toThrow(RangeError)
    const bytes = new Uint8Array(link.watchPlan()!.memory)
    memory.set(bytes, offset)
    offset += bytes.length
  }
  const watch = memoryTable(plan.layout, memory.buffer)
  expect(watch['East::Samples[299]']).toBe(1)
  expect(watch['West::Samples[299]']).toBe(2)
})

it('uses indexed Watch for compact or unlisted arrays below the scalar threshold', () => {
  for (const [high, body] of [[299, ''], [599, ''], [599, 'samples[599] := 4;']] as const) {
    const link = new LocalPlcLink(`VAR samples : ARRAY[0..${high}] OF DINT; END_VAR ${body}`)
    const plan = nativeWatchPlan([main], nativePorts([link]))!
    const key = `samples[${high}]`
    link.write({ [key]: 25 })
    expect(memoryTable(plan.layout, link.watchPlan()!.memory)[key]).toBe(25)
  }
  const small = new LocalPlcLink('VAR samples : ARRAY[0..7] OF DINT; END_VAR')
  expect(nativePorts([small])).not.toHaveProperty('watchSize')
})

it('binds 10,000 PLC inputs and outputs by alias without expanding the watch table', () => {
  const program = compile(`PROGRAM Image
    VAR_INPUT Lamp : ARRAY[0..9999] OF BOOL; END_VAR
    VAR_OUTPUT Eye : ARRAY[0..9999] OF BOOL; END_VAR
    Eye := Lamp;
    END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
      TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Cyclic : Image;
    END_RESOURCE END_CONFIGURATION`)
  const surface = surfaceOf(program)
  expect(surface.arrayPorts).toHaveLength(2)
  expect(Object.keys(surface.vars)).toHaveLength(0)
  const inputs = Array.from({ length: 10000 }, (_, i) => 'Lamp[' + i + ']')
  const outputs = Array.from({ length: 10000 }, (_, i) => 'Eye[' + i + ']')
  const link = new LocalPlcLink(program, { inputs, outputs })
  expect(link.inputs).toHaveLength(10000)
  expect(link.outputs).toHaveLength(10000)
  expect(link.step({ 'Lamp[9999]': true }, 0.01)).toMatchObject({ 'Eye[0]': false, 'Eye[9999]': true })
  const ports = nativePorts([link])
  expect(ports).toMatchObject({ aliases: { 'Lamp[9999]': 'Line.Lamp[9999]', 'Eye[0]': 'Line.Eye[0]' } })
  expect((link.aliases as Aliases).built).toBe(false)
}, 15000)

it('includes a wired cell of an otherwise unused named array in native ports', () => {
  const source = `PROGRAM Idle
    VAR Dormant : ARRAY[0..9999] OF DINT; Calls : DINT; END_VAR
    Calls := Calls + 1;
    END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
      TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Cyclic : Idle;
    END_RESOURCE END_CONFIGURATION`
  const link = new LocalPlcLink(source, { inputs: ['Dormant[9999]', 'Dormant[10000]'], outputs: [] })
  expect(link.inputs).toEqual(['Dormant[9999]'])
  link.step({ 'Dormant[9999]': 42 }, 0.01)
  const ports = nativePorts([link])
  expect(ports).toMatchObject({ inputs: ['Dormant[9999]'], aliases: { 'Dormant[9999]': 'Line.Dormant[9999]' } })
  const plan = link.watchPlan()!
  expect(memoryTable(plan.layout, plan.memory)['Line.Dormant[9999]']).toBe(42)
  expect(nativePorts([link], false)).toMatchObject({ aliases: { 'Dormant[9999]': 'Line.Dormant[9999]' } })
  expect((link.aliases as Aliases).built).toBe(false)
})

it('keeps the checked layout and nested aliases out of native JSON', () => {
  const source = `PROGRAM Count
    VAR samples: ARRAY [1..5000] OF INT; timer: TON; END_VAR
    samples[5000] := 21;
    END_PROGRAM CONFIGURATION Config RESOURCE Res ON PLC
      TASK Cyclic(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Line WITH Cyclic : Count;
    END_RESOURCE END_CONFIGURATION`
  const link = new LocalPlcLink(source)
  const ports = nativePorts([link])
  const plan = nativeWatchPlan([{ ...main, source }], ports)!
  expect(plan.instance).toBe('Line.')
  expect(link.aliases).toBeInstanceOf(Aliases)
  expect((link.aliases as Aliases).built).toBe(false)
  expect(nativeTransportPorts(ports)).toMatchObject({ watchSize: plan.size, watchInstance: 'Line.' })
  expect(nativeTransportPorts(ports)).not.toHaveProperty('watchLayout')
  expect(plan.layout.keys).not.toContain('Line.samples[5000]')
  expect(plan.layout.ranges?.some(r => r.key === 'Line.samples')).toBe(true)
})

it('offsets unlisted ranges and resolves duplicate keys to the main controller in either order', () => {
  const a = new LocalPlcLink('VAR samples: ARRAY [1..5000] OF INT; val: INT := 12; END_VAR samples[5000] := 25;')
  const b = new LocalPlcLink('VAR other: DINT := 21; val: INT := 99; END_VAR')
  a.step({}, 0.01)
  for (const reverse of [true, false]) {
    const links = reverse ? [b, a] : [a, b]
    const plan = nativeWatchPlan(reverse ? [named, main] : [main, named], nativePorts(links))!
    const memory = new Uint8Array(plan.size)
    let offset = 0
    for (const link of links) {
      const bytes = new Uint8Array(link.watchPlan()!.memory)
      memory.set(bytes, offset)
      offset += bytes.length
    }
    const watch = memoryTable(plan.layout, memory.buffer)
    expect(watch.val).toBe(12)
    expect(watch.other).toBe(21)
    expect(watch['samples[5000]']).toBe(25)
    expect(watchKeysOf(watch)).not.toContain('samples[5000]')
  }
})

it('sends raw runs and the ordered local port names for Rust to bind', () => {
  const ports = nativePorts([new LocalPlcLink(source), new LocalPlcLink(source)])
  const runs = [main, named]
  expect(nativePlcRequest(runs, ports, 100, ['Run', 'Cell::Run'])).toEqual({
    hz: 100, ports: [port, port], commands: [
      { type: 'setDrivenTags', tags: ['Run', 'Cell::Run'] }, { type: 'runProgram', runs },
    ],
  })
  expect(nativePlcRequest([main], port, 100)?.commands).toEqual([{ type: 'runProgram', runs: [main] }])
})

it('declines unsupported bindings before transport', () => {
  const bounded = new LocalPlcLink('TYPE Percent : INT (0..100); END_TYPE VAR_INPUT Level : Percent; END_VAR')
  const ports = nativePorts([new LocalPlcLink(source), bounded])
  expect(nativePlcRequest([main, named], ports, 100)).toBeNull()
  expect(nativePlcRequest([{ ...main, device: { name: 'Dev', bindings: [] } }], port, 100)).toBeNull()
})

it('keeps machine links, device names and fixed inputs on the original runs', () => {
  const device = { name: 'East', bindings: [{ local: 'Main', publicName: 'Cell' }] }
  const links = [{ from: 'Cell.Run', to: 'Cell.Last' }]
  const parameters = { 'Cell.Increment': 3 }
  const wired = { inputs: [], outputs: [], links, parameters }
  const machine = { controller: '$machine/East', machinePlc: 'East', source, instances: ['Cell'], device, wired }
  const project = { controller: null, source: '', instances: [], network: [{ from: 'Cell.Run', to: 'Eye', delayMs: 15 }] }
  const runs = [project, machine]
  const request = nativePlcRequest(runs, [port, port], 100)
  expect(request?.commands).toEqual([{ type: 'runProgram', runs }])
  expect(nativePlcRequest([{ ...machine, machinePlc: 'West' }], port, 100)).toBeNull()
})
