// 3D mouse HID report parsing and motion calibration. Pure and deterministic, with no DOM types.
// Both WebHID and the desktop Raw Input bridge supply a report id and payload bytes; Gamepad API
// readings convert into the same raw axis scale and held button codes. Measured on a SpaceMouse
// Enterprise (256f:c633).

/** HID Generic Desktop multi-axis controller usage (page 1, usage 8). */
export const MULTI_AXIS_USAGE_PAGE = 0x01
export const MULTI_AXIS_USAGE = 0x08

/**
 * WebHID filters for requestDevice. Both vendor ids also ship keyboards, mice and receivers, so
 * every entry restricts to the multi-axis controller usage.
 */
export const THREE_D_MOUSE_FILTERS: readonly { vendorId: number; usagePage?: number; usage?: number }[] = [
  { vendorId: 0x256f, usagePage: MULTI_AXIS_USAGE_PAGE, usage: MULTI_AXIS_USAGE },
  { vendorId: 0x046d, usagePage: MULTI_AXIS_USAGE_PAGE, usage: MULTI_AXIS_USAGE },
]

/** True when a HID device exposes a multi-axis controller top-level collection. */
export function hasMultiAxisCollection(collections: readonly { usagePage?: number; usage?: number }[]): boolean {
  return collections.some((c) => c.usagePage === MULTI_AXIS_USAGE_PAGE && c.usage === MULTI_AXIS_USAGE)
}

/** True for 3Dconnexion vendor 0x256f or Logitech-era 3D mice in 0x046d:0xc600..0xc6ff. */
export function isThreeDMouse(vendorId: number, productId: number): boolean {
  if (vendorId === 0x256f) return true
  return vendorId === 0x046d && productId >= 0xc600 && productId <= 0xc6ff
}

/** A 3D mouse model measured on hardware. */
export interface Mouse3dModel {
  readonly vendorId: number
  readonly productId: number
  readonly name: string
}

/**
 * Measured models. Add a new row and a test in mouse3d.test.ts once hardware diagnostics confirm
 * its ids. BUTTON_CODES records the codes observed on the SpaceMouse Enterprise.
 */
export const MOUSE3D_MODELS: readonly Mouse3dModel[] = [
  { vendorId: 0x256f, productId: 0xc633, name: 'SpaceMouse Enterprise' },
]

/** The measured name for a vendor and product id, or undefined. */
export function modelName(vendorId: number, productId: number): string | undefined {
  return MOUSE3D_MODELS.find((m) => m.vendorId === vendorId && m.productId === productId)?.name
}

/** Format a 16-bit USB id as four lowercase hex digits. */
export function hexId(n: number): string {
  return n.toString(16).padStart(4, '0')
}

export type Mouse3dTransport = 'native' | 'hid' | 'gamepad'

/** Diagnostics snapshot shown in Settings > Input devices. */
export interface Mouse3dDiagnostics {
  readonly name: string
  readonly vendorId: number
  readonly productId: number
  readonly via: Mouse3dTransport
  /** Raw x y z rx ry rz as last reported. */
  readonly axes: readonly number[]
  /** Button codes currently held, ascending. */
  readonly held: readonly number[]
  /** Last report id, or null on the Gamepad API path. */
  readonly reportId: number | null
  /** Every button code seen since Diagnostics opened, ascending. */
  readonly seen: readonly number[]
  /** Lowest value seen per raw axis since Diagnostics opened. */
  readonly axisMin: readonly number[]
  /** Highest value seen per raw axis since Diagnostics opened. */
  readonly axisMax: readonly number[]
}

export const AXIS_LABELS = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const

/** Format a button code as `code name`, or `code<N>` when unnamed. */
export function buttonLabel(code: number): string {
  const name = buttonName(code)
  return name === `code${code}` ? name : `${code} ${name}`
}

/** Plain-text diagnostics summary for issue reports. */
export function diagnosticsText(d: Mouse3dDiagnostics): string {
  const range = AXIS_LABELS.map((a, i) => `${a} ${d.axisMin[i] ?? 0}..${d.axisMax[i] ?? 0}`).join(', ')
  const path = d.via === 'native' ? 'Native HID' : d.via === 'hid' ? 'WebHID' : 'Gamepad API'
  return [
    `device: ${d.name}`,
    `id: ${hexId(d.vendorId)}:${hexId(d.productId)}`,
    `path: ${path}`,
    `last report id: ${d.reportId ?? 'none'}`,
    `button codes seen: ${d.seen.length > 0 ? d.seen.map(buttonLabel).join(', ') : 'none'}`,
    `axis ranges seen: ${range}`,
  ].join('\n')
}

/** Button codes read from a SpaceMouse Enterprise (256f:c633). Unknown codes read as `code<N>`. */
export const BUTTON_CODES = {
  1: 'menu',
  2: 'fit',
  3: 'top',
  5: 'right',
  6: 'front',
  9: 'roll',
  11: 'iso1',
  13: 'key1',
  14: 'key2',
  15: 'key3',
  16: 'key4',
  17: 'key5',
  18: 'key6',
  19: 'key7',
  20: 'key8',
  21: 'key9',
  22: 'key10',
  23: 'esc',
  24: 'alt',
  25: 'shift',
  26: 'ctrl',
  27: 'rotationLock',
  36: 'enter',
  37: 'delete',
  77: 'key11',
  78: 'key12',
  103: 'view1',
  104: 'view2',
  105: 'view3',
  175: 'tab',
  176: 'space',
} as const

export type ButtonName = (typeof BUTTON_CODES)[keyof typeof BUTTON_CODES]

export function buttonName(code: number): ButtonName | string {
  return (BUTTON_CODES as Record<number, string>)[code] ?? `code${code}`
}

/** Immutable device state folded by parseReport. */
export interface Mouse3dState {
  /** Raw x y z rx ry rz as signed 16-bit integers. */
  readonly axes: readonly [number, number, number, number, number, number]
  /** Button codes currently held, ascending. */
  readonly held: readonly number[]
  /** True once report 28 has been observed, making it authoritative over report 3. */
  readonly sawCodeReport: boolean
}

export const INITIAL_MOUSE3D_STATE: Mouse3dState = {
  axes: [0, 0, 0, 0, 0, 0],
  held: [],
  sawCodeReport: false,
}

type Axes6 = [number, number, number, number, number, number]

function int16At(bytes: ArrayLike<number>, at: number): number {
  const v = ((bytes[at + 1]! & 0xff) << 8) | (bytes[at]! & 0xff)
  return v >= 0x8000 ? v - 0x10000 : v
}

/**
 * Fold one HID input report into state.
 * Report 1 holds six int16 LE axes (12 bytes) or translation x y z only (6 bytes).
 * Report 2 holds rotation rx ry rz (6 bytes) for split devices.
 * Report 3 holds a 31-bit button mask (ignored after report 28 is seen).
 * Report 28 holds up to six int16 LE button codes; all zero means released.
 */
export function parseReport(reportId: number, bytes: ArrayLike<number>, prev: Mouse3dState): Mouse3dState {
  if (reportId === 1) {
    if (bytes.length >= 12) {
      const axes = [0, 1, 2, 3, 4, 5].map((i) => int16At(bytes, i * 2)) as Axes6
      return { ...prev, axes }
    }
    if (bytes.length >= 6) {
      const axes = [...prev.axes] as Axes6
      for (let i = 0; i < 3; i++) axes[i] = int16At(bytes, i * 2)
      return { ...prev, axes }
    }
    return prev
  }
  if (reportId === 2) {
    if (bytes.length < 6) return prev
    const axes = [...prev.axes] as Axes6
    for (let i = 0; i < 3; i++) axes[3 + i] = int16At(bytes, i * 2)
    return { ...prev, axes }
  }
  if (reportId === 3) {
    if (prev.sawCodeReport || bytes.length < 4) return prev
    // Bytes 4 and up can carry trailing noise; bit 31 is masked out too.
    const mask = (bytes[0]! | (bytes[1]! << 8) | (bytes[2]! << 16) | ((bytes[3]! & 0x7f) << 24)) >>> 0
    const held: number[] = []
    for (let i = 0; i < 31; i++) if (mask & (1 << i)) held.push(i + 1)
    return { ...prev, held }
  }
  if (reportId === 28) {
    const set = new Set<number>()
    for (let i = 0; i + 1 < Math.min(bytes.length, 12); i += 2) {
      const code = int16At(bytes, i)
      if (code > 0) set.add(code)
    }
    return { ...prev, held: [...set].sort((a, b) => a - b), sawCodeReport: true }
  }
  return prev
}

/** Buttons pressed and released between two held lists. */
export function buttonEdges(
  prevHeld: readonly number[],
  nextHeld: readonly number[],
): { pressed: number[]; released: number[] } {
  return {
    pressed: nextHeld.filter((c) => !prevHeld.includes(c)),
    released: prevHeld.filter((c) => !nextHeld.includes(c)),
  }
}

/** Camera motion vector in [-1, 1]: +tx right, +ty up, +tz forward (dolly in), +rx pitch up, +ry yaw left, +rz roll. */
export interface Mouse3dMotion {
  tx: number
  ty: number
  tz: number
  rx: number
  ry: number
  rz: number
}

export type MotionAxis = keyof Mouse3dMotion
export const MOTION_AXES: readonly MotionAxis[] = ['tx', 'ty', 'tz', 'rx', 'ry', 'rz']

/**
 * Raw HID axis index (0 x, 1 y, 2 z, 3 rx, 4 ry, 5 rz) and sign for each camera-mode motion axis.
 * Device axes follow the HID convention: x right, y toward the user, z down.
 */
export const RAW_TO_CAMERA: Readonly<Record<MotionAxis, { index: number; sign: 1 | -1 }>> = {
  tx: { index: 0, sign: 1 }, // push cap right
  ty: { index: 2, sign: -1 }, // pull cap up (z is down)
  tz: { index: 1, sign: -1 }, // push cap away (y is toward the user)
  rx: { index: 3, sign: 1 }, // tilt top toward user: pitch up
  ry: { index: 5, sign: -1 }, // twist counter-clockwise seen from above: yaw left
  rz: { index: 4, sign: -1 }, // tilt right: roll
}

export type Mouse3dMode = 'object' | 'camera'

export interface Mouse3dSettings {
  /** 'object' negates every axis against 'camera' so the scene follows the cap. */
  mode: Mouse3dMode
  speed: number
  translationSpeed: number
  rotationSpeed: number
  invert: Record<MotionAxis, boolean>
  lockRotation: boolean
  lockTranslation: boolean
  /** Keep only the axis with the largest magnitude. */
  dominant: boolean
  deadzone: number
  /** Button name (or `code<N>`) to command id. Missing or empty means unassigned. */
  buttons: Record<string, string>
}

export const DEFAULT_MOUSE3D_SETTINGS: Mouse3dSettings = {
  mode: 'object',
  speed: 1,
  translationSpeed: 1,
  rotationSpeed: 1,
  invert: { tx: false, ty: false, tz: false, rx: false, ry: false, rz: false },
  lockRotation: false,
  lockTranslation: false,
  dominant: false,
  deadzone: 0.04,
  buttons: {
    fit: 'view.focus',
    top: 'view.top',
    front: 'view.front',
    right: 'view.right',
    iso1: 'view.resetCamera',
    rotationLock: 'mouse3d.toggleRotationLock',
    menu: 'mouse3d.settings',
    view1: 'mouse3d.view1',
    view2: 'mouse3d.view2',
    view3: 'mouse3d.view3',
  },
}

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v))

function num(v: unknown, lo: number, hi: number, fallback: number): number {
  return typeof v === 'number' && Number.isFinite(v) ? clamp(v, lo, hi) : fallback
}

function bool(v: unknown, fallback: boolean): boolean {
  return typeof v === 'boolean' ? v : fallback
}

/** Validate and clamp stored settings, falling back to defaults for malformed fields. */
export function sanitizeMouse3dSettings(raw: unknown): Mouse3dSettings {
  const d = DEFAULT_MOUSE3D_SETTINGS
  const o = typeof raw === 'object' && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const inv = typeof o.invert === 'object' && o.invert !== null ? (o.invert as Record<string, unknown>) : {}
  const invert = {} as Record<MotionAxis, boolean>
  for (const a of MOTION_AXES) invert[a] = bool(inv[a], d.invert[a])
  const buttons: Record<string, string> = { ...d.buttons }
  if (typeof o.buttons === 'object' && o.buttons !== null && !Array.isArray(o.buttons)) {
    for (const [k, v] of Object.entries(o.buttons as Record<string, unknown>)) {
      if (typeof v !== 'string') continue
      if (v === '') delete buttons[k]
      else buttons[k] = v
    }
  }
  return {
    mode: o.mode === 'camera' || o.mode === 'object' ? o.mode : d.mode,
    speed: num(o.speed, 0.1, 4, d.speed),
    translationSpeed: num(o.translationSpeed, 0.1, 4, d.translationSpeed),
    rotationSpeed: num(o.rotationSpeed, 0.1, 4, d.rotationSpeed),
    invert,
    lockRotation: bool(o.lockRotation, d.lockRotation),
    lockTranslation: bool(o.lockTranslation, d.lockTranslation),
    dominant: bool(o.dominant, d.dominant),
    deadzone: num(o.deadzone, 0, 0.3, d.deadzone),
    buttons,
  }
}

/** Logical full-scale of the cap. Older units can report up to 1400, so values are clamped. */
export const RAW_FULL_SCALE = 350

/** Blend 35% linear with 65% power 1.6 so fine nudges stay controllable and full deflection reaches 1. */
export function responseCurve(a: number): number {
  return 0.35 * a + 0.65 * Math.pow(a, 1.6)
}

/** Convert raw int16 axes to a calibrated camera motion vector. */
export function toMotion(raw: ArrayLike<number>, settings: Mouse3dSettings): Mouse3dMotion {
  const flip = settings.mode === 'object' ? -1 : 1
  const out: Mouse3dMotion = { tx: 0, ty: 0, tz: 0, rx: 0, ry: 0, rz: 0 }
  for (const axis of MOTION_AXES) {
    const { index, sign } = RAW_TO_CAMERA[axis]
    const n = clamp((raw[index] ?? 0) / RAW_FULL_SCALE, -1, 1)
    const a = Math.abs(n)
    if (a <= settings.deadzone) continue
    const rescaled = (a - settings.deadzone) / (1 - settings.deadzone)
    let v = Math.sign(n) * responseCurve(rescaled) * sign * flip
    if (settings.invert[axis]) v = -v
    out[axis] = v
  }
  if (settings.lockTranslation) out.tx = out.ty = out.tz = 0
  if (settings.lockRotation) out.rx = out.ry = out.rz = 0
  if (settings.dominant) {
    let best: MotionAxis | null = null
    for (const axis of MOTION_AXES) if (out[axis] !== 0 && (best === null || Math.abs(out[axis]) > Math.abs(out[best]))) best = axis
    for (const axis of MOTION_AXES) if (axis !== best) out[axis] = 0
  }
  for (const axis of MOTION_AXES) {
    const speed = settings.speed * (axis.startsWith('t') ? settings.translationSpeed : settings.rotationSpeed)
    out[axis] = clamp(out[axis] * speed, -1, 1) + 0
  }
  return out
}

/**
 * Parse vendor and product ids from a Gamepad id string.
 * Chrome writes "SpaceMouse Enterprise (Vendor: 256f Product: c633)"; Firefox writes "256f-c633-Name".
 */
export function parseGamepadId(id: string): { vendorId: number; productId: number } | null {
  const m =
    /Vendor:\s*([0-9a-f]{1,4})\s+Product:\s*([0-9a-f]{1,4})/i.exec(id) ?? /^([0-9a-f]{1,4})-([0-9a-f]{1,4})-/i.exec(id)
  return m ? { vendorId: parseInt(m[1]!, 16), productId: parseInt(m[2]!, 16) } : null
}

/** True when a Gamepad id names a 3D mouse. */
export function isThreeDMouseGamepad(id: string): boolean {
  const ids = parseGamepadId(id)
  return ids !== null && isThreeDMouse(ids.vendorId, ids.productId)
}

/** Scale Gamepad axes (in [-1, 1]) back to the int16 counts toMotion expects. */
export function gamepadToRaw(axes: ArrayLike<number>): [number, number, number, number, number, number] {
  const raw: Axes6 = [0, 0, 0, 0, 0, 0]
  for (let i = 0; i < 6; i++) {
    const v = axes[i]
    if (typeof v === 'number' && Number.isFinite(v)) raw[i] = clamp(Math.round(v * RAW_FULL_SCALE), -32768, 32767) + 0
  }
  return raw
}

/** Convert pressed flags of a gamepad's buttons to held button codes (button i is code i + 1). */
export function gamepadButtonsToCodes(pressed: ArrayLike<boolean>): number[] {
  const held: number[] = []
  for (let i = 0; i < pressed.length; i++) if (pressed[i]) held.push(i + 1)
  return held
}
