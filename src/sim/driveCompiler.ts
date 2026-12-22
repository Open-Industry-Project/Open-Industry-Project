import { motionTrig } from '../core/motionTrig'
import { sha256Hex } from '../core/sha256'
import type { ComponentOp, DriveOp } from '../core/parts/componentProgram'
import type { ParamValue } from '../core/parts/partApi'

type Surface = 'linear' | 'roller' | 'arc'

// Only exact programs whose outputs are tested against the SDK may bypass it.
// Each pair covers the host ramp and its scripted predecessor in the part corpus.
const programs = new Map<string, Surface>([
  ['1730c2012606075a20f5a415140a06268db50aad1fd41bf384ea98314e09e8b2', 'linear'], // belt-conveyor
  ['fcdf78691a7724f8d7152b900cf609a446430edc396a64484a49f56611b2143e', 'linear'], // belt-conveyor
  ['4d7e4b15a80360754fd81c2a9cae7c7d4ee01086f2154d86c3e0058f37d56f57', 'roller'], // roller-conveyor
  ['65003a755edd06d1d431a2fcf07b7288f3e8c785ea7844ef714ee5b72ff5cd4e', 'roller'], // roller-conveyor
  ['911aa620d008cd90cbd857b2f671df37cb063a6ded26fee6493bac3cac2557e4', 'arc'], // curved-conveyor
  ['f86f31c77a4af7eaa8eac845c29837e140e5e95ac127a0e786a1806172f38198', 'arc'], // curved-conveyor
  ['43da4ac08cdd50cd857a87303f20cf5b275657c9c7898fad2dda84c22ecb7781', 'arc'], // curved-roller
  ['32dd3fc17a7cc1274c41da6ac40ac6854781e8e6f834f0ea219df626204871c8', 'arc'], // curved-roller
  ['ed6770b1323c54f19c82868060c531c6298cd1718663f349254f3fb579811105', 'linear'], // spur-conveyor
  ['bb5d774138275f6f3927fd65d35a6169c1f3675c6205bf4b8d81c6ba4483766c', 'linear'], // spur-conveyor
  ['9ecfb3468384cc3a93ec47b3add475b3bb9a748cb3f73492e8536ea5c8d881f4', 'linear'], // spur-roller-conveyor
  ['7873412601ac2b5142fcc2aff986d582f8a000af1e05f13abacf7008f9dcd477', 'linear'], // spur-roller-conveyor
])

const known = new Map<string, Surface>()
function surfaceOf(source: string): Surface | undefined {
  const hit = known.get(source)
  if (hit) return hit
  if (!source.includes('function publishDrive(')) return
  const surface = programs.get(sha256Hex(source.replace(/\r\n/g, '\n')))
  if (surface && known.size < programs.size * 2) known.set(source, surface)
  return surface
}

const FPM = 0.00508
export type DriveSpec = DriveOp & { travel?: { speed: number; encoderKey: string; pulseKey: string; pitch: number } }

/** Copy the constants once. Keep unusual or conflicting bindings on the SDK
 * path so it can report the same diagnostics as a standalone part. */
export function compileDrive(source: string, p: Record<string, ParamValue>,
  key: (name: string) => string, real: ReadonlyMap<string, unknown>, ops?: readonly ComponentOp[]): DriveSpec | undefined {
  if (ops) {
    const op = ops[0]
    if (ops.length !== 1 || op?.kind !== 'surfaceDrive' || op.deck || op.runFrom || real.has(op.run) || real.has(op.running)) return
    return { ...op, travel: op.encoder && { ...op.encoder, speed: 0 } }
  }
  const surface = surfaceOf(source)
  if (!surface) return
  const fpm = p.fpmUnits === true
  const unit = fpm ? FPM : 1
  const speed = fpm ? p.speedFpm : p.speed
  const rated = fpm ? p.speedAt30Fpm : p.speedAt30
  const setpoint = fpm ? p.speedFpmTag : p.speedTag
  const { runTag, runningTag, velocityTag, encoderTag, pulseTag, accelTime, decelTime } = p
  if (typeof speed !== 'number' || typeof rated !== 'number' || typeof accelTime !== 'number' ||
      typeof decelTime !== 'number' || typeof setpoint !== 'string' || typeof runTag !== 'string' ||
      typeof runningTag !== 'string' || typeof velocityTag !== 'string' ||
      typeof encoderTag !== 'string' || typeof pulseTag !== 'string') return
  const run = key(runTag), running = key(runningTag)
  if (real.has(run) || real.has(running)) return
  for (const name of [run, running, setpoint, velocityTag, encoderTag, pulseTag]) if (name in Object.prototype) return
  const angle = (Number(p.skew) || 0) * Math.PI / 180
  const radius = (Number(p.innerRadius) > 0 ? Number(p.innerRadius) : 0.825) +
    (Number(p.width) > 0 ? Number(p.width) : 1.524) / 2
  const travel = pulseTag || encoderTag ? {
    speed: 0, encoderKey: key(encoderTag), pulseKey: key(pulseTag),
    pitch: (Number(p.inchesPerPulse) > 0 ? Number(p.inchesPerPulse) : 1) * 0.0254,
  } : undefined
  return {
    kind: 'surfaceDrive', speedParam: 'speed', fpmSpeedParam: 'speedFpm',
    surface, run, running, velocity: key(velocityTag), setpoint: key(setpoint), travel,
    unit, fpm, rated: rated * unit, authored: speed * unit, accelTime, decelTime,
    cos: motionTrig.cos(angle), sin: motionTrig.sin(angle), radius: Math.max(radius, 1e-3),
    sign: surface === 'arc' && p.reverse ? -1 : 1,
  }
}
