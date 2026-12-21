import type { PartRuntime } from '../core/signalModule'
import { squashEdges } from '../core/rig/rigSquash'
import type { BehaviorBus } from './behaviorBus'
import type { BehaviorOutput } from './embeddedBehavior'
import type { RigDriver } from './rigDriver'
import type { BehaviorRecord } from './worldTypes'

// engine/signals/src/schedule/commands.rs
const WORDS = 8
const enum Change {
  Pose = 1, Grips = 2, Lamps = 4, Display = 8, Drive = 16, Mobile = 32, Decks = 64,
  Wake = 128, Frame = 256, Heading = 512, Location = 1024,
}

/** A controller owns its output tables until its next call. Retain references
 * only until the current parts phase ends. Cargo requests and tags stay
 * synchronous because a later attachment may observe them. */
export class CommandBatch {
  constructor(private readonly runtime: PartRuntime) {}

  private readonly targets: BehaviorRecord[] = []
  private readonly outputs: (BehaviorOutput | undefined)[] = []
  private data: Float64Array = new Float64Array(0)
  private capacity = 0

  private buffer(words: number): Float64Array {
    if (this.data.length < words) {
      const runtime = this.runtime
      if (this.capacity < words) this.capacity = Math.max(32 * WORDS, 2 * this.capacity, words)
      const addr = runtime.schedule_commands(this.capacity)
      this.data = new Float64Array(runtime.memory.buffer, addr, this.capacity)
    }
    return this.data
  }

  /** Compiled drives have already written the surface and readout. Keep
   * their frame notification in order with the remaining attachments. */
  drive(b: BehaviorRecord): void {
    const at = this.targets.length * WORDS
    this.buffer(at + WORDS)[at] = Change.Lamps | Change.Display
    this.targets.push(b)
    this.outputs.push(undefined)
  }

  record(b: BehaviorRecord, out: BehaviorOutput): void {
    const drive = out.drive
    let mask = drive ? Change.Drive : 0
    if (b.partId) {
      if (b.joints !== out.joints || b.subPoses !== out.subPoses) mask |= Change.Pose
      if (b.grips !== out.grips) mask |= Change.Grips
      if (b.lamps !== out.lamps) mask |= Change.Lamps
      if (b.values !== out.values || b.displays !== out.displays) mask |= Change.Display
      if (b.copyDecks) mask |= Change.Decks
      if (b.mobile) mask |= Change.Mobile
    }
    if (!mask) return
    const at = this.targets.length * WORDS
    const d = this.buffer(at + WORDS)
    d[at] = mask
    if (drive) {
      d[at + 1] = b.pos[0]
      d[at + 2] = b.pos[2]
      d[at + 3] = b.fwd[0]
      d[at + 4] = b.fwd[1]
      d[at + 5] = b.fwd[2]
      d[at + 6] = drive.forward
      d[at + 7] = drive.turn
    }
    this.targets.push(b)
    this.outputs.push(out)
  }

  publish(bus: Pick<BehaviorBus, 'noteCommands'>, rigs: Pick<RigDriver, 'wake'>, simTime: number, dt: number): void {
    const count = this.targets.length
    if (!count) return
    const d = this.buffer(count * WORDS)
    if (!this.runtime.schedule_commit(count, dt)) throw Error('Invalid command batch')
    for (let i = 0; i < count; i++) {
      const at = i * WORDS
      const flags = d[at]!
      const b = this.targets[i]!
      const out = this.outputs[i]
      if (flags & Change.Heading) b.fwd = [d[at + 3]!, 0, d[at + 5]!]
      if (flags & Change.Location) b.pos = [d[at + 1]!, b.pos[1], d[at + 2]!]
      if (flags & Change.Drive) b.mobile = true
      if (!b.partId) continue
      if ((flags & Change.Wake) && b.rigIndex !== undefined) rigs.wake(b.rigIndex)
      if (flags & Change.Frame) {
        bus.noteCommands(b.partId, !!(flags & Change.Lamps))
        if (!out) continue
        b.joints = out.joints
        if (b.squash && (flags & Change.Lamps)) b.squash = squashEdges(b.squash, out.lamps, simTime)
        b.lamps = out.lamps
        b.values = out.values
        b.displays = out.displays
        b.subPoses = out.subPoses
        if (flags & Change.Decks) b.copySpeeds = out.copySpeeds ?? {}
      }
      if (flags & Change.Grips) {
        b.grips = out!.grips
        b.gripsOn = false
        for (const name in b.grips) if (b.grips[name] === true) {
          b.gripsOn = true
          break
        }
      }
    }
  }

  clear(): void {
    this.targets.length = this.outputs.length = 0
  }
}
