import { readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage, withProjectPackages } from '../../core/parts/partRegistry'
import { createSdkPart } from '../../core/scene/scene'
import { memoryTable, watchKind, WATCH_KIND } from '../../core/watchTable'
import { resolveWatchKey } from '../../core/watchKeys'
import { compile } from '../../plc/compile'
import { LocalPlcLink, type TagValue } from '../../plc'
import type { WiredBindings } from '../../plc/link/plcLink'
import { buildPackage } from '../../sim/buildPackage'
import { networkArrays } from '../../sim/fixtures/networkArrays'
import { PlcGroup, type PlcRun } from '../../sim/plcGroup'
import { shippedBehavior } from '../../sim/shippedParts.node'
import { programOutOfDate } from '../program/programReload'
import { DEFAULT_EXTERNAL_PLC } from '../store/storePrefs'
import { applyProgram, attachProgram, forcePlcValue, keptForces, ProgramState, programWatch, rebindProgram, releasePlcForces, runProgram, togglePlcBit, writePlcValue, type PlcWriteDeps, type ProgramDeps } from './program'

// The controller's side of forcing (controller/program.ts): what a write to a forced variable does, and which forces
// a reloaded program keeps. The hold itself is LocalPlcLink's (plc.test.ts); the path to the worker is e2e/verify-plc-force.mjs.

/** A stand-in for the sim client: the force table it holds, and the one-time writes it was asked for. */
function deps(watch: Record<string, TagValue>): PlcWriteDeps & { writes: string[]; told: number[]; sent: TagValue[] } {
  const p = new ProgramState()
  const told = [0]
  const sent: TagValue[] = []
  p.forceWatchers.add(() => told[0]!++)
  const sim = {
    forces: {} as Readonly<Record<string, number | boolean | string>>,
    plcState: null,
    setForces(f: Readonly<Record<string, number | boolean | string>>) {
      this.forces = { ...f }
    },
    forceTag(name: string, value: TagValue) {
      sent.push(value)
      writes.push(`${name}=${String(value)}`)
    },
  }
  const writes: string[] = []
  return { ec: { plcProgramWatch: watch, sim } as unknown as PlcWriteDeps['ec'], p, writes, told, sent }
}

function table(source: string) {
  const plan = compile(source).watchPlan!()!
  return memoryTable(plan.layout, plan.memory.slice(0))
}

describe('forcing, controller side', () => {
  it('a write to an unforced variable is one write; to a forced one, it changes the held value', () => {
    const d = deps({ Run: false, Speed: 1.5 })
    expect(writePlcValue(d, 'Speed', '2')).toBeNull()
    expect(d.writes).toEqual(['Speed=2'])
    expect(forcePlcValue(d, 'Speed')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Speed: 1.5 })
    expect(writePlcValue(d, 'Speed', '0.8')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Speed: 0.8 })
    expect(d.writes).toEqual(['Speed=2'])
    expect(d.told[0]).toBe(2)
  })

  it('one bit of a forced word changes that bit in the held word, which a one-time write could not', () => {
    const d = deps({ Status: 0b0101 })
    expect(forcePlcValue(d, 'Status')).toBeNull()
    expect(togglePlcBit(d, 'Status.1')).toBe(true)
    expect(d.ec.sim.forces).toEqual({ Status: 0b0111 })
    expect(writePlcValue(d, 'Status.0', '0')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Status: 0b0110 })
    expect(d.writes).toEqual([])
  })

  it('a text is written and held as typed, and a number typed into one is its digits', () => {
    const d = deps({ Label: 'A-100', Count: 3 })
    expect(writePlcValue(d, 'Label', ' B 200 ')).toBeNull()
    expect(writePlcValue(d, 'Label', '42')).toBeNull()
    expect(d.writes).toEqual(['Label= B 200 ', 'Label=42'])
    expect(forcePlcValue(d, 'Label')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Label: 'A-100' })
    expect(forcePlcValue(d, 'Label', 'held')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Label: 'held' })
    // a number still refuses what is not one
    expect(writePlcValue(d, 'Count', 'many')).toBe("'many' is not a number")
    // a reloaded program keeps a held text only where the variable is still a text
    expect(keptForces({ Label: 'held' }, { Label: '' })).toEqual({ Label: 'held' })
    expect(keptForces({ Label: 'held' }, { Label: 0 })).toEqual({})
  })

  it('release takes one force, or every one', () => {
    const d = deps({ A: true, B: 3 })
    forcePlcValue(d, 'A')
    forcePlcValue(d, 'B')
    releasePlcForces(d, 'A')
    expect(d.ec.sim.forces).toEqual({ B: 3 })
    releasePlcForces(d)
    expect(d.ec.sim.forces).toEqual({})
  })

  it('a reloaded program keeps the forces it has a value of the same kind for, and drops the rest', () => {
    const forces = { Run: true, Speed: 0.5, Gone: true, Status: 3 }
    // Run is still a BOOL, Speed is now a BOOL, Gone was removed, Status is the same word
    expect(keptForces(forces, { Run: false, Speed: false, Status: 0 })).toEqual({ Run: true, Status: 3 })
    // nothing to drop: the same object, so the caller sends nothing
    expect(keptForces(forces, { Run: false, Speed: 1, Gone: false, Status: 0 })).toBe(forces)
  })
})

describe('64-bit values, controller side', () => {
  const high = '18446744073709551615'
  const low = '-9223372036854775808'
  const odd = '9007199254740993'

  it('sends checked decimal digits and preserves typed BOOL, DINT and STRING values', () => {
    const watch = table(`VAR Code : STRING := '9007199254740993'; Mask : LWORD; SignedValue : LINT;
      Count : DINT; Active : BOOL; Bank : ARRAY[0..9999] OF ULINT; END_VAR`)
    const d = deps(watch)
    d.ec.sim.plcState = { watch } as NonNullable<typeof d.ec.sim.plcState>
    for (const [key, text] of [
      ['SignedValue', low], ['Mask', '16#FFFF_FFFF_FFFF_FFFF'], ['Bank[9999]', odd],
      ['Active', 'on'], ['Count', '-17'], ['Code', ' 0000000000000001 '],
    ] as const) expect(writePlcValue(d, key, text), key).toBeNull()
    expect(d.sent).toEqual([low, high, odd, true, -17, ' 0000000000000001 '])
    expect(d.ec.sim.plcState.watch['Bank[9999]']).toBe(odd)
    expect(d.ec.sim.plcState.watch.Code).toBe(' 0000000000000001 ')
    expect(watchKind(d.ec.sim.plcState.watch, 'Code')).toBe(WATCH_KIND.STRING)
    for (const [name, value] of [
      ['Mask', '-1'], ['Bank[9999]', '18446744073709551616'], ['SignedValue', '9223372036854775808'],
      ['SignedValue', '-9223372036854775809'], ['Mask', '2#102'], ['Mask', '1.1'], ['Mask', '1e8'],
    ] as const) expect(writePlcValue(d, name, value)).toContain(name)
    expect(d.sent).toHaveLength(6)
    expect(forcePlcValue(d, 'Bank[9999]')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ 'Bank[9999]': odd })
  })

  it('edits bit 63 of held signed and unsigned wide words, even before a scan', () => {
    const d = deps(table('VAR SignedValue : LINT; Mask : LWORD; Bank : ARRAY[0..9999] OF ULINT; END_VAR'))
    expect(forcePlcValue(d, 'SignedValue', '0')).toBeNull()
    expect(forcePlcValue(d, 'Mask', high)).toBeNull()
    expect(forcePlcValue(d, 'Bank[9999]', high)).toBeNull()
    expect(togglePlcBit(d, 'SignedValue.63')).toBe(true)
    expect(togglePlcBit(d, 'Mask.63')).toBe(true)
    expect(writePlcValue(d, 'Bank[9999].0', 'off')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ SignedValue: low, Mask: '9223372036854775807', 'Bank[9999]': '18446744073709551614' })
    expect(togglePlcBit(d, 'SignedValue.63')).toBe(true)
    expect(togglePlcBit(d, 'Mask.63')).toBe(true)
    expect(togglePlcBit(d, 'Bank[9999].64')).toBe(false)
    expect(d.ec.sim.forces).toEqual({ SignedValue: 0, Mask: high, 'Bank[9999]': '18446744073709551614' })
    expect(d.sent).toEqual([])
  })

  it('rejects selectors past the word width and a STRING of digits before shifting', () => {
    const d = deps(table(`VAR Code : STRING := '9007199254740993'; Flag : BYTE; Bits : WORD;
      Count : DINT; Mask : LWORD; END_VAR`))
    for (const name of ['Code.0', 'Flag.8', 'Bits.16', 'Count.32', 'Mask.64', 'Mask.999999999999', 'Mask.' + '9'.repeat(400)]) {
      expect(togglePlcBit(d, name), name).toBe(false)
      expect(writePlcValue(d, name, 'on'), name).not.toBeNull()
      expect(forcePlcValue(d, name, 'on'), name).not.toBeNull()
    }
    expect(d.sent).toEqual([])
    expect(d.ec.sim.forces).toEqual({})
  })

  it('retains large forces across a fresh watch without treating a STRING of digits as an integer', () => {
    const source = `VAR Mask : ULINT; Code : STRING := '9007199254740993'; END_VAR`
    const d = deps(table(source))
    expect(forcePlcValue(d, 'Mask', high)).toBeNull()
    expect(forcePlcValue(d, 'Code')).toBeNull()
    const forces = d.ec.sim.forces
    expect(forces).toEqual({ Mask: high, Code: odd })
    expect(keptForces(forces, table(source))).toBe(forces)
    expect(keptForces(forces, table('VAR Mask : STRING; Code : ULINT; END_VAR'))).toEqual({})
    expect(keptForces(forces, table('VAR Mask : LINT; Code : STRING; END_VAR'))).toEqual({ Code: odd })
  })

  it('uses the attachment types for compact elements, sole instance aliases and plain JSON frames', () => {
    const p = new ProgramState()
    const sim = { forces: { 'Station.Bank[9999]': high }, setDrivenTags() {}, runProgram() {} }
    const ec = { store: { getState: () => ({ scene: { parts: [] } }) }, sim, publishToUaServer() {} }
    runProgram(p, ec as unknown as ProgramDeps, `PROGRAM Panel
      VAR Bank : ARRAY[0..9999] OF ULINT; Mask : LINT; END_VAR END_PROGRAM
      CONFIGURATION C TASK T(INTERVAL := T#10ms, PRIORITY := 1);
      PROGRAM Station WITH T : Panel; END_CONFIGURATION`)
    const watch = programWatch(p)!
    const key = resolveWatchKey(watch, 'bank[9999]')!
    expect(key).toBe('Station.Bank[9999]')
    expect(watchKind(watch, key)).toBe(WATCH_KIND.U64)
    const d = deps(watch)
    expect(writePlcValue(d, key, high)).toBeNull()
    expect(d.sent).toEqual([high])
    const frame = programWatch(p, { 'Station.Mask': 0 })!
    expect(watchKind(frame, 'Station.Mask')).toBe(WATCH_KIND.I64)
    const json = deps(frame)
    expect(writePlcValue(json, 'Station.Mask', low)).toBeNull()
    expect(json.sent).toEqual([low])
  })

  it('refuses a rounded number without a declared wide kind', () => {
    const d = deps({ Total: 5 })
    expect(writePlcValue(d, 'Total', '9007199254740991')).toBeNull()
    expect(writePlcValue(d, 'Total', '9007199254740993')).toMatch(/past 2\^53/)
    expect(writePlcValue(d, 'Total', '16#FFFF_FFFF_FFFF_FFFF')).toMatch(/past 2\^53/)
    // a number written with an exponent is a real's, and goes as the nearest number it is
    expect(writePlcValue(d, 'Total', '1e20')).toBeNull()
    expect(d.writes).toEqual(['Total=9007199254740991', 'Total=100000000000000000000'])
  })

  it('a variable past 2^53 reads as its digits: it takes a number, and is not held as it stands', () => {
    const d = deps({ Total: '9223372036854775807' } as unknown as Record<string, number | boolean>)
    expect(writePlcValue(d, 'Total', '12')).toBeNull()
    expect(d.writes).toEqual(['Total=12'])
    expect(forcePlcValue(d, 'Total')).toMatch(/past 2\^53/)
    expect(forcePlcValue(d, 'Total', '7')).toBeNull()
    expect(d.ec.sim.forces).toEqual({ Total: 7 })
    // the force outlives a reload while the variable is still a number's
    expect(keptForces({ Total: 7 }, { Total: '9223372036854775807' })).toEqual({ Total: 7 })
  })

  it('reads and changes a bit past 31 of a 64-bit word', () => {
    const d = deps({ Mask: 2 ** 40 + 1 })
    expect(forcePlcValue(d, 'Mask')).toBeNull()
    // bit 40 is set, bit 8 (40 modulo 32) is not: toggling 40 clears it
    expect(togglePlcBit(d, 'Mask.40')).toBe(true)
    expect(d.ec.sim.forces).toEqual({ Mask: 1 })
    expect(togglePlcBit(d, 'Mask.35')).toBe(true)
    expect(d.ec.sim.forces).toEqual({ Mask: 2 ** 35 + 1 })
    // bit 63 would take the held word past what a force carries: the force stays as it is
    expect(togglePlcBit(d, 'Mask.63')).toBe(true)
    expect(d.ec.sim.forces).toEqual({ Mask: 2 ** 35 + 1 })
  })

  it("writes and forces a function block's values, but for an input that is only an edge's previous value", () => {
    const program = compile('VAR Fill : TON; Bits : WORD; Zones : ARRAY[1..2] OF TON; Edge : R_TRIG; Parts : CTU; END_VAR\nFill(IN := TRUE, PT := T#5s); Zones[2](IN := TRUE, PT := T#2s); Edge(CLK := FALSE); Parts(CU := FALSE);')
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const table = memoryTable(plan.layout, plan.memory.slice(0))
    const d = deps(table as Record<string, number | boolean>)
    for (const key of ['Edge.CLK', 'Parts.CU']) {
      expect(writePlcValue(d, key, '1'), key).toMatch(/can be forced but not written once/)
      expect(togglePlcBit(d, key), key).toBe(false)
    }
    for (const key of ['Fill.ET.0', 'Parts.PV.1']) {
      expect(writePlcValue(d, key, '1'), key).toMatch(/no bits/)
      expect(togglePlcBit(d, key), key).toBe(false)
    }
    expect([d.writes, d.ec.sim.forces]).toEqual([[], {}])
    for (const [key, v] of [['Fill.PT', '70'], ['Zones[2].PT', '1'], ['Parts.CV', '9'], ['Parts.CV.3', '1']] as const) expect(writePlcValue(d, key, v), key).toBeNull()
    expect([togglePlcBit(d, 'Fill.IN'), togglePlcBit(d, 'Fill.Q')]).toEqual([true, true])
    expect(d.writes).toEqual(['Fill.PT=70', 'Zones[2].PT=1', 'Parts.CV=9', 'Parts.CV.3=true', 'Fill.IN=false', 'Fill.Q=true'])
    d.writes.length = 0
    for (const key of ['Fill.ET.0', 'Fill.PT.1', 'Zones[2].PT.0']) expect(forcePlcValue(d, key, '1'), key).toMatch(/no bits/)
    expect(forcePlcValue(d, 'Bits.3', '1')).toBeNull()
    releasePlcForces(d)
    expect([forcePlcValue(d, 'Fill.PT'), forcePlcValue(d, 'Fill.Q', '1'), forcePlcValue(d, 'Zones[2].IN')]).toEqual([null, null, null])
    expect(d.ec.sim.forces).toEqual({ 'Fill.PT': 5000, 'Fill.Q': true, 'Zones[2].IN': true })
    // a write to a forced one changes what it is held at; the table shows Q as it was, and the toggle goes by the force
    expect(writePlcValue(d, 'Fill.PT', '70')).toBeNull()
    expect(togglePlcBit(d, 'Fill.Q')).toBe(true)
    expect(d.ec.sim.forces).toEqual({ 'Fill.PT': 70, 'Fill.Q': false, 'Zones[2].IN': true })
    expect(d.writes).toEqual([])
    expect(writePlcValue(d, 'Bits', '3')).toBeNull()
    expect(forcePlcValue(d, 'Nope')).toMatch(/not a value/)
  })
})

describe('online program change, controller side', () => {
  const source = 'PROGRAM Main VAR_OUTPUT Count : DINT; END_VAR Count := Count + 1; END_PROGRAM'

  function fixture() {
    const p = new ProgramState()
    const doc = { stProgram: source, stScanMs: 20, controller: null, externalPlc: DEFAULT_EXTERNAL_PLC, focusedPartId: null, scene: { parts: [] } }
    let live: LocalPlcLink
    const ec = {
      store: { getState: () => doc },
      sim: {
        forces: {},
        setDrivenTags() {},
        runProgram(runs: { source: string }[]) { live = new LocalPlcLink(runs[0]!.source) },
        async applyProgram(nextSource: string) {
          const next = live.prepareChange(nextSource)?.()
          if (!next) return false
          live = next
          return true
        },
      },
      publishToUaServer() {},
    } as unknown as ProgramDeps
    attachProgram(p, ec)
    expect(p.status.error).toBeNull()
    return { p, ec, doc, scan: () => live.step({}, 0.02).Count }
  }

  it('keeps the old program on refusal, applies a code edit and still restarts on explicit reload', async () => {
    const { p, ec, doc, scan } = fixture()
    expect(scan()).toBe(1)
    doc.stProgram = source.replace('DINT', 'UDINT')
    expect(await applyProgram(p, ec)).toBe(false)
    expect(p.runningSource).toBe(source)
    expect(programOutOfDate(p.attached, doc)).toBe(true)
    expect(scan()).toBe(2)
    doc.stProgram = source.replace('+ 1', '+ 12')
    expect(await applyProgram(p, ec)).toBe(true)
    expect(p.runningSource).toBe(doc.stProgram)
    expect(programOutOfDate(p.attached, doc)).toBe(false)
    expect(scan()).toBe(14)
    attachProgram(p, ec)
    expect(scan()).toBe(12)
  })

  it('ignores a delayed acknowledgement after another attach and refuses a changed task interval', async () => {
    const { p, ec, doc } = fixture()
    doc.stScanMs = 10
    expect(await applyProgram(p, ec)).toBe(false)
    doc.stScanMs = 20
    doc.stProgram = source.replace('+ 1', '+ 2')
    const applied = applyProgram(p, ec)
    doc.stProgram = source.replace('+ 1', '+ 3')
    attachProgram(p, ec)
    expect(await applied).toBeNull()
    expect(p.runningSource).toBe(doc.stProgram)
  })
})

describe('device PLC documents, controller side', () => {
  it('attaches device documents with no line source and addresses private Watch values on the selected PLC', () => {
    const p = new ProgramState()
    const devices = ['West', 'East'].map(name => ({
      name, scanMs: 20,
      tasks: [{ name: 'Cycle', intervalMs: 20, priority: 1 }],
      programs: [{ name: 'Main', type: 'Station', task: 'Cycle' }],
      source: `VAR_GLOBAL Rate : DINT := 1; END_VAR
PROGRAM Station
VAR_EXTERNAL Rate : DINT; END_VAR
VAR_INPUT Go : BOOL; END_VAR
VAR_OUTPUT Count : DINT; END_VAR
IF Go THEN Count := Count + Rate; END_IF;
END_PROGRAM`,
    }))
    const doc = {
      stProgram: '', stScanMs: 10, controller: { programs: [], tasks: [], devices },
      scene: { parts: [] }, focusedPartId: null, externalPlc: DEFAULT_EXTERNAL_PLC,
    }
    let group: PlcGroup
    const ec = {
      store: { getState: () => doc },
      get plcProgramWatch() { return p.seedWatch },
      sim: {
        forces: {} as Readonly<Record<string, TagValue>>,
        setDrivenTags() {},
        runProgram(runs: PlcRun[]) { group = new PlcGroup(runs) },
        forceTag(name: string, value: TagValue) { group.force(name, value) },
        setForces(forces: Readonly<Record<string, TagValue>>) {
          this.forces = forces
          group.setForces(forces)
        },
      },
      publishToUaServer() {},
    }
    attachProgram(p, ec as unknown as ProgramDeps)
    expect(p.status.error).toBeNull()
    expect(p.ownDriven).toEqual(['West::Main.Count', 'East::Main.Count'])
    const writeDeps = { p, ec: ec as unknown as PlcWriteDeps['ec'] }
    expect(writePlcValue(writeDeps, 'East::Rate', '8')).toBeNull()
    expect(forcePlcValue(writeDeps, 'East::Main.Go', '1')).toBeNull()
    expect(forcePlcValue(writeDeps, 'West::Main.Go', '1')).toBeNull()
    expect(writePlcValue(writeDeps, 'Main.Go', '1')).toMatch(/not a value/)
    group!.interleave({ stepCount: 1, behaviorTagWrites: () => ({}), setBehaviorInputTags() {} }, 0.02)
    expect(group!.snapshot().watch).toMatchObject({ 'East::Main.Count': 8, 'West::Main.Count': 1 })
  })
})

describe('live rebinding, controller side', () => {
  it('updates the worker and ownership for an array-only program when a button is rewired', () => {
    const declared = new LocalPlcLink('VAR Eyes, Lamps : ARRAY[0..9999] OF BOOL; END_VAR Lamps[9999] := Eyes[0];')
    expect(declared.bindable).toHaveLength(0)
    const p = new ProgramState()
    p.plcAttached = true
    p.runs = [{ controller: null, declared, wired: { inputs: [], outputs: [] } }]
    const rebind = vi.fn(), driven = vi.fn()
    const sim = { rebindProgram: rebind, setDrivenTags: driven } as unknown as ProgramDeps['sim']
    const pkg = buildPackage(JSON.parse(readFileSync('examples/parts/push-button/rig.json', 'utf8')), shippedBehavior('push-button'))
    const button = createSdkPart(pkg, 'button', [0, 0, 0])
    button.params = { ...button.params, tag: 'Eyes[0]', lampSource: 'tag', lampTag: 'Lamps[9999]' }
    registerPackage(pkg)
    try {
      rebindProgram(p, sim, [button])
      rebindProgram(p, sim, [button])
      expect(rebind).toHaveBeenCalledExactlyOnceWith({ inputs: ['Eyes[0]'], outputs: ['Lamps[9999]'] }, undefined)
      expect(driven).toHaveBeenCalledExactlyOnceWith(['Lamps[9999]'])
      expect(p.ownDriven).toEqual(['Lamps[9999]'])
      rebindProgram(p, sim, [])
      expect(rebind).toHaveBeenLastCalledWith({ inputs: [], outputs: [] }, undefined)
      expect(p.ownDriven).toEqual([])
    } finally { clearPackages() }
  })

  it('keeps peer array cells and machine settings across no-op edits and real part wiring changes', () => {
    const doc = { ...networkArrays(), focusedPartId: null, externalPlc: DEFAULT_EXTERNAL_PLC }
    const state = new ProgramState()
    let group: PlcGroup
    const rebind = vi.fn((wired: WiredBindings, controller?: string) => group.rebind(wired, controller))
    const sim = {
      forces: {}, rebindProgram: rebind, setDrivenTags: vi.fn(),
      runProgram(runs: PlcRun[]) { group = new PlcGroup(runs) },
    }
    const ec = { sim, store: { getState: () => doc }, publishToUaServer() {} } as unknown as ProgramDeps
    attachProgram(state, ec)
    expect(state.status.error).toBeNull()
    const port = { stepCount: 0, behaviorTagWrites: () => ({}), setBehaviorInputTags() {} }
    const scan = () => {
      port.stepCount++
      group.interleave(port, 0.01)
      return group.snapshot({ watch: false }).outputs
    }
    const before = state.ownDriven
    expect(before).toContain('West.Tx[65536]')
    expect(scan()).toMatchObject({ 'West.Result': 3, 'East.Result': 7 })
    rebindProgram(state, ec.sim, doc.scene.parts)
    expect(rebind).not.toHaveBeenCalled()
    const pkg: PartPackage = {
      format: PACKAGE_FORMAT, name: 'Probe', id: 'test.probe',
      geometry: { kind: 'rig', links: [], joints: [] },
      params: {
        sample: { type: 'tag', dir: 'out', stType: 'DINT', default: 'West.Rx[0]' },
        command: { type: 'tag', dir: 'in', stType: 'DINT', default: 'West.Tx[0]' },
      },
      behavior: 'definePart({ react() {} })',
    }
    withProjectPackages({ packages: [pkg] }, () => {
      const parts = [...doc.scene.parts, createSdkPart(pkg, 'probe', [0, 0, 0])]
      rebindProgram(state, ec.sim, parts)
      rebindProgram(state, ec.sim, parts)
      expect(rebind).toHaveBeenCalledExactlyOnceWith({
        inputs: ['West.Rx[0]'], outputs: ['West.Tx[0]'],
        network: { inputs: ['West.Rx[-1]'], outputs: ['West.Tx[65536]'] },
        parameters: { 'West.Rx[65536]': 3 },
      }, '$machine/West')
      expect(state.ownDriven).toEqual(expect.arrayContaining([...before, 'West.Tx[0]']))
      expect(scan()).toMatchObject({ 'West.Result': 10, 'East.Result': 10 })
      rebindProgram(state, ec.sim, doc.scene.parts)
      expect(state.ownDriven).toEqual(before)
      expect(scan()).toMatchObject({ 'West.Result': 13, 'East.Result': 17 })
    })
  })
})
