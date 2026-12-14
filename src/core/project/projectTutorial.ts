// A project's tutorials (docs/project-tutorials.md): walkthroughs a project carries, so a course can hand out one
// file that teaches a task in the scene it comes with. A tutorial is data only. A step names a place in the app from
// a fixed list and a condition from a fixed list, never a selector, a script or an action, so opening a downloaded
// tutorial runs nothing of its author's. A step may also name placed parts for the camera to frame. That moves the
// view and nothing else: it edits nothing and operates nothing.
//
// In a folder (and so in a zipped .oip) each tutorial is a file, and each picture a file beside them:
//
//   tutorials/<id>.tutorial.json
//   tutorials/images/<name>.png        a picture, or a short clip (<name>.mp4, <name>.webm)
//   project.json    "tutorials": ["tutorials/<id>.tutorial.json"]
//
// In memory and in a document that is one JSON text, a tutorial carries its `id` and the pictures are base64 in
// `tutorialImages`.
//
// This module is the shape and its validation. What a place points at and how a condition is tested are the
// editor's (editor/tutorial/projectSteps.ts).

import { base64ToBytes } from '../parts/partAssets'
import { FLOW_FACT_KINDS, type FlowFactKind } from '../flow/eventRules'

/** the tutorial file format this build reads; a file says which it is in `format` */
export const TUTORIAL_FORMAT = 1

/** A value a condition compares against: what a tag or a parameter holds. */
export type TutorialValue = boolean | number | string

/**
 * The places a step can spotlight, and the one argument some take. A name here is the app's own word for a region
 * of its window. The editor maps each to what is on screen (projectSteps.ts PLACE_SELECTORS).
 */
export const TUTORIAL_PLACES = {
  play: null,
  pause: null,
  record: null,
  replay: null,
  'replay-timeline': null,
  'replay-play': null,
  'replay-speed': null,
  'replay-live': null,
  stop: null,
  help: null,
  viewport: null,
  scene: null,
  inspector: null,
  parts: null,
  plc: null,
  problems: null,
  'import-part': null,
  /** one choice of the Import part menu, by its name ({@link TUTORIAL_IMPORT_CHOICES}); the Import part button while the menu is shut */
  'import-choice': 'choice',
  /** the Scene button that closes the Part Editor */
  'close-part': null,
  /** one tab of the Parts catalog, by its name */
  'parts-tab': 'tab',
  /** one card of the Parts catalog, by the part's id */
  'part-card': 'part',
  /** the pencil on a part's card, which opens the part in the Part Editor */
  'part-edit': 'part',
  /** one field of the Inspector, by the parameter's key */
  'inspector-field': 'param',
  /** the first line of the program in the PLC panel that contains this text: a declaration, a call, a statement */
  'program-text': 'text',
  /** a part placed in the scene, by its name or its id: a marker sits on it in the viewport */
  'placed-part': 'name',
  /** one control of the Inspector that is not a parameter's field, by its name ({@link TUTORIAL_CONTROLS}): a button
   *  or a section of the Part Editor, or of a part's Assembly */
  'inspector-control': 'control',
} as const satisfies Record<string, 'tab' | 'part' | 'param' | 'text' | 'name' | 'control' | 'choice' | null>

/** The choices of the Import part menu that `import-choice` can ring. */
export const TUTORIAL_IMPORT_CHOICES = ['files', 'folder', 'model', 'product', 'robot-file', 'robot'] as const

export type TutorialPlaceName = keyof typeof TUTORIAL_PLACES

/**
 * The controls `inspector-control` can ring, each with what it is. A fixed list, as the places are: a tutorial names
 * one and holds no selector. A control that is not on screen (its node is not selected, its section is folded)
 * rings nothing, as any place does.
 */
export const TUTORIAL_CONTROLS = {
  'node-offset': "a node's Offset",
  'split-pieces': "a node's Split into pieces list",
  'add-joint': "a node's Add joint button",
  'joint-type': "a joint's Type",
  'joint-axis': "a joint's three Axis fields",
  'joint-min': "a joint's Min",
  'joint-max': "a joint's Max",
  'test-motion': "a joint's Test motion button",
  'plc-control': "a joint's PLC control",
  'stroke-time': "a joint's Stroke time, shown with the PLC control Two positions",
  'add-grip-area': "a node's Add grip area button",
  'grip-size': "a grip area's Size",
  'grip-centre': "a grip area's Centre",
  'grip-takes': "a grip area's Takes",
  'grip-takes-part': "a grip area's Part, shown when it takes one part",
  'grip-plc-control': "a grip area's PLC control",
  'add-magazine': "a node's Add magazine button",
  'magazine-product': "a magazine's Stored product",
  'magazine-amount': "a magazine's Amount",
  'magazine-out': "a magazine's Dispense direction",
  'magazine-travel': "a magazine's Travel",
  'magazine-fit': "a magazine's Fit to product button",
  'magazine-test': "a magazine's Test dispense button",
  'magazine-plc-control': "a magazine's PLC control",
  assembly: "a part's Assembly section",
} as const

export type TutorialControlName = keyof typeof TUTORIAL_CONTROLS

/**
 * What a place takes besides its argument. Each is optional. On a placed part, `node` moves the marker to one named
 * node of the part (an eye, a lift), and `label` is the marker's caption in place of the part's name.
 */
export const TUTORIAL_PLACE_OPTIONS: Readonly<Partial<Record<TutorialPlaceName, readonly ('node' | 'label')[]>>> = {
  'placed-part': ['node', 'label'],
}

/**
 * A phrase of a step's text that names a placed part, for the person to click and see which one it is:
 * `[the transfer](part:Transfer)`, or with one of the part's nodes `[centre eye](part:Transfer#eye_PE_Centre)`.
 */
export interface TutorialPartRef {
  /** the phrase as the text shows it */
  text: string
  /** the placed part's name or id */
  name: string
  node?: string
}

const PART_REF = /\[([^\]\n]+)\]\(part:([^)#\n]+)(?:#([^)\n]+))?\)/g

/** A step's text as runs: plain text, and the phrases that name a placed part. */
export function tutorialTextRuns(text: string): (string | TutorialPartRef)[] {
  const out: (string | TutorialPartRef)[] = []
  let from = 0
  for (const m of text.matchAll(PART_REF)) {
    if (m.index > from) out.push(text.slice(from, m.index))
    out.push({ text: m[1]!, name: m[2]!.trim(), ...(m[3] !== undefined ? { node: m[3].trim() } : {}) })
    from = m.index + m[0].length
  }
  if (from < text.length) out.push(text.slice(from))
  return out
}

/** The placed parts a step's text names. */
export const tutorialPartRefs = (text: string): TutorialPartRef[] => tutorialTextRuns(text).filter((r): r is TutorialPartRef => typeof r !== 'string')

/**
 * What a project does with a tutorial when it opens, once per project in a browser. `offer` lists the project's
 * tutorials to start one, and is what a tutorial without the field does. `start` starts this one. `quiet` does
 * neither: the Lesson panel and Help still list it.
 */
export const TUTORIAL_ON_OPEN = ['offer', 'start', 'quiet'] as const
export type TutorialOnOpen = (typeof TUTORIAL_ON_OPEN)[number]

/** A spotlight as a file writes it: a place's name, or the place with its argument. */
export type TutorialSpotlight =
  | TutorialPlaceName
  | { place: TutorialPlaceName; tab?: string; part?: string; param?: string; text?: string; name?: string; control?: string; choice?: string; node?: string; label?: string }

/**
 * What advances a step: something the person did, read from the app's state. A step with none shows a Continue
 * button. The counting conditions (`partPlaced`, `jointAdded`, `modelImported`) compare against the moment the step
 * came up, so a scene that already holds a part does not pass "place a part".
 */
export type TutorialAdvance =
  | ReplayCondition
  /** the simulation is running and not paused */
  | { when: 'running' }
  /** the simulation is stopped */
  | { when: 'stopped' }
  /** the simulation is running and paused */
  | { when: 'paused' }
  /** a part was placed in the scene since the step came up; `part` narrows it to one part id */
  | { when: 'partPlaced'; part?: string }
  /** one part is selected; `part` narrows it to a part id, `name` to the placed part's name */
  | { when: 'partSelected'; part?: string; name?: string }
  /** a part is open in the Part Editor; `part` narrows it to one part id */
  | { when: 'partOpened'; part?: string }
  /** the Part Editor is closed */
  | { when: 'partClosed' }
  /** a node of the open part is selected; `node` narrows it to one name */
  | { when: 'nodeSelected'; node?: string }
  /** the open part gained a joint since the step came up */
  | { when: 'jointAdded' }
  /**
   * The joint of the open part's node `node` is set as given. Every field given must hold. `min`, `max` are as the
   * Inspector shows them: metres for a prismatic joint, degrees for a revolute one. `axis` is a direction, so its
   * length does not matter. `control` is the joint's PLC control (none, twoPositions, spin, position) and `time` its
   * Stroke time or Travel time in seconds.
   */
  | { when: 'jointValue'; node: string; type?: string; axis?: TutorialVector; min?: number; max?: number; control?: string; time?: number }
  /**
   * The grip area of the open part's node `node` is set as given: its box (metres), what it takes (`any`, or `part`
   * for one part held in place), which part that is, and its PLC control (`none`, `grip`).
   */
  | { when: 'gripValue'; node: string; offset?: TutorialVector; size?: TutorialVector; centre?: TutorialVector; takes?: string; part?: string; control?: string }
  | { when: 'magazineValue'; node: string; part?: string; amount?: number; pitch?: number; out?: string; travel?: number; offset?: TutorialVector; control?: string }
  /** the project's parts gained a model since the step came up */
  | { when: 'modelImported' }
  /** the running program's tag holds a value. With `times`, it came to hold it that many times since the step came up */
  | { when: 'tagValue'; tag: string; equals: TutorialValue; times?: number }
  /** a parameter of the selected part (or of any placed copy of `part`) is set; `equals` narrows it to one value */
  | { when: 'paramValue'; param: string; equals?: TutorialValue; part?: string }
  /**
   * During a run, a placed product carries a mark with a value (TRUE unless `equals` says otherwise). An assembly's
   * base is marked with each of its places by name while a piece is in it, and with `assembled` once all are.
   * `part` narrows it to placed copies of one part id, `name` to one placed part by its name or id.
   */
  | { when: 'markValue'; mark: string; equals?: TutorialValue; part?: string; name?: string }
  /** the Problems panel shows no errors and no warnings for the project as it is now */
  | { when: 'problemsClear' }
  /** the project's tests were run since the step came up and passed: the one named `test`, or with none all of them */
  | { when: 'testsPassed'; test?: string }
  /** the running program's tags each came to hold a value (TRUE unless `equals` says otherwise), in this order, since the step came up */
  | { when: 'tagSequence'; tags: string[]; equals?: TutorialValue }
  /** the program in the PLC panel compiles */
  | { when: 'programCompiles' }
  /** the program compiles and names this outside its comments: a variable, a function block type such as TON, a keyword */
  | { when: 'programUses'; name: string }

/** three numbers: a direction, a size or a place, as X, Y, Z */
export type TutorialVector = [number, number, number]

export type ReplayCondition =
  | { when: 'replayOpen' }
  | { when: 'replayAt'; time: number; tolerance?: number }
  | { when: 'replayAt'; event: FlowFactKind; occurrence?: number; offset?: number; tolerance?: number }
  | { when: 'replayLive' }

type FieldKind = 'string' | 'value' | 'count' | 'names' | 'number' | 'vector'
const req = (kind: FieldKind) => ({ kind, required: true }) as const
const opt = (kind: FieldKind) => ({ kind, required: false }) as const

/** the fields each condition takes; a field not listed is refused, so a misspelt one is not silently ignored */
export const TUTORIAL_CONDITIONS: Readonly<Record<TutorialAdvance['when'], Readonly<Record<string, { kind: FieldKind; required: boolean }>>>> = {
  running: {},
  stopped: {},
  paused: {},
  replayOpen: {},
  replayAt: { time: opt('number'), event: opt('string'), occurrence: opt('count'), offset: opt('number'), tolerance: opt('number') },
  replayLive: {},
  partPlaced: { part: opt('string') },
  partSelected: { part: opt('string'), name: opt('string') },
  partOpened: { part: opt('string') },
  partClosed: {},
  nodeSelected: { node: opt('string') },
  jointAdded: {},
  jointValue: { node: req('string'), type: opt('string'), axis: opt('vector'), min: opt('number'), max: opt('number'), control: opt('string'), time: opt('number') },
  gripValue: { node: req('string'), offset: opt('vector'), size: opt('vector'), centre: opt('vector'), takes: opt('string'), part: opt('string'), control: opt('string') },
  magazineValue: { node: req('string'), part: opt('string'), amount: opt('number'), pitch: opt('number'), out: opt('string'), travel: opt('number'), offset: opt('vector'), control: opt('string') },
  modelImported: {},
  tagValue: { tag: req('string'), equals: req('value'), times: opt('count') },
  paramValue: { param: req('string'), equals: opt('value'), part: opt('string') },
  markValue: { mark: req('string'), equals: opt('value'), part: opt('string'), name: opt('string') },
  problemsClear: {},
  testsPassed: { test: opt('string') },
  tagSequence: { tags: req('names'), equals: opt('value') },
  programCompiles: {},
  programUses: { name: req('string') },
}

/**
 * The fields of a condition that hold one word of a fixed list, with the list. A word outside it is refused: the
 * condition could never hold, and its step would never move on.
 */
export const TUTORIAL_CONDITION_CHOICES: Readonly<Partial<Record<TutorialAdvance['when'], Readonly<Record<string, readonly string[]>>>>> = {
  replayAt: { event: FLOW_FACT_KINDS },
  jointValue: { type: ['revolute', 'prismatic'], control: ['none', 'twoPositions', 'spin', 'position'] },
  gripValue: { takes: ['any', 'part'], control: ['none', 'grip'] },
  magazineValue: { out: ['down', 'xPlus', 'xMinus', 'zPlus', 'zMinus'], control: ['none', 'tag'] },
}

/** A question a step asks. The step moves on when the person picks the right choice. */
export interface TutorialQuestion {
  choices: string[]
  /** the right choice, counted from 0 */
  answer: number
  /** shown once the right choice is picked */
  explain?: string
}

/**
 * One of the things a step asks for, when it asks for several. The step's ring is on this one's place until its
 * condition holds, then on the next one's. One whose condition already holds is passed over.
 */
export interface TutorialAction {
  /** one line, shown in the step's list and ticked off when done */
  text: string
  /** where the ring is while this is the one to do; without it, the step's own spotlight */
  spotlight?: TutorialSpotlight
  advance: TutorialAdvance
}

/** Where a tutorial starts from. Start and Restart, which the person presses, put the program back to this. */
export interface TutorialStart {
  /** the program's whole text */
  program: string
}

/** What the camera frames when a step comes up: placed parts, each by its name or its id. */
export interface TutorialView {
  parts: string[]
}

export interface TutorialStepSpec {
  title: string
  /** plain text. A blank line starts a paragraph, a paragraph of numbered or dashed lines is a list, `**word**`
   *  marks something the person types, and `[phrase](part:Name)` names a placed part ({@link TutorialPartRef}). */
  text: string
  /** a picture shown on the card: the name of a file in `tutorials/images/` */
  image?: string
  /** a short clip shown in the picture's place, with its own play button: a .mp4 or .webm file in `tutorials/images/` */
  video?: string
  spotlight?: TutorialSpotlight
  advance?: TutorialAdvance
  /** the camera frames these parts when the step comes up; the person can move it afterwards */
  view?: TutorialView
  /** a question in place of a condition; the two do not go together */
  question?: TutorialQuestion
  /** several things to do, in order, in place of one condition or a question: the step moves on when all are done */
  actions?: TutorialAction[]
  /** false leaves the app undimmed around the card, for a step that asks the person to watch the scene */
  dim?: false
}

/** A tutorial this build reads. */
export interface ProjectTutorial {
  format: typeof TUTORIAL_FORMAT
  /** names its file (`tutorials/<id>.tutorial.json`) and its saved progress */
  id: string
  title: string
  /** one line shown where the tutorial is offered */
  summary?: string
  /** what the project does with it when it opens; `offer` without the field */
  onOpen?: TutorialOnOpen
  start?: TutorialStart
  steps: TutorialStepSpec[]
}

/**
 * A tutorial written in a later format. It is kept exactly as written and is not run, so a project made by a newer
 * build still opens here and saving it loses nothing.
 */
export interface NewerTutorial {
  format: number
  id: string
  title: string
  readonly [key: string]: unknown
}

export type StoredTutorial = ProjectTutorial | NewerTutorial

/** Can this build run it? */
export function isReadableTutorial(t: StoredTutorial): t is ProjectTutorial {
  return t.format === TUTORIAL_FORMAT
}

/** The tutorials of `list` this build can run. */
export function runnableTutorials(list: readonly StoredTutorial[]): ProjectTutorial[] {
  return list.filter(isReadableTutorial)
}

/** A picture or a clip a tutorial step shows. */
export interface TutorialImage {
  /** its file name in `tutorials/images/` */
  name: string
  /** its bytes, as base64 */
  data: string
}

export const TUTORIALS_DIR = 'tutorials'
export const TUTORIAL_IMAGES_DIR = `${TUTORIALS_DIR}/images`
const TUTORIAL_FILE = /^tutorials\/([A-Za-z0-9_][A-Za-z0-9_.-]{0,79})\.tutorial\.json$/
const TUTORIAL_ID = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}$/
const IMAGE_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\.(png|jpg|jpeg|webp|gif)$/
const CLIP_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,79}\.(mp4|webm)$/

export const MAX_TUTORIALS = 50
export const MAX_TUTORIAL_STEPS = 200
const MAX_TITLE = 120
const MAX_TEXT = 4000
const MAX_ARG = 200
const MAX_TIMES = 1000
const MAX_VIEW_PARTS = 20
const MAX_NAMES = 10
const MAX_CHOICES = 6
const MAX_ACTIONS = 8
/** past this a starting program is refused; the largest shipped demo program is a tenth of it */
const MAX_START_PROGRAM = 400_000
/** past this a picture is refused: it is copied through every save of the project */
export const MAX_TUTORIAL_IMAGE_BYTES = 2 * 1024 * 1024
/** A clip's limit. It is copied through every save as a picture is, so this is for seconds of video, not minutes. */
export const MAX_TUTORIAL_CLIP_BYTES = 8 * 1024 * 1024
export const MAX_TUTORIAL_IMAGES = 200

/** The folder path of a tutorial's file. */
export const tutorialFilePath = (id: string): string => `${TUTORIALS_DIR}/${id}.tutorial.json`

/** The id a tutorial file's path gives it, or null when the path is not one (`tutorials/<id>.tutorial.json`). */
export function tutorialIdOfPath(path: string): string | null {
  return TUTORIAL_FILE.exec(path.replace(/\\/g, '/').replace(/^\.\//, ''))?.[1] ?? null
}

/** Is `path` (folder-relative) where the format keeps a tutorial picture or clip? A host walking a folder reads it as bytes. */
export function isTutorialImagePath(path: string): boolean {
  const p = path.replace(/\\/g, '/')
  return p.startsWith(`${TUTORIAL_IMAGES_DIR}/`) && isTutorialMediaName(p.slice(TUTORIAL_IMAGES_DIR.length + 1))
}

export const isTutorialImageName = (name: unknown): name is string => typeof name === 'string' && IMAGE_NAME.test(name)
export const isTutorialClipName = (name: unknown): name is string => typeof name === 'string' && CLIP_NAME.test(name)
/** a picture's name or a clip's: what `tutorials/images/` holds */
export const isTutorialMediaName = (name: unknown): name is string => isTutorialImageName(name) || isTutorialClipName(name)

/** The mime type a picture's or a clip's name says it is. */
export function tutorialImageMime(name: string): string {
  const ext = name.slice(name.lastIndexOf('.') + 1)
  if (ext === 'mp4' || ext === 'webm') return `video/${ext}`
  return ext === 'jpg' || ext === 'jpeg' ? 'image/jpeg' : `image/${ext}`
}

/** Do the bytes start as the type the name says? A file renamed to .png is refused. */
function looksLike(mime: string, b: Uint8Array): boolean {
  const starts = (...sig: number[]): boolean => sig.every((v, i) => b[i] === v)
  if (mime === 'image/png') return starts(0x89, 0x50, 0x4e, 0x47)
  if (mime === 'image/jpeg') return starts(0xff, 0xd8, 0xff)
  if (mime === 'image/gif') return starts(0x47, 0x49, 0x46, 0x38)
  // an MP4's first box is "ftyp", after its four-byte length
  if (mime === 'video/mp4') return b[4] === 0x66 && b[5] === 0x74 && b[6] === 0x79 && b[7] === 0x70
  // the EBML header a WebM file starts with
  if (mime === 'video/webm') return starts(0x1a, 0x45, 0xdf, 0xa3)
  // RIFF....WEBP
  return starts(0x52, 0x49, 0x46, 0x46) && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const isValue = (v: unknown): v is TutorialValue => typeof v === 'boolean' || typeof v === 'string' || (typeof v === 'number' && Number.isFinite(v))
const isNumber = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v)
const isArg = (v: unknown): v is string => typeof v === 'string' && v !== '' && v.length <= MAX_ARG

function validateSpotlight(raw: unknown, at: string, errors: string[]): TutorialSpotlight | undefined {
  const name = typeof raw === 'string' ? raw : isRecord(raw) ? raw.place : undefined
  if (typeof name !== 'string' || !Object.hasOwn(TUTORIAL_PLACES, name)) {
    errors.push(`${at} must name a place: ${Object.keys(TUTORIAL_PLACES).join(', ')}`)
    return undefined
  }
  const place = name as TutorialPlaceName
  const arg = TUTORIAL_PLACES[place]
  const given = isRecord(raw) ? raw : {}
  const options: readonly string[] = TUTORIAL_PLACE_OPTIONS[place] ?? []
  for (const key of Object.keys(given)) if (key !== 'place' && key !== arg && !options.includes(key)) errors.push(`${at}.${key} is not something the place "${place}" takes`)
  if (arg === null) return place
  const value = given[arg]
  if (!isArg(value)) {
    errors.push(`${at} the place "${place}" needs "${arg}" (a name)`)
    return undefined
  }
  if (arg === 'choice' && !(TUTORIAL_IMPORT_CHOICES as readonly string[]).includes(value)) {
    errors.push(`${at}.choice must be one of: ${TUTORIAL_IMPORT_CHOICES.join(', ')}`)
    return undefined
  }
  if (arg === 'control' && !Object.hasOwn(TUTORIAL_CONTROLS, value)) {
    errors.push(`${at}.control must be one of: ${Object.keys(TUTORIAL_CONTROLS).join(', ')}`)
    return undefined
  }
  const extra: Record<string, string> = {}
  for (const key of options) {
    const v = given[key]
    if (v === undefined) continue
    if (isArg(v)) extra[key] = v
    else errors.push(`${at}.${key} must be a name`)
  }
  return { place, [arg]: value, ...extra }
}

export function validateAdvance(raw: unknown, at: string, errors: string[]): TutorialAdvance | undefined {
  const when = isRecord(raw) ? raw.when : undefined
  if (!isRecord(raw) || typeof when !== 'string' || !Object.hasOwn(TUTORIAL_CONDITIONS, when)) {
    errors.push(`${at}.when must be one of: ${Object.keys(TUTORIAL_CONDITIONS).join(', ')}`)
    return undefined
  }
  const fields = TUTORIAL_CONDITIONS[when as TutorialAdvance['when']]
  const out: Record<string, unknown> = { when }
  let ok = true
  for (const key of Object.keys(raw)) {
    if (key !== 'when' && !Object.hasOwn(fields, key)) {
      errors.push(`${at}.${key} is not something "${when}" takes`)
      ok = false
    }
  }
  for (const [key, field] of Object.entries(fields)) {
    const v = raw[key]
    if (v === undefined) {
      if (field.required) {
        errors.push(`${at}: "${when}" needs "${key}"`)
        ok = false
      }
      continue
    }
    const bad =
      field.kind === 'string'
        ? !isArg(v)
        : field.kind === 'number'
          ? !isNumber(v)
          : field.kind === 'vector'
          ? !(Array.isArray(v) && v.length === 3 && v.every(isNumber))
          : field.kind === 'names'
          ? !(Array.isArray(v) && v.length >= 2 && v.length <= MAX_NAMES && v.every(isArg))
          : field.kind === 'count'
          ? !(typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= MAX_TIMES)
          : !isValue(v) || (typeof v === 'string' && v.length > MAX_ARG)
    if (bad) {
      const want = field.kind === 'string' ? 'a name' : field.kind === 'number' ? 'a number' : field.kind === 'vector' ? 'three numbers: X, Y, Z' : field.kind === 'names' ? `a list of 2 to ${MAX_NAMES} names` : field.kind === 'count' ? `a whole number from 1 to ${MAX_TIMES}` : 'true, false, a number or text'
      errors.push(`${at}.${key} must be ${want}`)
      ok = false
      continue
    }
    const choices = TUTORIAL_CONDITION_CHOICES[when as TutorialAdvance['when']]?.[key]
    if (choices && !choices.includes(v as string)) {
      errors.push(`${at}.${key} must be one of: ${choices.join(', ')}`)
      ok = false
      continue
    }
    out[key] = Array.isArray(v) ? [...(v as unknown[])] : v
  }
  if (ok && when === 'replayAt') {
    const before = errors.length
    if ((out.time === undefined) === (out.event === undefined)) errors.push(`${at}: replayAt needs exactly one of time or event`)
    else if (out.event === undefined && (out.offset !== undefined || out.occurrence !== undefined)) errors.push(`${at}: offset and occurrence need an event`)
    else if (typeof out.time === 'number' && out.time < 0) errors.push(`${at}.time must be nonnegative`)
    else if (typeof out.tolerance === 'number' && out.tolerance <= 0) errors.push(`${at}.tolerance must be positive`)
    ok = errors.length === before
  }
  return ok ? (out as unknown as TutorialAdvance) : undefined
}

function validateView(raw: unknown, at: string, errors: string[]): TutorialView | undefined {
  const parts = isRecord(raw) ? raw.parts : undefined
  for (const key of isRecord(raw) ? Object.keys(raw) : []) if (key !== 'parts') errors.push(`${at}.${key} is not something a view takes (parts)`)
  if (!Array.isArray(parts) || parts.length === 0 || parts.length > MAX_VIEW_PARTS || !parts.every(isArg)) {
    errors.push(`${at}.parts must list 1 to ${MAX_VIEW_PARTS} placed parts, each by its name or id`)
    return undefined
  }
  return { parts: [...(parts as string[])] }
}

function validateQuestion(raw: unknown, at: string, errors: string[]): TutorialQuestion | undefined {
  if (!isRecord(raw)) {
    errors.push(`${at} must be an object with choices and an answer`)
    return undefined
  }
  const before = errors.length
  for (const key of Object.keys(raw)) if (key !== 'choices' && key !== 'answer' && key !== 'explain') errors.push(`${at}.${key} is not something a question takes (choices, answer, explain)`)
  const choices = raw.choices
  if (!Array.isArray(choices) || choices.length < 2 || choices.length > MAX_CHOICES || !choices.every((c) => typeof c === 'string' && c.trim() !== '' && c.length <= MAX_TITLE * 2)) {
    errors.push(`${at}.choices must list 2 to ${MAX_CHOICES} answers`)
  } else if (typeof raw.answer !== 'number' || !Number.isInteger(raw.answer) || raw.answer < 0 || raw.answer >= choices.length) {
    errors.push(`${at}.answer must be the right choice's place in the list, counted from 0`)
  }
  if (raw.explain !== undefined && (typeof raw.explain !== 'string' || raw.explain.length > MAX_TEXT)) errors.push(`${at}.explain must be text`)
  if (errors.length > before) return undefined
  return { choices: [...(choices as string[])], answer: raw.answer as number, ...(typeof raw.explain === 'string' && raw.explain !== '' ? { explain: raw.explain } : {}) }
}

function validateActions(raw: unknown, at: string, errors: string[]): TutorialAction[] | undefined {
  if (!Array.isArray(raw) || raw.length < 2 || raw.length > MAX_ACTIONS) {
    errors.push(`${at} must list 2 to ${MAX_ACTIONS} things to do; a step that asks for one uses advance`)
    return undefined
  }
  const before = errors.length
  const out: TutorialAction[] = []
  raw.forEach((a: unknown, i: number) => {
    const here = `${at}[${i}]`
    if (!isRecord(a)) {
      errors.push(`${here} must be an object with text and an advance`)
      return
    }
    for (const key of Object.keys(a)) if (key !== 'text' && key !== 'spotlight' && key !== 'advance') errors.push(`${here}.${key} is not something an action takes (text, spotlight, advance)`)
    if (typeof a.text !== 'string' || a.text.trim() === '' || a.text.length > MAX_TITLE * 2) errors.push(`${here}.text must be one line of text`)
    const spotlight = a.spotlight !== undefined ? validateSpotlight(a.spotlight, `${here}.spotlight`, errors) : undefined
    // the marker on a placed part is the step's: a card has one
    if (isRecord(a.spotlight) && a.spotlight.place === 'placed-part') errors.push(`${here}.spotlight cannot be a placed part; put that on the step`)
    const advance = a.advance !== undefined ? validateAdvance(a.advance, `${here}.advance`, errors) : undefined
    if (a.advance === undefined) errors.push(`${here} needs an advance: what shows that it is done`)
    if (advance) out.push({ text: a.text as string, ...(spotlight !== undefined ? { spotlight } : {}), advance })
  })
  return errors.length > before ? undefined : out
}

const STEP_KEYS = new Set(['title', 'text', 'image', 'video', 'spotlight', 'advance', 'question', 'actions', 'view', 'dim'])

function validateStep(raw: unknown, at: string, errors: string[]): TutorialStepSpec | undefined {
  if (!isRecord(raw)) {
    errors.push(`${at} must be an object`)
    return undefined
  }
  const before = errors.length
  for (const key of Object.keys(raw)) if (!STEP_KEYS.has(key)) errors.push(`${at}.${key} is not a step field (${[...STEP_KEYS].join(', ')})`)
  if (typeof raw.title !== 'string' || raw.title.trim() === '' || raw.title.length > MAX_TITLE) errors.push(`${at}.title must be text of up to ${MAX_TITLE} characters`)
  if (typeof raw.text !== 'string' || raw.text.length > MAX_TEXT) errors.push(`${at}.text must be text of up to ${MAX_TEXT} characters`)
  if (raw.image !== undefined && !isTutorialImageName(raw.image)) errors.push(`${at}.image must be a file name in ${TUTORIAL_IMAGES_DIR}/ ending .png, .jpg, .jpeg, .webp or .gif`)
  if (raw.video !== undefined && !isTutorialClipName(raw.video)) errors.push(`${at}.video must be a file name in ${TUTORIAL_IMAGES_DIR}/ ending .mp4 or .webm`)
  if (raw.video !== undefined && raw.image !== undefined) errors.push(`${at} has an image and a video: a step shows one or the other`)
  if (raw.dim !== undefined && typeof raw.dim !== 'boolean') errors.push(`${at}.dim must be true or false`)
  const spotlight = raw.spotlight !== undefined ? validateSpotlight(raw.spotlight, `${at}.spotlight`, errors) : undefined
  const advance = raw.advance !== undefined ? validateAdvance(raw.advance, `${at}.advance`, errors) : undefined
  const view = raw.view !== undefined ? validateView(raw.view, `${at}.view`, errors) : undefined
  const question = raw.question !== undefined ? validateQuestion(raw.question, `${at}.question`, errors) : undefined
  if (raw.question !== undefined && raw.advance !== undefined) errors.push(`${at} has a question and an advance: a step moves on by one or the other`)
  const actions = raw.actions !== undefined ? validateActions(raw.actions, `${at}.actions`, errors) : undefined
  if (raw.actions !== undefined && (raw.question !== undefined || raw.advance !== undefined)) errors.push(`${at} has actions and ${raw.question !== undefined ? 'a question' : 'an advance'}: a step moves on by one or the other`)
  if (errors.length > before) return undefined
  return {
    title: raw.title as string,
    text: raw.text as string,
    ...(raw.image !== undefined ? { image: raw.image as string } : {}),
    ...(raw.video !== undefined ? { video: raw.video as string } : {}),
    ...(spotlight !== undefined ? { spotlight } : {}),
    ...(advance !== undefined ? { advance } : {}),
    ...(question !== undefined ? { question } : {}),
    ...(actions !== undefined ? { actions } : {}),
    ...(view !== undefined ? { view } : {}),
    ...(raw.dim === false ? { dim: false as const } : {}),
  }
}

/** A file-safe id from a title, for a tutorial in a one-file document that names none. */
function idFromTitle(title: string): string {
  return (title.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^[^A-Za-z0-9_]+/, '').slice(0, 80) || 'tutorial')
}

const TUTORIAL_KEYS = new Set(['format', 'id', 'title', 'summary', 'onOpen', 'start', 'steps'])

/**
 * One untrusted tutorial, checked whole. A tutorial in a later format is kept as written (it needs only an id, and a
 * title to list it by). One in this format that is wrong anywhere is refused with what is wrong and where.
 */
export function validateTutorial(raw: unknown, at = 'tutorial'): { ok: true; tutorial: StoredTutorial } | { ok: false; errors: string[] } {
  if (!isRecord(raw)) return { ok: false, errors: [`${at} must be a JSON object`] }
  const errors: string[] = []
  const title = typeof raw.title === 'string' && raw.title.trim() !== '' && raw.title.length <= MAX_TITLE ? raw.title : undefined
  const id = raw.id === undefined && title !== undefined ? idFromTitle(title) : raw.id
  if (typeof id !== 'string' || !TUTORIAL_ID.test(id)) errors.push(`${at}.id must be a file-safe name (letters, digits, ".", "_" and "-", up to 80)`)
  if (typeof raw.format !== 'number' || !Number.isInteger(raw.format) || raw.format < 1) {
    errors.push(`${at}.format must be ${TUTORIAL_FORMAT}`)
    return { ok: false, errors }
  }
  if (raw.format > TUTORIAL_FORMAT) {
    if (errors.length > 0) return { ok: false, errors }
    return { ok: true, tutorial: { ...raw, format: raw.format, id: id as string, title: title ?? (id as string) } }
  }
  if (title === undefined) errors.push(`${at}.title must be text of up to ${MAX_TITLE} characters`)
  for (const key of Object.keys(raw)) if (!TUTORIAL_KEYS.has(key)) errors.push(`${at}.${key} is not a tutorial field (${[...TUTORIAL_KEYS].join(', ')})`)
  if (raw.summary !== undefined && (typeof raw.summary !== 'string' || raw.summary.length > MAX_TEXT)) errors.push(`${at}.summary must be text`)
  const onOpen = TUTORIAL_ON_OPEN.find((v) => v === raw.onOpen)
  if (raw.onOpen !== undefined && onOpen === undefined) errors.push(`${at}.onOpen must be one of: ${TUTORIAL_ON_OPEN.join(', ')}`)
  let start: TutorialStart | undefined
  if (raw.start !== undefined) {
    const program = isRecord(raw.start) ? raw.start.program : undefined
    for (const key of isRecord(raw.start) ? Object.keys(raw.start) : []) if (key !== 'program') errors.push(`${at}.start.${key} is not something a start takes (program)`)
    if (typeof program !== 'string' || program.length > MAX_START_PROGRAM) errors.push(`${at}.start.program must be the program's text`)
    else start = { program }
  }
  const steps: TutorialStepSpec[] = []
  if (!Array.isArray(raw.steps) || raw.steps.length === 0 || raw.steps.length > MAX_TUTORIAL_STEPS) {
    errors.push(`${at}.steps must be a list of 1 to ${MAX_TUTORIAL_STEPS} steps`)
  } else {
    raw.steps.forEach((s: unknown, i: number) => {
      const step = validateStep(s, `${at}.steps[${i}]`, errors)
      if (step) steps.push(step)
    })
  }
  if (errors.length > 0) return { ok: false, errors }
  return {
    ok: true,
    tutorial: {
      format: TUTORIAL_FORMAT,
      id: id as string,
      title: title!,
      ...(typeof raw.summary === 'string' && raw.summary !== '' ? { summary: raw.summary } : {}),
      ...(onOpen !== undefined ? { onOpen } : {}),
      ...(start !== undefined ? { start } : {}),
      steps,
    },
  }
}

/** the picture and clip names a tutorial's steps show, as written (an untrusted tutorial: anything not a name is skipped) */
export function tutorialImageNames(raw: unknown): string[] {
  const steps = isRecord(raw) && Array.isArray(raw.steps) ? raw.steps : []
  const names: unknown[] = []
  for (const s of steps) if (isRecord(s)) names.push(isTutorialImageName(s.image) ? s.image : undefined, isTutorialClipName(s.video) ? s.video : undefined)
  return [...new Set(names.filter(isTutorialMediaName))]
}

/**
 * A project's untrusted `tutorials` and `tutorialImages`, checked together: every tutorial, unique ids, and every
 * picture a step names present, of the type its name says and within the size limit. A picture no step names is
 * left out and reported in `repairs`.
 */
export function validateTutorials(
  rawTutorials: unknown,
  rawImages: unknown,
): { ok: true; tutorials: StoredTutorial[]; images: TutorialImage[]; repairs: string[] } | { ok: false; errors: string[] } {
  const errors: string[] = []
  const repairs: string[] = []
  if (rawTutorials !== undefined && !Array.isArray(rawTutorials)) errors.push('tutorials must be an array')
  if (rawImages !== undefined && !Array.isArray(rawImages)) errors.push('tutorialImages must be an array')
  if (errors.length > 0) return { ok: false, errors }
  const list = (rawTutorials as unknown[] | undefined) ?? []
  if (list.length > MAX_TUTORIALS) errors.push(`tutorials holds more than ${MAX_TUTORIALS}`)
  const tutorials: StoredTutorial[] = []
  const seen = new Set<string>()
  list.forEach((raw, i) => {
    const v = validateTutorial(raw, `tutorials[${i}]`)
    if (!v.ok) {
      errors.push(...v.errors)
      return
    }
    // some file systems do not tell two names apart by case
    const key = v.tutorial.id.toLowerCase()
    if (seen.has(key)) {
      errors.push(`tutorials[${i}].id "${v.tutorial.id}" is a duplicate`)
      return
    }
    seen.add(key)
    tutorials.push(v.tutorial)
  })

  const named = new Set<string>()
  // a newer tutorial's pictures are kept with it: its steps are read only for the names
  for (const t of tutorials) for (const name of tutorialImageNames(t)) named.add(name)
  const images: TutorialImage[] = []
  const have = new Set<string>()
  ;((rawImages as unknown[] | undefined) ?? []).forEach((raw, i) => {
    const at = `tutorialImages[${i}]`
    if (!isRecord(raw) || !isTutorialMediaName(raw.name) || typeof raw.data !== 'string') {
      errors.push(`${at} must hold a picture's or a clip's file name and its data`)
      return
    }
    if (have.has(raw.name)) {
      errors.push(`${at}.name "${raw.name}" is a duplicate`)
      return
    }
    if (!named.has(raw.name)) {
      repairs.push(`${at} "${raw.name}" is left out: no tutorial step shows it`)
      return
    }
    const bytes = base64ToBytes(raw.data)
    const limit = isTutorialClipName(raw.name) ? MAX_TUTORIAL_CLIP_BYTES : MAX_TUTORIAL_IMAGE_BYTES
    if (bytes === null || bytes.length === 0) errors.push(`${at} "${raw.name}" is not base64`)
    else if (bytes.length > limit) errors.push(`${at} "${raw.name}" is larger than ${limit / 1048576} MB`)
    else if (!looksLike(tutorialImageMime(raw.name), bytes)) errors.push(`${at} "${raw.name}" is not the kind of ${isTutorialClipName(raw.name) ? 'clip' : 'picture'} its name says`)
    else {
      have.add(raw.name)
      images.push({ name: raw.name, data: raw.data })
    }
  })
  if (images.length > MAX_TUTORIAL_IMAGES) errors.push(`tutorialImages holds more than ${MAX_TUTORIAL_IMAGES}`)
  for (const name of named) if (!have.has(name) && errors.length === 0) errors.push(`a tutorial step shows "${name}", which is not in ${TUTORIAL_IMAGES_DIR}/`)
  if (errors.length > 0) return { ok: false, errors }
  return { ok: true, tutorials, images, repairs }
}
