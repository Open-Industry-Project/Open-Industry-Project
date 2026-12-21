import { describe, expect, it } from 'vitest'
import {
  buttonEdges,
  buttonLabel,
  buttonName,
  DEFAULT_MOUSE3D_SETTINGS,
  diagnosticsText,
  gamepadButtonsToCodes,
  gamepadToRaw,
  hasMultiAxisCollection,
  hexId,
  INITIAL_MOUSE3D_STATE,
  isThreeDMouse,
  isThreeDMouseGamepad,
  modelName,
  MOUSE3D_MODELS,
  parseGamepadId,
  parseReport,
  responseCurve,
  sanitizeMouse3dSettings,
  THREE_D_MOUSE_FILTERS,
  toMotion,
  type Mouse3dDiagnostics,
  type Mouse3dSettings,
} from './mouse3d'

const hex = (s: string): Uint8Array => Uint8Array.from(s.split(' ').map((h) => parseInt(h, 16)))
const S = INITIAL_MOUSE3D_STATE
const settings = (p: Partial<Mouse3dSettings>): Mouse3dSettings => ({ ...DEFAULT_MOUSE3D_SETTINGS, deadzone: 0, ...p })

describe('device match', () => {
  it('matches 3Dconnexion ids', () => {
    expect(isThreeDMouse(0x256f, 0xc633)).toBe(true)
    expect(isThreeDMouse(0x256f, 0x1)).toBe(true)
    expect(isThreeDMouse(0x046d, 0xc626)).toBe(true)
    expect(isThreeDMouse(0x046d, 0xc52b)).toBe(false)
    expect(isThreeDMouse(0x1234, 0xc626)).toBe(false)
  })

  it('asks the chooser for multi-axis controllers only, on both vendor ids', () => {
    expect(THREE_D_MOUSE_FILTERS).toEqual([
      { vendorId: 0x256f, usagePage: 0x01, usage: 0x08 },
      { vendorId: 0x046d, usagePage: 0x01, usage: 0x08 },
    ])
  })

  it('finds a multi-axis controller among the collections', () => {
    expect(hasMultiAxisCollection([{ usagePage: 0x01, usage: 0x08 }])).toBe(true)
    expect(hasMultiAxisCollection([{ usagePage: 0x01, usage: 0x06 }, { usagePage: 0x01, usage: 0x08 }])).toBe(true)
    expect(hasMultiAxisCollection([{ usagePage: 0x01, usage: 0x06 }])).toBe(false)
    expect(hasMultiAxisCollection([{ usagePage: 0x0c, usage: 0x01 }])).toBe(false)
    expect(hasMultiAxisCollection([])).toBe(false)
  })
})

describe('parseReport', () => {
  it('reads a combined report 1', () => {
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

  it('reads report 3 and masks trailing bytes', () => {
    const s = parseReport(3, hex('20 00 00 00 80 00 19 00 f5 fe 08 00'), S)
    expect(s.held).toEqual([6])
    expect(buttonName(6)).toBe('front')
  })

  it('reads report 3 with several bits and ignores bit 31', () => {
    expect(parseReport(3, hex('00 10 00 00 00 00 00 00 00 00 00 00'), S).held).toEqual([13])
    expect(parseReport(3, hex('03 00 00 80'), S).held).toEqual([1, 2])
  })

  it('prefers report 28 over report 3 once seen', () => {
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

  it('returns zero at rest', () => {
    expect(toMotion([0, 0, 0, 0, 0, 0], DEFAULT_MOUSE3D_SETTINGS)).toEqual({ tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 })
  })

  it('applies the deadzone', () => {
    const s = settings({ deadzone: 0.1, mode: 'camera' })
    expect(toMotion([30, 0, 0, 0, 0, 0], s).tx).toBe(0)
    expect(toMotion([40, 0, 0, 0, 0, 0], s).tx).toBeGreaterThan(0)
    expect(toMotion(full, s).tx).toBeCloseTo(1, 10)
  })

  it('keeps the response curve monotonic from 0 to 1', () => {
    let last = -1
    for (let i = 0; i <= 100; i++) {
      const v = responseCurve(i / 100)
      expect(v).toBeGreaterThan(last)
      last = v
    }
    expect(responseCurve(0)).toBe(0)
    expect(responseCurve(1)).toBeCloseTo(1, 12)
  })

  it('negates camera mode for object mode', () => {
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

  it('scales and clamps speed', () => {
    const s = settings({ mode: 'camera', speed: 2, translationSpeed: 0.5 })
    expect(toMotion([175, 0, 0, 0, 0, 0], s).tx).toBeCloseTo(responseCurve(0.5), 10)
    expect(toMotion(full, settings({ mode: 'camera', speed: 4 })).tx).toBe(1)
  })

  it('inverts individual axes', () => {
    const s = settings({ mode: 'camera', invert: { ...DEFAULT_MOUSE3D_SETTINGS.invert, tx: true } })
    expect(toMotion(full, s).tx).toBeCloseTo(-1, 10)
  })

  it('zeros locked axis groups', () => {
    const raw = [350, 350, 350, 350, 350, 350]
    const t = toMotion(raw, settings({ lockTranslation: true }))
    expect([t.tx, t.ty, t.tz]).toEqual([0, 0, 0])
    expect(t.rx).not.toBe(0)
    const r = toMotion(raw, settings({ lockRotation: true }))
    expect([r.rx, r.ry, r.rz]).toEqual([0, 0, 0])
    expect(r.tx).not.toBe(0)
  })

  it('passes only the largest axis when dominant is set', () => {
    const m = toMotion([100, 0, 0, 0, 0, 300], settings({ mode: 'camera', dominant: true }))
    expect(m.ry).not.toBe(0)
    expect(m.tx).toBe(0)
  })
})

describe('sanitizeMouse3dSettings', () => {
  it('returns defaults for malformed input', () => {
    for (const g of [null, undefined, 5, 'x', [], { mode: 3, speed: 'fast', deadzone: NaN, invert: 7, buttons: [1] }]) {
      expect(sanitizeMouse3dSettings(g)).toEqual(DEFAULT_MOUSE3D_SETTINGS)
    }
  })

  it('clamps and keeps valid fields', () => {
    const s = sanitizeMouse3dSettings({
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

  it('matches only 3D mice', () => {
    expect(isThreeDMouseGamepad('SpaceMouse Enterprise (Vendor: 256f Product: c633)')).toBe(true)
    expect(isThreeDMouseGamepad('SpaceNavigator (Vendor: 046d Product: c626)')).toBe(true)
    expect(isThreeDMouseGamepad('Wireless Controller (Vendor: 054c Product: 09cc)')).toBe(false)
    expect(isThreeDMouseGamepad('046d-c21d-Logitech Gamepad F310')).toBe(false)
    expect(isThreeDMouseGamepad('Unknown Gamepad (Vendor: beef Product: 046d)')).toBe(false)
    expect(isThreeDMouseGamepad('beef-046d-Unknown Gamepad')).toBe(false)
  })

  it('scales axes back to raw counts', () => {
    expect(gamepadToRaw([1, -1, 0.5, 0, -0.2, 0.001])).toEqual([350, -350, 175, 0, -70, 0])
    expect(gamepadToRaw([0.1])).toEqual([35, 0, 0, 0, 0, 0])
    expect(gamepadToRaw([NaN, 200, 0, 0, 0, 0])).toEqual([0, 32767, 0, 0, 0, 0])
  })

  it('produces the same motion as an HID report', () => {
    const fromHid = toMotion([175, 0, 0, 0, 0, 0], DEFAULT_MOUSE3D_SETTINGS)
    expect(toMotion(gamepadToRaw([0.5, 0, 0, 0, 0, 0]), DEFAULT_MOUSE3D_SETTINGS)).toEqual(fromHid)
  })

  it('maps button i to code i + 1', () => {
    const pressed = new Array<boolean>(31).fill(false)
    pressed[1] = true
    pressed[26] = true
    expect(gamepadButtonsToCodes(pressed).map(buttonName)).toEqual(['fit', 'rotationLock'])
    expect(gamepadButtonsToCodes([])).toEqual([])
  })
})

describe('model table', () => {
  it('has unique measured models', () => {
    const keys = MOUSE3D_MODELS.map((m) => `${m.vendorId}:${m.productId}`)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it.each(MOUSE3D_MODELS)('$name ($vendorId:$productId) is matched and named', (m) => {
    expect(isThreeDMouse(m.vendorId, m.productId)).toBe(true)
    expect(modelName(m.vendorId, m.productId)).toBe(m.name)
  })

  it('names SpaceMouse Enterprise and skips unmeasured ids', () => {
    expect(modelName(0x256f, 0xc633)).toBe('SpaceMouse Enterprise')
    expect(modelName(0x256f, 0x0001)).toBeUndefined()
  })
})

describe('diagnostics', () => {
  const base: Mouse3dDiagnostics = {
    name: 'SpaceMouse Enterprise',
    vendorId: 0x256f,
    productId: 0xc633,
    via: 'hid',
    axes: [0, 0, 0, 0, 0, 0],
    held: [],
    reportId: 28,
    seen: [1, 250],
    axisMin: [-5, 0, 0, 0, 0, 0],
    axisMax: [7, 0, 0, 0, 0, 0],
  }

  it('pads ids to four hex digits', () => {
    expect(hexId(0x46d)).toBe('046d')
  })

  it('labels known and unknown codes', () => {
    expect(buttonLabel(2)).toBe('2 fit')
    expect(buttonLabel(250)).toBe('code250')
  })

  it('formats plain-text summaries for every transport', () => {
    expect(diagnosticsText(base)).toContain('path: WebHID')
    expect(diagnosticsText({ ...base, via: 'native' })).toContain('path: Native HID')
    expect(diagnosticsText({ ...base, via: 'gamepad', reportId: null })).toContain('path: Gamepad API')
    const text = diagnosticsText(base)
    expect(text).toContain('id: 256f:c633')
    expect(text).toContain('last report id: 28')
    expect(text).toContain('button codes seen: 1 menu, code250')
    expect(text).toContain('x -5..7')
  })
})
