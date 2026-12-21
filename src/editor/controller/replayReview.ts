import type { BoxFrame } from '../../core/frame'
import type { CheckpointIssue } from '../../sim/checkpointIssue'
import type { SimClient } from '../../sim/client'
import type { BranchRequest, BranchResult } from '../../sim/replayBranch'
import { ReplaySession } from '../../sim/replaySession'
import type { StateAtTime } from '../../sim/stateAt'

interface Display {
  changed(): void
  show(frame: BoxFrame, time: number): void
  pause(): void
}

/** A seek displays the visual sample synchronously. Only the most recent
 * stationary cursor can replace it with a verified physics step. */
export class ReplayReview {
  private session?: ReplaySession
  private timer?: ReturnType<typeof setTimeout>
  private revision = 0
  private original?: BoxFrame
  private names: string[] = []
  private fraction = 0
  state?: StateAtTime
  /** the digests of the replayed step, which a rewind of the running world has to reach */
  check?: { world?: number; plc?: number | null }
  hz = 0
  checking = false
  unavailable = false
  /** why the replay of the step failed */
  reason?: string
  divergedBy?: number
  fallback?: CheckpointIssue
  branch?: BranchResult
  source?: string
  busy = false
  failed = false
  rejected = false

  constructor(private readonly host: { sim: Pick<SimClient, 'sendRun' | 'runEpoch' | 'replayCut'> }, private readonly display: Display) {}

  get variables() {
    const plc = this.state?.plc
    return plc?.variables ?? plc?.listed?.values
  }

  get verified() { return !!this.state?.verified }

  seek(time: number, names: string[], playing: boolean) {
    this.cancel()
    if (playing) return
    const { sim } = this.host
    if (sim.replayCut && time > sim.replayCut.t) {
      this.unavailable = true
      return
    }
    this.checking = true
    const revision = this.revision
    this.timer = setTimeout(async () => {
      const session = this.session ??= new ReplaySession(sim)
      try {
        const result = await session.seek(time, names)
        if (revision !== this.revision) return
        this.checking = false
        this.hz = result.hz
        this.divergedBy = result.divergedBy
        const state = result.states[0]
        if (state?.verified && result.frame) {
          this.fallback = result.fallback
          this.original = result.frame
          this.state = state
          this.check = { world: result.worldHash, plc: result.plcHash }
          this.names = names.length ? names : Object.keys(this.variables ?? {}).slice(0, 64)
          this.display.show(result.frame, state.time)
        } else this.unavailable = true
      } catch (error) {
        if (revision !== this.revision) return
        this.checking = false
        this.unavailable = true
        this.reason = error instanceof Error ? error.message : String(error)
        session.dispose()
        this.session = undefined
      }
      this.display.changed()
    }, 120)
  }

  private cancel() {
    clearTimeout(this.timer)
    this.revision++
    this.check = undefined
    this.original = this.state = this.branch = this.source = this.divergedBy = this.fallback = this.reason = undefined
    this.failed = this.rejected = this.checking = this.busy = this.unavailable = false
    this.fraction = 0
  }

  close() {
    this.cancel()
    this.session?.dispose()
    this.session = undefined
  }

  fork() {
    if (this.state && !this.branch) void this.command({ start: this.state.step, variables: this.names })
  }

  edit(source: string) {
    if (this.branch && this.source !== undefined) void this.command({ source })
  }

  step() {
    if (this.branch) void this.command({ advance: 1 })
  }

  advance(seconds: number) {
    if (!this.branch || this.failed) return
    this.fraction = Math.min(this.fraction + seconds * this.hz, this.hz / 4)
    const steps = Math.floor(this.fraction)
    if (this.busy || !steps) return
    this.fraction -= steps
    void this.command({ advance: steps })
  }

  private async command(request: BranchRequest) {
    if (!this.session || !this.verified || this.busy || this.failed) return
    const revision = this.revision
    this.busy = true
    if (!('advance' in request)) this.display.changed()
    try {
      const result = await this.session.branch(request)
      if (revision !== this.revision) return
      this.branch = result
      if ('start' in request) this.source = result.source
      if ('source' in request) {
        this.rejected = !result.accepted
        if (result.accepted) this.source = request.source
      }
      this.display.show(result.frame, result.step / this.hz)
    } catch {
      if (revision !== this.revision) return
      this.failed = true
      this.display.pause()
      if (this.original && this.state) this.display.show(this.original, this.state.time)
      this.branch = undefined
    }
    if (revision === this.revision) {
      this.busy = false
      this.display.changed()
    }
  }
}
