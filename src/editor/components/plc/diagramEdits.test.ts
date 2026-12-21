import { describe, expect, it } from 'vitest'
import { compile } from '../../../plc/compile'
import { addBlock } from '../../../plc/document'
import { readDiagrams } from '../../../plc/diagrams'
import { ladderCatalog } from '../../../plc/ladder/ladderCatalog'
import { listTags } from '../../../plc/tags'
import { boxText, moveTransition, removeElement, swap, wire, writeAction, writeBox, writeStep, writeTransition } from './diagramEdits'

const chartOf = (text: string) => readDiagrams(text).sfc[0]!
const diagramOf = (text: string) => readDiagrams(text).fbd[0]!

describe('diagram edits', () => {
  it('keeps a function result and a separate named output when editing an FBD box', () => {
    const source = `FUNCTION Score : INT VAR_INPUT n : INT; END_VAR VAR_OUTPUT next : INT; END_VAR
  next := n + 1; Score := 2 * n; END_FUNCTION
VAR x, y : INT; END_VAR FBD x := Score(2); END_FBD`
    const entry = ladderCatalog(source).find(e => e.name === 'Score')!
    const text = boxText(entry, '', ['3'], ['x', 'y'])
    const before = diagramOf(source)
    const src = writeBox(source, before, before.blocks[0], text)
    const box = diagramOf(src).blocks[0]!
    expect(box.inputs.map(p => p.text)).toEqual(['3'])
    expect(box.outputs.map(p => [p.name, p.text])).toEqual([['OUT', 'x'], ['next', 'y']])
    const p = compile(src)
    p.scan(0.01)
    expect([p.get('x'), p.get('y')]).toEqual([6, 4])
    expect(boxText(entry, '', ['3'], ['x', ''])).toBe('x := Score(3);')
  })

  it('adds a step, attaches an action and changes the initial step while keeping the other transitions', () => {
    let src = addBlock('', 'sfcProgram').source
    src = writeAction(src, chartOf(src), undefined, 'PauseLine', 'Motor := FALSE;')
    src = writeStep(src, chartOf(src), undefined, 'Paused', true, [{ name: 'PauseLine', qualifier: 'N' }], true)
    src = writeTransition(src, chartOf(src), undefined, ['Paused'], ['Idle'], 'Enable')
    const chart = chartOf(src)
    expect(chart.steps.filter((s) => s.initial).map((s) => s.name)).toEqual(['Paused'])
    expect(chart.steps.at(-1)!.actions).toEqual(['PauseLine'])
    expect(chart.transitions.at(-1)).toMatchObject({ from: 'Paused', to: 'Idle', guard: 'Enable' })
    src = writeTransition(src, chart, chart.transitions.at(-1), ['Paused'], ['Running'], 'NOT Enable')
    expect(chartOf(src).transitions.at(-1)).toMatchObject({ from: 'Paused', to: 'Running', guard: 'NOT Enable' })
    expect(() => compile(src)).not.toThrow()
  })

  it('adds and removes parallel initial steps independently, keeps at least one and can move all starts to one step', () => {
    let src = 'INITIAL_STEP Ready : END_STEP STEP Wait : END_STEP'
    const initial = () => chartOf(src).steps.filter((s) => s.initial).map((s) => s.name)
    src = writeStep(src, chartOf(src), undefined, 'Feeding', true, [])
    src = writeStep(src, chartOf(src), chartOf(src).steps[1], 'Wait', true, [])
    expect(initial()).toEqual(['Ready', 'Wait', 'Feeding'])
    src = writeStep(src, chartOf(src), chartOf(src).steps[0], 'Ready', false, [])
    expect(initial()).toEqual(['Wait', 'Feeding'])
    src = writeStep(src, chartOf(src), chartOf(src).steps[0], 'Ready', true, [], true)
    expect(initial()).toEqual(['Ready'])
    expect(writeStep(src, chartOf(src), chartOf(src).steps[0], 'Ready', false, [])).toBe(src)
    expect(() => compile(src)).not.toThrow()
  })

  it('writes a symbolic duration without changing the other action links', () => {
    let src = `VAR_GLOBAL Dwell : TIME; Masked : TIME; END_VAR
PROGRAM Cell
VAR_INPUT DelayTime : TIME; END_VAR
VAR Masked, Running : BOOL; END_VAR
INITIAL_STEP Ready : Drive(D, T#1s); Reset(L, T#300ms); END_STEP
ACTION Drive : Running := TRUE; END_ACTION
ACTION Reset : Running := FALSE; END_ACTION
END_PROGRAM
FUNCTION_BLOCK Other VAR Unrelated : TIME; END_VAR END_FUNCTION_BLOCK`
    const chart = chartOf(src)
    const first = chart.steps[0]!
    src = writeStep(src, chart, first, first.name, true, [
      { name: 'Drive', qualifier: 'D', duration: 'DelayTime' },
      first.associations[1]!,
    ])
    expect(src).toContain('Drive(D, DelayTime); Reset(L, T#300ms);')
    expect(chartOf(src).steps[0]!.associations[0]!.duration).toBe('DelayTime')
    expect(() => compile(src)).not.toThrow()
  })

  it('edits only SFC links and preserves unrelated names, comments and control flow', () => {
    let src = `VAR Idle, Hold : BOOL; END_VAR
INITIAL_STEP Idle : (* Idle *) hold(); END_STEP
STEP Run : END_STEP
TRANSITION FROM idle TO Run := Hold; END_TRANSITION
TRANSITION FROM Run TO Idle := NOT Hold; END_TRANSITION
ACTION Hold : Idle := TRUE; END_ACTION`
    src = writeAction(src, chartOf(src), chartOf(src).actions[0], 'StopLine', 'Idle := FALSE;')
    expect(src).toContain('(* Idle *) StopLine();')
    src = writeStep(src, chartOf(src), chartOf(src).steps[0], 'Ready', true, [])
    expect(src).toContain('(* Idle *)')
    expect(src).toContain('FROM Ready TO Run := Hold')
    expect(src).toContain('FROM Run TO Ready := NOT Hold')
    expect(src).toContain('Idle := FALSE;')
    src = writeStep(src, chartOf(src), chartOf(src).steps[1], 'Run', false, [{ name: 'StopLine', qualifier: 'N' }])
    expect(chartOf(src).steps.map((s) => s.actions)).toEqual([[], ['StopLine']])
    expect(() => compile(src)).not.toThrow()
  })

  it('renames all references to a parallel step without rewriting comments, durations or unrelated text', () => {
    let src = `VAR Seen : BOOL; Label : STRING; END_VAR
INITIAL_STEP Idle : END_STEP
STEP Pick : END_STEP
STEP Raise : Work( D, T#2s ); END_STEP
TRANSITION FROM Idle TO (Pick, (* Raise.X *) rAise) := TRUE; END_TRANSITION
TRANSITION FROM (raise, Pick) TO Idle := Raise.T >= T#2s; END_TRANSITION
ACTION Work : Seen := Raise (* Keep this *) .X; Label := 'Raise.T'; END_ACTION`
    const chart = chartOf(src)
    const step = chart.steps[2]!
    src = writeStep(src, chart, step, 'Lift', false, step.associations)
    expect(src).toContain('STEP Lift : Work( D, T#2s );')
    expect(src).toContain('TO (Pick, (* Raise.X *) Lift)')
    expect(src).toContain('FROM (Lift, Pick) TO Idle := Lift.T >= T#2s')
    expect(src).toContain("Seen := Lift (* Keep this *) .X; Label := 'Raise.T'")
    const next = chartOf(src)
    src = writeStep(src, next, next.steps[2], 'Lift', false, [{ name: 'Work', qualifier: 'SL', duration: 'T#20ms' }])
    expect(src).toContain('Work(SL, T#20ms);')
    expect(() => compile(src)).not.toThrow()
  })

  it('edits a fork and join, and moves a competing transition without reordering the others', () => {
    let src = `INITIAL_STEP Idle : END_STEP
STEP Pick : END_STEP
STEP Lift : END_STEP
STEP Done : END_STEP`
    src = writeTransition(src, chartOf(src), undefined, ['Idle'], ['Pick'], 'TRUE')
    src = writeTransition(src, chartOf(src), chartOf(src).transitions[0], ['Idle'], ['Pick', 'Lift'], 'TRUE')
    src = writeTransition(src, chartOf(src), undefined, ['Lift', 'Pick'], ['Done'], 'TRUE')
    src = writeTransition(src, chartOf(src), undefined, ['Done'], ['Idle'], 'TRUE')
    src = writeTransition(src, chartOf(src), undefined, ['Pick'], ['Idle'], 'FALSE')
    src = moveTransition(src, chartOf(src), 3, 1)
    expect(chartOf(src).transitions.map((t) => t.from)).toEqual(['Idle', 'Pick', 'Lift', 'Done'])
    src = writeTransition(src, chartOf(src), chartOf(src).transitions[2], ['Lift'], ['Done', 'Idle'], 'TRUE')
    expect(src).toContain('TRANSITION FROM Lift TO (Done, Idle)')
    expect(() => compile(src)).not.toThrow()
  })

  it('uses the catalog to add a timer instance, wire the input, reorder the blocks and remove one', () => {
    let src = addBlock('', 'fbdProgram').source
    const timer = ladderCatalog(src).find((e) => e.name === 'TON')!
    const text = boxText(timer, 'Wait', ['FALSE', 'T#1s'], ['', ''])
    src = writeBox(src, diagramOf(src), undefined, text, { name: 'Wait', type: 'TON' })
    const diagram = diagramOf(src)
    expect(listTags(src).some((r) => r.name === 'Wait' && r.type === 'TON')).toBe(true)
    src = wire(src, diagram.blocks[1]!.inputs[0]!, diagram.blocks[0]!.outputs[0]!.text)
    const [a, b] = diagramOf(src).blocks
    expect(b!.text).toBe('Wait(IN := Motor, PT := T#1s);')
    src = swap(src, a!, b!)
    expect(diagramOf(src).blocks.map((box) => box.name)).toEqual(['TON', 'AND'])
    expect(() => compile(src)).not.toThrow()
    src = removeElement(src, diagramOf(src).blocks[0]!)
    expect(diagramOf(src).blocks).toHaveLength(1)
    expect(() => compile(src)).not.toThrow()
  })
})
