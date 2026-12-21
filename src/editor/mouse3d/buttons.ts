// Rules for turning 3D mouse inputs into actions: focus gating and press/hold button timing.

/** Holding a saved-view button this long saves the current view; a shorter press restores it. */
export const SAVE_VIEW_HOLD_MS = 800

/** Parse slot 1..3 from a saved-view command id (`mouse3d.view1`..`view3`). */
export function savedViewSlot(commandId: string): number | null {
  const m = /^mouse3d\.view([1-3])$/.exec(commandId)
  return m ? Number(m[1]) : null
}

/** Motion and buttons act only while the editor page is visible and focused. */
export function motionAllowed(page: { hidden: boolean; focused: boolean }): boolean {
  return !page.hidden && page.focused
}

export type ButtonAction =
  | { kind: 'run'; commandId: string }
  | { kind: 'saveView'; slot: number }
  | { kind: 'restoreView'; slot: number }

/**
 * Turns button press and release edges into actions. Saved-view buttons act on release once hold
 * duration is known; every other command runs immediately on press.
 */
export class ButtonTracker {
  private readonly downAt = new Map<number, { at: number; commandId: string }>()

  press(code: number, commandId: string | undefined, now: number): ButtonAction | null {
    if (!commandId) return null
    if (savedViewSlot(commandId) !== null) {
      this.downAt.set(code, { at: now, commandId })
      return null
    }
    return { kind: 'run', commandId }
  }

  release(code: number, now: number): ButtonAction | null {
    const down = this.downAt.get(code)
    if (!down) return null
    this.downAt.delete(code)
    const slot = savedViewSlot(down.commandId)!
    return now - down.at >= SAVE_VIEW_HOLD_MS ? { kind: 'saveView', slot } : { kind: 'restoreView', slot }
  }

  /** Forget held buttons when the device disconnects or the window loses focus. */
  clear(): void {
    this.downAt.clear()
  }
}
