// The editor needs the default cycle and the catch-up limit before Play.
// Keep these independent of the worker's Wasm runtime.
export const DEFAULT_SCAN_HZ = 100
export const DEFAULT_SCAN_PERIOD_SEC = 1 / DEFAULT_SCAN_HZ
export const DEFAULT_SCAN_MS = Math.round(DEFAULT_SCAN_PERIOD_SEC * 1000)
export const DEFAULT_MAX_CATCHUP_SCANS = 8

// A 1 ms scan needs at most 17 releases per 60 Hz step. Leave room for
// shorter configured tasks while bounding the work per task and step.
export const MAX_SCANS_PER_STEP = 64

/** Shorter task intervals can drop releases even on an idle host. */
export function shortestHeldIntervalSec(stepHz: number): number {
  return 1 / stepHz / MAX_SCANS_PER_STEP
}
