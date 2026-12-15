import { Recording, RecordingEncoder, type RecordedWatch } from '../core/live/recording'
import { TagChangeHistory } from '../core/live/tagChanges'
import type { SimulationEngine } from './engine'
import { recordingFile } from './recordingFile'

/** Synchronous frame capture for a headless run. The editor encodes its
 * published frames off-thread instead. Each run has one tag history reader. */
export class EngineRecording {
  readonly history: Recording
  readonly tags = new TagChangeHistory()
  private readonly encoder = new RecordingEncoder()

  constructor(private readonly engine: SimulationEngine, budget?: number) {
    if (engine.world.stepCount !== 0) throw new Error('Start recording before the first step')
    engine.world.recordTagChanges(true)
    this.history = new Recording(budget)
  }

  sample(watch: RecordedWatch | null = null): void {
    const w = this.engine.world
    this.tags.accept(w.drainTagChanges())
    const packet = this.encoder.encode(w.frame(), watch, false, this.history.budget)
    if (!this.history.accept(packet)) throw new Error('Frame exceeds recording budget')
    if (this.history.start > this.tags.exactFrom) this.tags.trimBefore(this.history.start)
  }

  file(build: string, replay = false): Uint8Array[] {
    const { start, end, count } = this.history
    if (!count) throw new Error('No recorded frames')
    const log = replay ? this.engine.readRun() : null
    if (replay && !log) throw new Error('Replay requires input capture from the start of the run')
    return recordingFile(this.history.clip(start, end), this.tags, this.engine.world.flowFactsOf().facts,
      start, end, log ? { build, log } : undefined)
  }
}
