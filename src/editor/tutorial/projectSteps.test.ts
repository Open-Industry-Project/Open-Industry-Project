import { describe, expect, it, vi } from 'vitest'
import { TUTORIAL_CONDITIONS, TUTORIAL_CONTROLS, TUTORIAL_PLACES, type ProjectTutorial, type TutorialAdvance } from '../../core/project/projectTutorial'
import { CONTROL_SELECTORS, gateOf, hasInOrder, heldClipCount, partPoint, PLACE_SELECTORS, programUses, releaseClips, stepsOfTutorial } from './projectSteps'
import { noteProblems, noteTestRun, noteTestsFinished, resetObserved } from './observed'
import type { TutorialContext } from './steps'
import { getCommand } from '../commands'
import { memoryTable } from '../../core/watchTable'
import { compile } from '../../plc/compile'
import { Aliases, aliasesOfProgram } from '../../plc/link/plcLink'
import { jointPlcBehavior } from '../jointPlcControl'
import type { PartPackage, RigJoint, RigLink } from '../../core/parts/partPackage'
import { registerPackage, unregisterPackage } from '../../core/parts/partRegistry'

// A project's tutorial names places and conditions; this is where each name means something. A name the format
// accepts and this module does not know would be a step that spotlights nothing, or never advances.

type Fake = Record<string, unknown>
const ctx = (state: Fake, extra: Fake = {}, since?: unknown): TutorialContext =>
  ({
    state: { running: false, selectedIds: [], scene: { parts: [] }, userPackages: [], packageEdit: null, focusedPartId: null, selectedRigNode: null, ...state },
    controller: { placing: null, plcWatch: null, ...extra },
    store: {},
    msOnStep: 0,
    since,
  }) as unknown as TutorialContext

const part = (id: string, packageId: string, params: Fake = {}, name?: string): Fake => ({ id, type: 'part', packageId, params, ...(name ? { name } : {}) })

describe('places', () => {
  it('gives every place the format names a selector', () => {
    for (const name of Object.keys(TUTORIAL_PLACES) as (keyof typeof TUTORIAL_PLACES)[]) {
      // a control is one of a list, so it is asked for by a name the list has
      const selectors = PLACE_SELECTORS[name](name === 'inspector-control' ? 'add-joint' : name === 'import-choice' ? 'product' : 'x')
      // a placed part is marked in the viewport by its position, not by a selector
      if (name === 'placed-part') expect(selectors).toEqual([])
      else expect(selectors.length, name).toBeGreaterThan(0)
    }
    expect(Object.keys(PLACE_SELECTORS).sort()).toEqual(Object.keys(TUTORIAL_PLACES).sort())
  })
  it('gives every Inspector control the format names a selector, and a name it does not have none', () => {
    expect(Object.keys(CONTROL_SELECTORS).sort()).toEqual(Object.keys(TUTORIAL_CONTROLS).sort())
    for (const control of Object.keys(TUTORIAL_CONTROLS)) expect(PLACE_SELECTORS['inspector-control'](control)[0]).toBe(CONTROL_SELECTORS[control as keyof typeof CONTROL_SELECTORS])
    expect(PLACE_SELECTORS['inspector-control']('"] , body [x="')).toEqual([])
  })
  it('ends a place inside a panel with the tab that brings the panel forward', () => {
    const hidden = (panel: string): string => `.dock-slot-tab[data-dock-tab="${panel}"]:not(.active)`
    for (const place of ['import-part', 'import-choice', 'parts-tab', 'part-card', 'part-edit'] as const) expect(PLACE_SELECTORS[place]('x').at(-1), place).toBe(hidden('catalog'))
    expect(PLACE_SELECTORS['close-part']('').at(-1)).toBe(hidden('tree'))
    // the choice in the open menu, else the button that opens the menu
    expect(PLACE_SELECTORS['import-choice']('product').slice(0, 2)).toEqual(['[data-testid="catalog-import-product"]', '[data-testid="catalog-import"]'])
    expect(PLACE_SELECTORS['inspector-field']('x').at(-1)).toBe(hidden('inspector'))
    expect(PLACE_SELECTORS['inspector-control']('add-joint').at(-1)).toBe(hidden('inspector'))
    // a part that is not in the project has no category to lead to
    expect(PLACE_SELECTORS['part-card']('course.none')).toHaveLength(3)
  })
  it('leads to the category tab the catalog files a part under, however the part spells it', () => {
    const tabOf = (category: string | undefined): string | undefined => {
      registerPackage({ id: 'course.filed', name: 'Filed', ...(category === undefined ? {} : { category }) } as unknown as PartPackage)
      try {
        return PLACE_SELECTORS['part-edit']('course.filed').at(-2)
      } finally {
        unregisterPackage('course.filed')
      }
    }
    expect(tabOf('Products')).toBe('.catalog-tab[data-category="Products"]:not(.active)')
    expect(tabOf(' devices')).toBe('.catalog-tab[data-category="Devices"]:not(.active)')
    // a part that names no category is under Equipment
    expect(tabOf(undefined)).toBe('.catalog-tab[data-category="Equipment"]:not(.active)')
  })
  it('cannot be made to select anything else by its argument', () => {
    expect(PLACE_SELECTORS['inspector-field']('a"] , body [x="')[0]).toBe('.inspector [data-param="a\\"] , body [x=\\""] input')
  })
})

describe('conditions', () => {
  it('checks retained replay samples without seeking, including event offsets and gaps', () => {
    const recording = { history: { start: 3, end: 9, count: 100 }, time: 6.12, expanded: false, preview: { gap: false } }
    const sim = { flowFacts: { shown: () => [{ kind: 'dropped', t: 2 }, { kind: 'lost', t: 5 }, { kind: 'dropped', t: 7 }] } }
    const c = ctx({}, { recording, sim })
    const open = gateOf({ when: 'replayOpen' })
    const at = gateOf({ when: 'replayAt', event: 'dropped', occurrence: 2, offset: -1 })
    expect(open.done(c)).toBe(false)
    expect(at.done(c)).toBe(false)
    recording.expanded = true
    expect(open.done(c)).toBe(true)
    expect(at.done(c)).toBe(true)
    expect(gateOf({ when: 'replayAt', time: 6, tolerance: 0.05 }).done(c)).toBe(false)
    expect(gateOf({ when: 'replayAt', event: 'dropped' }).waiting!(c)).toMatch(/older/)
    expect(gateOf({ when: 'replayAt', event: 'failed' }).waiting!(c)).toMatch(/missing/)
    expect(gateOf({ when: 'replayAt', time: 10 }).waiting!(c)).toMatch(/not reached/)
    recording.preview.gap = true
    expect(at.done(c)).toBe(false)
    recording.history.count = 0
    expect(open.done(c)).toBe(false)
  })

  it('requires leaving a preview in the same run to pass replayLive', () => {
    const recording = { history: { count: 2 }, preview: null as object | null }
    const sim = { runEpoch: 1 }
    const c = ctx({}, { recording, sim })
    const gate = gateOf({ when: 'replayLive' })
    gate.begin!(c)
    expect(gate.done(c)).toBe(false)
    recording.preview = {}
    expect(gate.done(c)).toBe(false)
    recording.preview = null
    expect(gate.done(c)).toBe(true)
    sim.runEpoch++
    expect(gate.done(c)).toBe(false)
  })

  it('has a test for every condition the format names', () => {
    for (const when of Object.keys(TUTORIAL_CONDITIONS)) {
      const gate = gateOf({ when, tag: 'T', equals: true, param: 'p', tags: ['A', 'B'], name: 'TON', node: 'N', mark: 'm' } as unknown as TutorialAdvance)
      expect(typeof gate.done, when).toBe('function')
    }
  })

  it('running, paused and stopped follow the simulation, and offer the command that gets there', () => {
    expect(gateOf({ when: 'running' }).done(ctx({ running: true }))).toBe(true)
    // paused is not running: a step after "pause and look" that waits on Play waits for it
    expect(gateOf({ when: 'running' }).done(ctx({ running: true, paused: true }))).toBe(false)
    expect(gateOf({ when: 'paused' }).done(ctx({ running: true, paused: true }))).toBe(true)
    expect(gateOf({ when: 'paused' }).done(ctx({ running: false, paused: true }))).toBe(false)
    expect(gateOf({ when: 'stopped' }).done(ctx({ running: true }))).toBe(false)
    for (const [when, command] of [['running', 'sim.run'], ['paused', 'sim.pause'], ['stopped', 'sim.stop']] as const) {
      expect(gateOf({ when }).offer, when).toBe(command)
      expect(getCommand(command), command).toBeDefined()
    }
  })

  it('partPlaced waits for a part placed after the step came up, not one the scene already had', () => {
    const gate = gateOf({ when: 'partPlaced', part: 'oip.box' })
    const before = ctx({ scene: { parts: [part('a', 'oip.box')] } })
    const since = gate.begin!(before)
    expect(gate.done(ctx({ scene: { parts: [part('a', 'oip.box')] } }, {}, since))).toBe(false)
    expect(gate.done(ctx({ scene: { parts: [part('a', 'oip.box'), part('b', 'oip.sensor')] } }, {}, since))).toBe(false)
    expect(gate.done(ctx({ scene: { parts: [part('a', 'oip.box'), part('b', 'oip.box')] } }, {}, since))).toBe(true)
    // a part still following the cursor is not placed
    const staged = { parts: [part('a', 'oip.box'), part('b', 'oip.box')] }
    expect(gate.done(ctx({ scene: staged }, { placing: { staged, base: { parts: [part('a', 'oip.box')] } } }, since))).toBe(false)
    // cargo a running line makes is not placed either
    expect(gate.done(ctx({ running: true, scene: staged }, {}, since))).toBe(false)
  })

  it('partSelected, partOpened, partClosed and nodeSelected read the selection and the Part Editor', () => {
    const scene = { parts: [part('a', 'course.gripper', {}, 'Gripper 1')] }
    expect(gateOf({ when: 'partSelected', part: 'course.gripper', name: 'Gripper 1' }).done(ctx({ scene, selectedIds: ['a'] }))).toBe(true)
    expect(gateOf({ when: 'partSelected', part: 'oip.box' }).done(ctx({ scene, selectedIds: ['a'] }))).toBe(false)
    expect(gateOf({ when: 'partSelected' }).done(ctx({ scene }))).toBe(false)
    const open = { packageEdit: { packageId: 'course.gripper', partId: 'x', document: { parts: [] } }, focusedPartId: 'x' }
    expect(gateOf({ when: 'partOpened', part: 'course.gripper' }).done(ctx(open))).toBe(true)
    expect(gateOf({ when: 'partOpened', part: 'oip.box' }).done(ctx(open))).toBe(false)
    expect(gateOf({ when: 'partOpened' }).done(ctx({}))).toBe(false)
    expect(gateOf({ when: 'partClosed' }).done(ctx(open))).toBe(false)
    expect(gateOf({ when: 'partClosed' }).done(ctx({}))).toBe(true)
    expect(gateOf({ when: 'nodeSelected', node: 'finger' }).done(ctx({ selectedRigNode: { partId: 'x', linkName: 'finger' } }))).toBe(true)
    expect(gateOf({ when: 'nodeSelected', node: 'finger' }).done(ctx({ selectedRigNode: { partId: 'x', linkName: 'palm' } }))).toBe(false)
  })

  it('jointAdded and modelImported wait for one more than the step began with', () => {
    const pkg = (joints: number, models: number): Fake => ({
      id: 'course.gripper',
      geometry: { kind: 'rig', links: [], joints: Array.from({ length: joints }, (_, i) => ({ name: `j${i}` })) },
      assets: Array.from({ length: models }, (_, i) => ({ id: `m${i}`, mime: 'model/gltf-binary' })),
    })
    const open = { packageEdit: { packageId: 'course.gripper', partId: 'x', document: { parts: [] } }, focusedPartId: 'x' }
    const joint = gateOf({ when: 'jointAdded' })
    const j0 = joint.begin!(ctx({ ...open, userPackages: [pkg(1, 0)] }))
    expect(joint.done(ctx({ ...open, userPackages: [pkg(1, 0)] }, {}, j0))).toBe(false)
    expect(joint.done(ctx({ ...open, userPackages: [pkg(2, 0)] }, {}, j0))).toBe(true)
    const model = gateOf({ when: 'modelImported' })
    const m0 = model.begin!(ctx({ userPackages: [pkg(0, 1)] }))
    expect(model.done(ctx({ userPackages: [pkg(0, 1)] }, {}, m0))).toBe(false)
    expect(model.done(ctx({ userPackages: [pkg(0, 1), { id: 'new', geometry: { kind: 'rig', links: [], joints: [] }, assets: [{ id: 'm', mime: 'model/gltf-binary' }] }] }, {}, m0))).toBe(true)
  })

  it('tagValue reads the running program, and paramValue the selected part or any copy of a named one', () => {
    const tag = gateOf({ when: 'tagValue', tag: 'Closed', equals: true })
    expect(tag.done(ctx({ running: true }, { plcWatch: { Closed: true } }))).toBe(true)
    expect(tag.done(ctx({ running: true }, { plcWatch: { Closed: false } }))).toBe(false)
    expect(tag.done(ctx({ running: false }, { plcWatch: { Closed: true } }))).toBe(false)
    expect(gateOf({ when: 'tagValue', tag: 'Speed', equals: 0.3 }).done(ctx({ running: true }, { plcWatch: { Speed: 0.1 + 0.2 } }))).toBe(true)
    const scene = { parts: [part('a', 'course.gripper', { tag: 'Grip' }), part('b', 'oip.box', {})] }
    expect(gateOf({ when: 'paramValue', param: 'tag', equals: 'Grip' }).done(ctx({ scene, selectedIds: ['a'] }))).toBe(true)
    expect(gateOf({ when: 'paramValue', param: 'tag' }).done(ctx({ scene, selectedIds: ['b'] }))).toBe(false)
    expect(gateOf({ when: 'paramValue', param: 'tag', part: 'course.gripper' }).done(ctx({ scene }))).toBe(true)
  })
})

describe('conditions that prove an outcome', () => {
  it('reads a tag as the rest of the editor does: by its bare name under one program instance, and in any case', () => {
    // a controller running one program instance keeps its variables as `Main.<name>` and answers to the bare name
    const plcAliases = new Map([['OutCount', 'Main.OutCount'], ['Lift', 'Main.Lift'], ['Chain', 'Main.Chain']])
    const running = (watch: Fake): TutorialContext => ctx({ running: true }, { plcWatch: watch, plcAliases })
    const count = gateOf({ when: 'tagValue', tag: 'OutCount', equals: 3 })
    expect(count.done(running({ 'Main.OutCount': 3 }))).toBe(true)
    expect(count.waiting!(running({ 'Main.OutCount': 2 }))).toBe('Waiting for OutCount to be 3. It is 2.')
    expect(gateOf({ when: 'tagValue', tag: 'outcount', equals: 3 }).done(running({ 'Main.OutCount': 3 }))).toBe(true)
    expect(gateOf({ when: 'tagValue', tag: 'main.outcount', equals: 3 }).done(running({ 'Main.OutCount': 3 }))).toBe(true)
    expect(gateOf({ when: 'tagValue', tag: 'Missing', equals: 3 }).waiting!(running({ 'Main.OutCount': 3 }))).toMatch(/no variable named Missing/)
    // a member of a block instance, named under the program instance
    expect(gateOf({ when: 'tagValue', tag: 'Main.Lane1.SpawnOK', equals: true }).done(running({ 'Main.Lane1.SpawnOK': true }))).toBe(true)
    const seq = gateOf({ when: 'tagSequence', tags: ['Lift', 'chain'] })
    seq.begin?.(running({ 'Main.Lift': false, 'Main.Chain': false }))
    expect(seq.done(running({ 'Main.Lift': true, 'Main.Chain': false }))).toBe(false)
    expect(seq.done(running({ 'Main.Lift': true, 'Main.Chain': true }))).toBe(true)
  })

  it("reads a running program's tags without building every bare-name alias", () => {
    const program = compile(`PROGRAM Sorter
VAR_INPUT Eye : BOOL; END_VAR
VAR_OUTPUT Motor : BOOL; END_VAR
VAR Fill : TON; END_VAR
Fill(IN := Eye, PT := T#5s);
Motor := Fill.Q;
END_PROGRAM
CONFIGURATION C
  TASK T(INTERVAL := T#10ms, PRIORITY := 0);
  PROGRAM Line WITH T : Sorter;
END_CONFIGURATION`)
    program.scan(0.1)
    const plan = program.watchPlan!()!
    const plcWatch = memoryTable(plan.layout, plan.memory.slice(0))
    const plcAliases = aliasesOfProgram(program)
    expect(plcAliases).toBeInstanceOf(Aliases)
    const running = ctx({ running: true }, { plcWatch, plcAliases })
    // a declared name, as spelled and in another case
    expect(gateOf({ when: 'tagValue', tag: 'Motor', equals: false }).done(running)).toBe(true)
    expect(gateOf({ when: 'tagValue', tag: 'motor', equals: false }).done(running)).toBe(true)
    expect(gateOf({ when: 'tagValue', tag: 'EYE', equals: false }).done(running)).toBe(true)
    // a block's input, which the table answers and does not list, named without the program instance
    expect(gateOf({ when: 'tagValue', tag: 'Fill.PT', equals: 0 }).waiting!(running)).not.toMatch(/no variable named/)
    expect(gateOf({ when: 'tagValue', tag: 'Nothing', equals: 0 }).waiting!(running)).toMatch(/no variable named Nothing/)
    expect((plcAliases as Aliases).built).toBe(false)
  })

  it('tagValue with times counts the times the tag came to hold the value since the step came up', () => {
    const gate = gateOf({ when: 'tagValue', tag: 'Chain', equals: true, times: 2 })
    const at = (v: boolean): TutorialContext => ctx({ running: true }, { plcWatch: { Chain: v } })
    gate.begin!(at(false))
    expect(gate.done(at(true))).toBe(false)
    // still held: the same time, not another
    expect(gate.done(at(true))).toBe(false)
    expect(gate.done(at(false))).toBe(false)
    expect(gate.done(at(true))).toBe(true)
    // the step coming up again starts the count over
    gate.begin!(at(false))
    expect(gate.done(at(true))).toBe(false)
  })

  it('tagSequence waits for each tag to come to hold the value, in order', () => {
    const gate = gateOf({ when: 'tagSequence', tags: ['Lift', 'Chain'] })
    const at = (Lift: boolean, Chain: boolean): TutorialContext => ctx({ running: true }, { plcWatch: { Lift, Chain } })
    gate.begin!(at(false, false))
    // the second before the first does not count
    expect(gate.done(at(false, true))).toBe(false)
    expect(gate.done(at(false, false))).toBe(false)
    expect(gate.done(at(true, false))).toBe(false)
    expect(gate.done(at(true, true))).toBe(true)
    // the step coming up again starts over
    gate.begin!(at(false, false))
    expect(gate.done(at(false, true))).toBe(false)
  })

  it('programUses finds a name as a whole word outside comments, whatever its case', () => {
    expect(programUses('Hold : TON;', 'ton')).toBe(true)
    expect(programUses('Button : BOOL;', 'TON')).toBe(false)
    expect(programUses('(* use a TON here *)\nx := 1;', 'TON')).toBe(false)
    expect(programUses('x := 1; // TON\n', 'TON')).toBe(false)
    expect(programUses('Edge(CLK := Eye);', 'Edge(CLK')).toBe(true)
  })

  it('programUses passes only on a program that compiles, and says which of the two is missing', async () => {
    const gate = gateOf({ when: 'programUses', name: 'Count' })
    const good = ctx({ stProgram: 'VAR\n  Count : INT;\nEND_VAR\nCount := Count + 1;\n', stScanMs: 10 })
    await vi.waitFor(() => expect(gate.done(good)).toBe(true))
    const without = ctx({ stProgram: 'VAR\n  N : INT;\nEND_VAR\nN := N + 1;\n', stScanMs: 10 })
    await vi.waitFor(() => expect(gate.waiting!(without)).toMatch(/does not use Count/))
    expect(gate.done(without)).toBe(false)
    const broken = ctx({ stProgram: 'Count := ;\n', stScanMs: 10 })
    await vi.waitFor(() => expect(gate.waiting!(broken)).toMatch(/does not compile/))
    expect(gate.done(broken)).toBe(false)
  })

  it('a waiting step says what for', () => {
    const count = gateOf({ when: 'tagValue', tag: 'Cases', equals: 2 })
    expect(count.waiting!(ctx({ running: false }))).toMatch(/Press Play/)
    expect(count.waiting!(ctx({ running: true }, { plcWatch: {} }))).toMatch(/no variable named Cases/)
    expect(count.waiting!(ctx({ running: true }, { plcWatch: { Cases: 1 } }))).toBe('Waiting for Cases to be 2. It is 1.')
    const order = gateOf({ when: 'tagSequence', tags: ['Lift', 'Chain'] })
    order.begin!(ctx({}))
    const at = (Lift: boolean, Chain: boolean): TutorialContext => ctx({ running: true }, { plcWatch: { Lift, Chain } })
    expect(order.done(at(false, false))).toBe(false)
    expect(order.waiting!(at(false, false))).toBe('Waiting for Lift to be TRUE. Seen 0 of 2.')
    expect(order.done(at(true, false))).toBe(false)
    expect(order.waiting!(at(true, false))).toBe('Waiting for Chain to be TRUE. Seen 1 of 2.')
    resetObserved()
    const test = gateOf({ when: 'testsPassed', test: 'T' })
    const from = ctx({}, {}, test.begin!(ctx({})))
    expect(test.waiting!(from)).toMatch(/to be run and pass/)
    // the step offers the command that runs them, for the person to press
    expect(test.offer).toBe('sim.runTests')
    expect(getCommand(test.offer!)).toBeDefined()
    noteTestRun('T', false)
    expect(test.waiting!(from)).toMatch(/did not pass/)
    // with the check that failed noted, the step says it
    noteTestRun('T', false, 'Chain was FALSE at t=3.2s')
    expect(test.waiting!(from)).toBe('The test ran and did not pass: Chain was FALSE at t=3.2s')
    noteTestRun('T', true)
    expect(test.done(from)).toBe(true)
  })

  it('problemsClear reads the Problems report for the parts and program as they are now', () => {
    resetObserved()
    const parts = [part('a', 'oip.box')]
    const now = ctx({ scene: { parts }, stProgram: 'x := 1;' })
    const gate = gateOf({ when: 'problemsClear' })
    // no report yet: the panel has not been opened
    expect(gate.done(now)).toBe(false)
    noteProblems(parts as never, 'x := 1;', 0, 1)
    expect(gate.done(now)).toBe(false)
    noteProblems(parts as never, 'x := 1;', 0, 0)
    expect(gate.done(now)).toBe(true)
    // a report for an earlier program or earlier parts says nothing about this one
    expect(gate.done(ctx({ scene: { parts }, stProgram: 'x := 2;' }))).toBe(false)
    expect(gate.done(ctx({ scene: { parts: [...parts] }, stProgram: 'x := 1;' }))).toBe(false)
  })

  it('testsPassed waits for a pass after the step came up: of the named test, or of a whole run', () => {
    resetObserved()
    noteTestRun('Cases split', true)
    noteTestsFinished(true)
    const named = gateOf({ when: 'testsPassed', test: 'Cases split' })
    const whole = gateOf({ when: 'testsPassed' })
    const since = named.begin!(ctx({}))
    // a pass from before the step does not count
    expect(named.done(ctx({}, {}, since))).toBe(false)
    expect(whole.done(ctx({}, {}, since))).toBe(false)
    noteTestRun('Cases split', false)
    noteTestRun('Another', true)
    noteTestsFinished(false)
    expect(named.done(ctx({}, {}, since))).toBe(false)
    expect(whole.done(ctx({}, {}, since))).toBe(false)
    noteTestRun('Cases split', true)
    expect(named.done(ctx({}, {}, since))).toBe(true)
    expect(whole.done(ctx({}, {}, since))).toBe(false)
    noteTestsFinished(true)
    expect(whole.done(ctx({}, {}, since))).toBe(true)
  })
})

describe('steps', () => {
  const tutorial: ProjectTutorial = {
    format: 1,
    id: 't',
    title: 'T',
    steps: [
      { title: 'One', text: 'Read this.', image: 'a.png' },
      { title: 'Two', text: 'Press Play.', spotlight: 'play', advance: { when: 'running' }, dim: false },
      { title: 'Three', text: 'Done.' },
    ],
  }
  it('a step with no condition gets a button, and one with a condition has none', () => {
    const steps = stepsOfTutorial(tutorial, (name) => (name === 'a.png' ? 'QUJD' : null))
    expect(steps.map((s) => s.cta)).toEqual(['Continue', undefined, 'Finish'])
    expect(steps[0]!.image).toBe('data:image/png;base64,QUJD')
    expect(steps[1]!.target).toEqual(['[data-tutorial="play"]'])
    expect(steps[1]!.dim).toBe(false)
    expect(typeof steps[1]!.done).toBe('function')
    // nothing a step holds acts on the app
    for (const s of steps) expect(s.action ?? s.onEnter).toBeUndefined()
  })

  it('a question step has no button and no gate of its own: the question moves it on', () => {
    const question = { choices: ['a', 'b'], answer: 1 }
    const steps = stepsOfTutorial({ ...tutorial, steps: [{ title: 'Q', text: 'Which?', question }, { title: 'End', text: 'x' }] }, () => null)
    expect(steps[0]!.question).toEqual(question)
    expect(steps[0]!.cta).toBeUndefined()
    expect(steps[0]!.done).toBeUndefined()
  })

  it('a placed part is marked where it stands in the viewport, by its name or its id', () => {
    const steps = stepsOfTutorial({ ...tutorial, steps: [{ title: 'P', text: 'x', spotlight: { place: 'placed-part', name: 'Transfer' } }] }, () => null)
    const step = steps[0]!
    expect(step.target).toEqual([])
    // the part must stay in plain view
    expect(step.dim).toBe(false)
    const asked: string[] = []
    const view = {
      partWorldPosition: (id: string) => (asked.push(id), [1, 2, 3]),
      rigLinkCentre: (id: string, node: string) => (node === 'eye' ? [4, 5, 6] : null),
    }
    const named = { ...part('xf', 'kit.transfer'), name: 'Transfer' }
    expect(step.placementHint!(ctx({ scene: { parts: [named] } }, { view }))).toEqual([1, 2, 3])
    expect(asked).toEqual(['xf'])
    // the caption is the part's name as the Scene panel shows it
    expect(step.hintPart!(ctx({ scene: { parts: [named] } }, { view }))).toBe('Transfer')
    expect(step.hintPart!(ctx({ scene: { parts: [part('a', 'oip.box')] } }, { view }))).toBeNull()
    // a node of the part moves the marker onto it, and the author's label replaces the part's name
    const eye = stepsOfTutorial({ ...tutorial, steps: [{ title: 'E', text: 'x', spotlight: { place: 'placed-part', name: 'Transfer', node: 'eye', label: 'Centre eye' } }] }, () => null)[0]!
    expect(eye.placementHint!(ctx({ scene: { parts: [named] } }, { view }))).toEqual([4, 5, 6])
    expect(eye.hintPart!(ctx({ scene: { parts: [named] } }, { view }))).toBe('Centre eye')
    expect(eye.hintNode).toBe(true)
    expect(step.hintNode).toBeUndefined()
    // a node the part does not have leaves the marker on the part
    const lost = stepsOfTutorial({ ...tutorial, steps: [{ title: 'E', text: 'x', spotlight: { place: 'placed-part', name: 'Transfer', node: 'nope' } }] }, () => null)[0]!
    expect(lost.placementHint!(ctx({ scene: { parts: [named] } }, { view }))).toEqual([1, 2, 3])
    // a name no part has marks nothing
    expect(step.placementHint!(ctx({ scene: { parts: [part('a', 'oip.box')] } }, { view }))).toBeNull()
    // nothing the step holds acts on the app
    expect(step.action ?? step.onEnter).toBeUndefined()
  })

  it('a line of the program is found by its text, and only the PLC tab is ringed in its place, when the panel is behind another', () => {
    const steps = stepsOfTutorial({ ...tutorial, steps: [{ title: 'L', text: 'x', spotlight: { place: 'program-text', text: 'Edge(CLK' } }] }, () => null)
    expect(typeof steps[0]!.locate).toBe('function')
    // a running program shows a live value inside the line, between the words the author wrote
    expect(hasInOrder('xfcentre false : bool;', ['xfcentre', ':', 'bool'])).toBe(true)
    expect(hasInOrder('xfside false : bool;', ['xfcentre', ':', 'bool'])).toBe(false)
    expect(hasInOrder(': bool xfcentre', ['xfcentre', ':', 'bool'])).toBe(false)
    expect(steps[0]!.target).toEqual(['.dock-slot-tab[data-dock-tab="st"]:not(.active)'])
  })

  it("a walkthrough's run is done by the step before's button, which says so, and only as the run needs", () => {
    const steps = stepsOfTutorial(
      { ...tutorial, steps: [{ title: 'A', text: 'x' }, { title: 'B', text: 'x' }, { title: 'C', text: 'x' }, { title: 'D', text: 'x' }] },
      () => null,
      [undefined, 'play', 'pause', 'stop'],
    )
    expect(steps.map((s) => s.cta)).toEqual(['Continue and play', 'Continue and pause', 'Continue and stop', 'Finish'])
    expect(steps[3]!.action).toBeUndefined()
    const calls: string[] = []
    const controller = { run: () => calls.push('run'), stop: () => calls.push('stop'), setPaused: (p: boolean) => calls.push(`paused ${p}`) }
    steps[0]!.action!(ctx({ running: false }, controller))
    steps[0]!.action!(ctx({ running: true, paused: true }, controller))
    steps[0]!.action!(ctx({ running: true, paused: false }, controller))
    steps[1]!.action!(ctx({ running: true, paused: false }, controller))
    steps[1]!.action!(ctx({ running: false }, controller))
    steps[2]!.action!(ctx({ running: true }, controller))
    steps[2]!.action!(ctx({ running: false }, controller))
    // play starts a stopped run and carries on a paused one; nothing is done that the run already is
    expect(calls).toEqual(['run', 'paused false', 'paused true', 'stop'])
    // a tutorial file has none
    expect(stepsOfTutorial({ ...tutorial, steps: [{ title: 'A', text: 'x' }, { title: 'B', text: 'x' }] }, () => null).every((s) => s.action === undefined)).toBe(true)
  })

  it('a view frames the camera on the parts it names, by name or id, from a fixed corner, and does nothing else', () => {
    const framed: string[][] = []
    const from: unknown[] = []
    const steps = stepsOfTutorial(
      { ...tutorial, steps: [{ title: 'Look', text: 'x', spotlight: { place: 'placed-part', name: 'Transfer' }, view: { parts: ['Transfer', 'belt-a', 'Nothing'] } }] },
      () => null,
    )
    const scene = { parts: [part('t1', 'x.transfer', {}, 'Transfer'), part('belt-a', 'x.belt'), part('other', 'x.belt')] }
    const focusOn = (ids: string[], opts?: unknown): void => {
      framed.push(ids)
      from.push(opts)
    }
    steps[0]!.onEnter!(ctx({ scene }, { view: { focusOn, partWorldPosition: () => null } }))
    expect(framed).toEqual([['t1', 'belt-a']])
    // the four corners in a fixed order, not the camera's own direction, which is whatever it last had, and the
    // marked part is the one that must stay in sight
    expect(from).toEqual([{ from: [[1, 0.8, 1], [-1, 0.8, 1], [-1, 0.8, -1], [1, 0.8, -1]], see: 't1', insetBottom: 0 }])
    expect(steps[0]!.action).toBeUndefined()
    // no part by those names: the camera stays where it is
    steps[0]!.onEnter!(ctx({ scene: { parts: [] } }, { view: { focusOn: (ids: string[]) => framed.push(ids) } }))
    expect(framed.length).toBe(1)
  })

  it('a marker follows the scene: a part renamed or removed is looked up again in the new list of parts', () => {
    const at = partPoint('Transfer', undefined)
    const view = { rigLinkCentre: () => null, partWorldPosition: (id: string) => (id === 't1' ? [1, 0, 0] : [2, 0, 0]) }
    const first = { parts: [part('t1', 'x.transfer', {}, 'Transfer')] }
    expect(at(ctx({ scene: first }, { view }))).toEqual([1, 0, 0])
    // the same list asked again gives the same answer
    expect(at(ctx({ scene: first }, { view }))).toEqual([1, 0, 0])
    expect(at(ctx({ scene: { parts: [part('t2', 'x.transfer', {}, 'Transfer')] } }, { view }))).toEqual([2, 0, 0])
    expect(at(ctx({ scene: { parts: [part('t1', 'x.transfer', {}, 'Other')] } }, { view }))).toBeNull()
  })

  it('a clip is held as one address while the project has it, and let go when the project does not', () => {
    const made: string[] = []
    const freed: string[] = []
    vi.stubGlobal('URL', { createObjectURL: () => (made.push(`blob:${made.length}`), made[made.length - 1]), revokeObjectURL: (u: string) => freed.push(u) })
    try {
      const withClip: ProjectTutorial = { ...tutorial, steps: [{ title: 'Watch', text: 'x', video: 'order.mp4' }] }
      const has = (name: string): string | null => (name === 'order.mp4' ? 'QUJD' : null)
      const url = stepsOfTutorial(withClip, has)[0]!.video
      expect(url).toBe('blob:0')
      // the steps built again show the same address
      expect(stepsOfTutorial(withClip, has)[0]!.video).toBe('blob:0')
      releaseClips(has)
      expect(freed).toEqual([])
      expect(heldClipCount()).toBe(1)
      // another project is open: it has no file of that name
      releaseClips(() => null)
      expect(freed).toEqual(['blob:0'])
      expect(heldClipCount()).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })
})

describe('what a run has made of a product', () => {
  it('markValue reads the marks on a placed product while the simulation runs', () => {
    const base = part('b1', 'user.stack-light.base', {}, 'Base')
    const marks = (m: Fake): Fake => ({ marksOf: (id: string) => (id === 'b1' ? m : {}) })
    const gate = gateOf({ when: 'markValue', mark: 'green', part: 'user.stack-light.base' })
    expect(gate.done(ctx({ running: true, scene: { parts: [base] } }, marks({ green: true })))).toBe(true)
    expect(gate.done(ctx({ running: true, scene: { parts: [base] } }, marks({ green: false })))).toBe(false)
    expect(gate.done(ctx({ running: true, scene: { parts: [base] } }, marks({})))).toBe(false)
    // a stopped simulation has no marks to read
    expect(gate.done(ctx({ running: false, scene: { parts: [base] } }, marks({ green: true })))).toBe(false)
    expect(gate.waiting!(ctx({ scene: { parts: [base] } }, marks({})))).toMatch(/Press Play/)
    expect(gateOf({ when: 'markValue', mark: 'green', name: 'Other' }).done(ctx({ running: true, scene: { parts: [base] } }, marks({ green: true })))).toBe(false)
    expect(gateOf({ when: 'markValue', mark: 'count', equals: 3, name: 'Base' }).done(ctx({ running: true, scene: { parts: [base] } }, marks({ count: 3 })))).toBe(true)
  })
})

describe('what the Part Editor holds', () => {
  const pkg = (joint: Fake, behavior = '', grip?: Fake): Fake => ({
    id: 'course.pnp',
    behavior,
    geometry: { kind: 'rig', links: [{ name: 'ZSlide', ...(grip ? { grip } : {}) }], joints: [{ name: 'zSlideJoint', link: 'ZSlide', type: 'prismatic', axis: [0, -1, 0], min: 0, max: 0.1, ...joint }] },
  })
  const open = { packageEdit: { packageId: 'course.pnp', partId: 'x', document: { parts: [] } }, focusedPartId: 'x' }
  const on = (p: Fake): TutorialContext => ctx({ ...open, userPackages: [p] })

  it('jointValue holds when every field given holds, on the joint of the node named', () => {
    const gate = gateOf({ when: 'jointValue', node: 'ZSlide', type: 'prismatic', axis: [0, -1, 0], min: 0, max: 0.1 })
    expect(gate.done(on(pkg({})))).toBe(true)
    expect(gate.done(on(pkg({ max: 0.2 })))).toBe(false)
    expect(gate.done(on(pkg({ axis: [0, 1, 0] })))).toBe(false)
    expect(gate.done(on(pkg({ type: 'revolute' })))).toBe(false)
    // an axis is a direction: its length is not compared
    expect(gateOf({ when: 'jointValue', node: 'ZSlide', axis: [0, -1, 0] }).done(on(pkg({ axis: [0, -2, 0] })))).toBe(true)
    // a node with no joint, and no part open
    expect(gateOf({ when: 'jointValue', node: 'Body', min: 0 }).done(on(pkg({})))).toBe(false)
    expect(gate.done(ctx({ userPackages: [pkg({})] }))).toBe(false)
  })

  it('jointValue reads a turning joint in degrees, and the PLC control the panel wrote', () => {
    const turn = gateOf({ when: 'jointValue', node: 'ZSlide', min: -90, max: 90 })
    expect(turn.done(on(pkg({ type: 'revolute', min: -Math.PI / 2, max: Math.PI / 2 })))).toBe(true)
    const script = (time: number): string => jointPlcBehavior('Pnp', { zSlideJoint: { mode: 'twoPositions', time } }, [{ name: 'zSlideJoint', link: 'ZSlide', type: 'prismatic', axis: [0, -1, 0], min: 0, max: 0.1 } as RigJoint])
    const plc = gateOf({ when: 'jointValue', node: 'ZSlide', control: 'twoPositions', time: 0.6 })
    expect(plc.done(on(pkg({}, script(0.6))))).toBe(true)
    expect(plc.done(on(pkg({}, script(1))))).toBe(false)
    expect(plc.done(on(pkg({})))).toBe(false)
    expect(gateOf({ when: 'jointValue', node: 'ZSlide', control: 'none' }).done(on(pkg({})))).toBe(true)
  })

  it('gripValue reads the grip area of the node: its box and the part it takes', () => {
    const grip = { zone: { size: [0.05, 0.03, 0.05] }, takes: { part: 'course.segment' } }
    // the node's own Offset: none is the origin
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', offset: [0, 0, 0] }).done(on(pkg({}, '', grip)))).toBe(true)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', offset: [-0.1, 0.15, 0.07] }).done(on(pkg({}, '', grip)))).toBe(false)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', size: [0.05, 0.03, 0.05], centre: [0, 0, 0], part: 'course.segment' }).done(on(pkg({}, '', grip)))).toBe(true)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', size: [0.05, 0.05, 0.05] }).done(on(pkg({}, '', grip)))).toBe(false)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', centre: [0, -0.02, 0] }).done(on(pkg({}, '', { zone: { size: [1, 1, 1], offset: [0, -0.02, 0] } })))).toBe(true)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', part: 'course.segment' }).done(on(pkg({}, '', { radius: 0.2 })))).toBe(false)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', takes: 'part' }).done(on(pkg({}, '', grip)))).toBe(true)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', takes: 'part' }).done(on(pkg({}, '', { radius: 0.2 })))).toBe(false)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', takes: 'any' }).done(on(pkg({}, '', { radius: 0.2 })))).toBe(true)
    const gripScript = jointPlcBehavior('Pnp', { 'grip:ZSlide': { mode: 'grip' } }, [], [{ name: 'ZSlide', grip } as unknown as RigLink])
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', control: 'grip' }).done(on(pkg({}, gripScript, grip)))).toBe(true)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', control: 'grip' }).done(on(pkg({}, '', grip)))).toBe(false)
    expect(gateOf({ when: 'gripValue', node: 'ZSlide', control: 'none' }).done(on(pkg({}, '', grip)))).toBe(true)
    // a node with no grip area
    expect(gateOf({ when: 'gripValue', node: 'ZSlide' }).done(on(pkg({})))).toBe(false)
  })

  it('magazineValue reads the magazine of the node: what it stores, how many, and how an item leaves', () => {
    const node = { name: 'magazine', offset: [-0.1, 0.062, 0.13], grip: { zone: { size: [0.025, 0.015, 0.025] } }, array: { copies: 5, step: [0, 0.027, 0], posable: true }, magazine: { part: 'course.segment', out: 'zMinus', travel: 0.06 } }
    const withNode = (behavior = '', n: Fake = node): Fake => ({ id: 'course.pnp', behavior, geometry: { kind: 'rig', links: [{ name: 'body' }, n], joints: [] } })
    const is = (a: Fake, p = withNode()): boolean => gateOf({ when: 'magazineValue', node: 'magazine', ...a } as never).done(on(p))
    expect(is({})).toBe(true)
    expect(is({ part: 'course.segment', amount: 5, pitch: 0.027, out: 'zMinus', travel: 0.06, offset: [-0.1, 0.062, 0.13], control: 'none' })).toBe(true)
    expect(is({ part: 'course.base' })).toBe(false)
    expect(is({ amount: 3 })).toBe(false)
    expect(is({ pitch: 0.03 })).toBe(false)
    expect(is({ out: 'down' })).toBe(false)
    expect(is({ travel: 0.042 })).toBe(false)
    expect(is({ offset: [0, 0, 0] })).toBe(false)
    expect(is({ control: 'tag' })).toBe(false)
    // a direction not set is down
    expect(is({ out: 'down' }, withNode('', { ...node, magazine: { part: 'course.segment', travel: 0.033 } }))).toBe(true)
    // under Dispense tag the amount is the capacity the script gives each placed copy
    const driven = { ...node, array: { count: 'magMagazineCapacity', step: [0, 0.027, 0], posable: true } }
    const script = jointPlcBehavior('Pnp', { 'mag:magazine': { mode: 'magazine', capacity: 3 } }, [], [driven as unknown as RigLink])
    expect(is({ amount: 3, control: 'tag' }, withNode(script, driven))).toBe(true)
    expect(is({ amount: 5 }, withNode(script, driven))).toBe(false)
    // a node that is not a magazine, and one that is not there
    expect(gateOf({ when: 'magazineValue', node: 'body' }).done(on(withNode()))).toBe(false)
    expect(gateOf({ when: 'magazineValue', node: 'magazine' }).done(on(pkg({})))).toBe(false)
  })
})

describe('a step that asks for several things', () => {
  const tutorial: ProjectTutorial = {
    format: 1,
    id: 't',
    title: 'T',
    steps: [
      {
        title: 'Set it',
        text: 'Set these.',
        spotlight: 'inspector',
        actions: [
          { text: 'Play', spotlight: 'play', advance: { when: 'running' } },
          { text: 'Place a box', advance: { when: 'partPlaced', part: 'oip.box' } },
          { text: 'Stop', spotlight: 'stop', advance: { when: 'stopped' } },
        ],
      },
      { title: 'End', text: 'x' },
    ],
  }

  it('does them in order, counts the ones done, and moves on after the last', () => {
    const step = stepsOfTutorial(tutorial, () => null)[0]!
    expect(step.actions).toEqual(['Play', 'Place a box', 'Stop'])
    // no button, and no ring of the step's own: the ring is on the action to do now
    expect(step.cta).toBeUndefined()
    expect(step.target).toBeUndefined()
    const box = part('b', 'oip.box')
    step.begin!(ctx({}))
    expect(step.done!(ctx({}))).toBe(false)
    expect(step.actionsDone!()).toBe(0)
    expect(step.waiting!(ctx({}))).toBe('Waiting for you to press Play.')
    // a box placed before its turn does not count: the count is taken when its action comes up
    expect(step.done!(ctx({ running: true, scene: { parts: [box] } }))).toBe(false)
    expect(step.actionsDone!()).toBe(1)
    expect(step.done!(ctx({ scene: { parts: [box] } }))).toBe(false)
    expect(step.done!(ctx({ scene: { parts: [box, part('c', 'oip.box')] } }))).toBe(true)
    expect(step.actionsDone!()).toBe(3)
    // coming back to the step starts its list again
    step.begin!(ctx({ running: true }))
    expect(step.actionsDone!()).toBe(0)
  })

  it('passes over an action that already holds', () => {
    const step = stepsOfTutorial({ ...tutorial, steps: [{ title: 'S', text: 'x', actions: [{ text: 'Stop', advance: { when: 'stopped' } }, { text: 'Play', advance: { when: 'running' } }] }] }, () => null)[0]!
    step.begin!(ctx({}))
    expect(step.done!(ctx({}))).toBe(false)
    expect(step.actionsDone!()).toBe(1)
  })

  it('rings the place of the action to do now, and the step\'s own place for one that names none', () => {
    const step = stepsOfTutorial(tutorial, () => null)[0]!
    const asked: string[] = []
    vi.stubGlobal('document', { activeElement: null, querySelector: (sel: string) => (asked.push(sel), null), querySelectorAll: () => [] })
    try {
      step.begin!(ctx({}))
      step.locate!()
      expect(asked).toEqual(['[data-tutorial="play"]'])
      step.done!(ctx({ running: true }))
      asked.length = 0
      step.locate!()
      expect(asked[0]).toBe('[data-tutorial="dock-inspector"]')
    } finally {
      vi.unstubAllGlobals()
    }
  })
})
