import type { LogicOp } from './componentLogic'
export { compileComponents } from './componentBindings'

export interface DriveOp {
  kind: 'surfaceDrive'
  surface: 'linear' | 'roller' | 'arc'
  speedParam: string
  fpmSpeedParam?: string
  unit: number
  fpm: boolean
  authored: number
  rated: number
  accelTime: number
  decelTime: number
  setpoint: string
  run: string
  runFrom?: string
  running: string
  velocity: string
  sign: number
  cos: number
  sin: number
  radius: number
  encoder?: { encoderKey: string; pulseKey: string; pitch: number }
}

interface LinkMotion {
  joint: string
  tag: string
  initial: boolean
  hand: string
  stroke: number
  rate: number
}

export type CargoPort = ({ kind: 'cargoMark'; mark: string; type: 'BOOL' | 'INT' | 'DINT' | 'REAL' }
  | { kind: 'cargoMass'; type: 'REAL' }) & {
  beam: string; tag: string; valid: string
  enable: string; value: string; enableFrom?: string; valueFrom?: string
}

/** Resolved instructions contain only data. Runtime state belongs to each placed part. */
export type ComponentOp =
  | CargoPort
  | LogicOp
  | DriveOp
  | (LinkMotion & { kind: 'gate'; nc: boolean })
  | (LinkMotion & { kind: 'transfer'; speed: number; setpoint: string; fpm: boolean; speedParam: string; fpmSpeedParam?: string })
  | { kind: 'curtain'; tag: string; beam: string; range: number; muting: string; clearLamp: string; stopLamp: string; mutingLamp: string }
  | { kind: 'color'; tag: string; beam: string; range: number; lamp: string; colors: number[]; tolerance: number }
  | { kind: 'presence' | 'distance'; beam: string; range: number; lamp?: string; tag: string; nc: boolean; mark: string }
  | { kind: 'loadCell'; link: string; tag: string }
  | { kind: 'contact'; link: string; tag: string }
  | { kind: 'indicator'; lamp: string; tag: string; requires: number }
  | { kind: 'lampBank'; lamps: string[]; tag: string; mask: number; value: number; maskParam: string; testSeconds: number }
  | { kind: 'gripper'; gripper: string; tag: string; lamp?: string; requires: number; holdingTag?: string }
  | { kind: 'positionDrive'; axis: string; tag: string; targetFrom?: string; min: number; max: number; speed: number; positionTag: string; inPositionTag: string }
  | { kind: 'cylinder'; joint: string; tag: string; stroke: number; seconds: number; retract: number
      hand?: string; initial: boolean; homeLamp?: string; awayLamp?: string }
  | { kind: 'spawner'; product: string; interval: number; offset: [number, number, number]; tag: string
      count: string; requires: number }
  | { kind: 'despawner'; zone: string; only: string; tag: string; count: string; rate: string; cycle: string }
  | { kind: 'jointActuator'; joint: string; tag: string; stroke: number; seconds: number; hand?: string; initial: boolean; positionTag?: string }
