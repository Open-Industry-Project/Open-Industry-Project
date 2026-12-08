import { describe, expect, it, vi } from 'vitest'
import { validateTutorial } from '../../core/project/projectTutorial'
import { EditorStore } from '../store/store'
import { guideSection, jsonObjectIn, keepTest, keepTutorial, readTestText, readTutorialText, starterTutorial, testPrompt, tutorialPrompt } from './addToProjectText'

// the in-app test runner loads jolt-physics/wasm, which the node env cannot resolve (agent/tools.ts imports it)
vi.mock('./projectTestsRun', () => ({ runProjectTests: vi.fn() }))

const TUTORIAL = {
  format: 1,
  title: 'Run the line',
  steps: [
    { title: 'Start', text: 'Press Play.', spotlight: 'play', advance: { when: 'running' } },
    { title: 'Done', text: 'It runs.' },
  ],
}
const TEST = { name: 'Motor starts', duration: 2, checks: [{ tag: 'Motor', at: 1, equals: true }] }

describe('adding a tutorial or a test to the project from text', () => {
  it('finds the object in an answer that wraps it', () => {
    expect(jsonObjectIn('{"a":1}')).toEqual({ a: 1 })
    expect(jsonObjectIn('Here it is:\n```json\n{"a":{"b":2}}\n```\nSay if it needs more.')).toEqual({ a: { b: 2 } })
    expect(jsonObjectIn('no object here')).toBeUndefined()
    expect(jsonObjectIn('{ not json }')).toBeUndefined()
  })

  it('the starter is a tutorial the format accepts, under an id the project does not have', () => {
    const store = new EditorStore()
    const first = starterTutorial(store, '  My tutorial ')!
    expect(first.title).toBe('My tutorial')
    expect(validateTutorial(first).ok).toBe(true)
    expect(keepTutorial(store, first)).toBeNull()
    expect(store.projectTutorials().map((x) => x.id)).toEqual([first.id])
    // the same title again makes a second tutorial, and replaces nothing
    const second = starterTutorial(store, 'My tutorial')!
    expect(second.id).not.toBe(first.id)
    expect(keepTutorial(store, second)).toBeNull()
    expect(store.projectTutorials().length).toBe(2)
    expect(starterTutorial(store, '   ')).toBeNull()
  })

  it('reads a pasted tutorial as save_tutorial checks one', () => {
    const store = new EditorStore()
    const read = readTutorialText(store, `\`\`\`json\n${JSON.stringify(TUTORIAL)}\n\`\`\``)
    expect(read.ok && read.value.steps.length).toBe(2)
    expect(read.ok && read.warnings).toEqual([])
    expect(readTutorialText(store, 'Sure! I can help with that.')).toEqual({ ok: false, errors: [expect.stringMatching(/not JSON/)] })
    // what the format refuses is refused here, in its own words
    const acting = readTutorialText(store, JSON.stringify({ ...TUTORIAL, steps: [{ title: 'x', text: 'y', action: 'click' }] }))
    expect(acting.ok).toBe(false)
    expect(!acting.ok && acting.errors.join(' ')).toMatch(/action/)
    // a pasted tutorial cannot bring a picture
    const pictured = readTutorialText(store, JSON.stringify({ ...TUTORIAL, steps: [{ title: 'x', text: 'y', image: 'a.png' }] }))
    expect(!pictured.ok && pictured.errors.join(' ')).toMatch(/Step 1 shows a picture/)
    // what a step names that the project does not have is a warning, and so is replacing one
    const named = readTutorialText(store, JSON.stringify({ ...TUTORIAL, steps: [{ title: 'x', text: 'y', advance: { when: 'testsPassed', test: 'Nope' } }] }))
    expect(named.ok && named.warnings.join(' ')).toMatch(/Nope/)
    // a person is not shown the name of an agent's tool
    expect(named.ok && named.warnings.join(' ')).not.toMatch(/save_test/)
    if (read.ok) keepTutorial(store, read.value)
    const again = readTutorialText(store, JSON.stringify(TUTORIAL))
    expect(again.ok && again.warnings[0]).toMatch(/replaces the tutorial/)
  })

  it('reads a pasted test as save_test checks one', () => {
    const store = new EditorStore()
    const read = readTestText(store, JSON.stringify(TEST))
    expect(read.ok && read.value.name).toBe('Motor starts')
    expect(readTestText(store, JSON.stringify({ ...TEST, name: undefined })).ok).toBe(false)
    expect(readTestText(store, JSON.stringify({ ...TEST, duration: -1 })).ok).toBe(false)
    if (read.ok) expect(keepTest(store, read.value)).toBeNull()
    expect(store.projectTests().map((x) => x.name)).toEqual(['Motor starts'])
    const again = readTestText(store, JSON.stringify(TEST))
    expect(again.ok && again.warnings[0]).toMatch(/replaces the test/)
  })

  it('a view-only project keeps neither, and says so', () => {
    const store = new EditorStore()
    const tutorial = starterTutorial(store, 'T')!
    store.setReadOnly(true)
    expect(keepTutorial(store, tutorial)).toMatch(/cannot keep/)
    expect(keepTest(store, TEST as never)).toMatch(/cannot keep/)
  })

  it('takes one section of the guide by its heading', () => {
    const guide = '# G\n\n## One\n\na\n\n### Under one\n\nb\n\n## Two\n\nc\n'
    expect(guideSection(guide, 'One')).toBe('## One\n\na\n\n### Under one\n\nb')
    expect(guideSection(guide, 'Two')).toBe('## Two\n\nc')
    expect(guideSection(guide, 'Three')).toBe('')
  })

  it('the prompts carry the format, the project and where to write the ask', () => {
    const store = new EditorStore()
    store.saveProjectTest(TEST as never)
    const tutorial = tutorialPrompt(store)
    expect(tutorial).toContain('## What the tutorial should teach')
    expect(tutorial).toContain('"testsPassed"')
    expect(tutorial).toContain('"placed-part"')
    expect(tutorial).toContain('- Motor starts')
    // the example in the prompt is itself a tutorial the dialog would take
    const example = /## An example\n\n```json\n([\s\S]*?)\n```/.exec(tutorial)![1]!
    expect(readTutorialText(store, example).ok).toBe(true)
    const test = testPrompt(store)
    expect(test).toContain('## What the test should prove')
    expect(test).toContain('## Writing tests')
    expect(test).toContain('"checks"')
  })
})
