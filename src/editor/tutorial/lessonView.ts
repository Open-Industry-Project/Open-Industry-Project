// The running project tutorial, as the Lesson panel shows it (components/LessonPanel.tsx). The tour overlay owns
// the run: its step, its gates and the spotlight. It publishes this view of it, and the panel draws the text in a
// dock, where it covers nothing. While no Lesson panel is on screen the overlay draws its floating card instead.

import type { TutorialStep } from './steps'

export interface LessonView {
  /** the tutorial's id and title */
  id: string
  title: string
  steps: readonly TutorialStep[]
  /** the step on show, and the furthest one reached */
  index: number
  reached: number
  /** what the step on show is still waiting for, when its gate can say */
  waiting: string | null
  /** how many of the step's actions are done, for a step that lists several */
  actionsDone: number
  /** press the step's own button (Continue or Finish) */
  cta: () => void
  /** move on from a step being read again */
  next: () => void
  back: () => void
  /** show a step already reached */
  show: (index: number) => void
  /** go back to the first step, with the tutorial's starting program if it has one */
  restart: () => void
  /** does the tutorial carry a starting program for restart to put back? */
  hasStart: boolean
  end: () => void
  /** move on from a step that waits, without waiting: a walkthrough's, which explains and never holds the person.
   *  null for a lesson, whose steps are the person's work */
  skip: (() => void) | null
}

let view: LessonView | null = null
let panels = 0
const listeners = new Set<() => void>()
const changed = (): void => {
  for (const cb of listeners) cb()
}

export function subscribeLesson(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export const lessonView = (): LessonView | null => view

/** the overlay's: the run to show, or null when none is running here */
export function publishLesson(next: LessonView | null): void {
  if (view === next) return
  view = next
  changed()
}

/** is a Lesson panel on screen to show the run? */
export const lessonPanelShown = (): boolean => panels > 0

/** a Lesson panel came on screen; the returned function says it left */
export function lessonPanelOnScreen(): () => void {
  panels += 1
  changed()
  let left = false
  return () => {
    if (left) return
    left = true
    panels -= 1
    changed()
  }
}
