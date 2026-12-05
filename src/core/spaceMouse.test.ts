import { describe, expect, it } from 'vitest'
import {
  buttonEdges,
  buttonName,
  DEFAULT_SPACE_MOUSE_SETTINGS,
  gamepadButtonsToCodes,
  gamepadToRaw,
  INITIAL_SPACE_MOUSE_STATE,
  isThreeDMouse,
  isThreeDMouseDriverGamepad,
  isThreeDMouseGamepad,
  parseGamepadId,
  parseReport,
  responseCurve,
  sanitizeSpaceMouseSettings,
  THREE_D_MOUSE_FILTERS,
  toMotion,
  type SpaceMouseSettings,
} from './spaceMouse'

const hex = (s: string): Uint8Array => Uint8Array.from(s.split(' ').map(h => parseInt(h, 16)))
const S = INITIAL_SPACE_MOUSE_STATE
const settings = (p: Partial<SpaceMouseSettings>): SpaceMouseSettings => ({ ...DEFAULT_SPACE_MOUSE_SETTINGS, deadzone: 0, ...p })

describe('device match', () => {
  it('matches 3Dconnexion ids', () => {
    expect(isThreeDMouse(0x256f, 0xc633)).toBe(true)
    expect(isThreeDMouse(0x256f, 0x1)).toBe(true)
    expect(isThreeDMouse(0x046d, 0xc626)).toBe(true)
    expect(isThreeDMouse(0x046d, 0xc52b)).toBe(false)
    expect(isThreeDMouse(0x1234, 0xc626)).toBe(false)
    expect(THREE_D_MOUSE_FILTERS[0]).toEqual({ vendorId: 0x256f })
  })
})

describe('parseReport', () => {
  it('reads a combined report 1 (real row)', () => {
    const s = parseReport(1, hex('05 00 00 00 00 00 00 00 f8 ff 00 00'), S)
    expect(s.axes).toEqual([5, 0, 0, 0, -8, 0])
  })
  it('reads a split 1 + 2 pair', () => {
    let s = parseReport(1, hex('0a 00 f6 ff 64 00'), S)
    s = parseReport(2, hex('01 00 02 00 fe ff'), s)
    expect(s.axes).toEqual([10, -10, 100, 1, 2, -2])
    s = parseReport(1, hex('00 00 00 00 00 00'), s)
    expect(s.axes).toEqual([0, 0, 0, 1, 2, -2])
  })
  it('reads report 3 and masks the junk bytes (real row)', () => {
    const s = parseReport(3, hex('20 00 00 00 80 00 19 00 f5 fe 08 00'), S)
    expect(s.held).toEqual([6])
    expect(buttonName(6)).toBe('front')
  })
  it('reads report 3 with several bits, and bit 31 is ignored', () => {
    expect(parseReport(3, hex('00 10 00 00 00 00 00 00 00 00 00 00'), S).held).toEqual([13])
    expect(parseReport(3, hex('03 00 00 80'), S).held).toEqual([1, 2])
  })
  it('report 28 lists codes, and wins over report 3 afterwards', () => {
    let s = parseReport(28, hex('0d 00 00 00 00 00 00 00 00 00 00 00'), S)
    expect(s.held).toEqual([13])
    expect(s.sawCodeReport).toBe(true)
    s = parseReport(28, hex('b0 00 4d 00 67 00 00 00 00 00 00 00'), s)
    expect(s.held).toEqual([77, 103, 176])
    expect(parseReport(3, hex('01 00 00 00'), s).held).toEqual([77, 103, 176])
    expect(parseReport(28, hex('00 00 00 00 00 00 00 00 00 00 00 00'), s).held).toEqual([])
  })
  it('ignores unknown ids and short reports', () => {
    expect(parseReport(9, hex('01 02'), S)).toBe(S)
    expect(parseReport(1, hex('01'), S)).toBe(S)
  })
  it('names unknown codes', () => {
    expect(buttonName(999)).toBe('code999')
    expect(buttonName(105)).toBe('view3')
  })
})

describe('buttonEdges', () => {
  it('reports presses and releases', () => {
    expect(buttonEdges([1, 2], [2, 3])).toEqual({ pressed: [3], released: [1] })
    expect(buttonEdges([], [])).toEqual({ pressed: [], released: [] })
  })
})

describe('toMotion', () => {
  const full = [350, 0, 0, 0, 0, 0]
  it('zero at rest', () => {
    expect(toMotion([0, 0, 0, 0, 0, 0], DEFAULT_SPACE_MOUSE_SETTINGS)).toEqual({ tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 })
  })
  it('applies the deadzone', () => {
    const s = settings({ deadzone: 0.1, mode: 'camera' })
    expect(toMotion([30, 0, 0, 0, 0, 0], s).tx).toBe(0)
    expect(toMotion([40, 0, 0, 0, 0, 0], s).tx).toBeGreaterThan(0)
    expect(toMotion(full, s).tx).toBeCloseTo(1, 10)
  })
  it('curve is monotonic and ends at 0 and 1', () => {
    let last = -1
    for (let i = 0; i <= 100; i++) {
      const v = responseCurve(i / 100)
      expect(v).toBeGreaterThan(last)
      last = v
    }
    expect(responseCurve(0)).toBe(0)
    expect(responseCurve(1)).toBeCloseTo(1, 12)
  })
  it('object mode is camera mode negated', () => {
    const raw = [100, -50, 200, 30, -60, 90]
    const c = toMotion(raw, settings({ mode: 'camera' }))
    const o = toMotion(raw, settings({ mode: 'object' }))
    for (const k of ['tx', 'ty', 'tz', 'rx', 'ry', 'rz'] as const) expect(o[k]).toBeCloseTo(-c[k], 12)
  })
  it('clamps oversized raw values', () => {
    expect(toMotion([1400, 0, 0, 0, 0, 0], settings({ mode: 'camera', speed: 1 })).tx).toBe(1)
  })
  it('maps raw axes to camera axes', () => {
    const s = settings({ mode: 'camera' })
    expect(toMotion([0, -350, 0, 0, 0, 0], s).tz).toBeCloseTo(1, 10)
    expect(toMotion([0, 0, -350, 0, 0, 0], s).ty).toBeCloseTo(1, 10)
    expect(toMotion([0, 0, 0, 350, 0, 0], s).rx).toBeCloseTo(1, 10)
  })
  it('speed scales and clamps', () => {
    const s = settings({ mode: 'camera', speed: 2, translationSpeed: 0.5 })
    expect(toMotion([175, 0, 0, 0, 0, 0], s).tx).toBeCloseTo(responseCurve(0.5), 10)
    expect(toMotion(full, settings({ mode: 'camera', speed: 4 })).tx).toBe(1)
  })
  it('invert flips one axis', () => {
    const s = settings({ mode: 'camera', invert: { ...DEFAULT_SPACE_MOUSE_SETTINGS.invert, tx: true } })
    expect(toMotion(full, s).tx).toBeCloseTo(-1, 10)
  })
  it('locks zero a group', () => {
    const raw = [350, 350, 350, 350, 350, 350]
    const t = toMotion(raw, settings({ lockTranslation: true }))
    expect([t.tx, t.ty, t.tz]).toEqual([0, 0, 0])
    expect(t.rx).not.toBe(0)
    const r = toMotion(raw, settings({ lockRotation: true }))
    expect([r.rx, r.ry, r.rz]).toEqual([0, 0, 0])
    expect(r.tx).not.toBe(0)
  })
  it('dominant passes only the largest axis', () => {
    const m = toMotion([100, 0, 0, 0, 0, 300], settings({ mode: 'camera', dominant: true }))
    expect(m.ry).not.toBe(0)
    expect(m.tx).toBe(0)
  })
})

describe('sanitizeSpaceMouseSettings', () => {
  it('returns defaults for garbage', () => {
    for (const g of [null, undefined, 5, 'x', [], { mode: 3, speed: 'fast', deadzone: NaN, invert: 7, buttons: [1] }]) {
      expect(sanitizeSpaceMouseSettings(g)).toEqual(DEFAULT_SPACE_MOUSE_SETTINGS)
    }
  })
  it('clamps and keeps good fields', () => {
    const s = sanitizeSpaceMouseSettings({
      mode: 'camera',
      speed: 99,
      translationSpeed: 0,
      deadzone: 5,
      dominant: true,
      invert: { ry: true, rx: 'yes' },
      buttons: { fit: '', top: 'x.y', key1: 'a.b', key2: 4 },
    })
    expect(s.mode).toBe('camera')
    expect(s.speed).toBe(4)
    expect(s.translationSpeed).toBe(0.1)
    expect(s.deadzone).toBe(0.3)
    expect(s.dominant).toBe(true)
    expect(s.invert.ry).toBe(true)
    expect(s.invert.rx).toBe(false)
    expect(s.buttons.fit).toBeUndefined()
    expect(s.buttons.top).toBe('x.y')
    expect(s.buttons.key1).toBe('a.b')
    expect(s.buttons.key2).toBeUndefined()
  })
})

describe('gamepad path', () => {
  it('reads vendor and product from Chrome and Firefox ids', () => {
    expect(parseGamepadId('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toEqual({ vendorId: 0x256f, productId: 0xc633 })
    expect(parseGamepadId('256f-c633-SpaceMouse Enterprise')).toEqual({ vendorId: 0x256f, productId: 0xc633 })
    expect(parseGamepadId('Xbox 360 Controller (XInput STANDARD GAMEPAD)')).toBeNull()
  })

  it('takes only 3D mice', () => {
    expect(isThreeDMouseGamepad('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toBe(true)
    expect(isThreeDMouseGamepad('SpaceNavigator (Vendor: 046d Product: c626)')).toBe(true)
    expect(isThreeDMouseGamepad('Wireless Controller (Vendor: 054c Product: 09cc)')).toBe(false)
    expect(isThreeDMouseGamepad('046d-c21d-Logitech Gamepad F310')).toBe(false)
  })

  it("knows the driver's virtual pad, and never takes it as a 3D mouse to read", () => {
    const chrome = 'Unknown Gamepad (Vendor: beef Product: 046d)'
    expect(isThreeDMouseDriverGamepad(chrome)).toBe(true)
    expect(isThreeDMouseDriverGamepad('beef-046d-Unknown Gamepad')).toBe(true)
    expect(isThreeDMouseGamepad(chrome)).toBe(false)
    expect(isThreeDMouseDriverGamepad('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toBe(false)
    expect(isThreeDMouseDriverGamepad('Standard Gamepad')).toBe(false)
  })

  it('scales axes back to raw counts', () => {
    expect(gamepadToRaw([1, -1, 0.5, 0, -0.2, 0.001])).toEqual([350, -350, 175, 0, -70, 0])
    expect(gamepadToRaw([0.1])).toEqual([35, 0, 0, 0, 0, 0])
    expect(gamepadToRaw([NaN, 200, 0, 0, 0, 0])).toEqual([0, 32767, 0, 0, 0, 0])
  })

  it('gives the same motion as the HID report for the same push', () => {
    const fromHid = toMotion([175, 0, 0, 0, 0, 0], DEFAULT_SPACE_MOUSE_SETTINGS)
    expect(toMotion(gamepadToRaw([0.5, 0, 0, 0, 0, 0]), DEFAULT_SPACE_MOUSE_SETTINGS)).toEqual(fromHid)
  })

  it('maps button i to code i + 1, as report 3 does', () => {
    const pressed = new Array<boolean>(31).fill(false)
    pressed[1] = true // fit
    pressed[26] = true // rotationLock
    expect(gamepadButtonsToCodes(pressed).map(buttonName)).toEqual(['fit', 'rotationLock'])
    expect(gamepadButtonsToCodes([])).toEqual([])
  })
})
