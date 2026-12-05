import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_SPACE_MOUSE_SETTINGS } from '../../core/spaceMouse'
import { ButtonTracker, motionAllowed, SAVE_VIEW_HOLD_MS, savedViewSlot } from './buttons'
import { initSpaceMousePrefs, readStoredSpaceMouse, setSpaceMouseButton, setSpaceMousePref, SPACE_MOUSE_KEY, spaceMouseRev, spaceMouseSettings, subscribeSpaceMouse } from './prefs'
import { savedView, writeSavedView, SAVED_VIEWS_KEY } from './savedViews'
import { gamepadName } from './gamepad'
import { FULL_ACCESS_ASKED_KEY, fullAccessAsked, rememberFullAccessAsked } from './prefs'
import { COMMANDS } from '../commands'
import { isThreeDMouse as coreHid, isThreeDMouseDriverGamepad as coreDriverPad, isThreeDMouseGamepad as corePad } from '../../core/spaceMouse'
import { isThreeDMouse as watchHid, isThreeDMouseDriverGamepad as watchDriverPad, isThreeDMouseGamepad as watchPad } from './lazyStart'
import { WHEEL_GUARD_MS, WheelMotion, wheelSwallowed } from './wheelGuard'

function fakeStorage(seed: Record<string, string> = {}) {
  const map = new Map(Object.entries(seed))
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  }
}

let storage = fakeStorage()
beforeEach(() => {
  storage = fakeStorage()
  vi.stubGlobal('localStorage', storage)
  initSpaceMousePrefs()
})
afterEach(() => vi.unstubAllGlobals())

describe('space mouse prefs', () => {
  it('reads the defaults with nothing stored, or a bad blob', () => {
    expect(readStoredSpaceMouse()).toEqual(DEFAULT_SPACE_MOUSE_SETTINGS)
    storage.setItem(SPACE_MOUSE_KEY, '{not json')
    expect(readStoredSpaceMouse()).toEqual(DEFAULT_SPACE_MOUSE_SETTINGS)
  })

  it('applies a change live, persists it and tells subscribers', () => {
    const seen = vi.fn()
    const off = subscribeSpaceMouse(seen)
    const before = spaceMouseRev()
    setSpaceMousePref({ speed: 2, lockRotation: true })
    off()
    expect(seen).toHaveBeenCalledOnce()
    expect(spaceMouseRev()).toBe(before + 1)
    expect(spaceMouseSettings().speed).toBe(2)
    expect(readStoredSpaceMouse().lockRotation).toBe(true)
  })

  it('clamps a bad value from a control', () => {
    setSpaceMousePref({ speed: 99 })
    expect(spaceMouseSettings().speed).toBe(4)
  })

  it('keeps a default button cleared to None across a reload', () => {
    setSpaceMouseButton('fit', '')
    expect(spaceMouseSettings().buttons.fit).toBeUndefined()
    initSpaceMousePrefs()
    expect(spaceMouseSettings().buttons.fit).toBeUndefined()
    setSpaceMouseButton('key1', 'view.top')
    initSpaceMousePrefs()
    expect(spaceMouseSettings().buttons.key1).toBe('view.top')
  })
})

describe('button actions', () => {
  it('runs an ordinary command as the button goes down, and nothing on release', () => {
    const b = new ButtonTracker()
    expect(b.press(2, 'view.focus', 0)).toEqual({ kind: 'run', commandId: 'view.focus' })
    expect(b.release(2, 50)).toBeNull()
  })

  it('ignores an unassigned button', () => {
    expect(new ButtonTracker().press(13, undefined, 0)).toBeNull()
  })

  it('restores a saved view on a short press, saves on a hold', () => {
    const b = new ButtonTracker()
    expect(b.press(103, 'spaceMouse.view1', 1000)).toBeNull()
    expect(b.release(103, 1000 + SAVE_VIEW_HOLD_MS - 1)).toEqual({ kind: 'restoreView', slot: 1 })
    b.press(104, 'spaceMouse.view2', 0)
    expect(b.release(104, SAVE_VIEW_HOLD_MS)).toEqual({ kind: 'saveView', slot: 2 })
  })

  it('forgets a held saved-view button on clear', () => {
    const b = new ButtonTracker()
    b.press(105, 'spaceMouse.view3', 0)
    b.clear()
    expect(b.release(105, 2000)).toBeNull()
  })

  it('knows the saved-view commands', () => {
    expect(savedViewSlot('spaceMouse.view3')).toBe(3)
    expect(savedViewSlot('spaceMouse.view4')).toBeNull()
    expect(savedViewSlot('view.top')).toBeNull()
  })
})

describe('focus gating', () => {
  it('moves only a visible, focused page', () => {
    expect(motionAllowed({ hidden: false, focused: true })).toBe(true)
    expect(motionAllowed({ hidden: false, focused: false })).toBe(false)
    expect(motionAllowed({ hidden: true, focused: true })).toBe(false)
  })
})

describe('saved views', () => {
  it('keeps a pose per scene key and slot', () => {
    const pose = { px: 1, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }
    writeSavedView('scene-a', 1, pose)
    expect(savedView('scene-a', 1)).toEqual(pose)
    expect(savedView('scene-a', 2)).toBeNull()
    expect(savedView('scene-b', 1)).toBeNull()
  })

  it('reads a malformed entry as empty', () => {
    storage.setItem(SAVED_VIEWS_KEY, JSON.stringify({ 'scene-a': { 1: { px: 'x' } } }))
    expect(savedView('scene-a', 1)).toBeNull()
  })
})

describe('default button assignments', () => {
  it('name real commands', () => {
    const ids = new Set(COMMANDS.map((c) => c.id))
    for (const [button, id] of Object.entries(DEFAULT_SPACE_MOUSE_SETTINGS.buttons)) expect(ids.has(id), `${button} -> ${id}`).toBe(true)
  })
})

describe('gamepad path', () => {
  it('names the device from Chrome and Firefox gamepad ids', () => {
    expect(gamepadName('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toBe('SpaceMouse Enterprise')
    expect(gamepadName('256f-c633-SpaceMouse Enterprise')).toBe('SpaceMouse Enterprise')
    expect(gamepadName('something else')).toBe('')
  })

  it('remembers that the full-access notice was dismissed', () => {
    expect(fullAccessAsked()).toBe(false)
    rememberFullAccessAsked()
    expect(fullAccessAsked()).toBe(true)
    expect(storage.map.get(FULL_ACCESS_ASKED_KEY)).toBe('1')
  })
})

describe('the 3D mouse watcher', () => {
  it('matches the same devices as core/spaceMouse.ts', () => {
    for (const [v, p] of [[0x256f, 0xc633], [0x256f, 0x0001], [0x046d, 0xc626], [0x046d, 0xc5ff], [0x046d, 0xc700], [0x045e, 0x028e]] as const) {
      expect(watchHid(v, p), `${v.toString(16)}:${p.toString(16)}`).toBe(coreHid(v, p))
    }
    for (const id of [
      'SpaceMouse Enterprise (Vendor: 256f Product: c633)',
      '256f-c635-SpaceMouse Compact',
      '46d-c626-3Dconnexion Space Navigator',
      'Xbox Controller (Vendor: 045e Product: 028e)',
      'Unknown Gamepad (Vendor: beef Product: 046d)',
      'beef-046d-Unknown Gamepad',
      'Standard Gamepad',
    ]) {
      expect(watchPad(id), id).toBe(corePad(id))
      expect(watchDriverPad(id), id).toBe(coreDriverPad(id))
    }
  })
})

describe('the wheel guard', () => {
  it("swallows a wheel only within WHEEL_GUARD_MS of the device's last motion", () => {
    expect(wheelSwallowed(null, 1000)).toBe(false)
    expect(wheelSwallowed(1000, 1000)).toBe(true)
    expect(wheelSwallowed(1000, 1000 + WHEEL_GUARD_MS)).toBe(true)
    expect(wheelSwallowed(1000, 1001 + WHEEL_GUARD_MS)).toBe(false)
  })

  it('counts only a deflected cap as motion', () => {
    const g = new WheelMotion()
    g.motion([0, 0, 0, 0, 0, 0], 1000)
    expect(g.swallows(1010)).toBe(false)
    g.motion([0, 0, 0, 0, 0, 40], 1000)
    g.motion([0, 0, 0, 0, 0, 0], 1100)
    // the cap let go 100 ms after its last push: the driver's last wheel events still land in the window
    expect(g.swallows(1100)).toBe(true)
    expect(g.swallows(1000 + WHEEL_GUARD_MS + 1)).toBe(false)
  })
})
