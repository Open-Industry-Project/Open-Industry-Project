import { describe, expect, it } from 'vitest'
import { resolveWatchKey } from '../core/watchKeys'
import { emptyScene } from '../core/scene/scene'
import { memoryTable, WATCH_KIND, watchGiven, watchHoldsBits, watchKeysOf, watchKind, watchReadOnly } from '../core/watchTable'
import { LocalPlcLink, watchAliasesOf } from '../plc/link/plcLink'
import { linked } from './fixtures/linkedWorld'
import { nativePorts, nativeWatchPlan } from './nativePlcPlan'
import { PlcGroup, type PlcRun } from './plcGroup'
import { threaded } from './plcThreadFixture'

function station(name: string, controller: string | null): PlcRun {
  return {
    controller, instances: [name], source: `PROGRAM Panel
      VAR Bank : ARRAY[0..9999] OF ULINT; Reading : LREAL; Counter : DINT; END_VAR
      Counter := Counter + 1;
      END_PROGRAM
      CONFIGURATION C RESOURCE R ON PLC
        TASK T(INTERVAL := T#10ms, PRIORITY := 1);
        PROGRAM ${name} WITH T : Panel;
      END_RESOURCE END_CONFIGURATION`,
  }
}

const high = '18446744073709551615'
const second = '9007199254740993'

describe('script-worker PLC watch frames', () => {
  it.each([false, true])('uses the linked layout and keeps indexed cells independent (reversed %s)', reverse => {
    const runs = [station('A', null), station('B', 'Cell2')]
    if (reverse) runs.reverse()
    const links = runs.map(r => new LocalPlcLink(r.source))
    const group = new PlcGroup(runs, { links })
    const frame = group.frameWatch()!
    const native = nativeWatchPlan(runs, nativePorts(links))!
    expect(frame.layout).toEqual(native.layout)
    expect(group.frameWatch() === frame).toBe(true)
    expect(group.watchPlan()).toBeNull()
    const live = group.watchValues()
    group.write({ 'Bank[9999]': high, 'B.Bank[9999]': second, 'A.Reading': -0 })
    const bytes = frame.bytes()
    expect(bytes.byteLength).toBe(native.size)
    const watch = memoryTable(frame.layout, structuredClone(bytes, { transfer: [bytes] }))
    expect(bytes.byteLength).toBe(0)
    expect(watchKeysOf(watch)).not.toContain('B.Bank[9999]')
    for (const table of [live, watch]) {
      expect(watchKind(table, 'B.Bank[9999]')).toBe(WATCH_KIND.U64)
      expect(table['A.Bank[9999]']).toBe(high)
      expect(table['B.Bank[9999]']).toBe(second)
      expect(table['A.Reading']).toBe(-0)
      expect(resolveWatchKey(table, 'bank[9999]', watchAliasesOf(group.watchAliases))).toBe('A.Bank[9999]')
    }
    group.force('B.Bank[9999].63', true)
    const next = memoryTable(frame.layout, frame.bytes())
    expect(group.watchValues() === live).toBe(true)
    expect(next['B.Bank[9999]']).toBe('9232379236109516801')
    expect(live['B.Bank[9999]']).toBe(next['B.Bank[9999]'])
    expect(watch['B.Bank[9999]']).toBe(second)
    expect(group.snapshot({ watch: false }).watch).toBeUndefined()
    expect(group.restart(runs)).toBe(true)
    expect(memoryTable(frame.layout, frame.bytes())['B.Bank[9999]']).toBe(0)
  })

  it('keeps small named groups on object frames and indexes a sole named controller with a bank', () => {
    const tiny = new PlcGroup(['One', 'Two'].map(controller => ({ controller, source: 'VAR n : INT := 7; END_VAR' })))
    expect(tiny.frameWatch()).toBeNull()
    expect(tiny.snapshot().watch.n).toBe(7)
    const remote = new PlcGroup([station('B', 'Cell2')])
    remote.write({ 'B.Bank[9999]': high })
    const frame = remote.frameWatch()!
    expect(memoryTable(frame.layout, frame.bytes())['B.Bank[9999]']).toBe(high)
  })

  it('keeps write rules for small timer and counter pins on both hosts', () => {
    const source = 'VAR WaitForBox : TON; Parts : CTU; END_VAR'
    const runs = [{ controller: 'Peer', source }]
    const links = [new LocalPlcLink(source)]
    const group = new PlcGroup(runs, { links })
    const plan = nativeWatchPlan(runs, nativePorts(links))
    expect(plan).toBeDefined()
    const frame = group.frameWatch()!
    expect(frame.layout).toEqual(plan!.layout)
    expect(nativePorts(links, false)).not.toHaveProperty('watchSize')
    for (const watch of [group.watchValues(), memoryTable(frame.layout, frame.bytes()),
      memoryTable(plan!.layout, links[0]!.watchPlan()!.memory)]) {
      expect(watchGiven(watch, 'WaitForBox.PT')).toBe('kept')
      expect(watchHoldsBits(watch, 'WaitForBox.PT')).toBe(false)
      expect(watchGiven(watch, 'Parts.CU')).toBe('edge')
      expect(watchReadOnly(watch, 'Parts.CV')).toBe(true)
      expect(watchKeysOf(watch)).not.toContain('Parts.CU')
    }
  })

  it('retains the unlisted cells of arrays inside a function block on either host', () => {
    const source = `FUNCTION_BLOCK Device
      VAR Samples : ARRAY[0..299] OF DINT; END_VAR
      Samples[299] := Samples[299] + 2;
      END_FUNCTION_BLOCK
      VAR Holder : Device; END_VAR Holder();`
    const runs = [{ controller: 'Peer', source }]
    const links = [new LocalPlcLink(source)]
    const group = new PlcGroup(runs, { links })
    const frame = group.frameWatch()!
    expect(frame.layout).toEqual(nativeWatchPlan(runs, nativePorts(links))!.layout)
    group.beforeStep({ stepCount: 1, behaviorTagWrites: () => ({}), setBehaviorInputTags() {} }, 0.01)
    const watch = memoryTable(frame.layout, frame.bytes())
    expect(watch['Holder.Samples[299]']).toBe(2)
    expect(watchKind(watch, 'Holder.Samples[299]')).toBe(WATCH_KIND.I32)
  })

  it('publishes block pins and their write rules from the running Wasm controller', async () => {
    const source = `VAR Gate : TON; Parts : CTU; END_VAR
      Gate(IN := TRUE, PT := T#1h);
      Parts(CU := TRUE, R := FALSE, PV := 5);`
    const run = await linked(emptyScene(), [{ type: 'runProgram', runs: [{ controller: null, source }],
      nativePorts: nativePorts([new LocalPlcLink(source)]) }])
    const first = (await run.step(3, 1)).plc!
    const watch = memoryTable(first.watchLayout!, first.watchBytes!)
    expect(watch['Gate.PT']).toBe(3600000)
    expect(watch['Parts.CV']).toBe(1)
    expect(watchGiven(watch, 'Gate.PT')).toBe('kept')
    expect(watchGiven(watch, 'Parts.CU')).toBe('edge')
    await run.session.command({ type: 'writePlcVars', values: { 'Gate.PT': 20 } })
    const next = (await run.step(20, 2)).plc!
    expect(next.watchLayout).toBeUndefined()
    expect(memoryTable(first.watchLayout!, next.watchBytes!)['Gate.PT']).toBe(3600000)
    expect(run.transfers).toBe(0)
  })

  it('uses the same exact cells on the default controller and its shared PLC thread', () => {
    const run = station('A', null)
    const local = new PlcGroup([run])
    const { thread } = threaded([run])
    const frame = local.frameWatch()!
    expect(frame.layout).toBe(local.watchPlan()!.layout)
    expect(thread.watchPlan().layout).toEqual(frame.layout)
    const port = { stepCount: 1, behaviorTagWrites: () => ({}), setBehaviorInputTags() {} }
    for (const plc of [local, thread]) {
      plc.setForces({ 'Bank[9999]': high })
      plc.beforeStep(port, 0.01)
    }
    const watch = memoryTable(frame.layout, frame.bytes())
    const shared = memoryTable(thread.watchPlan().layout, thread.watchBytes())
    for (const table of [watch, shared]) {
      expect(table['A.Bank[9999]']).toBe(high)
      expect(table['A.Counter']).toBe(1)
    }
  })
})
