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
} as const satisfies Record<ComponentOp['kind'], {
  code: number
  input: 'controlled' | 'always' | 'none'
  state: 'speed' | 'sample' | 'motion' | 'count' | 'logic' | 'timer' | 'none'
}>

export function componentInputs(op: ComponentOp) {
  const definition = componentDefinitions[op.kind]
  if ('enable' in op) return { input: definition.input, primary: op.enable, secondary: op.value }
  const primary = op.kind === 'surfaceDrive' ? op.run : op.kind === 'logic' ? '' : op.tag
  const secondary = 'setpoint' in op ? op.setpoint : op.kind === 'curtain' ? op.muting : ''
  return { input: definition.input, primary: definition.input === 'none' ? '' : primary, secondary }
}

export function componentPorts(op: ComponentOp) {
  const outputs = op.kind === 'surfaceDrive' ? [op.running, op.velocity, op.encoder?.encoderKey, op.encoder?.pulseKey]
    : op.kind === 'logic' ? op.outputs.map(p => p.tag)
    : op.kind === 'despawner' ? [op.count, op.rate, op.cycle]
    : op.kind === 'spawner' ? [op.count]
    : op.kind === 'jointActuator' ? [op.positionTag]
    : op.kind === 'positionDrive' ? [op.positionTag, op.inPositionTag]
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
