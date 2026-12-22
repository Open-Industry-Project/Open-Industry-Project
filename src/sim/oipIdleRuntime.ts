import { flexStations } from '../core/conveyor/flexPath'
import { stepAxis } from '../core/motionAxis'
import { motionTrig } from '../core/motionTrig'
import { compileComponents } from '../core/parts/componentProgram'
import { oipController } from '../core/parts/oipCompiler'
import type { ParamValue, PartContext, Servo } from '../core/parts/partApi'
import type { RigJoint } from '../core/parts/partPackage'
import { instantiatePartScript, resolvePartParams } from '../core/parts/partScript'
import { arrayInstanceDeltas, posableRestPlaces, type PosableArraySpec, type RigParams, type SubPose } from '../core/rig/rigPose'
import { createRobot, robotDeclOf, type RobotHost } from '../core/robot/robotController'
import { clockRuntime } from '../core/signalModule'
import { compileBuiltin } from './builtinRuntime'
import { bindComponentLimits } from './componentLimits'
import { componentReference } from './componentReference'
import { DeviceRuntime, machine } from './deviceRuntime'
import type { IdleBehaviorInstance } from './legacyJsCompat'
import { buildServos, servoHandle } from './partServos'
import { tagKey } from './tagBindings'

const NO_OUT: Record<string, never> = Object.freeze({})
const CLEAR_BEAM = Object.freeze({ hit: false, distance: 0, color: Object.freeze([0, 0, 0]) })

let turntableDevices: DeviceRuntime | undefined
let unboundClock: ReturnType<typeof clockRuntime> | undefined

function seedFrom(paramsJson: string): number {
  let h = 0x811c9dc5 >>> 0
  for (let i = 0; i < paramsJson.length; i++) {
    h ^= paramsJson.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

function readVec3(v: unknown): [number, number, number] | null {
  if (!Array.isArray(v)) return null
  const a = typeof v[0] === 'number' && Number.isFinite(v[0]) ? v[0] : undefined
  const b = typeof v[1] === 'number' && Number.isFinite(v[1]) ? v[1] : undefined
  const c = typeof v[2] === 'number' && Number.isFinite(v[2]) ? v[2] : undefined
  return a === undefined || b === undefined || c === undefined ? null : [a, b, c]
}

function readQuat(v: unknown): [number, number, number, number] | null {
  if (!Array.isArray(v)) return null
  const x = typeof v[0] === 'number' && Number.isFinite(v[0]) ? v[0] : undefined
  const y = typeof v[1] === 'number' && Number.isFinite(v[1]) ? v[1] : undefined
  const z = typeof v[2] === 'number' && Number.isFinite(v[2]) ? v[2] : undefined
  const w = typeof v[3] === 'number' && Number.isFinite(v[3]) ? v[3] : undefined
  if (x === undefined || y === undefined || z === undefined || w === undefined) return null
  const len = Math.hypot(x, y, z, w)
  return len > 1e-9 ? [x / len, y / len, z / len, w / len] : null
}

function hingeAngles(points: number[][]): Record<string, number> {
  const { stations } = flexStations(points, 16)
  const joints: Record<string, number> = {}
  let previous = 0
  for (let i = 0; i < 16; i++) {
    const a = stations[i]!, b = stations[i + 1]!
    const heading = motionTrig.atan2(-(b[1] - a[1]), b[0] - a[0])
    let angle = heading - previous
    while (angle > Math.PI) angle -= 2 * Math.PI
    while (angle < -Math.PI) angle += 2 * Math.PI
    if (Number.isFinite(angle)) joints['h' + i] = angle
    previous = heading
  }
  return Object.freeze(joints)
}

function arrayCountsOf(arraysJson: string | undefined, params: Record<string, ParamValue>): Map<string, number> {
  const counts = new Map<string, number>()
  if (!arraysJson) return counts
  for (const a of JSON.parse(arraysJson) as PosableArraySpec[]) {
    counts.set(a.name, arrayInstanceDeltas(a.array, params as RigParams, undefined, a.showParam).length)
  }
  return counts
}

/** Instantiate an OIP Script part for stopped-scene idle pose preview and Use sessions without embeddedBehavior. */
export function createOipIdleInstance(
  source: string,
  paramsJson = '{}',
  jointsJson?: string,
  arraysJson?: string,
): IdleBehaviorInstance | null {
  try {
    const { def } = instantiatePartScript(source)
    if (!def) return null
    const params = resolvePartParams(def.params, JSON.parse(paramsJson) as Record<string, ParamValue>)
    const controller = oipController(def)
    if (controller?.kind === 'flex') {
      const joints = hingeAngles(params.points as number[][])
      return {
        componentProgram: false,
        step: () => ({ joints, subPoses: NO_OUT, lamps: NO_OUT, idle: true }),
        dispose() {},
      }
    }
    if (controller?.kind === 'turntable') {
      const devices = turntableDevices ??= new DeviceRuntime()
      const initial = Number(params.deckAngleDeg)
      const top = Number(params.rotationSpeedDeg)
      const fpm = params.fpmUnits === true
      const speed = Number(fpm ? params.speedFpm : params.speed)
      const slot = devices.wasm.machine_create(machine.turntable, initial)
      return {
        componentProgram: false,
        step(_input, dt) {
          devices.wasm.turntable(slot, initial, initial, true, top, speed, fpm, dt)
          return { joints: { rotate: devices.physicalResult[0]! }, subPoses: NO_OUT, lamps: NO_OUT, idle: undefined }
        },
        dispose() {
          devices.wasm.machine_release(slot)
        },
      }
    }
    if (controller?.kind === 'scanner') {
      const lamps = Object.freeze({ scan: false, read: false })
      return {
        componentProgram: false,
        step: () => ({ joints: NO_OUT, subPoses: NO_OUT, lamps, idle: undefined }),
        dispose() {},
      }
    }
    if (controller?.kind === 'boxFeed' || controller?.kind === 'palletFeed') {
      return {
        componentProgram: false,
        step: () => ({ joints: NO_OUT, subPoses: NO_OUT, lamps: NO_OUT, idle: undefined }),
        dispose() {},
      }
    }

    const rigJoints: RigJoint[] = jointsJson ? (JSON.parse(jointsJson) as RigJoint[]) : []
    const components = compileComponents(def, params, tagKey)
    if (components) bindComponentLimits(components, rigJoints, params)
    const reference = components && componentReference(components, row => posableRestPlaces(arraysJson, row, params as RigParams))
    const builtin = !components ? compileBuiltin(source, def, seedFrom(JSON.stringify(params)), params) : undefined
    if (!reference && !builtin) return null
    if (builtin?.kind === 'passive') {
      return {
        componentProgram: false,
        step: () => ({ joints: NO_OUT, subPoses: NO_OUT, lamps: NO_OUT, idle: true }),
        dispose() {},
      }
    }

    const servos = buildServos(rigJoints, params, false)
    const servoHandles: Record<string, Servo> = {}
    for (const [name, ax] of servos) servoHandles[name] = servoHandle(ax)
    Object.freeze(servoHandles)

    const robotDecl = robotDeclOf(def.robot)
    const robot = robotDecl ? createRobot(robotDecl, rigJoints) : null
    const arrayCounts = arrayCountsOf(arraysJson, params)

    const jointState: Record<string, number> = {}
    for (const j of def.joints ?? []) jointState[j] = 0
    const gripState: Record<string, boolean> = {}
    for (const g of def.grippers ?? []) gripState[g] = false
    const lampState: Record<string, boolean> = {}
    for (const l of def.lamps ?? []) lampState[l] = false
    const measuredJoints: Record<string, number> = {}
    for (const j of def.joints ?? []) measuredJoints[j] = 0
    const measuredGrips: Record<string, boolean> = {}
    for (const g of def.grippers ?? []) measuredGrips[g] = false

    let outJoints: Record<string, number> = NO_OUT
    let outLamps: Record<string, boolean> = NO_OUT
    let outSubPoses: Record<string, SubPose> = NO_OUT
    let requested = false
    let used = false
    let usedLinks: readonly string[] = []
    let zones: Record<string, number> = NO_OUT
    let clockPeriod = -1
    let clockElapsed = 0

    const commandJoint = (name: string, value: number) => {
      if (!Number.isFinite(value)) return
      jointState[name] = value
      if (outJoints === NO_OUT) outJoints = {}
      outJoints[name] = value
    }
    const commandLamp = (name: string, on: boolean) => {
      const v = on === true
      lampState[name] = v
      if (outLamps === NO_OUT) outLamps = {}
      outLamps[name] = v
    }

    const robotHost: RobotHost | null = robot ? { hold: false } : null

    const ctx = {
      params,
      dt: 0,
      simTime: 0,
      position: { x: 0, y: 0, z: 0 },
      forward: { x: 1, y: 0, z: 0 },
      joints: new Proxy(jointState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, value) => {
          if (typeof name === 'string' && typeof value === 'number') commandJoint(name, value)
          return true
        },
      }),
      grips: new Proxy(gripState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, on) => {
          if (typeof name === 'string') gripState[name] = on === true
          return true
        },
      }),
      lamps: new Proxy(lampState, {
        get: (t, name) => (typeof name === 'string' ? t[name] : undefined),
        set: (_t, name, on) => {
          if (typeof name === 'string') commandLamp(name, on === true)
          return true
        },
      }),
      servos: servoHandles,
      servo: (name: string) => (typeof name === 'string' && Object.hasOwn(servoHandles, name) ? servoHandles[name] : undefined),
      robot: robot && robotHost ? Object.freeze({
        step: (opts?: unknown) => {
          robotHost.hold = typeof opts === 'object' && opts !== null && (opts as { hold?: unknown }).hold === true
          robot.step(ctx as unknown as PartContext, robotHost)
          if (robot.needsTick) requested = true
        },
      }) : undefined,
      measured: {
        joints: measuredJoints,
        grips: measuredGrips,
      },
      setJoint: commandJoint,
      setEmissive: commandLamp,
      setGrip: () => {},
      setSubPose: (link: string, pose: { position?: [number, number, number]; rotation?: [number, number, number]; quat?: [number, number, number, number] }, index?: number) => {
        if (typeof link !== 'string' || link === '' || link === '__proto__') return
        const p: { position?: [number, number, number]; rotation?: [number, number, number]; quat?: [number, number, number, number] } = {}
        const position = readVec3(pose?.position)
        const rotation = readVec3(pose?.rotation)
        const quat = readQuat(pose?.quat)
        if (position) p.position = position
        if (quat) p.quat = quat
        else if (rotation) p.rotation = rotation
        if (outSubPoses === NO_OUT) outSubPoses = {}
        const prev = outSubPoses[link]
        if (index === undefined) {
          outSubPoses[link] = prev?.instances ? { ...p, instances: prev.instances } : p
          return
        }
        const n = arrayCounts.get(link) ?? 0
        if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= n) return
        const sub = prev ?? (outSubPoses[link] = {})
        const list = (sub.instances ??= new Array<null>(n).fill(null))
        list[index] = p
      },
      arrayCount: (link: string) => (typeof link === 'string' ? (arrayCounts.get(link) ?? 0) : 0),
      readTag: () => false,
      readNumber: () => 0,
      readText: () => '',
      rising: () => false,
      falling: () => false,
      tagDriven: () => false,
      writeTag: () => {},
      writeNumber: () => {},
      writeText: () => {},
      report: () => {},
      display: () => {},
      sense: () => ({ hit: CLEAR_BEAM.hit, distance: CLEAR_BEAM.distance, color: [0, 0, 0] as [number, number, number] }),
      zone: (name: string) => zones[name] ?? 0,
      zoneAge: () => 0,
      weight: () => 0,
      contact: () => false,
      used: (link?: string) => (link === undefined ? used : used && usedLinks.includes(link)),
      again: () => { requested = true },
      clock: (period = 0) => {
        if (clockPeriod < 0) {
          clockPeriod = period
          clockElapsed = (unboundClock ??= clockRuntime()).clock_unbound(0, ctx.dt, period)
        }
        return clockElapsed
      },
      wakeAt: () => {},
      spawn: () => {},
      despawn: () => {},
      dispense: () => {},
      magazine: () => null,
      mark: () => {},
      dress: () => {},
      join: () => {},
      marked: () => 0,
      become: () => {},
      drive: () => {},
      setSurfaceVelocity: () => {},
      setArcSurfaceVelocity: () => {},
      countTravel: () => {},
    }

    const reactive = !!reference || !!controller?.reactive
    return {
      componentProgram: !!reference,
      step(input, dt) {
        try {
          ctx.dt = dt
          used = input.used === true
          usedLinks = used && Array.isArray(input.usedLinks) ? input.usedLinks : []
          zones = input.zones ?? NO_OUT
          outJoints = NO_OUT
          outLamps = NO_OUT
          outSubPoses = NO_OUT
          requested = false
          if (clockPeriod >= 0) {
            clockElapsed = (unboundClock ??= clockRuntime()).clock_unbound(clockElapsed, dt, clockPeriod)
          }
          if (reference) reference(ctx as unknown as PartContext, NO_OUT, input)
          else builtin?.tick?.(ctx as unknown as PartContext)
          if (servos.size) {
            for (const [name, ax] of servos) {
              stepAxis(ax, dt)
              if (outJoints === NO_OUT) outJoints = {}
              outJoints[name] = ax.x
            }
          }
          const idle = reactive && !requested && servos.size === 0 ? true : undefined
          return { joints: outJoints, subPoses: outSubPoses, lamps: outLamps, idle }
        } catch {
          return null
        }
      },
      dispose() {
        reference?.dispose()
      },
    }
  } catch {
    return null
  }
}
