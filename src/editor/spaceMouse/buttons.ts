// What a 3D mouse report does once parsed: whether motion may reach the view, and what a button press means.
// Pure, so the timing and gating rules are tested without a device or a DOM.

/** Holding a saved-view button this long saves the current view in it; a shorter press restores it. */
export const SAVE_VIEW_HOLD_MS = 800

/** The saved-view commands, by slot: spaceMouse.view1 .. view3. */
export function savedViewSlot(commandId: string): number | null {
  const m = /^spaceMouse\.view([1-3])$/.exec(commandId)
  return m ? Number(m[1]) : null
}

/**
 * Motion moves the view only in the app the person is working in, as 3D mouse drivers do: never while the page is
 * hidden or another window (a popped-out panel included) has the focus.
 */
export function motionAllowed(page: { hidden: boolean; focused: boolean }): boolean {
  return !page.hidden && page.focused
}

export type ButtonAction =
  | { kind: 'run'; commandId: string }
  | { kind: 'saveView'; slot: number }
  | { kind: 'restoreView'; slot: number }

/**
 * Follows held buttons to turn their edges into actions. A saved-view button acts on release, since only then is it
 * known whether it was held; every other command runs as the button goes down.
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

  /** forget held buttons (the device went away, or the app lost the focus) */
  clear(): void {
    this.downAt.clear()
  }
}
