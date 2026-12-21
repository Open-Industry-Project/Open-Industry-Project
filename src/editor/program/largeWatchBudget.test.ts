// The budget for a large program's value table: half a million values, which large arrays of structures reach. Its
// cost is in the keys, not the values: listing them is hundreds of milliseconds, so anything done per table or per
// tag holds the main thread. Nothing else notices such work coming back: every program in the other tests publishes a
// few dozen values.
//
// Both gates are ratios taken in one process, so the machine's load divides out. Each was measured to fail with the
// thing it guards switched off.

import { afterEach, describe, expect, it } from 'vitest'
import { PACKAGE_FORMAT, type PartPackage } from '../../core/parts/partPackage'
import { clearPackages, registerPackage } from '../../core/parts/partRegistry'
import { markKeySet } from '../../core/watchKeys'
import { memoryTable } from '../../core/watchTable'
import { LocalPlcLink, type TagValue } from '../../plc'
import { compile } from '../../plc/compile'
import { Aliases, aliasesOfProgram } from '../../plc/link/plcLink'
import { checkWiring, type WiringPart } from '../../plc/wiring'
import { watchKeyOf, type AgentController } from '../agent/toolKit'
import { gateOf } from '../tutorial/projectSteps'
import type { TutorialContext } from '../tutorial/steps'
import { forceKeyOf } from './plcForces'
import { resolveWatch } from './plcWatchList'
import { imageKey, keysByUpper } from './stLang'

const ARRAYS = 200
const FIELDS = ['a', 'b', 'c', 'd', 'e']
const WIRED = 60

/** A table with the keys the program below publishes, built directly: this half needs no compile. */
function table(tick: number): Record<string, TagValue> {
  const out: Record<string, TagValue> = {}
  for (let t = 0; t < ARRAYS; t++) for (let i = 0; i < 512; i++) for (const f of FIELDS) out[`Main.T${t}[${i}].${f}`] = f === 'c' ? i % 2 === 0 : i + tick
  for (let w = 0; w < WIRED; w++) out[`Main.Eye${w}`] = false
  return out
}

const ms = (run: () => void): number => {
  const t = performance.now()
  run()
  return performance.now() - t
}

afterEach(() => clearPackages())

describe("a large program's value table", () => {
  it('is indexed once per program by its readers, not once per send', () => {
    const set = {}
    const read = (tick: number): number => {
      // Building a fresh table varies with GC and can take longer than all the reads together.
      const values = table(tick)
      markKeySet(values, set)
      return ms(() => {
        expect(forceKeyOf('main.eye0', values)).toBe('Main.Eye0')
        expect(resolveWatch('MAIN.T7[3].A', values).value).toBe(3 + tick)
        expect(resolveWatch('Main.T7[3]', values).members).toHaveLength(FIELDS.length)
        expect(keysByUpper(values).get('MAIN.EYE1')).toBe('Main.Eye1')
      })
    }
    const first = read(0)
    let later = 0
    for (let tick = 1; tick <= 20; tick++) later += read(tick)
    expect(later).toBeLessThan(Math.max(first, 50) * 4)
  })

  it('is read once by the wiring check, however many tags are wired', () => {
    const SENSOR: PartPackage = {
      format: PACKAGE_FORMAT,
      id: 't.sensor',
      name: 't.sensor',
      commsParam: 'enableComms',
      params: { enableComms: { type: 'boolean', default: false }, tag: { type: 'tag', dir: 'out', stType: 'BOOL', default: '' } },
      behavior: 'definePart({step(){}})',
      geometry: { kind: 'rig', links: [{ name: 'deck', shape: { kind: 'box', size: [1, 0.1, 1] }, offset: [0, -0.05, 0], conveys: true }], joints: [], bounds: { length: 1, width: 1, top: 0.05, bottom: -0.1 } },
    }
    registerPackage(SENSOR)
    const link = new LocalPlcLink(`TYPE Rec : STRUCT a : DINT; b : DINT; c : BOOL; d : DINT; e : DINT; END_STRUCT; END_TYPE
VAR
${Array.from({ length: ARRAYS }, (_, t) => `  T${t} : ARRAY[0..511] OF Rec;`).join('\n')}
${Array.from({ length: WIRED }, (_, w) => `  Eye${w} : BOOL;`).join('\n')}
END_VAR
Eye0 := Eye1;`)
    expect(Object.keys(link.watch).length).toBeGreaterThan(500_000)
    const parts: WiringPart[] = Array.from({ length: WIRED }, (_, w) => ({ id: `s${w}`, type: 'part', packageId: 't.sensor', params: { enableComms: true, tag: `Eye${w}` } }))
    const oneRead = Math.min(ms(() => void link.watch), ms(() => void link.watch))
    const check = ms(() => expect(checkWiring(parts, link).tags).toHaveLength(WIRED))
    expect(check).toBeLessThan(Math.max(oneRead, 20) * 6)
  })

  it('lists keys only once per key set across readers, updates structure reads per frame, and separates reloaded sets', () => {
    const base: Record<string, TagValue> = {
      'Line.Run': true,
      'Line.Count': 3,
      'Line.Bins[0]': 1,
      'Line.Bins[1]': 2,
      Status: 8,
      Name: 'a',
    }
    const counted = (values: Record<string, TagValue>, set: object, count: { listed: number }): Readonly<Record<string, TagValue>> => {
      const proxy = new Proxy(values, {
        ownKeys(target) {
          count.listed++
          return Reflect.ownKeys(target)
        },
      })
      markKeySet(proxy, set)
      return proxy
    }

    const set = {}
    const count = { listed: 0 }
    for (let send = 0; send < 5; send++) {
      const t = counted({ ...base, Status: send, 'Line.Count': send, 'Line.Bins[1]': send + 2 }, set, count)
      expect(forceKeyOf('status.0', t)).toBe('Status.0')
      expect(forceKeyOf('line.run', t)).toBe('Line.Run')
      expect(forceKeyOf('Nope', t)).toBeNull()
      expect(resolveWatch('STATUS.0', t).value).toBe(send % 2 === 1)
      expect(resolveWatch('Count', t)).toMatchObject({ key: 'Line.Count', value: send })
      expect(resolveWatch('Line.Bins', t)).toMatchObject({
        key: null,
        members: [
          { key: 'Line.Bins[0]', value: 1 },
          { key: 'Line.Bins[1]', value: send + 2 },
        ],
        more: 0,
      })
      expect(keysByUpper(t).get('STATUS')).toBe('Status')
    }
    expect(count.listed).toBe(1)

    // Ambiguous bare name across two instances is rejected; a reloaded key set builds its own index.
    expect(resolveWatch('Count', { 'A.Count': 1, 'B.Count': 2 })).toMatchObject({ key: null, members: [] })
    const reloaded = counted({ 'Line.Go': true }, {}, count)
    expect(keysByUpper(reloaded).get('LINE.GO')).toBe('Line.Go')
    expect(count.listed).toBe(2)
  })

  it('resolves bare names and compact elements without eagerly materializing all program aliases', () => {
    const source = `PROGRAM Sorter
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
VAR Fill : TON; Status : WORD; Big : ARRAY[0..999] OF INT; Few : ARRAY[0..3] OF BOOL; END_VAR
Fill(IN := Eye, PT := T#5s);
Motor := Fill.Q;
Big[700] := 4;
Few[2] := TRUE;
END_PROGRAM
CONFIGURATION C
  TASK T(INTERVAL := T#10ms, PRIORITY := 0);
  PROGRAM Main WITH T : Sorter;
END_CONFIGURATION`
    const program = compile(source)
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const aliases = aliasesOfProgram(program)
    expect(aliases).toBeInstanceOf(Aliases)
    const watch = memoryTable(plan.layout, plan.memory.slice(0))

    // Agent tools
    const controller = { plcWatch: watch, plcAliases: aliases } as unknown as AgentController
    expect(watchKeyOf(controller, 'Main.Eye')).toBe('Main.Eye')
    expect(watchKeyOf(controller, 'eye')).toBe('Main.Eye')
    expect(watchKeyOf(controller, 'MOTOR')).toBe('Main.Motor')
    expect(watchKeyOf(controller, 'fill.pt')).toBe('Main.Fill.PT')
    expect(watchKeyOf(controller, 'Big[700]')).toBe('Main.Big[700]')
    expect(watchKeyOf(controller, 'few[2]')).toBe('Main.Few[2]')
    expect(watchKeyOf(controller, 'Nothing')).toBe('Nothing')

    // Forcing tags
    expect(forceKeyOf('Eye', watch, aliases)).toBe('Main.Eye')
    expect(forceKeyOf('eYE', watch, aliases)).toBe('Main.Eye')
    expect(forceKeyOf('main.big[700]', watch, aliases)).toBe('Main.Big[700]')
    expect(forceKeyOf('Main.Status.3', watch, aliases)).toBe('Main.Status.3')
    expect(forceKeyOf('%IX0.0', watch, aliases)).toBeNull()
    expect(forceKeyOf('Main.Fill.PT', watch, aliases)).toBeNull()
    expect(forceKeyOf('Big[700]', watch)).toBeNull()
    expect(forceKeyOf('Big[700]', watch, aliases)).toBe('Main.Big[700]')
    expect(forceKeyOf('biG[700]', watch, aliases)).toBe('Main.Big[700]')
    expect(forceKeyOf('Big[1000]', watch, aliases)).toBeNull()
    expect(forceKeyOf('Status.3', watch, aliases)).toBe('Main.Status.3')
    expect(forceKeyOf('FEW[2]', watch, aliases)).toBe('Main.Few[2]')

    // Program text inline values (exact spelling only, no bare aliases)
    expect(imageKey(watch, 'MAIN.EYE')).toBe('Main.Eye')
    expect(imageKey(watch, 'main.fill.pt')).toBe('Main.Fill.PT')
    expect(imageKey(watch, 'Eye')).toBeNull()
    expect(imageKey(watch, 'Fill.PT')).toBeNull()

    // Lesson step tagValue condition
    const ctx = { state: { running: true }, controller: { placing: null, plcWatch: watch, plcAliases: aliases } } as unknown as TutorialContext
    const reads = (tag: string): boolean => !/no variable named/.test(gateOf({ when: 'tagValue', tag, equals: 0 }).waiting!(ctx) ?? '')
    expect(['eye', 'MOTOR', 'Main.Eye', 'fill.pt', 'Big[700]', 'few[2]'].map(reads)).toEqual([true, true, true, true, true, true])
    expect(reads('Nothing')).toBe(false)

    expect((aliases as Aliases).built).toBe(false)

    // Stopped lookup (for release_forces) falls back to declared alias name.
    const stopped = { plcWatch: null, plcAliases: aliases } as unknown as AgentController
    expect(watchKeyOf(stopped, 'Eye')).toBe('Main.Eye')
    expect(watchKeyOf(stopped, 'eye')).toBe('eye')
  })
})
