// Loaded only for a project that has a tutorial (lessonCode.ts): nothing the first frame waits for imports it.
//
// A project's tutorial (core/project/projectTutorial.ts) as steps the tour overlay runs. The file is data: a step
// names a place and a condition from the format's fixed lists, and this module is where each name gets its meaning.
// A place becomes selectors for the spotlight. A condition becomes a test of the app's state. Nothing here acts for
// the person: no step selects, opens, writes or reveals anything. A step frames the camera on the parts its `view`
// names, and scrolls a panel to what it rings (a field of the Inspector, a line of the program), which changes
// neither the document nor the run. The one thing more is an agent's walkthrough, whose steps may play, pause or
// stop the run on the person's press (walkthrough.ts). A tutorial file cannot.

import { EditorView } from '@codemirror/view'
import { defineMessages, t } from '../../core/i18n'
import {
  tutorialImageMime,
  type ProjectTutorial,
  type TutorialAction,
  type TutorialAdvance,
  type TutorialVector,
  type TutorialControlName,
  type TutorialPlaceName,
  type TutorialSpotlight,
  type TutorialValue,
} from '../../core/project/projectTutorial'
import { base64ToBytes } from '../../core/parts/partAssets'
import { partDisplayName } from '../../core/parts/partDisplayName'
import { packageParamSpecs } from '../../core/packageParams'
import { packageCategory } from '../../core/parts/partCategory'
import { getPackage } from '../../core/parts/partRegistry'
import type { PartPackage } from '../../core/parts/partPackage'
import { skipText } from '../../core/sourceText'
import type { PartInstance, SceneJSON } from '../../core/types'
import { resolveWatchKey } from '../../core/watchKeys'
import type { TagValue } from '../../plc'
import { watchAliasesOf } from '../../plc/link/plcAliases'
import { hasGripTag, magazineTagOf, readJointPlcConfig } from '../jointPlcControl'
import { surfaceFor } from '../program/programWorkerClient'
import { editTarget } from '../store/store'
import { problemsClearFor, testFailedLast, testFailedWhy, testMark, testPassedSince } from './observed'
import type { TutorialContext, TutorialStep } from './steps'
import type { WalkthroughRun } from './walkthrough'
import { navigateReplay, replayGate, replayLabel } from './replay'
import { ISO_CORNERS } from '../../render/api'

const M = defineMessages('projectTutorialSteps', {
  continue: 'Continue',
  finish: 'Finish',
  waitPlay: 'Waiting for you to press Play.',
  waitResume: 'The simulation is paused. Press Play to carry on.',
  waitStop: 'Waiting for you to press Stop.',
  waitPause: 'Waiting for you to press Pause.',
  waitPlayThenPause: 'Press Play, then Pause.',
  continuePlay: 'Continue and play',
  continuePause: 'Continue and pause',
  continueStop: 'Continue and stop',
  waitRunning: 'Press Play. This step reads {tag} from the running program.',
  waitNoTag: 'The running program has no variable named {tag}.',
  waitTagValue: 'Waiting for {tag} to be {want}. It is {now}.',
  waitTagCount: 'Waiting for {tag} to be {want}. Seen {seen} of {total}.',
  waitMark: 'Press Play. This step reads the product in the running simulation.',
  waitChecking: 'Checking the program.',
  waitCompile: 'The program does not compile. The Problems tab lists why.',
  waitUses: 'The program compiles, but it does not use {name} yet.',
  waitTest: 'Waiting for the project tests to be run and pass.',
  waitTestFailed: 'The test ran and did not pass. Its result says which check failed.',
  waitTestFailedWhy: 'The test ran and did not pass: {why}',
})

/** a value inside a double-quoted attribute selector */
const quoted = (v: string): string => v.replace(/[\n\r\f]/g, ' ').replace(/["\\]/g, '\\$&')

/** the dock slot a panel is the front tab of (DockSlot tags the slot with its front panel) */
const dock = (panel: string): string => `[data-tutorial="dock-${panel}"]`

/** a panel's tab while another panel of its slot is in front: where the person clicks to bring it forward */
const tab = (panel: string): string => `.dock-slot-tab[data-dock-tab="${panel}"]:not(.active)`

/** What each control of `inspector-control` is on screen. projectSteps.test.ts fails when a name has none. */
export const CONTROL_SELECTORS: Readonly<Record<TutorialControlName, string>> = {
  'node-offset': '.inspector [data-testid="node-offset"]',
  'split-pieces': '.inspector [data-testid="split-pieces"]',
  'add-joint': '.inspector [data-testid="add-joint"]',
  'joint-type': '.inspector [data-testid="joint-type"]',
  'joint-axis': '.inspector [data-testid="joint-axis"]',
  'joint-min': '.inspector [data-testid="joint-min"]',
  'joint-max': '.inspector [data-testid="joint-max"]',
  'test-motion': '.inspector [data-testid="joint-test"]',
  'plc-control': '.inspector [data-testid="plc-control"]',
  'stroke-time': '.inspector [data-testid="stroke-time"]',
  'add-grip-area': '.inspector [data-testid="add-grip"]',
  'grip-size': '.inspector [data-testid="grip-size"]',
  'grip-centre': '.inspector [data-testid="grip-centre"]',
  'grip-takes': '.inspector [data-testid="grip-takes"]',
  'grip-takes-part': '.inspector [data-testid="grip-takes-part"]',
  'grip-plc-control': '.inspector [data-testid="grip-plc-control"]',
  'add-magazine': '.inspector [data-testid="add-magazine"]',
  'magazine-product': '.inspector [data-testid="magazine-product"]',
  'magazine-amount': '.inspector [data-testid="magazine-amount"]',
  'magazine-out': '.inspector [data-testid="magazine-out"]',
  'magazine-travel': '.inspector [data-testid="magazine-travel"]',
  'magazine-fit': '.inspector [data-testid="magazine-fit"]',
  'magazine-test': '.inspector [data-testid="magazine-test"]',
  'magazine-plc-control': '.inspector [data-testid="magazine-plc-control"]',
  assembly: '.inspector [data-testid="inspector-assembly"]',
}

/** a category tab of the Parts panel while another category is shown */
const categoryTab = (category: string): string => `.catalog-tab[data-category="${quoted(category)}"]:not(.active)`

/** What brings a part's card on screen when it is not: the tab of the category the catalog files it under, as the
 *  catalog names it (a part that names none is under Equipment), then the Parts panel's tab. A part the project
 *  does not have has no category to lead to. */
function wayToCard(part: string): string[] {
  const pkg = getPackage(part)
  return [...(pkg ? [categoryTab(packageCategory(pkg))] : []), tab('catalog')]
}

/**
 * What each place is on screen: selectors in order, the first one present wins. A place inside a panel ends with what
 * brings it on screen when it is not: the tab to click, so the ring leads there instead of showing nothing.
 */
export const PLACE_SELECTORS: Readonly<Record<TutorialPlaceName, (arg: string) => string[]>> = {
  play: () => ['[data-tutorial="play"]'],
  pause: () => ['.run-transport .pause'],
  record: () => ['.rec-settings'],
  replay: () => ['.rec-toggle', '.rec-details:popover-open > button.rec-actions', '.rec-settings'],
  'replay-timeline': () => ['.rec-track', ...PLACE_SELECTORS.replay('')],
  'replay-play': () => ['[data-tutorial="replay-play"]', ...PLACE_SELECTORS.replay('')],
  'replay-speed': () => ['.rec-transport select', ...PLACE_SELECTORS.replay('')],
  'replay-live': () => ['[data-tutorial="replay-live"]', '.rec-track', ...PLACE_SELECTORS.replay('')],
  stop: () => ['[data-tutorial="stop"]'],
  help: () => ['[data-tutorial="shortcuts"]'],
  viewport: () => ['.viewport'],
  scene: () => [dock('tree'), tab('tree')],
  inspector: () => [dock('inspector'), '.inspector', tab('inspector')],
  parts: () => [dock('catalog'), tab('catalog')],
  plc: () => [dock('st'), '[data-floating="st"]', tab('st')],
  problems: () => [dock('problems'), tab('problems')],
  'import-part': () => ['[data-testid="catalog-import"]', tab('catalog')],
  // the choice in the open menu, else the button that opens the menu
  'import-choice': (choice) => [`[data-testid="catalog-import-${quoted(choice)}"]`, '[data-testid="catalog-import"]', tab('catalog')],
  'close-part': () => ['.scene-def-scope-back', '.scene-breadcrumb', tab('tree')],
  'parts-tab': (name) => [`[data-tutorial="catalog-${quoted(name)}"]`, tab('catalog')],
  // the card, else the category it is under, else the Parts panel's tab
  'part-card': (part) => [`button[data-package-id="${quoted(part)}"]`, `[data-package-id="${quoted(part)}"]`, ...wayToCard(part)],
  // The pencil is drawn only while the pointer is over the card, but it has its place there all the time.
  // The pencil comes after the card's own button, inside the card.
  'part-edit': (part) => [`[data-package-id="${quoted(part)}"] ~ .catalog-card-edit`, ...wayToCard(part)],
  // the field itself: the row around it has no box of its own
  'inspector-field': (param) => {
    const row = `.inspector [data-param="${quoted(param)}"]`
    return [`${row} input`, `${row} select`, `${row} button`, row, tab('inspector')]
  },
  // The line is found by its text (programLine), and scrolled to once when its step comes up (programLineFinder).
  // With the PLC panel behind another one its tab is ringed. With the panel in front and the line scrolled away
  // there is no ring.
  'program-text': () => [tab('st')],
  // a placed part is found in the scene, not in the page: the step marks its position in the viewport (partPoint)
  'placed-part': () => [],
  'inspector-control': (control) => (Object.hasOwn(CONTROL_SELECTORS, control) ? [CONTROL_SELECTORS[control as TutorialControlName], tab('inspector')] : []),
}

const PROGRAM_EDITOR = '[data-tutorial="dock-st"] .cm-editor, [data-floating="st"] .cm-editor'

const editorFocused = (): boolean => !!document.activeElement?.closest(PROGRAM_EDITOR)

/** the program's editor on screen, or null while the PLC panel is behind another */
function programEditor(): EditorView | null {
  const dom = document.querySelector<HTMLElement>(PROGRAM_EDITOR)
  return dom ? EditorView.findFromDOM(dom) : null
}

/** one line's text as the editor shows it, with runs of spaces as one: a live value beside a variable adds some */
const squeezed = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * The first line of the program on screen that contains `text`. The editor draws only the lines in view, so a line
 * scrolled out of sight is not found and nothing is ringed. Nothing is ringed while the person is `typing` in the
 * editor either: every line they add above the ringed one would move the ring.
 */
function programLine(text: string, typing = editorFocused()): Element | null {
  const words = squeezed(text).split(' ')
  if (words[0] === '') return null
  if (typing) return null
  for (const line of document.querySelectorAll('[data-tutorial="dock-st"] .cm-line, [data-floating="st"] .cm-line')) {
    if (hasInOrder(squeezed(line.textContent ?? ''), words)) return inView(line) ? line : null
  }
  return null
}

/** The editor also keeps a few lines just past the edge of its scroll area. A ring on one of those would sit over
 * whatever is above or below the editor. */
function inView(line: Element): boolean {
  const scroller = line.closest('.cm-scroller')
  if (!scroller) return true
  const box = scroller.getBoundingClientRect()
  const at = line.getBoundingClientRect()
  return at.top >= box.top && at.bottom <= box.bottom
}

/**
 * Does `line` hold `words` in this order? Other text may stand between two of them: while the program runs the
 * editor shows a variable's live value inside its line (`XfCentre FALSE : BOOL`).
 */
export function hasInOrder(line: string, words: readonly string[]): boolean {
  let from = 0
  for (const word of words) {
    const at = line.indexOf(word, from)
    if (at < 0) return false
    from = at + word.length
  }
  return true
}

function selectorsOf(spot: TutorialSpotlight): string[] {
  if (typeof spot === 'string') return PLACE_SELECTORS[spot]('')
  return PLACE_SELECTORS[spot.place](spot.tab ?? spot.part ?? spot.param ?? spot.text ?? spot.name ?? spot.control ?? spot.choice ?? '')
}

/** Search stretches of code so a string can neither supply a name nor start a comment.
 * A tutorial can name several tokens together, such as `Edge(CLK`. */
export function programUses(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`)
  const word = new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`, 'i')
  let from = 0
  for (let i = 0; i < source.length; i++) {
    const past = skipText(source, i)
    if (past === i) continue
    if (word.test(source.slice(from, i))) return true
    from = past
    i = past - 1
  }
  return word.test(source.slice(from))
}

// Whether a program compiles is worked out off the main thread (program/programWorkerClient.ts), so a gate asks
// once per program text and reads the answer when it has come.
let compiled: { source: string; ok: boolean | null } = { source: '', ok: null }
/** Does the program compile? Null while the answer for this text has not come. An empty program does not. */
function compileState(ctx: TutorialContext): boolean | null {
  const s = ctx.state
  if (compiled.source !== s.stProgram) {
    const source = s.stProgram
    compiled = { source, ok: null }
    void surfaceFor({ source, controller: s.controller, scanMs: s.stScanMs }).then(
      (surface) => {
        if (compiled.source === source) compiled = { source, ok: surface !== null }
      },
      () => undefined,
    )
  }
  return compiled.ok === null ? null : compiled.ok && s.stProgram.trim() !== ''
}
const compiles = (ctx: TutorialContext): boolean => compileState(ctx) === true

/** what a step still waiting on the program says about it, or null when the program compiles */
function compileWait(ctx: TutorialContext): string | null {
  const state = compileState(ctx)
  return state === null ? t(M.waitChecking) : state ? null : t(M.waitCompile)
}

/** a tag's value as a program writes it */
function shown(v: unknown): string {
  // i18n-ok: IEC literals
  return typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v)
}

type Watch = Readonly<Record<string, TagValue>>

/**
 * The running program's key for a tag a step names, or null when it has none. The tag is read as the rest of the
 * editor reads it (core/watchKeys.ts resolveWatchKey): IEC names ignore case, a controller running one program
 * instance also answers to its variables by bare name, so `OutCount` is `Main.OutCount` there (src/plc/DEVICE-IO.md,
 * controller.plcAliases), and an element the table answers without listing it is read without its instance too, so
 * `Lane1.PT` is `Main.Lane1.PT`.
 */
function tagKey(ctx: TutorialContext, watch: Watch, tag: string): string | null {
  return resolveWatchKey(watch, tag, watchAliasesOf(ctx.controller.plcAliases))
}

/** the running program's table, or null while it is stopped */
const runningWatch = (ctx: TutorialContext): Watch | null => (ctx.state.running ? ctx.controller.plcWatch : null)

/** the value of a tag of the running program, or undefined when it cannot be read */
function tagValueOf(ctx: TutorialContext, tag: string): TagValue | undefined {
  const watch = runningWatch(ctx)
  const key = watch === null ? null : tagKey(ctx, watch, tag)
  return key === null ? undefined : watch![key]
}

/** what a step waiting on a tag of the running program says while the tag cannot be read, or null when it can */
function tagWait(ctx: TutorialContext, tag: string): string | null {
  const watch = runningWatch(ctx)
  if (watch === null) return t(M.waitRunning, { tag })
  return tagKey(ctx, watch, tag) !== null ? null : t(M.waitNoTag, { tag })
}

/** The scene's placed parts as committed: a placement still following the cursor is not a part yet (steps.ts
 *  committedScene), and while a part is open in the Part Editor the document's scene is the parked one. */
function placedParts(ctx: TutorialContext): readonly PartInstance[] {
  const { state, controller } = ctx
  if (state.packageEdit) return state.packageEdit.document.parts
  const p = controller.placing
  const scene: SceneJSON = p?.staged && state.scene === p.staged ? p.base : state.scene
  return scene.parts
}

const packageOf = (p: PartInstance): string | undefined => (p.type === 'part' ? p.packageId : undefined)

function countPlaced(ctx: TutorialContext, part: string | undefined): number {
  let n = 0
  for (const p of placedParts(ctx)) if (p.type === 'part' && (part === undefined || p.packageId === part)) n++
  return n
}

/** the package open in the Part Editor, or the one the focused part is a copy of */
function openPackageId(ctx: TutorialContext): string | null {
  const target = editTarget(ctx.state)
  if (!target) return null
  if (target.kind === 'package-edit') return target.packageId
  return packageOf(ctx.state.scene.parts.find((p) => p.id === target.id) ?? ({} as PartInstance)) ?? null
}

/** the open part's package, when it is one the project holds */
function openPackage(ctx: TutorialContext): PartPackage | undefined {
  const id = openPackageId(ctx)
  return id === null ? undefined : ctx.state.userPackages.find((p) => p.id === id)
}

function jointCount(ctx: TutorialContext): number {
  const pkg = openPackage(ctx)
  return pkg && pkg.geometry.kind === 'rig' ? pkg.geometry.joints.length : 0
}

const sameVector = (held: readonly number[], want: TutorialVector): boolean => want.every((w, i) => sameValue(held[i] ?? 0, w))

/** Do the two point the same way? An axis is a direction: (2, 0, 0) is the axis (1, 0, 0). */
function sameDirection(held: readonly number[], want: TutorialVector): boolean {
  const unit = (v: readonly number[]): number[] | null => {
    const len = Math.hypot(v[0] ?? 0, v[1] ?? 0, v[2] ?? 0)
    return len < 1e-9 ? null : [0, 1, 2].map((i) => (v[i] ?? 0) / len)
  }
  const a = unit(held)
  const b = unit(want)
  return a !== null && b !== null && b.every((w, i) => Math.abs(a[i]! - w) <= 1e-4)
}

function modelCount(ctx: TutorialContext): number {
  let n = 0
  for (const pkg of ctx.state.userPackages) for (const a of pkg.assets ?? []) if (a.mime.startsWith('model/')) n++
  return n
}

function sameValue(held: unknown, want: TutorialValue): boolean {
  if (typeof want === 'number') return typeof held === 'number' && Math.abs(held - want) <= 1e-6 * Math.max(1, Math.abs(want))
  return held === want
}

function selectedPart(ctx: TutorialContext): PartInstance | undefined {
  const ids = ctx.state.selectedIds
  return ids.length === 1 ? ctx.state.scene.parts.find((p) => p.id === ids[0]) : undefined
}

/**
 * A parameter of a placed part as the Inspector shows it: the copy's own value, else the default its part gives it.
 * A copy holds a value of its own only once one was set on it, or the project was saved.
 */
function paramOf(p: PartInstance, key: string): unknown {
  const own = (p.params as Record<string, unknown> | undefined)?.[key]
  if (own !== undefined || p.type !== 'part') return own
  const pkg = getPackage(p.packageId)
  return pkg ? packageParamSpecs(pkg).find((spec) => spec.key === key)?.default : undefined
}

interface Gate {
  /** what the counting conditions compare against, taken when the step comes up */
  begin?: (ctx: TutorialContext) => unknown
  done: (ctx: TutorialContext) => boolean
  /** what the step is still waiting for, as a sentence for the person. Asked after `done` said no. */
  waiting?: (ctx: TutorialContext) => string | null
  /** the app command that does what the condition waits for, shown as a button the person presses */
  offer?: string
}

/** How each condition is tested. */
export function gateOf(a: TutorialAdvance): Gate {
  switch (a.when) {
    case 'replayOpen':
    case 'replayAt':
    case 'replayLive':
      return replayGate(a)
    // a paused run is not running here: a step after "pause and look" that waits on Play must wait for it
    case 'running':
      return { done: (ctx) => ctx.state.running && !ctx.state.paused, waiting: (ctx) => t(ctx.state.paused ? M.waitResume : M.waitPlay), offer: 'sim.run' }
    case 'stopped':
      return { done: (ctx) => !ctx.state.running, waiting: () => t(M.waitStop), offer: 'sim.stop' }
    case 'paused':
      return { done: (ctx) => ctx.state.running && ctx.state.paused, waiting: (ctx) => t(ctx.state.running ? M.waitPause : M.waitPlayThenPause), offer: 'sim.pause' }
    case 'partPlaced':
      return {
        begin: (ctx) => countPlaced(ctx, a.part),
        // a running line makes cargo, which is not something the person placed
        done: (ctx) => !ctx.state.running && countPlaced(ctx, a.part) > (typeof ctx.since === 'number' ? ctx.since : 0),
      }
    case 'partSelected':
      return {
        done: (ctx) => {
          const p = selectedPart(ctx)
          return !!p && (a.part === undefined || packageOf(p) === a.part) && (a.name === undefined || (p.name ?? p.id) === a.name)
        },
      }
    case 'partOpened':
      return {
        done: (ctx) => {
          const id = openPackageId(ctx)
          return editTarget(ctx.state) !== null && (a.part === undefined || id === a.part)
        },
      }
    case 'partClosed':
      return { done: (ctx) => editTarget(ctx.state) === null }
    case 'nodeSelected':
      return {
        done: (ctx) => {
          const node = ctx.state.selectedRigNode
          return node !== null && (a.node === undefined || node.linkName === a.node)
        },
      }
    case 'jointAdded':
      return { begin: jointCount, done: (ctx) => jointCount(ctx) > (typeof ctx.since === 'number' ? ctx.since : 0) }
    case 'jointValue':
      return {
        done: (ctx) => {
          const pkg = openPackage(ctx)
          const joint = pkg && pkg.geometry.kind === 'rig' ? pkg.geometry.joints.find((j) => j.link === a.node) : undefined
          if (!pkg || !joint) return false
          // a limit as the Inspector shows it: degrees for a joint that turns
          const shownLimit = (v: number): number => (joint.type === 'revolute' ? (v * 180) / Math.PI : v)
          if (a.type !== undefined && joint.type !== a.type) return false
          if (a.axis !== undefined && !sameDirection(joint.axis, a.axis)) return false
          if (a.min !== undefined && !sameValue(shownLimit(joint.min), a.min)) return false
          if (a.max !== undefined && !sameValue(shownLimit(joint.max), a.max)) return false
          if (a.control === undefined && a.time === undefined) return true
          const plc = readJointPlcConfig(pkg.behavior ?? '')?.[joint.name]
          if (a.control !== undefined && (plc?.mode ?? 'none') !== a.control) return false
          return a.time === undefined || (plc !== undefined && 'time' in plc && sameValue(plc.time, a.time))
        },
      }
    case 'gripValue':
      return {
        done: (ctx) => {
          const pkg = openPackage(ctx)
          const link = pkg && pkg.geometry.kind === 'rig' ? pkg.geometry.links.find((l) => l.name === a.node) : undefined
          const grip = link?.grip
          if (!link || !grip) return false
          if (a.offset !== undefined && !sameVector(link.offset ?? [0, 0, 0], a.offset)) return false
          if (a.size !== undefined && !(grip.zone && sameVector(grip.zone.size, a.size))) return false
          if (a.centre !== undefined && !(grip.zone && sameVector(grip.zone.offset ?? [0, 0, 0], a.centre))) return false
          if (a.takes !== undefined && (grip.takes ? 'part' : 'any') !== a.takes) return false
          if (a.control !== undefined && (hasGripTag(readJointPlcConfig(pkg!.behavior ?? ''), a.node) ? 'grip' : 'none') !== a.control) return false
          return a.part === undefined || grip.takes?.part === a.part
        },
      }
    case 'magazineValue':
      return {
        done: (ctx) => {
          const pkg = openPackage(ctx)
          const link = pkg && pkg.geometry.kind === 'rig' ? pkg.geometry.links.find((l) => l.name === a.node) : undefined
          const mag = link?.magazine
          if (!link || !mag) return false
          const near = (now: number, want: number): boolean => Math.abs(now - want) <= 1e-6
          const tag = magazineTagOf(readJointPlcConfig(pkg!.behavior ?? ''), a.node)
          const step = link.array?.step ?? [0, 0, 0]
          if (a.part !== undefined && mag.part !== a.part) return false
          // the amount is the default of the capacity each placed copy sets, or the node's own number of positions
          if (a.amount !== undefined && (tag ? tag.capacity : link.array?.copies) !== a.amount) return false
          if (a.pitch !== undefined && !near(Math.hypot(step[0], step[1], step[2]), a.pitch)) return false
          if (a.out !== undefined && (mag.out ?? 'down') !== a.out) return false
          if (a.travel !== undefined && !near(mag.travel, a.travel)) return false
          if (a.offset !== undefined && !sameVector(link.offset ?? [0, 0, 0], a.offset)) return false
          return a.control === undefined || (tag ? 'tag' : 'none') === a.control
        },
      }
    case 'modelImported':
      return { begin: modelCount, done: (ctx) => modelCount(ctx) > (typeof ctx.since === 'number' ? ctx.since : 0) }
    case 'tagValue': {
      const holds = (ctx: TutorialContext): boolean => {
        const held = tagValueOf(ctx, a.tag)
        return held !== undefined && sameValue(held, a.equals)
      }
      const times = a.times ?? 1
      const want = shown(a.equals ?? true)
      if (times <= 1) {
        return {
          done: holds,
          waiting: (ctx) => tagWait(ctx, a.tag) ?? t(M.waitTagValue, { tag: a.tag, want, now: shown(tagValueOf(ctx, a.tag)) }),
        }
      }
      // Counts the times the tag came to hold the value, as this gate saw it. The overlay asks several times a
      // second, so a value held for less than that can be missed.
      let seen = 0
      let was = false
      return {
        begin: () => {
          seen = 0
          was = false
          return 0
        },
        done: (ctx) => {
          const now = holds(ctx)
          if (now && !was) seen += 1
          was = now
          return seen >= times
        },
        waiting: (ctx) => tagWait(ctx, a.tag) ?? t(M.waitTagCount, { tag: a.tag, want, seen, total: times }),
      }
    }
    case 'paramValue':
      return {
        done: (ctx) => {
          const sel = selectedPart(ctx)
          const candidates = a.part === undefined ? (sel ? [sel] : []) : placedParts(ctx).filter((p) => packageOf(p) === a.part)
          return candidates.some((p) => {
            const v = paramOf(p, a.param)
            return a.equals === undefined ? v !== undefined && v !== '' && v !== null : sameValue(v, a.equals)
          })
        },
      }
    case 'markValue':
      return {
        done: (ctx) =>
          ctx.state.running &&
          placedParts(ctx).some(
            (p) => (a.part === undefined || packageOf(p) === a.part) && (a.name === undefined || p.id === a.name || p.name === a.name) && sameValue(ctx.controller.marksOf(p.id)[a.mark], a.equals ?? true),
          ),
        waiting: (ctx) => (ctx.state.running ? null : t(M.waitMark)),
      }
    case 'problemsClear':
      return { done: (ctx) => !ctx.state.packageEdit && problemsClearFor(ctx.state.scene.parts, ctx.state.stProgram) }
    case 'testsPassed':
      return {
        begin: testMark,
        done: (ctx) => testPassedSince(typeof ctx.since === 'number' ? ctx.since : 0, a.test),
        waiting: (ctx) => {
          const since = typeof ctx.since === 'number' ? ctx.since : 0
          if (!testFailedLast(since, a.test)) return t(M.waitTest)
          const why = testFailedWhy(since, a.test)
          return why === null ? t(M.waitTestFailed) : t(M.waitTestFailedWhy, { why })
        },
        offer: 'sim.runTests',
      }
    case 'tagSequence': {
      const want = a.equals ?? true
      // how many of the tags have come to hold the value, in order, and whether the next one held it at the last look
      let at = 0
      let was = false
      return {
        begin: () => {
          at = 0
          was = false
          return 0
        },
        done: (ctx) => {
          const tag = a.tags[at]
          if (runningWatch(ctx) === null || tag === undefined) return at >= a.tags.length
          const held = tagValueOf(ctx, tag)
          const now = held !== undefined && sameValue(held, want)
          if (now && !was) {
            at += 1
            // the next tag starts as not seen, so one already holding the value counts when it is its turn
            was = false
          } else was = now
          return at >= a.tags.length
        },
        waiting: (ctx) => {
          const tag = a.tags[at]
          if (tag === undefined) return null
          return tagWait(ctx, tag) ?? t(M.waitTagCount, { tag, want: shown(want), seen: at, total: a.tags.length })
        },
      }
    }
    case 'programCompiles':
      return { done: compiles, waiting: compileWait }
    case 'programUses':
      return {
        done: (ctx) => compiles(ctx) && programUses(ctx.state.stProgram, a.name),
        waiting: (ctx) => compileWait(ctx) ?? t(M.waitUses, { name: a.name }),
      }
  }
}

/** the most of the view's height the card may be taken to cover */
const MAX_CARD_SHARE = 0.6

/** The share of the 3D view's height, from its bottom, that the step's floating card covers. 0 with no card on it. */
function cardShare(): number {
  if (typeof document === 'undefined') return 0
  const card = document.querySelector('.tut-card')?.getBoundingClientRect()
  const vp = document.querySelector('.viewport')?.getBoundingClientRect()
  if (!card || !vp || vp.height <= 0 || card.top >= vp.bottom || card.right <= vp.left || card.left >= vp.right) return 0
  return Math.min((vp.bottom - Math.max(card.top, vp.top)) / vp.height, MAX_CARD_SHARE)
}

/**
 * Frame the camera on the placed parts a step's view names, each by its name or its id. A name no part has is
 * skipped. It looks from the corner above that sees the part the step marks clearest (render viewSight.ts), so a
 * step looks the same each time it is shown, and the parts sit above the card when one covers the view.
 */
function frame(ctx: TutorialContext, names: readonly string[], marked: string | undefined): void {
  const want = new Set(names)
  const ids = placedParts(ctx).filter((p) => want.has(p.id) || (p.name !== undefined && want.has(p.name))).map((p) => p.id)
  if (ids.length === 0) return
  const see = marked !== undefined ? placedPartNamed(ctx, marked)?.id : undefined
  ctx.controller.view.focusOn(ids, { from: ISO_CORNERS, ...(see !== undefined ? { see } : {}), insetBottom: cardShare() })
}

/**
 * Scroll the program so its first line that contains `text` is on screen. False when the editor is not there to
 * scroll (the PLC panel is behind another), so the caller tries again. It moves the editor's view and nothing else.
 */
function revealProgramLine(text: string): boolean {
  const words = squeezed(text).split(' ')
  const view = programEditor()
  if (!view) return false
  if (words[0] === '') return true
  for (let n = 1; n <= view.state.doc.lines; n++) {
    const line = view.state.doc.line(n)
    if (!hasInOrder(squeezed(line.text), words)) continue
    view.dispatch({ effects: EditorView.scrollIntoView(line.from, { y: 'center' }) })
    break
  }
  return true
}

/**
 * Finds a step's line of the program for its ring. The first time the line is not on screen the program is scrolled
 * to it, once each time the step comes up (`enter`): after that the person scrolls where they like. Opening the PLC
 * panel puts the cursor in the editor, so the cursor being there does not hide the ring. A change to the program
 * since the step came up, with the cursor still there, does: the person is typing.
 */
function programLineFinder(text: string): { locate: () => Element | null; enter: () => void } {
  let revealed = false
  let before: unknown = null
  return {
    enter: () => {
      revealed = false
      before = null
    },
    locate: () => {
      const doc = programEditor()?.state.doc ?? null
      if (before === null) before = doc
      const typing = editorFocused() && doc !== before
      // read again once they have left the editor, so what they wrote is not taken for typing the next time
      if (!editorFocused()) before = doc
      const line = programLine(text, typing)
      if (line) revealed = true
      else if (!revealed && !typing) revealed = revealProgramLine(text)
      return line
    },
  }
}

/** What a spotlight is on screen now: the first of its selectors present. */
function elementOf(spot: TutorialSpotlight | undefined): Element | null {
  if (spot === undefined) return null
  for (const sel of selectorsOf(spot)) {
    const el = document.querySelector(sel)
    if (el) return el
  }
  return null
}

/**
 * A step's actions as one gate. They are done in order, and one whose condition already holds is passed over, so a
 * field that already has the value asked for is not waited on. `at` is the one to do now.
 */
function actionsGate(actions: readonly TutorialAction[], fallback: TutorialSpotlight | undefined): Pick<TutorialStep, 'begin' | 'done' | 'waiting' | 'locate' | 'actions' | 'actionsDone'> {
  const gates = actions.map((a) => gateOf(a.advance))
  // an action that rings a line of the program finds it as a step does: scrolled to once, when its turn comes
  const lines = actions.map((a) => {
    const spot = a.spotlight ?? fallback
    return typeof spot === 'object' && spot.place === 'program-text' ? programLineFinder(spot.text ?? '') : null
  })
  let at = 0
  let since: unknown
  /** the action whose line of the program was last scrolled to: once per action, so the person can scroll away */
  let shown = -1
  return {
    actions: actions.map((a) => a.text),
    actionsDone: () => at,
    begin: (ctx) => {
      at = 0
      shown = -1
      since = gates[0]?.begin?.(ctx)
      return 0
    },
    done: (ctx) => {
      while (at < gates.length && gates[at]!.done({ ...ctx, since })) {
        at += 1
        since = gates[at]?.begin?.(ctx)
      }
      return at >= gates.length
    },
    waiting: (ctx) => gates[at]?.waiting?.({ ...ctx, since }) ?? null,
    locate: () => {
      if (at >= actions.length) return null
      const line = lines[at]
      if (line && shown !== at) {
        shown = at
        line.enter()
      }
      // a field further down the Inspector than the last one is scrolled to by the overlay, as any place is
      return line?.locate() ?? elementOf(actions[at]!.spotlight ?? fallback)
    },
  }
}

// The marker asks for its part on every frame, so the answer is kept per list of parts: one pass over the scene
// for each name, until an edit makes a new list.
const namedIn = new WeakMap<readonly PartInstance[], Map<string, PartInstance | undefined>>()
function partNamed(parts: readonly PartInstance[], name: string): PartInstance | undefined {
  let names = namedIn.get(parts)
  if (!names) namedIn.set(parts, (names = new Map()))
  if (!names.has(name)) names.set(name, parts.find((p) => p.id === name || p.name === name))
  return names.get(name)
}

/** The placed part with this name or id. */
export const placedPartNamed = (ctx: TutorialContext, name: string): PartInstance | undefined => partNamed(placedParts(ctx), name)

/** Where the placed part with this name or id is, for the marker a step puts on it. Null when no part has the name. */
export const partPoint = (name: string, node: string | undefined) => (ctx: TutorialContext): [number, number, number] | null => {
  const part = partNamed(placedParts(ctx), name)
  if (!part) return null
  const view = ctx.controller.view
  // a node the part does not have leaves the marker on the part
  return (node !== undefined ? view.rigLinkCentre(part.id, node) : undefined) ?? view.partWorldPosition(part.id)
}

const captions = new WeakMap<readonly PartInstance[], Map<string, string>>()

/** The marker's caption: the author's label, or the name the Scene panel shows for that part. */
const partCaption = (name: string, label: string | undefined) => (ctx: TutorialContext): string | null => {
  const parts = placedParts(ctx)
  const part = partNamed(parts, name)
  if (!part) return null
  if (label !== undefined) return label
  // the shown name numbers the part among the others of its kind, so it is worked out once per list of parts too
  let shown = captions.get(parts)
  if (!shown) captions.set(parts, (shown = new Map()))
  let caption = shown.get(name)
  if (caption === undefined) shown.set(name, (caption = partDisplayName(part, parts)))
  return caption
}

/** A step picture as something an `<img>` shows. The bytes were checked to be the picture type the name says. */
function imageUrl(name: string, data: string): string {
  return `data:${tutorialImageMime(name)};base64,${data}`
}

// A clip is megabytes, so it is handed to the page as an object URL made once, not as a data URL built for every
// list of steps. One URL per file name: a file changed in the folder gets a new one and the old one is let go.
const clipUrls = new Map<string, { data: string; url: string }>()
function clipUrl(name: string, data: string): string | null {
  const had = clipUrls.get(name)
  if (had?.data === data) return had.url
  const bytes = base64ToBytes(data)
  if (bytes === null || typeof URL.createObjectURL !== 'function') return null
  if (had) URL.revokeObjectURL(had.url)
  const url = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>], { type: tutorialImageMime(name) }))
  clipUrls.set(name, { data, url })
  return url
}

/**
 * Let go of every clip the open project no longer has, or has with other bytes. Called when the project's tutorials
 * change, so the clips of a project that was closed do not stay in memory until the page reloads.
 */
export function releaseClips(imageData: (name: string) => string | null): void {
  for (const [name, held] of clipUrls) {
    if (imageData(name) === held.data) continue
    URL.revokeObjectURL(held.url)
    clipUrls.delete(name)
  }
}

/** @internal for the spec: how many clips are held */
export const heldClipCount = (): number => clipUrls.size

const RUN_LABEL = { play: M.continuePlay, pause: M.continuePause, stop: M.continueStop } as const

/** Apply a walkthrough's run or replay request on the preceding button press. */
export function operateRun(ctx: TutorialContext, run: WalkthroughRun): string | void {
  if (typeof run === 'object') return navigateReplay(ctx, run)
  const { running, paused } = ctx.state
  if (run === 'play') {
    if (!running) ctx.controller.run()
    else if (paused) ctx.controller.setPaused(false)
  } else if (run === 'pause') {
    if (running && !paused) ctx.controller.setPaused(true)
  } else if (running) ctx.controller.stop()
}

/**
 * The tutorial's steps for the overlay. `imageData` gives a picture's base64 by name (store.projectTutorialImage).
 * The button labels are getters, so they follow the locale. The text is the author's and is shown as written.
 * `runs` is a walkthrough's (walkthrough.ts): what continuing onto each step does to the run. The step before's
 * button does it, and its label says so. A tutorial file has none.
 */
export function stepsOfTutorial(tutorial: ProjectTutorial, imageData: (name: string) => string | null, runs: readonly (WalkthroughRun | undefined)[] = []): TutorialStep[] {
  const last = tutorial.steps.length - 1
  return tutorial.steps.map((s, i): TutorialStep => {
    const gate = s.advance ? gateOf(s.advance) : null
    const several = s.actions ? actionsGate(s.actions, s.spotlight) : null
    const line = typeof s.spotlight === 'object' && s.spotlight.place === 'program-text' && !several ? programLineFinder(s.spotlight.text ?? '') : null
    // A card's category is the part's, and the part may be one an earlier step of this tutorial imports: it is
    // looked up when the ring is drawn, not when the steps are made.
    const card = typeof s.spotlight === 'object' && (s.spotlight.place === 'part-card' || s.spotlight.place === 'part-edit') && !several ? s.spotlight : null
    const data = s.image !== undefined ? imageData(s.image) : null
    const clipData = s.video !== undefined ? imageData(s.video) : null
    const clip = s.video !== undefined && clipData !== null ? clipUrl(s.video, clipData) : null
    /** the placed part the step marks in the viewport, if it marks one */
    const onPart = typeof s.spotlight === 'object' && s.spotlight.place === 'placed-part' ? s.spotlight : null
    const step: TutorialStep = {
      id: `${tutorial.id}:${i}`,
      title: s.title,
      body: s.text,
      // with actions the ring is on the one to do now (actionsGate), never on the step's place while another is asked for
      // a card is found by `locate` below, which asks for its selectors anew each time
      ...(s.spotlight !== undefined && !several && !card ? { target: selectorsOf(s.spotlight) } : {}),
      ...(line ? { locate: line.locate } : {}),
      ...(card ? { locate: () => elementOf(card) } : {}),
      ...(several ?? {}),
      // a dimmed window would grey the part out
      ...(onPart !== null ? { placementHint: partPoint(onPart.name ?? '', onPart.node), hintPart: partCaption(onPart.name ?? '', onPart.label), dim: false as const } : {}),
      ...(onPart?.node !== undefined ? { hintNode: true } : {}),
      ...(s.question !== undefined ? { question: s.question } : {}),
      ...(s.dim === false ? { dim: false } : {}),
      ...(s.image !== undefined && data !== null ? { image: imageUrl(s.image, data) } : {}),
      ...(clip !== null ? { video: clip } : {}),
      ...(gate ? { done: gate.done, ...(gate.begin ? { begin: gate.begin } : {}), ...(gate.waiting ? { waiting: gate.waiting } : {}), ...(gate.offer ? { offer: gate.offer } : {}) } : {}),
      ...(s.view !== undefined || line
        ? {
            onEnter: (ctx: TutorialContext) => {
              line?.enter()
              if (s.view !== undefined) frame(ctx, s.view.parts, onPart?.name)
            },
          }
        : {}),
      // a card in the middle of the window would cover what the camera was just pointed at
      ...((s.view !== undefined && s.spotlight === undefined) || onPart !== null ? { anchor: 'bottom' as const } : {}),
    }
    if (!gate && !several && !s.question) {
      // the next step's run, done on this button (show_walkthrough has checked that this step ends on a button)
      const next = i < last ? runs[i + 1] : undefined
      if (next !== undefined) step.action = (ctx) => operateRun(ctx, next)
      Object.defineProperty(step, 'cta', { enumerable: true, get: () => typeof next === 'object' ? replayLabel(next) : t(next !== undefined ? RUN_LABEL[next] : i === last ? M.finish : M.continue) })
    }
    return step
  })
}
