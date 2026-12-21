// localStorage persistence for 3D mouse preferences (per browser/profile, never saved in a document).

import { DEFAULT_MOUSE3D_SETTINGS, sanitizeMouse3dSettings, type Mouse3dSettings } from '../../core/mouse3d'

export const MOUSE3D_KEY = 'oip-web/mouse3d'

const listeners = new Set<() => void>()

export function readStoredMouse3d(): Mouse3dSettings {
  try {
    if (typeof localStorage === 'undefined') return DEFAULT_MOUSE3D_SETTINGS
    const raw = localStorage.getItem(MOUSE3D_KEY)
    return raw ? sanitizeMouse3dSettings(JSON.parse(raw)) : DEFAULT_MOUSE3D_SETTINGS
  } catch {
    return DEFAULT_MOUSE3D_SETTINGS
  }
}

// Seed from storage at module load so edits before any device connects preserve earlier choices.
let active: Mouse3dSettings = readStoredMouse3d()
let rev = 0

/** Re-read stored preferences. */
export function initMouse3dPrefs(): void {
  active = readStoredMouse3d()
  rev++
}

export function mouse3dSettings(): Mouse3dSettings {
  return active
}

/**
 * Serialize preferences for localStorage. Cleared default buttons are written as '' so defaults
 * do not reappear on the next load.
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
    /* private mode or storage disabled */
  }
}

/** Update settings live and persist them. */
export function setMouse3dPref(patch: Partial<Mouse3dSettings>): void {
  install(sanitizeMouse3dSettings(storedForm({ ...active, ...patch })))
}

/** Bind a command id to a button name, or '' to unassign it. */
export function setMouse3dButton(name: string, commandId: string): void {
  const buttons = { ...active.buttons }
  if (commandId === '') delete buttons[name]
  else buttons[name] = commandId
  setMouse3dPref({ buttons })
}

export function subscribeMouse3d(fn: () => void): () => void {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function mouse3dRev(): number {
  return rev
}

/** Remembered dismissal of the browser WebHID full-access notice. */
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
    /* private mode or storage disabled */
  }
}
