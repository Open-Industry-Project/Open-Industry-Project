import type { ConveyorMotion } from '../../core/frame'
import type { Piece, Target } from './piece'
import { rustFabricStrip } from './sceneMeshKernel'
import { PHYSICAL, TILED, TRIPLANAR, WORLD } from './surface'
import type { Instance, SceneTable } from './table'

// Keep the product of rate and time small enough to preserve sub-texel motion.
// Each strip has its own UV origin and scale, including both sides of a loop.
const PERIOD = 16
export const fabricTime = (seconds: number) => seconds % PERIOD
export const fabricEpoch = (seconds: number) => Math.floor(seconds / PERIOD)

export function fabricSurface(piece: Piece) {
  const s = piece.surface
  // On tiled UVs the world-space bit selects a rate in the three unused map bytes.
  // Materials using those maps still take the full two-coordinate offset.
  if (!piece.fabric || piece.spin || piece.motion || piece.grain || s.normalMap || s.ormMap || s.emissionMap ||
      (s.flags & (PHYSICAL | TILED | TRIPLANAR | WORLD)) !== (PHYSICAL | TILED)) return s
  return { ...s, flags: s.flags | WORLD, uvRate: 0 }
}

interface Strip {
  slot: Instance<Target>
  uv: readonly number[]
}

/** One drive controls all its strips. Only a speed change or time wrap needs new GPU rows. */
export class Fabric {
  private readonly strips: Strip[] = []
  private distance = 0
  private sign = 1
  private speed = 0
  private epoch = 0
  private command?: ConveyorMotion
  private dirty = false

  constructor(readonly piece: Piece) {}

  accepts(p: Piece) {
    const a = this.piece
    return a.drive === p.drive && (!a.instance && !p.instance ||
      a.link === p.link && a.instance?.index === p.instance?.index)
  }

  add(table: SceneTable<Target>, slot: Instance<Target>, uv: readonly number[], initial: number) {
    const strip = { slot, uv }
    this.strips.push(strip)
    this.sign = initial < 0 ? -1 : 1
    this.write(table, strip, 0, 0)
  }

  private write(table: SceneTable<Target>, strip: Strip, rate: number, time: number) {
    const [scaleWord, offsetWord] = rustFabricStrip(strip.uv, this.sign, this.distance, rate, time)
    table.fabric(strip.slot, scaleWord, offsetWord, rate)
  }

  get ticking() { return this.dirty || !this.command }
  invalidate() { this.dirty = true }

  advance(table: SceneTable<Target>, seconds: number, dt: number, speed: number, command?: ConveyorMotion, scale = 1) {
    if (!Number.isFinite(speed)) speed = 0
    const magnitude = Math.abs(speed)
    if (!command) this.distance += magnitude * dt
    const epoch = fabricEpoch(seconds)
    if (!this.dirty && this.epoch === epoch && this.speed === speed && this.command === command) return
    this.epoch = epoch
    this.speed = speed
    this.command = command
    if (command) this.sign = command.reverse ? -1 : 1
    else if (speed !== 0) this.sign = speed < 0 ? -1 : 1
    // A mirrored U axis already reverses the direction of motion. Speeds outside
    // signed Q8.16, including sub-quantum speeds, keep the exact CPU phase.
    this.dirty = magnitude > 128 || (magnitude > 0 && magnitude < 1 / 65536)
    const rate = this.dirty ? 0 : -Math.round(magnitude * 65536) / 65536
    // Quantise the GPU origin at the same instant for dense and sparse playback.
    // A rate outside the packed range needs the exact distance at this frame.
    const at = command && !this.dirty ? Math.max(command.time, epoch * PERIOD) : seconds
    if (command) this.distance = command.distance * scale + magnitude * (at - command.time)
    const time = fabricTime(at)
    for (const strip of this.strips) this.write(table, strip, rate, time)
  }

  reset(table: SceneTable<Target>, initial: number) {
    this.speed = this.distance = this.epoch = 0
    this.command = undefined
    this.sign = initial < 0 ? -1 : 1
    this.dirty = false
    for (const strip of this.strips) this.write(table, strip, 0, 0)
  }
}
