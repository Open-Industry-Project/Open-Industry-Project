import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  DEFAULT_MOUSE3D_SETTINGS,
  hasMultiAxisCollection,
  isThreeDMouse as coreHid,
  isThreeDMouseGamepad as corePad,
} from '../../core/mouse3d'
import { COMMANDS } from '../commands'
import { ButtonTracker, motionAllowed, SAVE_VIEW_HOLD_MS, savedViewSlot } from './buttons'
import { gamepadName } from './gamepad'
import { isThreeDMouse as watchHid, isThreeDMouseDevice as watchDevice, isThreeDMouseGamepad as watchPad } from './lazyStart'
import {
  FULL_ACCESS_ASKED_KEY,
  fullAccessAsked,
  initMouse3dPrefs,
  MOUSE3D_KEY,
  mouse3dRev,
  mouse3dSettings,
  readStoredMouse3d,
  rememberFullAccessAsked,
  setMouse3dButton,
  setMouse3dPref,
  subscribeMouse3d,
} from './prefs'
import { SAVED_VIEWS_KEY, savedView, writeSavedView } from './savedViews'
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
  initMouse3dPrefs()
})
afterEach(() => vi.unstubAllGlobals())

describe('3D mouse prefs', () => {
  it('reads defaults when storage is empty or malformed', () => {
    expect(readStoredMouse3d()).toEqual(DEFAULT_MOUSE3D_SETTINGS)
    storage.setItem(MOUSE3D_KEY, '{not json')
    expect(readStoredMouse3d()).toEqual(DEFAULT_MOUSE3D_SETTINGS)
  })

  it('applies changes live, persists them and notifies subscribers', () => {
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

  it('clamps out-of-range values', () => {
    setMouse3dPref({ speed: 99 })
    expect(mouse3dSettings().speed).toBe(4)
  })

  it('keeps cleared default buttons unset across reloads', () => {
    setMouse3dButton('fit', '')
    expect(mouse3dSettings().buttons.fit).toBeUndefined()
    initMouse3dPrefs()
    expect(mouse3dSettings().buttons.fit).toBeUndefined()
    setMouse3dButton('key1', 'view.top')
    initMouse3dPrefs()
    expect(mouse3dSettings().buttons.key1).toBe('view.top')
  })

  it('loads stored settings before any device connects', async () => {
    storage.setItem(MOUSE3D_KEY, JSON.stringify({ ...DEFAULT_MOUSE3D_SETTINGS, speed: 2.5, mode: 'camera', buttons: { fit: 'view.top' } }))
    vi.resetModules()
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
  it('runs normal commands on press and ignores release', () => {
    const b = new ButtonTracker()
    expect(b.press(2, 'view.focus', 0)).toEqual({ kind: 'run', commandId: 'view.focus' })
    expect(b.release(2, 50)).toBeNull()
  })

  it('ignores unassigned buttons', () => {
    expect(new ButtonTracker().press(13, undefined, 0)).toBeNull()
  })

  it('restores a saved view on short press and saves on hold', () => {
    const b = new ButtonTracker()
    expect(b.press(103, 'mouse3d.view1', 1000)).toBeNull()
    expect(b.release(103, 1000 + SAVE_VIEW_HOLD_MS - 1)).toEqual({ kind: 'restoreView', slot: 1 })
    b.press(104, 'mouse3d.view2', 0)
    expect(b.release(104, SAVE_VIEW_HOLD_MS)).toEqual({ kind: 'saveView', slot: 2 })
  })

  it('clears held saved-view state on blur or disconnect', () => {
    const b = new ButtonTracker()
    b.press(105, 'mouse3d.view3', 0)
    b.clear()
    expect(b.release(105, 2000)).toBeNull()
  })

  it('parses saved-view slots', () => {
    expect(savedViewSlot('mouse3d.view3')).toBe(3)
    expect(savedViewSlot('mouse3d.view4')).toBeNull()
    expect(savedViewSlot('view.top')).toBeNull()
  })
})

describe('focus gating', () => {
  it('allows motion only while visible and focused', () => {
    expect(motionAllowed({ hidden: false, focused: true })).toBe(true)
    expect(motionAllowed({ hidden: false, focused: false })).toBe(false)
    expect(motionAllowed({ hidden: true, focused: true })).toBe(false)
  })
})

describe('saved views', () => {
  it('stores poses per scene key and slot', () => {
    const pose = { px: 1, py: 2, pz: 3, tx: 0, ty: 0, tz: 0 }
    writeSavedView('scene-a', 1, pose)
    expect(savedView('scene-a', 1)).toEqual(pose)
    expect(savedView('scene-a', 2)).toBeNull()
    expect(savedView('scene-b', 1)).toBeNull()
  })

  it('reads malformed entries as empty', () => {
    storage.setItem(SAVED_VIEWS_KEY, JSON.stringify({ 'scene-a': { 1: { px: 'x' } } }))
    expect(savedView('scene-a', 1)).toBeNull()
  })
})

describe('default button assignments', () => {
  it('reference real editor commands', () => {
    const ids = new Set(COMMANDS.map((c) => c.id))
    for (const [button, id] of Object.entries(DEFAULT_MOUSE3D_SETTINGS.buttons)) expect(ids.has(id), `${button} -> ${id}`).toBe(true)
  })
})

describe('gamepad helpers', () => {
  it('extracts device names from Chrome and Firefox ids', () => {
    expect(gamepadName('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toBe('SpaceMouse Enterprise')
    expect(gamepadName('256f-c633-SpaceMouse Enterprise')).toBe('SpaceMouse Enterprise')
    expect(gamepadName('something else')).toBe('')
  })

  it('remembers full-access notice dismissal', () => {
    expect(fullAccessAsked()).toBe(false)
    rememberFullAccessAsked()
    expect(fullAccessAsked()).toBe(true)
    expect(storage.map.get(FULL_ACCESS_ASKED_KEY)).toBe('1')
  })
})

describe('lazyStart matcher parity', () => {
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
  })

  it('requires a multi-axis collection when collections are present', () => {
    const axis = { usagePage: 0x01, usage: 0x08 }
    const keyboard = { usagePage: 0x01, usage: 0x06 }
    for (const collections of [undefined, [axis], [keyboard], [keyboard, axis], []]) {
      for (const [v, p] of [[0x256f, 0xc633], [0x256f, 0xc652], [0x046d, 0xc626], [0x046d, 0xc52b]] as const) {
        const core = coreHid(v, p) && (collections === undefined || hasMultiAxisCollection(collections))
        expect(watchDevice({ vendorId: v, productId: p, collections })).toBe(core)
      }
    }
  })
})

describe('wheel guard', () => {
  const still = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }

  it('swallows wheel events within WHEEL_GUARD_MS of motion', () => {
    expect(wheelSwallowed(null, 1000)).toBe(false)
    expect(wheelSwallowed(1000, 1000)).toBe(true)
    expect(wheelSwallowed(1000, 1000 + WHEEL_GUARD_MS)).toBe(true)
    expect(wheelSwallowed(1000, 1001 + WHEEL_GUARD_MS)).toBe(false)
  })

  it('ignores zero motion so a resting hand leaves the wheel working', () => {
    const g = new WheelMotion()
    g.motion(still, 1000)
    g.motion(null, 1010)
    expect(g.swallows(1020)).toBe(false)
    g.motion({ ...still, rz: 0.2 }, 1100)
    expect(g.swallows(1100 + WHEEL_GUARD_MS)).toBe(true)
    expect(g.swallows(1101 + WHEEL_GUARD_MS)).toBe(false)
  })
})

describe('native HID transport', () => {
  it('reads Raw Input events from window.__oipNative.mouse3d and skips WebHID and Gamepad', async () => {
    const nativeListeners = new Set<(e: import('../../render/wgpu/native').NativeMouse3dEvent) => void>()
    const initial: import('../../render/wgpu/native').NativeMouse3dDevice[] = [
      { id: 7, vendorId: 0x256f, productId: 0xc633, name: 'SpaceMouse Enterprise' },
    ]
    const getDevices = vi.fn(() => Promise.resolve([]))
    const getGamepads = vi.fn(() => [])

    const fakeWindow = {
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      __oipNative: {
        mouse3d: {
          devices: () => [...initial],
          subscribe: (fn: (e: import('../../render/wgpu/native').NativeMouse3dEvent) => void) => {
            nativeListeners.add(fn)
            return () => {
              nativeListeners.delete(fn)
            }
          },
        },
      },
    }
    const fakeDocument = {
      hidden: false,
      hasFocus: () => true,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }

    vi.stubGlobal('window', fakeWindow)
    vi.stubGlobal('document', fakeDocument)
    vi.stubGlobal('navigator', { hid: { getDevices, addEventListener: vi.fn(), removeEventListener: vi.fn() }, getGamepads })

    const deviceMod = await import('./device')
    const setMouse3dMotion = vi.fn()
    const runCommand = vi.fn()
    const host = {
      store: { getState: () => ({ mouse3dNotice: null }), dismissMouse3dNotice: vi.fn() } as unknown as import('../store/store').EditorStore,
      view: { setMouse3dMotion } as unknown as import('../../render/api').IRenderView,
      runCommand,
    }

    const stop = deviceMod.startMouse3d(host)
    try {
      expect(deviceMod.mouse3dNative()).toBe(true)
      expect(deviceMod.mouse3dSupported()).toBe(false)
      expect(deviceMod.mouse3dStatus()).toEqual({ kind: 'connected', via: 'native', name: 'SpaceMouse Enterprise' })
      expect(getDevices).not.toHaveBeenCalled()
      expect(getGamepads).not.toHaveBeenCalled()

      // Report 1 with raw rz = 300 (bytes 10..11 = 0x2c, 0x01) produces non-zero yaw motion.
      const motion = new Uint8Array(12)
      motion[10] = 300 & 0xff
      motion[11] = (300 >> 8) & 0xff
      for (const l of nativeListeners) l({ kind: 'report', id: 7, reportId: 1, data: motion })
      expect(setMouse3dMotion).toHaveBeenCalledTimes(1)
      const arg = setMouse3dMotion.mock.calls[0]?.[0]
      expect(arg).not.toBeNull()
      expect(arg.ry).toBeGreaterThan(0.5)

      // Report 28 with button code 3 (Top) runs view.top.
      const btn = new Uint8Array(12)
      btn[0] = 3
      for (const l of nativeListeners) l({ kind: 'report', id: 7, reportId: 28, data: btn })
      expect(runCommand).toHaveBeenCalledWith('view.top')

      // Disconnect clears motion and returns status to none.
      for (const l of nativeListeners) l({ kind: 'disconnect', id: 7 })
      expect(setMouse3dMotion).toHaveBeenLastCalledWith(null)
      expect(deviceMod.mouse3dStatus()).toEqual({ kind: 'none' })

      // Hot-plug connect adopts the new device immediately.
      for (const l of nativeListeners) {
        l({ kind: 'connect', id: 8, vendorId: 0x046d, productId: 0xc626, name: 'SpaceNavigator' })
      }
      expect(deviceMod.mouse3dStatus()).toEqual({ kind: 'connected', via: 'native', name: 'SpaceNavigator' })
    } finally {
      stop()
    }
    expect(nativeListeners.size).toBe(0)
  })
})
