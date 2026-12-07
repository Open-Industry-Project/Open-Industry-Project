// 3D mouse: HID report parsing and motion calibration. Pure and deterministic, no DOM types: the
// editor feeds it the bytes of a WebHID inputreport (report id separate, as WebHID hands it) and renders the motion
// vector it returns. Measured on a SpaceMouse Enterprise (256f:c633).

/** The HID multi-axis controller usage (Generic Desktop page 1, usage 8), which every 3D mouse declares. */
export const MULTI_AXIS_USAGE_PAGE = 0x01
export const MULTI_AXIS_USAGE = 0x08

/**
 * WebHID-style filters for requestDevice. Plain data, so core needs no DOM types. Both vendor ids also make other
 * devices (receivers, keyboards, ordinary mice), so each entry asks for the multi-axis controller usage too.
 */
export const THREE_D_MOUSE_FILTERS: readonly { vendorId: number; usagePage?: number; usage?: number }[] = [
  { vendorId: 0x256f, usagePage: MULTI_AXIS_USAGE_PAGE, usage: MULTI_AXIS_USAGE },
  { vendorId: 0x046d, usagePage: MULTI_AXIS_USAGE_PAGE, usage: MULTI_AXIS_USAGE },
]

/** True when one of a HID device's top-level collections is a multi-axis controller. */
export function hasMultiAxisCollection(collections: readonly { usagePage?: number; usage?: number }[]): boolean {
  return collections.some((c) => c.usagePage === MULTI_AXIS_USAGE_PAGE && c.usage === MULTI_AXIS_USAGE)
}

/** True for any 3Dconnexion vendor id, or the older Logitech-era ids 0x046d:0xc600..0xc6ff. */
export function isThreeDMouse(vendorId: number, productId: number): boolean {
  if (vendorId === 0x256f) return true
  return vendorId === 0x046d && productId >= 0xc600 && productId <= 0xc6ff
}

/** A 3D mouse model measured on real hardware: its ids and the name Settings shows when the device gives none. */
export interface Mouse3dModel {
  readonly vendorId: number
  readonly productId: number
  readonly name: string
}

/**
 * The measured models. A new model arrives as a row here plus a test in mouse3d.test.ts, after its owner reports what it
 * sends (Settings > Input devices > Diagnostics). BUTTON_CODES is the codes read from the first row.
 */
export const MOUSE3D_MODELS: readonly Mouse3dModel[] = [{ vendorId: 0x256f, productId: 0xc633, name: 'SpaceMouse Enterprise' }]

/** The table's name for a vendor and product, or undefined for a model not measured. */
export function modelName(vendorId: number, productId: number): string | undefined {
  return MOUSE3D_MODELS.find((m) => m.vendorId === vendorId && m.productId === productId)?.name
}

/** An id as four lowercase hex digits. */
export function hexId(n: number): string {
  return n.toString(16).padStart(4, '0')
}

/** What Settings' Diagnostics shows of a connected device. */
export interface Mouse3dDiagnostics {
  readonly name: string
  readonly vendorId: number
  readonly productId: number
  readonly via: 'hid' | 'gamepad'
  /** raw x y z rx ry rz as the device last reported them */
  readonly axes: readonly number[]
  /** button codes held now, ascending */
  readonly held: readonly number[]
  /** the id of the last report, null on the Gamepad API path, which has none */
  readonly reportId: number | null
  /** every button code seen since the section opened, ascending */
  readonly seen: readonly number[]
  /** the lowest and highest value each axis reported since the section opened */
  readonly axisMin: readonly number[]
  readonly axisMax: readonly number[]
}

export const AXIS_LABELS = ['x', 'y', 'z', 'rx', 'ry', 'rz'] as const

/** A button as `code name`, or `code<N>` for a code the table lacks. */
export function buttonLabel(code: number): string {
  const name = buttonName(code)
  return name === `code${code}` ? name : `${code} ${name}`
}

/** One plain-text summary to paste into an issue. English on purpose: the people fixing the table read it. */
export function diagnosticsText(d: Mouse3dDiagnostics): string {
  const range = AXIS_LABELS.map((a, i) => `${a} ${d.axisMin[i] ?? 0}..${d.axisMax[i] ?? 0}`).join(', ')
  return [
    `device: ${d.name}`,
    `id: ${hexId(d.vendorId)}:${hexId(d.productId)}`,
    `path: ${d.via === 'hid' ? 'WebHID' : 'Gamepad API'}`,
    `last report id: ${d.reportId ?? 'none'}`,
    `button codes seen: ${d.seen.length > 0 ? d.seen.map(buttonLabel).join(', ') : 'none'}`,
    `axis ranges seen: ${range}`,
  ].join('\n')
}

/** Button code (as the device reports it) to name: the codes read from a SpaceMouse Enterprise. Others are `code<N>`. */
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

/** What a device has told us so far. Treat as immutable: parseReport returns a new one. */
export interface Mouse3dState {
  /** Raw x y z rx ry rz as the device reports them (int16). */
  readonly axes: readonly [number, number, number, number, number, number]
  /** Button codes currently held, ascending. */
  readonly held: readonly number[]
  /** A report 28 was seen, so it is authoritative for buttons and report 3 is ignored. */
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
 * Fold one input report into the state. Report 1 is x y z rx ry rz (12 bytes) or, on older devices, x y z
 * (6 bytes) with rx ry rz in report 2. Report 3 is a 31-bit button mask, report 28 up to six held button codes.
 * Other ids and short reports return the state unchanged.
 */
export function parseReport(reportId: number, bytes: ArrayLike<number>, prev: Mouse3dState): Mouse3dState {
  if (reportId === 1) {
    if (bytes.length >= 12) {
      const axes = [0, 1, 2, 3, 4, 5].map(i => int16At(bytes, i * 2)) as Axes6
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
    // Bytes 4 and up can carry junk; bit 31 is masked off too.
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

/** Buttons that went down and came up between two held lists. */
export function buttonEdges(
  prevHeld: readonly number[],
  nextHeld: readonly number[],
): { pressed: number[]; released: number[] } {
  return {
    pressed: nextHeld.filter(c => !prevHeld.includes(c)),
    released: prevHeld.filter(c => !nextHeld.includes(c)),
  }
}

/** What the render layer reads: each in [-1, 1]. +tx right, +ty up, +tz forward (dolly in), +rx pitch up, +ry yaw left, +rz roll. */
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
 * Which raw axis (0 x, 1 y, 2 z, 3 rx, 4 ry, 5 rz) feeds each camera-mode motion axis, and its sign.
 * The device follows the HID convention: x right, y toward the user, z down. Each sign was checked on a
 * SpaceMouse Enterprise by holding the cap in each direction. Moving the cap by hand also moves the paired axis
 * (sliding right reads as tilting right too, pushing away as tilting forward), which `dominant` filters out.
 */
export const RAW_TO_CAMERA: Readonly<Record<MotionAxis, { index: number; sign: 1 | -1 }>> = {
  tx: { index: 0, sign: 1 }, // push cap right
  ty: { index: 2, sign: -1 }, // pull cap up (z is down)
  tz: { index: 1, sign: -1 }, // push cap away (y is toward the user)
  rx: { index: 3, sign: 1 }, // tilt back, top toward the user: pitch up
  ry: { index: 5, sign: -1 }, // twist counter-clockwise seen from above: yaw left
  rz: { index: 4, sign: -1 }, // tilt right: roll
}

export type Mouse3dMode = 'object' | 'camera'

export interface Mouse3dSettings {
  /** 'object': the scene follows the cap (every axis negated against camera mode). 'camera': the camera follows it. */
  mode: Mouse3dMode
  speed: number
  translationSpeed: number
  rotationSpeed: number
  invert: Record<MotionAxis, boolean>
  lockRotation: boolean
  lockTranslation: boolean
  /** Only the axis with the largest magnitude passes. */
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

/** Make any stored value into valid settings: bad fields fall back to the default, numbers clamp to their range. */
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

/** Logical full-scale of the cap. Some old units reach 1400, so the value is clamped, not trusted. */
export const RAW_FULL_SCALE = 350

/**
 * Response curve on a magnitude in [0, 1]: a 35/65 blend of linear and |v|^1.6, so small pushes stay fine
 * without going dead, and full push still reaches 1.
 */
export function responseCurve(a: number): number {
  return 0.35 * a + 0.65 * Math.pow(a, 1.6)
}

/** Raw int16 axes to a calibrated motion vector. */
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
    out[axis] = clamp(out[axis] * speed, -1, 1) + 0 // + 0 turns -0 into 0
  }
  return out
}

// The Gamepad API path. Chrome lists a 3D mouse as a gamepad with no permission once the cap moves: six axes in raw
// order (x y z rx ry rz) already divided by RAW_FULL_SCALE, and 31 buttons that are report 3's bits (gamepad button
// i is button code i + 1). Buttons the device sends only in report 28 (V1-V3, keys 11 and 12, Enter, Delete, Tab,
// Space) are not there. Measured in Chrome on Windows with a SpaceMouse Enterprise.

/**
 * Vendor and product from a Gamepad id, or null when the id carries none. Chrome writes
 * "SpaceMouse Enterprise (Vendor: 256f Product: c633)", Firefox "256f-c633-SpaceMouse Enterprise".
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

/** Gamepad axes (each in [-1, 1]) back to the int16 scale toMotion reads. A missing axis reads 0. */
export function gamepadToRaw(axes: ArrayLike<number>): [number, number, number, number, number, number] {
  const raw: Axes6 = [0, 0, 0, 0, 0, 0]
  for (let i = 0; i < 6; i++) {
    const v = axes[i]
    if (typeof v === 'number' && Number.isFinite(v)) raw[i] = clamp(Math.round(v * RAW_FULL_SCALE), -32768, 32767) + 0
  }
  return raw
}

/** Pressed flags of a gamepad's buttons to the held button codes, ascending (button i is code i + 1). */
export function gamepadButtonsToCodes(pressed: ArrayLike<boolean>): number[] {
  const held: number[] = []
  for (let i = 0; i < pressed.length; i++) if (pressed[i]) held.push(i + 1)
  return held
}
