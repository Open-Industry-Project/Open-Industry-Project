import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DEFAULT_MOUSE3D_SETTINGS } from '../../core/mouse3d'
import { ButtonTracker, motionAllowed, SAVE_VIEW_HOLD_MS, savedViewSlot } from './buttons'
import { initMouse3dPrefs, readStoredMouse3d, setMouse3dButton, setMouse3dPref, MOUSE3D_KEY, mouse3dRev, mouse3dSettings, subscribeMouse3d } from './prefs'
import { savedView, writeSavedView, SAVED_VIEWS_KEY } from './savedViews'
import { gamepadName } from './gamepad'
import { WHEEL_GUARD_MS, WheelMotion, wheelSwallowed } from './wheelGuard'
import { FULL_ACCESS_ASKED_KEY, fullAccessAsked, rememberFullAccessAsked } from './prefs'
import { COMMANDS } from '../commands'
import { hasMultiAxisCollection, isThreeDMouse as coreHid, isThreeDMouseGamepad as corePad } from '../../core/mouse3d'
import { isThreeDMouse as watchHid, isThreeDMouseDevice as watchDevice, isThreeDMouseGamepad as watchPad } from './lazyStart'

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
  initMouse3dPrefs()
})
afterEach(() => vi.unstubAllGlobals())

describe('3D mouse prefs', () => {
  it('reads the defaults with nothing stored, or a bad blob', () => {
    expect(readStoredMouse3d()).toEqual(DEFAULT_MOUSE3D_SETTINGS)
    storage.setItem(MOUSE3D_KEY, '{not json')
    expect(readStoredMouse3d()).toEqual(DEFAULT_MOUSE3D_SETTINGS)
  })

  it('applies a change live, persists it and tells subscribers', () => {
    const seen = vi.fn()
    const off = subscribeMouse3d(seen)
    const before = mouse3dRev()
    setMouse3dPref({ speed: 2, lockRotation: true })
    off()
    expect(seen).toHaveBeenCalledOnce()
    expect(mouse3dRev()).toBe(before + 1)
    expect(mouse3dSettings().speed).toBe(2)
    expect(readStoredMouse3d().lockRotation).toBe(true)
  })

  it('clamps a bad value from a control', () => {
    setMouse3dPref({ speed: 99 })
    expect(mouse3dSettings().speed).toBe(4)
  })

  it('keeps a default button cleared to None across a reload', () => {
    setMouse3dButton('fit', '')
    expect(mouse3dSettings().buttons.fit).toBeUndefined()
    initMouse3dPrefs()
    expect(mouse3dSettings().buttons.fit).toBeUndefined()
    setMouse3dButton('key1', 'view.top')
    initMouse3dPrefs()
    expect(mouse3dSettings().buttons.key1).toBe('view.top')
  })

  it('reads what is stored when the module loads, so a change before any device keeps the rest', async () => {
    storage.setItem(MOUSE3D_KEY, JSON.stringify({ ...DEFAULT_MOUSE3D_SETTINGS, speed: 2.5, mode: 'camera', buttons: { fit: 'view.top' } }))
    vi.resetModules()
    // a fresh copy of the module, with no initMouse3dPrefs: Settings or the lock command before a device is seen
    const fresh = await import('./prefs')
    expect(fresh.mouse3dSettings().speed).toBe(2.5)
    expect(fresh.mouse3dSettings().mode).toBe('camera')
    fresh.setMouse3dPref({ lockRotation: true })
    const stored = fresh.readStoredMouse3d()
    expect(stored.lockRotation).toBe(true)
    expect(stored.speed).toBe(2.5)
    expect(stored.mode).toBe('camera')
    expect(stored.buttons.fit).toBe('view.top')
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
    expect(b.press(103, 'mouse3d.view1', 1000)).toBeNull()
    expect(b.release(103, 1000 + SAVE_VIEW_HOLD_MS - 1)).toEqual({ kind: 'restoreView', slot: 1 })
    b.press(104, 'mouse3d.view2', 0)
    expect(b.release(104, SAVE_VIEW_HOLD_MS)).toEqual({ kind: 'saveView', slot: 2 })
  })

  it('forgets a held saved-view button on clear', () => {
    const b = new ButtonTracker()
    b.press(105, 'mouse3d.view3', 0)
    b.clear()
    expect(b.release(105, 2000)).toBeNull()
  })

  it('knows the saved-view commands', () => {
    expect(savedViewSlot('mouse3d.view3')).toBe(3)
    expect(savedViewSlot('mouse3d.view4')).toBeNull()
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
    for (const [button, id] of Object.entries(DEFAULT_MOUSE3D_SETTINGS.buttons)) expect(ids.has(id), `${button} -> ${id}`).toBe(true)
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
  it('matches the same devices as core/mouse3d.ts', () => {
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
    }
    expect(watchPad('Unknown Gamepad (Vendor: beef Product: 046d)')).toBe(false)
  })

  it('takes a WebHID device only with a multi-axis collection, when the browser lists collections', () => {
    const axis = { usagePage: 0x01, usage: 0x08 }
    const keyboard = { usagePage: 0x01, usage: 0x06 }
    for (const collections of [undefined, [axis], [keyboard], [keyboard, axis], []]) {
      for (const [v, p] of [[0x256f, 0xc633], [0x256f, 0xc652], [0x046d, 0xc626], [0x046d, 0xc52b]] as const) {
        const core = coreHid(v, p) && (collections === undefined || hasMultiAxisCollection(collections))
        expect(watchDevice({ vendorId: v, productId: p, collections }), `${v.toString(16)}:${p.toString(16)} ${JSON.stringify(collections)}`).toBe(core)
      }
    }
    expect(watchDevice({ vendorId: 0x256f, productId: 0xc652, collections: [keyboard] })).toBe(false)
  })
})

describe('the wheel guard', () => {
  const still = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }

  it('swallows a wheel only within WHEEL_GUARD_MS of the last motion', () => {
    expect(wheelSwallowed(null, 1000)).toBe(false)
    expect(wheelSwallowed(1000, 1000)).toBe(true)
    expect(wheelSwallowed(1000, 1000 + WHEEL_GUARD_MS)).toBe(true)
    expect(wheelSwallowed(1000, 1001 + WHEEL_GUARD_MS)).toBe(false)
  })

  it('counts only motion the view is given, so a resting hand inside the deadzone leaves the wheel working', () => {
    const g = new WheelMotion()
    g.motion(still, 1000) // raw axes inside the deadzone come out of toMotion as all zero
    g.motion(null, 1010) // not focused: no motion
    expect(g.swallows(1020)).toBe(false)
    g.motion({ ...still, rz: 0.2 }, 1100)
    expect(g.swallows(1100 + WHEEL_GUARD_MS)).toBe(true)
    expect(g.swallows(1101 + WHEEL_GUARD_MS)).toBe(false)
  })
})
