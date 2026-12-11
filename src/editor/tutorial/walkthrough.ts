// A walkthrough: steps an agent shows the person to explain part of the open project, such as what a rung of the
// program does or how a line sorts a box (docs/project-tutorials.md "Walkthroughs"). It is a tutorial in the same
// format, run in the Lesson panel by the tour overlay, but the project does not keep it. It is not saved, offered,
// resumed after a reload or written to the document, and it carries no starting program, picture or clip.
//
// The agent tool hands one over here, and the overlay picks it up. The overlay says back where the person is in it
// and how it ended, which get_context reports.
//
// Unlike a tutorial file, a walkthrough may operate the run: a step can play, pause or stop the simulation. The
// agent that shows it can already do that with its own tools, so this adds no power. It only ties the run to the
// step. It happens when the person presses the step before's button, which says so. It never edits the document.
// A tutorial file holds no action (projectTutorial.ts), and save_tutorial turns each one into a wait.

import type { ProjectTutorial } from '../../core/project/projectTutorial'

/** The run id of a walkthrough. A tutorial file's id cannot start with '~' (projectTutorial.ts TUTORIAL_ID). */
export const WALKTHROUGH_ID = '~walkthrough'

/** what a walkthrough step does to the run as the person continues onto it. `play` starts it or carries on a paused one. */
export const WALKTHROUGH_RUNS = ['play', 'pause', 'stop'] as const
export type WalkthroughRun = (typeof WALKTHROUGH_RUNS)[number]

/** how the last walkthrough ended: the person went through every step, or closed it early */
export type WalkthroughEnd = 'finished' | 'closed'

interface Shown {
  tutorial: ProjectTutorial
  /** per step, what continuing onto it does to the run */
  runs: readonly (WalkthroughRun | undefined)[]
  /** counts walkthroughs handed over, so the same object shown twice is a new run */
  seq: number
}

let shown: Shown | null = null
let seq = 0
let lastEnd: { title: string; end: WalkthroughEnd; step: number } | null = null
/** a tour overlay is mounted to run one (it is not on a phone, or before the viewport exists) */
let overlays = 0
/** the overlay is running something else: the app's tour or one of the project's tutorials */
let busyWith: string | null = null
const listeners = new Set<() => void>()
const changed = (): void => {
  for (const cb of listeners) cb()
}

export function subscribeWalkthrough(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** the walkthrough to run, or null */
export const walkthrough = (): Shown | null => shown

/** is a walkthrough handed over and not yet ended? */
export const walkthroughShown = (): boolean => shown !== null

/** how the last one ended, until the next one is shown */
export const lastWalkthroughEnd = (): { title: string; end: WalkthroughEnd; step: number } | null => lastEnd

/** Why a walkthrough cannot be shown now, or null. The overlay mounts with the viewport, in either layout. */
export function walkthroughRefusal(): string | null {
  if (overlays === 0) return 'the editor is still loading; try again in a moment'
  if (busyWith !== null) return `the person is in ${busyWith}; a walkthrough would take its place. Ask them to end it first`
  return null
}

/** Show `tutorial` as a walkthrough, with what each step does to the run. One already showing is replaced. */
export function showWalkthrough(tutorial: ProjectTutorial, runs: readonly (WalkthroughRun | undefined)[] = []): void {
  seq += 1
  shown = { tutorial: { ...tutorial, id: WALKTHROUGH_ID }, runs, seq }
  lastEnd = null
  changed()
}

/** The overlay's: the walkthrough ended on step `step` (from 0). */
export function endWalkthrough(end: WalkthroughEnd, step: number): void {
  if (shown === null) return
  lastEnd = { title: shown.tutorial.title, end, step }
  shown = null
  changed()
}

/** The overlay's: it is mounted. The returned function says it left. */
export function walkthroughOverlayMounted(): () => void {
  overlays += 1
  let left = false
  return () => {
    if (left) return
    left = true
    overlays -= 1
  }
}

/** The overlay's: what it is running that is not a walkthrough, or null. */
export function setWalkthroughBusy(what: string | null): void {
  busyWith = what
}
