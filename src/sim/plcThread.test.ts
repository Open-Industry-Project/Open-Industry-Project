import { SignalImage } from '../core/signalImage'
import { describe, expect, it } from 'vitest'
import { memoryTable } from '../core/watchTable'
import { sha256HexOfBytes } from '../core/sha256'
import { fixtureManifest, fixtureModule } from '../plc/moduleFixture'
import { readControllerManifest } from '../plc/moduleProgram'
import { PlcGroup, samePrograms, type PlcRun } from './plcGroup'
import type { PlcWorldPort } from './plcHost'
import { PlcThread, PlcThreadFault, plcThreadWanted, startPlcThread, type PlcThreadTransport } from './plcThread'
import { statsOf } from './plcThreadServer'
import { threaded as threadedController } from './plcThreadFixture'
import { signalNames } from './signalNames'
import { Ctl, newPlcThreadMemory, PlcThreadFull, readText, readTrace, TagReader, TagWriter, writeText, writeTrace } from './plcThreadWire'

// The controller on a worker of its own, with both ends on this thread: the transport answers an ask on the spot,
// where the worker's would wake the other thread. What is tested is the hand-over, which is all that differs from
// a PlcGroup stepped here.

const PROGRAM = `
PROGRAM Main
VAR_INPUT Eye : BOOL; Speed : REAL; END_VAR
VAR_OUTPUT Run : BOOL; Count : DINT; Ratio : REAL; END_VAR
VAR was : BOOL; t : TON; END_VAR
IF Eye AND NOT was THEN Count := Count + 1; END_IF;
was := Eye;
t(IN := Eye, PT := T#30ms);
Run := t.Q;
Ratio := Speed / 2.0;
END_PROGRAM
`
const RUNS = [{ controller: null, source: PROGRAM, periodSec: 0.01 }]

/** A world as the controller sees one: tags the parts wrote, tags handed back, a step count. */
class StubWorld implements PlcWorldPort {
  stepCount = 0
  writes: Record<string, number | boolean | string> = {}
  handed: Record<string, number | boolean | string>[] = []
  behaviorTagWrites(): Record<string, number | boolean | string> {
    return this.writes
  }
  setBehaviorInputTags(tags: Record<string, number | boolean | string>): void {
    this.handed.push({ ...tags })
  }
}

/** what the parts write on step `i`: an eye that blinks, a speed that moves */
const writesAt = (i: number): Record<string, number | boolean> => ({ Eye: i % 7 < 4, Speed: i * 0.25 })

function threaded(runs: readonly PlcRun[] = RUNS) {
  return threadedController(runs)
}

/** `steps` steps the usual way: the scans, then the step */
function runHere(steps: number): StubWorld {
  const world = new StubWorld()
  const group = new PlcGroup(RUNS)
  for (let i = 0; i < steps; i++) {
    group.interleave(world, 0.01)
    world.writes = writesAt(i) // the parts of step i
    world.stepCount++
  }
  group.interleave(world, 0.01)
  return world
}

describe('the controller on a worker of its own', () => {
  it('records one-scan pulses and bare Watch aliases at their release time on either worker', () => {
    const source = `PROGRAM Counter
      VAR Count : DINT; Pulse : BOOL; END_VAR
      Count := Count + 1;
      Pulse := Count = 2;
    END_PROGRAM
    CONFIGURATION C
      TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Unit WITH T : Counter;
    END_CONFIGURATION`
    const runs = [{ controller: null, source }]
    const direct = new PlcGroup(runs)
    const { thread } = threaded(runs)
    const baseline = new PlcGroup(runs)
    const names = ['count', 'Unit.Pulse', 'Absent']
    for (const plc of [thread, direct]) {
      expect(plc.startTrace(names, 0)).toBe(true)
      expect(plc.startTrace(['Count'], 0)).toBe(false)
    }
    for (const plc of [thread, direct, baseline]) {
      const world = new StubWorld()
      for (world.stepCount = 0; world.stepCount <= 6; world.stepCount++) plc.beforeStep(world, 1 / 60)
      expect(plc.snapshot({ watch: false }).outputs).toEqual({})
    }
    const trace = thread.stopTrace()!
    expect(trace).toEqual(direct.stopTrace())
    expect(trace).toMatchObject({ initial: { count: 0, 'Unit.Pulse': false }, missing: ['Absent'], scans: 10 })
    expect(trace.changes.filter(c => c.tag === 'Unit.Pulse')).toMatchObject([{ scan: 2, value: true }, { scan: 3, value: false }])
    for (const c of trace.changes) {
      expect(c.t).toBeCloseTo(c.scan / 100, 12)
      if (c.tag === 'count') expect(c.value).toBe(c.scan)
    }
    expect(thread.stateHash()).toBe(baseline.stateHash())
    expect(direct.stateHash()).toBe(baseline.stateHash())
    expect(thread.stopTrace()).toBeUndefined()
  })

  it('settles pending scans on both sides of a trace and follows a compatible online edit', () => {
    const source = 'VAR n : DINT; END_VAR n := n + 1;'
    const runs = [{ controller: null, source, periodSec: 0.01 }]
    const { thread } = threaded(runs)
    const world = new StubWorld()
    const release = () => {
      thread.afterParts(world, 0.01)
      world.stepCount++
    }
    release()
    expect(thread.startTrace(['n'], 0.01)).toBe(true)
    release()
    expect(thread.prepareChange(source.replace('+ 1', '+ 10'))?.()).toBe(true)
    release()
    expect(thread.stopTrace()).toEqual({
      from: 0.01, initial: { n: 1 }, scans: 2,
      changes: [{ t: 0.02, scan: 1, tag: 'n', value: 2 }, { t: 0.03, scan: 2, tag: 'n', value: 12 }],
    })
    expect(thread.startTrace(['n'], 0.03)).toBe(true)
    expect(thread.restart(runs)).toBe(true)
    expect(thread.stopTrace()).toBeUndefined()
  })

  it('drains only new scan changes while a separate live trace starts and stops', () => {
    const source = 'VAR n : DINT; pulse : BOOL; END_VAR n := n + 1; pulse := NOT pulse;'
    const runs = [{ controller: null, source, periodSec: 0.005 }]
    for (const plc of [new PlcGroup(runs), threaded(runs).thread]) {
      const world = new StubWorld()
      expect(plc.startTrace(['pulse', 'absent'], 0, true)).toBe(true)
      const step = () => { world.stepCount++; plc.beforeStep(world, 0.01) }
      step()
      expect(plc.drainScans()).toMatchObject({
        from: 0, to: 0.01, initial: { pulse: false }, missing: ['absent'],
        changes: [{ scan: 1, value: true }, { scan: 2, value: false }],
      })
      expect(plc.startTrace(['n'], 0.01)).toBe(true)
      step()
      const delta = plc.drainScans()!
      expect(delta).not.toHaveProperty('initial')
      expect(delta.changes).toMatchObject([{ scan: 3, value: true }, { scan: 4, value: false }])
      expect(plc.stopTrace()).toMatchObject({ initial: { n: 2 }, changes: [{ scan: 1, value: 3 }, { scan: 2, value: 4 }] })
      step()
      expect(plc.drainScans(true)?.changes.map(c => c.scan)).toEqual([5, 6])
      expect(plc.drainScans()).toBeUndefined()
    }
  })

  it('distinguishes a triggered scan, a coincident deadline and an idle trigger check', () => {
    const source = `PROGRAM Track
      VAR n : DINT; END_VAR
      n := n + 1;
    END_PROGRAM
    CONFIGURATION C
      VAR_GLOBAL go : BOOL := TRUE; END_VAR
      TASK Sample(SINGLE := go, INTERVAL := T#20ms, PRIORITY := 1);
      PROGRAM A WITH Sample : Track;
    END_CONFIGURATION`
    const { thread } = threaded([{ controller: null, source }])
    const world = new StubWorld()
    expect(thread.startTrace(['n'], 0)).toBe(true)
    for (world.stepCount = 1; world.stepCount <= 4; world.stepCount++) {
      if (world.stepCount === 3) thread.write({ go: false })
      if (world.stepCount === 4) thread.write({ go: true })
      thread.beforeStep(world, 0.01)
    }
    expect(thread.stopTrace()).toMatchObject({
      scans: 3, changes: [{ t: 0.01, value: 1 }, { t: 0.02, value: 2 }, { t: 0.04, value: 3 }],
    })
  })

  it('returns completed scans without consuming a fault while collecting a trace', () => {
    const source = 'VAR_INPUT i : INT; END_VAR VAR a : ARRAY[0..3] OF INT; END_VAR a[i] := 1;'
    const { thread } = threaded([{ controller: null, source, periodSec: 0.01 }])
    const world = new StubWorld()
    expect(thread.startTrace(['a[0]'], 0)).toBe(true)
    thread.afterParts(world, 0.01)
    world.stepCount++
    world.writes = { i: 9 }
    thread.afterParts(world, 0.01)
    world.stepCount++
    expect(thread.stopTrace()).toMatchObject({ scans: 1, changes: [{ tag: 'a[0]', value: 1 }] })
    expect(() => thread.beforeStep(world, 0.01)).toThrow(/out of bounds/)
  })

  it('declines an oversized trace without faulting the program or occupying the next trace', () => {
    const { thread } = threaded()
    expect(thread.startTrace(['x'.repeat(65_537)], 0)).toBe(false)
    expect(thread.startTrace(['Run'], 0)).toBe(true)
    const world = new StubWorld()
    world.stepCount = 1
    thread.beforeStep(world, 0.01)
    expect(thread.stopTrace()).toMatchObject({ scans: 1, initial: { Run: false } })
  })

  it('preserves special REAL values, strings and omitted counts in a trace response', () => {
    const values = [-0, Infinity, -Infinity, NaN, 'text', false]
    const trace = {
      from: 0, initial: { n: -0 }, scans: 9, changesOmitted: 3, missing: ['NaN'],
      changes: values.map((value, i) => ({ scan: i + 1, t: i * 0.01, tag: 'n', value })),
    }
    const buffer = new SharedArrayBuffer(4096)
    expect(readTrace(buffer, writeTrace(buffer, trace))).toEqual(trace)
  })

  it('restarts the same program with the new machine connection and no state from the first run', () => {
    const source = `PROGRAM Line
VAR_OUTPUT Send : BOOL; END_VAR
Send := TRUE;
END_PROGRAM
PROGRAM Station
VAR_INPUT Go : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
Motor := Go;
END_PROGRAM
CONFIGURATION Factory
  TASK Tick(INTERVAL := T#10ms, PRIORITY := 1);
  PROGRAM Line WITH Tick : Line;
  PROGRAM A WITH Tick : Station;
  PROGRAM B WITH Tick : Station;
END_CONFIGURATION`
    const runs = (to: string) => [{ controller: null, source, wired: { inputs: [], outputs: [], links: [{ from: 'Line.Send', to }] } }]
    const { thread } = threaded(runs('A.Go'))
    const scanTwice = () => {
      const world = new StubWorld()
      world.stepCount = 1
      thread.beforeStep(world, 0.01)
      expect(world.handed.at(-1)).toMatchObject({ 'A.Motor': false, 'B.Motor': false })
      world.stepCount++
      thread.beforeStep(world, 0.01)
      return world.handed.at(-1)
    }
    expect(scanTwice()).toMatchObject({ 'A.Motor': true, 'B.Motor': false })
    expect(thread.restart(runs('B.Go'))).toBe(true)
    expect(scanTwice()).toMatchObject({ 'A.Motor': false, 'B.Motor': true })
  })

  it('retains ladder edge memory across a compatible change with a scan in flight', () => {
    const source = `PROGRAM Main
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Pulse, Run : BOOL; END_VAR
LADDER
  |P Eye| (Pulse);
  |Eye| (Run);
END_LADDER
END_PROGRAM`
    const { thread } = threaded([{ controller: null, source, periodSec: 0.01 }])
    const world = new StubWorld()
    world.writes = { Eye: true }
    thread.afterParts(world, 0.01)
    world.stepCount++
    expect(thread.prepareChange(source.replace('P Eye', 'N Eye'))).toBeNull()
    const apply = thread.prepareChange(source.replace('|Eye| (Run)', '|/Eye| (Run)'))
    thread.beforeStep(world, 0.01)
    expect(world.handed.at(-1)).toMatchObject({ Pulse: true, Run: true })
    expect(apply?.()).toBe(true)
    world.stepCount++
    thread.beforeStep(world, 0.01)
    expect(world.handed.at(-1)).toMatchObject({ Pulse: false, Run: false })
  })

  it('warm downloads after the pending scan and keeps only retained fields', () => {
    const source = 'VAR RETAIN keep : DINT; END_VAR VAR n : DINT; END_VAR keep := keep + 1; n := n + 1;'
    const { thread } = threaded([{ controller: null, source, periodSec: 0.01 }])
    const world = new StubWorld()
    thread.afterParts(world, 0.01)
    world.stepCount++
    const apply = thread.prepareChange(source.replace('keep + 1', 'keep + 10'), true)
    thread.beforeStep(world, 0.01)
    const image = () => memoryTable(thread.watchPlan().layout, thread.watchBytes())
    const before = image().keep
    expect(before).toBeGreaterThan(0)
    expect(apply?.()).toBe(true)
    expect(image().keep).toBe(before)
    expect(image().n).toBe(0)
    world.stepCount++
    thread.beforeStep(world, 0.01)
    expect(image().keep).toBe(Number(before) + 10)
    expect(image().n).toBe(1)
  })

  it('finishes an outstanding scan on old code, then publishes the changed program through the same watch layout', () => {
    const { thread } = threaded()
    const world = new StubWorld()
    world.writes = { Eye: true, Speed: 8 }
    thread.afterParts(world, 0.01)
    world.stepCount++
    expect(thread.prepareChange(PROGRAM.replace('DINT', 'UDINT'))).toBeNull()
    const apply = thread.prepareChange(PROGRAM.replace('Speed / 2.0', 'Speed * 2.0'))
    thread.beforeStep(world, 0.01)
    expect(world.handed.at(-1)).toMatchObject({ Count: 1, Ratio: 4 })
    expect(apply?.()).toBe(true)
    world.stepCount++
    thread.beforeStep(world, 0.01)
    const watch = memoryTable(thread.watchPlan().layout, thread.watchBytes())
    expect(watch.Count).toBe(1)
    expect(watch.Ratio).toBe(16)
    expect(thread.restart(RUNS)).toBe(true)
    expect(memoryTable(thread.watchPlan().layout, thread.watchBytes()).Count).toBe(0)
  })

  it('binds new wire slots and refreshes values even when the named table stays in place', () => {
    const { thread } = threaded()
    const direct = new PlcGroup(RUNS)
    const reference = new StubWorld()
    const image = new SignalImage(['Eye', 'Speed'])
    const indexed = Object.assign(new StubWorld(), { behaviorSignals: () => image })
    for (let i = 1; i <= 40; i++) {
      const writes = i < 3 ? { Eye: true } : writesAt(i)
      indexed.writes = reference.writes = writes
      indexed.stepCount = reference.stepCount = i
      image.write(0, writes.Eye)
      image.write(1, 'Speed' in writes ? writes.Speed : undefined)
      thread.beforeStep(indexed, 0.01)
      direct.beforeStep(reference, 0.01)
      expect(indexed.handed.at(-1)).toEqual(reference.handed.at(-1))
    }
  })

  it('keeps scanning timers while the input image stays unchanged', () => {
    const { thread } = threaded()
    let writes = 0
    const world = Object.assign(new StubWorld(), {
      behaviorTagRevision: 0,
      eachBehaviorTagWrite(put: (name: string, value: boolean) => void) {
        writes++
        put('Eye', this.behaviorTagRevision === 0)
      },
    })
    for (let i = 1; i <= 8; i++) {
      world.stepCount = i
      thread.beforeStep(world, 0.01)
    }
    expect(writes).toBe(1)
    expect(world.handed.at(-1)?.Run).toBe(true)
    world.behaviorTagRevision++
    world.stepCount++
    thread.beforeStep(world, 0.01)
    expect(writes).toBe(2)
    expect(world.handed.at(-1)?.Run).toBe(false)
  })

  it('hands the world what a controller on this thread hands it, step for step', () => {
    const here = runHere(40)
    const world = new StubWorld()
    const { thread } = threaded()
    for (let i = 0; i < 40; i++) {
      thread.beforeStep(world, 0.01)
      world.writes = writesAt(i)
      thread.afterParts(world, 0.01) // asked for once the parts have run, before the step is counted
      world.stepCount++
    }
    thread.beforeStep(world, 0.01)
    expect(world.handed).toEqual(here.handed)
    expect(world.handed.length).toBeGreaterThan(5)
  })

  it('scans on its own turn when nothing was asked ahead: a Step while paused', () => {
    const here = runHere(40)
    const world = new StubWorld()
    const { thread } = threaded()
    for (let i = 0; i < 40; i++) {
      thread.beforeStep(world, 0.01) // no afterParts: the scan is made here
      world.writes = writesAt(i)
      world.stepCount++
    }
    thread.beforeStep(world, 0.01)
    expect(world.handed).toEqual(here.handed)
  })

  it('scans a step once, though a frame or a command collects its answer early', () => {
    const here = runHere(40)
    const world = new StubWorld()
    const { thread, group } = threaded()
    for (let i = 0; i < 40; i++) {
      thread.beforeStep(world, 0.01)
      world.writes = writesAt(i)
      thread.afterParts(world, 0.01)
      // between the parts and the next step: a frame takes the watch table, the page resets the scan times
      if (i % 3 === 0) thread.watchBytes()
      if (i % 5 === 0) thread.resetScanTimes()
      world.stepCount++
    }
    thread.beforeStep(world, 0.01)
    expect(world.handed).toEqual(here.handed)
    // 40 steps of 10 ms on a 10 ms scan: the first step is not scanned for, and each one after it once
    expect(group.perf.scans).toBe(40)
  })

  it('takes the parts\' writes one at a time where the world gives them so, a later write of a tag winning', () => {
    const { thread, group } = threaded()
    const world = Object.assign(new StubWorld(), {
      eachBehaviorTagWrite(put: (name: string, value: number | boolean) => void): void {
        put('Speed', 1)
        put('Eye', true)
        put('Speed', 8) // a second part writes the same tag
      },
    })
    world.stepCount = 1
    thread.beforeStep(world, 0.01)
    expect(group.snapshot().watch.Ratio).toBe(4)
    expect(group.snapshot().watch.Count).toBe(1)
  })

  it('makes no scan before the first step, as a controller here makes none', () => {
    const world = new StubWorld()
    const { thread, asks } = threaded()
    thread.beforeStep(world, 0.01)
    expect(asks()).toBe(0)
    expect(world.handed).toEqual([])
  })

  it('keeps the complete signal layout only until a wire name changes', () => {
    const memory = newPlcThreadMemory()
    const ctl = new Int32Array(memory.ctl)
    const w = new TagWriter(memory.outputs, ctl, Ctl.OutCount, Ctl.OutNameBytes)
    const r = new TagReader(memory.outputs, ctl, Ctl.OutCount, Ctl.OutNameBytes)
    w.write({ a: true, b: false })
    const first = r.read()
    const names = signalNames(first)
    expect(names).toEqual(['a', 'b'])
    w.write({ b: true, a: false })
    expect(signalNames(r.read())).toBe(names)
    w.write({ b: false })
    expect(signalNames(r.read())).toBeUndefined()
    w.write(first)
    expect(r.read()).toEqual(first)
    w.write({ a: false, b: false, c: 3 })
    expect(signalNames(r.read())).toEqual(['a', 'b', 'c'])
    expect(signalNames(first)).toBe(names)
  })

  it.each([true, false])('keeps both workers bound across column growth (growable SAB = %s)', (growable) => {
    const memory = newPlcThreadMemory(growable)
    const peer = structuredClone(memory)
    const writer = new TagWriter(memory.inputs, new Int32Array(memory.ctl), Ctl.InCount, Ctl.InNameBytes)
    const reader = new TagReader(peer.inputs, new Int32Array(peer.ctl), Ctl.InCount, Ctl.InNameBytes)
    const name = (i: number) => `Cell::InspectionStation.Sensors[${i}]`
    writer.write({ Run: false })
    const kept = reader.update()
    const first = reader.signals()
    expect([...first.bind(['Run', name(69999)])]).toEqual([0, -1])
    writer.begin()
    writer.put('Run', true)
    for (let i = 0; i < 70000; i++) writer.put(name(i), i)
    writer.put(name(69999), -0)
    writer.end()
    writer.latch()
    expect(reader.update()).toBe(kept)
    expect(kept[name(32768)]).toBe(32768)
    const bound = reader.signals()
    expect(bound).not.toBe(first)
    expect([...bound.bind(['Run', name(69999)])]).toEqual([0, 70000])
    expect(bound.read(0)).toBe(true)
    expect(bound.read(70000)).toBe(-0)
    const revision = bound.revision
    // Only text grows on this update. No new slot or name signals a layout change.
    const label = '\u{1f4e6}'.repeat(512)
    writer.begin()
    for (let i = 69999; i >= 69400; i--) writer.put(name(i), label)
    writer.end()
    reader.update()
    expect(reader.signals()).toBe(bound)
    expect(bound.revision).toBeGreaterThan(revision)
    expect(bound.read(0)).toBeUndefined()
    expect(bound.read(69401)).toBe(label)
    expect(reader.read()[name(69999)]).toBe(label)
    expect(writer.latched()[name(69999)]).toBe(-0)
    const command = 'x'.repeat((1 << 20) + 1)
    expect(readText(memory.textIn, writeText(peer.textIn, command))).toBe(command)
  }, 30000)

  it('refuses a name too large for its UTF-8 length without publishing a partial slot', () => {
    const memory = newPlcThreadMemory()
    const ctl = new Int32Array(memory.ctl)
    const writer = new TagWriter(memory.outputs, ctl, Ctl.OutCount, Ctl.OutNameBytes)
    writer.write({ Run: true })
    expect(() => writer.put('x'.repeat(65536), 1)).toThrow(PlcThreadFull)
    writer.write({ Speed: 42 })
    expect(new TagReader(memory.outputs, ctl, Ctl.OutCount, Ctl.OutNameBytes).read()).toEqual({ Speed: 42 })
  })

  it('releases an unsupported worker if the browser cannot share its columns', async () => {
    let stopped = false
    const thread = await startPlcThread(RUNS, () => ({
      onmessage: null, onerror: null,
      postMessage() { throw new Error('shared memory clone unavailable') },
      terminate() { stopped = true },
    }))
    expect(thread).toBeNull()
    expect(stopped).toBe(true)
  })

  it('carries a NaN, an infinity and a negative zero as they are', () => {
    const memory = newPlcThreadMemory()
    const ctl = new Int32Array(memory.ctl)
    const w = new TagWriter(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    const r = new TagReader(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    w.write({ a: NaN, b: -Infinity, c: -0, on: true, off: false, 'Cell2::%IX0.0': 1.5, 'Größe': 2 })
    const got = r.read()
    expect(Object.is(got.a, NaN) && Object.is(got.c, -0)).toBe(true)
    expect(got).toEqual({ a: NaN, b: -Infinity, c: -0, on: true, off: false, 'Cell2::%IX0.0': 1.5, 'Größe': 2 })
    // a tag written before and not now is absent, and one new to the table joins it
    w.write({ on: false, late: 7 })
    expect(r.read()).toEqual({ on: false, late: 7 })
  })

  it('carries text beside the numbers, and tells a text that stands from one that changed', () => {
    const memory = newPlcThreadMemory()
    const ctl = new Int32Array(memory.ctl)
    const w = new TagWriter(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    const r = new TagReader(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    w.write({ code: 'LOT-7A/0042', n: 1.5, empty: '', wide: 'Größe \u{1F4E6}', on: true })
    expect(r.read()).toEqual({ code: 'LOT-7A/0042', n: 1.5, empty: '', wide: 'Größe \u{1F4E6}', on: true })
    const kept = r.update()
    expect(kept).toEqual({ code: 'LOT-7A/0042', n: 1.5, empty: '', wide: 'Größe \u{1F4E6}', on: true })
    // the same text again changes nothing, a new text replaces it, and a tag may change what it holds
    w.write({ code: 'LOT-7A/0042', n: 'now text', empty: 0, on: true })
    expect(r.update()).toBe(kept)
    expect(kept).toEqual({ code: 'LOT-7A/0042', n: 'now text', empty: 0, on: true })
    w.write({ code: 'LOT-7B', on: true })
    expect(r.update()).toEqual({ code: 'LOT-7B', on: true })
    // a text longer than a tag carries is cut
    w.write({ code: 'x'.repeat(5000) })
    expect((r.read().code as string).length).toBe(1024)
  })

  it("hands the world a program's text, and the program a part's, as a controller on this thread does", () => {
    const source = "VAR_INPUT Code : STRING[6]; Eye : BOOL; END_VAR\nVAR_OUTPUT Route : STRING; Run : BOOL; END_VAR\nRoute := CONCAT('lane-', RIGHT(Code, 2));\nRun := Eye;"
    const runs = [{ controller: null, source, periodSec: 0.01 }]
    const textAt = (i: number): Record<string, number | boolean | string> => ({ Eye: i % 5 < 2, Code: `LOT-${String(i % 4).padStart(2, '0')}-tail` })
    const here = new StubWorld()
    const group = new PlcGroup(runs)
    for (let i = 0; i < 30; i++) {
      group.interleave(here, 0.01)
      here.writes = textAt(i)
      here.stepCount++
    }
    group.interleave(here, 0.01)
    const world = new StubWorld()
    const { thread } = threaded(runs)
    for (let i = 0; i < 30; i++) {
      thread.beforeStep(world, 0.01)
      world.writes = textAt(i)
      thread.afterParts(world, 0.01)
      world.stepCount++
    }
    thread.beforeStep(world, 0.01)
    expect(world.handed).toEqual(here.handed)
    // STRING[6] keeps 'LOT-03', so the route is its last two characters
    expect(world.handed.some((t) => t.Route === 'lane-03')).toBe(true)
  })

  it('keeps one table up to date in place for a reader that holds none between asks', () => {
    const memory = newPlcThreadMemory()
    const ctl = new Int32Array(memory.ctl)
    const w = new TagWriter(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    const r = new TagReader(memory.inputs, ctl, Ctl.InCount, Ctl.InNameBytes)
    w.write({ a: 0, b: true, c: NaN })
    const kept = r.update()
    expect(kept).toEqual({ a: 0, b: true, c: NaN })
    // the same tags in another order, one changed, one a zero turned negative, one gone, one new
    w.write({ c: NaN, a: -0, d: 4 })
    expect(r.update()).toBe(kept)
    expect(Object.is(kept.a, -0)).toBe(true)
    expect(kept).toEqual({ a: -0, c: NaN, d: 4 })
    w.write({ b: false, a: -0, c: 1, d: 4 })
    expect(r.update()).toEqual({ a: -0, b: false, c: 1, d: 4 })
  })

  it('applies commands after the same scans with and without an outstanding ask', () => {
    const inline = new PlcGroup(RUNS)
    const { thread } = threaded()
    const a = new StubWorld()
    const b = new StubWorld()
    for (let step = 0; step < 15; step++) {
      inline.beforeStep(a, 0.01)
      thread.beforeStep(b, 0.01)
      expect(thread.stateHash()).toBe(inline.stateHash())
      a.writes = b.writes = writesAt(step)
      if (step % 2 === 0) thread.afterParts(b, 0.01)
      a.stepCount++
      b.stepCount++
      for (const [plc, world] of [[inline, a], [thread, b]] as const) {
        plc.beforeStep(world, 0.01)
        plc.setForces(step % 3 === 0 ? { Count: 41 } : {})
        plc.beforeStep(world, 0.01)
        plc.write({ Count: step + 10 })
      }
      expect(thread.stateHash()).toBe(inline.stateHash())
      expect(inline.perf.scans).toBe(step + 1)
      expect(thread.perf.scans).toBe(step + 1)
    }
  })

  it('carries a force, a write and a scan-time change to the programs, in the order they were given', () => {
    const world = new StubWorld()
    const { thread, group } = threaded()
    world.stepCount = 1
    thread.setForces({ Count: 41 })
    thread.beforeStep(world, 0.01)
    expect(group.snapshot().watch.Count).toBe(41)
    thread.setForces({})
    thread.write({ Count: 5 })
    thread.setPeriod(0.02)
    thread.beforeStep(world, 0.01)
    expect(group.snapshot().watch.Count).toBe(5)
    expect(group.scanTimes()[0]!.periodSec).toBe(0.02)
  })

  it('preserves the sign of zero in REAL writes and forces across the shared command buffer', () => {
    const { thread, group } = threaded()
    thread.write({ Ratio: -0 })
    expect(group.snapshot().watch.Ratio).toBe(-0)
    thread.write({ Ratio: 23 })
    thread.setForces({ Ratio: -0 })
    const world = new StubWorld()
    world.stepCount = 1
    thread.beforeStep(world, 0.01)
    expect(group.snapshot().watch.Ratio).toBe(-0)
  })

  it('reports a scan fault as its message and place, on the step that would have used the scan', () => {
    const faulting = [{ controller: null, source: 'PROGRAM Main VAR_INPUT i : INT; END_VAR VAR a : ARRAY[0..3] OF INT; END_VAR a[i] := 1; END_PROGRAM', periodSec: 0.01 }]
    const world = new StubWorld()
    const { thread } = threaded(faulting)
    world.stepCount = 1
    world.writes = { i: 9 }
    thread.afterParts(world, 0.01)
    world.stepCount++
    let fault: unknown = null
    try {
      thread.beforeStep(world, 0.01)
    } catch (err) {
      fault = err
    }
    expect(fault).toBeInstanceOf(PlcThreadFault)
    expect((fault as PlcThreadFault).fault.message).toMatch(/out of bounds/)
    expect((fault as PlcThreadFault).fault.line).toBe(1)
  })

  it('keeps the input image that produced the outputs while a slow PLC waits between scans', () => {
    const runs = [{ ...RUNS[0]!, periodSec: 0.03 }]
    const { thread } = threaded(runs)
    const direct = new PlcGroup(runs)
    const world = Object.assign(new StubWorld(), { behaviorTagRevision: 0 })
    let held: ReturnType<typeof thread.snapshot> | undefined
    for (let i = 1; i <= 12; i++) {
      world.stepCount = i
      if (i % 3 !== 0) {
        world.writes = { Eye: i === 2, Speed: i, Lot: 'box ' + i, ...(i < 4 && { Offset: -0 }) }
        world.behaviorTagRevision++
      }
      thread.beforeStep(world, 0.01)
      direct.beforeStep(world, 0.01)
      const frame = thread.snapshot()
      expect(frame.inputs).toEqual(direct.snapshot().inputs)
      expect(frame.outputs).toEqual(direct.snapshot().outputs)
      if (i === 3) held = frame
    }
    expect(held!.inputs).toEqual({ Eye: true, Speed: 2, Lot: 'box 2', Offset: -0 })
    expect(thread.restart(runs)).toBe(true)
    expect(thread.snapshot().inputs).toEqual({})
  })

  it('shows a frame the inputs the last scan read, its outputs, and the scan counts', () => {
    const world = new StubWorld()
    const { thread } = threaded()
    world.stepCount = 1
    world.writes = { Eye: true, Speed: 3 }
    thread.afterParts(world, 0.01)
    world.stepCount++
    thread.beforeStep(world, 0.01)
    const shot = thread.snapshot()
    expect(shot.inputs).toEqual({ Eye: true, Speed: 3 })
    expect(shot.outputs).toMatchObject({ Count: 1, Ratio: 1.5 })
    expect(thread.perf.scans).toBe(1)
    expect(thread.watchBytes().byteLength).toBe(thread.watchPlan().memory.byteLength)
  })

  it('is used for one default controller of any size, where memory can be shared', () => {
    const big = [{ controller: null, source: 'x'.repeat(300_000) }]
    const isolated = globalThis.crossOriginIsolated
    try {
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: true, configurable: true })
      Object.defineProperty(globalThis, 'Worker', { value: globalThis.Worker ?? class {}, configurable: true })
      expect(plcThreadWanted(big, 'auto')).toBe(true)
      expect(plcThreadWanted(RUNS, 'auto')).toBe(true)
      expect(plcThreadWanted(RUNS, 'on')).toBe(true)
      expect(plcThreadWanted(big, 'off')).toBe(false)
      expect(plcThreadWanted([...big, { controller: 'Cell2', source: '' }], 'on')).toBe(false)
      expect(plcThreadWanted([{ controller: 'Cell2', source: 'x'.repeat(300_000) }], 'on')).toBe(false)
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: false, configurable: true })
      expect(plcThreadWanted(big, 'on')).toBe(false)
    } finally {
      Object.defineProperty(globalThis, 'crossOriginIsolated', { value: isolated, configurable: true })
    }
  })
})

describe('the controller on a worker of its own, kept for another run', () => {
  /** `steps` steps on `thread`, as the step loop makes them; what the world was handed */
  const run = (thread: PlcThread, steps: number): Record<string, number | boolean | string>[] => {
    const world = new StubWorld()
    for (let i = 0; i < steps; i++) {
      thread.beforeStep(world, 0.01)
      world.writes = writesAt(i)
      thread.afterParts(world, 0.01)
      world.stepCount++
    }
    thread.beforeStep(world, 0.01)
    return world.handed
  }

  it('restarted, hands a new world what a controller built for it hands it', () => {
    const { thread, group } = threaded()
    // a run that ends with scans asked for and never waited on, a force held and a command sent
    const world = new StubWorld()
    for (let i = 0; i < 23; i++) {
      thread.beforeStep(world, 0.01)
      world.writes = writesAt(i)
      thread.afterParts(world, 0.01)
      world.stepCount++
    }
    thread.setForces({ Run: true })
    expect(thread.restart(RUNS)).toBe(true)
    expect(group.snapshot().scansRun).toBe(0)
    expect(thread.snapshot().scansRun).toBe(0)
    expect(thread.perf.scans).toBe(0)
    const again = run(thread, 40)
    expect(again).toEqual(runHere(40).handed)
    expect(again.length).toBeGreaterThan(5)
  })

  it('restarted on another scan time, scans on it', () => {
    const slow = [{ controller: null, source: PROGRAM, periodSec: 0.02 }]
    const { thread } = threaded()
    run(thread, 15)
    expect(thread.restart(slow)).toBe(true)
    const fresh = threaded(slow)
    expect(run(thread, 40)).toEqual(run(fresh.thread, 40))
    expect(thread.snapshot().scanTimes[0]!.periodSec).toBe(0.02)
  })

  it('a run that ended in a fault restarts clean', () => {
    const faulting = [{ controller: null, source: `VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT N : DINT; END_VAR
VAR A : ARRAY[0..3] OF INT; I : INT; END_VAR
N := N + 1;
A[I] := 1;
I := I + 1;
`, periodSec: 0.01 }]
    const first = threaded(faulting)
    expect(() => run(first.thread, 20)).toThrow(PlcThreadFault)
    expect(first.thread.restart(faulting)).toBe(true)
    // the same four scans and the same fault, as a controller built now makes them
    const world = new StubWorld()
    world.stepCount = 1
    first.thread.beforeStep(world, 0.01)
    expect(world.handed.at(-1)).toMatchObject({ N: 1 })
  })

  it('stopped, does not restart', () => {
    const { thread } = threaded()
    thread.stop()
    expect(thread.restart(RUNS)).toBe(false)
  })
})

describe('a program compiled outside the app, on the controller\'s worker', () => {
  const module = (hash = 'a'): PlcRun => ({ controller: null, source: '', module: { hash, wasm: fixtureModule(), given: {}, manifest: readControllerManifest(fixtureManifest(sha256HexOfBytes(fixtureModule()))) }, wired: { inputs: ['Eye'], outputs: ['Run'] } })

  it('reads the parts, drives them, and its watch copy is of the last scan, with its count', () => {
    const { thread } = threaded([module()])
    const world = new StubWorld()
    world.stepCount = 1
    for (let i = 0; i < 6; i++) {
      world.writes = { Eye: i % 2 === 0 }
      thread.beforeStep(world, 0.01)
      expect(world.handed.at(-1)).toMatchObject({ Run: i % 2 === 0 })
      expect(memoryTable(thread.watchPlan().layout, thread.watchBytes())['L1.Count']).toBe(i + 1)
      // the scan count beside a copy is the count the copy was taken at, however soon after the last
      expect(thread.snapshot().scansRun).toBe(i + 1)
      world.stepCount++
    }
    expect(thread.restart([module()])).toBe(true)
    expect(memoryTable(thread.watchPlan().layout, thread.watchBytes())['L1.Count']).toBe(0)
  })

  it('is another program when its module is another', () => {
    expect(samePrograms([module('a')], [module('a')])).toBe(true)
    expect(samePrograms([module('a')], [module('b')])).toBe(false)
    expect(samePrograms([module('a')], [{ controller: null, source: '' }])).toBe(false)
  })

  it('is not kept for another run when its scan does not end', () => {
    const memory = newPlcThreadMemory()
    const group = new PlcGroup([module()])
    const plan = group.watchPlan()!
    let asks = 0
    const never: PlcThreadTransport = { wake: () => void asks++, wait: () => false, stop: () => {} }
    const hung = (): PlcThread => new PlcThread(memory, never, { memory: new SharedArrayBuffer(plan.memory.byteLength), layout: plan.layout, stats: statsOf(group) }, 5)
    const world = new StubWorld()
    const out = hung()
    out.afterParts(world, 0.01) // the scan is out when Stop comes
    expect(out.settle()).toBe(false)
    const before = asks
    expect(out.restart([module()])).toBe(false)
    expect(asks).toBe(before) // and is not asked again, which would be waited for again
    world.stepCount = 1
    expect(() => hung().beforeStep(world, 0.01)).toThrow(/did not answer within 0.005 s/)
    // one whose scan ended is kept
    expect(threaded([module()]).thread.settle()).toBe(true)
  })
})
