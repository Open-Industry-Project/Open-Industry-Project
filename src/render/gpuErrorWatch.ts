/** Report uncaptured device errors once per message. Preserve the total for
 * the editor diagnostics and the browser test guard. */
export interface GpuErrorReport {
  /** every uncaptured error since install, including repeats */
  count: number
  /** distinct messages in first-seen order, each with its own repeat count */
  distinct: { message: string; count: number }[]
}

const report: GpuErrorReport = { count: 0, distinct: [] }
const seen = new Map<string, { message: string; count: number }>()
/** distinct messages to retain - a wedged frame repeats one line, it doesn't invent new ones */
const MAX_DISTINCT = 12

interface ErrorEventLike {
  error?: { message?: string }
}

/** Record one uncaptured device error. Exported for the unit spec; the device drives it in-app. */
export function noteGpuError(message: string): void {
  report.count++
  const key = message.slice(0, 400)
  const hit = seen.get(key)
  if (hit) {
    hit.count++
    return
  }
  if (seen.size >= MAX_DISTINCT) return
  const entry = { message: key, count: 1 }
  seen.set(key, entry)
  report.distinct.push(entry)
  // First sighting only: the driver may report the same issue every frame, so repeating here would add noise
  // rather than signal. This one names the layer so the reader knows it is ours to fix.
  console.error(`[oip] uncaptured WebGPU error\n${key}`)
}

/**
 * Watch `device` for uncaptured validation/out-of-memory errors. Safe to call with any object -
 * a device without `addEventListener` (a stub, an older backend) is not watched.
 */
export function installGpuErrorWatch(device: unknown): void {
  const target = device as { addEventListener?: (t: string, cb: (e: ErrorEventLike) => void) => void } | null
  if (!target?.addEventListener) return
  target.addEventListener('uncapturederror', (e: ErrorEventLike) => {
    noteGpuError(e?.error?.message ?? 'unknown GPU error')
  })
  ;(globalThis as Record<string, unknown>).__oipGpuErrors = report
}

/** the running tally - `{ count: 0 }` on a healthy session */
export function gpuErrorReport(): GpuErrorReport {
  return report
}

/** test seam: forget everything recorded so far */
export function resetGpuErrorsForTest(): void {
  report.count = 0
  report.distinct.length = 0
  seen.clear()
}
