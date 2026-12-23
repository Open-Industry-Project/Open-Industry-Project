import type { LogicOp } from './componentLogic'
export { compileComponents } from './componentBindings'

export interface DriveOp {
  kind: 'surfaceDrive'
  /** the one conveying link it drives, in a rig with several */
  deck?: string
  /** the tag, output or output slot that turns its travel on that deck, in degrees */
  angle?: string
  angleFrom?: string
  angleSlot?: number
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

export interface ServoOp {
  kind: 'servoDrive'
  servo: string
  /** `tag` is a run command. Otherwise it is a target. */
  velocity: boolean
  tag: string
  targetFrom?: string
  targetSlot?: number
  speed: number
  speedParam: string
  speedTag: string
  /** PLC units per joint unit, for positions and for speeds */
  scale: number
  speedScale: number
  atSpeedTag: string
  positionTag: string
  inPositionTag: string
  /** the rig joint's own settings, once bound to a placement */
  motion?: { min: number; max: number; maxVelocity: number; wraps: boolean }
}

/** An effect on the cargo in a zone. `tag` switches it on and `setpoint` is the tag of its value. A local output of
 *  the script supplies either one instead: by its tag, or by its slot when it has none. */
type ZoneEffect = { zone: string; tag: string; setpoint: string; enableFrom?: string; enableSlot?: number }

export type ZoneOp =
  | { kind: 'zoneSensor'; zone: string; tag: ''; product: string; cargo: '' | 'box' | 'pallet' | 'tote'; mark: string
      countTag: string; presentTag: string; ageTag: string }
  | (ZoneEffect & { kind: 'zoneMark'; mark: string; text?: string; type?: 'BOOL' | 'INT' | 'DINT' | 'REAL'
      valueFrom?: string; valueSlot?: number })
  | (ZoneEffect & { kind: 'zoneDress'; material: string; id: string; opacity: number
      /** the dressing stops at a height, from `setpoint` or a local output */
      limited: boolean; topFrom?: string; topSlot?: number
      roll?: { link: string; height: number; offset: [number, number, number] } })
  | (ZoneEffect & { kind: 'zoneJoin' })
  | (ZoneEffect & { kind: 'zoneProduct'; product: string })

/** Text the script's logic cannot hold: a string tag compared, or one put together. */
export type TextOp =
  | { kind: 'textMatch'; tag: ''; source: string; text: string; compare: 'exact' | 'prefix' | 'contains'
      matchTag: string; indexTag: string; lengthTag: string }
  | { kind: 'textSource'; tag: string; switched: boolean; target: string; source: string; text: string; listed: boolean
      beam?: string; mark: string; numbered: boolean; digits: number; enableFrom?: string; enableSlot?: number
      indexFrom?: string; indexSlot?: number; numberFrom?: string; numberSlot?: number }

/** Places the items of a posable array and runs their belts and grippers. Each axis names the first of the script's
 *  outputs that hold it and their count: x, y, z, then turns about X, Y and Z. `speed` and `grip` do the same, and
 *  `holding` is an array tag with its length. */
export interface RowPoseOp {
  kind: 'rowPose'; row: string; tag: ''; axes: ([number, number] | null)[]; scale: number
  speed?: [number, number]; grip?: [number, number]; holding?: [string, number]
}

/** Drives the whole part. `commands` are the script's output slots for the two speeds, or for a point to steer to.
 *  `scale` is PLC units per radian. */
export interface VehicleOp {
  kind: 'vehicle'; tag: ''; steer: boolean; commands: [number, number]; scale: number
  speed: number; turnRate: number; xTag: string; zTag: string; headingTag: string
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
  | { kind: 'positionDrive'; axis: string; tag: string; targetFrom?: string; min: number; max: number; speed: number; positionTag: string; inPositionTag: string
      /** `tag` is a two-position command: TRUE goes to max */
      command?: true
      /** PLC units per joint unit */
      scale?: number
      speedTag?: string; atMinTag?: string; atMaxTag?: string
      /** the script's output that holds the target, when that output has no tag */
      targetSlot?: number }
  | ServoOp
  | ZoneOp
  | TextOp
  | RowPoseOp
  | VehicleOp
  | { kind: 'magazine'; magazine: string; tag: string; countTag: string; emptyTag: string }
  | { kind: 'cylinder'; joint: string; tag: string; stroke: number; seconds: number; retract: number
      hand?: string; initial: boolean; homeLamp?: string; awayLamp?: string }
  | { kind: 'spawner'; product: string; interval: number; offset: [number, number, number]; tag: string
      count: string; requires: number
      /** the script's output of the preceding step that enables it, by tag or, without a tag, by output slot */
      runFrom?: string; runSlot?: number
      /** `offset` is where the product's underside goes, not its centre */
      base?: true
      /** several products a release, over an area or tumbled, each waiting for room */
      batch?: { length: number; width: number; items: number; scatter: boolean; tumble: boolean; seed: number }
      /** the product's own parameters: what the person chose, then what the part fixes */
      settings?: Record<string, number | boolean | string>; params?: Record<string, number | boolean | string> }
  | { kind: 'despawner'; zone: string; only: string; tag: string; count: string; rate: string; cycle: string }
  | { kind: 'jointActuator'; joint: string; tag: string; stroke: number; seconds: number; hand?: string; initial: boolean; positionTag?: string }
