import { CargoGeometry, geometry } from '../core/cargoGeometry'
import type { DriveOp } from '../core/parts/componentProgram'
import { qApply, qMul } from '../core/rig/rigPose'
import type { BehaviorOutput, DeckDriveOut } from './embeddedBehavior'
import type { DriveBatch } from './driveBatch'
import type { LinearDrive } from './conveyorFacets'
import type { Body } from './rigidWorld'
import type { BehaviorRecord } from './worldTypes'

// engine/cargo-geometry/src/decks.rs. Each command returns the interlock
// speed, running state and edge flags together with its contact velocities.
const HEADER = 10, ROW = 14
const enum Track { Flat, Hinged, Curve, SweepArc, SweepLine, Plain }
const enum Drive { Script, Belt, Roller, Arc }
type Commands = Pick<BehaviorOutput, 'copySpeeds' | 'deckSpeed' | 'deckDrives' | 'arc' | 'surfaceVelocity'>
type Entry = {
  kind: 'linear' | 'arc'
  vx?: number; vy?: number; vz?: number
  cx?: number; cz?: number; omega?: number
  rise?: number
  tan?: { x: number; y: number }
  dir?: { x: number; y: number; z: number }
  omegaPerSpeed?: number
}

function writeOverride(d: Float64Array, o: number, drive?: DeckDriveOut) {
  if (!drive) d[o] = 0
  else if (drive.kind === 'speed') {
    d[o] = 1
    d[o+1] = drive.speed
  } else if (drive.kind === 'velocity') {
    d[o] = 2
    d[o+1] = drive.vx
    d[o+2] = drive.vy
    d[o+3] = drive.vz
  } else {
    d[o] = 3
    d[o+1] = drive.cx
    d[o+2] = drive.cz
    d[o+3] = drive.omega
  }
}

function rowCount(b: BehaviorRecord) {
  return b.conveyorEntries?.length ?? (b.entry ? 1 : 0)
}

function writeRows(b: BehaviorRecord, out?: Commands, data?: Float64Array, offset = HEADER) {
  const entries = b.conveyorEntries
  const count = rowCount(b)
  const d = data ?? geometry.data(HEADER + count * ROW)
  const speeds = Array.isArray(out?.deckSpeed) ? out.deckSpeed : undefined
  for (let i = 0, o = offset; i < count; i++, o += ROW) {
    const entry: Entry = entries ? entries[i]! : b.entry!
    const own = b.deckLinks && out?.deckDrives?.[b.deckLinks[i]!]
    d[o] = speeds ? speeds[i] ?? 0 : NaN
    d[o+1] = +!!b.wasDeckConveying?.[i]
    d[o+2] = +!!b.wasOwnDriveRunning?.[i]
    writeOverride(d, o + 3, own)
    const curve = b.deckCurves?.[i]
    if (!entries) d[o+7] = Track.Plain
    else if (curve) {
      d[o+7] = Track.Curve
      d[o+8] = curve.cx
      d[o+9] = curve.cz
      d[o+10] = curve.omegaPerSpeed
      d[o+11] = curve.rise
    } else if (!own && entry.omegaPerSpeed !== undefined) {
      d[o+7] = Track.SweepArc
      d[o+8] = entry.cx!
      d[o+9] = entry.cz!
      d[o+10] = entry.omegaPerSpeed
      d[o+11] = entry.rise ?? NaN
    } else if (!own && entry.dir) {
      d[o+7] = Track.SweepLine
      d[o+8] = entry.dir.x
      d[o+9] = entry.dir.y
      d[o+10] = entry.dir.z
    } else if (b.deckBodies?.[i] && (own?.kind === 'speed' || out?.deckSpeed !== undefined)) {
      d[o+7] = Track.Hinged
      const q = b.deckBodies[i]!.rotation
      const turn = own?.kind === 'speed' && own.heading ? own.heading / 2 : 0
      d.set(turn ? qMul(q, [0, Math.sin(turn), 0, Math.cos(turn)]) : q, o + 8)
    } else d[o+7] = Track.Flat
    d[o+12] = entry.tan?.x ?? NaN
    d[o+13] = entry.tan?.y ?? NaN
  }
  return d
}

function applyRows(b: BehaviorRecord, d: Float64Array, starts?: Body[], offset = HEADER) {
  const count = rowCount(b)
  for (let i = 0, o = offset; i < count; i++, o += ROW) {
    const entry: Entry = b.conveyorEntries ? b.conveyorEntries[i]! : b.entry!
    if (d[o] === 1) {
      entry.kind = 'linear'
      const x = d[o+1]!, y = d[o+2]!, z = d[o+3]!
      if (b.movingDeck) {
        // Undo the part heading before applying the full deck rotation.
        // The solver adds the link velocity at each contact.
        const [fx, , fz] = b.fwd
        const v = qApply(b.deckBodies![i]!.rotation, [x * fx + z * fz, y, z * fx - x * fz])
        entry.vx = v[0]
        entry.vy = v[1]
        entry.vz = v[2]
      } else {
        entry.vx = x
        entry.vy = y
        entry.vz = z
      }
    } else if (d[o] === 2) {
      entry.kind = 'arc'
      entry.cx = d[o+1]!
      entry.cz = d[o+2]!
      entry.omega = d[o+3]!
      if (b.deckCurves?.[i]) entry.rise = Number.isNaN(d[o+4]) ? undefined : d[o+4]!
    }
    if (b.wasDeckConveying) b.wasDeckConveying[i] = !!d[o+5]
    if (b.wasOwnDriveRunning) b.wasOwnDriveRunning[i] = !!d[o+6]
    if (d[o+7] && b.deckBodies?.[i]) starts?.push(b.deckBodies[i]!)
  }
}

function driveCopies(cd: NonNullable<BehaviorRecord['copyDecks']>[number], speeds?: number[], starts?: Body[]) {
  const d = geometry.data(cd.entries.length * 6)
  for (let i = 0; i < cd.entries.length; i++) {
    const speed = speeds?.[i] ?? 0
    d[6*i] = speed
    d[6*i+1] = +!!cd.was[i]
    if (speed) d.set(cd.bodies[i]!.rotation, 6*i + 2)
  }
  geometry.wasm.deck_copies()
  for (let i = 0; i < cd.entries.length; i++) {
    const e = cd.entries[i]!
    e.vx = d[6*i]!
    e.vy = d[6*i+1]!
    e.vz = d[6*i+2]!
    if (d[6*i+3]) starts?.push(cd.bodies[i]!)
    cd.was[i] = !!d[6*i+4]
  }
}

export function driveDeckEntries(b: BehaviorRecord, out: Commands, started?: BehaviorRecord[], decks?: Body[]): number {
  if (b.copyDecks) for (const cd of b.copyDecks) driveCopies(cd, out.copySpeeds?.[cd.link], decks)
  if (!b.entry && !b.conveyorEntries) return 0
  const d = writeRows(b, out)
  const sv = out.surfaceVelocity
  d[0] = b.fwd[0]
  d[1] = b.fwd[2]
  d[2] = sv?.[0] ?? NaN
  d[3] = sv?.[1] ?? 0
  d[4] = sv?.[2] ?? 0
  d[5] = out.arc?.cx ?? 0
  d[6] = out.arc?.cz ?? 0
  d[7] = out.arc?.omega ?? NaN
  d[8] = out.deckSpeed === undefined ? NaN : typeof out.deckSpeed === 'number' ? out.deckSpeed : out.deckSpeed[0] ?? 0
  d[9] = +!!b.wasConveying
  if (geometry.wasm.deck_drive(Drive.Script, 0, 0, 0, 0)) started?.push(b)
  b.wasConveying = !!d[1]
  if (Array.isArray(out.deckSpeed) && b.deckBodies) b.wasDeckConveying ??= []
  if (out.deckDrives && b.deckLinks) b.wasOwnDriveRunning ??= []
  else b.wasOwnDriveRunning = undefined
  applyRows(b, d, decks)
  return d[0]!
}

function driveKind(spec: DriveOp) {
  return spec.surface === 'arc' ? Drive.Arc : spec.surface === 'roller' ? Drive.Roller : Drive.Belt
}

function writeHeader(d: Float64Array, at: number, b: BehaviorRecord) {
  d[at] = b.fwd[0]
  d[at+1] = b.fwd[2]
  d[at+5] = b.pos[0]
  d[at+6] = b.pos[2]
  d[at+9] = +!!b.wasConveying
}

/** Checkpoint restoration precedes the first dispatch batch. */
export function driveCompiled(b: BehaviorRecord, spec: DriveOp, speed: number) {
  const d = writeRows(b)
  writeHeader(d, 0, b)
  geometry.wasm.deck_drive(driveKind(spec), speed, spec.cos, spec.sin, spec.radius)
  b.wasConveying = !!d[1]
  applyRows(b, d)
}

const RECORD = HEADER + 6

/** Keep the batch in a separate column. Interleaved scripts can reuse the
 * general geometry scratch or invalidate the unread suffix of this batch. */
export class DeckBatch {
  constructor(private readonly drives: DriveBatch) {}
  private readonly runtime = new CargoGeometry()
  private data: Float64Array = new Float64Array(0)
  private offset = new Uint32Array(0)
  private components = new Uint32Array(0)
  private parts!: readonly BehaviorRecord[]
  private linear!: readonly (LinearDrive | undefined)[]

  bind(parts: readonly BehaviorRecord[], linear: readonly (LinearDrive | undefined)[], instructions: Int32Array, deviceCount: number) {
    this.parts = parts
    this.linear = linear
    this.offset = new Uint32Array(linear.length)
    this.components = new Uint32Array(deviceCount)
    // Device instructions are negative. Store the same one-based index as
    // a standalone drive so zero can skip devices without a surface.
    const order = this.drives.ir.attachment
    for (let i = 0; i < order.length; i++) {
      const command = instructions[order[i]!]!
      if (command < 0) this.components[-1-command] = i + 1
    }
  }

  prepare(work: Int32Array, end: number) {
    let words = 0
    for (let j = 0; j < end; j += 2) {
      const command = work[j+1]!
      const drive = command < 0 ? this.components[-1-command] : command
      if (!drive) continue
      this.offset[drive-1] = words
      words += RECORD
      if (command > 0) words += this.linear[drive-1]?.angles.length ?? ROW * rowCount(this.parts[work[j]!]!)
    }
    if (!words) return
    const d = this.data = this.runtime.data(words)
    for (let j = 0; j < end; j += 2) {
      const command = work[j+1]!
      const drive = command < 0 ? this.components[-1-command] : command
      if (!drive) continue
      const i = drive - 1
      const b = this.parts[work[j]!]!
      const at = this.offset[i]!
      const spec = this.drives.drives[i]!
      writeHeader(d, at, b)
      d[at+10] = driveKind(spec)
      d[at+11] = this.drives.outputs.speed(this.drives.ir.ramp[i]!)
      d[at+12] = spec.cos
      d[at+13] = spec.sin
      d[at+14] = spec.radius
      const linear = this.linear[i]
      if (linear) {
        d[at+15] = -linear.angles.length / 3
        if (linear.angles.length) d.set(linear.angles, at + RECORD)
      } else if (command > 0) {
        d[at+15] = rowCount(b)
        writeRows(b, undefined, d, at + RECORD)
      } else d[at+15] = 0
    }
    if (!this.runtime.wasm.deck_batch()) throw Error('Invalid drive batch')
  }

  publish(b: BehaviorRecord, i: number, linear: LinearDrive | undefined, started: BehaviorRecord[]) {
    const d = this.data, at = this.offset[i]!
    if (d[at+9]) started.push(b)
    b.wasConveying = !!d[at+1]
    if (linear) linear.publish(d, at + 2, at + RECORD)
    else applyRows(b, d, undefined, at + RECORD)
    return d[at]!
  }

  /** Mixed drives publish with the other outputs of the device in declaration order. */
  componentSurface(index: number, spec: DriveOp, out: BehaviorOutput) {
    const d = this.data, at = this.offset[this.components[index]! - 1]!
    if (spec.surface === 'arc') {
      out.arc = Number.isNaN(d[at+7]) ? undefined : { cx: d[at+5]!, cz: d[at+6]!, omega: d[at+7]! }
    } else {
      out.surfaceVelocity![0] = d[at+2]!
      out.surfaceVelocity![2] = d[at+4]!
    }
  }
}
