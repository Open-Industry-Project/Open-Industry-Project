/** Accumulated GPU timings from the Rust renderer, including culling and shadows. */
export class GpuFrameTimes {
  /** GPU ms summed over every counted frame; window-diffed by the overlay the way cpuTotalMs is */
  totalMs = 0
  /** frames counted into totalMs */
  frames = 0
  /** EMA of one frame's GPU ms, for readers that want a single number (the device bench) */
  ema = 0
  private lastFrame = -1

  /** The first word is the triangle count. Each following word is one complete frame in ms. */
  collect(frame: number, results: Float64Array): void {
    if (frame <= this.lastFrame) return
    const start = Math.max(1, results.length - (frame - this.lastFrame))
    this.lastFrame = frame
    this.collectBatch(results, start)
  }

  /** The native renderer drains the timestamp buffer on each readback. */
  collectBatch(results: Float64Array, start = 1): void {
    for (let i = start; i < results.length; i++) {
      const ms = results[i]!
      if (!Number.isFinite(ms) || ms < 0) continue
      this.totalMs += ms
      this.ema = this.frames === 0 ? ms : this.ema + 0.1 * (ms - this.ema)
      this.frames++
    }
  }
}

/** intervals kept for the estimate: about four seconds at 60 Hz */
const REFRESH_WINDOW = 256
/** the share of the window taken as "the fastest the display delivers"; a few stray fast frames can't reach it */
const REFRESH_PERCENTILE = 0.05
/** re-sort this often */
const REFRESH_EVERY = 64
/** an interval under this is a doubled rAF or a timer quirk, not a display */
const MIN_INTERVAL_MS = 4

/** the refresh interval assumed until a faster display shows itself: 60 Hz, the slowest rate in common use */
const ASSUMED_INTERVAL_MS = 1000 / 60

/**
 * The display's refresh interval: 60 Hz, or faster once the frames show it. The browser doesn't report the refresh
 * rate, so this is how a slow frame rate is told apart from a slow display.
 *
 * It starts at 60 Hz and only moves down, to the 5th percentile of recent intervals when that is shorter, and stays
 * at the shortest reading since the view mounted. A scene that is slow from the start never shows the display's rate
 * (measured: a run held under 30 fps read 33 ms), so an estimate taken from its frames alone would call a slow scene
 * a slow display. The 5th percentile, not the minimum: a 120 Hz panel showing a 60 fps app hands it the odd 8-10 ms
 * frame (measured, frameHitch.ts), and a minimum would take that for the display's rate. The costs: a display slower
 * than 60 Hz reads as 60, and moving the window to a slower monitor keeps the faster estimate until the view remounts.
 */
export class RefreshEstimate {
  private readonly ring = new Float64Array(REFRESH_WINDOW)
  private readonly sorted = new Float64Array(REFRESH_WINDOW)
  private filled = 0
  private head = 0
  private sincePass = 0
  private best = ASSUMED_INTERVAL_MS

  /** the estimated refresh interval in ms */
  get intervalMs(): number {
    return this.best
  }

  push(dtMs: number): void {
    if (!(dtMs >= MIN_INTERVAL_MS)) return
    this.ring[this.head] = dtMs
    this.head = (this.head + 1) % REFRESH_WINDOW
    if (this.filled < REFRESH_WINDOW) this.filled++
    if (this.filled < REFRESH_WINDOW || ++this.sincePass < REFRESH_EVERY) return
    this.sincePass = 0
    this.sorted.set(this.ring)
    this.sorted.sort()
    const p = this.sorted[Math.floor(REFRESH_WINDOW * REFRESH_PERCENTILE)]!
    if (p < this.best) this.best = p
  }
}

/** the view's frame facts beyond its main-thread time, held as one field on RenderView */
export class FrameMeter {
  readonly gpu = new GpuFrameTimes()
  private readonly estimate?: RefreshEstimate

  constructor(private readonly display?: { readonly refreshMs?: number }) {
    if (!display) this.estimate = new RefreshEstimate()
  }

  /** CEF callbacks can arrive closer together than the monitor's refresh interval. */
  get refreshMs(): number {
    return this.display?.refreshMs ?? this.estimate?.intervalMs ?? ASSUMED_INTERVAL_MS
  }

  sampleInterval(ms: number) {
    this.estimate?.push(ms)
  }
}
