// What the Add to Project dialog does with text (components/AddToProjectDialog.tsx): it makes the starter tutorial,
// reads a tutorial or a test that was pasted or dropped, and writes the prompt a person gives an AI assistant to have
// one written. A pasted file goes through the same checks as the agent tools save_tutorial and save_test, with the
// same warnings, so what an assistant with no connection to the app wrote is held to what a connected one is.
//
// Fetched with the dialog: nothing the first frame waits for imports this module.

import { defineMessages, t } from '../../core/i18n'
import { validateTestSpec, type TestSpec } from '../../core/project/projectTest'
import { isReadableTutorial, TUTORIAL_FORMAT, validateTutorial, type ProjectTutorial } from '../../core/project/projectTutorial'
import { projectGuide, unreachableInputs } from '../agent/tools'
import { unknownNames, vocabulary } from '../agent/tutorialTools'
import type { EditorStore } from '../store/store'

const M = defineMessages('addToProjectText', {
  notJson: 'This is not JSON. Paste the whole answer: one object, from its first { to its last }.',
  newerFormat: 'This tutorial is written for a newer version of the app (format {format}). This one reads format {reads}.',
  media: 'Step {n} shows a picture or a clip. A pasted tutorial cannot bring one: put the file in tutorials/images in the project folder first, or take the line out.',
  replacesTutorial: 'It replaces the tutorial "{id}" the project already has.',
  replacesTest: 'It replaces the test "{name}" the project already has.',
  testName: 'A test the project keeps needs a "name".',
  cannotKeep: 'This project cannot keep it here: it is view-only, or it is a shared project.',
})

export type Read<T> = { ok: true; value: T; warnings: string[] } | { ok: false; errors: string[] }

/**
 * The JSON object in `text`. An assistant often answers with the object inside a code block, or with a sentence
 * before it, so the text from the first `{` to the last `}` is what is read.
 */
export function jsonObjectIn(text: string): unknown {
  const from = text.indexOf('{')
  const to = text.lastIndexOf('}')
  if (from < 0 || to <= from) return undefined
  try {
    return JSON.parse(text.slice(from, to + 1)) as unknown
  } catch {
    return undefined
  }
}

/** A tutorial id no tutorial of the project has, starting from `id`: file names are not told apart by case everywhere. */
function freeTutorialId(store: EditorStore, id: string): string {
  const taken = new Set(store.projectTutorials().map((x) => x.id.toLowerCase()))
  if (!taken.has(id.toLowerCase())) return id
  for (let n = 2; ; n++) if (!taken.has(`${id}-${n}`.toLowerCase())) return `${id}-${n}`
}

/** The steps a new tutorial starts with: one of each kind of step, each saying what it is. */
const STARTER_STEPS: ProjectTutorial['steps'] = [
  { title: 'Welcome', text: 'This is the first step of a new tutorial.\n\nA step with nothing to wait for shows a Continue button.' },
  { title: 'Run the line', text: 'Press Play.\n\nThis step points at the Play button and moves on when the simulation is running.', spotlight: 'play', advance: { when: 'running' } },
  { title: 'Stop it', text: 'Press Stop.', spotlight: 'stop', advance: { when: 'stopped' } },
  { title: 'Done', text: 'That is a whole tutorial. Change these steps to teach what this project is for.' },
]

/**
 * A tutorial to start from, under `title`. Null when the title makes no tutorial (it is empty, or too long).
 * Its id is the title as a file name, and never one the project has.
 */
export function starterTutorial(store: EditorStore, title: string): ProjectTutorial | null {
  const checked = validateTutorial({ format: TUTORIAL_FORMAT, title: title.trim(), steps: STARTER_STEPS })
  if (!checked.ok || !isReadableTutorial(checked.tutorial)) return null
  return { ...checked.tutorial, id: freeTutorialId(store, checked.tutorial.id) }
}

/** Read a tutorial from pasted text, as save_tutorial checks one. */
export function readTutorialText(store: EditorStore, text: string): Read<ProjectTutorial> {
  const data = jsonObjectIn(text)
  if (data === undefined) return { ok: false, errors: [t(M.notJson)] }
  const checked = validateTutorial(data)
  if (!checked.ok) return { ok: false, errors: checked.errors }
  const tutorial = checked.tutorial
  if (!isReadableTutorial(tutorial)) return { ok: false, errors: [t(M.newerFormat, { format: String(tutorial.format), reads: TUTORIAL_FORMAT })] }
  const errors: string[] = []
  tutorial.steps.forEach((s, i) => {
    const missing = (s.image !== undefined && store.projectTutorialImage(s.image) === null) || (s.video !== undefined && store.projectTutorialImage(s.video) === null)
    if (missing) errors.push(t(M.media, { n: i + 1 }))
  })
  if (errors.length > 0) return { ok: false, errors }
  const warnings = unknownNames(store, tutorial, 'person')
  if (store.projectTutorials().some((x) => x.id.toLowerCase() === tutorial.id.toLowerCase())) warnings.unshift(t(M.replacesTutorial, { id: tutorial.id }))
  return { ok: true, value: tutorial, warnings }
}

/** Read a test from pasted text, as save_test checks one. */
export function readTestText(store: EditorStore, text: string): Read<TestSpec> {
  const data = jsonObjectIn(text)
  if (data === undefined) return { ok: false, errors: [t(M.notJson)] }
  const checked = validateTestSpec(data)
  if (!checked.ok) return { ok: false, errors: checked.errors }
  const spec = checked.spec
  if (!spec.name) return { ok: false, errors: [t(M.testName)] }
  const warnings = unreachableInputs(store, spec.inputs ?? [])
  if (store.projectTests().some((x) => x.name === spec.name)) warnings.unshift(t(M.replacesTest, { name: spec.name }))
  return { ok: true, value: spec, warnings }
}

/** Keep a tutorial in the project and bring its panel forward. An error text when the project cannot keep one. */
export function keepTutorial(store: EditorStore, tutorial: ProjectTutorial): string | null {
  if (!store.saveProjectTutorial(tutorial)) return t(M.cannotKeep)
  store.revealPanel('lesson')
  return null
}

/** Keep a test in the project. An error text when the project cannot keep one. */
export function keepTest(store: EditorStore, spec: TestSpec): string | null {
  return store.saveProjectTest(spec) ? null : t(M.cannotKeep)
}

// ── the prompt ──────────────────────────────────────────────────────────────────────────────────
// Written for an assistant that has no connection to the app: it is told the format, given what the open project
// holds, and asked to answer with the one object the dialog reads. The guide's sections are the ones the agent tools
// hand out (get_guide), so both kinds of assistant work from the same description.

/** the program is quoted up to this many characters: past it a chat assistant's answer gets worse, not better */
const PROGRAM_QUOTED_MAX = 24_000

/** One `## heading` section of the guide, with its heading, or '' when the guide has none of that name. */
export function guideSection(guide: string, heading: string): string {
  const from = guide.indexOf(`## ${heading}`)
  if (from < 0 || (from > 0 && guide[from - 1] !== '\n')) return ''
  const next = guide.indexOf('\n## ', from + 1)
  return (next < 0 ? guide.slice(from) : guide.slice(from, next)).trimEnd()
}

function projectFacts(store: EditorStore): string[] {
  const guide = projectGuide(store)
  const s = store.getState()
  const program = s.stProgram.length > PROGRAM_QUOTED_MAX ? `${s.stProgram.slice(0, PROGRAM_QUOTED_MAX)}\n(* the rest is left out *)` : s.stProgram
  const tests = store.projectTests().map((x) => x.name ?? '(unnamed)')
  return [
    guideSection(guide, 'What is in the scene now'),
    '',
    guideSection(guide, 'PLC tags in this scene'),
    '',
    '## The program',
    '',
    program.trim() === '' ? 'The project has no program yet.' : `\`\`\`\n${program}\n\`\`\``,
    '',
    '## The tests the project keeps',
    '',
    tests.length === 0 ? 'None.' : tests.map((name) => `- ${name}`).join('\n'),
  ]
}

const PROMPT_HEAD = [
  'This is for a project in Open Industry Project, a simulator of conveyor lines. Its PLC program is IEC 61131-3 Structured Text.',
  'You have no connection to the app. Answer with one JSON object in a code block and nothing else: the person pastes your answer into the app, which checks it and says what it got wrong.',
]

/** The prompt that has an assistant write a tutorial for the open project. */
export function tutorialPrompt(store: EditorStore): string {
  const example = { format: TUTORIAL_FORMAT, title: 'Run the line', summary: 'Start the line and stop it.', steps: STARTER_STEPS }
  return [
    'Write a tutorial for the project described below.',
    ...PROMPT_HEAD,
    'The person works through the tutorial in the app and does every step themselves. A step points at a place in the app and waits for a condition. It never acts for the person.',
    'Do not use `image` or `video`: a pasted tutorial cannot bring a file.',
    '',
    '## What the tutorial should teach',
    '',
    '(write it here)',
    '',
    '## The format',
    '',
    '```json',
    JSON.stringify(vocabulary(), null, 1),
    '```',
    '',
    '## An example',
    '',
    '```json',
    JSON.stringify(example, null, 1),
    '```',
    '',
    ...projectFacts(store),
  ].join('\n')
}

/** The prompt that has an assistant write a test for the open project. */
export function testPrompt(store: EditorStore): string {
  return [
    'Write a test for the project described below. A test states what a working line does, as checks on its tags and on the world.',
    ...PROMPT_HEAD,
    'Give the test a `name`. Where the text below speaks of `run_test` and `manage_test`, those are tools you do not have here: the person runs and keeps the test in the app.',
    '',
    '## What the test should prove',
    '',
    '(write it here)',
    '',
    guideSection(projectGuide(store), 'Writing tests'),
    '',
    ...projectFacts(store),
  ].join('\n')
}
