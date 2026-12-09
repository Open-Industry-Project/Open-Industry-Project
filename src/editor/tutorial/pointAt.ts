// A phrase of a step's text that names a placed part is a button (components/TutorialStepText.tsx). With the pointer
// on it, or pressed, it asks the tour overlay, which owns the marker in the viewport, to show which part that is.
// The person points or presses, and it changes neither the document nor the run.

export interface PointedPart {
  /** the placed part's name or id */
  name: string
  node?: string
  /** the marker's caption: the phrase */
  label: string
  /**
   * Pressed: the mark stays a few seconds after the pointer leaves, and a part out of view is framed first. Not
   * pressed, the mark is there only while the pointer is on the phrase, and the camera stays where it is.
   */
  held: boolean
}

const listeners = new Set<(part: PointedPart | null) => void>()

export function pointAtPart(part: PointedPart): void {
  for (const cb of listeners) cb(part)
}

/** the pointer left the phrase: a mark that was not pressed for goes */
export function stopPointingAt(): void {
  for (const cb of listeners) cb(null)
}

export function onPointAtPart(cb: (part: PointedPart | null) => void): () => void {
  listeners.add(cb)
  return () => listeners.delete(cb)
}
