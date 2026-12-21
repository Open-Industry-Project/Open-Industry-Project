import { SignalImage } from '../core/signalImage'
import { memoryTable } from '../core/watchTable'
import { describe, expect, it } from 'vitest'
import { LocalPlcLink } from '../plc'
import { PlcGroup, samePrograms, type PlcRun } from './plcGroup'
import type { PlcWorldPort } from './plcHost'

const LINE = `VAR_INPUT
  Eye : BOOL;
END_VAR
VAR_OUTPUT
  Run : BOOL;
END_VAR
Run := NOT Eye;
`

/** A world whose parts wrote `writes` on their last step, keeping what the PLCs hand back. */
function world(writes: Record<string, number | boolean>) {
  const got: { tags: Record<string, number | boolean | string> | null } = { tags: null }
  const port: PlcWorldPort = {
    behaviorTagWrites: () => writes,
    setBehaviorInputTags: (tags) => {
      got.tags = tags
    },
    stepCount: 1,
  }
  return { port, got }
}

describe('controllers the simulator runs side by side', () => {
  it('releases the dispatch table after a host fault and preserves the failing controller name', () => {
    const group = new PlcGroup(['Cell1', 'Cell2'].map(controller => ({ controller, source: LINE, periodSec: 0.01 })))
    const { port, got } = world({})
    port.behaviorTagWrites = () => { throw Error('image unavailable') }
    expect(() => group.interleave(port, 0.01)).toThrow('Cell1: image unavailable')
    expect(got.tags).toBeNull()
    port.behaviorTagWrites = () => ({ 'Cell1::Eye': true, 'Cell2::Eye': false })
    group.interleave(port, 0.01)
    expect(got.tags).toEqual({ 'Cell1::Run': false, 'Cell2::Run': true })
  })

  it('hands each its own tags without the name, and its outputs back with it, as one table', () => {
    const group = new PlcGroup([
      { controller: null, source: LINE, periodSec: 0.01 },
      { controller: 'Cell2', source: LINE, periodSec: 0.01 },
    ])
    const { port, got } = world({ Eye: true, 'Cell2::Eye': false })
    group.interleave(port, 0.02)
    expect(got.tags).toEqual({ Run: false, 'Cell2::Run': true })
    const shot = group.snapshot()
    expect(shot.outputs).toMatchObject({ Run: false, 'Cell2::Run': true })
    expect(shot.scanTimes.map((t) => t.task)).toEqual(['', 'Cell2::Main'])
  })

  it('keeps scoped and default bindings distinct across layout changes', () => {
    const group = new PlcGroup([null, 'Cell2'].map(controller => ({ controller, source: LINE, periodSec: 0.01 })))
    for (const names of [['Eye', 'Cell2::Eye'], ['Cell2::Eye', 'Eye']]) {
      const image = new SignalImage(names)
      image.write(0, true)
      image.write(1, false)
      const { port, got } = world({ [names[0]!]: true, [names[1]!]: false })
      port.behaviorSignals = () => image
      group.interleave(port, 0.01)
      expect(got.tags).toEqual({ Run: names[0] !== 'Eye', 'Cell2::Run': names[0] === 'Eye' })
    }
  })

  it.each([true, false])('reports each input at its own controller scan with the default first %s', first => {
    const controllers = [null, 'Cell2']
    if (!first) controllers.reverse()
    const group = new PlcGroup(controllers.map(controller => ({ controller, source: LINE, periodSec: controller ? 0.03 : 0.01 })))
    const { port } = world({})
    const image = new SignalImage(['Eye', 'Cell2::Eye'])
    port.behaviorSignals = () => image
    port.behaviorTagWrites = () => { throw Error('Flattened both controllers') }
    for (let i = 1; i <= 5; i++) {
      image.write(0, i === 4)
      image.write(1, i === 3)
      group.interleave(port, 0.01)
      expect(group.snapshot().inputs).toEqual({ Eye: i === 4, ...(i >= 3 && { 'Cell2::Eye': true }) })
    }
  })

  it('is one PlcHost when the default controller runs alone', () => {
    const group = new PlcGroup([{ controller: null, source: LINE, periodSec: 0.01 }])
    const { port, got } = world({ Eye: false, 'Cell2::Eye': true })
    group.interleave(port, 0.02)
    expect(got.tags).toEqual({ Run: true })
  })

  it('keeps the project-test scan observer and release phase while a trace attaches and detaches', () => {
    const releases: number[] = []
    const group = new PlcGroup([{ controller: null, source: LINE, periodSec: 0.01 }], {
      links: [new LocalPlcLink(LINE)],
      onScan: (_, behind) => releases.push(Math.round(behind * 1000)),
    })
    const { port } = world({ Eye: false })
    group.interleave(port, 0.015)
    expect(group.startTrace(['Run'], 0.015)).toBe(true)
    group.interleave({ ...port, stepCount: 2 }, 0.015)
    expect(group.stopTrace()).toMatchObject({ scans: 2, changes: [] })
    group.interleave({ ...port, stepCount: 3 }, 0.015)
    expect(releases).toEqual([5, 10, 0, 5])
  })

  it("sends a force to the controller that runs the instance it names, and says whose a fault is", () => {
    const group = new PlcGroup([
      { controller: null, source: LINE, periodSec: 0.01 },
      { controller: 'Cell2', source: `PROGRAM Line\nVAR_OUTPUT\n  Run : BOOL;\nEND_VAR\nEND_PROGRAM\nCONFIGURATION C\n  RESOURCE R ON PLC\n    TASK T(INTERVAL := T#10ms, PRIORITY := 1);\n    PROGRAM LineB WITH T : Line;\n  END_RESOURCE\nEND_CONFIGURATION\n`, instances: ['LineB'] },
    ])
    group.setForces({ 'LineB.Run': true, Run: true })
    const { port, got } = world({})
    group.interleave(port, 0.02)
    expect(got.tags).toMatchObject({ Run: true, 'Cell2::LineB.Run': true })
    expect(() => new PlcGroup([{ controller: null, source: LINE }, { controller: 'Cell2', source: 'Run := ;' }])).toThrow(/^Cell2: /)
  })

  // a PLC outside the app runs the default controller, so the group holds only the others
  it('with no default controller here, reads and drives only the named controllers\' own tags', () => {
    const one = new PlcGroup([{ controller: 'Cell2', source: LINE, periodSec: 0.01 }])
    const a = world({ Eye: true, 'Cell2::Eye': false })
    one.interleave(a.port, 0.02)
    expect(a.got.tags).toEqual({ 'Cell2::Run': true })
    expect(one.snapshot().outputs).toEqual({ 'Cell2::Run': true })

    const two = new PlcGroup([
      { controller: 'Cell2', source: LINE, periodSec: 0.01 },
      { controller: 'Cell3', source: LINE, periodSec: 0.01 },
    ])
    const b = world({ Eye: false, 'Cell2::Eye': true, 'Cell3::Eye': false })
    two.interleave(b.port, 0.02)
    expect(b.got.tags).toEqual({ 'Cell2::Run': false, 'Cell3::Run': true })
    const shot = two.snapshot()
    expect(shot.outputs).toEqual({ 'Cell2::Run': false, 'Cell3::Run': true })
    expect(shot.inputs).toMatchObject({ 'Cell2::Eye': true, 'Cell3::Eye': false })
  })
})

describe('virtual PLCs on the same line', () => {
  const machine = (name: string, ms = 10): PlcRun => ({
    controller: '$machine/' + name, machinePlc: name, instances: [name],
    source: `PROGRAM Station
      VAR_INPUT Eye, Trip, Permit : BOOL; Message : STRING; Received : DINT; END_VAR
      VAR_OUTPUT Ready : BOOL; TextOut : STRING; Count : DINT; END_VAR
      VAR Divisor : DINT; END_VAR
      Ready := Eye;
      TextOut := 'ready';
      Count := Count + 1;
      IF Trip THEN Count := Count / Divisor; END_IF;
    END_PROGRAM
    CONFIGURATION C
      RESOURCE R ON PLC
        TASK T(INTERVAL := T#${ms}ms, PRIORITY := 1);
        PROGRAM ${name} WITH T : Station;
      END_RESOURCE
    END_CONFIGURATION`,
  })
  const project = (delayMs = 0): PlcRun => ({
    controller: null,
    source: LINE, periodSec: 0.01, network: [
      { from: 'A.Ready', to: 'B.Permit', delayMs },
      { from: 'A.TextOut', to: 'B.Message', delayMs },
      { from: 'A.Count', to: 'B.Received', delayMs },
      { from: 'B.Ready', to: 'A.Permit', delayMs },
    ],
  })

  it('publishes independent banks alongside machine links across a device restart', () => {
    const runs = [machine('A'), machine('B')]
    for (const run of runs) run.source = run.source.replace('Divisor : DINT;', 'Divisor : DINT; Words : ARRAY[0..9999] OF DINT;')
    const group = new PlcGroup([{ ...project(), source: '' }, ...runs])
    const frame = group.frameWatch()!
    const { port } = world({ 'A.Eye': true })
    const watch = () => memoryTable(frame.layout, frame.bytes())
    group.write({ 'A.Words[9999]': 51, 'B.Words[9999]': 93 })
    group.interleave(port, 0.01)
    group.interleave({ ...port, stepCount: 2 }, 0.01)
    const initial = watch()
    expect(initial['B.Permit']).toBe(true)
    expect(initial['B.Message']).toBe('ready')
    expect(initial['A.Words[9999]']).toBe(51)
    expect(initial['B.Words[9999]']).toBe(93)
    group.controlMachinePlc('B', 'restart')
    const next = watch()
    expect(next['A.Words[9999]']).toBe(51)
    expect(next['B.Words[9999]']).toBe(0)
    expect(initial['B.Words[9999]']).toBe(93)
    expect(group.snapshot({ watch: false }).machinePlcs?.map(m => m.name)).toEqual(['A', 'B'])
  })

  it('validates a replacement hold on every machine before releasing the previous set', () => {
    const b = machine('B')
    b.source = b.source.replace('Divisor : DINT;', 'Divisor : DINT; Words : ARRAY[0..9999] OF ULINT;')
    const group = new PlcGroup([machine('A'), b])
    const { port } = world({ 'A.Eye': false })
    group.setForces({ 'A.Ready': true })
    const word = 'B.Words[9999]'
    expect(() => group.setForces({ [word]: '18446744073709551616' })).toThrow(/ULINT/)
    group.interleave(port, 0.01)
    expect(group.readTags(['A.Ready', word])).toEqual([true, 0])
    group.controlMachinePlc('A', 'restart')
    group.interleave(port, 0.01)
    expect(group.readTags(['A.Ready'])).toEqual([true])

    const exact = '18446744073709551615'
    group.setForces({ 'A.Ready': false, [word]: exact })
    group.interleave(port, 0.01)
    expect(group.readTags(['A.Ready', word])).toEqual([false, exact])
  })

  it('records each controller in execution order with its own release time and qualified names', () => {
    const group = new PlcGroup([machine('A', 10), machine('B', 5)])
    expect(group.startTrace(['A.Count', 'B.Count', 'B.TextOut'], 0)).toBe(true)
    group.interleave(world({}).port, 0.01)
    expect(group.stopTrace()).toEqual({
      from: 0, scans: 3,
      initial: { 'A.Count': 0, 'B.Count': 0, 'B.TextOut': '' },
      changes: [
        { scan: 1, t: 0.01, tag: 'A.Count', value: 1 },
        { scan: 2, t: 0.005, tag: 'B.Count', value: 1 },
        { scan: 2, t: 0.005, tag: 'B.TextOut', value: 'ready' },
        { scan: 3, t: 0.01, tag: 'B.Count', value: 2 },
      ],
    })
  })

  it.each([false, true])('latches peer outputs before any PLC scans, reverse order %s', reverse => {
    const controllers = [project(), machine('A', 5), machine('B')]
    const group = new PlcGroup(reverse ? controllers.reverse() : controllers)
    const { port, got } = world({})
    const signals = new SignalImage(['A.Eye', 'B.Eye', 'Eye'])
    port.behaviorSignals = () => signals
    port.behaviorTagWrites = () => { throw Error('Should read by slot') }
    signals.write(0, true)
    signals.write(1, false)
    signals.write(2, true)
    group.interleave(port, 0.01)
    expect(got.tags).toMatchObject({ 'A.Ready': true, 'B.Ready': false, 'A.Count': 2, 'B.Count': 1, Run: false })
    expect(got.tags).not.toHaveProperty('Ready')
    expect(group.snapshot().inputs).toMatchObject({ 'B.Permit': false, 'B.Received': 0, 'B.Message': '' })
    signals.write(1, true)
    group.interleave(port, 0.01)
    expect(group.snapshot().watch).toMatchObject({ 'B.Permit': true, 'B.Received': 2, 'B.Message': 'ready', 'A.Permit': false })
    group.interleave(port, 0.01)
    expect(group.snapshot().watch['A.Permit']).toBe(true)
    expect(group.snapshot({ watch: false }).machinePlcs).toContainEqual({ name: 'A', state: 'running', connected: true, scans: 6 })
  })

  it('branches repeatedly with delayed signals in transit and restores the cable and forces', () => {
    const runs = [project(20), machine('A'), machine('B')]
    const group = new PlcGroup(runs)
    const { port } = world({ 'A.Eye': true })
    group.setForces({ 'A.Ready': true })
    group.controlMachinePlc('$project', 'disconnect')
    group.interleave(port, 0.01)
    group.interleave(port, 0.01)
    const restore = group.captureLocal()!
    const initial = group.stateHash()
    const changed = new PlcGroup([project(40), machine('A'), machine('B')])
    const untouched = changed.stateHash()
    expect(() => restore(changed)).toThrow(/same local controllers/)
    expect(changed.stateHash()).toBe(untouched)
    group.controlMachinePlc('A', 'stop')
    for (let i = 0; i < 2; i++) {
      const copy = new PlcGroup(runs)
      restore(copy)
      expect(copy.stateHash()).toBe(initial)
      expect(copy.snapshot().machinePlcs).toContainEqual(expect.objectContaining({ name: '$project', connected: false }))
      copy.interleave(port, 0.01)
      expect(copy.snapshot().watch['B.Received']).toBe(0)
      copy.interleave(port, 0.01)
      expect(copy.snapshot().watch).toMatchObject({ 'B.Permit': true, 'B.Received': 1, 'B.Message': 'ready' })
      copy.controlMachinePlc('A', 'restart')
      copy.interleave(world({}).port, 0.01)
      expect(copy.snapshot().watch).toMatchObject({ 'A.Ready': true, 'B.Received': 0 })
    }
  })

  it('publishes a stop immediately on a restored scan boundary', () => {
    const runs = [project(), machine('A'), machine('B')]
    const original = new PlcGroup(runs)
    original.beforeStep(world({ 'A.Eye': true }).port, 0.01)
    const branch = new PlcGroup(runs)
    original.captureLocal()!(branch)
    const { port, got } = world({})
    branch.beforeStep(port, 0.01)
    branch.controlMachinePlc('A', 'stop')
    expect(got.tags).toMatchObject({ 'A.Ready': false, 'A.Count': 0, 'B.Count': 1 })
    expect(original.snapshot().outputs['A.Ready']).toBe(true)
  })

  it('stops one PLC, drops its field outputs, resumes its memory and cold restarts only that machine', () => {
    const group = new PlcGroup([project(), machine('A'), machine('B')])
    const { port, got } = world({ 'A.Eye': true, 'B.Eye': true })
    const step = () => group.interleave(port, 0.01)
    step()
    step()
    const before = group.stateHash()
    group.controlMachinePlc('A', 'stop')
    expect(group.stateHash()).not.toBe(before)
    expect(got.tags).toMatchObject({ 'A.Ready': false, 'B.Ready': true })
    step()
    step()
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 2, 'B.Count': 4, 'B.Permit': false, 'B.Received': 0, 'B.Message': '' })
    expect(got.tags).toMatchObject({ 'A.Ready': false, 'A.Count': 0, 'A.TextOut': '', 'B.Ready': true, Run: true })
    group.controlMachinePlc('A', 'start')
    step()
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 3, 'B.Count': 5 })
    group.setForces({ 'A.Ready': false })
    group.controlMachinePlc('A', 'restart')
    step()
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 1, 'B.Count': 6, 'A.Ready': false })
    expect(group.snapshot().scanTimes.map(t => t.scans)).toEqual([6, 1, 6])
  })

  it('disconnects both directions, drops in-flight messages and keeps local I/O running', () => {
    const runs = [project(15), machine('A'), machine('B')]
    const group = new PlcGroup(runs)
    const { port, got } = world({ 'A.Eye': true, 'B.Eye': true })
    const received = () => {
      group.interleave(port, 0.01)
      return group.snapshot().watch['B.Received']
    }
    expect([received(), received(), received(), received()]).toEqual([0, 0, 0, 1])
    group.controlMachinePlc('A', 'disconnect')
    expect(received()).toBe(0)
    expect(got.tags).toMatchObject({ 'A.Ready': true, 'B.Ready': true, 'A.Count': 5 })
    expect(group.snapshot().watch).toMatchObject({ 'A.Permit': false, 'B.Permit': false })
    group.controlMachinePlc('A', 'connect')
    expect([received(), received(), received()]).toEqual([0, 0, 5])
    group.controlMachinePlc('A', 'disconnect')
    group.controlMachinePlc('B', 'stop')
    expect(group.restart([project(), machine('A'), machine('B')])).toBe(true)
    expect([received(), received()]).toEqual([0, 1])
    expect(group.snapshot().machinePlcs?.every(s => s.connected && s.state === 'running')).toBe(true)
  })

  it('contains a machine scan fault, including a partial output write, until its own restart', () => {
    const group = new PlcGroup([project(), machine('A'), machine('B')])
    const writes = { 'A.Trip': false, 'A.Eye': true, 'B.Eye': true }
    const { port, got } = world(writes)
    const step = () => group.interleave(port, 0.01)
    step()
    writes['A.Trip'] = true
    step()
    expect(got.tags).toMatchObject({ 'A.Ready': false, 'A.Count': 0, 'B.Count': 2 })
    expect(group.snapshot().watch['B.Permit']).toBe(true)
    expect(group.snapshot().machinePlcs).toContainEqual(expect.objectContaining({ name: 'A', state: 'faulted', fault: expect.stringMatching(/zero/i) }))
    writes['A.Trip'] = false
    group.controlMachinePlc('A', 'start')
    step()
    expect(group.snapshot().watch).toMatchObject({ 'B.Count': 3, 'B.Permit': false })
    expect(group.snapshot().machinePlcs?.[1]?.state).toBe('faulted')
    group.controlMachinePlc('A', 'restart')
    step()
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 1, 'B.Count': 4 })
  })

  it('keeps a bare project output separate from a machine instance with the same name', () => {
    const group = new PlcGroup([
      machine('Feeder'),
      { controller: null, source: 'VAR_OUTPUT Feeder : BOOL; END_VAR Feeder := TRUE;', periodSec: 0.01,
        network: [{ from: 'Feeder', to: 'Feeder.Permit' }] },
    ])
    expect(group.ownerIndex('Feeder')).toBe(1)
    expect(group.ownerIndex('Feeder.Permit')).toBe(0)
    const { port } = world({})
    group.interleave(port, 0.01)
    group.interleave(port, 0.01)
    expect(group.snapshot().watch).toMatchObject({ Feeder: true, 'Feeder.Permit': true })
  })

  it('can keep producing on a virtual PLC while the project PLC faults', () => {
    const source = 'VAR_INPUT Trip : BOOL; END_VAR VAR_OUTPUT Permit : BOOL; END_VAR VAR n : INT; END_VAR Permit := TRUE; IF Trip THEN n := 1 / n; END_IF;'
    const group = new PlcGroup([
      { controller: null, source, periodSec: 0.01, network: [{ from: 'Permit', to: 'A.Permit' }] }, machine('A'),
    ])
    const writes = { Trip: false }
    const { port } = world(writes)
    const step = () => group.interleave(port, 0.01)
    step()
    writes.Trip = true
    step()
    step()
    expect(group.snapshot().machinePlcs?.[0]).toMatchObject({ name: '$project', state: 'faulted' })
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 3, 'A.Permit': false })
    writes.Trip = false
    group.controlMachinePlc('$project', 'restart')
    step()
    step()
    expect(group.snapshot().watch).toMatchObject({ 'A.Count': 5, 'A.Permit': true })
  })
})

// A second run of the same programs restarts the controller it has (sim/worker.ts): nothing is compiled, and what the
// world is handed must be what a controller built for that run hands it.
describe('a group restarted for another run', () => {
  // a count of the eye's rising edges, an on-delay, and an output that follows a wired tag
  const COUNTING = `VAR_INPUT
  Eye : BOOL;
END_VAR
VAR_OUTPUT
  Run : BOOL;
  Count : DINT;
END_VAR
VAR
  was : BOOL;
  t : TON;
  Lamp : BOOL;
END_VAR
IF Eye AND NOT was THEN Count := Count + 1; END_IF;
was := Eye;
t(IN := Eye, PT := T#30ms);
Run := t.Q;
Lamp := Count > 2;
`
  /** what the world is handed over `steps` steps of a blinking eye, and the frame at the end */
  const run = (group: PlcGroup, steps: number): unknown[] => {
    const handed: unknown[] = []
    let writes: Record<string, number | boolean> = {}
    const port: PlcWorldPort = { behaviorTagWrites: () => writes, setBehaviorInputTags: (tags) => void handed.push({ ...tags }), stepCount: 1 }
    for (let i = 0; i < steps; i++) {
      writes = { Eye: i % 5 < 3 }
      group.interleave(port, 0.01)
    }
    const shot = group.snapshot()
    return [...handed, shot.outputs, shot.watch, shot.scansRun, shot.scanTimes.map((t) => t.scans)]
  }

  it('hands the world what a newly built group does, on the scan time and wiring of the new run', () => {
    const first: PlcRun[] = [{ controller: null, source: COUNTING, periodSec: 0.01 }]
    const second: PlcRun[] = [{ controller: null, source: COUNTING, periodSec: 0.02, wired: { inputs: [], outputs: ['Lamp'] } }]
    expect(samePrograms(first, second)).toBe(true)
    const group = new PlcGroup(first)
    group.setForces({ Run: true })
    run(group, 37)
    expect(group.restart(second)).toBe(true)
    const again = run(group, 60)
    expect(again).toEqual(run(new PlcGroup(second), 60))
    // not vacuous: the wired output is handed on, the count moved, and the force of the last run is gone
    expect(JSON.stringify(again)).toMatch(/"Lamp":true/)
    expect(JSON.stringify(again)).toMatch(/"Run":false/)
  })

  it('restarts every controller of several', () => {
    const runs: PlcRun[] = [
      { controller: null, source: COUNTING, periodSec: 0.01 },
      { controller: 'Cell2', source: LINE, periodSec: 0.01 },
    ]
    const group = new PlcGroup(runs)
    run(group, 23)
    expect(group.restart(runs)).toBe(true)
    expect(run(group, 40)).toEqual(run(new PlcGroup(runs), 40))
  })

  it('is not for other programs', () => {
    const a: PlcRun[] = [{ controller: null, source: COUNTING }]
    expect(samePrograms(a, [{ controller: null, source: LINE }])).toBe(false)
    expect(samePrograms(a, [{ controller: 'Cell2', source: COUNTING }])).toBe(false)
    expect(samePrograms(a, [...a, { controller: 'Cell2', source: LINE }])).toBe(false)
    expect(samePrograms([{ controller: null, source: LINE, instances: ['A'] }], [{ controller: null, source: LINE, instances: ['B'] }])).toBe(false)
  })
})
