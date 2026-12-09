// The agent tools for a project's tutorials (docs/project-tutorials.md). A tutorial is data, so an agent writes one as
// JSON and the app checks it: the format first (core/project/projectTutorial.ts), then what the steps name against the
// open project, since a step that waits on a tag the program does not have never moves on.

import { isReadableTutorial, TUTORIAL_CONDITIONS, TUTORIAL_FORMAT, TUTORIAL_ON_OPEN, TUTORIAL_PLACE_OPTIONS, TUTORIAL_PLACES, tutorialPartRefs, validateTutorial, type ProjectTutorial } from '../../core/project/projectTutorial'
import type { EditorStore } from '../store/store'
import { programUses } from '../tutorial/projectSteps'
import { AgentToolError, assertEditable, str, type AgentTool } from './toolKit'

const CANNOT_KEEP = 'this editor cannot keep tutorials (it is view-only, or in a shared project, which carries none)'

/** The format in brief, for an agent that has not read the guide: what a tutorial file holds and the two fixed lists. */
export function vocabulary(): Record<string, unknown> {
  return {
    format: TUTORIAL_FORMAT,
    tutorial: `{ format, id, title, summary?, onOpen?, start?: { program }, steps: [...] }. \`start.program\` is the whole program text the lesson begins from; Start and Restart put it back. \`onOpen\` is what the project does with the tutorial when it opens: ${TUTORIAL_ON_OPEN.join(', ')} (offer without it; start begins it at once, for a project that is the lesson).`,
    step: '{ title, text, spotlight?, advance? | question?, view?: { parts: [placed part ids or names] }, image? | video?, dim?: false }. `image` (.png, .jpg, .webp, .gif, up to 2 MB) and `video` (.mp4, .webm, up to 8 MB, played by the person) name a file already in tutorials/images/ in the project folder. A step with neither `advance` nor `question` has a Continue button.',
    text: 'Plain text. A blank line starts a paragraph, `**word**` marks something the person types, `[phrase](part:Name)` or `[phrase](part:Name#node)` makes the phrase a button that marks that placed part (or one node of it) in the viewport, a paragraph of Structured Text shows as code, and a paragraph whose every line starts with a number or a dash shows as a list.',
    places: Object.fromEntries(Object.entries(TUTORIAL_PLACES).map(([name, arg]) => [name, arg === null ? 'no argument: write the name as a string' : `{ place: '${name}', ${arg}: '...'${(TUTORIAL_PLACE_OPTIONS[name as keyof typeof TUTORIAL_PLACES] ?? []).map((o) => `, ${o}?: '...'`).join('')} }`])),
    conditions: Object.fromEntries(Object.entries(TUTORIAL_CONDITIONS).map(([when, fields]) => [when, Object.entries(fields).map(([k, f]) => `${k}${f.required ? '' : '?'}`)])),
    question: "{ choices: ['...', '...'], answer: <index from 0>, explain?: '...' }",
    rule: 'A step never acts for the person: no selectors, scripts or actions. Grade the work with `testsPassed` and tests kept by save_test.',
  }
}

/**
 * What the tutorial names that the open project does not have. These are warnings, not refusals: a lesson can name a
 * variable the student is about to write.
 */
export function unknownNames(store: EditorStore, tutorial: ProjectTutorial, reader: 'agent' | 'person' = 'agent'): string[] {
  // an agent is told which tool keeps a test, and a person is not shown a tool's name
  const keeps = reader === 'agent' ? ' (save_test keeps one)' : ''
  const s = store.getState()
  const parts = s.scene.parts
  const packages = new Set([...s.userPackages, ...s.bundledPackages].map((p) => p.id))
  const params = new Set<string>()
  for (const p of parts) for (const key of Object.keys((p.params as Record<string, unknown> | undefined) ?? {})) params.add(key)
  for (const pkg of [...s.userPackages, ...s.bundledPackages]) for (const key of Object.keys(pkg.params ?? {})) params.add(key)
  const tests = new Set((store.projectTests() ?? []).map((t) => t.name))
  const programs = [s.stProgram, tutorial.start?.program ?? '']
  const inProgram = (name: string): boolean => programs.some((source) => programUses(source, name))
  const placed = (name: string): boolean => parts.some((p) => p.id === name || p.name === name)
  const out: string[] = []
  /** what is wrong with a node named on a placed part, or null */
  const nodeMissing = (name: string, node: string): string | null => {
    const part = parts.find((p) => p.id === name || p.name === name)
    const pkg = part?.type === 'part' ? [...s.userPackages, ...s.bundledPackages].find((k) => k.id === part.packageId) : undefined
    const nodes = pkg?.geometry?.kind === 'rig' ? pkg.geometry.links.filter((l) => !l.hidden).map((l) => l.name) : []
    return part && !nodes.includes(node) ? `'${name}' has no node '${node}', so the marker stays on the part. Its nodes: ${nodes.join(', ') || 'none'}` : null
  }
  tutorial.steps.forEach((step, i) => {
    const at = `step ${i + 1} "${step.title}"`
    for (const name of step.view?.parts ?? []) if (!placed(name)) out.push(`${at}: view names '${name}', which is not a placed part's id or name`)
    const spot = typeof step.spotlight === 'object' ? step.spotlight : undefined
    if (spot?.place === 'inspector-field' && spot.param !== undefined && !params.has(spot.param)) out.push(`${at}: no part has a parameter '${spot.param}'`)
    if (spot?.place === 'part-card' && spot.part !== undefined && !packages.has(spot.part)) out.push(`${at}: the catalog has no part '${spot.part}'`)
    if (spot?.place === 'placed-part' && spot.name !== undefined && !placed(spot.name)) out.push(`${at}: spotlight names '${spot.name}', which is not a placed part's id or name`)
    if (spot?.place === 'placed-part' && spot.name !== undefined && spot.node !== undefined) {
      const missing = nodeMissing(spot.name, spot.node)
      if (missing !== null) out.push(`${at}: ${missing}`)
    }
    for (const ref of tutorialPartRefs(step.text)) {
      if (!placed(ref.name)) out.push(`${at}: the text's "${ref.text}" names '${ref.name}', which is not a placed part's id or name, so pressing it marks nothing`)
      const missing = ref.node !== undefined ? nodeMissing(ref.name, ref.node) : null
      if (missing !== null) out.push(`${at}: the text's "${ref.text}": ${missing}`)
    }
    if (spot?.place === 'program-text' && spot.text !== undefined && !programs.some((source) => source.toLowerCase().includes(spot.text!.toLowerCase())))
      out.push(`${at}: neither the program nor the tutorial's starting program contains '${spot.text}', so nothing is ringed until the person writes it`)
    const a = step.advance
    if (!a) return
    if ((a.when === 'partPlaced' || a.when === 'partSelected' || a.when === 'partOpened' || a.when === 'paramValue') && a.part !== undefined && !packages.has(a.part)) out.push(`${at}: '${a.part}' is not a part id in this project`)
    if (a.when === 'paramValue' && !params.has(a.param)) out.push(`${at}: no part has a parameter '${a.param}'`)
    if (a.when === 'tagValue' && !inProgram(a.tag)) out.push(`${at}: the program does not name '${a.tag}' yet`)
    if (a.when === 'tagSequence') for (const tag of a.tags) if (!inProgram(tag)) out.push(`${at}: the program does not name '${tag}' yet`)
    if (a.when === 'testsPassed' && a.test !== undefined && !tests.has(a.test)) out.push(`${at}: the project keeps no test named '${a.test}'${keeps}`)
    if (a.when === 'testsPassed' && a.test === undefined && tests.size === 0) out.push(`${at}: the project keeps no tests${keeps}`)
  })
  return out
}

const titles = (store: EditorStore): { id: string; title: string }[] => store.projectTutorials().map((t) => ({ id: t.id, title: t.title }))

export const listTutorials: AgentTool = {
  name: 'list_tutorials',
  description:
    'List the tutorials the project carries, each in full, with the tutorial format in brief (`format`): the fields, ' +
    'the places a step can point at and the conditions that move a step on. Read this before save_tutorial.',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ({ store }) => ({ tutorials: store.projectTutorials(), format: vocabulary() }),
}

export const saveTutorial: AgentTool = {
  name: 'save_tutorial',
  description:
    'Keep a tutorial in the project: a lesson the person works through in the Lesson panel, doing each step ' +
    'themselves. One of the same `id` is replaced. It is data only: a step names a place and a condition from the ' +
    "fixed lists (list_tutorials gives them), or asks a question. For a programming lesson give `start.program` (the " +
    'skeleton the student begins from), point at lines with the `program-text` place, state what the student has to ' +
    'write and show a new block on a different example and not the answer, and end on `testsPassed` with ' +
    'a test kept by save_test, which states what a working program does. `warnings` lists what the steps name that ' +
    'the open project does not have. Not an undo step.',
  inputSchema: {
    type: 'object',
    properties: { tutorial: { type: 'object', description: '{ format: 1, id, title, summary?, onOpen?, start?: { program }, steps: [{ title, text, spotlight?, advance?, question?, view?, dim? }] }' } },
    required: ['tutorial'],
    additionalProperties: false,
  },
  run: ({ store }, args) => {
    assertEditable(store)
    const checked = validateTutorial(args.tutorial)
    if (!checked.ok) throw new AgentToolError(checked.errors.join('; '))
    const tutorial = checked.tutorial
    if (!isReadableTutorial(tutorial)) throw new AgentToolError(`'format' must be ${TUTORIAL_FORMAT}`)
    if (tutorial.steps.some((s) => (s.image !== undefined && store.projectTutorialImage(s.image) === null) || (s.video !== undefined && store.projectTutorialImage(s.video) === null)))
      throw new AgentToolError('a step shows a picture or a clip the project does not have: put the file in tutorials/images/ in the project folder first')
    if (!store.saveProjectTutorial(tutorial)) throw new AgentToolError(CANNOT_KEEP)
    const warnings = unknownNames(store, tutorial)
    return { id: tutorial.id, tutorials: titles(store), ...(warnings.length > 0 ? { warnings } : {}) }
  },
}

export const deleteTutorial: AgentTool = {
  name: 'delete_tutorial',
  description: 'Remove a tutorial from the project by its id (list_tutorials lists them).',
  inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'], additionalProperties: false },
  run: ({ store }, args) => {
    assertEditable(store)
    const id = str(args, 'id')
    if (!store.projectTutorials().some((t) => t.id === id)) throw new AgentToolError(`the project has no tutorial '${id}'`)
    if (!store.deleteProjectTutorial(id)) throw new AgentToolError(CANNOT_KEEP)
    return { tutorials: titles(store) }
  },
}
