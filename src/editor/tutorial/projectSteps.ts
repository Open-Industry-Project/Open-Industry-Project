// Loaded only for a project that has a tutorial (lessonCode.ts): nothing the first frame waits for imports it.
//
// A project's tutorial (core/project/projectTutorial.ts) as steps the tour overlay runs. The file is data: a step
// names a place and a condition from the format's fixed lists, and this module is where each name gets its meaning.
// A place becomes selectors for the spotlight. A condition becomes a test of the app's state. Nothing here acts for
// the person: no step selects, opens, writes or reveals anything. A step frames the camera on the parts its `view`
// names, which changes neither the document nor the run. The one thing more is an agent's walkthrough, whose steps
// may play, pause or stop the run on the person's press (walkthrough.ts). A tutorial file cannot.

import { defineMessages, t } from '../../core/i18n'
import {
  tutorialImageMime,
  type ProjectTutorial,
  type TutorialAdvance,
  type TutorialPlaceName,
  type TutorialSpotlight,
  type TutorialValue,
} from '../../core/project/projectTutorial'
import { base64ToBytes } from '../../core/parts/partAssets'
import { partDisplayName } from '../../core/parts/partDisplayName'
import type { PartInstance, SceneJSON } from '../../core/types'
import { watchNameOf } from '../../core/watchKeys'
import { watchElementKey } from '../../core/watchTable'
import type { TagValue } from '../../plc'
import { declaredAliases } from '../../plc/link/plcLink'
import { surfaceFor } from '../program/programWorkerClient'
import { editTarget } from '../store/store'
import { problemsClearFor, testFailedLast, testFailedWhy, testMark, testPassedSince } from './observed'
import type { TutorialContext, TutorialStep } from './steps'
import type { WalkthroughRun } from './walkthrough'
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

/** What each place is on screen: selectors in order, the first one present wins. */
export const PLACE_SELECTORS: Readonly<Record<TutorialPlaceName, (arg: string) => string[]>> = {
  play: () => ['[data-tutorial="play"]'],
  stop: () => ['[data-tutorial="stop"]'],
  help: () => ['[data-tutorial="shortcuts"]'],
  viewport: () => ['.viewport'],
  scene: () => [dock('tree'), tab('tree')],
  inspector: () => [dock('inspector'), '.inspector', tab('inspector')],
  parts: () => [dock('catalog'), tab('catalog')],
  plc: () => [dock('st'), '[data-floating="st"]', tab('st')],
  problems: () => [dock('problems'), tab('problems')],
  'import-part': () => ['[data-testid="catalog-import"]'],
  'parts-tab': (tab) => [`[data-tutorial="catalog-${quoted(tab)}"]`],
  'part-card': (part) => [`button[data-package-id="${quoted(part)}"]`, `[data-package-id="${quoted(part)}"]`],
  // the field itself: the row around it has no box of its own
  'inspector-field': (param) => {
    const row = `.inspector [data-param="${quoted(param)}"]`
    return [`${row} input`, `${row} select`, `${row} button`, row]
  },
  // The line is found by its text (programLine). With the PLC panel behind another one its tab is ringed. With the
  // panel in front and the line not on screen there is no ring.
  'program-text': () => [tab('st')],
  // a placed part is found in the scene, not in the page: the step marks its position in the viewport (partPoint)
  'placed-part': () => [],
}

/** one line's text as the editor shows it, with runs of spaces as one: a live value beside a variable adds some */
const squeezed = (text: string): string => text.replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * The first line of the program on screen that contains `text`. The editor draws only the lines in view, so a line
 * scrolled out of sight is not found and nothing is ringed. Nothing is ringed while the person is typing in the
 * editor either: every line they add above the ringed one would move the ring.
 */
function programLine(text: string): Element | null {
  const words = squeezed(text).split(' ')
  if (words[0] === '') return null
  if (document.activeElement?.closest('[data-tutorial="dock-st"] .cm-editor, [data-floating="st"] .cm-editor')) return null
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
  return PLACE_SELECTORS[spot.place](spot.tab ?? spot.part ?? spot.param ?? spot.text ?? spot.name ?? '')
}

/** the program's text without its comments, for a check of what the program names */
function withoutComments(source: string): string {
  return source
    .replace(/\(\*[\s\S]*?\*\)/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/\/\/[^\n]*/g, ' ')
}

/** Does the program name `name` as a whole word outside its comments? Case does not matter, as in the language. */
export function programUses(source: string, name: string): boolean {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, (ch) => `\\${ch}`)
  return new RegExp(`(^|[^A-Za-z0-9_])${escaped}($|[^A-Za-z0-9_])`, 'i').test(withoutComments(source))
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

// the declared bare-name aliases by their upper-cased spelling, one map per alias map
const declaredByUpper = new WeakMap<ReadonlyMap<string, string>, Map<string, string>>()

/** The table's key for `name`, or null: a listed key in any case, else an element the table answers without listing
 *  it (an array too long to list, a block's input). The table answers such an element in any case, and without its
 *  program instance when one instance holds it (core/watchTable.ts), so `Lane1.PT` is `Main.Lane1.PT`. */
function keyOf(watch: Watch, name: string): string | null {
  return watchNameOf(watch, name) ?? watchElementKey(watch, name)
}

/** The variable a bare name the program declares stands for, in any case: its inputs, outputs and bindable variables.
 *  Only those are indexed, since walking the whole table (plcLink.ts `Aliases`) builds every alias of a large
 *  program, about 0.9 s on an 800-part line. */
function declaredAliasInAnyCase(aliases: ReadonlyMap<string, string>, tag: string): string | undefined {
  const declared = declaredAliases(aliases)
  if (declared.size === 0) return undefined
  let m = declaredByUpper.get(aliases)
  if (!m) {
    m = new Map([...declared].map(([bare, target]) => [bare.toUpperCase(), target]))
    declaredByUpper.set(aliases, m)
  }
  return m.get(tag.toUpperCase())
}

/**
 * The running program's key for a tag a step names, or null when it has none. The tag is read as the rest of the
 * editor reads it: IEC names ignore case, and a controller running one program instance also answers to its variables
 * by bare name, so `OutCount` is `Main.OutCount` there (src/plc/DEVICE-IO.md, controller.plcAliases).
 *
 * A declared name is looked up first, in any case. Anything else is asked of the aliases by `get`, which builds the
 * whole table only for a path inside a variable (`Lane1.Count`) and needs that path in its declared case.
 */
function tagKey(ctx: TutorialContext, watch: Watch, tag: string): string | null {
  const own = keyOf(watch, tag)
  if (own !== null) return own
  const aliases = ctx.controller.plcAliases
  if (!aliases) return null
  const target = declaredAliasInAnyCase(aliases, tag) ?? aliases.get(tag)
  return target === undefined ? null : keyOf(watch, target)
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

function jointCount(ctx: TutorialContext): number {
  const id = openPackageId(ctx)
  const pkg = id === null ? undefined : ctx.state.userPackages.find((p) => p.id === id)
  return pkg && pkg.geometry.kind === 'rig' ? pkg.geometry.joints.length : 0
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

const paramOf = (p: PartInstance, key: string): unknown => (p.params as Record<string, unknown> | undefined)?.[key]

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

const programLineFinder = (text: string) => (): Element | null => programLine(text)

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

/** Put the run the way a walkthrough step asks: as the toolbar's Play, Pause and Stop would, and nothing if it already is. */
export function operateRun(ctx: TutorialContext, run: WalkthroughRun): void {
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
    const data = s.image !== undefined ? imageData(s.image) : null
    const clipData = s.video !== undefined ? imageData(s.video) : null
    const clip = s.video !== undefined && clipData !== null ? clipUrl(s.video, clipData) : null
    /** the placed part the step marks in the viewport, if it marks one */
    const onPart = typeof s.spotlight === 'object' && s.spotlight.place === 'placed-part' ? s.spotlight : null
    const step: TutorialStep = {
      id: `${tutorial.id}:${i}`,
      title: s.title,
      body: s.text,
      ...(s.spotlight !== undefined ? { target: selectorsOf(s.spotlight) } : {}),
      ...(typeof s.spotlight === 'object' && s.spotlight.place === 'program-text' ? { locate: programLineFinder(s.spotlight.text ?? '') } : {}),
      // a dimmed window would grey the part out
      ...(onPart !== null ? { placementHint: partPoint(onPart.name ?? '', onPart.node), hintPart: partCaption(onPart.name ?? '', onPart.label), dim: false as const } : {}),
      ...(onPart?.node !== undefined ? { hintNode: true } : {}),
      ...(s.question !== undefined ? { question: s.question } : {}),
      ...(s.dim === false ? { dim: false } : {}),
      ...(s.image !== undefined && data !== null ? { image: imageUrl(s.image, data) } : {}),
      ...(clip !== null ? { video: clip } : {}),
      ...(gate ? { done: gate.done, ...(gate.begin ? { begin: gate.begin } : {}), ...(gate.waiting ? { waiting: gate.waiting } : {}), ...(gate.offer ? { offer: gate.offer } : {}) } : {}),
      ...(s.view !== undefined ? { onEnter: (ctx: TutorialContext) => frame(ctx, s.view!.parts, onPart?.name) } : {}),
      // a card in the middle of the window would cover what the camera was just pointed at
      ...((s.view !== undefined && s.spotlight === undefined) || onPart !== null ? { anchor: 'bottom' as const } : {}),
    }
    if (!gate && !s.question) {
      // the next step's run, done on this button (show_walkthrough has checked that this step ends on a button)
      const next = i < last ? runs[i + 1] : undefined
      if (next !== undefined) step.action = (ctx) => operateRun(ctx, next)
      Object.defineProperty(step, 'cta', { enumerable: true, get: () => t(next !== undefined ? RUN_LABEL[next] : i === last ? M.finish : M.continue) })
    }
    return step
  })
}
