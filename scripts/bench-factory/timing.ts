import { PerformanceObserver, type PerformanceEntry } from 'node:perf_hooks'
import { setImmediate } from 'node:timers/promises'

// Windows CPU clocks can be coarser than a tick. Sample the entire measured window.
export function startCpu() {
  const cpu = process.cpuUsage()
  const thread = process.threadCpuUsage?.()
  const start = performance.now()
  return () => {
    const elapsed = performance.now() - start
    const percent = (usage: NodeJS.CpuUsage) => (usage.user + usage.system) / (elapsed * 10)
    return {
      process: percent(process.cpuUsage(cpu)),
      simulationThread: thread ? percent(process.threadCpuUsage(thread)) : undefined,
    }
  }
}

type Interval = Pick<PerformanceEntry, 'startTime' | 'duration'>

// Entries are in start order. Clip at both tick boundaries and count nested intervals once.
export function gcOverlap(entries: readonly Interval[], start: number, end: number): number {
  let cursor = start
  let overlap = 0
  for (const e of entries) {
    if (e.startTime >= end) break
    const until = Math.min(end, e.startTime + e.duration)
    overlap += Math.max(0, until - Math.max(cursor, e.startTime))
    cursor = Math.max(cursor, until)
  }
  return overlap
}

export async function withGc<T extends { samples: { start: number; total: number; tick: number }[] }>(
  run: () => T, budget: number,
) {
  const entries: PerformanceEntry[] = []
  const observer = new PerformanceObserver(list => entries.push(...list.getEntries()))
  observer.observe({ entryTypes: ['gc'] })
  try {
    const { samples, ...result } = run()
    // Node delivers GC entries asynchronously after the synchronous simulation loop.
    await setImmediate()
    await setImmediate()
    entries.push(...observer.takeRecords())
    entries.sort((a, b) => a.startTime - b.startTime)
    const timed = samples.map(({ start, ...s }) => ({
      ...s, gcOverlapMs: gcOverlap(entries, start, start + s.total),
    }))
    const affected = timed.filter(s => s.gcOverlapMs > 0)
    const gc = {
      overlapMs: affected.reduce((sum, s) => sum + s.gcOverlapMs, 0),
      ticks: affected.length,
      misses: affected.filter(s => s.total > budget).length,
    }
    const slowestTicksMs = timed.sort((a, b) => b.total - a.total).slice(0, Math.ceil(timed.length * 0.05))
    return { ...result, gc, slowestTicksMs }
  } finally {
    observer.disconnect()
  }
}
