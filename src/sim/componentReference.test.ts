import { readFileSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { ComponentIR } from '../core/parts/componentIR'
import { DeviceRuntime, machine } from './deviceRuntime'
import { create, destroy, error, stepDirect, type BehaviorInput } from './embeddedBehavior'
import { feederScene } from './fixtures/oipFeeder'

const handles = new Set<number>()

function open(source: string, params = {}) {
  const handle = create(source, JSON.stringify(params))
  if (!handle) throw Error(error())
  handles.add(handle)
  return handle
}

function close(handle: number) {
  destroy(handle)
  handles.delete(handle)
}

afterEach(() => {
  for (const handle of handles) close(handle)
})

function tick(handle: number, input: BehaviorInput = {}) {
  const result = stepDirect(handle, input, 0.125)
  if (!result) throw Error(error())
  return result
}

it('keeps local state and feedback in their own slots across large allocations and reuse', () => {
  const counter = `oip Counter {
    state n: number = 0;
    output total: dint = "Total";
    next n = n + 1;
    write total = n;
  }`
  const first = open(counter)
  expect(tick(first).tags.Total).toBe(1)
  const wide = open(readFileSync('examples/oip-script/array-io/behavior.oips', 'utf8'))
  const tags = { 'Eye[9999]': true }
  expect(tick(wide, { tags, driven: tags }).tags['Lamp[9999]']).toBe(true)
  expect(tick(first).tags.Total).toBe(2)
  expect(tick(wide).tags['Lamp[9999]']).toBe(true)
  close(wide)
  const second = open(counter)
  expect(tick(second).tags.Total).toBe(1)
  expect(tick(first).tags.Total).toBe(3)
})

it('releases a spawner on the step after the script output, with the product parameters', () => {
  for (const tag of ['Release', '']) {
    const maker = open(`oip Maker {
      param item: string = "oip.box" { product: true, settings: "chosen" };
      param chosen: string = "" { hidden: true };
      param long: number = 0.6;
      param every: number = 100;
      input go: bool = "Go";
      output release: bool = "${tag}";
      write release = go;
      component spawner { productParam: "item", intervalParam: "every", offset: [0, 1, 0],
        offsetTo: "underside", runFrom: "release", productParams: { length: "long" } };
    }`, { chosen: '{"length":0.1,"mass":3}' })
    const spawns = [false, true, true, true, false, true, true].map(Go =>
      tick(maker, { tags: { Go }, driven: { Go } }).spawns.map(s => ({ ...s })))
    const made = [{ part: 'oip.box', offset: [0, 1, 0], base: true, params: { length: 0.6, mass: 3 } }]
    expect(spawns).toEqual([[], [], made, [], [], [], made])
  }
})

it('offers a release again until each product has room, and counts what was placed', () => {
  const maker = open(`oip Maker {
    param item: string = "oip.box" { product: true };
    param every: number = 100;
    param items: number = 3;
    param long: number = 3;
    input go: bool = "Go";
    output made: int = "Made";
    component spawner { productParam: "item", intervalParam: "every", offset: [0, 1, 0], runTagParam: "go",
      countTagParam: "made", perReleaseParam: "items", areaLengthParam: "long" };
  }`)
  // Room for one product on the first step, for none on the second, then for the rest.
  const steps = [1, 0, 2, 0].map((room, i) => {
    const out = tick(maker, { tags: { Go: i === 0 }, driven: { Go: true } })
    const at = out.spawns.map(s => s.offset![0])
    out.spawns.slice(0, room).forEach(s => s.placed!())
    return [at, out.tags.Made]
  })
  expect(steps).toEqual([[[-1, 0, 1], 0], [[0, 1], 1], [[0, 1], 1], [[], 3]])
})

it('advances a source clock only with its own handle and clears it on release', () => {
  const { source } = feederScene('oip')
  const params = { extend: 0.25, retract: 0.5, interval: 0.5 }
  const run = { Move: true, Run: true }
  const input = { tags: run, driven: run }
  const a = open(source.behavior, params)
  const b = open(source.behavior, params)
  expect(tick(a, input)).toMatchObject({ joints: { slide: 0.5 }, lamps: { ready: false }, tags: { Made: 0 } })
  expect(tick(a, input)).toMatchObject({ joints: { slide: 1 }, lamps: { ready: true }, tags: { Made: 1 } })
  for (const count of [0, 1, 1, 1, 1, 2]) expect(tick(b, input).tags.Made).toBe(count)
  close(b)
  const fresh = open(source.behavior, params)
  expect(tick(fresh, input)).toMatchObject({ joints: { slide: 0.5 }, tags: { Made: 0 } })
  for (const count of [1, 1, 1, 2]) expect(tick(a, input).tags.Made).toBe(count)
  expect(tick(a, { tags: { Move: false, Run: true }, driven: run }))
    .toMatchObject({ joints: { slide: 0.75 }, grips: { hand: false } })
})

it('isolates actuator and drive history when two previews share the motion kernel', () => {
  const source = `oip Station {
    param speed: number = 1;
    param ramp: number = 0.5;
    input run: bool = "Run";
    component surfaceDrive { speedParam: "speed", runTagParam: "run", accelTimeParam: "ramp", decelTimeParam: "ramp" };
    joint "lift" = move(run, 2, 0.5);
  }`
  const a = open(source)
  const b = open(source)
  const move = (handle: number, run: boolean) => {
    const out = tick(handle, { tags: { Run: run }, driven: { Run: true }, forward: [0, 0, 1] })
    return [out.joints.lift, out.surfaceVelocity?.[2]]
  }
  expect(move(a, false)).toEqual([0, 0])
  expect(move(a, true)).toEqual([0.5, 0.25])
  expect(move(b, true)).toEqual([2, 0.25])
  expect(move(b, false)).toEqual([1.5, 0])
  expect(move(a, true)).toEqual([1, 0.5])
  close(a)
  expect(move(open(source), false)).toEqual([0, 0])
  expect(move(b, false)).toEqual([1, 0])
})

describe('DeviceRuntime', () => {
  it('retains device state through arena growth and clears it on reuse', () => {
    const devices = new DeviceRuntime()
    const ir = new ComponentIR()
    const wasm = devices.wasm
    const scanner = wasm.machine_create(machine.scanner, 0)
    wasm.scanner(scanner, 1, 0, true, false, 0.01)
    wasm.scanner_code(scanner, -12.5)
    expect(devices.physicalResult[1]).toBe(-12)
    const sink = ir.add({ kind: 'despawner', zone: 'exit', only: '', tag: '', count: '', rate: '', cycle: '' })
    devices.bind(ir, sink, { count: 4, time: 9 })
    expect(wasm.component_sink(sink, true, true, 2, 5)).toBe(0)
    for (let i = 0; i < 4096; i++) {
      const row = ir.add({ kind: 'presence', tag: '', range: 1, nc: false, mark: '', beam: 'eye' })
      devices.bind(ir, row)
    }
    expect(wasm.component_sink(sink, false, true, 2, 5)).toBe(1)
    expect([...devices.physicalResult.subarray(0, 2)]).toEqual([6, 14])
    wasm.machine_snapshot(scanner)
    expect([...devices.physicalResult.subarray(0, 3)]).toEqual([1, 0.25, -12])
    wasm.machine_release(scanner)
    const replacement = wasm.machine_create(machine.scanner, 0)
    wasm.machine_snapshot(replacement)
    expect([...devices.physicalResult.subarray(0, 3)]).toEqual([0, 0, 0])
  })
})
