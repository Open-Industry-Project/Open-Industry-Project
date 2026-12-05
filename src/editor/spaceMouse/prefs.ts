/**
 * The localStorage half of the 3D mouse settings: core/spaceMouse.ts owns what the settings are and how they turn
 * a report into motion, this owns what was picked last time. Same split as navigationPrefs.ts. A per-browser
 * preference, never a document setting.
 */
import { DEFAULT_SPACE_MOUSE_SETTINGS, sanitizeSpaceMouseSettings, type SpaceMouseSettings } from '../../core/spaceMouse'

export const SPACE_MOUSE_KEY = 'oip-web/space-mouse'

let active: SpaceMouseSettings = DEFAULT_SPACE_MOUSE_SETTINGS
let rev = 0
const listeners = new Set<() => void>()

export function readStoredSpaceMouse(): SpaceMouseSettings {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_SPACE_MOUSE_SETTINGS
    const raw = localStorage.getItem(SPACE_MOUSE_KEY)
    return raw ? sanitizeSpaceMouseSettings(JSON.parse(raw)) : DEFAULT_SPACE_MOUSE_SETTINGS
  } catch {
    return DEFAULT_SPACE_MOUSE_SETTINGS // private mode / storage disabled / bad JSON
  }
}

/** Boot: install what was stored. */
export function initSpaceMousePrefs(): void {
  active = readStoredSpaceMouse()
  rev++
}

export function spaceMouseSettings(): SpaceMouseSettings {
  return active
}

/**
 * What goes into storage. A default button cleared to None is written as '' so the default does not come back on
 * the next read (sanitizeSpaceMouseSettings drops '' and keeps the default for a missing key).
 */
export function storedForm(s: SpaceMouseSettings): SpaceMouseSettings {
  const buttons: Record<string, string> = { ...s.buttons }
  for (const name of Object.keys(DEFAULT_SPACE_MOUSE_SETTINGS.buttons)) if (!(name in buttons)) buttons[name] = ''
  return { ...s, buttons }
}

function install(next: SpaceMouseSettings): void {
  active = next
  rev++
  for (const l of listeners) l()
  try {
    localStorage.setItem(SPACE_MOUSE_KEY, JSON.stringify(storedForm(next)))
  } catch {
    /* private mode / storage disabled: still applies for this load */
  }
}

/** Change settings live and persist. The result is sanitized, so a bad value from a control cannot stick. */
export function setSpaceMousePref(patch: Partial<SpaceMouseSettings>): void {
  install(sanitizeSpaceMouseSettings(storedForm({ ...active, ...patch })))
}

/** Assign a command id to a device button, or '' for none. */
export function setSpaceMouseButton(name: string, commandId: string): void {
  const buttons = { ...active.buttons }
  if (commandId === '') delete buttons[name]
  else buttons[name] = commandId
  setSpaceMousePref({ buttons })
}

/** useSyncExternalStore pair */
export function subscribeSpaceMouse(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function spaceMouseRev(): number {
  return rev
}

/** Set once the person dismissed the "allow full access" notice, so it is never shown again in this browser. */
export const FULL_ACCESS_ASKED_KEY = 'oip-web/space-mouse-full-access-asked'

export function fullAccessAsked(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(FULL_ACCESS_ASKED_KEY) === '1'
  } catch {
    return false
  }
}

export function rememberFullAccessAsked(): void {
  try {
    localStorage.setItem(FULL_ACCESS_ASKED_KEY, '1')
  } catch {
    /* private mode / storage disabled: it asks again on the next load */
  }
}
