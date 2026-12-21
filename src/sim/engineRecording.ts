import { PoseCursor } from '../core/cargoChanges'
import type { FlowFact } from '../core/flow/flowFacts'
import type { BoxFrame } from '../core/frame'
import { Recording, RecordingEncoder, type RecordedWatch } from '../core/live/recording'
import type { FixedRun } from './fixedRun'
import type { ProjectWorld } from './projectPhysics'
import { recordingFile } from './recordingFile'
import type { RunLog } from './runLog'

/** Synchronous frame capture for a headless run. The editor encodes its
 * published frames off-thread instead. Each run has one tag history reader. */
export class FrameRecording {
  readonly history: Recording
  get tags() { return this.history.tags }
  private readonly poses = new PoseCursor()
  private readonly encoder = new RecordingEncoder()

  constructor(budget?: number) {
    this.history = new Recording(budget)
  }

  capture(frame: BoxFrame, watch: RecordedWatch | null = null): void {
    const packet = this.encoder.encode(frame, watch, false, this.history.budget, this.poses.read(frame))
    if (!this.history.accept(packet)) throw new Error('Frame exceeds recording budget')
  }

  encode(build: string, facts: readonly FlowFact[], log: RunLog | null): Uint8Array[] {
    const { start, end, count } = this.history
    if (!count) throw new Error('No recorded frames')
    return recordingFile(this.history.clip(start, end), this.tags, facts,
      start, end, log ? { build, log } : undefined, this.history.scans)
  }
}

export class EngineRecording extends FrameRecording {
  constructor(private readonly engine: FixedRun<ProjectWorld>, budget?: number, watch: string[] = []) {
    super(budget)
    if (engine.world.stepCount !== 0) throw new Error('Start recording before the first step')
    engine.world.recordTagChanges(true, changes => this.tags.accept(changes))
    if (watch.length) engine.recordScans(watch, batch => this.history.scans.accept(batch))
  }

  sample(watch: RecordedWatch | null = null): void {
    this.tags.accept(this.engine.world.drainTagChanges())
    this.engine.drainScans()
    this.capture(this.engine.world.frame(), watch)
  }

  file(build: string, replay = false): Uint8Array[] {
    const log = replay ? this.engine.readRun() : null
    if (replay && !log) throw new Error('Replay requires input capture from the start of the run')
    return this.encode(build, this.engine.world.flowFactsOf().facts, log)
  }
}
