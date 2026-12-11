// The four readers of a name someone wrote (the agent's tools, forcing a part's tag, the program text's values, a
// lesson step's tag) all find its key through core/watchKeys.ts resolveWatchKey. Each is pinned here against one
// running program with a real on-demand alias table, where each differs on purpose and where none may build every
// alias of the program.
import { describe, expect, it } from 'vitest'
import { memoryTable } from '../../core/watchTable'
import { compile } from '../../plc/compile'
import { Aliases, aliasesOfProgram } from '../../plc/link/plcLink'
import { watchKeyOf, type AgentController } from '../agent/toolKit'
import { gateOf } from '../tutorial/projectSteps'
import type { TutorialContext } from '../tutorial/steps'
import { forceKeyOf } from './plcForces'
import { imageKey } from './stLang'

const SOURCE = `PROGRAM Sorter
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

function running(): { watch: ReturnType<typeof memoryTable>; aliases: Aliases } {
  const program = compile(SOURCE)
  program.scan(0.1)
  const plan = program.watchPlan!()!
  const aliases = aliasesOfProgram(program)
  expect(aliases).toBeInstanceOf(Aliases)
  return { watch: memoryTable(plan.layout, plan.memory.slice(0)), aliases: aliases as Aliases }
}

describe('readers of a written name find its key one way', () => {
  it('the agent tools: any case, bare names, and a block input without its instance', () => {
    const { watch, aliases } = running()
    const controller = { plcWatch: watch, plcAliases: aliases } as unknown as AgentController
    expect(watchKeyOf(controller, 'Main.Eye')).toBe('Main.Eye')
    expect(watchKeyOf(controller, 'eye')).toBe('Main.Eye')
    expect(watchKeyOf(controller, 'MOTOR')).toBe('Main.Motor')
    expect(watchKeyOf(controller, 'fill.pt')).toBe('Main.Fill.PT')
    expect(watchKeyOf(controller, 'Big[700]')).toBe('Main.Big[700]')
    // a listed path inside a variable, named bare and in another case
    expect(watchKeyOf(controller, 'few[2]')).toBe('Main.Few[2]')
    // a name the program does not hold is handed back for the tool's refusal
    expect(watchKeyOf(controller, 'Nothing')).toBe('Nothing')
    expect(aliases.built).toBe(false)
    // stopped: the alias by its declared name, for release_forces
    const stopped = { plcWatch: null, plcAliases: aliases } as unknown as AgentController
    expect(watchKeyOf(stopped, 'Eye')).toBe('Main.Eye')
    expect(watchKeyOf(stopped, 'eye')).toBe('eye')
  })

  it("forcing a part's tag: any case and bare names, an unlisted element only as spelled", () => {
    const { watch, aliases } = running()
    expect(forceKeyOf('Eye', watch, aliases)).toBe('Main.Eye')
    expect(forceKeyOf('eYE', watch, aliases)).toBe('Main.Eye')
    expect(forceKeyOf('main.big[700]', watch, aliases)).toBe('Main.Big[700]')
    expect(forceKeyOf('Main.Status.3', watch, aliases)).toBe('Main.Status.3')
    expect(forceKeyOf('%IX0.0', watch, aliases)).toBeNull()
    expect(forceKeyOf('Main.Fill.PT', watch, aliases)).toBeNull() // a block's value
    // never by a suffix: an unlisted element without its instance is not the part's tag
    expect(forceKeyOf('Big[700]', watch, aliases)).toBeNull()
    // one bit of a word named bare: the word's alias and the bit
    expect(forceKeyOf('Status.3', watch, aliases)).toBe('Main.Status.3')
    // a listed path inside a variable, named bare and in another case
    expect(forceKeyOf('Few[2]', watch, aliases)).toBe('Main.Few[2]')
    expect(forceKeyOf('FEW[2]', watch, aliases)).toBe('Main.Few[2]')
    expect(aliases.built).toBe(false)
  })

  it('the program text: any case, no aliases, an unlisted element only as spelled', () => {
    const { watch } = running()
    expect(imageKey(watch, 'MAIN.EYE')).toBe('Main.Eye')
    expect(imageKey(watch, 'main.fill.pt')).toBe('Main.Fill.PT')
    expect(imageKey(watch, 'Eye')).toBeNull()
    expect(imageKey(watch, 'Fill.PT')).toBeNull()
  })

  it('a lesson step: any case, bare names, and a block input without its instance', () => {
    const { watch, aliases } = running()
    const ctx = { state: { running: true }, controller: { placing: null, plcWatch: watch, plcAliases: aliases } } as unknown as TutorialContext
    const reads = (tag: string): boolean => !/no variable named/.test(gateOf({ when: 'tagValue', tag, equals: 0 }).waiting!(ctx) ?? '')
    expect(['eye', 'MOTOR', 'Main.Eye', 'fill.pt', 'Big[700]', 'few[2]'].map(reads)).toEqual([true, true, true, true, true, true])
    expect(reads('Nothing')).toBe(false)
    expect(aliases.built).toBe(false)
  })
})
