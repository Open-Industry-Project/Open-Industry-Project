import type { ComponentOp } from './componentProgram'

// The primary slot is always read, read only under PLC control, or output only.
// The encoder is folded into its drive by compileComponents.
export const componentDefinitions = {
  surfaceDrive: { code: 0, input: 'controlled', state: 'speed' },
  presence: { code: 1, input: 'controlled', state: 'sample' },
  distance: { code: 2, input: 'none', state: 'sample' },
  indicator: { code: 3, input: 'always', state: 'none' },
  jointActuator: { code: 4, input: 'controlled', state: 'motion' },
  positionDrive: { code: 16, input: 'controlled', state: 'motion' },
  servoDrive: { code: 20, input: 'controlled', state: 'motion' },
  magazine: { code: 21, input: 'always', state: 'none' },
  gate: { code: 5, input: 'controlled', state: 'motion' },
  transfer: { code: 6, input: 'controlled', state: 'motion' },
  curtain: { code: 7, input: 'controlled', state: 'sample' },
  color: { code: 8, input: 'none', state: 'sample' },
  cylinder: { code: 9, input: 'controlled', state: 'motion' },
  gripper: { code: 10, input: 'always', state: 'none' },
  spawner: { code: 11, input: 'always', state: 'count' },
  despawner: { code: 12, input: 'always', state: 'count' },
  logic: { code: 13, input: 'controlled', state: 'logic' },
  lampBank: { code: 14, input: 'controlled', state: 'timer' },
  loadCell: { code: 15, input: 'none', state: 'sample' },
  cargoMark: { code: 17, input: 'always', state: 'sample' },
  cargoMass: { code: 18, input: 'always', state: 'sample' },
  contact: { code: 19, input: 'none', state: 'sample' },
  zoneSensor: { code: 22, input: 'none', state: 'sample' },
  zoneMark: { code: 23, input: 'always', state: 'none' },
  zoneDress: { code: 24, input: 'always', state: 'none' },
  zoneJoin: { code: 25, input: 'always', state: 'none' },
  zoneProduct: { code: 26, input: 'always', state: 'none' },
  textMatch: { code: 27, input: 'none', state: 'none' },
  textSource: { code: 28, input: 'always', state: 'none' },
  rowPose: { code: 29, input: 'none', state: 'none' },
  vehicle: { code: 30, input: 'none', state: 'none' },
} as const satisfies Record<ComponentOp['kind'], {
  code: number
  input: 'controlled' | 'always' | 'none'
  state: 'speed' | 'sample' | 'motion' | 'count' | 'logic' | 'timer' | 'none'
}>

export function componentInputs(op: ComponentOp) {
  const definition = componentDefinitions[op.kind]
  if ('enable' in op) return { input: definition.input, primary: op.enable, secondary: op.value }
  const primary = op.kind === 'surfaceDrive' ? op.run : op.kind === 'logic' ? '' : op.tag
  const secondary = 'setpoint' in op ? op.setpoint : op.kind === 'curtain' ? op.muting : 'speedTag' in op ? op.speedTag ?? '' : ''
  return { input: definition.input, primary: definition.input === 'none' ? '' : primary, secondary }
}

export function componentPorts(op: ComponentOp) {
  const outputs = op.kind === 'surfaceDrive' ? [op.running, op.velocity, op.encoder?.encoderKey, op.encoder?.pulseKey]
    : op.kind === 'logic' ? op.outputs.map(p => p.tag)
    : op.kind === 'despawner' ? [op.count, op.rate, op.cycle]
    : op.kind === 'spawner' ? [op.count]
    : op.kind === 'jointActuator' ? [op.positionTag]
    : op.kind === 'positionDrive' ? [op.positionTag, op.inPositionTag, op.atMinTag, op.atMaxTag]
    : op.kind === 'servoDrive' ? [op.atSpeedTag, op.positionTag, op.inPositionTag]
    : op.kind === 'magazine' ? [op.countTag, op.emptyTag]
    : op.kind === 'zoneSensor' ? [op.countTag, op.presentTag, op.ageTag]
    : op.kind === 'textMatch' ? [op.matchTag, op.indexTag, op.lengthTag]
    : op.kind === 'textSource' ? [op.target]
    : op.kind === 'rowPose' ? Array.from({ length: op.holding?.[0] ? op.holding[1] : 0 }, (_, i) => `${op.holding![0]}[${i}]`)
    : op.kind === 'vehicle' ? [op.xTag, op.zTag, op.headingTag]
    : op.kind === 'gripper' ? [op.holdingTag]
    : 'enable' in op ? [op.tag, op.valid]
    : 'beam' in op || op.kind === 'gate' || op.kind === 'loadCell' || op.kind === 'contact' ? [op.tag] : []
  return { kind: op.kind, ...componentDefinitions[op.kind], ...componentInputs(op),
    ...(op.kind === 'logic' ? { name: op.name, inputs: op.inputs } : {}),
    outputs: outputs.filter((s): s is string => !!s) }
}

/** Resolved instructions are finite data. Distinguish signed zero in drive constants. */
export function sameInstruction(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) &&
    sameInstruction(a[k as keyof typeof a], b[k as keyof typeof b]))
}
