import { describe, expect, it, vi } from 'vitest'
import { TUTORIAL_CONDITIONS, TUTORIAL_CONTROLS, TUTORIAL_PLACES, type ProjectTutorial, type TutorialAdvance } from '../../core/project/projectTutorial'
import { CONTROL_SELECTORS, gateOf, heldClipCount, PLACE_SELECTORS, programUses, releaseClips, stepsOfTutorial } from './projectSteps'
import { sceneHasWork } from './session'
import { noteProblems, noteTestRun, noteTestsFinished, resetObserved } from './observed'
import type { TutorialContext } from './steps'
import { memoryTable } from '../../core/watchTable'
import { compile } from '../../plc/compile'
import { Aliases, aliasesOfProgram } from '../../plc/link/plcLink'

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
  it('cannot be made to select anything else by its argument', () => {
    expect(PLACE_SELECTORS['inspector-field']('a"] , body [x="')[0]).toBe('.inspector [data-param="a\\"] , body [x=\\""] input')
  })
})

describe('conditions', () => {
  it('checks retained replay samples without seeking, including event offsets and gaps', () => {
    const recording = { history: { start: 3, end: 9, count: 100 }, time: 6.12, expanded: false, preview: { gap: false }, review: { branch: false } }
    const sim = { flowFacts: { shown: () => [{ kind: 'dropped', t: 2 }, { kind: 'lost', t: 5 }, { kind: 'dropped', t: 7 }] } }
    const c = ctx({}, { recording, sim })
    const open = gateOf({ when: 'replayOpen' })
    const at = gateOf({ when: 'replayAt', event: 'dropped', occurrence: 2, offset: -1 })
    expect(open.done(c)).toBe(false)
    expect(at.done(c)).toBe(false)
    recording.expanded = true
    expect(open.done(c)).toBe(true)
    expect(at.done(c)).toBe(true)
    recording.review.branch = true
    expect(at.done(c)).toBe(false)
    recording.review.branch = false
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
    expect(programUses(`Msg := 'It$'s TON'; Other := "TON"; { TON }`, 'TON')).toBe(false)
    expect(programUses('Edge(CLK := Eye);', 'Edge(CLK')).toBe(true)
  })

  it('programUses ignores a timer name in a string and finds one after a quoted comment marker', async () => {
    const gate = gateOf({ when: 'programUses', name: 'TON' })
    const literal = ctx({ stProgram: "VAR Msg : STRING; END_VAR Msg := 'TON';", stScanMs: 10 })
    await vi.waitFor(() => expect(gate.waiting!(literal)).toMatch(/does not use TON/))
    expect(gate.done(literal)).toBe(false)
    const timer = ctx({ stProgram: "VAR Msg : STRING := '//'; Hold : TON; END_VAR Hold(IN := TRUE, PT := T#1s);", stScanMs: 10 })
    await vi.waitFor(() => expect(gate.done(timer)).toBe(true))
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
  it('leaves project tutorial steps without automatic actions', () => {
    const steps = stepsOfTutorial(tutorial, (name) => (name === 'a.png' ? 'QUJD' : null))
    for (const s of steps) expect(s.action ?? s.onEnter).toBeUndefined()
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
    const box = part('b', 'oip.box')
    step.begin!(ctx({}))
    expect(step.done!(ctx({}))).toBe(false)
    expect(step.actionsDone!()).toBe(0)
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
})

describe('sceneHasWork', () => {
  const scene = (types: string[]) => ({ parts: types.map((type) => ({ type })) })

  it('treats placed parts and code-first scenes with only a program as work, while a bare building is blank', () => {
    expect(sceneHasWork({ scene: scene(['building']), stProgram: '' })).toBe(false)
    expect(sceneHasWork({ scene: scene([]), stProgram: '  \n' })).toBe(false)
    expect(sceneHasWork({ scene: scene(['building', 'part']), stProgram: '' })).toBe(true)
    // The tour's program step replaces the scene's program without undo, so a program alone must count as work.
    expect(sceneHasWork({ scene: scene(['building']), stProgram: 'VAR x : BOOL; END_VAR' })).toBe(true)
  })
})
