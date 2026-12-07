/**
 * The localStorage half of the 3D mouse settings: core/mouse3d.ts owns what the settings are and how they turn
 * a report into motion, this owns what was picked last time. Same split as navigationPrefs.ts. A per-browser
 * preference, never a document setting.
 */
import { DEFAULT_MOUSE3D_SETTINGS, sanitizeMouse3dSettings, type Mouse3dSettings } from '../../core/mouse3d'

export const MOUSE3D_KEY = 'oip-web/mouse3d'

const listeners = new Set<() => void>()

export function readStoredMouse3d(): Mouse3dSettings {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_MOUSE3D_SETTINGS
    const raw = localStorage.getItem(MOUSE3D_KEY)
    return raw ? sanitizeMouse3dSettings(JSON.parse(raw)) : DEFAULT_MOUSE3D_SETTINGS
  } catch {
    return DEFAULT_MOUSE3D_SETTINGS // private mode / storage disabled / bad JSON
  }
}

// Read at load: Settings and the rotation-lock command can run before any device starts the device code, and a
// change made on top of the defaults would save them over the stored values.
let active: Mouse3dSettings = readStoredMouse3d()
let rev = 0

/** Install what is stored again (the device code calls it when it starts). */
export function initMouse3dPrefs(): void {
  active = readStoredMouse3d()
  rev++
}

export function mouse3dSettings(): Mouse3dSettings {
  return active
}

/**
 * What goes into storage. A default button cleared to None is written as '' so the default does not come back on
 * the next read (sanitizeMouse3dSettings drops '' and keeps the default for a missing key).
 */
export function storedForm(s: Mouse3dSettings): Mouse3dSettings {
  const buttons: Record<string, string> = { ...s.buttons }
  for (const name of Object.keys(DEFAULT_MOUSE3D_SETTINGS.buttons)) if (!(name in buttons)) buttons[name] = ''
  return { ...s, buttons }
}

function install(next: Mouse3dSettings): void {
  active = next
  rev++
  for (const l of listeners) l()
  try {
    localStorage.setItem(MOUSE3D_KEY, JSON.stringify(storedForm(next)))
  } catch {
    /* private mode / storage disabled: still applies for this load */
  }
}

/** Change settings live and persist. The result is sanitized, so a bad value from a control cannot stick. */
export function setMouse3dPref(patch: Partial<Mouse3dSettings>): void {
  install(sanitizeMouse3dSettings(storedForm({ ...active, ...patch })))
}

/** Assign a command id to a device button, or '' for none. */
export function setMouse3dButton(name: string, commandId: string): void {
  const buttons = { ...active.buttons }
  if (commandId === '') delete buttons[name]
  else buttons[name] = commandId
  setMouse3dPref({ buttons })
}

/** useSyncExternalStore pair */
export function subscribeMouse3d(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function mouse3dRev(): number {
  return rev
}

/** Set once the person dismissed the "allow full access" notice, so it is never shown again in this browser. */
export const FULL_ACCESS_ASKED_KEY = 'oip-web/mouse3d-full-access-asked'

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
