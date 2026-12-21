// Agent tools for project tutorials and interactive walkthroughs (docs/project-tutorials.md).

import {
  isReadableTutorial,
  TUTORIAL_CONDITION_CHOICES,
  TUTORIAL_CONDITIONS,
  TUTORIAL_CONTROLS,
  TUTORIAL_FORMAT,
  TUTORIAL_IMPORT_CHOICES,
  TUTORIAL_ON_OPEN,
  TUTORIAL_PLACE_OPTIONS,
  TUTORIAL_PLACES,
  tutorialPartRefs,
  validateAdvance,
  validateTutorial,
  type ProjectTutorial,
} from '../../core/project/projectTutorial'
import type { EditorStore } from '../store/store'
import { lessonView } from '../tutorial/lessonView'
import { programUses } from '../tutorial/projectSteps'
import { lastWalkthroughEnd, showWalkthrough, walkthrough, walkthroughRefusal, WALKTHROUGH_ID, WALKTHROUGH_RUNS, type WalkthroughRun } from '../tutorial/walkthrough'
import { AgentToolError, assertEditable, str, type AgentTool } from './toolKit'

const CANNOT_KEEP = 'this editor cannot keep tutorials (it is view-only, or in a shared project, which carries none)'

export function vocabulary(): Record<string, unknown> {
  return {
    format: TUTORIAL_FORMAT,
    tutorial: `{ format, id, title, summary?, onOpen?, start?: { program }, steps: [...] }. \`start.program\` is the whole program text the lesson begins from; Start and Restart put it back. \`onOpen\` is what the project does with the tutorial when it opens: ${TUTORIAL_ON_OPEN.join(', ')} (offer without it; start begins it at once, for a project that is the lesson).`,
    step: '{ title, text, spotlight?, advance? | question? | actions?: [2 to 8 of { text, spotlight?, advance }] for a step that asks for several things in order, view?: { parts: [placed part ids or names] }, image? | video?, dim?: false }. `image` (.png, .jpg, .webp, .gif, up to 2 MB) and `video` (.mp4, .webm, up to 8 MB, played by the person) name a file already in tutorials/images/ in the project folder. A step with neither `advance` nor `question` has a Continue button.',
    text: 'Plain text. A blank line starts a paragraph, `**word**` marks something the person types, `[phrase](part:Name)` or `[phrase](part:Name#node)` makes the phrase a button that marks that placed part (or one node of it) in the viewport, a paragraph of Structured Text shows as code, and a paragraph whose every line starts with a number or a dash shows as a list.',
    places: Object.fromEntries(Object.entries(TUTORIAL_PLACES).map(([name, arg]) => [name, arg === null ? 'no argument: write the name as a string' : `{ place: '${name}', ${arg}: '...'${(TUTORIAL_PLACE_OPTIONS[name as keyof typeof TUTORIAL_PLACES] ?? []).map((o) => `, ${o}?: '...'`).join('')} }`])),
    controls: { ...TUTORIAL_CONTROLS },
    conditions: Object.fromEntries(Object.entries(TUTORIAL_CONDITIONS).map(([when, fields]) => [when, Object.entries(fields).map(([k, f]) => `${k}${f.required ? '' : '?'}`)])),
    conditionChoices: { ...TUTORIAL_CONDITION_CHOICES },
    replay: 'replayOpen waits for the timeline. replayAt takes time in simulation seconds OR event with optional occurrence (1-based, in visible log order) and signed offset in seconds. Default tolerance is 0.15 s. replayLive waits for a return from preview. Use any of these condition objects as run in show_walkthrough for navigation on a button press.',
    importChoices: [...TUTORIAL_IMPORT_CHOICES],
    question: "{ choices: ['...', '...'], answer: <index from 0>, explain?: '...' }",
    rule: "A tutorial's step never acts for the person: it holds no selector and no script, and its `actions` are what the person does, each checked by a condition. Grade the work with `testsPassed` and tests kept by manage_test. Only a walkthrough (show_walkthrough) may operate the run, with `run`; manage_tutorial turns that into a wait.",
  }
}

export function unknownNames(store: EditorStore, tutorial: ProjectTutorial, reader: 'agent' | 'person' = 'agent'): string[] {
  const keeps = reader === 'agent' ? ' (manage_test keeps one)' : ''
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
    for (const one of [step.spotlight, ...(step.actions ?? []).map((x) => x.spotlight)]) {
      if (typeof one !== 'object') continue
      if (one.place === 'inspector-field' && one.param !== undefined && !params.has(one.param)) out.push(`${at}: no part has a parameter '${one.param}'`)
      if ((one.place === 'part-card' || one.place === 'part-edit') && one.part !== undefined && !packages.has(one.part)) out.push(`${at}: the catalog has no part '${one.part}'`)
    }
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
    for (const a of [...(step.advance ? [step.advance] : []), ...(step.actions ?? []).map((x) => x.advance)]) {
      if ((a.when === 'partPlaced' || a.when === 'partSelected' || a.when === 'partOpened' || a.when === 'paramValue' || a.when === 'markValue' || a.when === 'gripValue' || a.when === 'magazineValue') && a.part !== undefined && !packages.has(a.part))
        out.push(`${at}: '${a.part}' is not a part id in this project`)
      if (a.when === 'paramValue' && !params.has(a.param)) out.push(`${at}: no part has a parameter '${a.param}'`)
      if (a.when === 'tagValue' && !inProgram(a.tag)) out.push(`${at}: the program does not name '${a.tag}' yet`)
      if (a.when === 'tagSequence') for (const tag of a.tags) if (!inProgram(tag)) out.push(`${at}: the program does not name '${tag}' yet`)
      if (a.when === 'testsPassed' && a.test !== undefined && !tests.has(a.test)) out.push(`${at}: the project keeps no test named '${a.test}'${keeps}`)
      if (a.when === 'testsPassed' && a.test === undefined && tests.size === 0) out.push(`${at}: the project keeps no tests${keeps}`)
    }
  })
  return out
}

const RUN_WAIT = { play: 'running', pause: 'paused', stop: 'stopped' } as const

export function takeRuns(steps: unknown): { steps: unknown; runs: (WalkthroughRun | undefined)[] } {
  if (!Array.isArray(steps)) return { steps, runs: [] }
  const runs: (WalkthroughRun | undefined)[] = []
  const bare = steps.map((s: unknown, i) => {
    if (s === null || typeof s !== 'object' || !('run' in s)) {
      runs.push(undefined)
      return s
    }
    const { run, ...rest } = s as Record<string, unknown>
    if (run !== null && typeof run === 'object') {
      const errors: string[] = []
      const target = validateAdvance(run, `step ${i + 1}.run`, errors)
      if (!target || (target.when !== 'replayOpen' && target.when !== 'replayAt' && target.when !== 'replayLive'))
        throw new AgentToolError(errors.join('; ') || 'A replay run needs replayOpen, replayAt or replayLive')
      runs.push(target)
    } else {
      if (!(WALKTHROUGH_RUNS as readonly unknown[]).includes(run)) throw new AgentToolError(`step ${i + 1}: 'run' must be one of ${WALKTHROUGH_RUNS.join(', ')} or a replay condition`)
      runs.push(run as WalkthroughRun)
    }
    if (i === 0) throw new AgentToolError("step 1: 'run' happens on the press that moves onto the step, and the first step comes up with none: put it on a later step")
    const before = steps[i - 1] as Record<string, unknown> | null
    if (before !== null && typeof before === 'object' && ('advance' in before || 'question' in before || 'actions' in before))
      throw new AgentToolError(`step ${i + 1}: 'run' happens on step ${i}'s Continue button, and step ${i} moves on by its ${'advance' in before ? 'advance' : 'question' in before ? 'question' : 'actions'}`)
    return rest
  })
  return { steps: bare, runs }
}

export function runsAsWaits(steps: unknown): unknown {
  const { steps: bare, runs } = takeRuns(steps)
  if (!runs.some((r) => r !== undefined)) return bare
  return (bare as unknown[]).map((s, i) => {
    const next = runs[i + 1]
    return next === undefined ? s : { ...(s as Record<string, unknown>), advance: typeof next === 'object' ? next : { when: RUN_WAIT[next] }, dim: false }
  })
}

const titles = (store: EditorStore): { id: string; title: string }[] => store.projectTutorials().map((t) => ({ id: t.id, title: t.title }))

export const listTutorials: AgentTool = {
  name: 'list_tutorials',
  description: 'List kept project tutorials and return the tutorial/walkthrough step format (`format`: places, controls, conditions, replay rules).',
  inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  run: ({ store }) => ({ tutorials: store.projectTutorials(), format: vocabulary() }),
}

export const manageTutorial: AgentTool = {
  name: 'manage_tutorial',
  description: 'Save or delete a project tutorial (not an undo step). Call list_tutorials first for the schema and fixed places/conditions.',
  inputSchema: {
    type: 'object',
    properties: {
      action: { type: 'string', enum: ['save', 'delete'] },
      tutorial: { type: 'object', description: 'save: tutorial JSON { format: 1, id, title, start?, steps }' },
      id: { type: 'string', description: 'delete: tutorial id' },
    },
    required: ['action'],
    additionalProperties: false,
  },
  run: ({ store }, args) => {
    assertEditable(store)
    const action = str(args, 'action')
    if (action === 'delete') {
      const id = str(args, 'id')
      if (!store.projectTutorials().some((t) => t.id === id)) throw new AgentToolError(`the project has no tutorial '${id}'`)
      if (!store.deleteProjectTutorial(id)) throw new AgentToolError(CANNOT_KEEP)
      return { tutorials: titles(store) }
    }
    if (action === 'save') {
      const given = args.tutorial
      const checked = validateTutorial(given !== null && typeof given === 'object' && 'steps' in given ? { ...given, steps: runsAsWaits(given.steps) } : given)
      if (!checked.ok) throw new AgentToolError(checked.errors.join('; '))
      const tutorial = checked.tutorial
      if (!isReadableTutorial(tutorial)) throw new AgentToolError(`'format' must be ${TUTORIAL_FORMAT}`)
      if (tutorial.steps.some((s) => (s.image !== undefined && store.projectTutorialImage(s.image) === null) || (s.video !== undefined && store.projectTutorialImage(s.video) === null))) {
        throw new AgentToolError('a step shows a picture or a clip the project does not have: put the file in tutorials/images/ in the project folder first')
      }
      if (!store.saveProjectTutorial(tutorial)) throw new AgentToolError(CANNOT_KEEP)
      const warnings = unknownNames(store, tutorial)
      return { id: tutorial.id, tutorials: titles(store), ...(warnings.length > 0 ? { warnings } : {}) }
    }
    throw new AgentToolError(`unknown tutorial action '${action}'`)
  },
}

export const showWalkthroughTool: AgentTool = {
  name: 'show_walkthrough',
  description:
    'Show a temporary step-by-step walkthrough in the Lesson panel (nothing saved). Uses the step format from list_tutorials, plus optional `run` ("play"/"pause"/"stop" or replay condition) on later steps.',
  inputSchema: {
    type: 'object',
    properties: {
      title: { type: 'string' },
      steps: { type: 'array', items: { type: 'object' }, description: '1 to 200 walkthrough steps' },
    },
    required: ['title', 'steps'],
    additionalProperties: false,
  },
  run: ({ store }, args) => {
    const steps = args.steps
    if (Array.isArray(steps) && steps.some((s) => s !== null && typeof s === 'object' && ('image' in s || 'video' in s))) {
      throw new AgentToolError('a walkthrough shows no picture or clip: point at the thing itself with `spotlight` or `view`')
    }
    const taken = takeRuns(steps)
    const checked = validateTutorial({ format: TUTORIAL_FORMAT, id: 'walkthrough', title: args.title, steps: taken.steps })
    if (!checked.ok) throw new AgentToolError(checked.errors.join('; '))
    const tutorial = checked.tutorial
    if (!isReadableTutorial(tutorial)) throw new AgentToolError(`'format' must be ${TUTORIAL_FORMAT}`)
    const refused = walkthroughRefusal()
    if (refused !== null) throw new AgentToolError(refused)
    showWalkthrough(tutorial, taken.runs)
    const warnings = unknownNames(store, tutorial)
    return { shown: tutorial.title, steps: tutorial.steps.length, ...(warnings.length > 0 ? { warnings } : {}) }
  },
}

export function walkthroughContext(): Record<string, unknown> | null {
  const shown = walkthrough()
  if (shown !== null) {
    const view = lessonView()
    const at = view !== null && view.id === WALKTHROUGH_ID ? view : null
    return {
      title: shown.tutorial.title,
      showing: true,
      ...(at !== null ? { step: at.index + 1, of: at.steps.length, stepTitle: at.steps[at.index]?.title, ...(at.waiting !== null ? { waitingFor: at.waiting } : {}) } : {}),
    }
  }
  const ended = lastWalkthroughEnd()
  return ended === null ? null : { title: ended.title, showing: false, ended: ended.end, onStep: ended.step + 1 }
}
