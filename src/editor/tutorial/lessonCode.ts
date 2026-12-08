// The code only a project's own tutorial needs: what turns its file into steps (projectSteps.ts) and the Lesson
// panel. Most visits open a project with no tutorial, so none of it is in the first frame. It is asked for when the
// open project has a tutorial (App.tsx), and the app and the tour overlay read it from here once it has come.
//
// The two modules come as one, so the panel and the steps appear in the same render: a run never shows on the
// overlay's floating card for the moment before its panel exists.

import { useEffect, useSyncExternalStore } from 'react'

type Steps = typeof import('./projectSteps')
type Panel = typeof import('../components/LessonPanel')

export interface LessonCode {
  stepsOfTutorial: Steps['stepsOfTutorial']
  partPoint: Steps['partPoint']
  placedPartNamed: Steps['placedPartNamed']
  releaseClips: Steps['releaseClips']
  LessonPanel: Panel['LessonPanel']
}

let loaded: LessonCode | null = null
let loading: Promise<LessonCode | null> | null = null
const listeners = new Set<() => void>()

/** the lesson code, or null while it has not come */
export const lessonCode = (): LessonCode | null => loaded

export function subscribeLessonCode(cb: () => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

/** The lesson code for a component, asked for once `wanted` is true: the open project has a tutorial. */
export function useLessonCode(wanted: boolean): LessonCode | null {
  const code = useSyncExternalStore(subscribeLessonCode, lessonCode)
  useEffect(() => {
    if (wanted) void loadLessonCode()
  }, [wanted])
  return code
}

/** Ask for the lesson code. Asking again while it is on its way, or once it is here, does nothing more. */
export function loadLessonCode(): Promise<LessonCode | null> {
  loading ??= Promise.all([import('./projectSteps'), import('../components/LessonPanel')]).then(
    ([steps, panel]) => {
      loaded = {
        stepsOfTutorial: steps.stepsOfTutorial,
        partPoint: steps.partPoint,
        placedPartNamed: steps.placedPartNamed,
        releaseClips: steps.releaseClips,
        LessonPanel: panel.LessonPanel,
      }
      for (const cb of listeners) cb()
      return loaded
    },
    (e: unknown) => {
      // the chunk did not arrive (offline, a deploy in between): the next ask tries again
      console.warn('[oip] the lesson code did not load', e)
      loading = null
      return null
    },
  )
  return loading
}
